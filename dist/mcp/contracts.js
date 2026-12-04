function typed(schema) {
    return schema;
}
const str = typed({ type: 'string' });
const bool = typed({ type: 'boolean' });
const integer = typed({ type: 'integer', minimum: 1 });
const num = (minimum, maximum) => typed({ type: 'number', minimum, maximum });
export const choice = (...values) => typed({ type: 'string', enum: values });
const lit = (value) => typed({ const: value, type: 'string' });
const list = (items, minItems = 0) => typed({ type: 'array', items, minItems });
const either = (...anyOf) => typed({ anyOf });
export function obj(properties, required = []) {
    return typed({
        type: 'object', properties, required, additionalProperties: false,
    });
}
function withAnyOfRequired(schema, groups, _presenceKey) {
    return typed({
        ...schema, anyOf: groups.map((required) => ({ required })),
    });
}
const strings = list(str);
const panels = list(choice('visual', 'micro', 'lifecycle', 'motion', 'usability', 'P1', 'P2', 'P3', 'P4', 'P5'), 1);
const command = either(str, list(str, 1));
const lane = either(command, obj({ cmd: command, panels, supports_only: bool, supports_panels: bool }, ['cmd']));
const lanes = obj({ parallel: list(lane), serial: list(lane) }, ['parallel', 'serial']);
const gate = obj({ mode: choice('average', 'per_screen'), threshold: num(0, 10) }, ['mode', 'threshold']);
const worker = obj({ worker_id: str, owned_files: list(str, 1), tasks: strings, instructions: str }, [
    'worker_id', 'owned_files',
]);
const common = {
    project_root: { ...str, description: 'Absolute path to the target project.' },
    change_id: str,
};
const round = { round_index: integer };
function contract(fields, required = []) {
    return obj({ ...common, ...fields }, ['project_root', ...required]);
}
function action(name, fields, required = []) {
    return contract({ action: lit(name), ...fields }, ['action', ...required]);
}
function step(name, fields, required = []) {
    return contract({
        step: lit(name), run_id: str, ...round,
        calibrate: { ...bool, description: 'Request visual calibration. Only takes effect on finalize.' },
        ...fields,
    }, ['step', 'run_id', ...required]);
}
const legacy = { style_anchor_path: str, baseline_doc_path: str, roadmap_doc_path: str, shots_dir: str };
const screen = obj({ screen_id: str }, ['screen_id']);
const declaredScreen = typed({ ...screen, additionalProperties: true });
const openRecord = typed({ type: 'object' });
export function createToolDefinitions(loadPanelSchema) {
    return {
        frontbuild_session: {
            description: 'Start, resume or inspect a project session, or import legacy baseline evidence.',
            variants: [
                action('start', {
                    locale: {
                        ...str,
                        description: 'BCP-47 conversation language used for reviewer free text. Report labels and templates support zh-CN and en: zh locales use zh-CN, and all other locales use English.',
                    },
                    mode: choice('audit', 'polish', 'new', 'resume', 'spot', 'anchor'),
                    panels,
                    auto: bool,
                    max_rounds: integer,
                    stop_gate: gate,
                    fixture_tier: choice('tier0', 'tier1', 'tier2', 'legacy'),
                    fixture_lanes: lanes,
                    fast_gate_cmds: list(command),
                    final_gate_cmds: list(command),
                    redlines: strings,
                }),
                action('status', {}),
                action('import', legacy, ['style_anchor_path']),
                action('import_legacy', legacy, ['style_anchor_path']),
            ],
        },
        frontbuild_anchor: {
            description: 'Write a product brief, explore design options, pick a direction and freeze the visual charter.',
            variants: [
                action('brief', { brief: either(str, openRecord) }, ['brief']),
                action('design_search', { query: str, project_name: str, domain: str, stack: str, max_results: integer }, ['query']),
                action('concept_seed', { mode: choice('operate', 'persuade', 'read', 'experience'), scope: str }, ['mode']),
                withAnyOfRequired(action('visual_picker', {
                    mocks_dir: str,
                    payload_path: str,
                    key: str,
                    wait: bool,
                    answer: obj({ optionId: str, rerollRegister: str }, ['optionId']),
                    reroll_register: choice('plain', 'safer', 'bolder'),
                }), [['key'], ['mocks_dir', 'payload_path']]),
                withAnyOfRequired(action('freeze', { style_anchor_path: str, style_anchor_md: str, design_md: str }), [['style_anchor_path'], ['style_anchor_md']], 'style_anchor_md'),
            ],
        },
        frontbuild_capture: {
            description: 'Run fixture lanes, freeze evidence, and issue anonymous blind-review packets.',
            variants: [
                contract({
                    ...round,
                    manifest_path: str,
                    fixture_lanes: lanes,
                    expected_changed: strings,
                    changed_files: strings,
                    artifact_dir: str,
                    enabled_panels: panels,
                    declared_screens: list(either(str, declaredScreen)),
                    enable_pruning: bool,
                    max_per_slice: integer,
                    max_concurrency: integer,
                }),
            ],
        },
        frontbuild_judge: {
            description: 'Submit Beat 1, frozen trace and visual slice results for one captured run.',
            variants: [
                step('beat1', {
                    p2: list(typed(loadPanelSchema('p2_blind_phase1'))),
                    p3: typed(loadPanelSchema('p3_lifecycle')),
                    p4: typed(loadPanelSchema('p4_motion')),
                    p5: typed(loadPanelSchema('p5_usability')),
                }),
                step('trace', {
                    evidence_key: str, p2_traced: list(typed(loadPanelSchema('p2_trace_phase2'))),
                }, ['p2_traced', 'evidence_key']),
                withAnyOfRequired(step('finalize', {
                    p1_slices: list(typed(loadPanelSchema('p1_visual_slice'))),
                    calibration: typed(loadPanelSchema('p1_calibration')),
                }), [['p1_slices'], ['calibration']]),
            ],
        },
        frontbuild_fix_gate: {
            description: 'Freeze worker file ownership and verify actual edits and fast gates.',
            variants: [
                action('prepare', { ...round, wave_a: worker, wave_b: list(worker) }),
                action('verify', { ...round, results: list(typed(loadPanelSchema('fix_worker_result'))) }, ['results']),
            ],
        },
        frontbuild_finish: {
            description: 'Recapture selected screens or publish the final round to the locked baseline.',
            variants: [
                action('spot_verify', {
                    ...round,
                    screen_ids: list(str, 1),
                    artifact_dir: str,
                    capture_cmd: command,
                    before_manifest: str,
                    after_manifest: str,
                }, ['screen_ids']),
                action('archive', {
                    user_decision: { ...choice('approve'), description: 'Explicit approval required for non-auto sessions.' },
                    final_round_dir: str,
                    allow_superseded: { ...bool, description: 'Allow an earlier round only if the latest completed round has zero P0 issues and no blockers.' },
                    run_final_gate: { ...bool, description: 'Configured final gates always run on archive. False is allowed only when no commands are configured.' },
                    remaining_roadmap_md: str,
                    artifact_dir: str,
                }),
            ],
        },
    };
}
