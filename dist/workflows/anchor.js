import fs from 'node:fs';
import path from 'node:path';
import { childPath, readJson, runCommand, sha256Hex, skillRoot, writeJsonAtomic, writeTextAtomic, } from '../engine/fs-utils.js';
import { generateDesignSystem, searchDomain, searchStack } from '../engine/design-search.js';
import { lintStyleAnchor } from '../engine/anchor-lint.js';
import { publishBaseline } from '../engine/spec-baseline.js';
import { anchorPath, inProject, projectHome } from './session.js';
function writableDocument(root, name) {
    const profile = childPath(projectHome(root), 'project_profile.json');
    if (fs.existsSync(profile) &&
        readJson(profile).dirty_baseline_snapshot.some((raw) => {
            const file = JSON.parse(raw)[0];
            return process.platform === 'win32' ? file.toLowerCase() === name.toLowerCase() : file === name;
        }))
        throw new Error('Protected dirty document: ' + name);
    return childPath(root, name);
}
function impeccable(root, args, signal, acceptedExitCodes = [0]) {
    const win = process.platform === 'win32';
    const argv = [
        path.join(skillRoot, 'anchor/impeccable/scripts', win ? 'impeccable.cmd' : 'impeccable'),
        ...args,
    ];
    return runCommand(argv, root, {
        acceptedExitCodes,
        timeoutMs: 120000,
        signal,
    });
}
export async function anchor(input, signal) {
    const root = fs.realpathSync.native(input.project_root);
    switch (input.action) {
        case 'brief': {
            const body = typeof input.brief === 'string'
                ? input.brief
                : Object.entries(input.brief)
                    .map(([k, v]) => '## ' + k + '\n\n' + (typeof v === 'string' ? v : JSON.stringify(v, null, 2)))
                    .join('\n\n');
            if (!body.trim())
                throw new Error('Empty product brief');
            const file = writableDocument(root, 'PRODUCT.md');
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
        case 'visual_picker': {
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
            const pickerState = (key) => childPath(childPath(projectHome(root), 'pickers'), sha256Hex(key) + '.json');
            let key = input.key, url;
            if (key && fs.existsSync(pickerState(key))) {
                const saved = readJson(pickerState(key));
                url = saved.url;
                if (!dir)
                    screenshots.push(...saved.screenshots);
            }
            try {
                if (!key) {
                    if (!input.payload_path)
                        throw new Error('Missing picker payload');
                    const start = await impeccable(root, ['serve-question', '--start', '--payload', inProject(root, input.payload_path)], signal);
                    const output = start.stdout.trim();
                    const data = output.startsWith('{') ? JSON.parse(output) : {};
                    url = data.url ?? output.match(/https?:\/\/[^\s<>"]+/i)?.[0];
                    key = data.key ?? output.match(/(?:\bkey\s*[:=]?\s+|--key\s+)([\w.-]+)/i)?.[1];
                    if (typeof key !== 'string' || !key || typeof url !== 'string' || !url)
                        throw new Error('Picker did not return a URL and key: ' + output);
                    writeJsonAtomic(pickerState(key), { url, screenshots });
                    if (input.wait === false)
                        return { picker: 'live', key, url, screenshots, errors, next_action: 'visual_picker' };
                }
                for (;;) {
                    signal?.throwIfAborted();
                    const result = await impeccable(root, ['serve-question', '--wait', '--key', key], signal, [0, 3, 4, 5]);
                    if (result.code === 3)
                        continue;
                    if (result.code !== 0)
                        throw new Error('Picker exit ' + result.code + ': ' + (result.stderr || result.stdout));
                    const output = result.stdout.trim();
                    const message = output.replace(/^[\s\S]*?^ANSWER\s*:?\s*(?=\{)/im, '');
                    let parsed;
                    let json = '';
                    for (const line of message.split(/\r?\n/)) {
                        json += line + '\n';
                        try {
                            parsed = JSON.parse(json);
                            break;
                        }
                        catch {
                            /* An answer may span several lines. */
                        }
                    }
                    if (!parsed)
                        throw new Error('Invalid picker answer: ' + output);
                    const answer = parsed.answer ?? parsed;
                    if (!answer || typeof answer !== 'object')
                        throw new Error('Missing picker answer');
                    if (answer.optionId === 'reroll')
                        return {
                            reroll_requested: true,
                            key,
                            reroll_register: answer.rerollRegister ?? input.reroll_register ?? 'plain',
                            next_action: 'concept_seed',
                        };
                    return { answer, key, url, screenshots, next_action: 'freeze' };
                }
            }
            catch (e) {
                signal?.throwIfAborted();
                return {
                    picker: 'carousel',
                    screenshots,
                    key,
                    errors: [...errors, String(e)],
                    next_action: 'freeze',
                };
            }
        }
        case 'freeze': {
            const body = 'style_anchor_md' in input
                ? input.style_anchor_md
                : fs.readFileSync(path.resolve(root, input.style_anchor_path), 'utf8').replace(/^\uFEFF/, '');
            const lint = lintStyleAnchor(body);
            if (!body.trim() || !lint.ok)
                throw new Error('Invalid style anchor: ' + lint.errors.join(', '));
            const design = input.design_md === undefined ? undefined : writableDocument(root, 'DESIGN.md');
            publishBaseline(projectHome(root), (stage) => writeTextAtomic(childPath(stage, 'style_anchor.md'), body));
            if (design)
                writeTextAtomic(design, input.design_md);
            return { style_anchor_path: anchorPath(root), anchor_lint: lint, next_action: 'capture' };
        }
    }
}
