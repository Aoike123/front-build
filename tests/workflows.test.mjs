import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as nodeModule from 'node:module';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import { session, changeDir, roundDir } from '../dist/workflows/session.js';
import { phases, nextAction } from '../dist/workflows/state.js';
import { anchor } from '../dist/workflows/anchor.js';
import { capture, formatLaneCommands } from '../dist/workflows/capture.js';
import { judge } from '../dist/workflows/judge.js';
import { fixGate } from '../dist/workflows/fix-gate.js';
import { finish } from '../dist/workflows/finish.js';
import { auditedEvidence } from '../dist/engine/spec-baseline.js';
import { writeJsonAtomic, readJson, sha256Hex } from '../dist/engine/fs-utils.js';
const samples = [
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGNgZGL+9fcEAAXTAsa9rLB0AAAAAElFTkSuQmCC',
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGNgYmL+9fcEAAXZAscvic93AAAAAElFTkSuQmCC',
].map((s) => Buffer.from(s, 'base64'));

function project(t, opts = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'frontbuild test ')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = { project_root: root, change_id: 'example' };
  const { session: state } = session({ ...base, action: 'start', mode: 'polish', ...opts });
  return { root, base, state, p: (n) => path.join(root, n), round: (n) => roundDir(state, n) };
}
const charter = 'Quiet editorial surfaces.\n\nUse #abc as an accent.\n';
const shot = (id, p) => ({
  screen_id: id,
  path: p,
  shell: 'web',
  domain: 'home',
  theme: 'light',
  viewport: '2x1',
  source_paths: ['src/' + id + '.ts'],
});
function evidence(ctx, screens, extra = {}) {
  writeJsonAtomic(ctx.p('manifest.json'), {
    schema_version: '2.0',
    generated_at: 'today',
    tier: 'tier0',
    screens,
    ...extra,
  });
}
function verdict(id) {
  return {
    screen_id: id,
    d1_restraint: 10,
    d2_craft: 10,
    d3_parity: 10,
    d4_ergonomics: 10,
    d5_micro: 10,
    zones_inspected: { main: 'ok' },
    flaws: [],
    strengths: ['contrast'],
    cited_rules: ['craft-floor'],
    cap_triggered: false,
  };
}
async function auditP1(ctx, captureOptions = {}, { review = judge, screenVerdict = verdict } = {}) {
  const anchorFile = ctx.p('.frontbuild/baseline/style_anchor.md');
  if (!fs.existsSync(anchorFile)) await anchor({ ...ctx.base, action: 'freeze', style_anchor_md: charter });
  assert.equal(fs.readFileSync(anchorFile, 'utf8'), charter);
  const first = await capture({ ...ctx.base, manifest_path: 'manifest.json', enabled_panels: ['P1'], ...captureOptions });
  const scope = { ...ctx.base, run_id: first.run_id };
  const beat = review({ ...scope, step: 'beat1' });
  const trace = review({ ...scope, step: 'trace', evidence_key: beat.evidence_key, p2_traced: [] });
  return review({
    ...scope,
    step: 'finalize',
    p1_slices: trace.tasks.map((task) => ({
      slice_id: task.payload.slice_id,
      screens: task.payload.screens.map((s) => screenVerdict(s.screen_id)),
      cross_screen_notes: [],
      rubrics_loaded: task.rubric_paths,
    })),
  });
}
test('the skill state table covers precisely the session phase and next_action pairs', () => {
  const skill = fs.readFileSync('skills/frontbuild/SKILL.md', 'utf8');
  const table = skill.split('## State table')[1].split(/^## /m)[0];
  const rows = [...table.matchAll(/^\| `([\w:]+)` \| `(\w+)` \|/gm)]
    .filter(([, phase]) => phase !== 'phase')
    .map(([, phase, action]) => phase + '/' + action);
  const expected = phases.flatMap((phase) => [...new Set([nextAction(phase), nextAction(phase, true)])]
    .map((action) => phase + '/' + action));
  assert.deepEqual(rows.sort(), expected.sort());
});

test('default English round recommends a decision and links its audit appendix', async (t) => {
  const ctx = project(t, { panels: ['P1'] });
  fs.writeFileSync(ctx.p('home.png'), samples[0]);
  evidence(ctx, [shot('home', 'home.png')]);
  const result = await auditP1(ctx);
  const report = fs.readFileSync(result.report_path, 'utf8');
  assert.doesNotMatch(report, /[\u4e00-\u9fff]/);
  assert.equal(result.next_action, 'await_user_decision');
  assert.equal(session({ ...ctx.base, action: 'start', mode: 'resume' }).phase, 'awaiting_user_decision');
  await assert.rejects(finish({ ...ctx.base, action: 'archive' }), /user_decision.*approve/);
  assert.equal(result.decision.recommended, 'approve_archive');
  assert.deepEqual(result.decision.options[0].next.args, { action: 'archive', user_decision: 'approve' });
  assert.match(report, /## Your decision\s+- \*\*Recommended · Approve and archive\*\*/);
  assert.match(report, /\n- Spot-verify key screens [^\n]+\s+- Reject this round/);
  assert.equal(result.audit_path, path.join(ctx.round(1), 'audit.md'));
  assert.equal(fs.readFileSync(result.audit_path, 'utf8'), fs.readFileSync(path.join(ctx.round(1), 'frontbuild-r1.audit.md'), 'utf8'));
});

test('judge forwards the preceding scorecard to each report and returns the engine decision', async (t) => {
  // Instrument just this judge import so this workflow test also works with the integrated report engine.
  const moduleUrl = (code) => 'data:text/javascript,' + encodeURIComponent(code);
  const engine = JSON.stringify(new URL('../dist/engine/report-gen.js', import.meta.url).href);
  const spy = moduleUrl(`
    export * from ${engine};
    import * as report from ${engine};
    export function generateRoundReport(...args) {
      globalThis.reportCalls.previous.push(args[10]);
      return report.generateRoundReport(...args);
    }
    export function buildDecision(...args) {
      return globalThis.reportCalls.decision = report.buildDecision(...args);
    }`);
  function resolve(name, context, next) {
    if (context.parentURL?.endsWith('judge.js?report-spy') && name === '../engine/report-gen.js')
      return { url: spy, shortCircuit: true };
    return next(name, context);
  }
  if (nodeModule.registerHooks) {
    const hook = nodeModule.registerHooks({ resolve });
    t.after(() => hook.deregister());
  } else {
    nodeModule.register(moduleUrl(`const spy = ${JSON.stringify(spy)}; export ${resolve}`), import.meta.url);
  }
  const { judge: review } = await import('../dist/workflows/judge.js?report-spy');
  globalThis.reportCalls = { previous: [] };
  t.after(() => { delete globalThis.reportCalls; });
  const ctx = project(t, { panels: ['P1'] });
  fs.writeFileSync(ctx.p('s.png'), samples[0]);
  evidence(ctx, [shot('s', 's.png')]);
  const first = await auditP1(ctx, {}, { review });
  assert.deepEqual(globalThis.reportCalls.previous, [undefined]);
  globalThis.reportCalls.previous = [];
  const second = await auditP1(ctx, { round_index: 2, artifact_dir: 'artifacts', enable_pruning: false }, { review });
  assert.deepEqual(globalThis.reportCalls.previous, [first.scorecard, first.scorecard]);
  assert.ok(second.decision);
  assert.deepEqual(second.decision, globalThis.reportCalls.decision);
});

test('capture replay ignores its published report files and detects product edits in the same directory', async (t) => {
  const ctx = project(t, { panels: ['P1'] });
  fs.writeFileSync(ctx.p('a.png'), samples[0]);
  evidence(ctx, [shot('a', 'a.png')]);
  const options = { manifest_path: 'manifest.json', enabled_panels: ['P1'], artifact_dir: 'reports' };
  const first = await auditP1(ctx, options);
  const replay = await capture({ ...ctx.base, ...options });
  assert.equal(replay.run_id, first.run_id);
  assert.equal(replay.next_action, first.next_action);
  fs.writeFileSync(ctx.p('reports/source.ts'), 'product change');
  const fresh = await capture({ ...ctx.base, ...options });
  const state = readJson(path.join(ctx.round(1), 'round_state.json'));
  t.after(() => fs.rmSync(state.neutral_dir, { recursive: true, force: true }));
  assert.notEqual(fresh.run_id, first.run_id);
  assert.equal(fresh.next_action, 'beat1');
});

test('archive binds mandatory gates to capture and rejects unfinished spec deltas', async (t) => {
  const ctx = project(t, { panels: ['P1'], final_gate_cmds: [[process.execPath, '-e', 'process.exit(17)']] });
  fs.writeFileSync(ctx.p('s.png'), samples[0]);
  evidence(ctx, [shot('s', 's.png')]);
  await auditP1(ctx);
  const archive = { ...ctx.base, action: 'archive', user_decision: 'approve' };
  await assert.rejects(finish(archive), /spec-delta.*placeholder/i);
  fs.writeFileSync(path.join(changeDir(ctx.state), 'spec-delta.md'), 'Completed');
  await assert.rejects(finish({ ...archive, run_final_gate: false }), /final gate/i);
  fs.writeFileSync(ctx.p('source.ts'), 'changed');
  await assert.rejects(finish(archive), /Workspace changed since capture; re-capture first/);
  fs.unlinkSync(ctx.p('source.ts'));
  await assert.rejects(finish(archive), /Command failed \(17\)/);
  assert.equal(session({ ...ctx.base, action: 'status' }).session.archived_round, undefined);
});

test('shared artifact cleanup, generation conflict and replay preserve other changes', async (t) => {
  const cmds = [[process.execPath, '-e', 'require("fs").appendFileSync(".frontbuild/gates","A")']];
  const a = project(t, { panels: ['P1'], final_gate_cmds: cmds });
  const artifact_dir = a.p('.frontbuild/shared');
  fs.writeFileSync(a.p('s.png'), samples[0]);
  evidence(a, [shot('s', 's.png')]);
  function start(id) {
    const base = { ...a.base, change_id: id };
    const { session: state } = session({ ...base, action: 'start', panels: ['P1'] });
    return { ...a, base, state };
  }
  async function review(ctx, round_index) {
    fs.writeFileSync(path.join(changeDir(ctx.state), 'spec-delta.md'), ctx.base.change_id);
    return auditP1(ctx, { round_index, artifact_dir, enable_pruning: false });
  }
  const stale = start('stale');
  const bReport = await review(stale, 1);
  await review(a, 1);
  const projectShots = path.join(artifact_dir, 'frontbuild-shots', sha256Hex(a.root).slice(0, 8));
  const unowned = path.join(projectShots, 'example/r1/user.txt');
  fs.writeFileSync(unowned, 'keep');
  await finish({
    ...a.base, action: 'spot_verify', screen_ids: ['s'], artifact_dir,
    capture_cmd: [process.execPath, '-e',
      'const fs=require("fs"),p=require("path"),d=process.env.FRONTBUILD_ROUND_DIR;for(const [src,dst] of [["s.png","s.png"],["manifest.json","evidence_manifest.json"]])fs.writeFileSync(p.join(d,dst),fs.readFileSync(src))', '--'],
  });
  const spotDir = path.join(path.dirname(unowned), 'spot-verify');
  assert.ok(fs.existsSync(path.join(spotDir, 'spot_manifest.json')));
  assert.equal(session({ ...a.base, action: 'status' }).next_action, 'archive');
  const last = await review(a, 2);
  const shotDir = path.join(projectShots, 'example/r2');
  assert.deepEqual(readJson(path.join(shotDir, 'artifact_manifest.json')), {
    project_root: a.root, change_id: 'example', run_id: last.run_id, round: 2, files: [{ path: 's.png', sha256: sha256Hex(samples[0]) }],
  });
  const archive = { ...a.base, action: 'archive', user_decision: 'approve' };
  const oldDir = a.p('.frontbuild/old');
  const remove = fs.rmSync;
  let first;
  try {
    fs.rmSync = (p, options) => {
      if (p === oldDir && fs.existsSync(p)) throw Object.assign(new Error('busy'), { code: 'EPERM' });
      return remove(p, options);
    };
    first = await finish({ ...archive, remaining_roadmap_md: 'Later' });
  } finally {
    fs.rmSync = remove;
  }
  assert.equal(session({ ...a.base, action: 'status' }).session.archived_round, 2);
  const pending = path.join(first.baseline_dir, 'cleanup_pending.json');
  assert.ok(fs.existsSync(pending));
  assert.deepEqual((await finish(archive)).receipt, first.receipt);
  assert.equal(fs.existsSync(pending), false);
  assert.equal(fs.existsSync(path.join(changeDir(a.state), 'archived_baseline', 'cleanup_pending.json')), false);
  assert.equal(fs.existsSync(oldDir), false);
  const receiptFile = path.join(first.baseline_dir, 'publish_receipt.json');
  const firstReceipt = readJson(receiptFile);
  assert.deepEqual(first.receipt, firstReceipt);
  assert.deepEqual(firstReceipt.final_gate.cmds, cmds);
  assert.ok(Number.isFinite(Date.parse(firstReceipt.final_gate.passed_at)));
  assert.equal(firstReceipt.parent_generation, 0);
  assert.equal(firstReceipt.generation, 1);
  assert.deepEqual(firstReceipt.evidence, { s: sha256Hex(samples[0]) });
  assert.deepEqual(firstReceipt.artifacts, [{ path: path.join(shotDir, 's.png'), sha256: sha256Hex(samples[0]) }]);
  assert.ok(fs.existsSync(unowned));
  assert.equal(fs.existsSync(spotDir), false);
  assert.equal(fs.existsSync(path.join(path.dirname(unowned), 's.png')), false);
  for (const file of [bReport.report_path, bReport.artifact_path]) {
    const links = [...fs.readFileSync(file, 'utf8').matchAll(/!\[.*?\]\(<(.*?)>\)/g)];
    assert.ok(links.length);
    for (const [, link] of links) {
      assert.equal(path.isAbsolute(link), false);
      assert.equal(path.resolve(path.dirname(file), link), path.join(projectShots, 'stale/r1/s.png'));
      assert.ok(fs.existsSync(path.resolve(path.dirname(file), link)));
    }
  }
  await assert.rejects(finish({ ...stale.base, action: 'archive', user_decision: 'approve' }), /generation/i);
  const b = start('next');
  const legacySession = path.join(changeDir(b.state), 'session.json');
  const legacyState = readJson(legacySession);
  delete legacyState.parent_generation;
  writeJsonAtomic(legacySession, legacyState);
  fs.writeFileSync(b.p('s.png'), samples[1]);
  await review(b, 1);
  const second = await finish({ ...b.base, action: 'archive', user_decision: 'approve' });
  assert.equal(second.receipt.parent_generation, 1);
  assert.equal(readJson(legacySession).parent_generation, 1);
  assert.equal(second.receipt.generation, 2);
  assert.equal(fs.readFileSync(path.join(first.baseline_dir, 'remaining_roadmap.md'), 'utf8'), 'Later');
  const replay = await finish(archive);
  const publishedSha = (result) => sha256Hex(fs.readFileSync(path.join(result.baseline_dir, result.manifest.screens[0].path)));
  assert.equal(publishedSha(second), sha256Hex(samples[1]));
  assert.equal(publishedSha(replay), sha256Hex(samples[0]));
  assert.deepEqual(replay.receipt, firstReceipt);
  assert.deepEqual(readJson(receiptFile), second.receipt);
  assert.equal(fs.readFileSync(a.p('.frontbuild/gates'), 'utf8'), 'A');
  await assert.rejects(finish({ ...archive, final_round_dir: a.round(1) }), /already archived/i);
});

test('archive completes cleanup with namespaced copy filter paths', async (t) => {
  const ctx = project(t, { panels: ['P1'] });
  fs.writeFileSync(ctx.p('s.png'), samples[0]);
  evidence(ctx, [shot('s', 's.png')]);
  await auditP1(ctx);
  fs.writeFileSync(path.join(changeDir(ctx.state), 'spec-delta.md'), 'Done');

  const copy = fs.cpSync;
  let sawNamespaced = false;
  try {
    fs.cpSync = (src, dest, opts) => {
      if (!opts?.filter) return copy(src, dest, opts);
      return copy(src, dest, { ...opts, filter: (s, d) => {
        const source = path.toNamespacedPath(s);
        if (source.startsWith('\\\\?\\')) sawNamespaced = true;
        return opts.filter(source, path.toNamespacedPath(d));
      } });
    };
    const result = await finish({ ...ctx.base, action: 'archive', user_decision: 'approve' });
    if (process.platform === 'win32') assert.ok(sawNamespaced);
    assert.equal(fs.existsSync(path.join(result.baseline_dir, 'cleanup_pending.json')), false);
    const snapshot = path.join(changeDir(ctx.state), 'archived_baseline');
    assert.deepEqual(readJson(path.join(snapshot, 'publish_receipt.json')), result.receipt);
    assert.equal(fs.existsSync(path.join(snapshot, 'cleanup_pending.json')), false);
  } finally {
    fs.cpSync = copy;
  }
});

test('concurrent archive runs gates once and excludes a recapture of the archived round', async (t) => {
  const gate = 'const fs=require("fs");fs.appendFileSync(".frontbuild/count","1");' +
    'const id=setInterval(()=>{if(fs.existsSync(".frontbuild/continue"))clearInterval(id)},20);setTimeout(()=>clearInterval(id),4000).unref()';
  const ctx = project(t, { panels: ['P1'], final_gate_cmds: [[process.execPath, '-e', gate]] });
  fs.writeFileSync(ctx.p('s.png'), samples[0]);
  evidence(ctx, [shot('s', 's.png')]);
  await auditP1(ctx);
  fs.writeFileSync(path.join(changeDir(ctx.state), 'spec-delta.md'), 'Done');
  const archive = { ...ctx.base, action: 'archive', user_decision: 'approve' };
  const stateFile = path.join(ctx.round(1), 'round_state.json');
  const frozen = fs.readFileSync(stateFile);
  const pending = Promise.all([finish(archive), finish(archive)]);
  const deadline = Date.now() + 4000;
  while (!fs.existsSync(ctx.p('.frontbuild/count')) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(fs.existsSync(ctx.p('.frontbuild/count')));
  const recapture = assert.rejects(capture({ ...ctx.base, manifest_path: 'manifest.json' }), /already archived/);
  fs.writeFileSync(ctx.p('.frontbuild/continue'), '');
  const [first, second] = await pending;
  await recapture;
  assert.deepEqual(fs.readFileSync(stateFile), frozen);
  assert.deepEqual(first.receipt, second.receipt);
  assert.equal(fs.readFileSync(ctx.p('.frontbuild/count'), 'utf8'), '1');
});

test('capture rejects a committed archive without changing the session; resume heals the checkpoint', async (t) => {
  const ctx = project(t, { panels: ['P1'] });
  fs.writeFileSync(ctx.p('s.png'), samples[0]);
  evidence(ctx, [shot('s', 's.png')]);
  await auditP1(ctx);
  fs.writeFileSync(path.join(changeDir(ctx.state), 'spec-delta.md'), 'Done');
  const stateFile = path.join(changeDir(ctx.state), 'session.json');
  const rename = fs.renameSync;
  const failedSave = t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest === stateFile) throw new Error('injected session save failure');
    return rename(src, dest);
  });
  syncBuiltinESMExports();
  try {
    const archive = { ...ctx.base, action: 'archive', user_decision: 'approve' };
    const committed = await finish(archive);
    assert.equal(committed.next_action, 'stop');
    assert.deepEqual(committed.cleanup_pending, ['session_save_pending']);
    assert.deepEqual((await finish(archive)).receipt, committed.receipt);
    const status = session({ ...ctx.base, action: 'status' });
    assert.equal(status.session.archived_round, 1);
    assert.deepEqual(status.cleanup_pending, ['session_save_pending']);
  } finally {
    failedSave.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readJson(stateFile).archived_round, undefined);
  const roundFile = path.join(ctx.round(1), 'round_state.json');
  const before = fs.readFileSync(roundFile);
  await assert.rejects(capture({ ...ctx.base, manifest_path: 'manifest.json' }), /already archived at round 1/i);
  assert.equal(readJson(stateFile).archived_round, undefined);
  assert.deepEqual(fs.readFileSync(roundFile), before);
  assert.equal(session({ ...ctx.base, action: 'start', mode: 'resume' }).phase, 'archived');
  assert.equal(readJson(stateFile).archived_round, 1);
});

