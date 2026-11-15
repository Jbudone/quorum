# Persona and prompt quality review (workstream #11)

Every change lands in Quorum. The Loom rooms are evidence only.
- **L** = loom `2026-11-12-04-20-37-room`
- **L-old** = loom `2026-11-02-18-23-54-room`

Event numbers are physical lines in `events.jsonl`. Effort estimates are preliminary.

## Keep (these helped)

- **Chair critic clause** (`engine/src/room/prompts.ts:280`). At L #134 the Chair refused v8 and named the two numbers nobody had justified: the ICC ≤0.3 ceiling and the 20% schema-invalid bar. The L-old Chair challenge at #249–250 is the same pattern.
- **Concrete-failing-case personas.** `edge-case-critic` ("turns every objection into a concrete failing case") produced file:line blockers that held up when cross-checked (L #212, #217, #228). Persona *templates* should copy this shape: what the member produces, not just what it knows.

## Ranked changes

### 1. The Chair can't see its own outstanding asks, and `>> accept` pauses the room. Effort: S. Benefit: high.

**Evidence.**
- L #227: the room pauses.
- L #228–229: two B5 checks are assigned 5 ms later.
- L #234: still unanswered.
- L-old #246–251: v8 was accepted as "carrying the settlement", but #246 had already revised a source doc after v8 was saved.

**Cause (verified in source).**
- `publicEvents` (`engine/src/room/room.ts:2352`) keeps only messages addressed to the room. The Chair's private nudges (L #212, #228, #229) therefore never appear in its next prompt.
- `>> accept` calls `readyForReview` (`room.ts:2387`), which pauses the room (`room.ts:473`).

**Change.**
- Engine: feed the Chair its own nudges and any answers to them.
- Engine: don't pause on accept when the same reply issues nudges. Alternatively, reject that combination and tell the Chair why.
- Prompt (`prompts.ts:280`, `:291–292`): "Accept only when every newer source-doc revision is merged and no check you or a member asked for is still open. `>> accept` pauses the room."

The prompt line alone won't work, because the Chair can't see the nudges it would need to track. Catalogue #6 is the scheduler half of this change.

### 2. The scribe keeps resolved items, and the assistant repeats them. Effort: S. Benefit: high (feeds NEEDS FROM YOU and assistant answers).

**Evidence.**
- L `docs/open-questions.md:6` still says "Human: approve mail draft v4 before sending" after v4 was approved and sent (L #186–187) and devin had replied (#190).
- `decisions.md:17` has the same stale item.
- The assistant's context includes these notes (prompt-ux #91, `room.ts:2450`).

**Cause.** `prompts.ts:317`: "fold old detail into short summaries."

**Change.**
- `open-questions.md` lists only what is unresolved *now*. Delete an item when a `suggestion.resolved`, `mail.out`, `access.granted` or `doc.accepted` event resolves it.
- `decisions.md` replaces superseded lines instead of appending to them.
- Replace "fold old detail" with "delete resolved or superseded items."

### 3. Member doc-writing rule: read before writing, and don't echo the doc into chat. Effort: S. Benefit: medium-high.

**Evidence.**
- L #100 admits that v4 was written over a stale v2.
- L #149/#170 show v10 overwrote v9.
- prompt-ux reports 350–600-word section recaps after saves at L #85, #118, #147, #170 and #222. pm-lead hasn't re-counted those.

**Cause.** `prompts.ts:189` says "doc_draft … a document the room is producing (then say in your reply what you changed)." It names no owner and doesn't require a read first.

**Change.** "Call read_doc right before doc_draft. If someone else is the designated merger, post your section in chat instead. After saving, say what changed and what's still open in at most 4 bullets; never paste the document."

This only mitigates the problem. Two members can still both read the latest version and then collide. The real fix is the stale-base rejection in catalogue #4.

### 4. Personas need a lane and hand-off targets. Effort: S. Benefit: medium.

**Evidence (L-old).**
- `pcg-researcher` went beyond its expertise into statistical power claims (#156, #231) and V8 memory and latency budgets (#203). #193 and the Chair at #249–250 had to correct this.
- `skeptic-nemotron` posted an eight-part review that overlapped the other critics (#140) and recapped issues already addressed (#185, after #170/#174/#178).

**Change.** Fix this in Quorum's persona generation, not in the Loom persona files:
- `personaDraftPrompt` (`prompts.ts:606`) and the setup template (`prompts.ts:378`, `:481`) require one line covering what the member stays out of and who it hands that work to.
- Add one shared member rule: "Don't make quantitative claims (power, timings, costs) without the assumptions or measurements behind them."

### 5. Give the Chair callable-tool facts in its roster. Effort: S–M. Benefit: medium.

**Evidence.** At L #94 the Chair relayed "eval-scientist can't write docs now" and reassigned the write. The catalogue (#7) shows that member writing docs successfully on nearby turns.

**Change.**
- The roster line in `chairPrompt` (`prompts.ts:286`) lists each member's current tools.
- Rule: "Don't reassign work on a member's claim of a missing tool; check the roster."

### 6. A sole integrator has to account for every owned deliverable. Effort: S. Benefit: medium.

**Evidence.**
- L-old #13: the human made `ideas-claude` the only merger.
- #49: eval-scientist owned a new evaluation ADR.
- #52: the merge was declared complete.
- #174: the ADR "didn't survive the merge pass."

**Change.** Add to the setup prompt (`prompts.ts:485`): "A sole integrator lists each source's owned deliverables and gets each owner to confirm before calling a merge complete." Where possible, keep idea generation and integration in separate roles.

### 7. Member reply length. Effort: S. Benefit: medium; overlaps with #3.

**Change.** `prompts.ts:194`: "a few sentences to a few paragraphs" becomes "1–3 short paragraphs, under about 180 words, unless asked for detail."

### 8. Check that reused personas fit the room's task. Effort: S. Benefit: low.

**Evidence.** L is a verification room, yet `engineer-kimi`'s persona says "push for breakthrough designs" (`personas/engineer-kimi.md:5`). The Chair still used it as a verifier (#212, #229), and #217 was a useful check, so this is a risk, not demonstrated harm.

**Change.** The setup prompt (`prompts.ts:469–470`) asks for one line per reused member on how its persona shifts for this room, or for a different hire.

## Not found

There is no evidence that `SCRIBE_SYSTEM` itself misled anyone. The scribe's failure is the `scribePrompt` retention rule (item 2). The L #97 "Design converged" tag is the highlight-staleness issue (catalogue #9).
