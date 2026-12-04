---
name: frontbuild
description: >-
  End-to-end commercial-grade frontend UI/UX building, greenfield product & style riveting,
  tiered dual-lane fixture capture, cold-start multi-panel blind auditing, and OpenSpec baseline
  archiving via a dual-layer TypeScript MCP + Workflow pipeline. Speak naturally — no CLI flags needed.
---

# frontbuild — Natural-Language Frontend Craft × Dual-Layer MCP Pipeline

Single-entry skill. Converse and write user-facing proposals/reports in the **user's language**.
Users NEVER need to memorize CLI flags or suffixes — translate natural-language intent into the 6 MCP pipeline tools (`frontbuild_session`, `frontbuild_anchor`, `frontbuild_capture`, `frontbuild_judge`, `frontbuild_fix_gate`, `frontbuild_finish`).

## Core Non-Negotiable Laws
1. **Zero-Context Blind Audit**: Cold-start panels (`P1`, `P2-Phase1`) MUST NEVER see source code, `proposal.md`, `spec-delta.md`, `tasks.md`, round numbers, past scores, target scores, or user prompts — pass ONLY the anonymized `image-*.png` packets, sanitized charter, and panel rubric files returned by `frontbuild_capture` / `frontbuild_judge`.
2. **Context Discipline**: NEVER bulk-read `anchor/` CSVs or `rubrics/` in the main context — let `frontbuild_anchor` query design intelligence and let `frontbuild_capture` / `frontbuild_judge` slice rubric paths for subagents.
3. **Pipeline Order & Dirty Protection**: Always drive execution through the 6 MCP workflow tools (never bypass `anchor-lint`, `fix_gate`, PNG sanity, or `archive` locks). Never touch pre-existing dirty files or run `git push`.
4. **Ownership Boundary**: UI layout, styling, polish, and multimodal visual auditing stay on native multimodal agents. Fixtures remain decoupled from real backends via local mocks/preview shells.

---

## Step 0 · Natural-Language Intent Router (Zero Memorization)

Translate the user's plain-language request into execution defaults automatically (still recognize optional legacy shorthand like `audit`, `polish`, `new`, `resume`, `spot`, `anchor`, `+p3/+p4/+p5/+all`, `r=N`, `strict`, `target=N`, `--auto`, `tier=0|1|2` if given):

- **Greenfield / Redesign** (*"从零做… / 新建站 / 彻底改版"*):
  Run `frontbuild_session(start)` -> full **`frontbuild_anchor`** (`brief` -> `design_search` -> `concept_seed` -> `visual_picker` -> `freeze`) -> fixtures -> iterative polish -> `frontbuild_finish(archive)`.
- **Read-Only Audit** (*"只体检不改代码 / 帮我盲审出个报告"*):
  Run `frontbuild_session(start)` -> silent `frontbuild_anchor(freeze)` if no anchor -> 1 round `frontbuild_capture` -> subagent blind audit -> `frontbuild_judge` -> stop (0 edits, 0 upfront Q&A).
- **Existing UI Polish** (*"优化 / 打磨 / 修一下界面"*):
  Run `frontbuild_session(start)` -> reuse or silently distill `style_anchor.md` -> up to 3 rounds (`avg >= 9.50 + 0 P0`) -> `frontbuild_finish(archive)`.
- **Resume / Spot-Verify** (*"接着上次修"* / *"只复拍这几个页面"*):
  `frontbuild_session(start, mode="resume")` or `frontbuild_finish(action="spot_verify")`.
- **Ambiguous bare `frontbuild`** (no intent AND no `.frontbuild/baseline/`):
  Ask **1** compact `ask_question` single-choice picker (`只体检不改码` / `自动精修当前页面` / `全新设计或大改版` / `仅定设计规范`), plus optional scope/auto preferences only if truly unclear.
- **Auto-Select Optional Panels** (default is `P1 + P2`):
  - Mentioning dialogs/drawers/popovers/focus/a11y -> add **`P3`**
  - Mentioning animation/motion/jank/smoothness -> add **`P4`**
  - Mentioning onboarding/forms/flows/usability -> add **`P5`**
  - Saying *"直接跑完 / 全自动 / 别问我"* -> enable `auto: true` (skip intermediate pauses; preserve dirty-file protection & never `git push`).

---

## Stage 1 · Session Initialization (`frontbuild_session`)
1. Call `frontbuild_session` (`action: "start"`, `project_root`, `mode`, `panels`, `auto`, etc.). It automatically runs `detectProjectTier`, snapshots pre-existing dirty files (`dirty_baseline_snapshot`), checks `.frontbuild/baseline/`, and returns `next_action`.
2. If no `.frontbuild/baseline/style_anchor.md` exists (or redesign is requested), proceed to **Stage 1.5 (`frontbuild_anchor`)**; otherwise validate and continue to **Stage 2**.

