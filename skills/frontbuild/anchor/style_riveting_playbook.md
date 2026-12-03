# Pre-Audit Style Riveting Playbook

> **Isolation Rule**: `skill/anchor/` is ONLY for the coordinator during Stage 1.5 (Style Riveting). NEVER pass files from this directory to cold-start blind panels (`P1`/`P2`).

---

## 1. Why Style Riveting First?
Without a single, implementation-free `style_anchor.md`, multi-round cold-start audits suffer two failures:
1. **Cross-round drift**: flipping visual direction between rounds;
2. **Standard-implementation overfitting**: baking CSS class names or compromises into the rubric causes reviewers to reward existing flaws.

---

## 2. Three-Tier Routing

### Tier A · Resume / Existing `style_anchor.md` (~3s fast pass)
For existing `.frontbuild/baseline/style_anchor.md` or assets imported via `import-legacy`:
1. Run `python "<SKILL_DIR>/engine/cli.py" anchor-lint "<project>/.frontbuild/baseline/style_anchor.md"`.
2. If `ok: true` and no redesign was requested -> **freeze and proceed to Stage 2**.
3. If source paths, CSS selectors/vars, or score/round leaks are reported -> strip offending lines and re-lint to 0 errors.

### Tier B · Existing Codebase / `DESIGN.md` Polish
Keep existing product identity while elevating craft to commercial flagship level:
1. Read existing `DESIGN.md` / `PRODUCT.md` and core styling tokens (coordinator only; never pass to blind panels). Consult `<SKILL_DIR>/anchor/impeccable/reference/document.md` and surface mode guides if needed.
2. Distill a pure 30–60 line `style_anchor.md` following `templates/style_anchor.template.md`:
   - Visual worldview & Dark/Light lighting philosophy (independent surface parity, never mechanical inversion);
   - Materiality, depth & visual noise redlines;
   - Color restraint (90%+ neutral scale + 2–3 semantic accents + CTA hierarchy budget);
   - Typography, concentric geometry, rhythm & browser surfaces (scrollbars, caret, selection, focus ring);
   - Category benchmarks (craft spirit, not layout cloning) + end-user copy purity.
3. Save to `<project>/.frontbuild/baseline/style_anchor.md`, pass `anchor-lint`, and confirm once (skip confirmation under `--auto` or `audit`/`polish` silent extract).

### Tier C · Greenfield / Full Redesign (5-Step Riveting Flow)
1. **Product Truth & Mode (`PRODUCT.md`)**: Classify core surface (`operate`, `persuade`, `read`, `experience`). If `PRODUCT.md` is missing, capture target users, core tasks, shell boundaries, theme policy, and redlines.
2. **Industry Design Intelligence (`ui-ux-pro-max` CLI — never bulk-read CSVs)**:
   ```bash
   python "<SKILL_DIR>/anchor/ui-ux-pro-max/scripts/search.py" "<product_type> <industry> <keywords>" --design-system -p "<Project Name>"
   ```
   Run targeted follow-up queries (`--domain typography|color|ux`) to extract palette, font pairings, and anti-patterns.
3. **Direction Roll & Challenger Discipline (`impeccable concept-seed`)**:
   - Name category clichés (the rut) and derive candidate visual worlds from authentic audience traditions.
   - Run `"<SKILL_DIR>/anchor/impeccable/scripts/impeccable" concept-seed --scope direction --mode <operate|persuade|read|experience>` (use `impeccable.cmd` on Windows).
   - Judge each challenger on audience fit × product clarity; extract the strongest systemic discipline (`raised`) from eliminated challengers into the primary direction.
4. **Visual Direction Picker (`impeccable serve-question` + `shot`)**:
   - Render standalone HTML mocks under `<project>/.impeccable/mocks/decision/` (`assigned`, `model-pick`, 1–2 `competitive`, `canon`) and capture PNGs via `impeccable shot`.
   - Start `impeccable serve-question --start --payload "<project>/.impeccable/questions/direction-payload.json"` so the user picks, rerolls (`safer`/`bolder`), or steers interactively.
   - *(Fallback if local server is unavailable: present captured PNGs via Artifact `carousel` + `ask_question`.)*
5. **Key Surface Prototype & Freeze**:
   - Optionally render 1–2 key viewports via `impeccable shot`, update `DESIGN.md`, and distill 30–60 lines of source-free `style_anchor.md` passing `anchor-lint` (`0` errors).

---

## 3. Authority Precedence
Once frozen: **`style_anchor.md` > project `DESIGN.md` > built-in `rubrics/`**. Never alter the macro worldview mid-loop unless the user explicitly requests a redesign.
