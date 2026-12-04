import fs from 'node:fs';
import path from 'node:path';
import { childPath, createRunId, readJson, runCommand, sha256Hex, writeBytesAtomic, writeJsonAtomic, writeTextAtomic, } from '../engine/fs-utils.js';
import { loadManifest, SCREEN_ID_RE } from '../engine/manifest.js';
import { checkPngSanity, diffPngPair } from '../engine/pixel-diff.js';
import { generateSpotVerifyReport } from '../engine/report-gen.js';
import { archiveChangeToBaseline, auditedEvidence, captureWorkspaceSnapshot, captureDirtySnapshot, verifyDirtyProtection, } from '../engine/spec-baseline.js';
import { sessionState, roundDir, inProject, saveSession } from './session.js';
import { formatLaneCommands, byId, revision } from './capture.js';
export async function finish(input, signal) {
    const session = sessionState(input), root = session.project_root;
    if (input.action === 'archive') {
        const final = input.final_round_dir ? inProject(root, input.final_round_dir) : roundDir(session);
        if (input.run_final_gate) {
            const audit = auditedEvidence(final, root);
            const dirty = captureDirtySnapshot(root);
            const workspace = captureWorkspaceSnapshot(root);
            const head = revision(root);
            const protectedFiles = session.profile.dirty_baseline_snapshot;
            if (!verifyDirtyProtection(root, protectedFiles, null, dirty).ok)
                throw new Error('Protected files changed before final gate');
            try {
                for (const cmd of session.profile.final_gate_cmds)
                    await runCommand(cmd, root, { signal });
            }
            finally {
                const after = captureDirtySnapshot(root);
                if (!verifyDirtyProtection(root, protectedFiles, null, after).ok ||
                    !verifyDirtyProtection(root, dirty, [], after).ok ||
                    head !== revision(root) ||
                    JSON.stringify(workspace) !== JSON.stringify(captureWorkspaceSnapshot(root)))
                    throw new Error('Final gate modified workspace files');
            }
            if (JSON.stringify(audit) !== JSON.stringify(auditedEvidence(final, root)))
                throw new Error('Final gate changed audited evidence');
        }
        const archived = archiveChangeToBaseline(root, session.change_id, final, input.remaining_roadmap_md, input.artifact_dir ? path.resolve(root, input.artifact_dir) : undefined);
        session.archived_round = Number(path.basename(final).slice(1));
        saveSession(session);
        return { ...archived, next_action: 'stop' };
    }
    const selected = [...new Set(input.screen_ids)];
    if (!selected.length || selected.some((s) => !SCREEN_ID_RE.test(s)))
        throw new Error('Invalid screen IDs for --only');
    const dir = roundDir(session, input.round_index), dest = childPath(childPath(dir, 'spot-verify'), createRunId());
    fs.mkdirSync(dest, { recursive: true });
    const beforePath = input.before_manifest
        ? inProject(root, input.before_manifest)
        : childPath(dir, 'evidence_manifest.json');
    const afterPath = input.after_manifest
        ? inProject(root, input.after_manifest)
        : childPath(dest, 'evidence_manifest.json');
    const before = byId(loadManifest(beforePath, [root]));
    const pairs = selected.map((id, i) => {
        if (!Object.hasOwn(before, id))
            throw new Error('Missing before screen: ' + id);
        const p = childPath(dest, 'before-' + i + '.png');
        writeBytesAtomic(p, fs.readFileSync(before[id]));
        return { screen_id: id, before: p, after: childPath(dest, 'after-' + i + '.png') };
    });
    const sanity = (paths) => {
        const v = checkPngSanity(paths);
        if (!v.ok)
            throw new Error('Invalid spot-verify PNG: ' + JSON.stringify(v));
    };
    sanity(pairs.map((p) => p.before));
    const stat = (p) => fs.statSync(p, { bigint: true }).mtimeNs;
    const prior = fs.existsSync(afterPath) ? loadManifest(afterPath, [root]) : undefined;
    const mtime = prior ? stat(afterPath) : undefined;
    const previous = new Map(prior?.screens
        .filter((s) => selected.includes(s.screen_id) && fs.existsSync(s.path))
        .map((s) => [
        s.screen_id,
        { path: s.path, time: stat(s.path), hash: sha256Hex(fs.readFileSync(s.path)) },
    ]));
    const stamp = childPath(dest, '.capture-ts');
    fs.writeFileSync(stamp, '');
    const floor = stat(stamp);
    fs.unlinkSync(stamp);
    const lanes = session.profile.fixture_lanes;
    const entries = input.capture_cmd
        ? [{ cmd: input.capture_cmd, supports_only: true }]
        : [...lanes.parallel, ...lanes.serial];
    if (!input.capture_cmd &&
        !entries.some((e) => typeof e === 'string'
            ? e.includes('{only_flag}')
            : Array.isArray(e)
                ? e.includes('{only_flag}')
                : e.supports_only || e.cmd.includes('{only_flag}')))
        throw new Error('Spot verification requires a capture_cmd or fixture supporting --only');
    const cmds = formatLaneCommands(entries, ['P1', 'P2'], dest, true, selected, []);
    if (!cmds.length)
        throw new Error('Missing spot capture command');
    for (const cmd of cmds)
        await runCommand(cmd, root, { signal, env: { ...process.env, FRONTBUILD_ROUND_DIR: dest } });
    const after = loadManifest(afterPath, [root]), afterMap = byId(after), newTime = stat(afterPath);
    const newRun = !!after.run_id && after.run_id !== prior?.run_id;
    if (mtime === undefined ? newTime < floor : !newRun && !(newTime >= floor && newTime > mtime))
        throw new Error('Capture did not refresh after manifest');
    for (const pair of pairs) {
        if (!Object.hasOwn(afterMap, pair.screen_id))
            throw new Error('Missing after screen: ' + pair.screen_id);
        const p = afterMap[pair.screen_id], bytes = fs.readFileSync(p), old = previous.get(pair.screen_id), time = stat(p);
        const changed = old?.path === p && old.hash !== sha256Hex(bytes);
        if (!changed && !(time >= floor && (old?.path !== p || time > old.time)))
            throw new Error('Capture did not refresh after PNG: ' + pair.screen_id);
        writeBytesAtomic(pair.after, bytes);
    }
    sanity(pairs.map((p) => p.after));
    const results = pairs.map((p) => ({ ...p, diff: diffPngPair(p.before, p.after) }));
    const artifact = input.artifact_dir ? path.resolve(root, input.artifact_dir) : dest;
    const report = childPath(artifact, 'spot-verify.md');
    writeTextAtomic(report, generateSpotVerifyReport(results, artifact, session.locale));
    writeJsonAtomic(childPath(dest, 'pairs.json'), results);
    const receiptFile = childPath(path.dirname(dest), 'verified.json');
    const stateFile = childPath(dir, 'round_state.json');
    const run_id = fs.existsSync(stateFile) ? readJson(stateFile).run_id : undefined;
    const round_index = Number(path.basename(dir).slice(1));
    const priorReceipt = fs.existsSync(receiptFile) ? readJson(receiptFile) : undefined;
    const screens = Object.fromEntries(pairs.map((p) => [
        p.screen_id,
        {
            path: p.after,
            sha256: sha256Hex(fs.readFileSync(p.after)),
            before_sha256: sha256Hex(fs.readFileSync(p.before)),
        },
    ]));
    writeJsonAtomic(receiptFile, {
        round_index,
        run_id,
        verified_at: new Date().toISOString(),
        screens: {
            ...(priorReceipt?.run_id === run_id && priorReceipt?.round_index === round_index
                ? priorReceipt.screens
                : {}),
            ...screens,
        },
    });
    return { pairs: results, report_path: report, next_action: 'archive' };
}
