import { afterEach, describe, expect, it } from "vitest";
import { cpSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { RoomEmit } from "../src/room/room.js";
import { floorPrompt, type FloorContext } from "../src/room/floor.js";
import { renderEvent } from "../src/room/prompts.js";
import { RoomStore, type RoomEvent } from "../src/room/store.js";
import type { AgentEvent, AgentTransport, SendOptions } from "../src/transports/index.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MOCK_SUPPORT } from "../src/room/setup.js";
import { SetupChat } from "../src/room/setupchat.js";
import { parseSetup } from "../src/room/prompts.js";
import { personaFor, Workspace } from "../src/room/workspace.js";
import { AGENTS, messages, rig, types } from "./roomRig.js";

/** Who wrote the newest message the floor is deciding on. */
const lastFrom = (c: { fresh: readonly RoomEvent[] }) => {
  const e = c.fresh.at(-1);
  return e?.type === "message" ? e.from : undefined;
};

let cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.map((c) => c()));
  cleanup = [];
});
const setup = (o: Parameters<typeof rig>[0] = {}) => {
  const r = rig(o);
  cleanup.push(r.closeAll);
  return r;
};

describe("Room floor", () => {
  it("opens with the topic in focus; the floor picks who speaks until the turn cap pauses it", async () => {
    const r = setup();
    const room = r.create({ turnCap: 5 });
    const states: RoomEmit[] = [];
    room.on((e) => e.event === "room.state" && states.push(e));
    expect(types(room)).toEqual(["topic.raised", "topic.focus", "message"]);
    expect(room.focus()).toBe("pick-a-cache");
    room.resume();
    await room.settled();

    expect(r.memberCalls()).toHaveLength(5);
    expect(room.state).toBe("paused");
    expect(states.at(-1)).toMatchObject({ data: { state: "paused", reason: "turn cap reached (5 turns each for mock)" } });
    expect(messages(room)).toHaveLength(6);
    expect(r.memberCalls()[0].prompt).toContain("Room question: pick a cache");
    expect(r.memberCalls()[0].prompt).toContain("You have the floor to answer #3: has a view.");
    // Replies thread to the message the floor gave them.
    expect(messages(room)[1]).toMatchObject({ from: "arch", replyTo: 3 });
    expect(room.store.events().find((e) => e.type === "floor")).toMatchObject({ picks: [{ agent: "arch" }, { agent: "skeptic" }] });
  });

  it("stays quiet when the floor picks nobody after members talk; an @mention still gets an answer", async () => {
    const r = setup({ floor: () => [], member: () => "PASS" });
    const room = r.create();
    room.resume();
    await room.settled();
    // The human's opening never goes unanswered: with no pick, the least recent speaker takes it.
    expect(r.memberCalls().map((c) => c.agent)).toEqual(["arch"]);
    expect(r.memberCalls()[0].prompt).toContain("the human asked and nobody else picked it up");
    expect(room.state).toBe("idle");
    expect(r.decisions).toHaveLength(1);
    r.calls.length = 0;

    room.post("@skeptic what would break?");
    await room.settled();
    expect(r.memberCalls().map((c) => c.agent)).toEqual(["skeptic"]);
    expect(r.memberCalls()[0].prompt).toMatch(/You have the floor to answer #\d+: human asked you directly\./);
  });

  it("lets only the human and the Chair summon a member with @; between members it's a hint", async () => {
    const r = setup({ floor: () => [], member: (a, n) => (a === "skeptic" && n === 1 ? "@arch you're wrong" : "PASS") });
    const room = r.create({ topic: undefined });
    room.resume();
    room.post("@skeptic thoughts?");
    await room.settled();
    // skeptic was summoned by the human; its @arch went to the floor, which picked nobody.
    expect(r.memberCalls().map((c) => c.agent)).toEqual(["skeptic"]);
    expect(r.decisions.at(-1)!.fresh.at(-1)).toMatchObject({ from: "skeptic", text: "@arch you're wrong" });
  });

  it("never hands a member its own message, and PASS says nothing", async () => {
    const r = setup({ floor: (c) => c.members.map((m) => ({ agent: m.id, why: "" })), member: (a) => (a === "arch" ? "LRU." : "PASS") });
    const room = r.create();
    room.resume();
    await room.settled();
    // After arch's "LRU." the floor named arch again; only skeptic got a turn.
    expect(r.memberCalls().map((c) => c.agent)).toEqual(["arch", "skeptic", "skeptic"]);
    expect(messages(room).map((e) => e.type === "message" && e.from)).toEqual(["human", "arch"]);
    expect(types(room)).not.toContain("pass");
  });

  it("stops offering a member who has dominated the recent window, and the limit is configurable", async () => {
    // The floor picks arch whenever it is offered them; the human keeps the room going.
    const r = setup({
      floor: (c) => (c.members.some((m) => m.id === "arch") ? [{ agent: "arch", why: "again" }] : []),
      member: (a) => (a === "arch" ? "arch talks" : "PASS"),
    });
    const room = r.create({ agents: AGENTS.slice(0, 2), dominance: 2, parallel: 1 });
    room.resume();
    await room.settled();
    expect(messages(room).filter((e) => e.type === "message" && e.from === "arch")).toHaveLength(1);
    room.post("nudge");
    await room.settled();
    expect(messages(room).filter((e) => e.type === "message" && e.from === "arch")).toHaveLength(2);
    // At the limit the floor is no longer offered arch, so nobody else speaks.
    room.post("nudge 2");
    await room.settled();
    expect(messages(room).filter((e) => e.type === "message" && e.from === "arch")).toHaveLength(2);
    expect(r.decisions.at(-1)!.members.map((m) => m.id)).not.toContain("arch");
    // Raising the limit brings them back.
    room.configure({ dominance: 10 });
    room.post("nudge 3");
    await room.settled();
    expect(messages(room).filter((e) => e.type === "message" && e.from === "arch")).toHaveLength(3);
  });

  it("never runs more members at once than the parallel cap", async () => {
    let now = 0;
    let peak = 0;
    const r = setup();
    const transports = (spec: { id: string }): AgentTransport => ({
      id: spec.id,
      async *send(): AsyncIterable<AgentEvent> {
        peak = Math.max(peak, ++now);
        await new Promise((res) => setTimeout(res, 5));
        now--;
        yield { type: "text", delta: "PASS" };
        yield { type: "done" };
      },
    });
    const room = r.create({ transports, agents: AGENTS, parallel: 2 });
    room.resume();
    await room.settled();
    expect(peak).toBe(2);
    expect(room.state).toBe("idle");
  });

  it("resumes after a restart with saved vendor sessions, sending only what's new", async () => {
    const first = setup();
    const room = first.create({ turnCap: 2 });
    room.resume();
    await room.settled();
    await room.close();

    const second = setup();
    const again = second.open(room.id, { repo: first.repo });
    expect(again.configure({ turnCap: 3, parallel: undefined })).toMatchObject({ parallel: 2, turnCap: 3 });
    expect(() => again.configure({ parallel: 0 })).toThrow(/at least 1/);
    expect(RoomStore.list(first.repo).map((x) => x.id)).toEqual([room.id]);
    again.post("carry on");
    again.resume();
    await again.settled();

    const c = second.memberCalls()[0];
    expect(c.opts?.sessionId).toBe(`${c.agent}-session`);
    expect(c.prompt).toMatch(/^New in the room since you last spoke/);
    expect(c.prompt).toContain("carry on");
    expect(c.prompt).not.toContain("room resumed");
  });

  it("aborts turns on pause and gives the floor back on resume, even after a restart", async () => {
    const r = setup({ member: () => "a long considered reply", delayMs: 20 });
    const room = r.create({ agents: AGENTS.slice(0, 1) });
    room.resume();
    await new Promise((res) => setTimeout(res, 5));
    room.pause();
    await room.settled();
    expect(room.store.agentState("arch").lastRead).toBe(0);
    await room.close();

    const again = r.open(room.id);
    again.resume();
    await again.settled();
    expect(r.memberCalls()).toHaveLength(2);
    expect(messages(again).at(-1)).toMatchObject({ from: "arch", text: "a long considered reply" });
  });

  it("flags an assistant's convergence pause when decisions aren't saved or answers are owed", async () => {
    // arch answers and the floor's tag marks it a decision; skeptic is asked privately but its
    // turn fails, so its question stays owed. Nothing is saved to a document. The assistant
    // watches quietly first, then declares convergence on its next look.
    const r = setup({
      floor: (c) => [{ agent: "arch", replyTo: c.fresh.at(-1)!.seq, why: "a view" }],
      assistant: ["NOTHING", "We look done.\n>> pause: converged at last"],
      member: (a) => (a === "arch" ? "a decision lands" : "PASS"),
    });
    // Only skeptic's transport fails; everything else keeps the rig's scripted behaviour.
    const base = r.transports;
    const failing = (spec: { id: string }): AgentTransport => ({
      id: spec.id,
      async *send(): AsyncIterable<AgentEvent> {
        yield { type: "error", message: "connection reset" };
      },
    });
    const room = r.create({ transports: (spec) => (spec.id === "skeptic" ? failing(spec) : base(spec)), agents: AGENTS.slice(0, 2) });
    room.resume();
    await room.settled();
    const decision = messages(room).find((e) => e.type === "message" && e.from === "arch")!;
    room.store.append({ type: "tags", items: [{ seq: decision.seq, from: "arch", kind: "decision", headline: "settled the shape" }] });
    const dm = room.post("a private take, please", "skeptic");
    await room.settled();
    expect(room.openQuestions().map((q) => [q.agent, q.replyTo])).toEqual([["skeptic", dm.seq]]);

    // Nothing new happens; the assistant looks again at the quiet room and pauses it.
    room.watch("the room went quiet");
    await room.settled();
    expect(room.state).toBe("paused");
    expect(room.store.events().find((e) => e.type === "paused")).toMatchObject({
      reason: `assistant: converged at last — flagged: 1 decision not yet in a saved document (no document saved yet); 1 question still owed (#${dm.seq} to skeptic)`,
    });
  });

  it("leaves the assistant's pause clean once every decision is saved and nothing is owed", async () => {
    const r = setup({
      floor: (c) => [{ agent: "arch", replyTo: c.fresh.at(-1)!.seq, why: "a view" }],
      assistant: ["NOTHING", "Rounded off.\n>> pause: round closed"],
    });
    const room = r.create({ agents: AGENTS.slice(0, 1) });
    room.resume();
    await room.settled();
    const decision = messages(room).find((e) => e.type === "message" && e.from === "arch")!;
    room.store.append({ type: "tags", items: [{ seq: decision.seq, from: "arch", kind: "decision", headline: "settled the shape" }] });
    room.store.append({ type: "doc.revised", slug: "plan", version: 1, kind: "plan", by: "scribe" });
    await room.ask("done?");
    expect(room.store.events().find((e) => e.type === "paused")).toMatchObject({ reason: "assistant: round closed" });
    // A pause the human or the engine asked for is never touched.
    room.resume();
    room.pause("my own look");
    expect(room.store.events().filter((e) => e.type === "paused").at(-1)).toMatchObject({ reason: "my own look" });
  });

  it("marks a cut-off turn with its invocation, question, partial usage and the pause that caused it", async () => {
    // A slow transport that reports usage mid-turn, so the pause lands after partial usage.
    const r = setup({ floor: () => [{ agent: "arch", replyTo: 3, why: "the opening" }] });
    const slow = (spec: { id: string }): AgentTransport => ({
      id: spec.id,
      async *send(_prompt: string, opts?: SendOptions): AsyncIterable<AgentEvent> {
        yield { type: "text", delta: "half" };
        yield { type: "usage", inputTokens: 10, outputTokens: 5 };
        await new Promise((res) => setTimeout(res, 30));
        if (opts?.signal?.aborted) yield { type: "error", message: "aborted" };
        else yield { type: "text", delta: " an answer" };
      },
    });
    const room = r.create({ transports: slow, agents: AGENTS.slice(0, 1) });
    room.resume();
    await new Promise((res) => setTimeout(res, 10));
    room.pause("the human stopped for lunch");
    await room.settled();
    const aborted = room.store.events().find((e) => e.type === "turn.aborted") as Extract<RoomEvent, { type: "turn.aborted" }>;
    const pausedSeq = room.store.events().find((e) => e.type === "paused")!.seq;
    expect(aborted).toMatchObject({ agent: "arch", replyTo: 3, reason: "the human stopped for lunch", pausedSeq, invocation: 1, qid: 1 });
    // The partial usage of the cut-off run is linked to its invocation.
    expect(room.store.usageRows().at(-1)).toMatchObject({ agent: "arch", invocation: 1 });
    // Rendered transcripts keep the reason whole and name the causing pause.
    const line = renderEvent(aborted);
    expect(line).toContain("was cut off: the human stopped for lunch (the pause at #" + pausedSeq + ")");
    expect(line).toContain("invocation 1, question 1");

    // Resuming is a new invocation of the same question, counted once.
    room.resume();
    await room.settled();
    expect(room.store.events().filter((e) => e.type === "turn.aborted")).toHaveLength(1);
    expect(room.store.usageRows().filter((x) => x.invocation === 2)).toHaveLength(1);
    expect(room.openQuestions()).toEqual([]);
    expect(messages(room).some((e) => e.type === "message" && e.from === "arch")).toBe(true);
  });

  it("delivers a DM only to its recipient, without asking the floor", async () => {
    const r = setup({ floor: () => [], member: (_a, _n, prompt) => (/wrote to you privately/.test(prompt) ? "noted" : "PASS") });
    const room = r.create();
    room.resume();
    await room.settled();
    r.calls.length = 0;
    room.post("just between us", "skeptic");
    await room.settled();
    expect(r.memberCalls().map((c) => c.agent)).toEqual(["skeptic"]);
    expect(r.memberCalls()[0].prompt).toContain("human → skeptic (private)");
    expect(r.memberCalls()[0].prompt).toContain("Your reply goes privately to human");
    // The answer goes back privately, so the floor isn't asked about it either.
    expect(messages(room).at(-1)).toMatchObject({ from: "skeptic", to: "human", replyTo: messages(room).at(-2)!.seq });
    expect(r.decisions).toHaveLength(1);
    expect(() => room.post("hi", "nobody")).toThrow(/unknown member/);
  });

  it("records a failed turn, drops the vendor session, and doesn't retry in a loop", async () => {
    const r = setup();
    const transports = (spec: { id: string }): AgentTransport => ({
      id: spec.id,
      async *send(): AsyncIterable<AgentEvent> {
        yield { type: "error", message: "connection reset" };
      },
    });
    const room = r.create({ transports, agents: AGENTS.slice(0, 1) });
    room.store.saveAgentState("arch", { sessionId: "stale", lastRead: 0, turns: 0 });
    room.resume();
    await room.settled();
    expect(room.state).toBe("idle");
    expect(room.store.events().find((e) => e.type === "turn.failed")).toMatchObject({ agent: "arch", message: "connection reset" });
    expect(room.store.agentState("arch")).toMatchObject({ turns: 1 });
    expect(room.store.agentState("arch").sessionId).toBeUndefined();
  });

  it("rebuilds a member's context from files once its vendor session is long", async () => {
    const r = setup({ member: () => "PASS" });
    const room = r.create({ agents: AGENTS.slice(0, 1) });
    room.store.saveAgentState("arch", { sessionId: "old", sessionTurns: 12, lastRead: 0, turns: 12 });
    room.resume();
    await room.settled();
    expect(r.memberCalls()[0].opts?.sessionId).toBeUndefined();
    expect(r.memberCalls()[0].prompt).toContain("You are arch, a member of a Quorum room");
    expect(room.store.agentState("arch")).toMatchObject({ sessionId: "arch-session", sessionTurns: 1 });
  });
});

describe("Replaying a recorded room", () => {
  it("answers an open blocker older than the floor's window, and recorded repeat-picks are no-ops", async () => {
    // The fixture is the loom-postmortem channel, trimmed at event 90 and redacted (its README
    // tells the story): #37 was picked at floor #39 and never answered — 53 events back, far
    // outside the floor's window — and the recorded floor re-picked #52 after #85 had answered it.
    const r = setup({
      floor: (c) => [
        { agent: "prompt-ux", replyTo: 52, why: "the recorded re-pick" },
        ...(c.fresh.some((e) => e.seq === 93) ? [{ agent: "prompt-ux", replyTo: 93, why: "the new message" }] : []),
      ],
      member: (a, _n, prompt) => (/to answer #37/.test(prompt) ? "Both open questions: one settled by evidence, one needs a probe." : "PASS"),
    });
    const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "loom-trim");
    cpSync(join(fixture, "personas"), join(r.repo, ".quorum", "personas"), { recursive: true });
    cpSync(fixture, join(r.repo, ".quorum", "rooms", "loom-trim"), { recursive: true });
    const room = r.open("loom-trim");
    expect(room.openQuestions().some((q) => q.replyTo === 37 && q.agent === "loom-reviewer" && q.status === "queued")).toBe(true);
    room.resume();
    await room.settled();
    room.post("picking this back up");
    await room.settled();
    // The floor deciding never saw the blocker — too old for its window — but was told it was owed.
    const decision = r.decisions[0]!;
    expect(decision.fresh.some((e) => e.seq === 93)).toBe(true);
    expect(decision.recent.some((e) => e.seq === 37)).toBe(false);
    expect((decision.owed ?? []).some((q) => q.replyTo === 37 && q.agent === "loom-reviewer")).toBe(true);
    // The queue re-offered it anyway, and loom-reviewer answered.
    expect(messages(room).find((e) => e.type === "message" && e.replyTo === 37)).toMatchObject({ from: "loom-reviewer" });
    // The repeat pick for the long-answered #52 produced no obligation; prompt-ux only took the
    // new message's turn (which it passed on).
    expect(r.memberCalls().some((c) => c.agent === "prompt-ux" && c.prompt.includes("to answer #52"))).toBe(false);
    expect(r.memberCalls().some((c) => c.agent === "prompt-ux" && c.prompt.includes("to answer #"))).toBe(true);
    expect(room.openQuestions()).toEqual([]);
  });
});

describe("Question queue", () => {
  it("makes repeated picks for one message a single obligation", async () => {
    // The floor re-picks skeptic for the opening message after every new message, live-trial style.
    const r = setup({ floor: () => [{ agent: "skeptic", replyTo: 3, why: "still owes the opening" }], member: (a) => (a === "skeptic" ? "an answer" : "PASS") });
    const room = r.create({ agents: AGENTS.slice(0, 2) });
    room.resume();
    await room.settled();
    expect(r.memberCalls().filter((c) => c.agent === "skeptic")).toHaveLength(1);
    expect(room.openQuestions()).toEqual([]);
    for (let i = 0; i < 3; i++) {
      room.post(`nudge ${i}`);
      await room.settled();
    }
    // Four picks for #3 produced one obligation: the settled question isn't re-asked.
    expect(r.memberCalls().filter((c) => c.agent === "skeptic")).toHaveLength(1);
    expect(messages(room).some((e) => e.type === "message" && e.from === "skeptic" && e.replyTo === 3)).toBe(true);
  });

  it("does not re-ask a question its member passed on", async () => {
    const r = setup({ floor: () => [{ agent: "skeptic", replyTo: 3, why: "the opening" }], member: () => "PASS" });
    const room = r.create({ agents: AGENTS.slice(0, 2) });
    room.resume();
    await room.settled();
    expect(r.memberCalls().filter((c) => c.agent === "skeptic")).toHaveLength(1);
    for (let i = 0; i < 2; i++) {
      room.post(`nudge ${i}`);
      await room.settled();
    }
    expect(r.memberCalls().filter((c) => c.agent === "skeptic")).toHaveLength(1);
  });

  it("keeps a question at its member when a newer ask retargets them", async () => {
    // skeptic holds the only slot with a plain view; arch is queued on the opening question (#3).
    // Mid-turn, the human @s arch directly: that replaces arch's queued turn, but the question
    // survives, and once the direct ask is answered it is re-offered and answered too.
    const r = setup({
      floor: (c) => (c.fresh.some((e) => e.seq === 3) ? [{ agent: "skeptic", why: "a view to start" }, { agent: "arch", replyTo: 3, why: "the opening question" }] : []),
      member: (a) => `${a} answers`,
      delayMs: 80,
    });
    const room = r.create({ agents: AGENTS.slice(0, 2), parallel: 1 });
    room.resume();
    await new Promise((ok) => setTimeout(ok, 10));
    room.post("@arch quick side question?");
    await room.settled();
    expect(r.memberCalls().filter((c) => c.agent === "arch").map((c) => c.prompt)).toEqual([expect.stringMatching(/human asked you directly/), expect.stringMatching(/to answer #3: the opening question/)]);
    const arch = messages(room).filter((e) => e.type === "message" && e.from === "arch");
    expect(arch.map((e) => e.replyTo)).toEqual([expect.any(Number), 3]);
    expect(room.openQuestions()).toEqual([]);
    // While the opening question waited, the floor deciding saw it owed (its status field is the
    // live one, so it reads answered now that the room settled).
    const owed = r.decisions.map((d) => d.owed ?? []).flat();
    expect(owed.some((q) => q.agent === "arch" && q.replyTo === 3)).toBe(true);
  });

  it("shows the floor the questions owed, with their wait age", () => {
    const ctx: FloorContext = {
      view: { topic: "pick a cache", members: ["arch", "skeptic"], docs: [], topics: [] } as FloorContext["view"],
      members: [{ id: "arch", role: "architect" }],
      speaking: [],
      owed: [
        { id: 1, replyTo: 198, agent: "arch", why: "", status: "queued", asked: new Date(Date.now() - 14 * 60_000).toISOString(), direct: true },
        { id: 2, replyTo: 180, agent: "skeptic", why: "", status: "running", asked: new Date(Date.now() - 2 * 3600_000).toISOString() },
      ],
      fresh: [],
      recent: [],
      max: 2,
    };
    const p = floorPrompt(ctx);
    expect(p).toContain("Questions the room still owes an answer to");
    expect(p).toContain("#198 to arch, asked directly by the human or the Chair: waiting 14m");
    expect(p).toContain("#180 to skeptic: waiting 2h");
    expect(p).toContain("do not pick anyone for a question already listed as owed");
  });

  it("answers a direct question from the human ahead of older queued turns", async () => {
    const r = setup({
      floor: (c) => (c.fresh.some((e) => e.seq === 3) ? [{ agent: "arch", replyTo: 3, why: "a view" }, { agent: "prag", replyTo: 3, why: "a view" }] : []),
      member: () => "an answer",
      delayMs: 50,
    });
    const room = r.create({ agents: AGENTS, parallel: 1 });
    room.resume();
    // While arch holds the only slot, the human asks skeptic directly; prag was queued first.
    await new Promise((ok) => setTimeout(ok, 10));
    room.post("@skeptic urgent question");
    await room.settled();
    expect(r.memberCalls().map((c) => c.agent)).toEqual(["arch", "skeptic", "prag"]);
    expect(r.memberCalls()[1].prompt).toContain("human asked you directly");
  });

  it("settles a question when someone else answers its message", async () => {
    const r = setup({ floor: () => [{ agent: "arch", replyTo: 3, why: "a view" }, { agent: "skeptic", replyTo: 3, why: "a view" }], member: (a) => `${a} answers` });
    const room = r.create({ agents: AGENTS.slice(0, 2), parallel: 2 });
    room.resume();
    await room.settled();
    expect(room.openQuestions()).toEqual([]);
    room.post("anything else?");
    await room.settled();
    // The floor kept naming both for #3; both answered it once and no new obligation was created
    // (whoever the fallback woke answered the new message instead).
    expect(messages(room).filter((e) => e.type === "message" && e.replyTo === 3)).toHaveLength(2);
    expect(room.openQuestions()).toEqual([]);
  });
});

describe("Threads", () => {
  it("keeps a side question out of the channel, answers it in the thread, and posts the outcome back", async () => {
    const r = setup({
      floor: (c) => (c.thread ? (lastFrom(c) === "human" ? [{ agent: "skeptic", why: "knows" }] : []) : []),
      member: (a, _n, prompt) => (/side thread/.test(prompt) ? "Thirty seconds." : /the human asked/.test(prompt) ? "PASS" : `${a} on the main topic`),
      scribe: ["They settled on a 30 s TTL."],
    });
    const room = r.create();
    room.resume();
    await room.settled();
    r.calls.length = 0;
    const q = room.post("How long can a price be stale?", "room", "new");
    expect(q).toMatchObject({ thread: q.seq });
    await room.settled();

    expect(r.memberCalls().map((c) => c.agent)).toEqual(["skeptic"]);
    const prompt = r.memberCalls()[0].prompt;
    expect(prompt).toContain("You're in a side thread");
    expect(prompt).toContain("How long can a price be stale?");
    expect(room.thread(q.seq).messages).toMatchObject([{ from: "skeptic", text: "Thirty seconds.", thread: q.seq }]);
    expect(room.store.events().find((e) => e.type === "thread.summary")).toMatchObject({ thread: q.seq, text: "They settled on a 30 s TTL." });

    // Back in the channel, members see the thread's outcome but not the thread itself.
    room.post("@arch anything else?");
    await room.settled();
    const main = r.memberCalls().at(-1)!.prompt;
    expect(main).toContain(`side thread #${q.seq} settled: They settled on a 30 s TTL.`);
    expect(main).not.toContain("Thirty seconds.");
    // Each thread keeps its own vendor session.
    expect(room.store.agentState(`skeptic@t${q.seq}`)).toMatchObject({ sessionId: "skeptic-session" });
    expect(() => room.post("x", "room", 2)).toThrow(/no message #2/);
  });

  it("shows a member in a side thread the reading list the record claims it read", async () => {
    // Regression: memberThread dropped the reading list while turn() still stamped readAt/readList,
    // so a fresh thread turn worked blind and the audit trail said otherwise.
    const r = setup({
      floor: (c) => (c.thread && lastFrom(c) === "human" ? [{ agent: "skeptic", why: "knows" }] : []),
      member: () => "ok",
    });
    const room = r.create();
    mkdirSync(join(r.repo, "docs"));
    writeFileSync(join(r.repo, "docs", "plan.md"), "# the plan");
    room.setReading(["docs/plan.md"]);
    room.resume();
    await room.settled();
    r.calls.length = 0;

    const q = room.post("What does the plan say?", "room", "new");
    await room.settled();
    const prompt = r.memberCalls().find((c) => c.agent === "skeptic")!.prompt;
    expect(prompt).toContain("You're in a side thread");
    expect(prompt).toContain("reading list");
    expect(prompt).toContain("docs/plan.md");
    expect(room.store.agentState(`skeptic@t${q.seq}`)).toMatchObject({ readAt: expect.any(Number) });
  });
});

describe("Floor tags", () => {
  it("logs what each message did, for the stats panel, without showing it to members", async () => {
    const r = setup({ member: (a) => (a === "arch" ? "Use an LRU." : "PASS") });
    const floor = {
      decide: async (c: any) => ({
        picks: c.fresh.at(-1).from === "human" ? [{ agent: "arch", why: "" }] : [],
        tags: c.fresh.map((e: any) => ({ seq: e.seq, from: e.from, kind: e.from === "arch" ? "idea" : "question", headline: "x" })),
      }),
    };
    const room = r.create({ floor });
    room.resume();
    await room.settled();
    const tags = room.store.events().flatMap((e) => (e.type === "tags" ? e.items : []));
    expect(tags.map((t) => [t.from, t.kind])).toEqual([
      ["human", "question"],
      ["arch", "idea"],
    ]);
    expect(r.memberCalls().every((c) => !c.prompt.includes('"tags"'))).toBe(true);
  });
});

describe("Reading list", () => {
  it("has members read it first, then only what changed", async () => {
    const r = setup({ floor: (c) => (lastFrom(c) === "human" ? [{ agent: "arch", why: "" }] : []), member: () => "PASS" });
    mkdirSync(join(r.repo, "docs"));
    writeFileSync(join(r.repo, "docs", "past.md"), "# earlier");
    const room = r.create({ agents: AGENTS.slice(0, 1) });
    expect(room.setReading(["docs"])).toEqual(["docs"]);
    expect(() => room.setReading(["../etc"])).toThrow(/outside the project/);
    room.resume();
    await room.settled();
    expect(r.memberCalls()[0].prompt).toContain("This channel's reading list: docs. You haven't read it yet");

    await new Promise((res) => setTimeout(res, 20));
    writeFileSync(join(r.repo, "docs", "new.md"), "# later");
    room.post("next");
    await room.settled();
    expect(r.memberCalls()[1].prompt).toContain("Changed in the reading list since you last read it: docs/new.md.");
  });
});

describe("Independent takes", () => {
  it("lets members draft without seeing each other, then revise once they have", async () => {
    const r = setup({ member: (a, n, prompt) => (/While you were thinking/.test(prompt) ? `${a} revised` : `${a} draft ${n}`), delayMs: 5 });
    const floor = { decide: async (c: any) => ({ picks: c.fresh.at(-1).from === "human" ? [{ agent: "arch", why: "" }, { agent: "skeptic", why: "" }] : [], tags: [] }) };
    const room = r.create({ floor, independent: true, parallel: 1 });
    room.resume();
    await room.settled();
    // skeptic ran second: it drafted from the snapshot without arch's answer, then revised after reading it.
    const sk = r.memberCalls().filter((c) => c.agent === "skeptic");
    expect(sk[0].prompt).not.toContain("arch draft");
    expect(sk[1].prompt).toContain("While you were thinking");
    expect(messages(room).map((e) => e.type === "message" && e.text)).toEqual(["pick a cache", "arch draft 1", "skeptic revised"]);
  });
});

describe("Workspace members", () => {
  it("hires an invented member into the workspace; members carry their notebook and see their other channels", async () => {
    const r = setup({ assistant: ["Nobody covers tenants.\n>> hire: tenant-expert | mock | multi-tenancy researcher | Studies isolation between tenants. | nobody covers tenants", "DIGEST:\nLRU agreed."], member: () => "PASS" });
    const first = r.create({ name: "cache" });
    await first.ask("who's missing?");
    expect(first.pending()).toMatchObject([{ action: "hire", args: ["tenant-expert", "mock", "", "multi-tenancy researcher", "Studies isolation between tenants."] }]);
    await first.resolve(first.pending()[0].id, true);
    expect(new Workspace(r.repo).members().map((m) => m.id)).toContain("tenant-expert");
    expect(personaFor(r.repo, "tenant-expert").role).toBe("multi-tenancy researcher");
    await first.watch("check-in");
    first.store.writeNotebook("tenant-expert", "remember: keys need tenant ids");

    // In another channel the same member brings its notebook and sees where the first channel stands.
    const second = r.create({ name: "imports", topic: "bulk imports", agents: [{ id: "tenant-expert", cli: "mock", persona: "tenant-expert" }] });
    second.resume();
    await second.settled();
    const prompt = r.memberCalls().filter((c) => c.agent === "tenant-expert").at(-1)!.prompt;
    expect(prompt).toContain("remember: keys need tenant ids");
    expect(prompt).toContain("You're also in #cache, where things stand like this:\nLRU agreed.");
  });
});

describe("Joining", () => {
  it("onboards a new member with a brief, its own reading, and the human's first question", async () => {
    const r = setup({
      floor: () => [],
      member: () => "PASS",
      scribe: ["The room picked an LRU (#3). Open: tenant keys."],
      assistant: ["ID: tenancy-auditor\nROLE: multi-tenancy auditor\nPERSONA: Audits caches for leaks between tenants."],
    });
    mkdirSync(join(r.repo, "notes"));
    writeFileSync(join(r.repo, "notes", "keys.md"), "x");
    const room = r.create({ reading: [] });
    room.resume();
    await room.settled();
    r.calls.length = 0;

    expect(await room.draftPersona("someone who checks tenant isolation")).toEqual({ id: "tenancy-auditor", role: "multi-tenancy auditor", persona: "Audits caches for leaks between tenants." });
    const id = await room.join({ id: "tenancy-auditor", cli: "mock", role: "multi-tenancy auditor", persona: "Audits caches for leaks between tenants.", brief: true, reading: ["notes"], question: "Are cache keys tenant-scoped?" });
    expect(id).toBe("tenancy-auditor");
    await room.settled();
    const prompt = r.memberCalls().find((c) => c.agent === "tenancy-auditor")!.prompt;
    expect(prompt).toContain("A catch-up brief written for you:\nThe room picked an LRU (#3). Open: tenant keys.");
    expect(prompt).toContain("This channel's reading list: notes.");
    expect(prompt).toContain("the human asks you to start with: Are cache keys tenant-scoped?");
    expect(r.calls.find((c) => c.agent === "scribe")!.prompt).toContain("tenancy-auditor is joining as: multi-tenancy auditor");
    // Onboarding is for the first turn only.
    expect(room.store.agentState("tenancy-auditor").onboarding).toBeUndefined();
    expect(new Workspace(r.repo).members().map((m) => m.id)).toContain("tenancy-auditor");
    await expect(room.join({ id: "tenancy-auditor", cli: "mock" })).rejects.toThrow(/already in this channel/);
    await expect(room.join({ id: "nobody", cli: "mock" })).rejects.toThrow(/needs a persona/);

    // A channel only runs members on its own CLIs.
    const mockOnly = r.create({ clis: ["mock"] });
    await expect(mockOnly.join({ id: "x", cli: "claude", persona: "p" })).rejects.toThrow(/claude isn't available here; use mock/);
  });

  it("approves the assistant's suggestion it was opened from", async () => {
    const r = setup({ member: () => "PASS", assistant: ["x\n>> hire: qa | mock | QA lead | Breaks things. | nobody tests"] });
    const room = r.create();
    await room.ask("who's missing?");
    const sug = room.pending()[0];
    await room.join({ id: "qa", cli: "mock", role: "QA lead", persona: "Breaks things, on purpose.", suggestion: sug.id });
    expect(room.pending()).toEqual([]);
    expect(personaFor(r.repo, "qa").body).toBe("Breaks things, on purpose.");
  });
});

describe("Planning", () => {
  it("reads choice-card questions and a full plan", () => {
    const q = parseSetup("Two questions.\n>> question: Goal | What matters most? | multi\n>> option: Speed (recommended) | ship soon\n>> option: Rigor | get it right\n>> question: Lonely | no options here");
    expect(q).toEqual({ prose: "Two questions.", questions: [{ header: "Goal", text: "What matters most?", multi: true, options: [{ label: "Speed (recommended)", description: "ship soon" }, { label: "Rigor", description: "get it right" }] }] });
    const p = parseSetup(
      "Plan.\n>> vision: Levels made by AI\n>> vision: that designers trust.\n>> consider: playability\n>> member: pcg | claude opus | PCG researcher | Knows PCG.\n>> topic: Edge cases | a ranked list | pcg, @ux\n>> steer: Start with the vision.",
    ).proposal!;
    expect(p).toMatchObject({ vision: "Levels made by AI that designers trust.", considerations: ["playability"], topics: [{ title: "Edge cases", done: "a ranked list", members: ["pcg", "ux"] }], steer: "Start with the vision." });
  });

  it("a note between members in a thread is posted in the thread, not privately", async () => {
    const r = setup({
      floor: (c) => (c.thread && lastFrom(c) === "human" ? [{ agent: "skeptic", why: "knows" }] : []),
      member: (_a, _n, prompt) => (/side thread/.test(prompt) ? { tools: [["dm", { to: "arch", text: "the TTL evidence is in cache.ts:40" }]], say: "Thirty seconds." } : "PASS"),
    });
    const room = r.create();
    room.resume();
    await room.settled();
    const q = room.post("How long can a price be stale?", "room", "new");
    await room.settled();
    expect(r.results.skeptic[0].text).toMatch(/Posted in thread/);
    expect(room.thread(q.seq).messages).toMatchObject([
      { from: "skeptic", to: "room", text: "@arch the TTL evidence is in cache.ts:40", thread: q.seq },
      { from: "skeptic", text: "Thirty seconds.", thread: q.seq },
    ]);
  });

  it("opens a channel with pinned vision and workstreams its owners start on", async () => {
    const r = setup({ member: (a, _n, prompt) => (/You're in a side thread/.test(prompt) ? `${a} on edge cases` : `${a}: first take`), floor: () => [] });
    const plan = ">> channel: levels | AI level design\n>> vision: Levels designers trust.\n>> consider: playability\n>> member: pcg | mock | PCG researcher | Knows PCG.\n>> member: ux | mock | UX researcher | Studies players.\n>> topic: Edge cases | a ranked list | ux";
    const transports = (spec: any) => (spec.id === "assistant" ? { id: "assistant", async *send() { yield { type: "text" as const, delta: plan }; } } : r.transports(spec));
    const chat = new SetupChat({ repo: r.repo, transports, clis: ["mock"], support: MOCK_SUPPORT, floor: r.floor, head: () => "abc" });
    await chat.say("levels please");
    const { room } = chat.create();
    room.resume();
    await room.settled();
    const ws = room.workstreams();
    expect(ws).toMatchObject([{ title: "Edge cases", done: "a ranked list", members: ["ux"] }]);
    // pcg had no workstream, so it gave a first take; ux started on its workstream instead.
    const calls = r.memberCalls();
    expect(calls.find((c) => c.agent === "pcg")!.prompt).toContain("the channel just opened");
    expect(calls.find((c) => c.agent === "ux")!.prompt).toContain("You're in a side thread");
    expect(calls.find((c) => c.agent === "pcg")!.prompt).toContain("Vision: Levels designers trust.");
    expect(calls.find((c) => c.agent === "pcg")!.prompt).toContain("Keep in mind: playability");
    await room.close();
  });

  it("plans the next steps of an existing channel and applies them", async () => {
    const r = setup({ member: () => "PASS", floor: () => [], scribe: ["Brief for the newcomer."] });
    const room = r.create();
    const plan = ">> vision: Pick a cache that never shows a wrong price.\n>> consider: tenants\n>> member: tenancy | mock | tenancy auditor | Audits isolation.\n>> topic: Tenant keys | a decision on key shape | tenancy, arch\n>> steer: Settle staleness first.";
    const transports = (spec: any) => (spec.id === "assistant" ? { id: "assistant", async *send(prompt: string) { yield { type: "text" as const, delta: /existing channel/.test(prompt) ? plan : "?" }; } } : r.transports(spec));
    const chat = new SetupChat({ repo: r.repo, transports, clis: ["mock"], support: MOCK_SUPPORT, room });
    await chat.say("what next?");
    await chat.apply();
    expect(room.store.config()).toMatchObject({ vision: "Pick a cache that never shows a wrong price.", considerations: ["tenants"] });
    expect(room.view().members).toContain("tenancy");
    expect(room.store.agentState("tenancy").onboarding?.brief).toBe("Brief for the newcomer.");
    expect(room.workstreams()).toMatchObject([{ title: "Tenant keys", members: ["tenancy", "arch"] }]);
    const said = messages(room).map((e) => e.type === "message" && e.text);
    expect(said).toContain("Settle staleness first.");
    expect(said.some((t) => typeof t === "string" && t.startsWith("Workstream: Tenant keys. Done when: a decision on key shape. @tenancy @arch"))).toBe(true);
  });
});

describe("Setup chat", () => {
  it("has no channel until the human approves a lineup, then every member gives a first take", async () => {
    const r = setup({ member: (a) => `${a}: first take`, floor: () => [] });
    mkdirSync(join(r.repo, "notes"));
    writeFileSync(join(r.repo, "notes", "a.md"), "x");
    const replies = [
      "Got it. Any docs they should read?",
      ">> channel: Level Gen! | AI-generated 2D levels\n>> read: notes\n>> read: missing\n>> member: pcg-researcher | mock | PCG researcher | Knows generative methods.\n>> member: ux-researcher | mock | UX researcher | Studies players.\nHere's who I'd bring in.",
    ];
    const transports = (spec: any) => (spec.id === "assistant" ? { id: "assistant", async *send() { yield { type: "text" as const, delta: replies.shift()! }; } } : r.transports(spec));
    const chat = new SetupChat({ repo: r.repo, transports, clis: ["mock"], support: MOCK_SUPPORT, floor: r.floor, head: () => "abc" });
    expect(() => chat.create()).toThrow(/no plan yet/);
    expect(await chat.say("I want help with level generation")).toEqual({ text: "Got it. Any docs they should read?", questions: [] });
    const second = await chat.say("docs are in notes/");
    expect(second.text).toBe("Here's who I'd bring in.");
    expect(second.proposal).toMatchObject({ name: "level-gen", topic: "AI-generated 2D levels", reading: ["notes", "missing"], members: [{ id: "pcg-researcher", role: "PCG researcher" }, { id: "ux-researcher" }] });
    expect(RoomStore.list(r.repo)).toEqual([]);

    const { room, skipped } = chat.create();
    expect(skipped).toEqual(["missing"]);
    expect(room.store.config()).toMatchObject({ name: "level-gen", reading: ["notes"], topic: "AI-generated 2D levels" });
    room.resume();
    await room.settled();
    expect(r.memberCalls().map((c) => c.agent).sort()).toEqual(["pcg-researcher", "ux-researcher"]);
    expect(r.memberCalls()[0].prompt).toContain("the channel just opened: read the reading list");
    await room.close();
  });
});

describe("Room budgets", () => {
  it("warns, then pauses, on reported quota; a CLI that reports quota isn't turn-capped", async () => {
    const q = [0.5, 0.8, 0.8, 0.95];
    const r = setup({ extra: (_a, n) => [{ type: "usage", quotaUtilization: q[Math.min(n - 1, 3)] }] });
    const room = r.create({ agents: AGENTS.slice(0, 1), turnCap: 1 });
    // A lone member only answers others, so keep giving it something to answer.
    room.on((e) => {
      if (e.event === "room.event" && e.data.type === "message" && e.data.from === "arch") room.post("go on");
    });
    room.resume();
    await room.settled();
    const budget = room.store.events().filter((e) => e.type === "budget");
    expect(budget.map((e) => e.type === "budget" && e.level)).toEqual(["warn", "stop"]);
    expect(room.state).toBe("paused");
    expect(room.store.events().find((e) => e.type === "paused")).toMatchObject({ reason: "budget: mock at 95% of its quota window" });
    expect(r.memberCalls().length).toBe(4);
  });
});
