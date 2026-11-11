import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readCalls, stateDir, type CallRow } from "../src/improve/calls.js";
import { checkReply, fingerprint } from "../src/improve/purposes.js";
import { analyze, autoReport, diagnosePrompt, formatHealth } from "../src/improve/report.js";
import { messages, rig } from "./roomRig.js";

describe("prompt rules", () => {
  it("catches a card that runs long", () => {
    const good = "Kimi found that resizing deletes content. It breaks undo.\n\n- shrink drops tiles\n- undo can't restore them";
    expect(checkReply("card", good)).toEqual([]);
    const bad = `Kimi found a thing. It matters. Here is why. And more.\n\n- a\n- b\n- c\n- d\n- e\n\n\`\`\`\n1\n2\n3\n4\n5\n6\n7\n\`\`\``;
    expect(checkReply("card", bad)).toEqual(expect.arrayContaining(["4 sentences in the paragraph, asked for at most two", "5 bullets, asked for two or three", "diagram of 7 lines, asked for at most five"]));
  });

  it("catches long gists, unknown actions, and empty replies", () => {
    expect(checkReply("highlights", '{"highlights":[{"msg":3,"gist":"found that the resize step silently deletes all content outside"}]}')).toEqual(["1 gist over 8 words"]);
    expect(checkReply("highlights", "sure!")).toEqual(["no JSON highlights list"]);
    expect(checkReply("assistant.watch", "Fine.\n>> hire: x | claude | r | p | w\n>> fire: kimi")).toEqual(['unknown action ">> fire"']);
    expect(checkReply("assistant.watch", "Fine.\n>> write: plan | v1\n# Plan\nlots of words here\n>> end")).toEqual([]);
    expect(checkReply("chair", "   ")).toEqual(["empty reply"]);
  });

  it("versions each prompt by its own code", () => {
    expect(fingerprint("card")).toMatch(/^[0-9a-f]{8}$/);
    expect(fingerprint("card")).toBe(fingerprint("card"));
    expect(fingerprint("card")).not.toBe(fingerprint("highlights"));
  });

  it("flags action lines whose arguments the engine would silently drop", () => {
    expect(checkReply("assistant.watch", "Fine.\n>> parallel: lots | why")).toEqual([">> parallel needs a number"]);
    expect(checkReply("assistant.watch", "Fine.\n>> hire: scout | claude | role")).toEqual([">> hire needs: id | cli model | role | persona | why"]);
    expect(checkReply("assistant.watch", "Fine.\n>> withdraw: abc")).toEqual([">> withdraw needs suggestion numbers"]);
    expect(checkReply("assistant.watch", "Fine.\n>> swap: sam")).toEqual([">> swap needs: member | cli model | why"]);
    expect(checkReply("chair", "Agreed.\n>> accept: plan")).toEqual([">> accept needs a doc and version, like '>> accept: plan v2'"]);
    // The engine's own examples all pass, and a document's body isn't action lines.
    expect(
      checkReply(
        "assistant.watch",
        "Fine.\n>> parallel: 4 | more voices\n>> hire: lit-scout | claude sonnet | literature scout | reads widely | prior art\n>> export: research-plan | docs/plan.md | the record\n>> write: plan | v1\ninside the document: >> parallel: lots\n>> end",
      ),
    ).toEqual([]);
  });
});

