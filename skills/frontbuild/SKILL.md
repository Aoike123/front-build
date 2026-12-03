---
name: frontbuild
description: >-
  End-to-end commercial-grade frontend UI/UX building, style anchoring, tiered dual-lane fixture capture,
  cold-start multi-panel blind auditing, and clean spec-archived delivery. Supports fast suffix routing:
  `audit`, `polish`, `new`, `resume`, `spot`, `anchor` with modifiers (`+p3/+p4/+p5/+all`, `r=N`, `strict`, `target=N`, `--auto`, `tier=0|1|2`).
---

# frontbuild — Style Anchor × Living Spec × Blind Audit Loop

Single-entry skill (all upstream sub-skills stripped). Respond and write user-facing proposals/reports in the **user's language**.
**Context Discipline**: NEVER bulk-read `anchor/` or `rubrics/` in main context — invoke anchoring via CLI and let `workflows/` feed sliced rubrics to blind panels.

## Core Dual-Track Laws (Non-Negotiable)
1. **OpenSpec Forward Track**: Drive every change via `.frontbuild/baseline/spec.md` and `changes/<id>/spec-delta.md`; archive validated deltas back to `baseline/spec.md` and purge intermediate artifacts at handoff.
2. **Zero-Context Blind Audit**: Cold-start panels (`P1`, `P2-Phase1`) MUST NEVER see source code, `proposal.md`, `spec-delta.md`, `tasks.md`, round numbers, past scores, target scores, or user prompts — only `style_anchor.md` + current evidence + panel rubrics.
3. **Fast-Gate Discipline**: Intermediate rounds run ONLY `fast_gate_cmds` (typecheck + lint/consistency + build). Run `final_gate_cmds` once in Stage 4.
4. **Ownership Boundary**: UI layout, styling, polish, and multimodal image audits stay on native Antigravity (never delegate visual work to text-only channels). Keep fixtures decoupled from real backends via preview shells or local mocks.

---

## Step 0 · Fast Suffix Router (Parse BEFORE Asking Any Question)

Parse `frontbuild [mode] [modifiers] [scope]` immediately on invocation:

| Suffix | Intent | Stage 1.5 Anchor | Upfront Q&A | Execution Defaults |
| :--- | :--- | :--- | :--- | :--- |
| `audit` | Read-only blind audit (no edits) | Reuse A-tier or silent B-tier extract | **0 questions** | Scan tier -> capture -> 1 round `P1,P2` -> stop |
| `polish` | Iterative refinement on existing UI | Reuse A-tier or silent B-tier extract | **Max 1 confirm** (0 if scope set, `--auto`, or baseline exists) | Scan -> fixtures -> `P1,P2`, `r=3`, `avg >= 9.50 + 0 P0` -> archive |
| `new` / `redesign` | Greenfield or full visual redesign | **Full C-tier Style Riveting** | **Design brief only** (surface mode, audience, redlines) | Visual card picker -> fixtures -> iterate -> archive |
| `resume` | Continue `.frontbuild/` baseline/change | A-tier `anchor-lint` | **0 questions** (inherits profile, proposal, roadmap) | Jump straight to Stage 3 incremental round -> archive |
| `spot [ids]` | Targeted re-capture & Before/After | Skip | **0 questions** | Optional final fix -> `spot_verify.py --only` -> sign-off |
| `anchor` | Freeze `DESIGN.md` & `style_anchor.md` only | B-tier or C-tier riveting | Design direction selection only | Freeze `style_anchor.md` (`anchor-lint` pass) -> stop |
| *(no suffix)* | Auto-infer from prompt + `.frontbuild/baseline/` | Match inferred mode | Ask 3-group Q&A ONLY if intent & baseline are absent | Route to matched mode |

**Inline Modifiers**:
- `+p3`, `+p4`, `+p5`, `+all`: append `P3` (lifecycle/a11y), `P4` (motion/LoAF), `P5` (task usability) to default `P1,P2`.
- `r=<N|inf>`: round limit (`inf` enables 2-round plateau fuse `< 0.05`).
- `strict` / `target=<float>`: switch `avg` to `per_screen` gate / override `9.50` threshold.
- `--auto` (`--no-ask`): zero-question autonomous run (skips proposal confirm & per-round pauses; preserves dirty protection; never `git push`).
- `tier=<0|1|2>`: override `detect-tier` recommendation.

---

## Stage 1 · Quick Scan & Contract Alignment

1. Run `python "<SKILL_DIR>/engine/cli.py" detect-tier "<project_root>"` to detect framework, native runners (`@playwright/test` / Storybook / Vitest Browser), and recommended tier (`tier0` / `tier1` / `tier2`). Check for `.frontbuild/baseline/`, `DESIGN.md`, `PRODUCT.md`, `style_anchor.md`, or existing scripts.
2. Run `python "<SKILL_DIR>/engine/cli.py" init-profile "<project_root>" --fixture-tier <tier0|tier1|tier2> ...` to persist `project_profile.json` (`fixture_lanes`) and snapshot pre-existing dirty files (`dirty_baseline_snapshot` — NEVER touch them). Use `cli.py import-legacy ...` when adopting legacy baselines/shots.
3. If alignment is still needed (respecting Step 0 Q&A budget), ask <= 3 compact groups: Scope/Tier, Panels, Stop Gate/Cadence. Output <= 12-line `proposal.md` + `spec-delta.md` (skip confirmation under `--auto`).

## Stage 1.5 · Style Riveting (`anchor/style_riveting_playbook.md`)

