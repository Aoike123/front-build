<div align="center">

<img src="assets/logo.svg" width="72" alt="Front Build logo">

# Front Build (`frontbuild`)

**Build commercial-grade frontend UI with AI — speak naturally while the plugin aligns visual direction, runs isolated real-browser blind audits, and polishes iteratively**

Supports **Antigravity · Claude Code · Codex** ｜ **TypeScript / Node.js · No Python required** ｜ **Windows · macOS · Linux**

**English** · [简体中文](./README.zh-CN.md)

</div>

---

## Why Front Build?

Asking an AI to "make this UI look better" hits four predictable bottlenecks:

| Common Bottleneck | How Front Build Solves It |
| :--- | :--- |
| **Generic AI template look** | Locks visual direction before editing code: new projects align on product goals and let you pick from real rendered style cards, keeping every round consistent. |
| **Self-grading & score inflation** | **Isolated real-browser blind audit**: screenshots are anonymized before review so evaluators judge strictly from real rendered pixels and objective metrics, isolated from source code and score history. |
| **Slow full-site re-runs after tiny edits** | **Scoped incremental re-capture**: re-captures only the screens affected by recent changes and reuses verified passing screens from the previous round. |
| **Complex flags to remember** | **Pure natural language**: describe what you want in plain words, and the AI translates your intent across the full pipeline automatically. |

---

## Quick Install (30 Seconds)

> The repository includes the compiled `dist/` bundles and launcher `bin/run-node.cjs`. With Node.js >= 20, the MCP server starts without an `npm install` in the plugin directory.

### Option 1: Direct Install in Antigravity (Recommended)
```bash
agy plugin install https://github.com/Aoike123/front-build
```
Or clone directly into your plugins directory (start a fresh chat afterwards to load the `frontbuild` skill and MCP server):
- **Windows**: `git clone https://github.com/Aoike123/front-build.git "%USERPROFILE%\.gemini\config\plugins\front-build"`
- **macOS / Linux**: `git clone https://github.com/Aoike123/front-build.git ~/.gemini/config/plugins/front-build`

