# Pre-Audit Style Riveting & Greenfield Playbook (`frontbuild_anchor`)

> **Isolation Rule**: Files in `skills/frontbuild/anchor/` are ONLY for Stage 1.5 (`frontbuild_anchor`). NEVER pass paths or content from this directory to cold-start blind panels (`P1`/`P2-Phase1`).

---

## 1. Why Style Riveting First?
Without a single, implementation-free `style_anchor.md`, multi-round cold-start audits suffer two failures:
1. **Cross-round drift**: flipping visual direction between rounds;
2. **Standard-implementation overfitting**: baking CSS class names or compromises into the rubric causes reviewers to reward existing flaws.

---

## 2. Three-Tier Routing (via `frontbuild_anchor`)

### Tier A · Existing `style_anchor.md` / Resume
For existing `.frontbuild/baseline/style_anchor.md` or imported legacy baselines:
1. Call `frontbuild_anchor(action: "freeze", project_root, style_anchor_path)`.
2. If `anchor_lint.ok === true` and no redesign was requested -> **proceed to Stage 2**.
3. If source paths, CSS selectors/vars, or score/round leaks are reported -> strip offending lines and re-call `freeze`.

### Tier B · Existing Codebase / `DESIGN.md` Polish
Keep existing product identity while elevating craft to commercial flagship level:
1. Inspect existing `DESIGN.md` / `PRODUCT.md` and core styling tokens (coordinator only; consult `impeccable/reference/document.md` if needed).
2. Distill a pure 30–60 line `style_anchor.md` following `templates/style_anchor.template.md` (covering worldview & dark/light lighting philosophy, materiality & visual noise bans, 90%+ neutral scale + 2–3 accents + CTA hierarchy, typography & native browser surfaces, category benchmarks, and copy purity).
3. Call `frontbuild_anchor(action: "freeze", project_root, style_anchor_md)` — passes `anchor-lint` and freezes `.frontbuild/baseline/style_anchor.md`.

### Tier C · Greenfield / Full Redesign (5-Step `frontbuild_anchor` Flow)
1. **Product Brief (`action: "brief"`)**:
   - Collect target users, core tasks, surface mode (`operate` | `persuade` | `read` | `experience`), theme polarity, and redlines.
   - Call `frontbuild_anchor(action: "brief", project_root, brief)` to persist `PRODUCT.md`.
2. **Industry Design Intelligence (`action: "design_search"`)**:
   - Never bulk-read CSVs directly. Call `frontbuild_anchor(action: "design_search", query, project_name)` (optionally follow up with `domain: "typography" | "color" | "ux"`) powered by the built-in pure TypeScript BM25 engine over `ui-ux-pro-max/data/*.csv`.
3. **Direction Roll & Challenger Discipline (`action: "concept_seed"`)**:
   - Name category clichés and derive candidate visual worlds from authentic audience traditions.
   - Call `frontbuild_anchor(action: "concept_seed", project_root, mode, scope: "direction")` (invokes bundled `impeccable` binary).
   - Extract the strongest systemic discipline from eliminated challengers into the primary direction.
4. **Visual Direction Picker (`action: "visual_picker"`)**:
   - Render standalone HTML mocks under `<project>/.impeccable/mocks/decision/` (`assigned`, `model-pick`, 1–2 `competitive`, `canon`).
   - Start the picker with `frontbuild_anchor(action: "visual_picker", project_root, mocks_dir, payload_path, wait: false)` to capture the cards and get the live URL and key.
   - Show the returned URL to the user so they can open the cards and choose. Then call `frontbuild_anchor(action: "visual_picker", project_root, key, wait: true)` with the returned key to collect that choice.
   - If the user requests a reroll, return to `concept_seed`, render the new options, and repeat the picker flow.
   - If either call returns `picker: "carousel"`, show the returned screenshots as labeled cards and ask the user to choose. Wait for their answer before calling `freeze`.
5. **Freeze Charter (`action: "freeze"`)**:
   - Use the user's selected direction. Optionally prototype 1–2 key viewports, update `DESIGN.md`, and distill 30–60 lines of source-free `style_anchor.md` via `frontbuild_anchor(action: "freeze", project_root, design_md, style_anchor_md)`.

---

## 3. Authority Precedence
Once frozen: **`style_anchor.md` > project `DESIGN.md` > built-in `rubrics/`**. Never alter the macro worldview mid-loop unless the user explicitly requests a redesign.
