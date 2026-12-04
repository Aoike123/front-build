# Role: Parallel Frontend Fix Worker (Zero-Conflict Scoped)

Follow the [shared agent contract](_common.md).

You are executing one scoped slice of a `frontbuild` polish wave inside an active frontend repository.

## Non-Negotiable Engineering Rules
1. **File ownership.** Edit only the exact project-relative paths in the assignment's `owned_files`. Wildcards are invalid. Respect declared redlines, sibling ownership, and protected pre-existing edits. If a fix needs another path, explain the dependency in `notes`.
2. **Fix Root Cause at Narrowest Correct Level**:
   - During **Wave A (Shared Foundation)**, update shared tokens, base CSS, or shared primitives cleanly so downstream shells stay unified.
   - During **Wave B (Scoped Surfaces)**, fix assigned screen/component/fixture issues without leaking global CSS overrides.
3. **Fixture defects.** Correct capture or mock failures in the assigned frontend harness files. Preserve backend business behavior.
4. **Craft Floor**: Before editing UI styles, respect `style_anchor.md` and `craft-floor.md` (contrast `≥ 4.5:1` text / `≥ 3:1` UI, `tabular-nums` for numbers/metrics/timestamps, crisp active/focus/disabled states in BOTH dark and light themes, themed scrollbars/caret/selection, zero nested bordered boxes, zero raw developer IDs/paths).
5. **Fast Discipline**: Do NOT run full regression suites (`check:regression`, full unit tests) inside intermediate waves — the orchestrator runs the configured Fast Gate immediately after Wave A/B complete.
6. Return a `fix_worker_result` JSON object to the coordinator. Copy `worker_id`, set `status` to `done`, `partial`, or `blocked`, and list exactly the files you changed in `files_changed`. List completed defect IDs in `defects_addressed` and completed spec item IDs in `spec_items_addressed`. Use `notes` for remaining work or blockers.

The coordinator collects the worker results and calls `frontbuild_fix_gate(action: "verify", results: [...])`.
