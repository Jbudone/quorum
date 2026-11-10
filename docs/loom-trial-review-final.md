# Loom trial review: final merge

Citations: `R#n` = line n of `/home/jbud/.local/share/quorum/history/raw/projects/loom/rooms/2026-10-30-22-17-49-room/events.jsonl` (same as Loom event n; `T#n` in Part B is the same numbering). `F#` = timeline-failure-inventory v2. Code lines are pinned to Quorum `8521b90` unless stated. HEAD has moved since then (e.g. member readOnly is now room.ts:1179 and support readOnly room.ts:1456), so re-anchor before editing.

**Provenance correction (audit at a4177eed43c06abba05aaaae8790e4f4c106f96c):** metadata codeCommit=d8a78c7 identifies the target Loom repository revision associated with code-notes.md, not the Quorum engine revision. The marker is updated when the scribe writes code-notes.md, so it is not necessarily the target repo's room-opening revision either ([metadata](/home/jbud/.local/share/quorum/history/raw/projects/loom/rooms/2026-10-30-22-17-49-room/meta.json:6), [scribe tagging](/home/jbud/jdrive/jstuff/work/personal/quorum/engine/src/room/room.ts:1573), [conditional update](/home/jbud/jdrive/jstuff/work/personal/quorum/engine/src/room/room.ts:1580), [target-repo git command](/home/jbud/jdrive/jstuff/work/personal/quorum/engine/src/room/room.ts:1697), [stale-note check](/home/jbud/jdrive/jstuff/work/personal/quorum/engine/src/room/room.ts:1350)). The commit resolves in the Loom repository. The archived metadata does not identify the running engine revision; current-code scheduling explanations remain hypotheses consistent with the trial, not reproduced causes.

