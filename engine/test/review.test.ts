import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { floorPrompt } from "../src/room/floor.js";
import { parseSetup, SETUP_SYSTEM } from "../src/room/prompts.js";
import { CHAIR_SYSTEM, chairPrompt, memberRules, personaDraftPrompt, setupPrompt, scribePrompt } from "../src/room/prompts.js";
import { changedSections, lineDiff, sections, sectionText, unifiedDiff } from "../src/room/review.js";
import { ENGINE_BUILD } from "../src/room/room.js";
import { messages, rig } from "./roomRig.js";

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

const V1 = "# Plan\n\n## Cache\nUse an LRU.\n\n## Rollout\nShip it.";
const V2 = "# Plan\n\n## Cache\nUse an LRU with a 30 s TTL.\n\n## Rollout\nShip it.";

/** arch drafts plan v1, answers questions, and saves v2 when asked to revise; skeptic passes. */
const author = (agent: string, n: number, prompt: string) => {
  if (agent !== "arch") return "PASS";
  if (n === 1) return { tools: [["doc_draft", { name: "plan", kind: "plan", text: V1 }]] as [string, Record<string, unknown>][], say: "Drafted plan v1." };
  if (prompt.includes("please revise")) return { tools: [["doc_draft", { name: "plan", kind: "plan", text: V2, note: "TTL" }]] as [string, Record<string, unknown>][], say: "Saved v2 with the TTL." };
  if (prompt.includes("Question about plan")) return "An LRU because reads are 90% by id.";
  return "PASS";
};

/** A room where arch drafted the plan and the Chair put v1 up for review. */
async function underReview() {
  const r = setup({ member: author, chair: ["Agreed.\n>> accept: plan v1", "PASS"] });
  const room = r.create({ parallel: 1 });
  room.resume();
  await room.settled();
  return { r, room };
}

describe("document review", () => {
  it("the Chair only puts a version up for review, and the status says so", async () => {
    const { room } = await underReview();
    expect(room.docs()[0]).toMatchObject({ slug: "plan", version: 1, ready: 1, by: "arch" });
    expect(room.docs()[0].accepted).toBeUndefined();
    expect(room.state).toBe("paused");
    expect(room.status().line).toBe("paused · review plan v1");
    expect(room.status().detail).toContain("Waiting on the human: review of plan v1.");
  });

  it("approving accepts the version, closes open workstreams, and offers an export path", async () => {
    const { room } = await underReview();
    const ws = room.workstream("Edge cases", "a list", ["skeptic"]);
    room.pause();
    expect(room.review("plan", "approve")).toEqual({ version: 1, exportPath: "docs/plan.md" });
    expect(room.docs()[0]).toMatchObject({ accepted: 1, reviewed: 1 });
    expect(room.workstreams().find((w) => w.thread === ws)?.settled).toBe(true);
    expect(room.store.events().filter((e) => e.type === "doc.accepted")).toMatchObject([{ slug: "plan", version: 1, by: "human" }]);
    expect(room.status().line).not.toContain("review");
  });

  it("a question goes to the authors, and the room pauses again once it's answered", async () => {
    const { room } = await underReview();
    room.review("plan", "clarify", { section: "Cache", text: "why an LRU?" });
    await room.settled();
    const ask = messages(room).find((e) => e.type === "message" && e.from === "human" && e.text.includes("Question about"));
    expect(ask && ask.type === "message" && ask.text).toBe('@arch Question about plan v1, section "Cache". Answer it; change the document only if the answer shows it\'s wrong.\n\nwhy an LRU?');
    expect(messages(room).some((e) => e.type === "message" && e.from === "arch" && e.text.includes("90% by id"))).toBe(true);
    expect(room.state).toBe("paused");
    expect(room.store.events().filter((e) => e.type === "paused").at(-1)).toMatchObject({ reason: "review: answers on plan" });
    // Still the same version under review.
    expect(room.docs()[0]).toMatchObject({ version: 1, ready: 1, reviewed: 1 });
  });

  it("changes go to the latest author, and the new version comes back for review", async () => {
    const { room } = await underReview();
    room.review("plan", "revise", { section: "Cache", text: "add a TTL" });
    await room.settled();
    expect(room.docs()[0]).toMatchObject({ version: 2, ready: 2, reviewed: 1 });
    expect(room.state).toBe("paused");
    expect(room.store.events().filter((e) => e.type === "paused").at(-1)).toMatchObject({ reason: "ready for review: plan v2" });
  });

  it("refuses feedback with nothing in it, and unknown documents or versions", async () => {
    const { room } = await underReview();
    expect(() => room.review("plan", "revise", { text: " " })).toThrow("say what to change");
    expect(() => room.review("nope", "approve")).toThrow('no document "nope"');
    expect(() => room.review("plan", "approve", { version: 9 })).toThrow("plan has no v9");
  });

  it("the assistant sees the open document, the section, and the diff from the last reviewed version", async () => {
    const r = setup({ member: author, chair: ["Agreed.\n>> accept: plan v1", "PASS"], assistant: ["The TTL bounds staleness."] });
    const room = r.create({ parallel: 1 });
    room.resume();
    await room.settled();
    room.review("plan", "revise", { text: "add a TTL" });
    await room.settled();
    await room.ask("why the TTL?", undefined, { slug: "plan", version: 2, section: "Cache" });
    const prompt = r.calls.filter((c) => c.agent === "assistant").at(-1)!.prompt;
    expect(prompt).toContain('The human has plan v2 open for review and is looking at the section "Cache".');
    expect(prompt).toContain("That section:\n\n## Cache\nUse an LRU with a 30 s TTL.");
    expect(prompt).toContain("What changed since v1, the version they last reviewed:");
    expect(prompt).toContain("+ Use an LRU with a 30 s TTL.");
    expect(prompt).toContain("Live state (from the engine, always current):\nRoom: paused (ready for review: plan v2).");
  });
});