test('capture accepts a shared screenshot path and rejects duplicate content at distinct paths', async (t) => {
  const ctx = project(t, { panels: ['P2'] });
  fs.writeFileSync(ctx.p('s.png'), samples[0]);
  fs.writeFileSync(ctx.p('other.png'), samples[0]);
  evidence(ctx, [shot('a', 's.png'), shot('b', 'other.png')]);
  const input = { ...ctx.base, manifest_path: 'manifest.json' };
  await assert.rejects(capture(input), /duplicate_groups/);
  evidence(ctx, [shot('a', 's.png'), shot('b', 's.png')]);
  const result = await capture(input);
  const state = readJson(path.join(ctx.round(1), 'round_state.json'));
  t.after(() => fs.rmSync(state.neutral_dir, { recursive: true, force: true }));
  assert.equal(result.run_id, state.run_id);
  assert.deepEqual(state.screen_hashes, { a: sha256Hex(samples[0]), b: sha256Hex(samples[0]) });
});

test('archive binds the visual charter and specialist evidence across final gates', async (t) => {
  const gate = 'const fs=require("fs");const target=fs.readFileSync(".frontbuild/target","utf8");fs.appendFileSync(target," ")';
  const ctx = project(t, { panels: ['P1'], final_gate_cmds: [[process.execPath, '-e', gate]] });
  fs.writeFileSync(ctx.p('s.png'), samples[0]);
  fs.writeFileSync(ctx.p('probe.png'), samples[1]);
  writeJsonAtomic(ctx.p('lifecycle.json'), { probes: [{ shot: 'probe.png' }] });
  evidence(ctx, [shot('a', 's.png')], { lifecycle_report: 'lifecycle.json' });
  await auditP1(ctx);
  fs.writeFileSync(path.join(changeDir(ctx.state), 'spec-delta.md'), 'Done');
  const archive = { ...ctx.base, action: 'archive', user_decision: 'approve' };
  const design = { ...ctx.base, change_id: 'new-design' };
  session({ ...design, action: 'start', mode: 'anchor' });
  await anchor({ ...design, action: 'freeze', style_anchor_md: 'Warm editorial surfaces.\n' });
  await assert.rejects(finish(archive), /Style anchor changed since capture/);
  await anchor({ ...design, action: 'freeze', style_anchor_md: charter });
  const report = readJson(path.join(ctx.round(1), 'evidence_manifest.json')).lifecycle_report;
  const png = path.join(path.dirname(report), readJson(report).probes[0].shot);
  for (const file of [report, png]) {
    fs.writeFileSync(ctx.p('.frontbuild/target'), file);
    const before = fs.readFileSync(file);
    await assert.rejects(finish(archive), /Final gate changed audited evidence/);
    fs.writeFileSync(file, before);
  }
  assert.equal(fs.existsSync(ctx.p('.frontbuild/baseline/publish_receipt.json')), false);
});

test('finalize and archive reject edits to captured evidence, including specialist sidecars', async (t) => {
  const ctx = project(t, { panels: ['P1'] });
  fs.writeFileSync(ctx.p('home.png'), samples[0]);
  for (const image of ['life', 'motion', 'flow']) fs.writeFileSync(ctx.p(image + '.png'), samples[1]);
  writeJsonAtomic(ctx.p('life.json'), { probes: [{ shot: 'life.png' }] });
  writeJsonAtomic(ctx.p('motion.json'), { probes: [{ filmstrip: 'motion.png' }] });
  writeJsonAtomic(ctx.p('flow.json'), { flows: [{ shots: ['flow.png'] }] });
  evidence(ctx, [shot('home', 'home.png')], {
    lifecycle_report: 'life.json', motion_report: 'motion.json', flows_report: 'flow.json',
    filmstrips: ['motion.png'], flow_shots: ['flow.png'],
  });
  const file = path.join(ctx.round(1), 'evidence_manifest.json');
  const review = (args) => {
    if (args.step === 'finalize') {
      const manifest = readJson(file);
      writeJsonAtomic(file, { ...manifest, screens: manifest.screens.map((s) => ({ ...s, theme: 'dark' })) });
      assert.throws(() => judge(args), /evidence digest mismatch/);
      writeJsonAtomic(file, manifest);
    }
    return judge(args);
  };
  await auditP1(ctx, {}, { review });
  const manifest = readJson(file);
  const state = readJson(path.join(ctx.round(1), 'round_state.json'));
  assert.match(state.evidence_digest, /^[0-9a-f]{64}$/);
  const archive = { ...ctx.base, action: 'archive', user_decision: 'approve' };
  for (const target of [manifest.lifecycle_report, manifest.motion_report, manifest.flows_report,
    ...manifest.filmstrips, ...manifest.flow_shots,
    path.resolve(path.dirname(manifest.lifecycle_report), readJson(manifest.lifecycle_report).probes[0].shot)]) {
    const original = fs.readFileSync(target);
    fs.appendFileSync(target, ' ');
    await assert.rejects(finish(archive), /evidence digest mismatch/);
    fs.writeFileSync(target, original);
  }
  manifest.screens[0].theme = 'dark';
  writeJsonAtomic(file, manifest);
  await assert.rejects(finish(archive), /evidence digest mismatch/);
});