Scope: the supplied channel ran **18h48m55s** (R#1→R#219). The first member reply came 18h26m after open (R#114), and research ran 19m48s (R#114→R#218). This source does not establish a "30-hour trial" or a whole-trial dollar figure.

---

**Follow-up audit:** new usage/sitting records are present at 3c67bc0 ([schema](/home/jbud/jdrive/jstuff/work/personal/quorum/engine/src/room/ledger.ts:13), [recording](/home/jbud/jdrive/jstuff/work/personal/quorum/engine/src/room/room.ts:1270)); fix 7 below now targets their missing lifecycle/coverage fields. For fix 8, provenance must identify the loaded engine artifact even if another repository is current or the checkout moves after startup. The existing target-repo helper is not that identity source ([helper](/home/jbud/jdrive/jstuff/work/personal/quorum/engine/src/room/room.ts:1727)).

## Part A — Process track: ranked engine fixes

Ranking is by impact on what Loom actually received, then by cost. Effort: S = text/small code, M = scheduling/state work, L = design.

| # | Fix | Effort | Evidence | Acceptance |
|---|---|---|---|---|
| 1 | **Completion barrier and artifact read-back before any pause the assistant declares for convergence.** Drain or explicitly waive required replies, and diff the saved doc against the decisions made since its last version. Human hard-stop stays immediate. | S–M | Assistant pauses "converged at v9" at R#218 while ideas-deepseek is 16.8s into answering #198 (raw vendor msg finish=error/aborted, 17:03:40.801). v9 saved at R#205 predates the #210 merge, so v9.md:64 keeps the question-count kill rejected at R#201 and v9.md:60 still says "not room consensus" (F16, F22). | The #198 answer can't be aborted silently, and any timeout leaves a visible unresolved item. A pause is refused or flagged when decisions are newer than the saved version. |
| 2 | **Make the capability route explicit and stop impossible assignments.** Members and support are read-only by default (room.ts:1177, :1443), and RPC never passes an override (server.ts:335–354), yet the approved steer told members to write README.md. S part: rewrite accessNote and steer (Part C) around the doc → approved-export route. M part: validate capabilities wherever actions are structured (steer/assignment suggestions). Chair requests and floor reasons are free prose (prompts.ts:254, :170), so compliance there is best effort. | S–M | Steer R#92; read-only reports R#147, R#194; the Codex prompt explicitly says "must not modify" (F14). The missing `write`/`export` action at R#47 (01:07) delayed recording 4h38m until `ad5c85d` landed at R#55→R#57, and caused the R#48/R#51 steer workaround that survived to R#92 (assistant action list at that turn: `.quorum/history/unplaced/claude/25770c97-….md:159–169`; F6). The scribe ignored a prompt-only rule twice (cost v3), which is why prompt wording alone isn't counted as enforcement. | Replaying R#92 produces a channel-document assignment plus an assistant export suggestion, and completion never depends on a read-only member writing a file. |
| 3 | **Tool-less execution profiles for floor and scribe** (engine-side tool unmount plus output schema check, not just a prompt line). | S–M | Kickoff floor ran 13 steps/14 tools/$0.119 paging a 2,405-line file. 2 of 3 scribe sessions tried unavailable writes (16 steps/92.8s; 8 steps/201.2s), and the prompt wording already failed twice (cost v3). | Replayed prompts make zero tool calls and return valid picks/notes. Measure savings before claiming them. |
| 4 | **Question-level queue.** Track queued/running/answered/waived/superseded per question ID. Repeat picks are no-ops, direct human/chair questions get priority, and the floor sees wait age. | M–L | ideas-deepseek picked 4× (R#200/203/208/214), all before the pause, so the final abort does not explain the re-picks. ideas-kimi's dryRun question (R#180) was picked twice (R#181/188) and then displaced (F16). want() replaces per member/thread (room.ts:954). | Four picks for #198 produce one obligation. #180 survives retargeting until answered or waived. |
| 5 | **Show approved edited args in history sync and TUI receipts**, and add a publication receipt (version, requested vs actual path, ownership, stale-after-revision). | S | R#69 requested README.md, but R#110 approved with args README2.md. history-sync.ts:326–327 drops edited args, and the TUI labels the original suggestion (room.go:233–240). The advisor flagged the mismatch at R#119 and nobody reconciled it (F12, F15). | Suggest README.md, approve README2.md: both paths are shown. A later revision marks the export stale. |
| 6 | **Re-validate pending suggestions when capabilities change, and auto-withdraw superseded steers.** | S–M | The steer kept the "first speaker writes README.md" workaround after export landed (R#51→R#92). There were 27 prelaunch suggestions and 16 withdrawals (F4, F5, prompt review P2/P3). | No pending suggestion describes a workaround for a capability that now exists. |
| 7 | **Complete the usage ledger with invocation lifecycle records and total-budget enforcement.** The new ledger already records usage, model, billed/list-price cost and sittings (3c67bc0: ledger.ts:13, room.ts:1270). Add invocation/question IDs, terminal events in the room log, linked usage rows, cancellation cause, coverage and a budget covering support across resumes. | M | Usage events create rows; abort still requeues without a durable event (room.ts:1194/1223/1492). Thus no-usage aborts disappear from the ledger; a row count is not necessarily a scheduled-turn count. Trial OpenCode subset remains $1.0126, support 85.2% of that subset only (cost v6). | Pausing before usage and after partial usage both leave one durable turn.aborted event per invocation in events.jsonl, linked to usage and engine build identity. The event and rendered history preserve the exact paused.reason plus causing pause event number. Missing cost stays unknown. Resume creates a new invocation ID linked to the same question; reported usage is counted once. |
| 8 | **Reject empty model in hire/swap; record the running engine's identity separately from target-repo revisions.** | S | Blank DeepSeek model defaulted to Nemotron (R#77/R#84, F8). The engine changed mid-trial: write/export/withdraw and the model menu landed during setup (prompt review §0). | Hire without a model fails. Trial metadata records a build-stamped identifier of the running engine at open and resume, separately from target-repo revisions and code notes. Its source is independent of target-repo gitHead; generic package version 0.0.0 is insufficient. With engine A running against unrelated repo B, metadata identifies A, including after the checkout changes. |

**Fix 7 transcript acceptance:** For every invocation, write exactly one durable terminal event to the room event log as well as linking its usage rows; a ledger-only status is insufficient. A pause-caused cancellation must emit turn.aborted with invocation/question IDs, the exact paused.reason string and the causing paused event's sequence number. Preserve a structured trigger separately if useful; it must not replace the reason text. Other cancellation sources must retain their own cause. The transcript renderer and history export must show the cancellation and its causing pause, without losing the reason to generic JSON truncation ([pause reason](/home/jbud/jdrive/jstuff/work/personal/quorum/engine/src/room/room.ts:494), [event schema](/home/jbud/jdrive/jstuff/work/personal/quorum/engine/src/room/store.ts:15), [prompt renderer](/home/jbud/jdrive/jstuff/work/personal/quorum/engine/src/room/prompts.ts:68), [history fallback](/home/jbud/jdrive/jstuff/work/personal/quorum/scripts/history-sync.ts:332), audited at 3c67bc0).

Not a fix, recorded so nobody re-raises it. Retracted: race at R#109/110 (expected ordering, F11), auto-rename to README2 (exportDoc has no suffix branch), "never converged" (shortlists at R#114/R#139), "43−24 = 19 wasted picks" (one floor event carries several picks). Optional write mode for members is a separate product decision (capability v4 fix 5), not a repair.

**Correction to the #116 settlement summary.** Read-only is a soft default (`this.o.readOnly ?? true`), not hardwired. Every transport has a write branch, but normal CLI/RPC construction never sets the override (capability v4). Members weren't left entirely uninformed either: five adapters (Codex, Gemini, Agy, Kimi, Zcode) prepend repoNote "must not modify" (subprocess.ts:63–64). What was missing is a consistent statement of the doc → export route to all roles (F14).

## Part B — Loom outcome track (separate; from loom-outcome-assessment v2)

Verdict: **Loom got a reusable evaluation package, not a research result.** Nothing was executed.

- **Got:** S0/S1/S2 ablation, false-success taxonomy, presets (T#166, T#194). One headline claim (bidirectional editing with lazy version-space resolution). Gate 0/Gate 1 protocol, late validity fixes (T#201/204/206/210), and three Gate 0 probe specs (T#217), which were never sent.
- **Paper scope (agreed, pm-lead and loom-reviewer #41):** **claim 1 is the sole confirmatory headline. Claim 2 (behavioural contracts over realized rasters) is a secondary mechanism/evaluation track:** under-stress-tested but substantiated by the raster-bypass probe and kill (T#114), the intentional-secret-ford case and false-positive nag criterion (T#126, `channel.md:439`; ideas-codex's lazy-intent follow-up T#153, `channel.md:558–564`), and the quotienting/trace-replay composition (T#147). **Claim 3 (runtime-synthesized relations) is parked:** its ">20% false-positive" kill has no justification.
- **Missing:** any empirical result. The authoritative artifact lags the discussion (v9 vs T#210, and README.md is still the skeleton). Claim 2 needs current prior art and adversarial stress tests before it can move beyond secondary. Prior art is thin and pre-2023 overall, and the human-study half is undesigned.
- **A better lineup would add:** an executor to run Gate 0, a literature scout with web access, and a BX/lens specialist. These seats come from the four overlapping idea generators.
- **Next on Loom:** write v10 with T#201/T#210 folded in → export to README.md and resolve ownership → send the T#217 mail → let Gate 0 decide claim 1.

## Part C — Rewritten prompts

Sources: prompt-and-setup-review v2 §3–4 (engine-architect, prompt-ux) and prompt-ux's floor/scribe rewrites from #13 (#91, #174). Line numbers at `8521b90` unless stated.

**C1. `accessNote`** (prompts.ts:548–551)
- *Before:* "You can read files in `<where>`, and nowhere else. You run headless…"
- *After (add):* "Every role in Quorum (members, Chair, scribe, assistant) is strictly read-only on project files: no agent can create or edit files in `<repo>` directly. Shared artifacts live in channel documents (doc_draft for members, `>> write:` for the assistant), and only the human can publish a channel document to a project path by approving `>> export:`. You run headless…"

**C2. `Room.oneShot` accessNote gating** (room.ts:1442–1443 at `8521b90`; :1487–1488 at HEAD). Append `accessNote` to the support system prompt only when `id === "assistant"`, so floor, scribe and chair are not told "You can read files in `<repo>`". This is the prompt half of fix 3. The tool unmount is the engine half.

**C3. `FLOOR_SYSTEM` / `floorPrompt`** (floor.ts:60, :70)
- *Before:* "You run the floor of a discussion between AI agents and a human. After each new message you decide who, if anyone, should speak next. You never speak in the discussion yourself. You answer with JSON only."
- *After:* "You run the floor of a discussion between AI agents and a human. Decide who speaks next from the transcript excerpt below alone—never call tools or read files. Do not re-pick a member who is already queued or speaking, and pick each member at most once per burst unless a new message asks them a direct question. Answer with JSON only."
- *Dependency:* "already queued" only works once fix 4 passes queue state into the floor context. Today the floor sees running members only (room.ts:307–309, :1012). Until then, the at-most-once-per-burst clause is the part that can actually take effect.

**C4. `scribePrompt`** (prompts.ts:271–278)
- *Before:* "Update the notes. Files you may write:\n- decisions.md… Answer only with the files that changed, each as a header line followed by the file's full new contents:"
- *After:* "Update the room's in-memory notes from the transcript above. Do not call tools or read/write disk files; the engine parses your plain-text reply and saves the sections. Output only the sections that changed, each starting with a header line:"
- Why: "Files you may write" is the likely trigger for the denied-write detours (scribe/…NlMeNH.md:685→774).

**C5. Lineup size** (assistantActions `>> hire:` prompts.ts:308–314; SETUP_SYSTEM :372). Change "three to seven" to "three to five (max six)". Add: "if the human wants more voices or a model sweep, map them onto existing roles or split into workstreams." This is a default the human can override, not an evidence-backed optimum.

**C6. `>> steer:` rule** (prompts.ts:314). Add: "Name the channel document (e.g. research-plan) as the single source of truth, state what 'done' looks like for the round, and never assign repo file writes to members, scribe, or Chair."

**C7. Clarify-first rule** (ASSISTANT_SYSTEM :288; SETUP_SYSTEM :370). Add: "Before proposing a lineup or steer for an open-ended request, answer the question and ask one short question to confirm the mode of work (go/no-go review vs open-ended research vs implementation) and the target deliverable."

**C8. `parseSetup` guard** (prompts.ts:492). Change `…(any ? { proposal: p } : {})` to `…(any && !questions.length ? { proposal: p } : {})`. This only covers SetupChat. The Loom channel ran the assistantActions path, which has no such guard, so route empty-room planning through SetupChat.

**C9. Closure rule for the assistant's pause action** (prompt half of fix 1). "Before declaring convergence: confirm the latest saved version contains every decision since it was saved (or write a new version first), list any required question still open and whether it is answered, waived or deferred, and name the next action (export, probe mail) with its suggestion number *and* event number." The suggestion-plus-event numbering addresses the #28 namespace collision at R#218 (F20).

**C10. Rewritten Loom steer** (replaces R#92)

> Treat this as a research group in a deep-research phase, aiming at a paper on generative AI in games. The existing docs (pivots, comments, proposals) are a conversation you've overheard, not decisions to defend; experience-contracts can be reopened as one candidate among several.
>
> The working plan is the channel document research-plan. Any member can revise it; keep it current as the single source of truth. The human exports it to the repo when a round closes — nobody needs to write repo files.
>
> (1) Keep several ideas alive, rework them openly, and adopt better ones. (2) The test bed is written use cases: walk each idea step by step through concrete scenarios, including edge cases like hand-painted tiles next to generated ones. (3) Flag any claim text can't settle and name the smallest throwaway probe that would settle it. (4) End each round with a ranked shortlist: novel claim, prior work it beats, the scenario most likely to break it, and what would kill it. (5) Keep a running list of playground presets. (6) List which entry docs are stale.
>
> A round is done when the shortlist is ranked and every idea has a named kill experiment. Stop then.

## Part D — Playbook for the next research trial

1. **Record and pin the engine.** Record a build-stamped identifier of the running engine at room open and resume, separately from the target repository's revision; never derive it with the target-repo gitHead helper or generic package version 0.0.0. Keep the engine build fixed during the trial; record any change. Existing codeCommit tags target-repo code notes and cannot serve as engine provenance.
2. **Plan before opening.** Fix the mode (research vs go/no-go) and the deliverable in one exchange, then post one roster and one steer. Withdraw anything superseded before launch.
3. **Lineup: 5 core seats, max 6.** Include an executor (project agent or mail route) and a web-capable literature scout from the start. Summon specialists for named gaps only.
4. **Artifact discipline.** The channel doc is the source of truth with one named consolidation owner. The repo file is a published snapshot: exact version, path, approved, receipt checked against the request.
5. **Round budget.** Review after ten member turns. A new round needs a named open question, counterexample, or artifact correction. A support-cost warning at 25% of metered cost is a diagnostic, not a cutoff.
6. **Closing checklist.** The saved artifact matches the decisions, required questions are answered or waived, in-flight turns are finished, pending approvals are listed with suggestion+event IDs, and the next probe is sent or explicitly queued.
7. **End on evidence.** Don't end a research room on framing alone: at least one cheap probe (Gate 0 class) runs before the next refinement round.

## Open (not blocking)
- The full-room cost: Agy/Kimi/Claude usage is unmetered in this archive.
- Who edited the README2 destination at approval, and why (R#110 doesn't record it).
