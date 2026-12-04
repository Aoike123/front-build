import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { spawnSync } from 'node:child_process';
import { assertUnlinked, canonicalPath, createRunId, childPath, readJson, sha256Hex, writeJsonAtomic, writeTextAtomic, writeBytesAtomic, } from './fs-utils.js';
import { loadManifest, copyProbeReports } from './manifest.js';
import { lintStyleAnchor } from './anchor-lint.js';
import { decodePng } from './pixel-diff.js';
import { copyImages } from './report-gen.js';
import { SHARED_GLOBS } from './scoring.js';
const ignored = new Set([
    '.git',
    '.frontbuild',
    'node_modules',
    'dist',
    'dist-release',
    'build',
    '.next',
    '.nuxt',
    '__pycache__',
]);
const homeDir = (root) => childPath(fs.realpathSync.native(root), '.frontbuild');
const portable = (p) => p.split(path.sep).join('/');
const readText = (p) => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
function walk(root, depth = Infinity, skip = ignored, skipCache = false) {
    const files = [];
    function visit(dir, remaining) {
        for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
            if (skip.has(e.name))
                continue;
            const p = path.join(dir, e.name);
            if (e.isDirectory()) {
                if (remaining > 0 && !(skipCache && e.name.startsWith('.cache')))
                    visit(p, remaining - 1);
            }
            else
                files.push(p);
        }
    }
    visit(root, depth);
    return files;
}
function git(root, args) {
    return spawnSync('git', ['-C', root, ...args], {
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 128 * 1024 * 1024,
        env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
    });
}
function hasGitMarker(root) {
    if (process.env.GIT_DIR || process.env.GIT_WORK_TREE)
        return true;
    for (let dir = root;; dir = path.dirname(dir)) {
        if (fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false }))
            return true;
        if (dir === path.dirname(dir))
            return false;
    }
}
function gitOutput(root, args, probe = false) {
    const r = git(root, args);
    if (r.error) {
        if (probe && r.error.code === 'ENOENT' && !hasGitMarker(root))
            return null;
        throw r.error;
    }
    if (r.status !== 0) {
        if (probe &&
            /fatal: not a git repository(?: \(or any (?:of the )?parent|\s*$)/im.test(r.stderr) &&
            !hasGitMarker(root))
            return null;
        throw new Error('git ' + args[0] + ' failed (' + r.status + '): ' + r.stderr.trim());
    }
    return r.stdout;
}
function gitDirty(root, top) {
    const entries = gitOutput(root, [
        'status',
        '--porcelain=v1',
        '-z',
        '--no-renames',
        '--ignore-submodules=none',
        '--untracked-files=all',
        '--',
        '.',
    ]);
    const staged = new Map();
    const index = gitOutput(top, ['ls-files', '--stage', '-z', '--', root]);
    for (const e of index.split('\0').filter(Boolean)) {
        const tab = e.indexOf('\t'), name = e.slice(tab + 1);
        if (!staged.has(name))
            staged.set(name, []);
        staged.get(name).push(e.slice(0, tab));
    }
    return entries
        .split('\0')
        .filter(Boolean)
        .flatMap((e) => {
        const file = e.slice(3), p = path.resolve(top, file), rel = portable(path.relative(root, p));
        if (rel.split('/')[0] === '.frontbuild')
            return [];
        const stat = fs.lstatSync(p, { throwIfNoEntry: false });
        const digest = stat?.isSymbolicLink()
            ? 'link:' + fs.readlinkSync(p)
            : stat?.isFile()
                ? sha256Hex(fs.readFileSync(p))
                : stat?.isDirectory()
                    ? directoryDigest(p)
                    : null;
        return [JSON.stringify([rel, e.slice(0, 2), staged.get(file) ?? null, digest])];
    })
        .sort();
}
function directoryDigest(dir) {
    if (fs.existsSync(path.join(dir, '.git'))) {
        const head = git(dir, ['rev-parse', '--verify', 'HEAD']);
        if (head.error)
            throw head.error;
        return sha256Hex(JSON.stringify([head.stdout.trim(), captureDirtySnapshot(dir)]));
    }
    return sha256Hex(JSON.stringify(walk(dir)
        .sort()
        .map((file) => [
        portable(path.relative(dir, file)),
        fs.lstatSync(file).isSymbolicLink()
            ? 'link:' + fs.readlinkSync(file)
            : sha256Hex(fs.readFileSync(file)),
    ])));
}
function snapshot(projectRoot, fullWorkspace) {
    const root = fs.realpathSync.native(projectRoot);
    const repo = gitOutput(root, ['rev-parse', '--show-toplevel'], true);
    if (repo !== null)
        return gitDirty(root, fs.realpathSync.native(repo.replace(/[\r\n]+$/, '')));
    if (!fullWorkspace)
        return [];
    return walk(root)
        .map((p) => JSON.stringify([
        portable(path.relative(root, p)),
        '??',
        null,
        sha256Hex(fs.lstatSync(p).isSymbolicLink() ? fs.readlinkSync(p) : fs.readFileSync(p)),
    ]))
        .sort();
}
export function captureDirtySnapshot(projectRoot) {
    return snapshot(projectRoot, false);
}
export function captureWorkspaceSnapshot(projectRoot) {
    return snapshot(projectRoot, true);
}
export function verifyDirtyProtection(projectRoot, baselineDirty, ownedFiles, currentSnapshot) {
    const norm = (s) => (process.platform === 'win32' ? s.replaceAll('\\', '/').toLowerCase() : s);
    function entries(snapshot) {
        return new Map(snapshot.map((raw) => {
            const entry = JSON.parse(raw);
            return [norm(entry[0]), { name: entry[0], entry: JSON.stringify(entry) }];
        }));
    }
    const baseline = entries(baselineDirty), current = entries(currentSnapshot ?? captureDirtySnapshot(projectRoot));
    const modified = [...baseline]
        .filter(([k, v]) => current.get(k)?.entry !== v.entry)
        .map(([, v]) => v.name)
        .sort();
    const owned = new Set(ownedFiles?.map(norm));
    const leaked = ownedFiles == null
        ? []
        : [...current]
            .filter(([k]) => !baseline.has(k) && !owned.has(k))
            .map(([, v]) => v.name)
            .sort();
    return { ok: !(modified.length || leaked.length), modified_baseline: modified, outside_owned: leaked };
}
export function detectProjectTier(projectRoot) {
    const root = fs.realpathSync.native(projectRoot), pkgPath = path.join(root, 'package.json');
    const hasPackage = fs.statSync(pkgPath, { throwIfNoEntry: false })?.isFile() ?? false;
    let pkg = {};
    if (hasPackage) {
        try {
            pkg = readJson(pkgPath) ?? {};
        }
        catch (err) {
            if (!(err instanceof SyntaxError))
                throw err;
        }
    }
    const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
    const configs = fs
        .readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => e.name)
        .sort();
    const pwConfigs = configs.filter((n) => n.startsWith('playwright.config.'));
    const playwrightTest = Object.hasOwn(deps, '@playwright/test') || pwConfigs.length > 0;
    const storybook = Object.keys(deps).some((k) => k.startsWith('@storybook/')) ||
        !!fs.statSync(path.join(root, '.storybook'), { throwIfNoEntry: false })?.isDirectory();
    const vitest = Object.hasOwn(deps, '@vitest/browser') ||
        (Object.hasOwn(deps, 'vitest') &&
            configs.some((n) => n.startsWith('vitest.config.') && readText(path.join(root, n)).includes('browser')));
    const router = [
        'react-router',
        'react-router-dom',
        'vue-router',
        'next',
        'nuxt',
        '@sveltejs/kit',
        '@tanstack/react-router',
        '@remix-run/react',
    ].some((k) => Object.hasOwn(deps, k));
    const captureScripts = [];
    let html = 0, routes = 0;
    for (const p of walk(root, 3, ignored, true)) {
        const rel = portable(path.relative(root, p)), dir = path.posix.dirname(rel), name = path.basename(p).toLowerCase();
        if (name.endsWith('.html') && ['.', 'public', 'src'].includes(dir))
            html++;
        if (/(capture|screenshot|visual).*\.(mjs|js|ts)$/.test(name))
            captureScripts.push(rel);
        if (dir.split('/').some((k) => ['pages', 'routes', 'views', 'app'].includes(k)) &&
            /\.(tsx|jsx|vue|svelte|html)$/.test(name))
            routes++;
    }
    const preview = ['preview', 'dev', 'start'].find((k) => Object.hasOwn(pkg.scripts ?? {}, k));
    const reasons = [];
    let tier;
    if (playwrightTest || storybook || vitest) {
        tier = 'tier1';
        if (playwrightTest)
            reasons.push('Detected @playwright/test or playwright.config.* (mount native runner)');
        if (storybook)
            reasons.push('Detected Storybook (.storybook/ or @storybook/*)');
        if (vitest)
            reasons.push('Detected Vitest Browser Mode');
    }
    else if (!hasPackage || (routes <= 3 && html <= 3 && !router)) {
        tier = 'tier0';
        reasons.push(hasPackage
            ? 'Small surface area (<=3 routes/HTML entries and no SPA router)'
            : 'No package.json detected (static/prototype project)');
    }
    else {
        tier = 'tier2';
        reasons.push('Multi-screen SPA without native Playwright Test / Storybook / Vitest Browser runner');
    }
    if (captureScripts.length)
        reasons.push('Existing capture scripts found: ' + captureScripts.slice(0, 3).join(', '));
    return {
        project_root: root,
        recommended_tier: tier,
        reasons,
        recommended_concurrency: Math.min(4, Math.max(1, Math.floor(os.cpus().length / 2))),
        capabilities: {
            has_package_json: hasPackage,
            has_playwright_test: playwrightTest,
            has_playwright: playwrightTest || Object.hasOwn(deps, 'playwright'),
            has_storybook: storybook,
            has_vitest_browser: vitest,
            has_axe_playwright: Object.hasOwn(deps, '@axe-core/playwright'),
            has_msw: Object.hasOwn(deps, 'msw') || Object.hasOwn(deps, '@msw/playwright'),
            has_spa_router: router,
            playwright_configs: pwConfigs,
            existing_capture_scripts: captureScripts,
            html_entries: html,
            route_files_estimate: routes,
            preview_cmd: preview ? 'npm run ' + preview : null,
        },
    };
}
export function initProjectProfile(projectRoot, fastGateCmds = [], finalGateCmds = [], redlines = [], sharedGlobs = SHARED_GLOBS, fixtureTier = 'tier2', fixtureLanes = { parallel: [], serial: [] }) {
    const profile = {
        schema_version: '2.0',
        fixture_tier: fixtureTier,
        fixture_lanes: fixtureLanes,
        fast_gate_cmds: fastGateCmds,
        final_gate_cmds: finalGateCmds,
        redlines,
        shared_globs: sharedGlobs,
        dirty_baseline_snapshot: captureDirtySnapshot(projectRoot),
    };
    writeJsonAtomic(childPath(homeDir(projectRoot), 'project_profile.json'), profile);
    return profile;
}
export function createChange(projectRoot, changeId, proposalMd, specDeltaMd, tasksMd) {
    const parent = childPath(homeDir(projectRoot), 'changes'), target = childPath(parent, changeId);
    fs.mkdirSync(parent, { recursive: true });
    fs.mkdirSync(target);
    try {
        for (const [name, body] of [
            ['proposal.md', proposalMd],
            ['spec-delta.md', specDeltaMd],
            ['tasks.md', tasksMd],
        ])
            writeTextAtomic(childPath(target, name), body);
    }
    catch (err) {
        fs.rmSync(target, { recursive: true });
        throw err;
    }
    return target;
}
export const KNOWN_SHELLS = ['desktop', 'mobile', 'embedded', 'standalone', 'web'];
export function inferredManifest(shots, adapter, tier = 'legacy') {
    const screens = [...shots].sort().map((p) => {
        const stem = path.parse(p).name, words = stem
            .toLowerCase()
            .replace(/^\d+[-_]/, '')
            .split(/[-_]+/)
            .filter(Boolean);
        let viewport = words.find((w) => /^\d+x\d+$/.test(w));
        if (!viewport) {
            const png = decodePng(p);
            viewport = png.width + 'x' + png.height;
        }
        const theme = words.find((w) => ['dark', 'light', 'system'].includes(w)) ?? 'system';
        const shell = KNOWN_SHELLS.find((s) => words.includes(s)) ?? 'web';
        let domain = words.filter((w) => ![shell, theme, viewport].includes(w)).join('-') || 'general';
        if (/settings|config|preferences/.test(domain))
            domain = 'settings';
        else if (/overlay|dialog|modal|drawer|popover|picker|menu/.test(domain))
            domain = 'overlays';
        return {
            screen_id: stem,
            filename: path.basename(p),
            path: canonicalPath(p),
            shell,
            theme,
            viewport,
            domain,
            profile: ['settings', 'overlays'].includes(domain) ? 'B' : 'A',
        };
    });
    return { schema_version: '2.0', tier, adapter, generated_at: new Date().toISOString(), screens };
}
function storeEvidence(stage, manifest) {
    const dest = childPath(stage, 'shots');
    fs.rmSync(dest, { recursive: true, force: true });
    const mapped = copyImages([...manifest.screens.map((s) => s.path), ...(manifest.filmstrips ?? []), ...(manifest.flow_shots ?? [])], dest);
    const relative = (src) => portable(path.relative(stage, mapped[src]));
    for (const s of manifest.screens) {
        s.path = relative(s.path);
        s.filename = path.basename(s.path);
    }
    for (const k of ['filmstrips', 'flow_shots'])
        if (manifest[k])
            manifest[k] = manifest[k].map(relative);
    copyProbeReports(manifest, stage, mapped, true);
    for (const name of ['manifest.json', 'evidence_manifest.json'])
        writeJsonAtomic(childPath(stage, name), manifest);
    loadManifest(path.join(stage, 'evidence_manifest.json'), [stage]);
}
function staleLock(lock) {
    const stat = fs.lstatSync(lock, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.isSymbolicLink())
        return false;
    let owner;
    try {
        owner = fs.readFileSync(lock, 'utf8').trim();
    }
    catch (err) {
        if (err.code === 'ENOENT')
            return false;
        throw err;
    }
    if (!owner)
        return Date.now() - stat.mtimeMs >= 1000;
    let pid;
    try {
        const record = JSON.parse(owner);
        pid = typeof record === 'number' ? record : record.pid;
    }
    catch {
        return Date.now() - stat.mtimeMs >= 1000;
    }
    if (!Number.isSafeInteger(pid) || pid <= 0)
        return false;
    return ownerGone(pid);
}
function ownerGone(pid) {
    try {
        process.kill(pid, 0);
        return false;
    }
    catch (err) {
        return err.code === 'ESRCH';
    }
}
function acquireLock(dir) {
    const lock = childPath(dir, '.baseline.lock');
    const exclusive = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR;
    const deadline = Date.now() + 5000;
    const waiter = new Int32Array(new SharedArrayBuffer(4));
    while (true) {
        let fd;
        try {
            fd = fs.openSync(lock, exclusive, 0o600);
        }
        catch (err) {
            if (err.code !== 'EEXIST')
                throw err;
            if (Date.now() >= deadline)
                throw new Error('Could not acquire baseline lock: ' + lock);
            if (staleLock(lock)) {
                // A unique claim identifies its owner even if it dies before writing.
                // Competing reclaimers yield, then recheck the lock under their claim.
                const claim = childPath(dir, '.baseline-reclaimer-' + process.pid + '-' + createRunId());
                fs.writeFileSync(claim, '', { flag: 'wx' });
                try {
                    const competing = fs.readdirSync(dir).some((name) => {
                        const m = /^\.baseline-reclaimer-(\d+)-[\da-f-]+$/.exec(name);
                        if (!m || name === path.basename(claim))
                            return false;
                        if (!ownerGone(Number(m[1])))
                            return true;
                        fs.rmSync(childPath(dir, name), { force: true });
                        return false;
                    });
                    if (!competing && staleLock(lock)) {
                        const retired = claim + '.retired';
                        fs.renameSync(lock, retired);
                        fs.unlinkSync(retired);
                    }
                }
                finally {
                    fs.unlinkSync(claim);
                }
            }
            Atomics.wait(waiter, 0, 0, 50);
            continue;
        }
        try {
            fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
        }
        catch (err) {
            fs.closeSync(fd);
            fs.unlinkSync(lock);
            throw err;
        }
        return () => {
            fs.closeSync(fd);
            fs.unlinkSync(lock);
        };
    }
}
export function publishBaseline(home, populate) {
    home = assertUnlinked(home);
    fs.mkdirSync(home, { recursive: true });
    const release = acquireLock(home);
    try {
        const baseline = childPath(home, 'baseline'), old = childPath(home, 'old');
        if (!fs.existsSync(baseline)) {
            if (fs.existsSync(old))
                fs.renameSync(old, baseline);
            else
                for (const entry of fs
                    .readdirSync(home, { withFileTypes: true })
                    .sort((a, b) => (a.name < b.name ? -1 : 1))) {
                    if (!entry.name.startsWith('tmp') || !entry.isDirectory())
                        continue;
                    const backup = childPath(childPath(home, entry.name), 'old');
                    if (fs.statSync(backup, { throwIfNoEntry: false })?.isDirectory()) {
                        fs.renameSync(backup, baseline);
                        break;
                    }
                }
        }
        fs.rmSync(old, { recursive: true, force: true });
        const temp = fs.mkdtempSync(path.join(home, 'tmp-')), stage = childPath(temp, 'new');
        try {
            if (fs.existsSync(baseline))
                fs.cpSync(baseline, stage, {
                    recursive: true,
                    filter: (src) => {
                        if (fs.lstatSync(src).isSymbolicLink())
                            throw new Error('Unexpected linked baseline entry: ' + src);
                        return true;
                    },
                });
            else
                fs.mkdirSync(stage);
            populate(stage);
            if (fs.existsSync(baseline))
                fs.renameSync(baseline, old);
            try {
                fs.renameSync(stage, baseline);
            }
            catch (err) {
                if (fs.existsSync(old))
                    fs.renameSync(old, baseline);
                throw err;
            }
            fs.rmSync(old, { recursive: true, force: true });
        }
        finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
        return baseline;
    }
    finally {
        release();
    }
}
// Resolve each blocker back to its audited screen set. Removed screens and
// unmapped blockers require another audit and cannot be cleared by a spot shot.
function blockerScreens(reason, card, cache) {
    const ids = new Set();
    for (const s of card.screens) {
        if (reason === 'P2 blocked: ' + s.screen_id ||
            reason === s.screen_id + ': state_ready is false' ||
            (s.sanity?.capture_error && reason === s.screen_id + ': capture_error: ' + s.sanity.capture_error))
            ids.add(s.screen_id);
    }
    for (const [panel, result] of Object.entries(cache.probes ?? {})) {
        const entries = 'flow_results' in result ? result.flow_results : result.probe_results;
        for (const entry of entries) {
            const key = 'flow_id' in entry ? entry.flow_id : entry.probe_id;
            if (entry.status === 'BLOCKER' && reason === panel + ' BLOCKER: ' + key) {
                entry.mapped_screens.forEach((id) => ids.add(id));
                const mapped = panel === 'P3'
                    ? 'mapped_lifecycle_probes'
                    : panel === 'P4'
                        ? 'mapped_motion_probes'
                        : 'mapped_flows';
                for (const s of card.screens)
                    if (s[mapped]?.includes(key))
                        ids.add(s.screen_id);
            }
        }
    }
    return [...ids];
}
export function auditedEvidence(final, projectRoot) {
    const card = readJson(childPath(final, 'scorecard.json'));
    const cache = readJson(childPath(final, 'verdict_cache.json'));
    const statePath = childPath(final, 'round_state.json');
    const state = fs.existsSync(statePath) ? readJson(statePath) : undefined;
    const round = Number(path.basename(final).slice(1));
    if ((state &&
        (state.step !== 'done' ||
            state.round_index !== round ||
            (cache.run_id && state.run_id !== cache.run_id))) ||
        !Number.isFinite(card.global_average))
        throw new Error('Archive requires a completed audit for this round');
    if ([card.product_p0, card.fixture_p0, card.unknown_p0].some((n) => n !== 0))
        throw new Error('Archive requires zero unresolved P0 issues');
    if (state?.scorecard && !isDeepStrictEqual(state.scorecard, card))
        throw new Error('Scorecard differs from the completed audit');
    if (state && 'screen_hashes' in state && !isDeepStrictEqual(state.screen_hashes, cache.screen_hashes))
        throw new Error('Verdict cache differs from the completed audit');
    const manifest = loadManifest(childPath(final, 'evidence_manifest.json'), [projectRoot]);
    const sorted = (ids) => JSON.stringify(ids.sort());
    const ids = sorted(manifest.screens.map((s) => s.screen_id));
    if (!manifest.screens.length ||
        ids !== sorted(Object.keys(cache.screen_hashes)) ||
        ids !== sorted(card.screens.map((s) => s.screen_id)))
        throw new Error('Archive audit screen coverage mismatch');
    const spot = childPath(final, 'spot-verify');
    const file = childPath(spot, 'verified.json');
    const receipt = fs.existsSync(file) ? readJson(file) : undefined;
    const verified = new Set();
    const expected = { ...cache.screen_hashes };
    for (const screen of manifest.screens) {
        const sid = screen.screen_id;
        const item = receipt?.round_index === round &&
            receipt.run_id === (state?.run_id ?? cache.run_id) &&
            Object.hasOwn(receipt.screens, sid)
            ? receipt.screens[sid]
            : undefined;
        const original = sha256Hex(fs.readFileSync(screen.path));
        if (original !== expected[sid] && original !== item?.sha256)
            throw new Error('Archived PNG differs from audit: ' + sid);
        if (item) {
            const p = assertUnlinked(path.resolve(spot, item.path));
            const rel = path.relative(spot, p);
            if (!rel ||
                rel.startsWith('..' + path.sep) ||
                rel === '..' ||
                path.isAbsolute(rel) ||
                item.before_sha256 !== expected[sid] ||
                sha256Hex(fs.readFileSync(p)) !== item.sha256)
                throw new Error('Invalid spot verification receipt: ' + sid);
            screen.path = p;
            expected[sid] = item.sha256;
            verified.add(sid);
        }
    }
    for (const reason of card.blocker_reasons) {
        const screens = blockerScreens(reason, card, cache);
        if (!screens.length || !screens.every((id) => verified.has(id)))
            throw new Error('Unresolved blocker: ' + reason);
    }
    return { manifest, expected };
}
export function archiveChangeToBaseline(projectRoot, changeId, finalRoundDir, remainingRoadmapMd = '', artifactDir) {
    const home = homeDir(projectRoot), change = childPath(childPath(home, 'changes'), changeId), rounds = childPath(change, 'rounds');
    const final = assertUnlinked(finalRoundDir), label = /^r([1-9]\d*)$/i.exec(path.basename(final));
    if (path.relative(rounds, path.dirname(final)) ||
        !label ||
        !fs.statSync(final, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error('Final evidence must be a numbered round in this change');
    }
    const { manifest, expected } = auditedEvidence(final, projectRoot);
    const delta = readText(childPath(change, 'spec-delta.md')).trim();
    const baseline = publishBaseline(home, (stage) => {
        const spec = childPath(stage, 'spec.md'), prior = fs.existsSync(spec) ? readText(spec) : '';
        const seen = prior
            .split(/\r?\n/)
            .some((line) => /^## \d{4}-\d\d-\d\d · (.*)$/.exec(line)?.[1] === changeId);
        if (!seen)
            writeTextAtomic(spec, (prior.trimEnd() +
                '\n\n## ' +
                new Date().toISOString().slice(0, 10) +
                ' · ' +
                changeId +
                '\n\n' +
                delta).trim() + '\n');
        writeTextAtomic(childPath(stage, 'remaining_roadmap.md'), remainingRoadmapMd);
        storeEvidence(stage, manifest);
        for (const s of manifest.screens)
            if (sha256Hex(fs.readFileSync(path.resolve(stage, s.path))) !== expected[s.screen_id])
                throw new Error('Archived evidence changed during publication: ' + s.screen_id);
    });
    const removed = [];
    const roots = [rounds];
    if (artifactDir)
        roots.push(childPath(artifactDir, 'frontbuild-shots'));
    for (const root of roots) {
        if (!fs.existsSync(root))
            continue;
        for (const entry of fs
            .readdirSync(root, { withFileTypes: true })
            .sort((a, b) => (a.name < b.name ? -1 : 1))) {
            const match = /^r([1-9]\d*)$/i.exec(entry.name);
            if (match && Number(match[1]) < Number(label[1]) && entry.isDirectory()) {
                const folder = childPath(root, entry.name);
                fs.rmSync(folder, { recursive: true });
                removed.push(folder);
            }
        }
    }
    return { baseline_dir: baseline, manifest, removed_rounds: removed };
}
export function importLegacyBaseline(projectRoot, styleAnchorPath, baselineDocPath, roadmapDocPath, shotsDir, redlines = [], fastGateCmds = [], finalGateCmds = []) {
    const text = readText(styleAnchorPath), lint = lintStyleAnchor(text, styleAnchorPath);
    if (!lint.ok)
        throw new Error('Invalid legacy style anchor: ' + lint.errors.join(', '));
    const manifest = inferredManifest(shotsDir ? walk(shotsDir).filter((p) => /\.png$/i.test(p)) : [], 'legacy');
    const baseline = publishBaseline(homeDir(projectRoot), (stage) => {
        writeTextAtomic(childPath(stage, 'style_anchor.md'), text);
        if (baselineDocPath)
            writeBytesAtomic(childPath(stage, 'spec.md'), fs.readFileSync(baselineDocPath));
        if (roadmapDocPath)
            writeBytesAtomic(childPath(stage, 'remaining_roadmap.md'), fs.readFileSync(roadmapDocPath));
        storeEvidence(stage, manifest);
    });
    const profile = initProjectProfile(projectRoot, fastGateCmds, finalGateCmds, redlines);
    return { baseline_dir: baseline, manifest, anchor_lint: lint, profile };
}
