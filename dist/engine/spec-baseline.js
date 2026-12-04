import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { assertUnlinked, canonicalPath, createRunId, childPath, readJson, sha256Hex, sourcePath, writeJsonAtomic, writeTextAtomic, writeBytesAtomic, } from './fs-utils.js';
import { loadManifest, copyProbeReports, verifyEvidenceDigest, loadSpotProbeReport, probeReports } from './manifest.js';
import { lintStyleAnchor } from './anchor-lint.js';
import { decodePng } from './pixel-diff.js';
import { artifactChangeDir, artifactManifestFile, artifactRoundDir, copyImages } from './report-gen.js';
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
function walk(root, depth = Infinity, skip = ignored, skipCache = false, sourceRoot) {
    const files = [];
    function visit(dir, remaining) {
        for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
            if (skip.has(e.name))
                continue;
            const p = path.join(dir, e.name);
            if (sourceRoot)
                sourcePath(p, sourceRoot);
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
export function generatedProjectPaths(root, files, previous = []) {
    const paths = new Set(previous);
    for (const file of files) {
        const rel = path.relative(root, file);
        if (rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
            paths.add(portable(rel));
    }
    return [...paths].sort();
}
// A published manifest and its evidence can live in different directories alongside product code.
export function spotOutputSnapshot(root, manifest, probeFiles, floor = 0n, publications = [], workspace = []) {
    const files = new Set(publications);
    function addEvidence(m, refs) {
        for (const file of [...refs, ...m.screens.map((s) => s.path)])
            if (/\.png$/i.test(file))
                files.add(file);
        for (const key of Object.values(probeReports))
            if (m[key] && /\.json$/i.test(m[key]))
                files.add(m[key]);
    }
    addEvidence(manifest, probeFiles);
    // Playwright may publish a private manifest outside the round, even for an empty lane.
    const laneRuns = new Map();
    for (const publication of publications) {
        const { run_id } = readJson(publication);
        if (run_id)
            laneRuns.set(sha256Hex(JSON.stringify([run_id])), run_id);
    }
    if (laneRuns.size)
        for (const entry of workspace) {
            const [relative] = JSON.parse(entry);
            if (path.basename(relative) !== 'evidence_manifest.json')
                continue;
            const id = laneRuns.get(path.basename(path.dirname(relative)));
            const file = path.join(root, relative);
            if (!id || !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile())
                continue;
            const refs = new Set();
            const lane = loadManifest(file, [root], refs);
            if (lane.run_id === id) {
                files.add(file);
                addEvidence(lane, refs);
            }
        }
    const runHash = manifest.run_id && sha256Hex(JSON.stringify([manifest.run_id]));
    if (runHash)
        for (const screen of manifest.screens) {
            const parts = path.relative(root, screen.path).split(path.sep);
            const i = parts.indexOf(runHash);
            if (i < 0)
                continue;
            const dir = path.join(root, ...parts.slice(0, i + 1));
            files.add(path.join(dir, 'evidence_manifest.json'));
            files.add(path.join(dir, 'capture.log'));
        }
    const snapshot = new Map();
    for (const file of files) {
        const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
        // Windows CopyFile can preserve both change and modification times on a new PNG.
        if (stat?.isFile() && (stat.birthtimeNs >= floor || stat.ctimeNs >= floor || stat.mtimeNs >= floor))
            snapshot.set(file, [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'));
    }
    return snapshot;
}
export function workspaceSha(snapshot, generatedPaths = []) {
    const outputs = new Set(generatedPaths);
    const source = outputs.size ? snapshot.filter((entry) => !outputs.has(JSON.parse(entry)[0])) : snapshot;
    return sha256Hex(JSON.stringify(source));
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
export function inferredManifest(shots, adapter, tier = 'legacy', sourceRoot) {
    const screens = [...shots].sort().map((p) => {
        p = sourcePath(p, sourceRoot);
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
function storeEvidence(stage, manifest, sourceRoot) {
    const dest = childPath(stage, 'shots');
    fs.rmSync(dest, { recursive: true, force: true });
    const mapped = copyImages([...manifest.screens.map((s) => s.path), ...(manifest.filmstrips ?? []), ...(manifest.flow_shots ?? [])], dest, sourceRoot);
    const relative = (src) => portable(path.relative(stage, mapped[src]));
    for (const s of manifest.screens) {
        s.path = relative(s.path);
        s.filename = path.basename(s.path);
    }
    for (const k of ['filmstrips', 'flow_shots'])
        if (manifest[k])
            manifest[k] = manifest[k].map(relative);
    copyProbeReports(manifest, stage, mapped, true, sourceRoot);
    for (const name of ['manifest.json', 'evidence_manifest.json'])
        writeJsonAtomic(childPath(stage, name), manifest);
    loadManifest(path.join(stage, 'evidence_manifest.json'), [stage]);
}
const leftoverLocks = new Map();
const waiter = new Int32Array(new SharedArrayBuffer(4));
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
    const abandoned = Date.now() - stat.mtimeMs >= 1000 && 'incomplete:' + stat.ino + ':' + stat.mtimeMs;
    if (!owner)
        return abandoned;
    let pid;
    try {
        const record = JSON.parse(owner);
        pid = typeof record === 'number' ? record : record.pid;
        if (record.released === true && !record.unlinking)
            return owner;
        if (pid === process.pid && record.nonce && record.nonce === leftoverLocks.get(lock))
            return owner;
    }
    catch {
        return abandoned;
    }
    if (!Number.isSafeInteger(pid) || pid <= 0)
        return false;
    return ownerGone(pid) && owner;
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
function tryAcquireLock(dir, name) {
    const lock = childPath(dir, name);
    const exclusive = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR;
    const prefix = name.replace('.lock', '-reclaimer-');
    const claimPath = () => childPath(dir, prefix + process.pid + '-' + createRunId());
    let fd;
    try {
        fd = fs.openSync(lock, exclusive, 0o600);
    }
    catch (err) {
        if (err.code !== 'EEXIST')
            throw err;
        const staleOwner = staleLock(lock);
        if (staleOwner) {
            // A unique claim identifies its owner even if it dies before writing.
            // Competing reclaimers yield, then recheck the lock under their claim.
            const claim = claimPath();
            fs.writeFileSync(claim, '', { flag: 'wx' });
            try {
                const competing = fs.readdirSync(dir).some((name) => {
                    const m = name.startsWith(prefix) && /^(\d+)-[\da-f-]+$/.exec(name.slice(prefix.length));
                    if (!m || name === path.basename(claim))
                        return false;
                    if (!ownerGone(Number(m[1])))
                        return true;
                    fs.rmSync(childPath(dir, name), { force: true });
                    return false;
                });
                if (!competing && staleLock(lock) === staleOwner) {
                    const retired = claim + '.retired';
                    try {
                        fs.renameSync(lock, retired);
                    }
                    catch (err) {
                        if (['EPERM', 'EBUSY', 'ENOENT'].includes(err.code ?? ''))
                            return;
                        throw err;
                    }
                    fs.unlinkSync(retired);
                }
            }
            finally {
                fs.unlinkSync(claim);
            }
        }
        return;
    }
    const owner = { pid: process.pid, createdAt: Date.now(), nonce: createRunId() };
    const held = JSON.stringify({ ...owner, unlinking: true, released: false });
    const unlinking = held.replace('"released":false', '"released":true ');
    const released = JSON.stringify({ ...owner, released: true }).padEnd(held.length);
    let recoveryFd;
    try {
        fs.writeFileSync(fd, held);
        // Keep a handle to this inode so a failed unlink can be handed off without allocating a file.
        recoveryFd = fs.openSync(lock, 'r+');
    }
    catch (err) {
        fs.closeSync(fd);
        fs.unlinkSync(lock);
        throw err;
    }
    leftoverLocks.delete(lock);
    return () => {
        // Even if a full disk prevents the marker update, attempt to unlink the owned name.
        attemptCleanup(() => fs.writeSync(fd, unlinking, 0, 'utf8'));
        attemptCleanup(() => fs.closeSync(fd));
        try {
            for (let attempt = 0;; attempt++) {
                try {
                    fs.unlinkSync(lock);
                    return;
                }
                catch (err) {
                    const code = err.code;
                    if (code === 'ENOENT')
                        return;
                    if (attempt >= 4 || (code !== 'EPERM' && code !== 'EBUSY'))
                        throw err;
                    Atomics.wait(waiter, 0, 0, 50);
                }
            }
        }
        catch (err) {
            leftoverLocks.set(lock, owner.nonce);
            // After the last unlink attempt it is safe for another live process to reclaim the name.
            fs.writeSync(recoveryFd, released, 0, 'utf8');
            throw err;
        }
        finally {
            fs.closeSync(recoveryFd);
        }
    };
}
function acquireLock(dir) {
    const deadline = Date.now() + 5000;
    for (;;) {
        const release = tryAcquireLock(dir, '.baseline.lock');
        if (release)
            return release;
        if (Date.now() >= deadline)
            throw new Error('Could not acquire baseline lock: ' + dir);
        Atomics.wait(waiter, 0, 0, 50);
    }
}
export async function withArchiveLock(home, operation, signal) {
    const deadline = Date.now() + 5000;
    for (;;) {
        signal?.throwIfAborted();
        const release = tryAcquireLock(home, '.archive.lock');
        if (release) {
            try {
                return await operation();
            }
            finally {
                // The released archive lock itself is the retry marker for the next archiver.
                attemptCleanup(release);
            }
        }
        if (Date.now() >= deadline)
            throw new Error('Could not acquire archive lock: ' + home);
        await delay(50, undefined, { signal });
    }
}
function pendingCleanup(baseline) {
    const file = childPath(baseline, 'cleanup_pending.json');
    return fs.existsSync(file) ? readJson(file) : { temps: [], archives: [] };
}
function archiveRecord(home, changeId) {
    return childPath(childPath(childPath(home, 'changes'), changeId), 'archive_result.json');
}
function committedResult(baseline, receipt, removed) {
    return {
        baseline_dir: baseline,
        receipt,
        removed_rounds: removed,
        manifest: readJson(childPath(baseline, 'evidence_manifest.json')),
    };
}
function preserveReceipt(home, removed = []) {
    const baseline = childPath(home, 'baseline');
    const receipt = baselineReceipt(baseline);
    if (!receipt || receipt.final_round === 0)
        return;
    const record = archiveRecord(home, receipt.change_id);
    const change = path.dirname(record), snapshot = childPath(change, 'archived_baseline');
    if (!fs.existsSync(snapshot)) {
        const temp = fs.mkdtempSync(path.join(change, '.archived-'));
        try {
            const base = path.toNamespacedPath(baseline);
            fs.cpSync(baseline, temp, { recursive: true, filter: (src) => {
                    const rel = path.relative(base, path.toNamespacedPath(src));
                    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
                        throw new Error('Unexpected baseline entry: ' + src);
                    assertUnlinked(rel ? path.resolve(baseline, rel) : baseline);
                    return rel !== 'cleanup_pending.json';
                } });
            fs.renameSync(temp, snapshot);
        }
        finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    }
    const prior = fs.existsSync(record) ? readJson(record) : undefined;
    if (prior?.baseline_dir !== snapshot)
        writeJsonAtomic(record, committedResult(snapshot, receipt, prior?.removed_rounds ?? removed));
}
// The stage carries its cleanup intent across the commit rename. A failed
// operation leaves that intent on disk, including after process interruption.
function completeCleanup(home, removed = []) {
    const baseline = childPath(home, 'baseline');
    const file = childPath(baseline, 'cleanup_pending.json');
    if (!fs.existsSync(file))
        return;
    const pending = pendingCleanup(baseline);
    fs.rmSync(childPath(home, 'old'), { recursive: true, force: true });
    for (const temp of pending.temps) {
        if (!/^tmp-[\w-]+$/.test(temp))
            throw new Error('Invalid publish staging directory');
        const dir = childPath(home, temp);
        if (fs.existsSync(dir))
            fs.rmdirSync(dir);
    }
    for (const job of pending.archives)
        pruneArchivedRounds(home, job, removed);
    preserveReceipt(home, removed);
    fs.unlinkSync(file);
}
function attemptCleanup(operation) {
    try {
        operation();
    }
    catch {
        // The cleanup journal survives for the next lock holder.
    }
}
function recoverBaseline(home) {
    const baseline = childPath(home, 'baseline'), old = childPath(home, 'old');
    if (fs.existsSync(baseline))
        return baseline;
    if (fs.existsSync(old)) {
        fs.renameSync(old, baseline);
    }
    else {
        for (const entry of fs.readdirSync(home, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (!entry.name.startsWith('tmp') || !entry.isDirectory())
                continue;
            const backup = childPath(childPath(home, entry.name), 'old');
            if (fs.statSync(backup, { throwIfNoEntry: false })?.isDirectory()) {
                fs.renameSync(backup, baseline);
                break;
            }
        }
    }
    return baseline;
}
export function inspectBaseline(home, changeId) {
    const release = acquireLock(home);
    try {
        const baseline = recoverBaseline(home);
        if (changeId)
            attemptCleanup(() => completeCleanup(home));
        const current = baselineReceipt(baseline);
        const file = changeId && archiveRecord(home, changeId);
        const matching = current && current.change_id === changeId && current.final_round > 0 ? current : undefined;
        if (matching)
            attemptCleanup(() => preserveReceipt(home));
        const archived = file && fs.existsSync(file) ? readJson(file)
            : matching ? committedResult(baseline, matching, []) : undefined;
        if (archived && archived.baseline_dir === baseline && archived.receipt.generation !== current?.generation)
            throw new Error('Historical baseline snapshot unavailable for ' + changeId);
        return { generation: current?.generation ?? 0, archived };
    }
    finally {
        attemptCleanup(release);
    }
}
export function publishBaseline(home, populate, cleanup, removed) {
    home = assertUnlinked(home);
    fs.mkdirSync(home, { recursive: true });
    const release = acquireLock(home);
    let committed = false;
    try {
        const baseline = recoverBaseline(home), old = childPath(home, 'old');
        attemptCleanup(() => completeCleanup(home));
        // Keep a displaced receipt recoverable even if its publisher died just after the swap.
        preserveReceipt(home);
        if (fs.existsSync(old))
            fs.rmSync(old, { recursive: true });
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
            const pending = pendingCleanup(stage);
            pending.temps.push(path.basename(temp));
            if (cleanup)
                pending.archives.push(cleanup);
            writeJsonAtomic(childPath(stage, 'cleanup_pending.json'), pending);
            if (fs.existsSync(baseline))
                fs.renameSync(baseline, old);
            try {
                fs.renameSync(stage, baseline);
                committed = true;
            }
            catch (err) {
                if (fs.existsSync(old))
                    fs.renameSync(old, baseline);
                throw err;
            }
            attemptCleanup(() => completeCleanup(home, removed));
        }
        finally {
            if (!committed)
                fs.rmSync(temp, { recursive: true, force: true });
        }
        return baseline;
    }
    finally {
        if (committed)
            attemptCleanup(release);
        else
            release();
    }
}
export function spotClearsBlocker(blocker, ready, probes) {
    if (blocker.code === 'state_not_ready' || blocker.code === 'capture_error')
        return ready.has(blocker.subject);
    return blocker.code === 'panel_blocker' && !!probes?.some((p) => p.panel === blocker.panel && p.id === blocker.subject && p.status === 'PASS');
}
function requireLegacyAudit(manifest, cache) {
    if (manifest.tier !== 'legacy' || cache.run_id !== undefined || manifest.run_id !== undefined)
        throw new Error('Archive requires round_state.json for this audit');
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
    if (state && 'original_screen_hashes' in state && !isDeepStrictEqual(state.original_screen_hashes, cache.screen_hashes))
        throw new Error('Verdict cache differs from the completed audit');
    const probeFiles = new Set();
    const manifest = loadManifest(childPath(final, 'evidence_manifest.json'), [projectRoot], probeFiles);
    if (!state)
        requireLegacyAudit(manifest, cache);
    else if (state.evidence_schema !== undefined || 'evidence_digest' in state || 'original_screen_hashes' in state)
        verifyEvidenceDigest(manifest, state.manifest, state.evidence_digest);
    else if (!state.run_id || cache.run_id !== state.run_id || !state.scorecard ||
        !('screen_hashes' in state) || !isDeepStrictEqual(state.screen_hashes, cache.screen_hashes))
        throw new Error('Incomplete legacy audit: missing verified screen hashes, cache or scorecard');
    const sorted = (ids) => JSON.stringify(ids.sort());
    const ids = sorted(manifest.screens.map((s) => s.screen_id));
    if (!manifest.screens.length ||
        ids !== sorted(Object.keys(cache.screen_hashes)) ||
        ids !== sorted(card.screens.map((s) => s.screen_id)))
        throw new Error('Archive audit screen coverage mismatch');
    const spot = childPath(final, 'spot-verify');
    const file = childPath(spot, 'verified.json');
    const stored = fs.existsSync(file) ? readJson(file) : undefined;
    const receipt = stored?.round_index === round && stored.run_id === (state?.run_id ?? cache.run_id) ? stored : undefined;
    const ready = new Set();
    const expected = { ...cache.screen_hashes };
    const audited = new Map(manifest.screens.map((s) => [s.screen_id, s]));
    for (const [sid, screen] of audited) {
        if (sha256Hex(fs.readFileSync(screen.path)) !== expected[sid])
            throw new Error('Archived PNG differs from audit: ' + sid);
    }
    for (const [sid, item] of Object.entries(receipt?.screens ?? {})) {
        const screen = audited.get(sid);
        const p = assertUnlinked(path.resolve(spot, item.path));
        const rel = path.relative(spot, p);
        if (!rel || rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel) ||
            (screen && item.before_sha256 !== expected[sid]) ||
            sha256Hex(fs.readFileSync(p)) !== item.sha256)
            throw new Error('Invalid spot verification receipt: ' + sid);
        if (item.sanity?.state_ready === true && !item.sanity.capture_error)
            ready.add(sid);
        if (screen) {
            screen.path = p;
            if (item.sanity)
                screen.sanity = item.sanity;
            expected[sid] = item.sha256;
        }
    }
    for (const [sid, screen] of audited) {
        if (screen.sanity?.capture_error)
            throw new Error('Unresolved blocker: capture_error ' + sid);
        if (screen.sanity?.state_ready === false)
            throw new Error('Unresolved blocker: state_not_ready ' + sid);
    }
    for (const [id, code] of Object.entries(receipt?.screen_blockers ?? {}))
        throw new Error('Unresolved blocker: ' + code + ' ' + id);
    const blockedProbe = receipt?.probes?.find((p) => p.status === 'BLOCKER');
    if (blockedProbe)
        throw new Error('Unresolved blocker: panel_blocker ' + blockedProbe.id);
    for (const panel of Object.keys(probeReports)) {
        const ref = receipt?.probe_reports?.[panel];
        if (!ref)
            continue;
        const staged = loadSpotProbeReport(ref, spot, probeFiles);
        const key = probeReports[panel];
        const file = staged[key];
        if (!file)
            throw new Error('Missing verified spot probe report: ' + panel);
        const rows = readJson(file)[panel === 'P5' ? 'flows' : 'probes'];
        for (const result of receipt.probes ?? []) {
            if (result.panel === panel && !rows.some((r) => r[panel === 'P5' ? 'flow_id' : 'probe_id'] === result.id && r.status === result.status))
                throw new Error('Spot probe receipt differs from report: ' + result.id);
        }
        manifest[key] = file;
        if (panel === 'P4')
            manifest.filmstrips = staged.filmstrips;
        if (panel === 'P5')
            manifest.flow_shots = staged.flow_shots;
    }
    if (!card.blockers && card.blocker_reasons?.length)
        throw new Error('Unresolved blocker: legacy audit requires a new review');
    for (const blocker of [...(card.blockers ?? []), ...(receipt?.required_passes ?? [])]) {
        if (spotClearsBlocker(blocker, ready, receipt?.probes) &&
            (blocker.code !== 'panel_blocker' || receipt?.probe_reports?.[blocker.panel]))
            continue;
        throw new Error('Unresolved blocker: ' + blocker.code + ' ' + blocker.subject);
    }
    const probe_hashes = Object.fromEntries([...probeFiles].sort().map((p) => [p, sha256Hex(fs.readFileSync(p))]));
    return { manifest, expected, probe_hashes, run_id: state?.run_id ?? cache.run_id ?? null };
}
export function checkCapturedAnchor(baseline, captured) {
    if (!captured)
        return;
    const file = childPath(baseline, 'style_anchor.md');
    if (!fs.existsSync(file) || sha256Hex(fs.readFileSync(file)) !== captured)
        throw new Error('Style anchor changed since capture; re-capture first');
}
function baselineReceipt(baseline) {
    const file = childPath(baseline, 'publish_receipt.json');
    if (!fs.existsSync(file))
        return undefined;
    const receipt = readJson(file);
    if (!Number.isSafeInteger(receipt.generation) || receipt.generation < 1)
        throw new Error('Invalid baseline generation');
    return receipt;
}
export function checkGeneration(current, expected) {
    if (current !== expected)
        throw new Error(`Baseline generation changed: expected ${expected}, found ${current}. Another change published meanwhile.`);
}
function numberedRounds(rounds) {
    return fs.readdirSync(rounds, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^r[1-9]\d*$/.test(e.name))
        .map((e) => Number(e.name.slice(1))).sort((a, b) => b - a);
}
export function latestCompletedRound(change) {
    const rounds = childPath(change, 'rounds');
    if (!fs.existsSync(rounds))
        return undefined;
    return numberedRounds(rounds).find((n) => {
        const dir = childPath(rounds, 'r' + n);
        const state = childPath(dir, 'round_state.json');
        if (fs.existsSync(state))
            return readJson(state).step === 'done';
        const cache = childPath(dir, 'verdict_cache.json');
        if (!fs.existsSync(childPath(dir, 'scorecard.json')) || !fs.existsSync(cache))
            return false;
        requireLegacyAudit(readJson(childPath(dir, 'evidence_manifest.json')), readJson(cache));
        return true;
    });
}
export function validateArchiveRound(change, finalRoundDir, allowSuperseded = false) {
    const rounds = childPath(change, 'rounds');
    const final = assertUnlinked(finalRoundDir), label = /^r([1-9]\d*)$/i.exec(path.basename(final));
    if (path.relative(rounds, path.dirname(final)) ||
        !label ||
        !fs.statSync(final, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error('Final evidence must be a numbered round in this change');
    }
    const round = Number(label[1]);
    const latest = latestCompletedRound(change);
    if (latest !== undefined && latest > round) {
        if (!allowSuperseded)
            throw new Error('Final round is superseded by latest completed round r' + latest);
        const dir = childPath(rounds, 'r' + latest);
        const card = readJson(childPath(dir, 'scorecard.json'));
        if ([card.product_p0, card.fixture_p0, card.unknown_p0].some((n) => n !== 0)
            || card.blocker_reasons.length || card.blockers?.length)
            throw new Error('Latest completed round has unresolved P0 issues or blockers');
        const state = childPath(dir, 'round_state.json');
        if (fs.existsSync(state) && !isDeepStrictEqual(readJson(state).scorecard, card))
            throw new Error('Latest scorecard differs from the completed audit');
    }
    return round;
}
export function archiveDelta(change) {
    const delta = readText(childPath(change, 'spec-delta.md')).trim();
    if (delta.includes('{{'))
        throw new Error('spec-delta.md contains unresolved placeholders');
    return delta;
}
function artifactManifest(file, projectRoot, changeId, round) {
    if (!fs.existsSync(file))
        return undefined;
    const manifest = readJson(file);
    if (manifest.project_root !== projectRoot || manifest.change_id !== changeId || manifest.round !== round)
        throw new Error('Artifact manifest ownership mismatch: ' + file);
    return manifest;
}
function roundArtifactLocations(dir, extra, runId) {
    const state = childPath(dir, 'round_state.json');
    const captured = fs.existsSync(state) ? readJson(state).artifact_dir ?? dir : undefined;
    const spot = childPath(childPath(dir, 'spot-verify'), 'verified.json');
    const receipt = fs.existsSync(spot) ? readJson(spot) : undefined;
    const verified = runId === undefined || receipt?.run_id === runId ? receipt?.artifact_dirs : undefined;
    const locations = [];
    for (const root of new Set([captured, extra]))
        if (root)
            locations.push({ root, kind: 'judge' });
    for (const root of new Set(verified))
        locations.push({ root, kind: 'spot' });
    return locations;
}
function pruneArchivedRounds(home, job, removed) {
    const rounds = childPath(childPath(childPath(home, 'changes'), job.change_id), 'rounds');
    const intermediate = numberedRounds(rounds).filter((n) => n < job.final_round);
    const roots = new Set();
    for (const n of [job.final_round, ...intermediate]) {
        for (const { root } of roundArtifactLocations(childPath(rounds, 'r' + n), job.artifact_dir))
            roots.add(root);
    }
    for (const root of roots) {
        const project = path.dirname(home);
        const owner = artifactChangeDir(childPath(root, 'frontbuild-shots'), project, job.change_id);
        if (!fs.existsSync(owner))
            continue;
        for (const round of numberedRounds(owner)) {
            if (round >= job.final_round)
                continue;
            const dest = childPath(owner, 'r' + round);
            for (const kind of ['spot', 'judge']) {
                const file = artifactManifestFile(dest, kind), images = path.dirname(file);
                const manifest = artifactManifest(file, project, job.change_id, round);
                for (const entry of manifest?.files ?? []) {
                    const png = childPath(images, entry.path);
                    if (fs.existsSync(png) && sha256Hex(fs.readFileSync(png)) === entry.sha256)
                        fs.unlinkSync(png);
                }
                if (manifest)
                    fs.unlinkSync(file);
                if (fs.existsSync(images) && !fs.readdirSync(images).length)
                    fs.rmdirSync(images);
            }
        }
        if (!fs.readdirSync(owner).length)
            fs.rmdirSync(owner);
    }
    for (const round of intermediate) {
        const dir = childPath(rounds, 'r' + round);
        fs.rmSync(dir, { recursive: true });
        removed.push(dir);
    }
}
export function archiveChangeToBaseline(projectRoot, changeId, final, remainingRoadmapMd, artifactDir, options = {}) {
    const home = homeDir(projectRoot), change = childPath(childPath(home, 'changes'), changeId);
    const { generation: parent, archived } = inspectBaseline(home, changeId);
    if (archived) {
        if (path.relative(childPath(childPath(change, 'rounds'), 'r' + archived.receipt.final_round), final))
            throw new Error('Change already archived at round ' + archived.receipt.final_round);
        return archived;
    }
    const round = validateArchiveRound(change, final, options.allow_superseded);
    const { manifest, expected, run_id } = auditedEvidence(final, projectRoot);
    const delta = archiveDelta(change);
    const removed = [];
    let receipt;
    const baseline = publishBaseline(home, (stage) => {
        const current = baselineReceipt(stage);
        const generation = current?.generation ?? 0;
        checkGeneration(generation, options.parent_generation ?? parent);
        checkCapturedAnchor(stage, options.style_anchor_sha256);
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
        const roadmap = childPath(stage, 'remaining_roadmap.md');
        if (remainingRoadmapMd !== undefined || !fs.existsSync(roadmap))
            writeTextAtomic(roadmap, remainingRoadmapMd ?? '');
        storeEvidence(stage, manifest, projectRoot);
        for (const s of manifest.screens)
            if (sha256Hex(fs.readFileSync(path.resolve(stage, s.path))) !== expected[s.screen_id])
                throw new Error('Archived evidence changed during publication: ' + s.screen_id);
        receipt = {
            generation: generation + 1, parent_generation: generation, change_id: changeId, run_id,
            final_round: round, final_gate: options.final_gate ?? null, evidence: expected,
            artifacts: [],
        };
        for (const { root, kind } of roundArtifactLocations(final, artifactDir, run_id)) {
            const project = path.dirname(home);
            const dest = artifactRoundDir(root, project, changeId, round);
            const manifestFile = artifactManifestFile(dest, kind);
            const artifacts = artifactManifest(manifestFile, project, changeId, round);
            if (!artifacts)
                throw new Error('Missing required ' + path.basename(manifestFile) + ' in ' + dest);
            if (artifacts.run_id !== run_id)
                throw new Error('Artifact manifest run_id mismatch');
            for (const entry of artifacts.files) {
                const file = childPath(path.dirname(manifestFile), entry.path);
                if (sha256Hex(fs.readFileSync(file)) !== entry.sha256)
                    throw new Error('Archived artifact changed: ' + file);
                receipt.artifacts.push({ path: file, sha256: entry.sha256 });
            }
        }
        writeJsonAtomic(childPath(stage, 'publish_receipt.json'), receipt);
    }, { change_id: changeId, final_round: round, artifact_dir: artifactDir }, removed);
    return { baseline_dir: baseline, manifest, removed_rounds: removed, receipt };
}
export function importLegacyBaseline(projectRoot, styleAnchorPath, baselineDocPath, roadmapDocPath, shotsDir, redlines = [], fastGateCmds = [], finalGateCmds = []) {
    const text = readText(styleAnchorPath), lint = lintStyleAnchor(text, styleAnchorPath);
    if (!lint.ok)
        throw new Error('Invalid legacy style anchor: ' + lint.errors.join(', '));
    const manifest = inferredManifest(shotsDir ? walk(assertUnlinked(shotsDir), Infinity, ignored, false, shotsDir).filter((p) => /\.png$/i.test(p)) : [], 'legacy', 'legacy', shotsDir ?? undefined);
    const baseline = publishBaseline(homeDir(projectRoot), (stage) => {
        const parent = baselineReceipt(stage)?.generation ?? 0;
        writeTextAtomic(childPath(stage, 'style_anchor.md'), text);
        if (baselineDocPath)
            writeBytesAtomic(childPath(stage, 'spec.md'), fs.readFileSync(baselineDocPath));
        if (roadmapDocPath)
            writeBytesAtomic(childPath(stage, 'remaining_roadmap.md'), fs.readFileSync(roadmapDocPath));
        storeEvidence(stage, manifest, shotsDir ?? projectRoot);
        writeJsonAtomic(childPath(stage, 'publish_receipt.json'), {
            generation: parent + 1, parent_generation: parent, change_id: 'legacy-import', run_id: null,
            final_round: 0, final_gate: null, artifacts: [],
            evidence: Object.fromEntries(manifest.screens.map((s) => [s.screen_id, sha256Hex(fs.readFileSync(path.join(stage, s.path)))])),
        });
    });
    const profile = initProjectProfile(projectRoot, fastGateCmds, finalGateCmds, redlines);
    return { baseline_dir: baseline, manifest, anchor_lint: lint, profile };
}