test('legacy evidence requires an explicit legacy format and clears only eligible blocker codes', (t) => {
  const ctx = project(t);
  const dir = ctx.round(1);
  const spot = path.join(dir, 'spot-verify');
  fs.mkdirSync(spot, { recursive: true });
  const screen = shot('modal', path.join(dir, 'before.png'));
  const manifest = { schema_version: '2.0', tier: 'legacy', generated_at: 'today', screens: [screen] };
  const file = (name) => path.join(dir, name + '.json');
  fs.writeFileSync(screen.path, samples[0]);
  const after = path.join(spot, 'after.png');
  fs.writeFileSync(after, samples[1]);
  writeJsonAtomic(file('verdict_cache'), { screen_hashes: { modal: sha256Hex(samples[0]) } });
  writeJsonAtomic(file('evidence_manifest'), manifest);
  const card = { global_average: 8, product_p0: 0, fixture_p0: 0, unknown_p0: 0, screens: [screen],
    blocker_reasons: ['已記錄的阻擋原因'], blockers: [{ code: 'capture_error', subject: 'modal' }] };
  writeJsonAtomic(file('scorecard'), card);
  const receipt = { round_index: 1, screens: { modal: { path: after, sha256: sha256Hex(samples[1]),
    before_sha256: sha256Hex(samples[0]), sanity: { state_ready: true, capture_error: 'timeout' } } } };
  const verify = () => auditedEvidence(dir, ctx.root);
  writeJsonAtomic(file('spot-verify/verified'), receipt);
  assert.throws(verify, /Unresolved blocker: capture_error/);
  delete receipt.screens.modal.sanity.capture_error;
  writeJsonAtomic(file('spot-verify/verified'), receipt);
  assert.equal(verify().expected.modal, sha256Hex(samples[1]));
  for (const code of ['p2_blocked', 'removed_screens', 'missing_probe_evidence']) {
    writeJsonAtomic(file('scorecard'), { ...card, blockers: [{ code, subject: 'modal' }] });
    assert.throws(verify, new RegExp('Unresolved blocker: ' + code));
  }
  writeJsonAtomic(file('scorecard'), card);
  for (const flags of [{ tier: 'tier0' }, { run_id: 'modern' }]) {
    writeJsonAtomic(file('evidence_manifest'), { ...manifest, ...flags });
    assert.throws(verify, /round_state.json/);
  }
});

test('a stopped pre-upgrade round archives with bound screen hashes and explicit approval', async (t) => {
  const ctx = project(t, { panels: ['P1'], auto: true, max_rounds: 1 });
  fs.writeFileSync(ctx.p('s.png'), samples[0]);
  evidence(ctx, [shot('s', 's.png')]);
  const result = await auditP1(ctx, {}, { screenVerdict: (id) => ({ ...verdict(id), d1_restraint: 1 }) });
  assert.equal(result.next_action, 'stop');
  const assertClosed = async (phase) => {
    for (const scope of [ctx.base, { project_root: ctx.root }]) {
      await assert.rejects(anchor({ ...scope, action: 'brief', brief: 'new product' }), new RegExp(phase));
      await assert.rejects(anchor({ ...scope, action: 'freeze', style_anchor_md: 'Changed charter.' }), new RegExp(phase));
    }
    assert.equal(fs.readFileSync(ctx.p('.frontbuild/baseline/style_anchor.md'), 'utf8'), charter);
    assert.ok(!fs.existsSync(ctx.p('PRODUCT.md')));
  };
  await assertClosed('stopped');
  fs.writeFileSync(path.join(changeDir(ctx.state), 'spec-delta.md'), 'Completed review');
  const archive = { ...ctx.base, action: 'archive' };
  await assert.rejects(finish(archive), /user_decision.*approve/);
  const approved = { ...archive, user_decision: 'approve' };
  const file = path.join(ctx.round(1), 'round_state.json');
  const state = readJson(file);
  assert.equal(state.evidence_schema, 2);
  delete state.evidence_digest;
  writeJsonAtomic(file, state);
  await assert.rejects(finish(approved), /digest mismatch/);
  delete state.evidence_schema;
  delete state.original_screen_hashes;
  writeJsonAtomic(file, { ...state, screen_hashes: {} });
  await assert.rejects(finish(approved), /screen hashes/);
  writeJsonAtomic(file, state);
  const png = state.manifest.screens[0].path;
  fs.writeFileSync(png, samples[1]);
  await assert.rejects(finish(approved), /PNG differs from audit/);
  fs.writeFileSync(png, samples[0]);
  assert.equal((await finish(approved)).next_action, 'stop');
  await assertClosed('archived');
});

test('projects sharing an artifact directory isolate identical change IDs and require the staged manifest', async (t) => {
  const a = project(t, { panels: ['P1'] }), b = project(t, { panels: ['P1'] });
  const artifact_dir = a.p('artifacts');
  const reports = [];
  for (const [ctx, bytes] of [[b, samples[1]], [a, samples[0]]]) {
    fs.writeFileSync(ctx.p('s.png'), bytes);
    evidence(ctx, [shot('s', 's.png')]);
    fs.writeFileSync(path.join(changeDir(ctx.state), 'spec-delta.md'), 'Done');
    reports.push((await auditP1(ctx, { artifact_dir })).artifact_path);
  }
  assert.notEqual(reports[0], reports[1]);
  await auditP1(a, { round_index: 2, artifact_dir, enable_pruning: false });
  const shots = (ctx, round) => path.join(artifact_dir, 'frontbuild-shots', sha256Hex(ctx.root).slice(0, 8), 'example', round);
  const manifest = path.join(shots(a, 'r2'), 'artifact_manifest.json');
  const original = readJson(manifest);
  const state = readJson(path.join(a.round(2), 'round_state.json'));
  assert.equal(state.run_id, original.run_id);
  assert.equal(state.artifact_dir, artifact_dir);
  assert.ok(state.generated_paths.includes(path.relative(a.root, manifest).split(path.sep).join('/')));
  fs.unlinkSync(manifest);
  const archive = { ...a.base, action: 'archive', user_decision: 'approve' };
  await assert.rejects(finish(archive), /artifact_manifest/);
  writeJsonAtomic(manifest, { ...original, run_id: 'previous-run' });
  await assert.rejects(finish(archive), /run_id mismatch/);
  writeJsonAtomic(manifest, { ...original, project_root: b.root });
  await assert.rejects(finish(archive), /ownership mismatch/);
  writeJsonAtomic(manifest, original);
  fs.writeFileSync(path.join(artifact_dir, 'user.ts'), 'source');
  await assert.rejects(finish(archive), /Workspace changed since capture/);
  fs.unlinkSync(path.join(artifact_dir, 'user.ts'));
  await finish(archive);
  assert.equal(fs.existsSync(shots(a, 'r1')), false);
  assert.deepEqual(fs.readFileSync(path.join(shots(b, 'r1'), 's.png')), samples[1]);
  await finish({ ...b.base, action: 'archive', user_decision: 'approve' });
});

test('legacy imports advance the publish generation and invalidate earlier sessions', async (t) => {
  const ctx = project(t);
  fs.writeFileSync(ctx.p('charter.md'), charter);
  fs.mkdirSync(ctx.p('legacy'));
  fs.writeFileSync(ctx.p('legacy/s.png'), samples[0]);
  for (let n = 1; n <= 2; n++) {
    const result = session({ ...ctx.base, action: 'import_legacy', style_anchor_path: 'charter.md', shots_dir: 'legacy' });
    assert.deepEqual(readJson(path.join(result.baseline_dir, 'publish_receipt.json')), {
      generation: n, parent_generation: n - 1, change_id: 'legacy-import', run_id: null, final_round: 0,
      final_gate: null, evidence: { s: sha256Hex(samples[0]) }, artifacts: [],
    });
  }
  await assert.rejects(finish({ ...ctx.base, action: 'archive', user_decision: 'approve' }), /generation/i);
});

test('superseded round requires permission and a latest audit without P0 or blockers', async (t) => {
  const ctx = project(t, { panels: ['P1'] });
  fs.writeFileSync(ctx.p('s.png'), samples[0]);
  evidence(ctx, [shot('s', 's.png')]);
  fs.writeFileSync(path.join(changeDir(ctx.state), 'spec-delta.md'), 'Done');
  await auditP1(ctx);
  await auditP1(ctx, { round_index: 2, enable_pruning: false });
  const archive = { ...ctx.base, action: 'archive', user_decision: 'approve', final_round_dir: ctx.round(1) };
  const file = path.join(ctx.round(2), 'scorecard.json');
  const card = readJson(file);
  writeJsonAtomic(file, { ...card, product_p0: 1 });
  await assert.rejects(finish(archive), /latest|superseded/i);
  await assert.rejects(finish({ ...archive, allow_superseded: true }), /P0/);
  writeJsonAtomic(file, { ...card, blocker_reasons: ['unresolved'] });
  await assert.rejects(finish({ ...archive, allow_superseded: true }), /blockers/);
  writeJsonAtomic(file, card);
  assert.equal((await finish({ ...archive, allow_superseded: true })).receipt.final_round, 1);
});

test('resume adopts the requested locale once and backfills only unlabeled pending tasks', (t) => {
  const ctx = project(t);
  const sessionFile = path.join(changeDir(ctx.state), 'session.json');
  const stored = readJson(sessionFile);
  delete stored.locale;
  writeJsonAtomic(sessionFile, stored);
  const checkpoint = path.join(ctx.round(1), 'round_state.json');
  const round = {
    step: 'beat1',
    run_id: 'legacy-round',
    pending_tasks: [{ kind: 'p2_blind', payload: { slice_id: 'one' } }, { kind: 'p3', output_language: 'ja' }],
  };
  writeJsonAtomic(checkpoint, round);

  assert.equal(session({ ...ctx.base, action: 'status' }).session.locale, 'en');
  assert.equal(readJson(sessionFile).locale, undefined);
  const resume = { ...ctx.base, action: 'start', mode: 'resume' };
  const resumed = session({ ...resume, locale: 'zh-CN' });
  assert.equal(resumed.session.locale, 'zh-CN');
  assert.equal(readJson(sessionFile).locale, 'zh-CN');
  const role = (name) => path.resolve('skills/frontbuild/roles', name);
  const rubric = (name) => path.resolve('skills/frontbuild/rubrics', name);
  const expected = [
    { kind: 'p2_blind', payload: { slice_id: 'one' }, output_language: 'zh-CN', role_path: role('p2_micro.md'),
      common_path: role('_common.md'), rubric_paths: ['micro/blind-web-design-guidelines.md', 'micro/blind-break-ui.md'].map(rubric) },
    { kind: 'p3', output_language: 'ja', role_path: role('p3_lifecycle.md'), common_path: role('_common.md'),
      rubric_paths: ['lifecycle/accessibility-engineering.md', 'lifecycle/state-machine.md', 'lifecycle/better-accessibility/overview.md'].map(rubric) },
  ];
  assert.deepEqual(resumed.tasks, expected);
  assert.deepEqual(readJson(checkpoint), { ...round, pending_tasks: expected });
  assert.deepEqual(session({ ...resume, locale: 'en' }), resumed);
  assert.equal(readJson(sessionFile).locale, 'zh-CN');
});

test('replaying beat1 after resume fills missing task languages without writing the cached receipt', async (t) => {
  const ctx = project(t, { panels: ['P2'], locale: 'zh-CN' });
  fs.writeFileSync(ctx.p('a.png'), samples[0]);
  fs.writeFileSync(ctx.p('b.png'), samples[1]);
  evidence(ctx, [shot('a', 'a.png'), { ...shot('b', 'b.png'), domain: 'editor' }]);
  const cap = await capture({ ...ctx.base, manifest_path: 'manifest.json', max_per_slice: 1 });
  const checkpoint = path.join(ctx.round(1), 'round_state.json');
  const { neutral_dir } = readJson(checkpoint);
  t.after(() => fs.rmSync(neutral_dir, { recursive: true, force: true }));
  const beat = {
    ...ctx.base, step: 'beat1', run_id: cap.run_id,
    p2: cap.tasks.map(({ payload, rubric_paths }) => ({
      slice_id: payload.slice_id,
      screen_verdicts: payload.screens.map(({ screen_id }) => ({ screen_id, status: 'pass', micro_score: 10, summary: '通过' })),
      defects: [],
      rubrics_loaded: rubric_paths,
    })),
  };
  judge(beat);
  const round = readJson(checkpoint);
  for (const tasks of [round.pending_tasks, round.receipt.response.tasks]) {
    delete tasks[0].output_language;
    tasks[1].output_language = 'ja';
  }
  writeJsonAtomic(checkpoint, round);
  const resumed = session({ ...ctx.base, action: 'start', mode: 'resume' });
  const before = fs.readFileSync(checkpoint);
  const replay = judge(beat);
  assert.deepEqual(replay, { ...round.receipt.response, tasks: resumed.tasks });
  assert.deepEqual(replay.tasks.map((task) => task.output_language), ['zh-CN', 'ja']);
  assert.deepEqual(fs.readFileSync(checkpoint), before);
});

