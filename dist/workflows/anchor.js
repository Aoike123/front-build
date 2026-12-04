import fs from 'node:fs';
import path from 'node:path';
import { childPath, readJson, runCommand, createRunId, skillRoot, writeJsonAtomic, writeTextAtomic, } from '../engine/fs-utils.js';
import { generateDesignSystem, searchDomain, searchStack } from '../engine/design-search.js';
import { lintStyleAnchor } from '../engine/anchor-lint.js';
import { publishBaseline } from '../engine/spec-baseline.js';
import { anchorPath, changeDir, inProject, projectHome, saveSession, sessionState } from './session.js';
import { workflowState, assertAllowed } from './state.js';
function selectedSession(input) {
    if (!input.change_id && !fs.existsSync(childPath(projectHome(input.project_root), 'active.json')))
        return undefined;
    return sessionState(input);
}
function writableDocument(input, name) {
    const file = childPath(fs.realpathSync.native(input.project_root), name);
    const session = selectedSession(input);
    if (session ? session.profile.dirty_baseline_snapshot.some((raw) => {
        const rel = String(JSON.parse(raw)[0]);
        return process.platform === 'win32' ? rel.toLowerCase() === name.toLowerCase() : rel === name;
    }) : fs.existsSync(file))
        throw new Error('Protected dirty document: ' + name);
    return file;
}
function pickerFile(input) {
    const session = selectedSession(input);
    return childPath(session ? changeDir(session) : projectHome(input.project_root), 'picker.json');
}
const unlocked = (fn) => fn();
function impeccable(root, args, signal, acceptedExitCodes = [0]) {
    const win = process.platform === 'win32';
    const argv = [
        path.join(skillRoot, 'anchor/impeccable/scripts', win ? 'impeccable.cmd' : 'impeccable'),
        ...args,
    ];
    return runCommand(argv, root, {
        acceptedExitCodes,
        startsService: args[0] === 'serve-question' && args[1] === '--start',
        timeoutMs: 120000,
        signal,
    });
}
export async function anchor(input, signal, lock = unlocked, onPickerReady) {
    const root = fs.realpathSync.native(input.project_root);
    const session = selectedSession(input);
    if (session)
        assertAllowed(workflowState(session).phase, 'frontbuild_anchor', input.action);
    switch (input.action) {
        case 'brief': {
            const body = typeof input.brief === 'string'
                ? input.brief
                : Object.entries(input.brief)
                    .map(([k, v]) => '## ' + k + '\n\n' + (typeof v === 'string' ? v : JSON.stringify(v, null, 2)))
                    .join('\n\n');
            if (!body.trim())
                throw new Error('Empty product brief');
            const file = writableDocument(input, 'PRODUCT.md');
            writeTextAtomic(file, body.trimEnd() + '\n');
            return { product_path: file, next_action: 'design_search' };
        }
        case 'design_search':
            return {
                result: input.stack
                    ? searchStack(input.query, input.stack, input.max_results)
                    : input.domain
                        ? searchDomain(input.query, input.domain, input.max_results)
                        : generateDesignSystem(input.query, input.project_name, { format: 'markdown' }),
                next_action: 'concept_seed',
            };
        case 'concept_seed':
            try {
                const result = await impeccable(root, ['concept-seed', '--mode', input.mode, '--scope', input.scope ?? 'direction'], signal);
                return { concept: result.stdout, next_action: 'visual_picker' };
            }
            catch (error) {
                signal?.throwIfAborted();
                return { error: { code: 'IMPECCABLE_FAILED', message: String(error) }, next_action: 'concept_seed' };
            }
        case 'visual_picker':
            return visualPicker(input, signal, lock, onPickerReady);
        case 'freeze': {
            const picker = pickerFile(input);
            if (fs.existsSync(picker) && readJson(picker).status !== 'answered')
                throw new Error('A picker answer is required before freeze');
            const body = 'style_anchor_md' in input
                ? input.style_anchor_md
                : fs.readFileSync(path.resolve(root, input.style_anchor_path), 'utf8').replace(/^\uFEFF/, '');
            const lint = lintStyleAnchor(body);
            if (!body.trim() || !lint.ok)
                throw new Error('Invalid style anchor: ' + lint.errors.join(', '));
            const design = input.design_md === undefined ? undefined : writableDocument(input, 'DESIGN.md');
            publishBaseline(projectHome(root), (stage) => writeTextAtomic(childPath(stage, 'style_anchor.md'), body));
            if (design)
                writeTextAtomic(design, input.design_md);
            if (session?.anchor_pending) {
                delete session.anchor_pending;
                saveSession(session);
            }
            return { style_anchor_path: anchorPath(root), anchor_lint: lint, next_action: 'capture' };
        }
    }
}
async function visualPicker(input, signal, lock, onReady) {
    const root = fs.realpathSync.native(input.project_root);
    const started = await lock(async () => {
        const file = pickerFile(input);
        if (input.key) {
            const picker = readJson(file);
            if (picker.key !== input.key)
                throw new Error('Stale picker key');
            return { file, picker, errors: [] };
        }
        const dir = input.mocks_dir ? inProject(root, input.mocks_dir) : undefined, screenshots = [], errors = [];
        const list = (folder, ext) => fs
            .readdirSync(folder, { withFileTypes: true })
            .filter((f) => f.isFile() && f.name.toLowerCase().endsWith(ext))
            .map((f) => childPath(folder, f.name))
            .sort();
        for (const mock of dir && !input.key ? list(dir, '.html') : []) {
            const out = childPath(path.dirname(mock), path.basename(mock) + '.shots');
            try {
                await impeccable(root, ['shot', mock, '--out', out], signal);
            }
            catch (e) {
                signal?.throwIfAborted();
                errors.push(String(e));
            }
        }
        if (dir) {
            for (const mock of list(dir, '.html')) {
                const out = childPath(dir, path.basename(mock) + '.shots');
                if (fs.existsSync(out))
                    screenshots.push(...list(out, '.png'));
            }
            screenshots.push(...list(dir, '.png'));
        }
        let picker;
        try {
            if (!input.payload_path)
                throw new Error('Missing picker payload');
            const result = await impeccable(root, ['serve-question', '--start', '--payload', inProject(root, input.payload_path)], signal);
            const output = result.stdout.trim();
            const data = output.startsWith('{') ? JSON.parse(output) : {};
            const url = data.url ?? output.match(/https?:\/\/[^\s<>"]+/i)?.[0];
            const key = data.key ?? output.match(/(?:\bkey\s*[:=]?\s+|--key\s+)([\w.-]+)/i)?.[1];
            if (typeof key !== 'string' || !key || typeof url !== 'string' || !url)
                throw new Error('Picker did not return a URL and key');
            picker = { status: 'live', nonce: createRunId(), key, url, screenshots };
        }
        catch (error) {
            signal?.throwIfAborted();
            errors.push(String(error));
            picker = { status: 'carousel', nonce: createRunId(), key: createRunId(), screenshots };
        }
        writeJsonAtomic(file, picker);
        return { file, picker, errors };
    });
    const { file, picker, errors } = started;
    const { key, url, screenshots } = picker;
    const pending = () => ({ picker: picker.status, key, url, screenshots, errors, next_action: 'visual_picker' });
    async function update(status, answer) {
        await lock(async () => {
            const currentFile = pickerFile(input);
            if (currentFile !== file)
                throw new Error('Stale picker answer');
            const current = readJson(currentFile);
            if (current.nonce !== picker.nonce || current.status !== picker.status)
                throw new Error('Stale picker answer');
            writeJsonAtomic(file, { ...current, status, answer });
        });
    }
    if (picker.status === 'answered' && picker.answer)
        return { answer: picker.answer, key, url, screenshots, next_action: 'freeze' };
    if (picker.status === 'reroll')
        return { reroll_requested: true, key,
            reroll_register: picker.answer?.rerollRegister ?? 'plain', next_action: 'concept_seed' };
    let answer = input.answer;
    if (answer && (!input.key || picker.status !== 'carousel'))
        throw new Error('Expected a pending carousel key');
    if (!answer) {
        if (picker.status !== 'live' || input.wait === false)
            return pending();
        if (!input.key) {
            if (!onReady || !url)
                return pending();
            await onReady({ key, url });
        }
        try {
            for (;;) {
                const result = await impeccable(root, ['serve-question', '--wait', '--key', key], signal, [0, 3, 4, 5]);
                if (result.code === 3)
                    continue;
                if (result.code !== 0)
                    throw new Error('Picker exit ' + result.code + ': ' + (result.stderr || result.stdout));
                const message = result.stdout.trim().replace(/^[\s\S]*?^ANSWER\s*:?\s*(?=\{)/im, '');
                let json = '';
                for (const line of message.split(/\r?\n/)) {
                    json += line + '\n';
                    try {
                        const parsed = JSON.parse(json);
                        answer = parsed.answer ?? parsed;
                        break;
                    }
                    catch { /* An answer can span multiple lines. */ }
                }
                if (!answer || typeof answer.optionId !== 'string' || !answer.optionId.trim())
                    throw new Error('Invalid picker answer');
                break;
            }
        }
        catch (error) {
            signal?.throwIfAborted();
            await update('carousel');
            return { ...pending(), picker: 'carousel', errors: [...errors, String(error)] };
        }
    }
    if (!answer.optionId?.trim())
        throw new Error('Missing picker option');
    if (answer.optionId === 'reroll') {
        await update('reroll', answer);
        return { reroll_requested: true, key, reroll_register: answer.rerollRegister ?? input.reroll_register ?? 'plain', next_action: 'concept_seed' };
    }
    await update('answered', answer);
    return { answer, key, url, screenshots, next_action: 'freeze' };
}