Freeze a pure aesthetic charter `.frontbuild/baseline/style_anchor.md` (Priority: `style_anchor.md` > `DESIGN.md` > `rubrics/`):
- **Tier A (Resume / existing anchor)**: `python "<SKILL_DIR>/engine/cli.py" anchor-lint "<path>"` -> 0 errors proceeds.
- **Tier B (Existing UI / `DESIGN.md`)**: Distill 30–60 lines of source-free aesthetics using `templates/style_anchor.template.md` -> pass `anchor-lint`.
- **Tier C (New / Redesign)**: Follow the 5-step playbook (`PRODUCT.md` + mode -> `ui-ux-pro-max/scripts/search.py --design-system` -> `impeccable concept-seed` -> HTML mocks + `shot` + `serve-question` visual picker -> freeze `style_anchor.md`).

## Stage 2 · Tiered Dual-Lane Fixtures & Wave Tasks

**Build ONLY what selected panels require (`0` unused files/runs)**:

| Tier | Criteria | Implementation |
| :--- | :--- | :--- |
| **Tier 0** | Static / prototype (<= 6 screens) | Reuse running dev server + single shot script or `impeccable shot` -> emit v2.0 `evidence_manifest.json`. |
| **Tier 1** | Native `@playwright/test` / Storybook / Vitest Browser | Mount [playwright_adapter.template.mjs](./templates/fixtures/playwright_adapter.template.mjs) (`frontbuildScreenshot` + `FrontbuildManifestReporter`) or [legacy_adapter.template.mjs](./templates/fixtures/legacy_adapter.template.mjs) to reuse native `webServer`, `workers`, `retries`, MSW. |
| **Tier 2** | Multi-screen SPA without native test runner | Copy [_shared_harness.template.mjs](./templates/fixtures/_shared_harness.template.mjs) + [run_fixtures.template.mjs](./templates/fixtures/run_fixtures.template.mjs) + selected probes (`static_capture` / `lifecycle_probe` / `motion_probe` / `flows_probe`). |

- **Dual-Lane Concurrency Rules**:
  - **Lane A (Bounded Pool `concurrency <= 4`)**: `static_capture` (P1/P2) + `lifecycle_probe` (P3, auto-detects `@axe-core/playwright`) + `flows_probe` (P5). Every screen/probe MUST open and close its own isolated `BrowserContext`; single-screen failures retry once and record `sanity.capture_error`.
  - **Lane B (Serial Exclusive `concurrency = 1`)**: `motion_probe` (P4) MUST run ONLY after Lane A contexts all close, capturing `rAF`, LoAF, `document.getAnimations()` non-compositor props, and WAAPI-scrubbed 5-frame filmstrips.
  - **Mocks & Stability**: Use `storageState`, `harPath` (`routeFromHAR`), MSW/`page.route()`, and `fixedTime` (`page.clock.install`). FORBIDDEN: shared Context across cases, `waitUntil: 'networkidle'`, unbounded `Promise.all`, mixing P4 into parallel capture.
- When fixing before auditing, split disjoint file ownership into `changes/<id>/tasks.md` via `templates/tasks.template.md`.

## Stage 3 · Fast Polish × Closed-Loop Blind Audit

- **Round 1 Routing**: Explicit roadmap -> run [fix_wave.py](./workflows/fix_wave.py) then audit; otherwise audit baseline first.
- **Zero-Conflict Fixes**: [fix_wave.py](./workflows/fix_wave.py) runs Wave A (single owner for shared foundation) -> Wave B (disjoint surface owners in parallel) -> `verify-dirty` -> `fast_gate_cmds` only.
- **Audit Round ([audit_round.py](./workflows/audit_round.py))**:
  1. For `r >= 2`, consume prior `pruning_plan.json` + `verdict_cache.json` (auto-invalidates if `shared_globs` touched or `style_anchor.md` changed): inject `--only` / `--skip-panels`, execute Lane A parallel then Lane B serial via `run_command_lanes`, merge carried-forward records with `merge_pruned_manifest`, and diff PNGs with `pixel_diff.py`.
  2. **Beat 1**: `P2-Phase1` (blind visual defects on uncached slices, `type_name="research"`) + unpruned `P3`/`P4`/`P5` with per-task checkpoints.
  3. **Sanitize**: `sanitize_facts_for_blind_p1` strips paths, scores, `source_paths`, `carried_forward`, and `lane_metrics`.
  4. **Beat 2**: Parallel `P2-Phase2` (trace `file:line`, classify `product`/`fixture`/`false_positive`) + grouped `P1` visual slices (8–12 screens/slice) + optional calibration.
  5. **Score & Report**: Merge cached + live verdicts -> `scoring.py` -> save `pruning_plan.json` + `verdict_cache.json` -> `report_gen.py` stages carousel shots and writes the 3-section report.
- **Spot-Verify Fast Path**: When few clear P0/P1 items remain, fix and run [spot_verify.py](./workflows/spot_verify.py) for Before/After comparison sign-off into Stage 4.

**Non-Antigravity Hosts (Claude Code / Codex)** — When `run_workflow` is unavailable, run the fixtures and `engine/cli.py` directly.
Dispatch blind panels through host subagents using the instructions in `roles/*.md` and the output contracts in `roles/schemas.json`.

## Stage 4 · OpenSpec Archive & Clean Handoff

On stop gate pass / round limit / plateau fuse / Spot-Verify sign-off:
1. Run `final_gate_cmds` once (update stale UI test assertions on that file only if needed; fix real regressions).
2. Run `python "<SKILL_DIR>/engine/cli.py" archive "<project>" "<change_id>" "<final_round_dir>" --artifact-dir "<artifact_dir>"` to merge `spec-delta.md` into `baseline/spec.md`, update `remaining_roadmap.md`, and remove intermediate rounds.
3. Only if authorized by user: create scoped local `git commit`s excluding `dirty_baseline_snapshot` files. NEVER run `git push`.
