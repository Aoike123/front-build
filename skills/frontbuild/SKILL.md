---
name: frontbuild
description: >-
  End-to-end commercial-grade frontend UI/UX building, greenfield product & style riveting,
  tiered dual-lane fixture capture, cold-start multi-panel blind auditing, and OpenSpec baseline
  archiving via a dual-layer TypeScript MCP + Workflow pipeline. Speak naturally.
---

# frontbuild — Natural-Language Frontend Craft × Dual-Layer MCP Pipeline

Converse in the user's language and pass its BCP-47 tag as `locale` to every `frontbuild_session(start)` call. Fixed report labels and templates use `zh-CN` for Chinese locales and `en` for all others. Reviewer free text follows the requested `locale`, which reviewer packets carry in `output_language`. Include the same field when dispatching fix-worker assignments.
Translate the user's natural-language intent directly into the 6 MCP pipeline tools (`frontbuild_session`, `frontbuild_anchor`, `frontbuild_capture`, `frontbuild_judge`, `frontbuild_fix_gate`, `frontbuild_finish`).

## Core Execution Principles
1. **Zero-Context Blind Audit**: Cold-start visual and initial micro-defect panels evaluate strictly from the anonymized `image-*.png` packets, sanitized charter, and panel rubric files returned by `frontbuild_capture` / `frontbuild_judge` (isolated from source code, change proposals, round numbers, past scores, target scores, and user prompts).
2. **On-Demand Context Loading**: Delegate design intelligence queries to `frontbuild_anchor` and rubric path slicing to `frontbuild_capture` / `frontbuild_judge`, keeping main context focused on orchestration.
3. **Pipeline Integrity & Dirty-File Safety**: Execute every stage through the 6 MCP workflow tools (`anchor-lint`, `fix_gate`, PNG sanity, and `archive` locks), keeping pre-existing uncommitted files untouched and leaving remote pushes to the user.
4. **Clear Ownership Split**: Keep UI layout, styling, polish, and multimodal visual auditing on native multimodal agents, while fixture runners stay decoupled from real backends via local mocks and preview shells.

---

## Step 0 · Natural-Language Intent Router

Map the user's plain-language request directly to execution defaults:

- **Select Dimensions (4 Equal Choices, Pick Any 1 or More)**:
  - Visual aesthetics, layout hierarchy, theme parity, or broken-UI scan -> **`"visual"`** (also enables visual baseline anchoring)
  - Dialogs, drawers, popovers, focus flow, or accessibility -> **`"lifecycle"`**
  - Transitions, animation frame smoothness, or reduced motion -> **`"motion"`**
  - Onboarding, forms, core flows, or task usability -> **`"usability"`**
  - Default to `["visual"]` only when the user asks for general UI polish or a broad audit; when the user asks only for interaction, motion, or usability checks, enable strictly those dimensions and proceed directly to capture without style anchoring.
- **Greenfield / Redesign** (*"从零做… / 新建站 / 彻底改版"*):
  `frontbuild_session(start, mode="new", panels=...)` -> **`frontbuild_anchor`** (`brief` -> `design_search` -> `concept_seed` -> `visual_picker` -> `freeze`) -> fixtures -> iterative polish -> `frontbuild_finish(archive)`.
- **Read-Only Audit** (*"只体检不改代码 / 帮我盲审出个报告"*):
  `frontbuild_session(start, mode="audit", panels=...)` -> silent `frontbuild_anchor(freeze)` when `visual` is enabled -> 1 round `frontbuild_capture` -> subagent blind audit -> `frontbuild_judge` -> deliver report directly.
- **Existing UI Polish** (*"优化 / 打磨 / 修一下界面"*):
  `frontbuild_session(start, mode="polish", panels=...)` -> reuse or silently distill `style_anchor.md` when `visual` is enabled -> up to 3 rounds (`avg >= 9.50` and zero blockers) -> `frontbuild_finish(archive)`.
- **Resume / Spot-Verify** (*"接着上次修"* / *"只复拍这几个页面"*):
  `frontbuild_session(start, mode="resume")` or `frontbuild_finish(action="spot_verify")`.
- **Ambiguous bare `frontbuild`** (unclear intent with no `.frontbuild/baseline/`):
  Ask **1** compact `ask_question` single-choice picker (`只体检不改码` / `自动精修当前页面` / `全新设计或大改版` / `仅定设计规范`).
- **Auto Mode** (*"直接跑完 / 全自动 / 别问我"*):
  Set `auto: true` to run end-to-end while preserving dirty-file protection.

---

## Stage 1 · Session Initialization (`frontbuild_session`)
1. Call `frontbuild_session` (`action: "start"`, `project_root`, `mode`, `panels`, `auto`, etc.). It detects the project tier (`detectProjectTier`), snapshots pre-existing dirty files (`dirty_baseline_snapshot`), checks `.frontbuild/baseline/`, and returns `next_action`.
2. Proceed to **Stage 1.5 (`frontbuild_anchor`)** when `next_action` is `"anchor"`; when `next_action` is `"capture"`, jump straight to **Stage 2**.