test('anchor protects pre-existing dirty PRODUCT and DESIGN before publishing any files', async (t) => {
  const ctx = project(t);
  execFileSync('git', ['-C', ctx.root, 'init', '-q']);
  for (const f of ['PRODUCT.md', 'DESIGN.md']) fs.writeFileSync(ctx.p(f), 'existing edits');
  const base = { ...ctx.base, change_id: 'protected' };
  session({ ...base, action: 'start' });
  // A newer session has a clean snapshot while the selected session still protects both files.
  for (const f of ['PRODUCT.md', 'DESIGN.md']) fs.unlinkSync(ctx.p(f));
  session({ ...base, change_id: 'newer', action: 'start' });
  for (const f of ['PRODUCT.md', 'DESIGN.md']) fs.writeFileSync(ctx.p(f), 'existing edits');
  await assert.rejects(
    anchor({ ...base, action: 'brief', brief: 'replacement' }),
    /Protected dirty document/,
  );
  await assert.rejects(
    anchor({ ...base, action: 'freeze', design_md: 'replacement', style_anchor_md: charter }),
    /Protected dirty document/,
  );
  for (const f of ['PRODUCT.md', 'DESIGN.md'])
    assert.equal(fs.readFileSync(ctx.p(f), 'utf8'), 'existing edits');
  assert.equal(fs.existsSync(ctx.p('.frontbuild/baseline/style_anchor.md')), false);
});

test('archive requires a finished hash-bound audit and protects untouched non-Git files after final gates', async (t) => {
  const ctx = project(t, {
    final_gate_cmds: [[process.execPath, '-e', 'require("fs").writeFileSync("outside.txt","clobbered")']],
  });
  fs.writeFileSync(ctx.p('s.png'), samples[0]);
  fs.writeFileSync(ctx.p('outside.txt'), 'pre-existing');
  evidence(ctx, [shot('s', 's.png')]);
  const archive = { ...ctx.base, action: 'archive', user_decision: 'approve' };
  fs.mkdirSync(ctx.round(1), { recursive: true });
  fs.writeFileSync(path.join(changeDir(ctx.state), 'spec-delta.md'), 'Reviewed');
  await assert.rejects(finish(archive), /scorecard/);
  await auditP1(ctx);
  const file = (name) => path.join(ctx.round(1), name + '.json');
  const cache = readJson(file('verdict_cache'));
  fs.unlinkSync(file('verdict_cache'));
  await assert.rejects(finish(archive), /verdict_cache/);
  writeJsonAtomic(file('verdict_cache'), cache);
  const state = readJson(file('round_state'));
  writeJsonAtomic(file('round_state'), { ...state, step: 'trace' });
  await assert.rejects(finish(archive), /completed audit/);
  writeJsonAtomic(file('round_state'), state);
  fs.unlinkSync(file('round_state'));
  await assert.rejects(finish(archive), /round_state.json/);
  writeJsonAtomic(file('round_state'), state);
  const card = readJson(file('scorecard'));
  for (const key of ['product_p0', 'fixture_p0', 'unknown_p0']) {
    writeJsonAtomic(file('scorecard'), { ...card, [key]: 1 });
    await assert.rejects(finish(archive), /unresolved P0/);
  }
  writeJsonAtomic(file('scorecard'), card);
  fs.writeFileSync(state.manifest.screens[0].path, samples[1]);
  await assert.rejects(finish(archive), /differs from audit/);
  fs.writeFileSync(state.manifest.screens[0].path, samples[0]);
  await assert.rejects(finish({ ...archive, run_final_gate: true }), /Final gate modified workspace/);
  assert.equal(fs.existsSync(ctx.p('.frontbuild/baseline/spec.md')), false);
});

