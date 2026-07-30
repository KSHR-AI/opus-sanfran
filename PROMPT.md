# Gauntlet Loop — GTA V in San Francisco

## The bar

`reference/gtav/*.png` — seven GTA V screenshots. They are the **fidelity** target
(street-level third-person framing, harsh daylight and dusk lighting, dense street
furniture, wet asphalt, traffic, combat chaos). They are **not** the content target:
the city must read as San Francisco, not Los Angeles.

## The prompt

Paste everything below into Claude Code, in this repo, with ultracode on (`/effort`).

---

Build a third-person open-world driving-and-shooting game set in San Francisco,
playable in the browser. Everything generated programmatically — no imported
assets.

The quality bar is the GTA V screenshots in `reference/gtav/`. Look at them. That
is the fidelity we are chasing: the lighting, the density of the street, the way
asphalt and buildings and traffic read at street level. The city itself must be
San Francisco, not Los Santos — steep hills, the grid draped over them, fog,
Victorians, the bay. Judge our look against the screenshots; judge our content
against San Francisco.

Decide the approach yourself. Divide the goal into the smallest pieces that can be
improved and judged independently. For each important piece, fan out a builder and
a separate critic with fresh context — the critic must not see the builder's
reasoning.

Each critic inspects the real running output (screenshot it), compares it directly
against the bar with a blind A/B when possible, identifies the single biggest
remaining gap, and sends it back for another round. Keep looping on each piece
until our output wins or I stop the run.

Maintain a simple live HTML progress page that shows the work evolving over time —
current screenshots next to the bar, what each critic said, what round each piece
is on.

Use subagents and ultracode.

---

## Notes

- Critics need to *run* the game and screenshot it, not read the source. Make sure
  there is a dev server and a headless screenshot path early, or every critic is
  guessing.
- Parallel builders should use worktree isolation; the repo is already `git init`ed
  with an empty root commit for this.
- Stop when satisfied or when the compute budget runs out. There is no natural
  stopping point built into the method.