## Stage 1.5 · Greenfield Brief & Style Riveting (`frontbuild_anchor` + [style_riveting_playbook.md](./anchor/style_riveting_playbook.md))
Used when `"visual"` anchoring or a greenfield/redesign flow is active:
1. **`action: "brief"`** (Greenfield / Redesign): Align target users, core tasks, surface mode (`operate`/`persuade`/`read`/`experience`), theme polarity, and redlines; write `PRODUCT.md`.
2. **`action: "design_search"`**: Query industry palettes, typography pairings, and UX rules via the built-in pure-TS BM25 engine (`ui-ux-pro-max/data/`).
3. **`action: "concept_seed"` & `action: "visual_picker"`**: Roll directions via built-in `impeccable` binary, render HTML mocks + screenshots, start `impeccable serve-question`, and collect the user's choice (`wait: true` / `--wait --key`, or Artifact `carousel` + `ask_question` fallback) before freezing.
4. **`action: "freeze"`**: Update `DESIGN.md` (if applicable) and freeze a pure 30–60 line `.frontbuild/baseline/style_anchor.md` that passes `anchor-lint`.

## Stage 2 · Tiered Dual-Lane Fixtures (`templates/fixtures/`)
Build only the probes needed by enabled dimensions:
- **Tier 0** (static/prototype `<= 6` screens): reuse preview server or `impeccable shot` -> v2.0 `evidence_manifest.json`.
- **Tier 1** (existing `@playwright/test` / Storybook / Vitest Browser): mount [playwright_adapter.template.mjs](./templates/fixtures/playwright_adapter.template.mjs) or [legacy_adapter.template.mjs](./templates/fixtures/legacy_adapter.template.mjs).
- **Tier 2** (multi-screen SPA without native runner): mount [_shared_harness.template.mjs](./templates/fixtures/_shared_harness.template.mjs) + [run_fixtures.template.mjs](./templates/fixtures/run_fixtures.template.mjs) + selected probes (`static_capture` / `lifecycle_probe` / `motion_probe` / `flows_probe`), running **Lane A (`<= 4` isolated contexts)** first and **Lane B (serial `motion`)** after.

## Stage 3 · Closed-Loop Polish × Parallel Subagent Audit
1. **Concurrent Fix Waves (`frontbuild_fix_gate`)**:
   - Call `frontbuild_fix_gate(action: "prepare")` with disjoint `wave_a` (shared tokens/styles/primitives) and `wave_b` (independent surface/fixture slices).
   - Run `wave_a` first when present, then launch all `wave_b` edit subagents concurrently in a single turn using [fix_worker.md](./roles/fix_worker.md), passing each worker strictly its own `owned_files`, `tasks`, and target issues.
   - Call `frontbuild_fix_gate(action: "verify")` to validate diffs, run `fast_gate_cmds`, re-verify dirty-baseline protection, and save SHA-256-bound checkpoints.
2. **Capture & Anonymize (`frontbuild_capture`)**:
   - Handles Round `r >= 2` dynamic pruning, executes dual-lane fixtures, checks PNG sanity, diffs against prior round, carries forward clean unchanged screens, and returns **self-contained Beat 1 `tasks[]`**.
3. **Concurrent Audit Dispatch (`frontbuild_judge`)**:
   - Every `tasks[]` item returned by `frontbuild_capture` or `frontbuild_judge` carries its own `role_path`, `rubric_paths`, `schema`, `output_language`, and `payload`. Launch all `tasks[]` in the same step concurrently in a single turn (up to 4–6 parallel read-only subagents), passing each subagent strictly its own packet.
   - Submit Beat 1 JSON outputs to `frontbuild_judge(step: "beat1")`. Specialist runs (`lifecycle` / `motion` / `usability` only) complete scoring and report generation directly in this step; runs with `"visual"` continue to parallel source-trace (`step: "trace"`) and parallel multimodal visual slices (`step: "finalize"`) to produce `scorecard`, the decision report `frontbuild-r<n>.md`, its appendix `frontbuild-r<n>.audit.md`, and `next_action`.

## Stage 4 · Verification & Clean Archive (`frontbuild_finish`)
- **Spot-Verify**: Call `frontbuild_finish(action: "spot_verify")` for targeted `--only` re-capture, PNG freshness checks, and Before/After comparison cards.
- **Final Archive**: Call `frontbuild_finish(action: "archive", run_final_gate: true)` to run `final_gate_cmds` once, atomically merge `spec-delta.md` into `.frontbuild/baseline/spec.md`, update `remaining_roadmap.md`, and purge intermediate rounds `r1..r(n-1)`.
- Create scoped local `git commit`s (excluding `dirty_baseline_snapshot`) only when explicitly requested by the user.