describe("Chair accept and nudges", () => {
  /** arch drafts plan v1 and answers the Chair's private nudge; skeptic passes. */
  const nudged = (agent: string, n: number, prompt: string) => {
    if (agent !== "arch") return "PASS";
    if (n === 1) return { tools: [["doc_draft", { name: "plan", kind: "plan", text: V1 }]] as [string, Record<string, unknown>][], say: "Drafted plan v1." };
    if (prompt.includes("wrote to you privately")) return "p99 reads are 2 s, so the 30 s TTL bounds staleness.";
    return "PASS";
  };

  it("an accept in a reply that also nudges puts the version up without pausing the room on its own check", async () => {
    const r = setup({ member: nudged, chair: ["Agreed.\n>> accept: plan v1\n>> nudge: arch | name the numbers behind the TTL", "PASS"] });
    const room = r.create({ parallel: 1 });
    room.resume();
    await room.settled();
    expect(room.docs()[0]).toMatchObject({ slug: "plan", version: 1, ready: 1 });
    expect(room.state).not.toBe("paused");
    const nudge = messages(room).find((e) => e.type === "message" && e.from === "chair");
    expect(nudge).toMatchObject({ to: "arch", text: "name the numbers behind the TTL" });
    // The nudge is answered privately, and only then may the room quiet down unpaused.
    expect(messages(room).some((e) => e.type === "message" && e.from === "arch" && e.text.includes("p99"))).toBe(true);
  });

  it("the Chair's prompt lists a nudge no member has answered, and its roster says who can call tools", async () => {
    const r = setup({
      member: (a, n) => (a === "arch" && n === 1 ? ({ tools: [["doc_draft", { name: "plan", kind: "plan", text: V1 }]], say: "Drafted plan v1." } as never) : "PASS"),
      chair: ["PASS", ">> nudge: arch | name the numbers behind the TTL", "PASS"],
    });
    const room = r.create({ parallel: 1 });
    room.resume();
    await room.settled();
    await room.runChair("regular check-in");
    await room.settled();
    const nudge = messages(room).find((e) => e.type === "message" && e.from === "chair");
    expect(nudge).toMatchObject({ to: "arch" });
    await room.runChair("regular check-in");
    await room.settled();
    const prompt = r.calls.filter((c) => c.agent === "chair").at(-1)!.prompt;
    expect(prompt).toContain(`Your private nudges no member has answered yet`);
    expect(prompt).toContain(`#${nudge!.seq} arch: name the numbers behind the TTL`);
    // The Chair sees its own nudge in recent activity (arch's view of it is private), and the roster names each harness's tools.
    expect(prompt).toContain(`Recent activity (your private nudges and members' replies to you included)`);
    expect(prompt).toMatch(/\(mock; room tools \(docs, dm, mail\)\)/);
  });

  it("an answered nudge drops off the Chair's list, but the exchange stays in its view", async () => {
    const r = setup({ member: nudged, chair: ["PASS", ">> nudge: arch | name the numbers behind the TTL", "PASS"] });
    const room = r.create({ parallel: 1 });
    room.resume();
    await room.settled();
    await room.runChair("regular check-in");
    await room.settled();
    const last = r.calls.filter((c) => c.agent === "chair").at(-1)!.prompt;
    expect(last).not.toContain("Your private nudges");
    // The Chair isn't a member, so arch's answer landed in the room; the Chair's own nudge was private and stays visible to it.
    expect(last).toContain("p99 reads are 2 s");
    expect(last).toContain("→ arch (private)");
  });
});

