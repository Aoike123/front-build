# Proposal & Iteration Contract

- **Change ID**: `{{CHANGE_ID}}`
- **Baseline Mode**: `Resume existing baseline` / `Import legacy baseline` / `New style anchor`
- **Scope**: {{Shells/pages × Themes (dark/light/both) × Viewports (e.g. 1280x720 / 1440x900 / 1920x1080)}}
- **Selected Panels**: `{{P1, P2[, P3, P4, P5]}}`
- **Fixture Tier & Lanes**: `{{Tier 0 / Tier 1 (native runner) / Tier 2 (dual-lane: Lane A pool + Lane B serial motion)}}`
- **Stop Gate**: `{{avg / per_screen >= 9.50}}` + `0 P0` (zero product & fixture blockers)
- **Round Cadence**: Max `{{N | 1 | inf (2-round plateau fuse)}}` | Pause per round: `{{yes / no}}` | First step: `{{fix-first / audit-first}}`
- **Handoff**: Single Final Gate -> archive delta to `baseline/spec.md` -> purge intermediate rounds -> scoped local commits only (NEVER `git push`)

## Why & Scope
- {{1–3 core objectives or inherited roadmap phases}}

## Invariant Redlines
- {{e.g. preserve host frame slots, keep `/api/*` contracts intact, never touch pre-existing dirty files}}