test('greenfield brief, design search, lint-before-freeze and resumable session', async (t) => {
  const { base, p } = project(t);
  assert.equal(session({ ...base, action: 'status' }).next_action, 'anchor');
  await anchor({ ...base, action: 'brief', brief: { users: 'editors', tasks: ['publish'] } });
  assert.match(fs.readFileSync(p('PRODUCT.md'), 'utf8'), /editors/);
  const design = await anchor({
    ...base,
    action: 'design_search',
    query: 'serif heading',
    domain: 'typography',
  });
  assert.ok(design.result.results.length);
  await assert.rejects(
    anchor({ ...base, action: 'freeze', style_anchor_md: 'src/editor.ts', design_md: 'bad' }),
    /Invalid style/,
  );
  assert.equal(fs.existsSync(p('DESIGN.md')), false);
  await anchor({ ...base, action: 'freeze', style_anchor_md: charter, design_md: 'Editorial direction' });
  assert.equal(fs.readFileSync(p('.frontbuild/baseline/style_anchor.md'), 'utf8'), charter);
  assert.equal(session({ ...base, action: 'start', mode: 'resume' }).next_action, 'capture');
});
test('end-to-end blind audit validates receipts, coverage, frozen trace, scoped facts, carries cache and archives', async (t) => {
  const ctx = project(t, { panels: ['P1', 'P2', 'P3'], auto: true }),
    { p, base } = ctx;
  await anchor({ ...base, action: 'freeze', style_anchor_md: charter });
  // A valid tEXt chunk immediately before IEND.
  const metadata = Buffer.from('0000000f74455874436f6d6d656e74007072697661746540ec4767', 'hex');
  const tagged = Buffer.concat([samples[0].subarray(0, -12), metadata, samples[0].subarray(-12)]);
  fs.writeFileSync(p('s.png'), tagged);
  const sid = 'Private-screen',
    s = shot(sid, 's.png');
  s.mapped_lifecycle_probes = ['modal'];
  const telemetry = { viewport: '2x1', dpr: 2, fonts_ready: true, state_ready: true,
    layout_shift: 0.01, overflow_px: 0, contrast_samples: [4.5] };
  s.sanity = { ...telemetry, internal_score: 10, has_private_design: true, notes: sid };
  writeJsonAtomic(p('probe.json'), { probes: [{ probe_id: 'modal', mapped_screens: [sid] }] });
  evidence(ctx, [s], { lifecycle_report: 'probe.json' });
  const first = await capture({ ...base, manifest_path: 'manifest.json' }),
    scope = { ...base, run_id: first.run_id };
  const blind = first.tasks.find((t) => t.kind === 'p2_blind'),
    probe = first.tasks.find((t) => t.kind === 'p3');
  const rubricNames = (task) => task.rubric_paths.map((p) => path.relative('skills/frontbuild/rubrics', p).split(path.sep).join('/'));
  assert.deepEqual(rubricNames(blind), ['micro/blind-web-design-guidelines.md', 'micro/blind-break-ui.md']);
  for (const task of first.tasks) assert.equal(task.common_path, path.resolve('skills/frontbuild/roles/_common.md'));
  assert.equal(JSON.stringify(blind).includes(sid), false);
  assert.equal(JSON.stringify(blind).includes(ctx.root), false);
  assert.ok(!JSON.stringify(blind.schema).includes('"$ref"'));
  assert.equal(blind.payload.screens[0].screen_id, 'screen-1');
  assert.deepEqual(blind.payload.screens[0].sanity, telemetry);
  assert.deepEqual(fs.readFileSync(blind.payload.screens[0].image), samples[0]);
  assert.deepEqual(fs.readFileSync(p('s.png')), tagged);
  const neutral = path.dirname(blind.payload.screens[0].image);
  t.after(() => fs.rmSync(neutral, { recursive: true, force: true }));
  const ids = ['screen-1'],
    slice_id = blind.payload.slice_id;
  const defects = ['fixture', 'false_positive', 'product'].map((kind, i) => ({
    defect_id: 'D' + i,
    severity: 'P2',
    screen_ids: ids,
    zone: 'header',
    summary: kind + ' observation proposal.md 8.25 / 10 user requested',
    visual_evidence: 'clipped',
    rule_tag: 'spacing',
  }));
  const phase = {
    slice_id,
    screen_verdicts: [{ screen_id: ids[0], micro_score: 10, status: 'pass', summary: 'clean' }],
    defects,
    rubrics_loaded: blind.rubric_paths,
  };
  const life = {
    dimension_score: 10,
    probe_results: [
      {
        probe_id: 'modal',
        status: 'PASS',
        mapped_screens: [sid],
        score: 10,
        notes: 'private probe narrative 8/10',
      },
    ],
    issues: [],
    rubrics_loaded: probe.rubric_paths,
  };
  const beat = { ...scope, step: 'beat1', p2: [phase], p3: life };
  assert.throws(() => judge({ ...beat, p2: [{ ...phase, rubrics_loaded: ['web-design-guidelines.md', 'break-ui.md'] }] }), /receipt/);
  assert.throws(
    () =>
      judge({
        ...beat,
        p2: [{ ...phase, screen_verdicts: [{ ...phase.screen_verdicts[0], screen_id: sid }] }],
      }),
    /coverage/,
  );
  const tasks = judge(beat).tasks;
  assert.deepEqual(rubricNames(tasks[0]), ['micro/web-design-guidelines.md', 'micro/break-ui.md']);
  assert.equal(tasks[0].payload.defects[0].screen_ids[0], sid);
  const traced = tasks[0].payload.defects.map(({ visual_evidence, ...d }, i) => ({
    ...d,
    origin: ['fixture', 'false_positive', 'product'][i],
    file_line: 'src/card.ts:8',
    fix_hint: 'inspected',
  }));
  const trace = { ...scope, step: 'trace', evidence_key: tasks[0].payload.evidence_key, p2_traced: [{ slice_id, traced_defects: traced }] };
  const bad = structuredClone(trace);
  bad.p2_traced[0].traced_defects[1].fix_hint = '';
  assert.throws(() => judge(bad), /false_positive/);
  bad.p2_traced[0].traced_defects[0].severity = 'P0';
  assert.throws(() => judge(bad), /Frozen/);
  fs.writeFileSync(p('change.txt'), 'source moved');
  const rebound = judge(trace);
  assert.equal(rebound.next_action, 'beat1');
  assert.deepEqual(rebound.tasks, first.tasks);
  assert.deepEqual(session({ ...base, action: 'start', mode: 'resume' }).tasks, first.tasks);
  fs.unlinkSync(p('change.txt'));
  const reboundKey = judge(beat).evidence_key;
  assert.throws(() => judge(trace), /Stale trace evidence_key/);
  trace.evidence_key = reboundKey;
  const visual = judge(trace).tasks[0];
  assert.deepEqual(rubricNames(visual), ['visual/blind-craft-floor.md', 'visual/blind-polish.md', 'visual/blind-interface-review.md']);
  assert.throws(() => judge({ ...scope, step: 'finalize', p1_slices: [{
    slice_id, screens: [verdict(ids[0])], cross_screen_notes: [], rubrics_loaded: ['craft-floor.md', 'polish.md', 'interface-review.md'],
  }] }), /receipt/);
  assert.equal(visual.payload.style_anchor, charter);
  assert.match(JSON.stringify(visual.payload.facts), /product observation/);
  assert.doesNotMatch(
    JSON.stringify(visual.payload.facts),
    /proposal|8\.25|user requested|private probe narrative|notes/,
  );
  assert.deepEqual(
    visual.payload.facts.find((f) => f.probe_id === 'modal'),
    { probe_id: 'modal', status: 'PASS', screen_ids: ['screen-1'] },
  );
  assert.doesNotMatch(
    JSON.stringify(visual.payload),
    /Private-screen|fixture observation|false_positive observation|src\/card|file_line/,
  );
  const card = judge({
    ...scope,
    step: 'finalize',
    p1_slices: [
      { slice_id, screens: [verdict(ids[0])], cross_screen_notes: [], rubrics_loaded: visual.rubric_paths },
    ],
    calibration: {
      adjustments: [{ screen_id: 'screen-1', delta: 0, reason: 'consistent' }],
      cross_shell_findings: [],
      parity_summary: 'consistent',
    },
  });
  assert.equal(card.next_action, 'archive');
  assert.equal(card.scorecard.screens[0].screen_id, sid);
  assert.equal(card.scorecard.false_positive_count, 1);
  assert.match(fs.readFileSync(card.audit_path, 'utf8'), /Dismissed False Positives/);
  assert.equal(fs.existsSync(neutral), false);
  assert.ok(fs.existsSync(card.artifact_path));
  const nextCapture = {
    ...base,
    round_index: 2,
    declared_screens: [sid],
    changed_files: [],
    fixture_lanes: {
      parallel: [{ panels: ['P1', 'P2'], cmd: [process.execPath, '-e', 'process.exit(99)'] }],
      serial: [],
    },
  };
  const previousFile = path.join(ctx.round(1), 'round_state.json');
  const previous = readJson(previousFile);
  const probeFile = previous.manifest.lifecycle_report;
  const savedProbe = fs.readFileSync(probeFile);
  fs.appendFileSync(probeFile, ' ');
  await assert.rejects(capture(nextCapture), /99/);
  fs.writeFileSync(probeFile, savedProbe);
  const { evidence_digest, ...missingDigest } = previous;
  writeJsonAtomic(previousFile, missingDigest);
  await assert.rejects(capture(nextCapture), /99/);
  const cacheFile = path.join(ctx.round(1), 'verdict_cache.json');
  const cache = readJson(cacheFile);
  const { run_id: cacheRun, ...anonymousCache } = cache;
  const { run_id: roundRun, ...anonymousRound } = missingDigest;
  writeJsonAtomic(cacheFile, anonymousCache);
  for (const digest of [undefined, 'incorrect']) {
    writeJsonAtomic(previousFile, { ...anonymousRound, evidence_digest: digest });
    await assert.rejects(capture(nextCapture), /99/);
  }
  writeJsonAtomic(cacheFile, cache);
  writeJsonAtomic(previousFile, previous);
  const second = await capture(nextCapture);
  assert.deepEqual(second.tasks, []);
  const r2 = { ...base, round_index: 2, run_id: second.run_id };
  const secondBeat = judge({ ...r2, step: 'beat1', p2: [] });
  judge({ ...r2, step: 'trace', evidence_key: secondBeat.evidence_key, p2_traced: [] });
  const final = judge({ ...r2, step: 'finalize', p1_slices: [] });
  assert.equal(final.scorecard.screens[0].carried_forward, true);
  // Current changes invalidate probe reuse even for a previously pruned screen.
  await assert.rejects(
    capture({
      ...base,
      round_index: 3,
      changed_files: ['fixtures/custom.ts'],
      declared_screens: [sid, 'new'],
      manifest_path: 'manifest.json',
    }),
    /Missing retained/,
  );
  evidence(ctx, [s]);
  await assert.rejects(
    capture({
      ...base,
      round_index: 3,
      changed_files: ['fixtures/custom.ts'],
      manifest_path: 'manifest.json',
    }),
    /Missing P3/,
  );
  evidence(ctx, [s], { lifecycle_report: 'probe.json' });
  fs.writeFileSync(path.join(changeDir(ctx.state), 'spec-delta.md'), 'Reviewed');
  const archived = await finish({ ...base, action: 'archive', run_final_gate: true });
  assert.ok(fs.existsSync(path.join(archived.baseline_dir, 'spec.md')));
  assert.equal(fs.existsSync(ctx.round(1)), false);
});
test('a non-Git fix gate verifies actual owned diffs and checkpoints complete gates', async (t) => {
  const { base, p, round } = project(t, { fast_gate_cmds: [[process.execPath, '-e', 'require("fs").appendFileSync(".frontbuild/fast-count","x")']] });
  fs.writeFileSync(p('existing'), 'before');
  const prepare = { ...base, action: 'prepare', wave_b: [{ worker_id: 'A', owned_files: ['existing'] }] };
  await assert.rejects(
    fixGate({ ...prepare, wave_a: { worker_id: 'B', owned_files: ['existing'] } }),
    /Overlapping/,
  );
  await assert.rejects(
    fixGate({ ...prepare, wave_b: [{ worker_id: 'C', owned_files: ['theme.css'] }] }),
    /shared/,
  );
  await fixGate(prepare);
  fs.writeFileSync(p('existing'), 'after');
  const result = {
    worker_id: 'A',
    status: 'done',
    files_changed: ['existing'],
    defects_addressed: [],
    spec_items_addressed: [],
    notes: 'ok',
  };
  await assert.rejects(
    fixGate({ ...base, action: 'verify', results: [{ ...result, files_changed: [] }] }),
    /disagrees/,
  );
  const verify = { ...base, action: 'verify', results: [result] };
  await fixGate(verify);
  assert.equal((await fixGate(verify)).cached, true);
  fs.writeFileSync(p('existing'), 'drift');
  const checkpoint = path.join(round(1), 'fix_checkpoint.json');
  const previous = readJson(checkpoint).binding;
  await assert.rejects(fixGate({ ...verify, results: [{ ...result, files_changed: [] }] }), /disagrees/);
  assert.equal((await fixGate(verify)).cached, false);
  assert.notEqual(readJson(checkpoint).binding, previous);
  assert.equal(fs.readFileSync(p('.frontbuild/fast-count'), 'utf8'), 'xx');
  fs.writeFileSync(p('existing'), 'another edit');
  fs.writeFileSync(p('outside'), 'unowned');
  await assert.rejects(fixGate(prepare), /Dirty protection/);
  fs.unlinkSync(p('outside'));
  const replacement = { ...prepare, wave_b: [{ worker_id: 'B', owned_files: ['next'] }] };
  assert.equal((await fixGate(replacement)).next_action, 'verify');
  assert.equal(fs.existsSync(checkpoint), false);
  fs.writeFileSync(p('next'), 'next change');
  assert.equal((await fixGate({ ...verify, results: [{ ...result, worker_id: 'B', files_changed: ['next'] }] })).cached, false);
});
test('post-fast-gate unowned edits are detected even after worker verification succeeds', async (t) => {
  const { base, p, round } = project(t, {
    fast_gate_cmds: [[process.execPath, '-e', 'require("fs").writeFileSync("outside","changed")']],
  });
  await fixGate({ ...base, action: 'prepare', wave_b: [{ worker_id: 'A', owned_files: ['owned'] }] });
  fs.writeFileSync(p('owned'), 'done');
  await assert.rejects(
    fixGate({
      ...base,
      action: 'verify',
      results: [
        {
          worker_id: 'A',
          status: 'done',
          files_changed: ['owned'],
          defects_addressed: [],
          spec_items_addressed: [],
          notes: '',
        },
      ],
    }),
    /Dirty protection/,
  );
  assert.equal(fs.existsSync(path.join(round(1), 'fix_checkpoint.json')), false);
});
test('spot verification rejects a new manifest pointing to stale pixels and preserves before images', async (t) => {
  const ctx = project(t),
    { p, base } = ctx;
  fs.writeFileSync(p('s.png'), samples[0]);
  fs.mkdirSync(p('raw'));
  fs.writeFileSync(p('raw/source.ts'), 'export const ready = false;');
  fs.writeFileSync(p('raw/unlisted.ts'), 'original');
  evidence(ctx, [{ ...shot('ready', 's.png'), source_paths: ['raw/source.ts'], sanity: { state_ready: false } }]);
  await auditP1(ctx, { artifact_dir: 'reports' });
  await assert.rejects(finish({ ...base, action: 'archive', user_decision: 'approve' }), /Unresolved blocker/);
  const rawManifest = readJson(p('manifest.json'));
  rawManifest.screens[0].path = '../s.png';
  writeJsonAtomic(p('raw/after.json'), rawManifest);
  fs.utimesSync(p('s.png'), new Date(0), new Date(0));
  const update =
    'const fs=require("fs"),file="raw/after.json",m=JSON.parse(fs.readFileSync(file));m.run_id=require("crypto").randomUUID();fs.writeFileSync(file,JSON.stringify(m));';
  const args = {
    ...base,
    action: 'spot_verify',
    screen_ids: ['ready'],
    before_manifest: 'manifest.json',
    after_manifest: 'raw/after.json',
    artifact_dir: 'reports',
  };
  const cmd = (code) => [process.execPath, '-e', code, '--'];
  await assert.rejects(finish({ ...args, capture_cmd: cmd(update) }), /refresh after PNG/);
  await assert.rejects(finish({ ...args, capture_cmd: cmd(update +
    'm.screens=[];fs.writeFileSync(file,JSON.stringify(m));') }), /Missing after screen: ready/);
  writeJsonAtomic(p('raw/after.json'), rawManifest);
  await finish({ ...args, capture_cmd: cmd(update + 'fs.writeFileSync("s.png",fs.readFileSync("s.png"));') });
  await assert.rejects(finish({ ...base, action: 'archive', user_decision: 'approve' }), /state_not_ready/);
  const spot = {
    ...args,
    capture_cmd: cmd(
      update + 'fs.writeFileSync("s.png",Buffer.from("' + samples[1].toString('base64') + '","base64"));' +
      'const dir=require("crypto").createHash("sha256").update(JSON.stringify([m.run_id])).digest("hex");' +
      'fs.mkdirSync(dir);fs.copyFileSync("s.png",dir+"/extra.png");fs.writeFileSync(dir+"/capture.log","done");' +
      'm.screens[0].sanity={state_ready:true};' +
      'm.screens=[m.screens[0],{...m.screens[0],screen_id:"extra",path:"../"+dir+"/extra.png"}];' +
      'fs.mkdirSync("probes",{recursive:true});fs.copyFileSync("s.png","probes/modal.png");' +
      'fs.writeFileSync("probes/lifecycle.json",JSON.stringify({probes:[],shot:"modal.png"}));' +
      'm.lifecycle_report="../probes/lifecycle.json";' +
      'fs.writeFileSync(file,JSON.stringify(m));fs.copyFileSync(file,dir+"/evidence_manifest.json");',
    ),
  };
  const firstSpot = [...spot.capture_cmd];
  firstSpot[2] += 'fs.writeFileSync("raw/source.ts","edited during spot capture");';
  const final = await finish({ ...spot, capture_cmd: firstSpot });
  assert.deepEqual(fs.readFileSync(final.pairs[0].before), samples[0]);
  assert.deepEqual(fs.readFileSync(final.pairs[0].after), samples[1]);
  assert.match(fs.readFileSync(final.report_path, 'utf8'), /Before/);
  const receipt = readJson(path.join(ctx.round(1), 'spot-verify/verified.json'));
  assert.equal(receipt.round_index, 1);
  assert.equal(receipt.screens.ready.sha256, sha256Hex(samples[1]));
  assert.deepEqual(Object.keys(receipt.screens), ['ready']);
  assert.deepEqual(receipt.screens.ready.sanity, { state_ready: true });
  assert.ok(Number.isFinite(Date.parse(receipt.verified_at)));
  fs.writeFileSync(receipt.screens.ready.path, samples[0]);
  await assert.rejects(finish({ ...base, action: 'archive', user_decision: 'approve' }), /Invalid spot verification receipt/);
  fs.writeFileSync(receipt.screens.ready.path, samples[1]);
  fs.writeFileSync(path.join(changeDir(ctx.state), 'spec-delta.md'), 'Reviewed');
  await assert.rejects(finish({ ...base, action: 'archive', user_decision: 'approve' }), /Workspace changed since capture/);
  fs.writeFileSync(p('raw/source.ts'), 'export const ready = false;');
  await assert.rejects(finish({ ...base, action: 'archive', user_decision: 'approve' }), /workspace changed since spot.verif/i);
  fs.writeFileSync(p('s.png'), samples[0]);
  await finish({ ...spot, capture_cmd: cmd(spot.capture_cmd[2] + 'fs.writeFileSync("raw/unlisted.ts","edited");') });
  await assert.rejects(finish({ ...base, action: 'archive', user_decision: 'approve' }), /Workspace changed since capture/);
  fs.writeFileSync(p('raw/unlisted.ts'), 'original');
  fs.writeFileSync(p('s.png'), samples[0]);
  const artifactRound = p(path.join('reports/frontbuild-shots', sha256Hex(ctx.root).slice(0, 8), 'example/r1'));
  const judgeManifest = path.join(artifactRound, 'artifact_manifest.json');
  const savedManifest = fs.readFileSync(judgeManifest);
  fs.unlinkSync(judgeManifest);
  await finish(spot);
  const rawDir = sha256Hex(JSON.stringify([readJson(p('raw/after.json')).run_id]));
  const generated = readJson(path.join(ctx.round(1), 'round_state.json')).generated_paths;
  assert.ok(generated.includes(rawDir + '/evidence_manifest.json'));
  assert.ok(generated.includes(rawDir + '/extra.png'));
  assert.ok(generated.includes(rawDir + '/capture.log'));
  assert.ok(generated.includes('probes/lifecycle.json'));
  assert.ok(generated.includes('probes/modal.png'));
  assert.ok(!generated.includes('raw/source.ts'));
  assert.ok(!generated.includes('raw/unlisted.ts'));
  assert.ok(fs.existsSync(path.join(artifactRound, 'spot-verify/spot_manifest.json')));
  assert.equal(fs.existsSync(judgeManifest), false);
  await assert.rejects(finish({ ...base, action: 'archive', user_decision: 'approve' }), /Missing required artifact_manifest/);
  fs.writeFileSync(judgeManifest, savedManifest);
  fs.writeFileSync(p('s.png'), samples[0]);
  await assert.rejects(finish({ ...base, action: 'archive', user_decision: 'approve' }), /workspace changed since spot.verif/i);
  fs.writeFileSync(p('s.png'), samples[1]);
  const archived = await finish({ ...base, action: 'archive', user_decision: 'approve' });
  const published = readJson(path.join(archived.baseline_dir, 'evidence_manifest.json')).screens[0];
  assert.deepEqual(fs.readFileSync(path.join(archived.baseline_dir, published.path)), samples[1]);
  await assert.rejects(finish({ ...args, screen_ids: ['x;bad'] }), /Invalid screen/);
});
test('spot verification checks one original probe PNG for two screens but rejects duplicates at distinct paths', async (t) => {
  const ctx = project(t);
  const ids = ['dialog', 'dialog-focus'];
  fs.writeFileSync(ctx.p('probe.png'), samples[0]);
  evidence(ctx, ids.map((id) => shot(id, 'probe.png')));
  fs.writeFileSync(ctx.p('spot.cjs'), `
    const fs = require('fs'), path = require('path'), dir = process.env.FRONTBUILD_ROUND_DIR;
    const manifest = JSON.parse(fs.readFileSync('manifest.json'));
    for (const s of manifest.screens) {
      if (process.argv.includes('distinct')) s.path = s.screen_id + '.png';
      fs.writeFileSync(path.join(dir, s.path), fs.readFileSync('probe.png'));
    }
    fs.writeFileSync(path.join(dir, 'evidence_manifest.json'), JSON.stringify(manifest));
  `);
  const args = { ...ctx.base, action: 'spot_verify', screen_ids: ids, before_manifest: 'manifest.json' };
  const run = (mode) => finish({ ...args, capture_cmd: [process.execPath, 'spot.cjs', mode] });
  assert.deepEqual((await run('shared')).pairs.map((p) => p.screen_id), ids);
  await assert.rejects(run('distinct'), /duplicate_groups.*after-1/);
});

