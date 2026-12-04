import fs from 'node:fs';
import { childPath, createRunId, writeJsonAtomic, processExists, childGroupExists, workflowChildren } from '../engine/fs-utils.js';
import { validateSchema } from '../engine/schema-validator.js';
import { session, panelSchema, projectHome } from '../workflows/session.js';
import { anchor } from '../workflows/anchor.js';
import { capture } from '../workflows/capture.js';
import { judge } from '../workflows/judge.js';
import { fixGate } from '../workflows/fix-gate.js';
import { finish } from '../workflows/finish.js';
const str = { type: 'string' }, bool = { type: 'boolean' }, integer = { type: 'integer', minimum: 1 };
const list = (items, minItems = 0) => ({ type: 'array', items, minItems });
const choice = (...values) => ({ type: 'string', enum: values });
const obj = (properties, required = []) => ({
    type: 'object',
    properties,
    required,
    additionalProperties: false,
});
const either = (...anyOf) => ({ anyOf });
const strings = list(str), panels = list(choice('visual', 'micro', 'lifecycle', 'motion', 'usability', 'P1', 'P2', 'P3', 'P4', 'P5'), 1), command = either(str, list(str, 1));
const lane = either(command, obj({ cmd: command, panels, supports_only: bool, supports_panels: bool }, ['cmd']));
const lanes = obj({ parallel: list(lane), serial: list(lane) }, ['parallel', 'serial']);
const gate = obj({ mode: choice('average', 'per_screen'), threshold: { type: 'number', minimum: 0, maximum: 10 } }, ['mode', 'threshold']);
const worker = obj({ worker_id: str, owned_files: list(str, 1), tasks: strings, instructions: str }, [
    'worker_id',
    'owned_files',
]);
const common = {
    project_root: { type: 'string', description: 'Absolute path to the target project.' },
    change_id: str,
};
const round = { round_index: integer };
function contract(fields, required = []) {
    return obj({ ...common, ...fields }, ['project_root', ...required]);
}
function action(name, fields = {}, required = []) {
    return contract({ action: { const: name, type: 'string' }, ...fields }, ['action', ...required]);
}
function step(name, fields, required = []) {
    return contract({ step: { const: name, type: 'string' }, run_id: str, ...round, calibrate: bool, ...fields }, ['step', 'run_id', ...required]);
}
const legacy = { style_anchor_path: str, baseline_doc_path: str, roadmap_doc_path: str, shots_dir: str };
const definitions = {
    frontbuild_session: {
        description: 'Start, resume or inspect a project session, or import legacy baseline evidence.',
        variants: [
            action('start', {
                locale: {
                    type: 'string',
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
            action('status'),
            action('import', legacy, ['style_anchor_path']),
            action('import_legacy', legacy, ['style_anchor_path']),
        ],
    },
    frontbuild_anchor: {
        description: 'Write a product brief, explore design options, pick a direction and freeze the visual charter.',
        variants: [
            action('brief', { brief: either(str, { type: 'object' }) }, ['brief']),
            action('design_search', { query: str, project_name: str, domain: str, stack: str, max_results: integer }, ['query']),
            action('concept_seed', { mode: choice('operate', 'persuade', 'read', 'experience'), scope: str }, [
                'mode',
            ]),
            {
                ...action('visual_picker', {
                    mocks_dir: str,
                    payload_path: str,
                    key: str,
                    wait: bool,
                    answer: obj({ optionId: str, rerollRegister: str }, ['optionId']),
                    reroll_register: choice('plain', 'safer', 'bolder'),
                }),
                anyOf: [{ required: ['key'] }, { required: ['mocks_dir', 'payload_path'] }],
            },
            {
                ...action('freeze', { style_anchor_path: str, style_anchor_md: str, design_md: str }),
                anyOf: [{ required: ['style_anchor_path'] }, { required: ['style_anchor_md'] }],
            },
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
                declared_screens: list(either(str, { ...obj({ screen_id: str }, ['screen_id']), additionalProperties: true })),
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
                p2: list(panelSchema('p2_blind_phase1')),
                p3: panelSchema('p3_lifecycle'),
                p4: panelSchema('p4_motion'),
                p5: panelSchema('p5_usability'),
            }),
            step('trace', { evidence_key: str, p2_traced: list(panelSchema('p2_trace_phase2')) }, ['p2_traced', 'evidence_key']),
            { ...step('finalize', { p1_slices: list(panelSchema('p1_visual_slice')), calibration: panelSchema('p1_calibration') }), anyOf: [{ required: ['p1_slices'] }, { required: ['calibration'] }] },
        ],
    },
    frontbuild_fix_gate: {
        description: 'Freeze worker file ownership and verify actual edits and fast gates.',
        variants: [
            action('prepare', { ...round, wave_a: worker, wave_b: list(worker) }),
            action('verify', { ...round, results: list(panelSchema('fix_worker_result')) }, ['results']),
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
function toolSchema(variants) {
    if (variants.length === 1)
        return variants[0];
    const selector = variants[0].properties?.action ? 'action' : 'step';
    const fields = Object.assign({}, ...variants.map((v) => v.properties));
    fields[selector] = choice(...variants.map((v) => String(v.properties[selector].const)));
    const required = variants[0].required.filter((k) => variants.every((v) => v.required?.includes(k)));
    return {
        ...obj(fields, required),
        allOf: variants.map((v) => ({
            if: { properties: { [selector]: v.properties[selector] } },
            then: {
                required: v.required,
                properties: Object.fromEntries(Object.keys(v.properties).map((k) => [k, {}])),
                additionalProperties: false,
                ...(v.anyOf ? { anyOf: v.anyOf } : {}),
            },
        })),
    };
}
export const tools = Object.entries(definitions).map(([name, d]) => ({
    name,
    description: d.description,
    inputSchema: toolSchema(d.variants),
}));
function validate(value, s, loc = '$') {
    validateSchema(value, s, loc);
    // The engine validator implements the role schema vocabulary. Tool contracts
    // additionally use unions for command strings/argv and action-specific inputs.
    if (Array.isArray(s.anyOf)) {
        const errors = [];
        if (!s.anyOf.some((sub) => {
            try {
                validate(value, sub, loc);
                return true;
            }
            catch (e) {
                errors.push(String(e));
                return false;
            }
        }))
            throw new Error(errors.join(' or '));
    }
    if (s.items && Array.isArray(value))
        value.forEach((v, i) => validate(v, s.items, loc + '[' + i + ']'));
    if (s.properties && value && typeof value === 'object')
        for (const [k, v] of Object.entries(value)) {
            if (Object.hasOwn(s.properties, k))
                validate(v, s.properties[k], loc + '.' + k);
        }
}
const handlers = {
    frontbuild_session: session,
    frontbuild_anchor: anchor,
    frontbuild_capture: capture,
    frontbuild_judge: judge,
    frontbuild_fix_gate: fixGate,
    frontbuild_finish: finish,
};
export class InvalidToolInput extends Error {
}
export async function callTool(name, args, signal, onPickerReady) {
    if (!Object.hasOwn(definitions, name))
        throw new InvalidToolInput('Unknown tool: ' + name);
    const key = name, variants = definitions[key].variants;
    const raw = args;
    const variant = variants.find((v) => ['action', 'step'].every((k) => !v.properties?.[k] || v.properties[k].const === raw?.[k]));
    if (!variant)
        throw new InvalidToolInput('Unknown action or step for ' + name);
    try {
        validate(args, variant);
    }
    catch (e) {
        throw new InvalidToolInput(String(e));
    }
    const input = args;
    signal?.throwIfAborted();
    const invoke = () => handlers[key](input, signal);
    if ('action' in input && ['status', 'design_search'].includes(input.action))
        return invoke();
    const lock = (operation) => withProjectLock(input.project_root, operation);
    if (key === 'frontbuild_anchor' && 'action' in input && input.action === 'visual_picker')
        return anchor(input, signal, lock, onPickerReady);
    return lock(async () => invoke());
}
async function withProjectLock(root, invoke) {
    const home = projectHome(root);
    fs.mkdirSync(home, { recursive: true });
    const claim = { pid: process.pid, createdAt: Date.now(), nonce: createRunId(), child_pgids: [] };
    const ticket = childPath(home, '.workflow-' + claim.pid + '-' + claim.nonce);
    writeJsonAtomic(ticket, claim);
    try {
        for (const entry of fs.readdirSync(home)) {
            const match = /^\.workflow-(\d+)-([0-9a-f-]{36})$/.exec(entry);
            if (!match)
                continue;
            const other = childPath(home, entry);
            if (other === ticket)
                continue;
            if (!processExists(Number(match[1]))) {
                let owner;
                try {
                    const record = fs.readFileSync(other, 'utf8');
                    if (record.length === 0) {
                        fs.rmSync(other, { force: true });
                        continue;
                    }
                    owner = JSON.parse(record.replace(/^\uFEFF/, ''));
                }
                catch (error) {
                    if (error.code === 'ENOENT')
                        continue;
                    throw new Error('Unverifiable workflow ticket', { cause: error });
                }
                if (owner.pid === Number(match[1]) && owner.nonce === match[2] && Array.isArray(owner.child_pgids) &&
                    owner.child_pgids.every((pid) => Number.isSafeInteger(pid) && pid > 0 && !childGroupExists(pid))) {
                    fs.rmSync(other, { force: true });
                    continue;
                }
            }
            throw new Error('Another project workflow is in progress');
        }
        return await workflowChildren.run((pid) => {
            claim.child_pgids = [...claim.child_pgids.filter(childGroupExists), pid];
            writeJsonAtomic(ticket, claim);
        }, invoke);
    }
    finally {
        function release() {
            if (claim.child_pgids.some(childGroupExists))
                setTimeout(release, 250).unref();
            else
                fs.rmSync(ticket, { force: true });
        }
        release();
    }
}