const BRIEF = "**What it is:** a plan for the cache; nothing is built yet.\n**What it says:**\n- use an LRU\n**If you approve:** someone still has to build it.";


describe("the brief", () => {
  it("the assistant writes a plain-English brief of each version that comes up for review", async () => {
    const r = setup({ member: author, chair: ["Agreed.\n>> accept: plan v1", "PASS"], assistant: [BRIEF] });
    const room = r.create({ parallel: 1 });
    room.resume();
    await room.settled();
    expect(room.briefOf("plan", 1)).toBe(BRIEF);
    // Opening it again doesn't write another; a draft nobody put up for review doesn't get one.
    expect(room.ensureBrief("plan", 1)).toBe(false);
    room.writeDoc("plan", "# Plan\n\nDraft two.", "arch");
    expect(room.ensureBrief("plan", 2)).toBe(false);
    const prompt = r.calls.find((c) => c.agent === "assistant" && c.prompt.includes("Write them a brief"))!.prompt;
    expect(prompt).toContain("## Cache\nUse an LRU.");
    expect(prompt).toContain("whether it records things already done or proposes things nobody has done yet");
    // Members never see it; it's for the human.
    expect(r.memberCalls().some((c) => c.prompt.includes("nothing is built yet"))).toBe(false);
  });
});

