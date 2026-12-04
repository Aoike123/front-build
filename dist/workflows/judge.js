import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { childPath, createRunId, readJson, sha256Hex, skillRoot, writeJsonAtomic, writeTextAtomic, } from '../engine/fs-utils.js';
import { sanitizeFactsForBlindP1, scrubAnchorPreserveLines } from '../engine/anchor-lint.js';
import { captureWorkspaceSnapshot, generatedProjectPaths } from '../engine/spec-baseline.js';
import { computeRoundScore, computePruningPlan } from '../engine/scoring.js';
import { artifactChangeDir, artifactRoundDir, buildDecision, generateAuditReport, generateRoundReport, nextRoundAction, stageImagesToArtifact } from '../engine/report-gen.js';
import { loadManifest, verifyEvidenceDigest } from '../engine/manifest.js';
import { resolveCatalog } from '../engine/i18n.js';
import { blindScreens, cleanNeutral, hashes, probeKeys, probeSchemas, reports, revision, } from './capture.js';
import { sessionState, roundDir, packet, rubricPaths, validateReview } from './session.js';
function summarizeAnchor(anchor, locale) {
    const text = anchor.trim();
    if (text.length <= 320)
        return text;
    const sentences = new Intl.Segmenter(resolveCatalog(locale), { granularity: 'sentence' });
    let summary = '';
    for (const line of text.split(/(?<=\n)/)) {
        for (const { segment } of sentences.segment(line)) {
            if ((summary + segment).trimEnd().length > 320)
                return summary.trimEnd();
            summary += segment;
        }
    }
    return summary.trimEnd();
}
function traceKey(root) {
    return sha256Hex(JSON.stringify([
        revision(root),
        captureWorkspaceSnapshot(root),
        rubricPaths('P2').map((p) => sha256Hex(fs.readFileSync(p))),
    ]));
}
const frozen = (d) => JSON.stringify([d.defect_id, d.severity, d.screen_ids, d.zone, d.summary, d.rule_tag]);
function same(a, b, label) {
    if (!isDeepStrictEqual([...a].sort(), [...b].sort()))
        throw new Error(label + ' coverage mismatch');
}
function coverage(state, result) {
    const slice = state.slices.find((s) => s.slice_id === result.slice_id);
    if (!slice)
        throw new Error('Unknown slice');
    const rows = 'screens' in result ? result.screens : result.screen_verdicts;
    same(rows.map((r) => r.screen_id), slice.screen_ids, 'screen');
    if ('defects' in result &&
        result.defects.some((d) => d.screen_ids.some((id) => !slice.screen_ids.includes(id))))
        throw new Error('Defect outside slice');
}
export function judge(input) {
    const session = sessionState(input), root = session.project_root, dir = roundDir(session, input.round_index);
    const file = childPath(dir, 'round_state.json'), state = readJson(file);
    if (state.run_id !== input.run_id)
        throw new Error('Stale run_id');
    const digest = sha256Hex(JSON.stringify(input, (_k, v) => v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]))
        : v));
    if (input.step === 'trace' && (!input.evidence_key || input.evidence_key !== (state.trace_key ?? state.run_id)))
        throw new Error('Stale trace evidence_key');
    if (state.step !== input.step && state.receipt?.step === input.step && state.receipt.digest === digest) {
        if (state.step === 'done')
            cleanNeutral(state);
        const response = state.receipt.response;
        if (!Array.isArray(response.tasks))
            return response;
        return {
            ...response,
            ...(state.step === 'trace' ? { evidence_key: state.trace_key ?? state.run_id } : {}),
            tasks: response.tasks.map((task) => {
                if (!task || typeof task !== 'object' || Array.isArray(task) || 'output_language' in task)
                    return task;
                return { ...task, output_language: session.locale ?? 'en' };
            }),
        };
    }
    function checkpoint(response) {
        state.receipt = { step: input.step, digest, response };
        writeJsonAtomic(file, state);
        return response;
    }
    if (state.step !== input.step)
        throw new Error('Expected judge step ' + state.step);
    if (!isDeepStrictEqual(hashes(state.manifest), state.screen_hashes))
        throw new Error('Frozen evidence changed');
    const reverse = new Map(Object.entries(state.aliases).map(([real, alias]) => [alias, real]));
    const real = (id) => {
        const v = reverse.get(id);
        if (!v)
            throw new Error('Unknown anonymous screen: ' + id);
        return v;
    };
    for (const [alias, original] of reverse) {
        const image = childPath(state.neutral_dir, alias.replace('screen-', 'image-') + '.png');
        if (sha256Hex(fs.readFileSync(image)) !== state.screen_hashes[original])
            throw new Error('Anonymous evidence changed');
    }
    const sliceIds = (panel) => state.panels.includes(panel) ? state.slices.map((s) => s.slice_id) : [];
    const scope = { run_id: state.run_id, round_index: state.round_index };
    function finalizeRound(visual, calibration) {
        const manifest = loadManifest(childPath(dir, 'evidence_manifest.json'), [dir]);
        verifyEvidenceDigest(manifest, state.manifest, state.evidence_digest);
        const adjusted = new Set();
        for (const a of calibration.adjustments) {
            if (adjusted.has(a.screen_id) || !state.panels.includes('P1'))
                throw new Error('Invalid calibration screen');
            adjusted.add(a.screen_id);
            a.screen_id = real(a.screen_id);
        }
        const p1 = visual.flatMap((b) => b.screens.map((s) => ({ ...s, screen_id: real(s.screen_id) })));
        const micro = state.phase1.flatMap((p) => p.screen_verdicts), defects = state.traced.flatMap((t) => t.traced_defects);
        const cached = new Set(state.cached_ids);
        for (const id of cached) {
            if (state.panels.includes('P1'))
                p1.push(state.cache.p1_screens[id]);
            if (state.panels.includes('P2'))
                micro.push(state.cache.p2_verdicts[id]);
            const a = state.cache.p1_adjustments[id];
            if (a)
                calibration.adjustments.push(a);
        }
        if (state.panels.includes('P2'))
            for (const d of state.cache?.p2_traced_defects ?? []) {
                const ids = d.screen_ids.filter((id) => cached.has(id));
                if (ids.length)
                    defects.push({ ...d, screen_ids: ids });
            }
        let previousCard;
        const history = [];
        for (let i = 1; i < state.round_index; i++) {
            const p = childPath(roundDir(session, i), 'scorecard.json');
            if (fs.existsSync(p)) {
                const prior = readJson(p);
                history.push({ ...prior, round_index: i });
                if (i === state.round_index - 1)
                    previousCard = prior;
            }
        }
        const probes = state.probes;
        const card = computeRoundScore(manifest, state.panels, [{ slice_id: 'merged', screens: p1, rubrics_loaded: [], cross_screen_notes: [] }], [{ screen_verdicts: micro, traced_defects: defects }], probes.P3, probes.P4, probes.P5, calibration, previousCard, history.map((h) => h.global_average), session.stop_gate, state.diff);
        const plan = computePruningPlan(card, state.changed_files, state.diff, session.profile.shared_globs, session.stop_gate.threshold);
        const reusable = state.capture_workspace_sha === sha256Hex(JSON.stringify(captureWorkspaceSnapshot(root))) &&
            state.capture_head === revision(root);
        if (!reusable) {
            plan.pruned_screens = [];
            plan.pruned_panels = [];
            plan.retained_screens = state.manifest.screens.map((s) => s.screen_id);
        }
        const next = nextRoundAction(card, session.mode, session.auto, state.round_index, session.max_rounds);
        const contract = {
            project_root: root,
            change_id: session.change_id,
            run_id: state.run_id,
            round_index: state.round_index,
            max_rounds: session.max_rounds,
            locale: session.locale,
            next_action: next,
            mode: session.mode,
            auto: session.auto,
            style_anchor_summary: summarizeAnchor(state.anchor, session.locale),
        };
        const audit = generateAuditReport(card, contract, skillRoot, state.diff, plan);
        const { screens, filmstrips = [], flow_shots = [] } = manifest;
        state.artifact_dir ??= dir;
        const staged = stageImagesToArtifact([...screens.map((screen) => screen.path), ...filmstrips, ...flow_shots], state.artifact_dir, { project_root: root, change_id: session.change_id, run_id: state.run_id, round: state.round_index }, dir);
        const render = (reportDir) => generateRoundReport(card, manifest, contract, skillRoot, state.artifact_dir, state.diff, plan, history, reportDir, staged, previousCard);
        const report = render(dir);
        const artifactDir = path.relative(state.artifact_dir, dir) ? artifactChangeDir(state.artifact_dir, root, session.change_id) : dir;
        const reportPath = childPath(dir, 'report.md'), artifact = childPath(artifactDir, 'frontbuild-r' + state.round_index + '.md');
        const auditPath = childPath(dir, 'audit.md');
        const auditName = 'frontbuild-r' + state.round_index + '.audit.md';
        writeTextAtomic(auditPath, audit);
        writeTextAtomic(childPath(artifactDir, auditName), audit);
        // Both copies of the main report link to the named appendix in their own directory.
        if (path.relative(artifactDir, dir))
            writeTextAtomic(childPath(dir, auditName), audit);
        writeTextAtomic(reportPath, report);
        writeTextAtomic(artifact, artifactDir === dir ? report : render(artifactDir));
        state.generated_paths = generatedProjectPaths(root, [
            reportPath, auditPath, childPath(dir, auditName), artifact, childPath(artifactDir, auditName),
            ...Object.values(staged),
            childPath(artifactRoundDir(state.artifact_dir, root, session.change_id, state.round_index), 'artifact_manifest.json'),
        ], state.generated_paths);
        const cache = {
            run_id: state.run_id,
            style_anchor_sha256: state.style_anchor_sha256,
            enabled_panels: state.panels,
            screen_hashes: state.original_screen_hashes,
            p1_screens: Object.fromEntries(p1.map((v) => [v.screen_id, v])),
            p2_verdicts: Object.fromEntries(micro.map((v) => [v.screen_id, v])),
            p2_traced_defects: defects,
            p1_adjustments: Object.fromEntries(calibration.adjustments.map((v) => [v.screen_id, v])),
            probes,
            reusable,
            capture_head: state.capture_head,
            capture_workspace_sha: state.capture_workspace_sha,
            workspace_snapshot: state.capture_workspace_snapshot,
            head: state.capture_head,
        };
        writeJsonAtomic(childPath(dir, 'scorecard.json'), card);
        writeJsonAtomic(childPath(dir, 'pruning_plan.json'), plan);
        writeJsonAtomic(childPath(dir, 'verdict_cache.json'), cache);
        state.step = 'done';
        state.next_action = next;
        state.scorecard = card;
        delete state.pending_tasks;
        const response = checkpoint({
            ...scope,
            scorecard: card,
            decision: buildDecision(card, contract),
            pruning_plan: plan,
            report_path: reportPath,
            audit_path: auditPath,
            artifact_path: artifact,
            next_action: next,
        });
        cleanNeutral(state);
        return response;
    }
    if (input.step === 'beat1') {
        const phases = structuredClone(input.p2 ?? []);
        same(phases.map((s) => s.slice_id), sliceIds('P2'), 'P2 slice');
        for (const phase of phases) {
            validateReview('p2_blind_phase1', phase, 'P2');
            coverage(state, phase);
            for (const v of phase.screen_verdicts)
                v.screen_id = real(v.screen_id);
            for (const d of phase.defects)
                d.screen_ids = d.screen_ids.map(real);
        }
        const probes = {};
        for (const p of probeKeys) {
            const v = { P3: input.p3, P4: input.p4, P5: input.p5 }[p];
            if (!state.panels.includes(p) || state.cached_probes.includes(p)) {
                if (v)
                    throw new Error('Unexpected live ' + p + ' result');
                if (state.cached_probes.includes(p))
                    Object.assign(probes, { [p]: state.cache.probes[p] });
                continue;
            }
            validateReview(probeSchemas[p], v, p);
            const entries = v && ('flow_results' in v ? v.flow_results : v.probe_results);
            const evidence = readJson(state.manifest[reports[p]]);
            const assigned = evidence[p === 'P5' ? 'flows' : 'probes'];
            if (Array.isArray(assigned)) {
                const field = p === 'P5' ? 'flow_id' : 'probe_id';
                same((entries ?? []).map((e) => ('flow_id' in e ? e.flow_id : e.probe_id)), assigned.map((e) => e[field]), p + ' evidence');
            }
            if ([
                ...(entries?.flatMap((e) => e.mapped_screens) ?? []),
                ...v.issues.flatMap((e) => e.screen_ids),
            ].some((id) => !Object.hasOwn(state.screen_hashes, id)))
                throw new Error('Unknown probe screen');
            Object.assign(probes, { [p]: v });
        }
        state.phase1 = phases;
        state.probes = probes;
        if (!state.panels.includes('P2') && !state.panels.includes('P1')) {
            state.traced = [];
            return finalizeRound([], { adjustments: [], cross_shell_findings: [], parity_summary: '' });
        }
        state.trace_workspace_key = traceKey(root);
        state.trace_key = sha256Hex(JSON.stringify([state.trace_workspace_key, createRunId()]));
        state.step = 'trace';
        state.pending_tasks = phases.map((p) => packet('p2_trace', 'P2', 'p2_trace_phase2', session.locale, {
            project_root: root,
            slice_id: p.slice_id,
            defects: p.defects,
            evidence_key: state.trace_key,
        }));
        return checkpoint({ ...scope, next_action: 'trace', evidence_key: state.trace_key, tasks: state.pending_tasks });
    }
    if (input.step === 'trace') {
        if (state.trace_key && traceKey(root) !== (state.trace_workspace_key ?? state.trace_key)) {
            state.step = 'beat1';
            delete state.trace_key;
            delete state.trace_workspace_key;
            delete state.phase1;
            delete state.probes;
            delete state.receipt;
            const tasks = state.capture_tasks ?? [];
            if (!state.capture_tasks) {
                if (state.panels.includes('P2'))
                    for (const slice of state.slices)
                        tasks.push(packet('p2_blind', 'P2', 'p2_blind_phase1', session.locale, {
                            slice_id: slice.slice_id, screens: blindScreens(state, slice, true),
                        }));
                for (const p of probeKeys.filter((p) => state.panels.includes(p) && !state.cached_probes.includes(p)))
                    tasks.push(packet(p.toLowerCase(), p, probeSchemas[p], session.locale, {
                        evidence: readJson(state.manifest[reports[p]]), screens: state.manifest.screens,
                        images: p === 'P4' ? state.manifest.filmstrips : p === 'P5' ? state.manifest.flow_shots : [],
                    }));
            }
            state.pending_tasks = tasks;
            writeJsonAtomic(file, state);
            return { ...scope, tasks, next_action: 'beat1' };
        }
        const phases = state.phase1, traced = input.p2_traced;
        same(traced.map((t) => t.slice_id), phases.map((t) => t.slice_id), 'P2 trace');
        const facts = [];
        for (const t of traced) {
            validateReview('p2_trace_phase2', t);
            const original = phases.find((p) => p.slice_id === t.slice_id);
            same(t.traced_defects.map(frozen), original.defects.map(frozen), 'Frozen defect');
            const keep = [...original.defects];
            for (const d of t.traced_defects) {
                if (d.origin === 'false_positive' &&
                    (!d.fix_hint.trim() || !d.file_line.trim() || /^(unknown|none|n\/a|-)$/i.test(d.file_line.trim())))
                    throw new Error('false_positive requires file_line and fix_hint');
                const [blind] = keep.splice(keep.findIndex((item) => frozen(item) === frozen(d)), 1);
                if (d.origin !== 'fixture' && d.origin !== 'false_positive')
                    facts.push(blind);
            }
        }
        for (const v of Object.values(state.probes ?? {})) {
            const entries = 'flow_results' in v ? v.flow_results : v.probe_results;
            for (const e of entries) {
                const id = 'flow_id' in e ? { flow_id: e.flow_id } : { probe_id: e.probe_id };
                facts.push({ ...id, status: e.status, mapped_screens: e.mapped_screens });
            }
        }
        const tasks = state.panels.includes('P1')
            ? state.slices.map((slice) => {
                const scoped = facts.flatMap((f) => {
                    const ids = f.screen_ids ?? f.mapped_screens ?? [], matched = ids.map((id) => state.aliases[id]).filter((id) => slice.screen_ids.includes(id));
                    if (ids.length && !matched.length)
                        return [];
                    const { mapped_screens, screen_ids, ...rest } = f;
                    return [{ ...rest, screen_ids: matched }];
                });
                return packet('p1_visual', 'P1', 'p1_visual_slice', session.locale, {
                    slice_id: slice.slice_id,
                    screens: blindScreens(state, slice),
                    style_anchor: scrubAnchorPreserveLines(state.anchor),
                    facts: sanitizeFactsForBlindP1(scoped),
                });
            })
            : [];
        state.traced = structuredClone(traced);
        state.step = 'finalize';
        state.pending_tasks = tasks;
        return checkpoint({ ...scope, next_action: 'finalize', tasks });
    }
    if (state.calibration_slices && input.p1_slices && !isDeepStrictEqual(state.calibration_slices, input.p1_slices))
        throw new Error('Calibration slices differ from the submitted review');
    const visual = structuredClone(state.calibration_slices ?? input.p1_slices ?? []);
    same(visual.map((b) => b.slice_id), sliceIds('P1'), 'P1 slice');
    for (const batch of visual) {
        validateReview('p1_visual_slice', batch, 'P1');
        coverage(state, batch);
    }
    if ((input.calibrate || state.calibration_slices) && visual.length > 1 && !input.calibration) {
        state.calibration_slices = visual;
        state.pending_tasks = [packet('p1_calibration', 'P1', 'p1_calibration', session.locale, { slices: visual })];
        return checkpoint({ ...scope, next_action: 'finalize', tasks: state.pending_tasks });
    }
    const calibration = structuredClone(input.calibration ?? { adjustments: [], cross_shell_findings: [], parity_summary: '' });
    validateReview('p1_calibration', calibration);
    return finalizeRound(visual, calibration);
}
