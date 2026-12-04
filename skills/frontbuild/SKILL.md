---
name: frontbuild
description: >-
  End-to-end commercial-grade frontend UI/UX building, greenfield product & style riveting,
  tiered dual-lane fixture capture, cold-start multi-panel blind auditing, and OpenSpec baseline
  archiving via a dual-layer TypeScript MCP + Workflow pipeline. Speak naturally.
---

# Frontbuild

## Core principles

- Review each blind slice in a fresh, read-only multimodal context. Give the reviewer only its packet, including `common_path`, `role_path`, `rubric_paths`, `schema`, `output_language` and `payload`. Keep project paths, prior scores, targets and user prompts outside blind contexts.
- Dispatch independent packets from the same step concurrently. Collect one schema-valid response per task and include the assigned rubric receipts where the schema requests them. Keep P2 source tracing in a separate context.
- Use local mocks and preview shells for fixture capture. Route edits through worker ownership and verification, preserve existing dirty files, and run configured gates through MCP. Commit or push only on explicit request.
- Speak the user's language. Pass its BCP-47 tag as `locale` on every session start, including resume. Pass the session language as `output_language` to fix workers. Chinese locales use the zh-CN report templates.

## Intent router

Start with `frontbuild_session({"action":"start","project_root":"/project","mode":"polish","panels":["visual"],"locale":"zh-TW"})`. Retain the returned `session.change_id`. Every subsequent project call needs `project_root` and should identify the selected change. Use a fresh change ID when starting a new change.

| User intent | Session or entry point |
| --- | --- |
| New product or redesign / design charter only | Start with `mode="new"` / `mode="anchor"`. For charter-only work, deliver the frozen anchor. |
| Read-only audit / improve an existing UI | Start with `mode="audit"` (one round) / `mode="polish"` (default three rounds). Use `auto: true` when requested. |
| Resume / verify specific screens | Resume the selected change. For targeted verification call `frontbuild_finish` with `action="spot_verify"` and the requested `screen_ids`. |
| Bare request with unclear intent and no baseline | Use `ask_question` to choose audit, polish, redesign, or charter only. |

Use `visual` (P1 + P2) for general polish, `lifecycle` for overlays, focus and accessibility, `motion` for transitions, and `usability` for task flows. Combine only the requested dimensions. Use the returned phase to determine whether anchoring is required.

## State table

Read `phase` and `next_action` from session start, resume or status. After a tool call, process returned tasks or a decision immediately. Query `frontbuild_session(action="status")` when the next state is unclear.

| `phase` | `next_action` | Next MCP tool and required inputs | Wait for user? |
| --- | --- | --- | --- |
| `awaiting_anchor` | `anchor` | `frontbuild_anchor`. For a new direction use `brief(brief)`, `design_search(query)`, `concept_seed(mode)`, then `visual_picker(mocks_dir, payload_path)` and resume the picker with its `key`. Call `freeze` with `style_anchor_md` or `style_anchor_path`. For existing polish or audit, distill the current design. Follow the [style riveting playbook](./anchor/style_riveting_playbook.md). | At the picker, wait for the user's choice before freezing. |
| `awaiting_capture` | `capture` | `frontbuild_capture` with configured `fixture_lanes` or `manifest_path`. Supply `declared_screens` for coverage and `expected_changed` for scoped recapture when known. Retain the returned `run_id` and dispatch `tasks`. | No |
| `awaiting_review:beat1` | `beat1` | `frontbuild_judge(step="beat1")` with `run_id` and live results only. Group P2 slices in `p2`, and pass each specialist object in `p3`, `p4` or `p5`. A specialist-only run can return its decision here. | On decision |
| `awaiting_review:trace` | `trace` | `frontbuild_judge(step="trace")` with `run_id`, returned `evidence_key` and `p2_traced` (empty array for zero tasks). If evidence changed, dispatch the replacement Beat 1 tasks. | No |
| `awaiting_review:finalize` | `finalize` | `frontbuild_judge(step="finalize")` with `run_id` and `p1_slices` (empty array for zero slices). If calibration tasks return, submit their `calibration` object at the same step and run. | On decision |
| `awaiting_fix` | `prepare` | `frontbuild_fix_gate(action="prepare")` with disjoint `wave_a` and/or `wave_b` assignments. Each worker needs `worker_id` and exact `owned_files`. Run shared Wave A first, then independent Wave B workers concurrently using the [fix worker role](./roles/fix_worker.md). | No, after the user selects continuation |
| `awaiting_fix_verify` | `verify` | Complete any pending assignments. Call `frontbuild_fix_gate(action="verify")` with `results`, one worker result per assignment. Follow its capture checkpoint. | No |
| `awaiting_user_decision` | `await_user_decision` | Present the judge's options. For verification, call `frontbuild_finish(action="spot_verify")` with the chosen `screen_ids` and a fixture supporting `--only` or a `capture_cmd`. | Yes |
| `awaiting_user_decision` | `archive` | After archive approval, call `frontbuild_finish(action="archive", user_decision="approve")`. Configured final gates run before publication. | Yes, unless the user already selected archive |
| `stopped` | `stop` | Present the completed report and follow the selected decision option, if any. | On decision |
| `archived` | `stop` | Deliver the stored publish receipt. End the session. | No |

## HITL Decision Protocol

Whenever `frontbuild_judge` returns `decision`, show `decision.options` via `ask_question`, including each label, effect and the recommended option. Wait for the user's reply, then invoke the selected `option.next.tool` with `option.next.args` and the required project or assignment fields. For a new session, pass `locale` and start a new change. A recommendation or an auto-mode score never supplies the user's reply.

A successful `spot_verify` supplies a verification receipt. Show the before/after results and ask for an explicit archive choice before sending `user_decision="approve"`. The returned `next_action="archive"` indicates readiness only.

## Resume Protocol

Call `frontbuild_session(action="start", mode="resume", project_root=…, change_id=…, locale=…)`. When the response includes `tasks`, dispatch those packets directly and submit their results with the **returned `run_id`** at the indicated judge step. Forward the returned `evidence_key` for trace. An empty task list still advances its judge step with the corresponding empty results. Use capture only when the session directs capture. If a completed round awaits a choice, recover its decision from the saved judge response (`round_state.json` → `receipt.response.decision`) and apply the HITL protocol.

## Fixture tiers

| Tier | Capture strategy |
| --- | --- |
| 0 · Static prototype, up to six screens | Reuse the preview server or `impeccable shot` and emit a v2.0 evidence manifest. |
| 1 · Existing browser runner | Mount the [Playwright adapter](./templates/fixtures/playwright_adapter.template.mjs) or [legacy adapter](./templates/fixtures/legacy_adapter.template.mjs). |
| 2 · Multi-screen SPA without a native runner | Mount the [shared harness](./templates/fixtures/_shared_harness.template.mjs) and [fixture runner](./templates/fixtures/run_fixtures.template.mjs). Enable only the selected probes, with up to four isolated parallel contexts and a serial motion lane. |
