# loom-trim: a recorded channel, trimmed for the replay test

The loom-postmortem channel (`2026-10-31-17-28-45-room` in this repo), cut at event #90 with the
pause that followed (#112) closing the log, and every free-text field replaced with a neutral
line: structure and sequence numbers are as recorded, prose is not. Question #37 (a floor pick at
#39) was never answered — the old open blocker — and the recorded floor re-picked #52 and #59 at
#87/#90 after both had been answered. meta.json's `questions` are those obligations as the engine
now records them at a pause.

Regenerate by re-running the trim in that room's history against the same cut points; never copy
unredacted room files here.