## Stage 1.5 · Greenfield Brief & Style Riveting (`frontbuild_anchor` + [style_riveting_playbook.md](./anchor/style_riveting_playbook.md))
Dedicated workflow for **greenfield projects** and aesthetic anchoring:
1. **`action: "brief"`** (Greenfield / Redesign): Align target users, core tasks, surface mode (`operate`/`persuade`/`read`/`experience`), theme polarity, and redlines; write `PRODUCT.md`.
2. **`action: "design_search"`**: Query industry palettes, typography pairings, and UX rules via the built-in pure-TS BM25 engine (`ui-ux-pro-max/data/`).
3. **`action: "concept_seed"` & `action: "visual_picker"`**: Roll directions via built-in `impeccable` binary, render HTML mocks + screenshots, start `impeccable serve-question`, and collect the user's choice (`wait: true` / `--wait --key`, or Artifact `carousel` + `ask_question` fallback) before freezing.
4. **`action: "freeze"`**: Update `DESIGN.md` (if applicable) and freeze a pure 30–60 line `.frontbuild/baseline/style_anchor.md` guaranteed to pass `anchor-lint` (0 errors).

## Stage 2 · Tiered Dual-Lane Fixtures (`templates/fixtures/`)
Build **ONLY** what enabled panels need (`0` unused probes):
- **Tier 0** (static/prototype `<= 6` screens): reuse preview server or `impeccable shot` -> v2.0 `evidence_manifest.json`.
- **Tier 1** (existing `@playwright/test` / Storybook / Vitest Browser): mount [playwright_adapter.template.mjs](./templates/fixtures/playwright_adapter.template.mjs) or [legacy_adapter.template.mjs](./templates/fixtures/legacy_adapter.template.mjs).
- **Tier 2** (multi-screen SPA without native runner): mount [_shared_harness.template.mjs](./templates/fixtures/_shared_harness.template.mjs) + [run_fixtures.template.mjs](./templates/fixtures/run_fixtures.template.mjs) + selected probes (`static_capture` / `lifecycle_probe` / `motion_probe` / `flows_probe`), strictly keeping **Lane A (`<= 4` isolated contexts)** before **Lane B (serial `P4`)**.

## Stage 3 · Closed-Loop Polish × Blind Audit (`frontbuild_fix_gate` · `frontbuild_capture` · `frontbuild_judge`)
1. **Scoped Fixes (when editing code)**:
   - Call `frontbuild_fix_gate(action: "prepare")` with disjoint Wave A (shared foundation) / Wave B (surface files) ownership.
   - Dispatch native edit subagents strictly inside their assigned `owned_files`.
   - Call `frontbuild_fix_gate(action: "verify")` — validates actual file diffs, runs `fast_gate_cmds`, re-verifies dirty-baseline protection, and saves SHA-256-bound checkpoints.
2. **Capture & Anonymize (`frontbuild_capture`)**:
   - Handles Round `r >= 2` dynamic pruning, executes dual-lane fixtures, checks PNG sanity, diffs against prior round, carries forward clean unchanged screens, and returns **anonymized Beat 1 tasks** (`P2-blind`, `P3`, `P4`, `P5`) with expanded schemas and sliced rubric paths.
3. **Host Subagent Audit -> `frontbuild_judge`**:
   - Dispatch read-only subagents on the Beat 1 packets -> pass outputs to `frontbuild_judge(step: "beat1")` -> receive frozen `P2-trace` tasks.
   - Dispatch `P2-trace` subagents against source code -> pass outputs to `frontbuild_judge(step: "trace")` -> receive sanitized, `fixture`/`false_positive`-filtered `P1` blind visual slices.
   - Dispatch multimodal `P1` subagents on `image-*.png` slices -> pass outputs to `frontbuild_judge(step: "finalize")` -> returns deterministic `scorecard`, 3-section carousel report (`frontbuild-r<n>.md`), and `next_action` (`continue` / `spot_verify` / `archive` / `stop`).

## Stage 4 · Verification & Clean Archive (`frontbuild_finish`)
- **Spot-Verify**: Call `frontbuild_finish(action: "spot_verify")` for targeted `--only` re-capture, PNG freshness checks, and Before/After comparison cards.
- **Final Archive**: Call `frontbuild_finish(action: "archive", run_final_gate: true)` to run `final_gate_cmds` once, atomically merge `spec-delta.md` into `.frontbuild/baseline/spec.md`, update `remaining_roadmap.md`, and purge intermediate rounds `r1..r(n-1)`.
- Only if explicitly authorized by the user: create scoped local `git commit`s excluding `dirty_baseline_snapshot`. NEVER run `git push`.