### Option 2: Offline Release Bundles
Download the archive for your OS from [Releases](https://github.com/Aoike123/front-build/releases/latest) (pre-bundled with the platform `impeccable` binary) and extract it so `plugin.json` sits at the plugin folder root:
- **Windows (x64)**: `front-build-v*-windows-x64.zip` → `%USERPROFILE%\.gemini\config\plugins\front-build\`
- **macOS (Apple Silicon / Intel)**: `front-build-v*-darwin-arm64.tar.gz` / `darwin-x64.tar.gz` → `~/.gemini/config/plugins/front-build/`
- **Linux (x64 / arm64)**: `front-build-v*-linux-x64.tar.gz` / `linux-arm64.tar.gz` → `~/.gemini/config/plugins/front-build/`
- **Lightweight portable bundle**: `front-build-v*-portable.zip` (downloads and SHA-256 verifies the platform binary on first greenfield visual picker run)

### Option 3: Claude Code / OpenAI Codex
The repository ships `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, and `.mcp.json`. Point your plugin config to this directory to load `./skills/frontbuild/SKILL.md` and the dual-layer TypeScript MCP server natively.

---

## Support boundaries

| Area | Requirement or behavior |
| --- | --- |
| Runtime | Node.js >= 20. The zero-runtime-dependency guarantee applies only to the MCP server. |
| Tier 0 detection | An existing supported native runner takes precedence (Tier 1). Otherwise, Tier 0 applies if there is no `package.json`, or if there are at most 3 detected routes and at most 3 HTML entries with no SPA router. |
| Tier 2 fixtures | The target project must have Playwright and its Chromium browser installed. |
| Archive | When the workflow does not select automatic archive, the user must explicitly choose to archive before the baseline is updated. |

## How to Use — Just Speak Naturally

Share your goal in plain language:

- **Read-only audit report (keep code untouched)**:
  > "Use frontbuild to audit the current frontend, check modal dialogs and keyboard focus, and give me a report without editing code."
- **End-to-end automated polish**:
  > "Use frontbuild to improve the visual hierarchy and settings modal transitions on this page, and run until it passes."
- **Greenfield build or full redesign**:
  > "Use frontbuild to design a minimal developer observability console from scratch — align product positioning first and let me pick style cards."
- **Resume work or spot-verify final edits**:
  > "Use frontbuild to continue from the last checkpoint." / "I only updated light and dark views of the settings page — spot-verify those with frontbuild."

---

## What You'll Experience

1. **Project detection & uncommitted-work protection**
   Detects your project's existing test and preview setup and snapshots uncommitted workspace files before making any edits.
2. **Visual baseline when aesthetics are in scope**
   When your request covers visual design, new product builds, or redesigns, aligns target users, core tasks, palette/typography intelligence, and live rendered HTML style cards for your sign-off. When you ask strictly for interaction, motion, or usability checks, it skips visual anchoring and starts verifying right away.
3. **Real-browser capture + blind audit + targeted polish**
   Captures real multi-screen renders and tests interactions/motion on demand; every round delivers a structured report with real screenshots, quantitative scores, and concrete source fixes while re-capturing only affected screens.
4. **Clean wrap-up**
   Archiving consolidates the final design baseline and cleans up intermediate round artifacts. Local commits happen only when you explicitly ask for them.

---

## Four Equal Review Dimensions (Pick Any 1 or More)

Every dimension is equal and optional — pick a single specialist check or combine several freely depending on your task:

| Dimension | What It Inspects | Example Prompt Phrase |
| :--- | :--- | :--- |
| **Visual Craft** | Layout rhythm, whitespace, typography, light/dark parity, plus clipping, overlap, broken assets, and alignment glitches | "Polish visual hierarchy and fix layout glitches" |
| **Interaction & Accessibility** | Dialog focus flow, drag-dismiss safety, `Esc` layering, rapid reopen, WCAG checks | "Check modals, drawers, forms, and keyboard accessibility" |
| **Motion Smoothness** | Enter/exit frame smoothness, layout jitter, reduced-motion compliance | "Inspect transition animations and smoothness" |
| **Real-Task Usability** | End-to-end flow completion, inline validation, error recovery, cognitive load | "Walk through the create/settings flow and test usability" |

> Want a quick single-focus check? Ask only for motion or modal accessibility, and Front Build runs just that dimension while skipping visual anchoring.

---

<details>
<summary><b>Advanced: Dual-Layer MCP Architecture, Local Development & Credits</b></summary>

### Dual-Layer MCP × Workflow Architecture
- **Layer 1 · Thin MCP Gateway (`dist/mcp/server.js`, launched via `bin/run-node.cjs`)**: Zero runtime dependencies, exposing 6 coarse-grained tools to keep host context lean:
  - `frontbuild_session`: Project tier detection, dirty-file locking, and session start/resume/import
  - `frontbuild_anchor`: Greenfield product alignment (`brief` / `design_search` / `concept_seed` / `visual_picker` / `freeze`)
  - `frontbuild_capture`: Round 2+ incremental pruning, dual-lane fixture execution, PNG sanity checks, and blind packet generation
  - `frontbuild_judge`: Consolidates Beat 1, source trace, and blind visual evaluations into deterministic scorecards and reports
  - `frontbuild_fix_gate`: Disjoint Wave A/B file ownership checks, fast gates, and dirty-baseline re-verification
  - `frontbuild_finish`: Targeted spot-verification and locked atomic baseline archiving
- **Layer 2 · TypeScript Engine & Pipelines (`src/workflows/` + `src/engine/`)**: Pure Node.js standard-library PNG decoding and pixel diffing, deterministic scoring gates, BM25 design search, dirty-state protection, and 3-section report rendering.
- **Parallel Subagent Orchestration (`skills/frontbuild/roles/`)**: Self-contained role specs (`fix_worker.md` + per-dimension reviewer roles) enable concurrent Wave A/B disjoint-file edits and multi-slice parallel blind audits.

### Local Source Development & Tests (Contributors)
```bash
node bin/run-node.cjs --npm install
node bin/run-node.cjs --typecheck
node bin/run-node.cjs --build
node bin/run-node.cjs --test
```

### Bundled References & Credits
| Internal Path | Source | Role |
| :--- | :--- | :--- |
| `skills/frontbuild/anchor/impeccable/` | `impeccable` v4.12.0 | Style riveting engine (`concept-seed` / `serve-question` / `shot`) |
| `skills/frontbuild/anchor/ui-ux-pro-max/` | `ui-ux-pro-max` | Industry palette, typography & UX CSV knowledge base (pure TS BM25 search) |
| `skills/frontbuild/rubrics/visual/` | `impeccable/{craft-floor,polish}` + `interface-review` | Visual craft rubric |
| `skills/frontbuild/rubrics/micro/` | `web-design-guidelines` + `break-ui` | Micro-defect rubric |
| `skills/frontbuild/rubrics/lifecycle/` | `better-accessibility` + `accessibility-engineering` + `state-machine` | Interaction lifecycle & accessibility rubric |
| `skills/frontbuild/rubrics/motion/` | `review-animations` + `animation-performance` + `vercel-react-best-practices` | Motion & smoothness rubric |
| `skills/frontbuild/rubrics/usability/` | `impeccable/critique-rubric` | Real-task usability & cognitive-load rubric |

</details>
