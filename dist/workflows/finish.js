import fs from 'node:fs';
import path from 'node:path';
import { childPath, createRunId, readJson, runCommand, sha256Hex, writeBytesAtomic, writeJsonAtomic, writeTextAtomic, } from '../engine/fs-utils.js';
import { loadManifest, loadSpotProbeReport, stageSpotProbeReport, verifyEvidenceDigest, SCREEN_ID_RE } from '../engine/manifest.js';
import { checkPngSanity, diffPngPair } from '../engine/pixel-diff.js';
import { artifactChangeDir, generateSpotVerifyReport } from '../engine/report-gen.js';
import { archiveChangeToBaseline, archiveDelta, inspectBaseline, checkGeneration, checkCapturedAnchor, latestCompletedRound, validateArchiveRound, withArchiveLock, auditedEvidence, captureWorkspaceSnapshot, generatedProjectPaths, spotClearsBlocker, spotOutputSnapshot, workspaceSha, captureDirtySnapshot, verifyDirtyProtection, } from '../engine/spec-baseline.js';
import { sessionState, changeDir, checkpointArchivedRound, projectHome, roundDir, inProject, saveSession } from './session.js';
import { formatLaneCommands, runLanes, combineLaneManifests, byId, probeKeys, reports, revision } from './capture.js';
function finishCommittedArchive(session, archived) {
    const saved = checkpointArchivedRound(session, archived.receipt.final_round);
    return { ...archived, next_action: 'stop', ...(saved ? {} : { cleanup_pending: ['session_save_pending'] }) };
}
function verifiedWorkspaceSha(workspace, generated = [], fixturePaths = []) {
    // Raw fixture outputs are allowed to change during spot capture, then bound to that verification.
    const fixtures = new Set(fixturePaths);
    return workspaceSha(workspace, generated.filter((p) => !fixtures.has(p)));
}
async function archive(input, signal) {
    const session = sessionState(input), root = session.project_root;
    const change = changeDir(session);
    const { generation, archived: committed } = inspectBaseline(projectHome(root), session.change_id);
    const archivedRound = session.archived_round ?? committed?.receipt.final_round;
    const final = input.final_round_dir ? inProject(root, input.final_round_dir)
        : roundDir(session, archivedRound ?? latestCompletedRound(change));
    const stateFile = childPath(final, 'round_state.json');
    const state = fs.existsSync(stateFile) ? readJson(stateFile) : undefined;
    const autoApproved = session.auto && state?.next_action === 'archive' && state.scorecard?.stop_gate_passed === true;
    if (input.user_decision !== 'approve' && !autoApproved)
        throw new Error('This archive requires user_decision set to approve');
    if (archivedRound !== undefined) {
        if (path.relative(roundDir(session, archivedRound), final))
            throw new Error('Change already archived at round ' + archivedRound);
        if (committed?.receipt.final_round !== archivedRound)
            throw new Error('Archived change has no stored publish receipt');
        return finishCommittedArchive(session, committed);
    }
    if (session.parent_generation === undefined) {
        session.parent_generation = generation;
        saveSession(session);
    }
    checkGeneration(generation, session.parent_generation);
    const finalRound = validateArchiveRound(change, final, input.allow_superseded);
    const cmds = session.profile.final_gate_cmds;
    if (cmds.length && input.run_final_gate === false)
        throw new Error('Configured final gate commands are mandatory');
    const audit = auditedEvidence(final, root);
    archiveDelta(change);
    checkCapturedAnchor(childPath(projectHome(root), 'baseline'), state?.style_anchor_sha256);
    const workspace = captureWorkspaceSnapshot(root);
    const head = revision(root);
    const currentSha = workspaceSha(workspace, state?.generated_paths);
    const verifiedFile = childPath(childPath(final, 'spot-verify'), 'verified.json');
    const verified = fs.existsSync(verifiedFile) ? readJson(verifiedFile) : undefined;
    if (verified && verified.run_id === state?.run_id && verified.round_index === finalRound &&
        (verified.head !== head || verified.workspace_sha !== verifiedWorkspaceSha(workspace, state?.generated_paths, verified.fixture_paths)))
        throw new Error('Workspace changed since spot verification; verify again');
    const captured = state?.capture_workspace_snapshot;
    if (state && (state.capture_head !== head || (captured && workspaceSha(captured) !== state.capture_workspace_sha) ||
        currentSha !== (captured ? workspaceSha(captured, state.generated_paths) : state.capture_workspace_sha)))
        throw new Error('Workspace changed since capture; re-capture first');
    let gate = null;
    if (cmds.length) {
        const dirty = captureDirtySnapshot(root);
        const protectedFiles = session.profile.dirty_baseline_snapshot;
        if (!verifyDirtyProtection(root, protectedFiles, null, dirty).ok)
            throw new Error('Protected files changed before final gate');
        try {
            for (const cmd of cmds)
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
        let afterGate;
        try {
            afterGate = auditedEvidence(final, root);
        }
        catch (cause) {
            throw new Error('Final gate changed audited evidence', { cause });
        }
        if (JSON.stringify(audit) !== JSON.stringify(afterGate))
            throw new Error('Final gate changed audited evidence');
        gate = { cmds, passed_at: new Date().toISOString() };
    }
    const archived = archiveChangeToBaseline(root, session.change_id, final, input.remaining_roadmap_md, input.artifact_dir ? path.resolve(root, input.artifact_dir) : undefined, { parent_generation: session.parent_generation, allow_superseded: input.allow_superseded,
        final_gate: gate, style_anchor_sha256: state?.style_anchor_sha256 });
    return finishCommittedArchive(session, archived);
}
function freshProbeResults(after, floor, previous) {
    const results = [];
    for (const panel of probeKeys) {
        const file = after[reports[panel]];
        if (!file)
            continue;
        const stat = fs.statSync(file, { bigint: true });
        if (stat.mtimeNs < floor || stat.ctimeNs < floor || stat.mtimeNs <= (previous.get(file) ?? -1n))
            continue;
        const report = readJson(file);
        const rows = report[panel === 'P5' ? 'flows' : 'probes'];
        if (!Array.isArray(rows))
            continue;
        const seen = new Set();
        for (const row of rows) {
            const id = row?.[panel === 'P5' ? 'flow_id' : 'probe_id'];
            if (typeof id !== 'string')
                continue;
            if (seen.has(id))
                throw new Error('Duplicate spot probe result: ' + panel + ' ' + id);
            seen.add(id);
            if (['PASS', 'WARN', 'FAIL', 'BLOCKER', 'UNTESTED'].includes(row.status))
                results.push({ panel, id, status: row.status });
        }
    }
    return results;
}
function screenBlocker(sanity) {
    if (sanity?.capture_error)
        return 'capture_error';
    if (sanity?.state_ready === false)
        return 'state_not_ready';
}
export async function finish(input, signal) {
    if (input.action === 'archive')
        return withArchiveLock(projectHome(input.project_root), () => archive(input, signal), signal);
    const session = sessionState(input), root = session.project_root;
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
    const beforeManifest = loadManifest(beforePath, [root]);
    const before = byId(beforeManifest);
    const pairs = selected.map((id, i) => {
        if (!Object.hasOwn(before, id))
            throw new Error('Missing before screen: ' + id);
        const p = childPath(dest, 'before-' + i + '.png');
        writeBytesAtomic(p, fs.readFileSync(before[id]));
        return { screen_id: id, before: p, after: childPath(dest, 'after-' + i + '.png') };
    });
    // loadManifest canonicalizes source paths. Check one staged copy per original PNG.
    const sanity = (copies) => {
        const v = checkPngSanity([...copies.values()]);
        if (!v.ok)
            throw new Error('Invalid spot-verify PNG: ' + JSON.stringify(v));
    };
    sanity(new Map(pairs.map((p) => [before[p.screen_id], p.before])));
    const stat = (p) => fs.statSync(p, { bigint: true }).mtimeNs;
    const priorFiles = new Set();
    const prior = fs.existsSync(afterPath) ? loadManifest(afterPath, [root], priorFiles) : undefined;
    const previousOutputs = prior && spotOutputSnapshot(root, prior, priorFiles);
    const priorReports = new Map();
    for (const panel of probeKeys) {
        const file = prior?.[reports[panel]];
        if (file && fs.existsSync(file))
            priorReports.set(file, stat(file));
    }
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
    const stateFile = childPath(dir, 'round_state.json');
    const initialState = fs.existsSync(stateFile) ? readJson(stateFile) : undefined;
    const round_index = Number(path.basename(dir).slice(1));
    const receiptFile = childPath(path.dirname(dest), 'verified.json');
    const stored = fs.existsSync(receiptFile) ? readJson(receiptFile) : undefined;
    const priorReceipt = stored?.round_index === round_index && stored.run_id === initialState?.run_id ? stored : undefined;
    // Obligations survive workspace changes. Passing receipts only carry across an unchanged workspace.
    const required = new Map();
    const remember = (b) => required.set(JSON.stringify([b.panel, b.subject]), b);
    for (const b of priorReceipt?.required_passes ?? [])
        remember(b);
    // Recover blockers observed before required_passes was introduced.
    for (const [subject, screen] of Object.entries(priorReceipt?.screens ?? {})) {
        const code = screenBlocker(screen.sanity);
        if (code)
            remember({ code, subject });
    }
    for (const [subject, code] of Object.entries(priorReceipt?.screen_blockers ?? {}))
        remember({ code, subject });
    for (const p of priorReceipt?.probes ?? [])
        if (p.status === 'BLOCKER')
            remember({ code: 'panel_blocker', panel: p.panel, subject: p.id });
    const panels = new Set(session.panels);
    for (const blocker of [...(initialState?.scorecard?.blockers ?? []), ...required.values()]) {
        if (blocker.code === 'panel_blocker' && blocker.panel)
            panels.add(blocker.panel);
    }
    const format = (lane) => formatLaneCommands(lane, [...panels], dest, true, selected, []);
    const parallel = input.capture_cmd ? [] : format(lanes.parallel);
    const serial = format(input.capture_cmd ? entries : lanes.serial);
    if (!parallel.length && !serial.length)
        throw new Error('Missing spot capture command');
    const artifact = input.artifact_dir ? path.resolve(root, input.artifact_dir) : dest;
    const reportDir = input.artifact_dir ? childPath(artifactChangeDir(artifact, root, session.change_id), 'spot-verify') : dest;
    const beforeWorkspace = priorReceipt && captureWorkspaceSnapshot(root);
    const { combined: collected, publications } = await runLanes(parallel, serial, root, dest, 4, signal);
    const evidenceFiles = new Set();
    const manifests = collected && collected !== afterPath ? [loadManifest(collected, [root], evidenceFiles)] : [];
    let refreshedManifest = false;
    if (fs.existsSync(afterPath)) {
        const sharedFiles = new Set();
        const shared = loadManifest(afterPath, [root], sharedFiles), newTime = stat(afterPath);
        const newRun = !!shared.run_id && shared.run_id !== prior?.run_id;
        refreshedManifest = mtime === undefined ? newTime >= floor : newRun || (newTime >= floor && newTime > mtime);
        if (refreshedManifest) {
            manifests.push(shared);
            for (const file of sharedFiles)
                evidenceFiles.add(file);
        }
    }
    if (!manifests.length)
        throw new Error('Capture did not refresh after manifest');
    const after = combineLaneManifests(manifests, path.basename(dest));
    const afterScreens = new Map(after.screens.map((s) => [s.screen_id, s]));
    for (const pair of pairs) {
        const screen = afterScreens.get(pair.screen_id);
        if (!screen)
            throw new Error('Missing after screen: ' + pair.screen_id);
        const p = screen.path, bytes = fs.readFileSync(p), old = previous.get(pair.screen_id), time = stat(p);
        const changed = old?.path === p && old.hash !== sha256Hex(bytes);
        if (!changed && !(time >= floor && (old?.path !== p || time > old.time)))
            throw new Error('Capture did not refresh after PNG: ' + pair.screen_id);
        writeBytesAtomic(pair.after, bytes);
    }
    sanity(new Map(pairs.map((p) => [afterScreens.get(p.screen_id).path, p.after])));
    const results = pairs.map((p) => ({ ...p, diff: diffPngPair(p.before, p.after) }));
    const report = childPath(reportDir, 'spot-verify.md');
    const probeResults = freshProbeResults(after, floor, priorReports);
    const state = fs.existsSync(stateFile) ? readJson(stateFile) : undefined;
    if (state?.run_id !== initialState?.run_id)
        throw new Error('Audit run changed during spot verification');
    const run_id = state?.run_id;
    const outputs = [report];
    const screens = Object.fromEntries(pairs.map((p) => [
        p.screen_id,
        {
            path: p.after,
            sha256: sha256Hex(fs.readFileSync(p.after)),
            before_sha256: sha256Hex(fs.readFileSync(p.before)),
            sanity: afterScreens.get(p.screen_id).sanity ?? {},
        },
    ]));
    const ready = new Set(selected.filter((id) => {
        const { sanity, before_sha256 } = screens[id];
        return sanity.state_ready === true && !sanity.capture_error &&
            before_sha256 === (state?.original_screen_hashes ?? state?.screen_hashes)?.[id];
    }));
    const blockersCleared = state?.scorecard?.blockers?.filter((b) => spotClearsBlocker(b, ready, probeResults)).length ?? 0;
    writeTextAtomic(report, generateSpotVerifyReport(results, artifact, session.locale, {
        project_root: root, change_id: session.change_id, run_id: run_id ?? path.basename(dest), round: round_index,
    }, reportDir, outputs, { all_refreshed: true, blockers_cleared: blockersCleared }));
    writeJsonAtomic(childPath(dest, 'pairs.json'), results);
    const sourceFiles = new Set([...beforeManifest.screens, ...after.screens]
        .flatMap((s) => s.source_paths ?? []).map((p) => path.resolve(root, p)));
    const head = revision(root), workspace = captureWorkspaceSnapshot(root);
    const refreshed = [...spotOutputSnapshot(root, after, evidenceFiles, floor, publications, workspace)]
        .filter(([file, stamp]) => stamp !== previousOutputs?.get(file)).map(([file]) => file);
    const raw = [...(refreshedManifest ? [afterPath] : []), ...refreshed]
        .filter((file) => !sourceFiles.has(file));
    const fixture_paths = generatedProjectPaths(root, raw, priorReceipt?.run_id === run_id ? priorReceipt?.fixture_paths : []);
    const paths = generatedProjectPaths(root, [...outputs, ...raw], state?.generated_paths);
    const workspace_sha = verifiedWorkspaceSha(workspace, paths, fixture_paths);
    const sameWorkspace = priorReceipt &&
        priorReceipt.head === head && !!beforeWorkspace &&
        priorReceipt.workspace_sha === verifiedWorkspaceSha(beforeWorkspace, initialState?.generated_paths, priorReceipt.fixture_paths) &&
        workspaceSha(beforeWorkspace, paths) === workspaceSha(workspace, paths);
    const probe_reports = { ...(sameWorkspace ? priorReceipt.probe_reports : {}) };
    if (probeResults.length) {
        const original = state ? loadManifest(childPath(dir, 'evidence_manifest.json'), [root]) : beforeManifest;
        if (state?.evidence_digest || state?.evidence_schema)
            verifyEvidenceDigest(original, state.manifest, state.evidence_digest);
        for (const panel of new Set(probeResults.map((r) => r.panel))) {
            const ref = probe_reports[panel];
            const previous = ref ? loadSpotProbeReport(ref, path.dirname(dest)) : original;
            probe_reports[panel] = stageSpotProbeReport(panel, previous, after, dest, root);
        }
    }
    const verifiedScreens = { ...(sameWorkspace ? priorReceipt.screens : {}) };
    for (const id of Object.keys(priorReceipt?.screen_blockers ?? {}))
        delete verifiedScreens[id];
    for (const s of after.screens) {
        const code = screenBlocker(s.sanity);
        if (code) {
            remember({ code, subject: s.screen_id });
            delete verifiedScreens[s.screen_id];
        }
    }
    for (const p of probeResults)
        if (p.status === 'BLOCKER')
            remember({ code: 'panel_blocker', panel: p.panel, subject: p.id });
    if (state) {
        state.generated_paths = paths;
        writeJsonAtomic(stateFile, state);
    }
    writeJsonAtomic(receiptFile, {
        round_index,
        run_id,
        verified_at: new Date().toISOString(),
        head, workspace_sha, fixture_paths,
        probe_reports,
        required_passes: [...required.values()],
        probes: [
            ...(sameWorkspace ? priorReceipt.probes ?? [] : []).filter((prior) => !probeResults.some((p) => p.panel === prior.panel && p.id === prior.id)),
            ...probeResults,
        ],
        artifact_dirs: [...new Set([...(sameWorkspace ? priorReceipt.artifact_dirs ?? [] : []), artifact])],
        screens: { ...verifiedScreens, ...screens },
    });
    return { pairs: results, report_path: report, next_action: 'archive' };
}