test('fixture commands preserve quoted spaces, enforce only-ID grammar and order the two lanes', async (t) => {
  const ctx = project(t, { panels: ['P2'] }),
    { p, base } = ctx;
  await anchor({ ...base, action: 'freeze', style_anchor_md: charter });
  fs.writeFileSync(p('s.png'), samples[0]);
  evidence(ctx, [shot('s', 's.png')]);
  assert.throws(
    () => formatLaneCommands(['capture {only_flag}'], ['P2'], ctx.root, true, ['bad id'], []),
    /Invalid screen/,
  );
  assert.deepEqual(
    formatLaneCommands([['cap', 'some path', '{only_flag}']], ['P2'], ctx.root, true, ['s'], []),
    [['cap', 'some path', '--only', 's']],
  );
  const script = p('lane helper.cjs');
  fs.writeFileSync(
    script,
    'const fs=require("fs"),p=require("path"); if(process.argv[2]!==process.env.FRONTBUILD_ROUND_DIR || process.argv[3]!=="two  spaces")process.exit(6);fs.writeFileSync(p.join(process.argv[2],process.argv[4]),"ok");',
  );
  const parallel = [
    '"' + process.execPath + '" "' + script + '" "{round_dir}" "two  spaces" first',
    [process.execPath, script, '{round_dir}', 'two  spaces', 'second'],
  ];
  const serial = [
    [
      process.execPath,
      '-e',
      'const fs=require("fs"),path=require("path");for(const n of ["first","second"])fs.accessSync(path.join(process.env.FRONTBUILD_ROUND_DIR,n));for(const f of ["manifest.json","s.png"])fs.writeFileSync(f,fs.readFileSync(f))',
    ],
  ];
  const cap = await capture({
    ...base,
    manifest_path: 'manifest.json',
    fixture_lanes: { parallel, serial },
    max_concurrency: 9,
  });
  const nothing = [process.execPath, '-e', 'process.exit(0)'];
  const retry = { ...base, round_index: 1, manifest_path: 'manifest.json' };
  await assert.rejects(
    capture({ ...retry, fixture_lanes: { parallel: [nothing], serial: [] } }),
    /refresh manifest/,
  );
  const refreshManifest = [
    process.execPath,
    '-e',
    'const fs=require("fs"),m=JSON.parse(fs.readFileSync("manifest.json"));m.run_id=require("crypto").randomUUID();fs.writeFileSync("manifest.json",JSON.stringify(m))',
  ];
  await assert.rejects(
    capture({ ...retry, fixture_lanes: { parallel: [], serial: [refreshManifest] } }),
    /refresh PNG/,
  );
  const neutral = path.dirname(cap.tasks[0].payload.screens[0].image);
  t.after(() => fs.rmSync(neutral, { recursive: true, force: true }));
});

test('spot verification collects both Playwright lanes in the same round directory', async (t) => {
  const ids = ['home', 'editor'];
  const parallel = ids.map((id) => ({ supports_only: true, cmd: [process.execPath, 'lane.mjs', id] }));
  const ctx = project(t, { panels: ['P2'], fixture_lanes: { parallel, serial: [] } });
  for (const name of ['playwright_adapter', 'static_capture', '_shared_harness'])
    fs.copyFileSync('skills/frontbuild/templates/fixtures/' + name + '.template.mjs', ctx.p(name + '.mjs'));
  fs.writeFileSync(ctx.p('lane.mjs'), `
    import fs from 'node:fs';
    import path from 'node:path';
    import Reporter, { frontbuildScreenshot } from './playwright_adapter.mjs';
    const id = process.argv[2];
    const outDir = path.resolve('playwright-output');
    const probe = path.join(outDir, 'probe.json');
    const reporter = new Reporter({ outDir, extraReports: id === 'home' ? { lifecycle_report: probe } : {} });
    reporter.onBegin({ workers: 1 });
    if (id === 'home') {
      fs.copyFileSync(id + '.png', path.join(outDir, 'probe.png'));
      fs.writeFileSync(probe, JSON.stringify({ probes: [], shot: 'probe.png' }));
    }
    await frontbuildScreenshot({
      evaluate: async (_fn, args) => args ? {} : true,
      screenshot: async ({ path }) => fs.writeFileSync(path, fs.readFileSync(id + '.png')),
    }, { screen_id: id }, { testId: id, outDir });
    reporter.onEnd({ status: 'passed' });
    const published = process.env.FRONTBUILD_MANIFEST_PATH;
    const manifest = JSON.parse(fs.readFileSync(published));
    manifest.fixture_paths = ['lane.mjs', id + '.ts'];
    fs.writeFileSync(published, JSON.stringify(manifest));
  `);
  ids.forEach((id, i) => fs.writeFileSync(ctx.p(id + '.png'), samples[i]));
  evidence(ctx, ids.map((id) => shot(id, id + '.png')));
  await auditP1(ctx, { fixture_lanes: { parallel: [], serial: [] } });
  const result = await finish({ ...ctx.base, action: 'spot_verify', screen_ids: ids, before_manifest: 'manifest.json' });
  assert.deepEqual(result.pairs.map((p) => p.screen_id), ids);
  result.pairs.forEach((p, i) => assert.deepEqual(fs.readFileSync(p.after), samples[i]));
  const dir = path.dirname(result.pairs[0].after);
  assert.deepEqual(readJson(path.join(dir, 'evidence_manifest.json')).fixture_paths, ['lane.mjs', 'home.ts', 'editor.ts']);
  const generated = readJson(path.join(ctx.round(1), 'round_state.json')).generated_paths;
  const generatedFile = (file) => assert.ok(generated.includes(path.relative(ctx.root, file).split(path.sep).join('/')), file);
  for (const [i, id] of ids.entries()) {
    const publication = path.join(dir, 'lane-' + i + '.manifest.json');
    const lane = readJson(publication);
    assert.equal(lane.screens[0].screen_id, id);
    generatedFile(publication);
    generatedFile(ctx.p(path.join('playwright-output', sha256Hex(JSON.stringify([lane.run_id])), 'evidence_manifest.json')));
    generatedFile(lane.screens[0].path);
  }
  generatedFile(ctx.p('playwright-output/probe.json'));
  generatedFile(ctx.p('playwright-output/probe.png'));
  fs.writeFileSync(path.join(changeDir(ctx.state), 'spec-delta.md'), 'Verified both screens');
  assert.equal((await finish({ ...ctx.base, action: 'archive', user_decision: 'approve' })).next_action, 'stop');
});

test('bundled launcher drives concept seeds and visual picker with screenshot fallback', async (t) => {
  const { base, p } = project(t),
    win = process.platform === 'win32';
  const stub = p(win ? 'test-engine.cmd' : 'test-engine'),
    impl = p('test-engine.cjs');
  fs.writeFileSync(
    impl,
    [
      'const fs=require("node:fs"),path=require("node:path"),[cmd,...args]=process.argv.slice(2);',
      'if(cmd==="concept-seed")console.log(args.join(" "));',
      'else if(cmd==="shot"){const out=args[args.indexOf("--out")+1];fs.mkdirSync(out,{recursive:true});fs.writeFileSync(path.join(out,"desktop.png"),Buffer.from(' +
        JSON.stringify(samples[0].toString('base64')) +
        ',"base64"));}',
      'else if(cmd==="serve-question"){if(fs.existsSync("force-fallback"))process.exit(Number(fs.readFileSync("force-fallback")));if(args[0]==="--start")console.log("URL http://localhost:9876 KEY pick");else if(args.join(" ")==="--wait --key pick"){if(!fs.existsSync("poll")){fs.writeFileSync("poll","");process.exit(3)}console.log("ANSWER "+JSON.stringify({optionId:fs.existsSync("reroll")?"reroll":"option-a"}))}else process.exit(1)}',
      'else process.exit(1);',
    ].join('\n'),
  );
  fs.writeFileSync(
    stub,
    win
      ? '@echo off\r\n"' + process.execPath + '" "%~dp0test-engine.cjs" %*\r\n'
      : '#!/bin/sh\nexec node "$(dirname "$0")/test-engine.cjs" "$@"\n',
    { mode: 0o755 },
  );
  const prior = process.env.IMPECCABLE_BIN;
  process.env.IMPECCABLE_BIN = stub;
  t.after(() => {
    if (prior === undefined) delete process.env.IMPECCABLE_BIN;
    else process.env.IMPECCABLE_BIN = prior;
  });
  const concept = await anchor({ ...base, action: 'concept_seed', mode: 'operate' });
  assert.match(concept.concept, /--mode operate --scope direction/);
  fs.mkdirSync(p('mock options'));
  fs.writeFileSync(p('mock options/option A.html'), '<main>A</main>');
  writeJsonAtomic(p('picker.json'), {});
  const picker = { ...base, action: 'visual_picker', mocks_dir: 'mock options', payload_path: 'picker.json' };
  const opened = await anchor({ ...picker, wait: true });
  assert.equal(opened.url, 'http://localhost:9876');
  assert.equal(fs.existsSync(p('poll')), false);
  const live = await anchor({ ...base, action: 'visual_picker', key: opened.key });
  assert.deepEqual(live.answer, { optionId: 'option-a' });
  assert.equal(live.key, 'pick');
  assert.equal(live.url, 'http://localhost:9876');
  const started = await anchor({ ...picker, wait: false });
  assert.equal(started.next_action, 'visual_picker');
  fs.writeFileSync(p('reroll'), '');
  assert.equal((await anchor({ ...base, action: 'visual_picker', key: started.key })).reroll_requested, true);
  assert.equal(live.screenshots.length, 1);
  for (const code of [4,5]) {
    await anchor({ ...picker, wait: false });
    fs.writeFileSync(p('force-fallback'), String(code));
    const resumed = await anchor({...base,action:'visual_picker',key:started.key});
    assert.equal(resumed.key,started.key);
    assert.equal(resumed.picker,'carousel');
    assert.match(resumed.errors.join(), new RegExp('Picker exit ' + code));
    assert.deepEqual(resumed.screenshots,started.screenshots);
    fs.unlinkSync(p('force-fallback'));
  }
  fs.writeFileSync(p('force-fallback'), '4');
  const fallback = await anchor(picker);
  assert.equal(fallback.picker, 'carousel');
  assert.deepEqual(fs.readFileSync(fallback.screenshots[0]), samples[0]);
  await assert.rejects(anchor({ ...base, action: 'freeze', style_anchor_md: charter }), /answer/);
  const answered = await anchor({ ...base, action: 'visual_picker', key: fallback.key, answer: { optionId: 'A' } });
  assert.equal(answered.next_action, 'freeze');
  await anchor({ ...base, action: 'freeze', style_anchor_md: charter });
});

