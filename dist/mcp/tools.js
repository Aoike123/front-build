import fs from 'node:fs';
import { childPath, createRunId, writeJsonAtomic, processExists, childGroupExists, workflowChildren } from '../engine/fs-utils.js';
import { validateSchema } from '../engine/schema-validator.js';
import { session, panelSchema, projectHome } from '../workflows/session.js';
import { anchor } from '../workflows/anchor.js';
import { capture } from '../workflows/capture.js';
import { judge } from '../workflows/judge.js';
import { fixGate } from '../workflows/fix-gate.js';
import { finish } from '../workflows/finish.js';
import { choice, createToolDefinitions, obj } from './contracts.js';
const definitions = createToolDefinitions(panelSchema);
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