describe("after approval", () => {
  it("offers the path a pending export suggestion named, and exporting withdraws the other copies", async () => {
    const { room } = await underReview();
    (room as any).suggest("assistant", "export", ["plan", "docs/research/plan.md"], "publish it");
    (room as any).suggest("assistant", "export", ["plan", "docs/plan-copy.md"], "publish it again");
    expect(room.review("plan", "approve").exportPath).toBe("docs/research/plan.md");
    expect(room.exportDoc("plan", "docs/research/plan.md")).toBe("docs/research/plan.md");
    expect(room.pending().filter((s) => s.action === "export")).toEqual([]);
    expect(room.store.events().filter((e) => e.type === "doc.exported")).toMatchObject([{ slug: "plan", version: 1, path: "docs/research/plan.md" }]);
    // The next time, it goes where it went before.
    expect((room as any).exportPathFor("plan")).toBe("docs/research/plan.md");
  });

  it("approving an export suggestion resolves it once, as approved", async () => {
    const { room } = await underReview();
    room.review("plan", "approve");
    (room as any).suggest("assistant", "export", ["plan", "docs/plan.md"], "publish it");
    const id = room.pending().find((s) => s.action === "export")!.id;
    await room.resolve(id, true);
    expect(room.store.events().filter((e) => e.type === "suggestion.resolved" && e.id === id)).toMatchObject([{ accepted: true }]);
  });

  it("hands the document to the project's agents as mail, with the brief and where to read it", async () => {
    const r = setup({ member: author, chair: ["Agreed.\n>> accept: plan v1", "PASS"], assistant: [BRIEF] });
    const room = r.create({ parallel: 1 });
    room.resume();
    await room.settled();
    room.review("plan", "approve");
    room.exportDoc("plan", "docs/plan.md");
    const { file, path } = room.handoff("plan");
    expect(path).toBe("docs/plan.md");
    const mail = readFileSync(join(r.repo, ".quorum", "mail", file), "utf8");
    expect(mail).toContain("Carry out plan v1");
    expect(mail).toContain("Read it: docs/plan.md");
    expect(mail).toContain("nothing is built yet");
    expect(room.store.events().filter((e) => e.type === "mail.out")).toMatchObject([{ to: "all", by: "human" }]);
  });

  it("a version accepted before briefs existed gets one when it's opened", async () => {
    const { room } = await underReview(); // its assistant has nothing to say, so v1 has no brief
    expect(room.briefOf("plan", 1)).toBeUndefined();
    expect(room.ensureBrief("plan", 1)).toBe(true);
  });

  it("an export from before the event existed still counts", async () => {
    const { room } = await underReview();
    room.review("plan", "approve");
    (room as any).log({ type: "aside", from: "assistant", text: "Exported plan to docs/old/plan.md.", kind: "note" });
    expect(room.handoff("plan").path).toBe("docs/old/plan.md");
    expect((room as any).exportPathFor("plan")).toBe("docs/old/plan.md");
  });

  it("an approved version's brief says what's left, not what approving would mean", async () => {
    const r = setup({ member: author, chair: ["Agreed.\n>> accept: plan v1", "PASS"] });
    const room = r.create({ parallel: 1 });
    room.resume();
    await room.settled();
    room.review("plan", "approve");
    room.ensureBrief("plan", 1);
    await room.settled();
    const prompt = r.calls.filter((c) => c.agent === "assistant" && c.prompt.includes("Write them a brief")).at(-1)!.prompt;
    expect(prompt).toContain("was approved, and the human is reading it again");
    expect(prompt).toContain("**Now that it's approved:**");
  });

  it("without an export, the mail points at the channel's own copy", async () => {
    const { room } = await underReview();
    room.review("plan", "approve");
    expect(room.handoff("plan").path).toMatch(/^\.quorum\/rooms\/.+\/outputs\/plan\/v1\.md$/);
  });
});