test('multiple visual slices can request calibration and replay the completed response', async (t) => {
  const ctx = project(t, { panels: ['P1'], mode: 'audit' });
  await anchor({ ...ctx.base, action: 'freeze', style_anchor_md: charter });
  fs.writeFileSync(ctx.p('a.png'), samples[0]);
  fs.writeFileSync(ctx.p('b.png'), samples[1]);
  evidence(ctx, [shot('a', 'a.png'), { ...shot('b', 'b.png'), domain: 'editor' }]);
  const cap = await capture({ ...ctx.base, manifest_path: 'manifest.json', max_per_slice: 1 });
  const scope = { ...ctx.base, run_id: cap.run_id };
  const beat = judge({ ...scope, step: 'beat1' });
  const result = judge({ ...scope, step: 'trace', evidence_key: beat.evidence_key, p2_traced: [] });
  assert.equal(result.tasks.length, 2);
  const resumed = session({ ...ctx.base, action: 'start', mode: 'resume' });
  assert.deepEqual(resumed.tasks, result.tasks);
  const final = {
    ...scope,
    step: 'finalize',
    calibrate: true,
    p1_slices: result.tasks.map((t) => ({
      slice_id: t.payload.slice_id,
      screens: t.payload.screens.map((s) => verdict(s.screen_id)),
      rubrics_loaded: t.rubric_paths,
      cross_screen_notes: [],
    })),
  };
  const calibration = judge(final).tasks;
  assert.equal(calibration[0].kind, 'p1_calibration');
  assert.equal(calibration[0].role_path, path.resolve('skills/frontbuild/roles/p1_calibration.md'));
  assert.equal(calibration[0].common_path, path.resolve('skills/frontbuild/roles/_common.md'));
  assert.deepEqual(session({ ...ctx.base, action: 'start', mode: 'resume' }).tasks, calibration);
  const adjusted = {
    ...final,
    calibration: {
      adjustments: [{ screen_id: 'screen-1', delta: -1, reason: 'parity' }],
      cross_shell_findings: [],
      parity_summary: 'paired',
    },
  };
  fs.writeFileSync(ctx.p('source.ts'), 'edited after capture');
  delete adjusted.p1_slices;
  const complete = judge(adjusted);
  assert.equal(complete.scorecard.stop_gate_passed, true);
  assert.equal(complete.next_action, 'stop');
  assert.deepEqual(judge(adjusted), complete);
  const state = readJson(path.join(ctx.round(1), 'round_state.json'));
  const cache = readJson(path.join(ctx.round(1), 'verdict_cache.json'));
  assert.equal(cache.capture_workspace_sha, state.capture_workspace_sha);
  assert.equal(cache.head, state.capture_head);
  assert.equal(cache.reusable, false);
  assert.deepEqual(complete.pruning_plan.pruned_screens, []);
  await assertCaptureRejected(ctx, { round_index: 2 }, /stopped/);
});

test('a second polish round reviews every screen after the workspace changed during review', async (t) => {
  const ctx = project(t, { panels: ['P1'] });
  fs.writeFileSync(ctx.p('a.png'), samples[0]);
  evidence(ctx, [shot('a', 'a.png')]);
  const first = await auditP1(ctx, {}, {
    review(input) {
      if (input.step === 'finalize') fs.writeFileSync(ctx.p('source.ts'), 'edited after capture');
      return judge(input);
    },
  });
  assert.equal(first.next_action, 'await_user_decision');
  const retry = await capture({ ...ctx.base, round_index: 2, changed_files: [], manifest_path: 'manifest.json' });
  const state = readJson(path.join(ctx.round(2), 'round_state.json'));
  t.after(() => fs.rmSync(state.neutral_dir, { recursive: true, force: true }));
  assert.deepEqual(state.cached_ids, []);
  assert.ok(retry.run_id);
  assert.notEqual(retry.run_id, first.run_id);
});

test('a fresh modal screenshot clears an Esc blocker only after the matching probe reruns PASS', async (t) => {
  const staticLane = `
    const fs = require('fs'), path = require('path'), dir = process.env.FRONTBUILD_ROUND_DIR;
    const mode = fs.readFileSync('.frontbuild/spot-mode', 'utf8');
    const manifest = JSON.parse(fs.readFileSync('manifest.json'));
    fs.writeFileSync(path.join(dir, 'modal.png'), fs.readFileSync('modal.png'));
    for (const s of manifest.screens) s.sanity = { state_ready: true };
    if (mode === 'unready') manifest.screens[0].sanity.state_ready = false;
    if (mode === 'extra-error') manifest.screens[1].sanity.capture_error = 'overlay timeout';
    if (mode === 'missing-sanity') for (const screen of manifest.screens) delete screen.sanity;
    if (mode === 'partial-sanity') for (const screen of manifest.screens) screen.sanity = { fonts_ready: true };
    if (mode === 'screenshot') delete manifest.lifecycle_report;
    else manifest.lifecycle_report = mode === 'stale' ? path.resolve('.frontbuild/stale.json') : 'probe.json';
    fs.writeFileSync(path.join(dir, 'evidence_manifest.json'), JSON.stringify(manifest));
  `;
  const probeLane = `
    const fs = require('fs'), path = require('path'), dir = process.env.FRONTBUILD_ROUND_DIR;
    const mode = fs.readFileSync('.frontbuild/spot-mode', 'utf8');
    if (mode === 'screenshot' || mode === 'stale') process.exit(0);
    const row = { probe_id: mode === 'other' ? 'tab' : 'esc', status: mode === 'fail' ? 'FAIL' : mode === 'untested' ? 'UNTESTED' : 'PASS', shot: 'fresh.png' };
    const probes = [row];
    const next = { 'new-blocker': 'BLOCKER', 'new-untested': 'UNTESTED', 'new-fail': 'FAIL', recover: 'PASS' }[mode];
    if (next) probes.push({ probe_id: 'new', status: next });
    fs.copyFileSync('fresh.png', path.join(dir, 'fresh.png'));
    fs.writeFileSync(path.join(dir, 'probe.json'), JSON.stringify({ probes }));
  `;
  const ctx = project(t, { panels: ['P1'], fixture_lanes: { parallel: [], serial: [
    { panels: ['P1'], supports_only: true, cmd: [process.execPath, 'static.cjs'] },
    { panels: ['P3'], cmd: [process.execPath, 'probe.cjs'] },
  ] } });
  fs.writeFileSync(ctx.p('static.cjs'), staticLane);
  fs.writeFileSync(ctx.p('probe.cjs'), probeLane);
  fs.writeFileSync(ctx.p('modal.png'), samples[0]);
  fs.writeFileSync(ctx.p('fresh.png'), samples[1]);
  writeJsonAtomic(ctx.p('probe.json'), { probes: [{ probe_id: 'esc', status: 'BLOCKER', shot: 'modal.png' },
    { probe_id: 'keep', status: 'PASS', shot: 'modal.png' }] });
  evidence(ctx, [{ ...shot('modal', 'modal.png'), mapped_lifecycle_probes: ['esc'] }, shot('secondary', 'modal.png')], { lifecycle_report: 'probe.json' });
  await anchor({ ...ctx.base, action: 'freeze', style_anchor_md: charter });
  const first = await capture({ ...ctx.base, enabled_panels: ['P3'], manifest_path: 'manifest.json',
    fixture_lanes: { parallel: [], serial: [] } });
  const result = judge({ ...ctx.base, step: 'beat1', run_id: first.run_id, p3: {
    dimension_score: 6, rubrics_loaded: first.tasks[0].rubric_paths, issues: [],
    probe_results: [{ probe_id: 'esc', status: 'BLOCKER', score: 6, mapped_screens: ['modal'], notes: 'Esc failed' },
      { probe_id: 'keep', status: 'PASS', score: 10, mapped_screens: ['secondary'], notes: 'OK' }],
  } });
  assert.deepEqual(result.scorecard.blockers, [{ code: 'panel_blocker', panel: 'P3', subject: 'esc' }]);
  fs.writeFileSync(path.join(changeDir(ctx.state), 'spec-delta.md'), 'Verified dialog');
  writeJsonAtomic(ctx.p('.frontbuild/stale.json'), { probes: [{ probe_id: 'esc', status: 'PASS' }] });
  fs.utimesSync(ctx.p('.frontbuild/stale.json'), new Date(0), new Date(0));
  const archive = { ...ctx.base, action: 'archive', user_decision: 'approve' };
  for (const mode of ['screenshot', 'stale', 'other', 'pass', 'untested', 'pass', 'fail', 'pass']) {
    fs.writeFileSync(ctx.p('.frontbuild/spot-mode'), mode);
    const spot = await finish({ ...ctx.base, action: 'spot_verify', screen_ids: ['modal'] });
    const report = fs.readFileSync(spot.report_path, 'utf8');
    assert.match(report, /All selected screens refreshed · ✅ Yes/);
    assert.ok(report.includes('Blockers confirmed cleared · ' + (mode === 'pass' ? 1 : 0)));
    if (mode !== 'pass') await assert.rejects(finish(archive), /panel_blocker esc/);
  }
  const receipt = readJson(path.join(ctx.round(1), 'spot-verify/verified.json'));
  assert.ok(receipt.probes.some((p) => p.panel === 'P3' && p.id === 'esc' && p.status === 'PASS'));
  const spot = async (mode, screen_ids = ['modal']) => {
    fs.writeFileSync(ctx.p('.frontbuild/spot-mode'), mode);
    await finish({ ...ctx.base, action: 'spot_verify', screen_ids });
  };
  await spot('unready');
  await assert.rejects(finish(archive), /state_not_ready modal/);
  await spot('missing-sanity');
  await assert.rejects(finish(archive), /state_not_ready modal/);
  await spot('extra-error');
  await assert.rejects(finish(archive), /capture_error secondary/);
  await spot('partial-sanity', ['secondary']);
  await assert.rejects(finish(archive), /capture_error secondary/);
  await spot('new-blocker', ['modal', 'secondary']);
  await assert.rejects(finish(archive), /panel_blocker new/);
  for (const [mode, status] of [['new-untested', 'UNTESTED'], ['new-fail', 'FAIL']]) {
    await spot(mode);
    const latest = readJson(path.join(ctx.round(1), 'spot-verify/verified.json'));
    assert.equal(latest.probes.find((p) => p.panel === 'P3' && p.id === 'new')?.status, status);
    await assert.rejects(finish(archive), /panel_blocker new/);
  }
  await spot('recover');
  const current = readJson(path.join(ctx.round(1), 'spot-verify/verified.json'));
  const frozen = readJson(current.probe_reports.P3.path).lifecycle_report;
  const bytes = fs.readFileSync(frozen);
  fs.appendFileSync(frozen, ' ');
  await assert.rejects(finish(archive), /digest mismatch/);
  fs.writeFileSync(frozen, bytes);
  const published = await finish(archive);
  assert.equal(published.next_action, 'stop');
  const baseline = readJson(path.join(published.baseline_dir, 'evidence_manifest.json'));
  const report = path.join(published.baseline_dir, baseline.lifecycle_report);
  const rows = new Map(readJson(report).probes.map((r) => [r.probe_id, r]));
  assert.equal(rows.get('new').status, 'PASS');
  assert.equal(rows.get('esc').status, 'PASS');
  assert.deepEqual(fs.readFileSync(path.resolve(path.dirname(report), rows.get('esc').shot)), samples[1]);
  assert.deepEqual(fs.readFileSync(path.resolve(path.dirname(report), rows.get('keep').shot)), samples[0]);
});

test('specialist probe-only dimension runs end-to-end without style_anchor in a single judge step', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'frontbuild-p3-only-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = { project_root: root, change_id: 'lifecycle-only' };
  const spotCapture = [
    'const fs=require("fs"),p=require("path"),d=process.env.FRONTBUILD_ROUND_DIR;',
    'fs.writeFileSync(p.join(d,"modal.png"),fs.readFileSync("modal.png"));',
    'const m=JSON.parse(fs.readFileSync("manifest.json"));delete m.lifecycle_report;',
    'fs.writeFileSync(p.join(d,"evidence_manifest.json"),JSON.stringify(m));',
  ].join('');
  const started = session({
    ...base, action: 'start', mode: 'polish', panels: ['lifecycle'], auto: true, locale: 'zh-CN',
    fixture_lanes: { parallel: [], serial: [
      { panels: ['P3'], supports_only: true, cmd: [process.execPath, '-e', spotCapture, '--', '{only_flag}'] },
    ] },
  });
  assert.equal(started.next_action, 'capture');
  assert.deepEqual(started.session.panels, ['P3']);
  const p = (n) => path.join(root, n);
  fs.writeFileSync(p('modal.png'), samples[0]);
  fs.writeFileSync(p('probe.png'), samples[1]);
  writeJsonAtomic(p('p3.json'), { probes: [{ probe_id: 'dialog-esc', shot: 'probe.png' }] });
  writeJsonAtomic(p('manifest.json'), {
    schema_version: '2.0',
    generated_at: 'today',
    tier: 'tier0',
    screens: [{ ...shot('modal', 'modal.png'), mapped_lifecycle_probes: ['dialog-esc'] }],
    lifecycle_report: 'p3.json',
  });
  const cap = await capture({ ...base, manifest_path: 'manifest.json', fixture_lanes: { parallel: [], serial: [] } });
  const state = readJson(path.join(roundDir(started.session, 1), 'round_state.json'));
  t.after(() => fs.rmSync(state.neutral_dir, { recursive: true, force: true }));
  assert.equal(cap.tasks.length, 1);
  assert.equal(cap.tasks[0].kind, 'p3');
  assert.equal(cap.tasks[0].output_language, 'zh-CN');
  const judged = judge({
    ...base,
    run_id: cap.run_id,
    step: 'beat1',
    p3: {
      dimension_score: 9.8,
      probe_results: [{ probe_id: 'dialog-esc', status: 'PASS', score: 9.8, mapped_screens: ['modal'], notes: 'ok' }],
      issues: [],
      rubrics_loaded: cap.tasks[0].rubric_paths,
    },
  });
  assert.equal(judged.next_action, 'archive');
  assert.equal(judged.scorecard.global_average, 9.8);
  const report = fs.readFileSync(judged.report_path, 'utf8');
  assert.match(report, /交互与无障碍/);
  assert.match(report, /需要你决定/);
  assert.doesNotMatch(report, /Top Benchmarks|Near-Pass|Profile/);
  fs.writeFileSync(path.join(changeDir(started.session), 'spec-delta.md'), '已確認');
  await finish({ ...base, action: 'spot_verify', screen_ids: ['modal'] });
  const archived = await finish({ ...base, action: 'archive' });
  assert.equal(archived.next_action, 'stop');
  fs.unlinkSync(p('probe.png'));
  const probe = readJson(path.join(archived.baseline_dir, 'lifecycle_report.json')).probes[0];
  assert.match(probe.shot, /^shots\//);
  assert.deepEqual(fs.readFileSync(path.join(archived.baseline_dir, probe.shot)), samples[1]);
});

