# Panel 1 — Cross-slice visual calibration (blind)

Follow the [shared agent contract](_common.md).

Use only `payload.slices`, the completed visual evaluations for this round. Compare how reviewers scored comparable regions across shells, themes and viewport sizes. Look for the same flaw or strength receiving materially different scores. Allow for intentional layout changes and describe any limits on what the slices let you compare.

Return the three fields of `p1_calibration`:

- `adjustments` contains at most one entry per affected `screen_id` from the input. Set `delta` to the signed change to the screen's mean visual score, from `-1.5` to `1.5` inclusive. In `reason`, identify the comparison and explain the direction and magnitude. Leave the array empty when the evidence supports the existing scores.
- `cross_shell_findings` is an array of strings. Identify the screens and the shared pattern or inconsistency in each comparison. Use an empty array when no cross-shell finding is supported.
- `parity_summary` is a string describing overall parity across the supplied slices and any material gaps in coverage.