describe("pausing", () => {
  it("the assistant's pause lets the turns underway finish; nothing is cut off", async () => {
    const r = setup({ delayMs: 30 });
    const room = r.create({ parallel: 2 });
    room.resume();
    await new Promise((res) => setTimeout(res, 10));
    room.pauseAfterTurns("assistant: converged");
    expect(room.status().line).toContain("pausing when they finish");
    await room.settled();
    const es = room.store.events();
    expect(es.filter((e) => e.type === "turn.aborted")).toEqual([]);
    const paused = es.findIndex((e) => e.type === "paused");
    expect(es.slice(0, paused).filter((e) => e.type === "message" && e.from !== "human").length).toBe(2);
    // The pick that never got its turn stays owed, and the pause says so.
    expect(es[paused]).toMatchObject({ reason: expect.stringMatching(/^assistant: converged — flagged: 1 question still owed \(#6 to (?:arch|skeptic)\)$/) });
  });

  it("the human's pause cuts turns off at once, and says so in the log", async () => {
    const r = setup({ delayMs: 30 });
    const room = r.create({ parallel: 1 });
    room.resume();
    await new Promise((res) => setTimeout(res, 10));
    room.pause();
    await room.settled();
    expect(room.store.events().filter((e) => e.type === "turn.aborted")).toMatchObject([{ reason: "paused by the human", replyTo: 3 }]);
  });
});

describe("support calls", () => {
  it("floor, scribe and Chair run without tools or the file-access note; the assistant keeps both", async () => {
    const r = setup({ member: author, chair: ["Agreed.\n>> accept: plan v1", "PASS"] });
    const room = r.create({ parallel: 1 });
    room.resume();
    await room.settled();
    const chair = r.calls.find((c) => c.agent === "chair")!;
    expect(chair.opts?.noTools).toBe(true);
    expect(chair.opts?.systemPrompt).not.toContain("You can read files");
    const assistant = r.calls.find((c) => c.agent === "assistant")!;
    expect(assistant.opts?.noTools).toBeUndefined();
    expect(assistant.opts?.systemPrompt).toContain("only the human puts one into the project");
  });

  it("the floor sees who is already queued", () => {
    const view = { topic: "t", topics: [], docs: [], members: ["arch", "skeptic"] };
    const p = floorPrompt({ view, members: [{ id: "arch", role: "a" }, { id: "skeptic", role: "s" }], speaking: ["arch"], queued: ["skeptic"], fresh: [], recent: [], max: 2 });
    expect(p).toContain("- arch: a (speaking right now)");
    expect(p).toContain("- skeptic: s (already queued to speak)");
  });

  it("each sitting records the engine build that ran it", async () => {
    const { room } = await underReview();
    room.startSitting();
    expect(ENGINE_BUILD).toMatch(/^[0-9a-f]{7}/);
    expect(room.store.sittings().at(-1)?.engine).toBe(ENGINE_BUILD);
  });

  it("setup that still has questions doesn't propose a plan yet", () => {
    const p = parseSetup("Which mode?\n>> question: Mode | What kind of work?\n>> option: Research | open\n>> option: Review | go/no-go\n>> member: arch | claude | architect");
    expect(p.questions).toHaveLength(1);
    expect(p.proposal).toBeUndefined();
  });
});

describe("the web", () => {
  it("is on for every member by default, who are told how to use it", async () => {
    const r = setup({ member: (agent, n) => (n === 1 ? `${agent} first` : "PASS") });
    const room = r.create({ parallel: 1 });
    expect(room.store.config().agents.every((a) => a.web !== false)).toBe(true);
    room.resume();
    await room.settled();
    expect(r.memberCalls().length).toBeGreaterThan(0);
    for (const c of r.memberCalls()) {
      expect(c.opts?.web).toBe(true);
      expect(c.opts?.systemPrompt).toContain("never put project contents into a URL");
    }
    expect(room.store.events().filter((e) => e.type === "agent.web")).toEqual([]);
  });

  it("the human can take it away from one member, who then hears nothing about it", async () => {
    const r = setup({ member: (agent, n) => (n === 1 ? `${agent} first` : "PASS") });
    const room = r.create({ parallel: 1 });
    room.setWeb("arch", false, "human");
    room.resume();
    await room.settled();
    const arch = r.memberCalls().find((c) => c.agent === "arch")!;
    expect(arch.opts?.web).toBeUndefined();
    expect(arch.opts?.systemPrompt).not.toContain("search and fetch the web");
    const skeptic = r.memberCalls().find((c) => c.agent === "skeptic")!;
    expect(skeptic.opts?.web).toBe(true);
    expect(room.store.events().filter((e) => e.type === "agent.web")).toMatchObject([{ agent: "arch", on: false, by: "human" }]);
  });

  it("the assistant can only suggest taking it away; approving does", async () => {
    const r = setup();
    const room = r.create();
    (room as any).assistantActions([{ verb: "web", args: ["skeptic"], why: "it keeps quoting forums" }]);
    const s = room.pending().find((x) => x.action === "web")!;
    expect(s.args).toEqual(["skeptic"]);
    expect(room.store.config().agents.find((a) => a.id === "skeptic")?.web).toBeUndefined();
    await room.resolve(s.id, true);
    expect(room.store.config().agents.find((a) => a.id === "skeptic")?.web).toBe(false);
  });

  it("is on for the assistant by default, who is told the same rules", async () => {
    const r = setup({ assistant: ["Nothing to flag."] });
    const room = r.create();
    await room.ask("where do things stand?");
    const a = r.calls.find((c) => c.agent === "assistant")!;
    expect(a.opts?.web).toBe(true);
    expect(a.opts?.systemPrompt).toContain("never put project contents into a URL");
  });

  it("the human can take it away from the assistant for a room, and put it back", async () => {
    const r = setup({ assistant: ["Nothing to flag.", "Nothing to flag."] });
    const room = r.create();
    room.setWeb("assistant", false, "human");
    expect(room.store.config().support.assistant.web).toBe(false);
    await room.ask("where do things stand?");
    const a = r.calls.find((c) => c.agent === "assistant")!;
    expect(a.opts?.web).toBeUndefined();
    expect(a.opts?.systemPrompt).not.toContain("search and fetch the web");
    room.setWeb("assistant", true, "human");
    await room.ask("and now?");
    expect(r.calls.filter((c) => c.agent === "assistant").at(-1)?.opts?.web).toBe(true);
    expect(room.store.config().support.assistant.web).toBeUndefined();
    expect(room.store.events().filter((e) => e.type === "agent.web")).toMatchObject([
      { agent: "assistant", on: false, by: "human" },
      { agent: "assistant", on: true, by: "human" },
    ]);
  });

  it("a plan can mark a seat -web, and the old +web still parses", () => {
    const off = parseSetup(">> channel: c | t\n>> member: hermit | claude sonnet -web | Formal verifier | Proves things offline.");
    expect(off.proposal?.members[0]).toMatchObject({ id: "hermit", cli: "claude", model: "sonnet", web: false });
    const on = parseSetup(">> channel: c | t\n>> member: scout | claude sonnet +web | Literature scout | Finds prior work.");
    expect(on.proposal?.members[0]).toMatchObject({ id: "scout", cli: "claude", model: "sonnet", web: true });
  });
});

describe("framing", () => {
  it("members and the assistant are told the channel works for its own project", async () => {
    const r = setup({ member: (agent, n) => (n === 1 ? `${agent} first` : "PASS") });
    const room = r.create({ parallel: 1 });
    room.resume();
    await room.settled();
    expect(r.memberCalls()[0].opts?.systemPrompt).toContain(`This channel works for the project at \`${r.repo}\``);
  });

  it("the planner turns lessons from another project into changes here, asking only when it's ambiguous", () => {
    expect(SETUP_SYSTEM).toContain("what happened there is evidence: its lessons become changes here");
    expect(SETUP_SYSTEM).toContain("ask one question about which project the results are for");
  });
});

describe("live state", () => {
  it("names who is mid-turn and who is queued, and what each is answering", async () => {
    const r = setup({ delayMs: 30 });
    const room = r.create({ parallel: 1 });
    room.resume();
    await new Promise((res) => setTimeout(res, 10));
    const { detail, line } = room.status();
    expect(detail).toMatch(/Mid-turn now: (arch|skeptic) answering #3\./);
    expect(detail).toMatch(/Queued to speak next: (arch|skeptic) answering #3/);
    expect(line).toMatch(/^(arch|skeptic) speaking · 1 queued$/);
    room.pause();
    await room.settled();
  });
});

describe("the floor", () => {
  it("doesn't pick a member again while it's already answering the same sender", async () => {
    const r = setup({
      delayMs: 20,
      member: (agent, n) => (agent === "arch" && n === 1 ? "Use an LRU." : "PASS"),
      chair: ["Skeptic, your view on the plan?\n>> nudge: skeptic | weigh in on the plan", "PASS"],
    });
    const room = r.create({ parallel: 2 });
    room.resume();
    await room.settled();
    // The nudge started skeptic's turn; the Chair's public message right after must not queue a second one.
    const after = r.calls.findIndex((c) => c.agent === "chair");
    expect(r.calls.slice(after).filter((c) => c.agent === "skeptic")).toHaveLength(1);
  });
});

describe("review helpers", () => {
  it("finds sections outside code fences and their text", () => {
    const t = "# A\nx\n```\n# not a heading\n```\n## B\ny\n# C\nz";
    expect(sections(t).map((s) => s.title)).toEqual(["A", "B", "C"]);
    expect(sectionText(t, "B")).toBe("## B\ny");
    expect(sectionText(t, "A")).toBe("# A\nx\n```\n# not a heading\n```\n## B\ny");
  });

  it("diffs lines and names the changed sections", () => {
    expect(lineDiff("a\nb\nc", "a\nB\nc")).toEqual([
      { op: " ", text: "a" },
      { op: "-", text: "b" },
      { op: "+", text: "B" },
      { op: " ", text: "c" },
    ]);
    expect(unifiedDiff(V1, V2, 0)).toBe("- Use an LRU.\n+ Use an LRU with a 30 s TTL.");
    expect(changedSections(V1, V2)).toEqual(["Cache"]);
  });
});

describe("prompt rules from the persona-prompt review", () => {
  const view = { topic: "pick a cache", topics: [], docs: [], members: ["arch"] } as never;

  it("members read before writing a document, defer to the merger, and don't echo the doc", () => {
    const rules = memberRules(true);
    expect(rules).toMatch(/read_doc on it right before/);
    expect(rules).toMatch(/when someone else is the designated merger, post your section in chat instead/);
    expect(rules).toMatch(/at most four bullets, never pasting the document into chat/);
  });

  it("members answer in one to three short paragraphs and back quantitative claims", () => {
    const rules = memberRules(true);
    expect(rules).toMatch(/one to three short paragraphs, under about 180 words unless someone asked for detail/);
    expect(rules).toMatch(/Don't make a quantitative claim \(power, timings, costs\) without the assumptions or measurements behind it/);
  });

  it("the scribe deletes resolved and superseded items instead of summarizing them", () => {
    const p = scribePrompt({ view, docs: [], recent: "(nothing)" });
    expect(p).toMatch(/Delete what no longer holds instead of summarizing it/);
    expect(p).toMatch(/a question closes \(and its open-questions\.md item goes\) when a suggestion is resolved, mail goes out, access is granted or a document is accepted/);
    expect(p).toMatch(/a decision line superseded by a later one is replaced, not kept beside it/);
    expect(p).toMatch(/open-questions\.md: only the questions still open/);
  });

  it("the Chair accepts only with every check closed, knows accept pauses the room, and checks the roster before reassigning", () => {
    expect(CHAIR_SYSTEM).toMatch(/no check you or a member asked for is still open/);
    expect(CHAIR_SYSTEM).toMatch(/pauses the room there/);
    expect(CHAIR_SYSTEM).toMatch(/don't reassign work on that claim: check the roster first/);
    const p = chairPrompt({ view, roster: "- arch (mock; room tools): 3 turns", signals: "none", recent: "(nothing)", reason: "check" });
    expect(p).toContain("Members, with turns taken, the tools each harness can call, and when each last spoke:");
    expect(p).toMatch(/>> accept[^\n]*the room pauses there/);
  });

  it("the Chair's prompt names its unanswered nudges", () => {
    const p = chairPrompt({ view, roster: "- arch: 3 turns", signals: "none", recent: "(nothing)", reason: "check", nudges: "- #12 arch: name the numbers" });
    expect(p).toContain("Your private nudges no member has answered yet");
    expect(p).toContain("#12 arch: name the numbers");
  });

  it("personas say what they stay out of and who they hand that work to", () => {
    const p = personaDraftPrompt({ line: "a power analyst", view, taken: [] });
    expect(p).toMatch(/what they stay out of, naming who they hand that work to/);
    const setup = setupPrompt({ repo: "/repo", members: [], channels: [], clis: ["mock"], personas: [], history: [] });
    expect(setup).toMatch(/plus what they stay out of and who they hand that work to/);
  });

  it("a sole integrator confirms every owner's deliverables, and reused members must fit the task", () => {
    const setup = setupPrompt({ repo: "/repo", members: [], channels: [], clis: ["mock"], personas: [], history: [] });
    expect(setup).toMatch(/they list each source's owned deliverables and get each owner's confirmation before calling a merge complete/);
    expect(setup).toMatch(/only when their persona fits this channel's task/);
    expect(SETUP_SYSTEM).toMatch(/Keep idea generation and integration in separate seats where you can/);
    expect(SETUP_SYSTEM).toMatch(/read each persona against this channel's actual task/);
  });
});