async function assertCaptureRejected(ctx, options, expected) {
  const files = () => {
    const result = {};
    function visit(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) visit(file);
        else result[path.relative(ctx.root, file)] = sha256Hex(fs.readFileSync(file));
      }
    }
    visit(changeDir(ctx.state));
    const receipt = ctx.p('.frontbuild/baseline/publish_receipt.json');
    if (fs.existsSync(receipt)) result.publish_receipt = fs.readFileSync(receipt);
    return result;
  };
  const before = files();
  await assert.rejects(capture({ ...ctx.base, manifest_path: 'manifest.json', ...options }), expected);
  assert.deepEqual(files(), before);
}

test('polish continuation requires a verified fix bound to the current workspace', async (t) => {
  const ctx = project(t, { panels: ['P1'] });
  fs.writeFileSync(ctx.p('s.png'), samples[0]);
  evidence(ctx, [shot('s', 's.png')]);
  const reviewed = await auditP1(ctx, {}, { screenVerdict: (id) => ({ ...verdict(id), d2_craft: 1, d1_restraint: 1 }) });
  assert.equal(reviewed.next_action, 'fix_and_continue');
  const resume = () => session({ ...ctx.base, action: 'start', mode: 'resume' });
  assert.equal(resume().phase, 'awaiting_fix');
  await assertCaptureRejected(ctx, {}, /awaiting_fix/);
  await fixGate({ ...ctx.base, action: 'prepare', wave_a: { worker_id: 'A', owned_files: ['work.txt'] } });
  assert.equal(resume().next_action, 'verify');
  await assertCaptureRejected(ctx, { round_index: 2 }, /awaiting_fix_verify/);
  fs.writeFileSync(ctx.p('work.txt'), 'worker change');
  await fixGate({ ...ctx.base, action: 'verify', results: [{ worker_id: 'A', status: 'done',
    files_changed: ['work.txt'], defects_addressed: [], spec_items_addressed: [], notes: '' }] });
  assert.equal(resume().next_action, 'capture');
  fs.appendFileSync(ctx.p('work.txt'), 'drift');
  assert.equal(resume().phase, 'awaiting_fix_verify');
  await assertCaptureRejected(ctx, {}, /awaiting_fix_verify/);
  fs.writeFileSync(ctx.p('work.txt'), 'worker change');
  const second = await capture({ ...ctx.base, manifest_path: 'manifest.json' });
  const state = readJson(path.join(ctx.round(2), 'round_state.json'));
  t.after(() => fs.rmSync(state.neutral_dir, { recursive: true, force: true }));
  assert.equal(second.round_index, 2);
});

test('resume selects the active change and persists a positive round budget', async (t) => {
  const ctx = project(t, { panels: ['P1'] });
  session({ ...ctx.base, change_id: 'another', action: 'start' });
  const resume = { ...ctx.base, action: 'start', mode: 'resume' };
  assert.throws(() => session({ ...resume, max_rounds: 1.5 }), /positive integer/);
  assert.equal(readJson(ctx.p('.frontbuild/active.json')).change_id, 'another');
  session({ ...resume, max_rounds: 1 });
  assert.equal(session({ project_root: ctx.root, action: 'status' }).session.change_id, ctx.base.change_id);
  assert.equal(readJson(path.join(changeDir(ctx.state), 'session.json')).max_rounds, 1);
  fs.writeFileSync(ctx.p('s.png'), samples[0]);
  evidence(ctx, [shot('s', 's.png')]);
  await auditP1(ctx);
  await assertCaptureRejected(ctx, { round_index: 2 }, /round limit/);
  fs.writeFileSync(path.join(changeDir(ctx.state), 'spec-delta.md'), 'Reviewed');
  await finish({ ...ctx.base, action: 'archive', user_decision: 'approve' });
  await assertCaptureRejected(ctx, {}, /archived/);
});

test('a fast gate rewriting worker-declared content fails verification', async (t) => {
  const ctx = project(t, { fast_gate_cmds: [[process.execPath, '-e', 'require("fs").writeFileSync("owned","gate")']] });
  await fixGate({ ...ctx.base, action: 'prepare', wave_a: { worker_id: 'A', owned_files: ['owned'] } });
  fs.writeFileSync(ctx.p('owned'), 'worker');
  await assert.rejects(fixGate({ ...ctx.base, action: 'verify', results: [{ worker_id: 'A', status: 'done',
    files_changed: ['owned'], defects_addressed: [], spec_items_addressed: [], notes: '' }] }), /Fast gate changed/);
  assert.equal(fs.existsSync(path.join(ctx.round(1), 'fix_checkpoint.json')), false);
});

test('capture replay skips fixtures and pointer write failures leave resumable images', async (t) => {
  const ctx = project(t, { panels: ['P2'] });
  fs.writeFileSync(ctx.p('s.png'), samples[0]);
  evidence(ctx, [shot('s', 's.png')]);
  const cmd = 'const fs=require("fs"),p=require("path"),d=process.env.FRONTBUILD_ROUND_DIR;' +
    'fs.appendFileSync(".frontbuild/count","x");' +
    'fs.writeFileSync(p.join(d,"evidence_manifest.json"),fs.readFileSync("manifest.json"));' +
    'fs.writeFileSync(p.join(d,"s.png"),fs.readFileSync("s.png"))';
  const input = { ...ctx.base, fixture_lanes: { parallel: [], serial: [[process.execPath, '-e', cmd]] } };
  const first = await capture(input);
  const dir = ctx.round(1);
  const picture = first.tasks[0].payload.screens[0].image;
  t.after(() => fs.rmSync(path.dirname(picture), { recursive: true, force: true }));
  assert.ok(fs.existsSync(path.join(dir, 'runs', first.run_id, 's.png')));
  assert.deepEqual(await capture(input), first);
  assert.equal(fs.readFileSync(ctx.p('.frontbuild/count'), 'utf8'), 'x');
  const resume = () => session({ ...ctx.base, action: 'start', mode: 'resume' });
  const manifest = path.join(dir, 'evidence_manifest.json');
  const pointers = [manifest, path.join(dir, 'round_state.json'), path.join(changeDir(ctx.state), 'session.json')];
  const before = pointers.map((file) => fs.readFileSync(file));
  for (const fail of pointers) {
    const original = fs.renameSync;
    const mock = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === fail) throw new Error('injected pointer fault');
      return original(from, to);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(capture({ ...input, enable_pruning: false }), /injected pointer fault/);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(pointers.map((file) => fs.readFileSync(file)), before);
    assert.deepEqual(resume().tasks, first.tasks);
    assert.deepEqual(fs.readFileSync(picture), samples[0]);
  }
  const remove = fs.rmdirSync;
  const mock = t.mock.method(fs, 'rmdirSync', (dir, ...args) => {
    if (dir === path.dirname(picture)) throw new Error('injected cleanup failure');
    return remove(dir, ...args);
  });
  syncBuiltinESMExports();
  let second;
  try {
    second = await capture({ ...input, enable_pruning: false });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(second.cleanup_pending, [path.dirname(picture)]);
  const restored = resume();
  assert.equal(restored.run_id, second.run_id);
  const newImage = restored.tasks[0].payload.screens[0].image;
  t.after(() => fs.rmSync(path.dirname(newImage), { recursive: true, force: true }));
  assert.deepEqual(fs.readFileSync(newImage), samples[0]);
});

test('capture replay hashes supplied gitignored manifest, screens and probe reports', async (t) => {
  const ctx = project(t, { panels: ['P2'] });
  execFileSync('git', ['init', '-q', ctx.root]);
  fs.writeFileSync(ctx.p('.gitignore'), 'outputs/\n');
  fs.mkdirSync(ctx.p('outputs'));
  const file = ctx.p('outputs/manifest.json');
  const manifest = { tier: 'tier0', schema_version: '2.0', generated_at: 'first', screens: [shot('s', 's.png')], lifecycle_report: 'probe.json' };
  writeJsonAtomic(file, manifest);
  writeJsonAtomic(ctx.p('outputs/probe.json'), { probes: [] });
  fs.writeFileSync(ctx.p('outputs/s.png'), samples[0]);
  const run = () => capture({ ...ctx.base, manifest_path: file });
  let result = await run();
  t.after(() => fs.rmSync(path.dirname(result.tasks[0].payload.screens[0].image), { recursive: true, force: true }));
  for (const update of [
    () => writeJsonAtomic(file, { ...manifest, generated_at: 'second' }),
    () => fs.writeFileSync(ctx.p('outputs/s.png'), samples[1]),
    () => writeJsonAtomic(ctx.p('outputs/probe.json'), { probes: [{ probe_id: 'added' }] }),
  ]) {
    assert.equal((await run()).run_id, result.run_id);
    update();
    const next = await run();
    assert.notEqual(next.run_id, result.run_id);
    result = next;
  }
});

test('standalone anchor preserves existing product and design documents', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frontbuild-anchor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ['PRODUCT.md', 'DESIGN.md']) fs.writeFileSync(path.join(root, name), 'existing');
  await assert.rejects(anchor({ project_root: root, action: 'brief', brief: 'replacement' }), /Protected/);
  await assert.rejects(anchor({ project_root: root, action: 'freeze', style_anchor_md: charter, design_md: 'replacement' }), /Protected/);
  for (const name of ['PRODUCT.md', 'DESIGN.md']) assert.equal(fs.readFileSync(path.join(root, name), 'utf8'), 'existing');
});

test('a stopped polish round stays closed when resume raises the round limit', async (t) => {
  const ctx = project(t, { panels: ['P1'], max_rounds: 1 });
  fs.writeFileSync(ctx.p('s.png'), samples[0]);
  evidence(ctx, [shot('s', 's.png')]);
  const reviewed = await auditP1(ctx, {}, { screenVerdict: (id) => ({ ...verdict(id), d2_craft: 1, d1_restraint: 1 }) });
  assert.equal(reviewed.next_action, 'stop');
  assert.equal(session({ ...ctx.base, action: 'start', mode: 'resume', max_rounds: 2 }).phase, 'stopped');
  await assertCaptureRejected(ctx, {}, /stopped/);
  await assertCaptureRejected(ctx, { round_index: 2 }, /stopped/);
});

test('fresh resume repairs the round index after capture exits between checkpoint and session save', async (t) => {
  const ctx = project(t, { panels: ['P1'] });
  fs.writeFileSync(ctx.p('s.png'), samples[0]);
  evidence(ctx, [shot('s', 's.png')]);
  await auditP1(ctx);
  const file = path.join(changeDir(ctx.state), 'session.json');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', [
    'import fs from "node:fs"; import {syncBuiltinESMExports} from "node:module";',
    'import {capture} from ' + JSON.stringify(new URL('../dist/workflows/capture.js', import.meta.url).href) + ';',
    'const rename=fs.renameSync;',
    'fs.renameSync=(src,dst)=>{ if(dst===' + JSON.stringify(file) + ')process.exit(71); return rename(src,dst) };',
    'syncBuiltinESMExports(); await capture(' + JSON.stringify({ ...ctx.base, round_index: 2,
      manifest_path: 'manifest.json', enabled_panels: ['P2'], enable_pruning: false }) + ');',
  ].join('\n')], { windowsHide: true, encoding: 'utf8' });
  assert.equal(child.status, 71, child.stderr);
  assert.equal(readJson(file).round_index, 1);
  const resumed = session({ ...ctx.base, action: 'start', mode: 'resume' });
  const state = readJson(path.join(ctx.round(2), 'round_state.json'));
  t.after(() => fs.rmSync(state.neutral_dir, { recursive: true, force: true }));
  assert.equal(resumed.run_id, state.run_id);
  assert.equal(readJson(file).round_index, 2);
  assert.deepEqual(readJson(path.join(ctx.round(2), 'evidence_manifest.json')), state.manifest);
  assert.deepEqual(fs.readFileSync(resumed.tasks[0].payload.screens[0].image), samples[0]);
});