describe("the call log", () => {
  it("keeps each call with its prompt and the message it became, and shows the prompt behind a message", async () => {
    const r = rig({ floor: () => [], member: (a) => (a === "skeptic" ? "Two sentences. Of substance." : "PASS") });
    try {
      const room = r.create({ topic: undefined });
      room.resume();
      room.post("@skeptic what would break?");
      await room.settled();
      const { calls } = readCalls(room.store.dir);
      const said = messages(room).find((e) => e.type === "message" && e.from === "skeptic")!;
      const turn = calls.find((c) => c.agent === "skeptic")!;
      expect(turn).toMatchObject({ role: "member", purpose: "member", version: fingerprint("member"), cli: "mock", reply: "Two sentences. Of substance.", seq: said.seq });
      expect(turn.prompt).toMatch(/what would break/);
      // The persona is the system prompt, kept once by hash.
      expect(readFileSync(join(room.store.dir, "prompts", `${turn.system}.txt`), "utf8")).toMatch(/skeptic|Skeptic/);
      const md = room.promptFor(said.seq);
      expect(md).toMatch(/^# The prompt behind #\d+/);
      expect(md).toMatch(/what would break/);
      expect(() => room.promptFor(9999)).toThrow();
      expect(room.improve()).toMatch(/Prompt health in #/);
    } finally {
      await r.closeAll();
    }
  });
});

let n = 0;
function row(o: Partial<CallRow> & { purpose: CallRow["purpose"] }): CallRow {
  n++;
  return { n, ts: 1_000_000 + n * 1000, ms: 2000, agent: "assistant", role: "support", version: "v1", cli: "claude", system: "s", prompt: "p", reply: "r", ...o };
}

function roomDir(rows: CallRow[], events: object[] = []): string {
  const dir = join(mkdtempSync(join(tmpdir(), "quorum-improve-")), "proj", ".quorum", "rooms", "r1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "room.json"), JSON.stringify({ name: "probe" }));
  writeFileSync(join(dir, "calls.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(join(dir, "events.jsonl"), events.map((e, i) => JSON.stringify({ seq: i + 1, ts: new Date(2_000_000 + i).toISOString(), ...e })).join("\n") + "\n");
  return dir;
}

describe("the prompt-health report", () => {
  it("flags a prompt whose replies break its rules, and shows a prompt edit helped", () => {
    const bad = (v: string) => row({ purpose: "card", version: v, problems: ["5 bullets, asked for two or three"] });
    const ok = (v: string) => row({ purpose: "card", version: v });
    const batch = (v: string, nBad: number, nOk: number) => [...Array.from({ length: nBad }, () => bad(v)), ...Array.from({ length: nOk }, () => ok(v))];
    // Ten calls per version: below that a rate says more about luck than the prompt. The off-format
    // finding reads the latest version; the comparison needs both sides at ten.
    const before = roomDir([...batch("v1", 9, 1), ...batch("v2", 3, 7)]);
    const h = analyze([before]);
    const card = h.purposes.find((p) => p.purpose === "card")!;
    expect(card.versions.map((v) => [v.version, v.calls, v.offFormat])).toEqual([["v1", 10, 9], ["v2", 10, 3]]);
    expect(card.versions[0].problems).toEqual([["N bullets, asked for two or three", 9]]);
    expect(h.findings).toContainEqual({ purpose: "card", level: "ok", text: "Improved after the prompt changed (v1 → v2): off-format 90% → 30%." });
    expect(h.findings).toContainEqual({ purpose: "card", level: "watch", text: "3 of 10 replies broke the prompt's rules: N bullets, asked for two or three (3)." });
    const md = formatHealth(h);
    expect(md).toMatch(/\| \*\*card\*\* \| v2 \| 10 \| 0 \| 30% \|/);
    expect(md).toMatch(/engine\/src\/room\/floor.ts highlightCardPrompt/);
    expect(diagnosePrompt(h)).toMatch(/## card: the hover card/);

    const worse = roomDir([...batch("v1", 0, 10), ...batch("v2", 6, 4)]);
    expect(analyze([worse]).findings).toContainEqual({ purpose: "card", level: "poor", text: "Got worse after the prompt changed (v1 → v2): off-format 0% → 60%." });
  });


  it("keeps a mostly-accepted prompt at watch, not poor, however its replies are shaped", () => {
    const rows = Array.from({ length: 12 }, (_, i) => row({ purpose: "assistant.watch", version: "v9", ts: 1_000_000 + i * 1000, problems: ['unknown action ">> fire"'] }));
    const dir = roomDir(rows, [1, 2, 3, 4, 5].flatMap((id) => [{ type: "suggestion", id, from: "assistant", action: "add", args: [], why: "" }, { type: "suggestion.resolved", id, accepted: id <= 4 }]));
    const h = analyze([dir]);
    expect(h.findings).toContainEqual(
      expect.objectContaining({ purpose: "assistant.watch", level: "watch", text: expect.stringMatching(/12 of 12 replies broke the prompt's rules.*The human still accepted 4 of 5 suggestions/) }),
    );
    expect(h.findings.find((f) => f.purpose === "assistant.watch")?.level).not.toBe("poor");
  });

  it("credits suggestions to the assistant's prompt, counts passes against the floor, and quotes pushback", () => {
    const watch = row({ purpose: "assistant.watch", ts: 1000, ms: 10 });
    const passes = Array.from({ length: 10 }, (_, i) => row({ purpose: "member", agent: "kimi", role: "member", reply: i < 5 ? "PASS" : "A view." }));
    const dir = roomDir([watch, ...passes], [
      ...[1, 2, 3, 4].flatMap((id) => [{ type: "suggestion", id, from: "assistant", action: "add", args: [], why: "" }, { type: "suggestion.resolved", id, accepted: id === 1 }]),
      { type: "message", from: "human", to: "assistant", text: "That card is way too wordy and confusing." },
    ]);
    const h = analyze([dir]);
    const w = h.purposes.find((p) => p.purpose === "assistant.watch")!.versions[0];
    expect(w.outcome).toBe("4 suggestions: 1 accepted, 3 declined, 0 withdrawn");
    expect(h.findings.map((f) => f.text)).toEqual(expect.arrayContaining(["The human declined 3 of 4 suggestions they answered.", "5 of 10 member turns were passes: the floor woke members who had nothing to add."]));
    expect(h.pushback).toEqual([{ room: "proj/probe", seq: 9, text: "That card is way too wordy and confusing." }]);
  });

  it("writes a daily report and mails Quorum's developers only about prompts newly flagged", () => {
    const rows = Array.from({ length: 40 }, (_, i) => row({ purpose: "card", ...(i % 2 ? { problems: ["5 bullets, asked for two or three"] } : {}) }));
    const dir = roomDir(rows);
    const root = mkdtempSync(join(tmpdir(), "quorum-src-"));
    mkdirSync(join(root, "engine", "src", "improve"), { recursive: true });
    const day = Date.parse("2026-11-02T12:00:00Z");
    const file = autoReport({ now: day, root, rooms: [dir] })!;
    expect(file).toMatch(/2026-11-02\.md$/);
    expect(readFileSync(file, "utf8")).toMatch(/✗ \*\*card:\*\* 20 of 40 replies broke the prompt's rules/);
    const mail = () => readdirSync(join(root, ".quorum", "mail")).filter((f) => f.endsWith(".md") && f !== "README.md");
    expect(mail()).toHaveLength(1);
    expect(readFileSync(join(root, ".quorum", "mail", mail()[0]), "utf8")).toMatch(/to: all\nfrom: quorum[\s\S]*Prompt health: 1 prompt needs work/);
    // Too soon: nothing. A day later with no new calls: nothing.
    expect(autoReport({ now: day + 3600_000, root, rooms: [dir] })).toBeUndefined();
    expect(autoReport({ now: day + 2 * 86_400_000, root, rooms: [dir] })).toBeUndefined();
    // New calls, same finding: a report, but no second mail.
    writeFileSync(join(dir, "calls.jsonl"), [...rows, ...rows.map((r) => ({ ...r, n: r.n + 1000 }))].map((r) => JSON.stringify(r)).join("\n") + "\n");
    expect(autoReport({ now: day + 3 * 86_400_000, root, rooms: [dir] })).toBeDefined();
    expect(mail()).toHaveLength(1);
    expect(existsSync(join(root, ".quorum", "mail", "README.md"))).toBe(true);
  });

  it("does not flag a prompt on a handful of calls, and does not mail about one", () => {
    const bad = () => row({ purpose: "card", problems: ["5 bullets, asked for two or three"] });
    const h = analyze([roomDir([bad(), bad(), bad(), row({ purpose: "card" })])]);
    expect(h.findings.filter((f) => f.purpose === "card")).toEqual([]);
    expect(formatHealth(h)).toMatch(/\| \*\*card\*\* \| v1 \| 4 \| 0 \| too few \|/);

    // Enough new calls for the daily report, but the only off-format prompt has too few: no mail.
    // (The daily-report test above left its own last-run marker in the sandboxed state dir.)
    rmSync(join(stateDir(), "improve", "last.json"), { force: true });
    const filler = Array.from({ length: 36 }, (_, i) => row({ purpose: "member", agent: "kimi", role: "member", ts: 3_000_000 + i * 1000, reply: "A view." }));
    const dir = roomDir([bad(), bad(), bad(), row({ purpose: "card" }), ...filler].map((r, i) => ({ ...r, n: i + 1 })));
    const root = mkdtempSync(join(tmpdir(), "quorum-src-"));
    mkdirSync(join(root, "engine", "src", "improve"), { recursive: true });
    expect(autoReport({ now: Date.parse("2026-11-08T12:00:00Z"), root, rooms: [dir] })).toBeDefined();
    const mail = join(root, ".quorum", "mail");
    expect(existsSync(mail) ? readdirSync(mail).filter((f) => f.endsWith(".md") && f !== "README.md") : []).toEqual([]);
  });
});
