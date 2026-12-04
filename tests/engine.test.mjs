import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { crc32, deflateSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { decodePng, diffPngPair, checkPngSanity, compareRounds } from '../dist/engine/pixel-diff.js';
import {
  normalizeWeights,
  buildSemanticSlices,
  computeRoundScore,
  computePruningPlan,
  DIMENSIONS,
} from '../dist/engine/scoring.js';
import { loadManifest, mergePrunedManifest, copyProbeReports } from '../dist/engine/manifest.js';
import { inlineSchema, validateSchema } from '../dist/engine/schema-validator.js';
import {
  parseCsv,
  generateDesignSystem,
  searchStack,
  searchDomain,
  BM25,
} from '../dist/engine/design-search.js';
import {
  lintStyleAnchor,
  scrubAnchorPreserveLines,
  sanitizeFactsForBlindP1,
} from '../dist/engine/anchor-lint.js';
import {
  importLegacyBaseline,
  inferredManifest,
  publishBaseline,
  withArchiveLock,
  detectProjectTier,
  createChange,
  archiveChangeToBaseline,
  captureDirtySnapshot,
  captureWorkspaceSnapshot,
  verifyDirtyProtection,
} from '../dist/engine/spec-baseline.js';
import {
  childPath,
  writeJsonAtomic,
  readJson,
  writeTextAtomic,
  sha256Hex,
  runCommand,
} from '../dist/engine/fs-utils.js';
import { copyImages, generateRoundReport } from '../dist/engine/report-gen.js';

const temp = (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fb-engine-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const signature = Buffer.from('89504e470d0a1a0a', 'hex');
function chunk(tag, data = Buffer.alloc(0)) {
  const h = Buffer.alloc(8),
    crc = Buffer.alloc(4);
  h.writeUInt32BE(data.length);
  h.write(tag, 4, 'latin1');
  crc.writeUInt32BE(crc32(Buffer.concat([h.subarray(4), data])));
  return Buffer.concat([h, data, crc]);
}
function pixels(color = 2, seed = 0, width = 7) {
  const stride = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color],
    height = 5,
    pitch = stride * width;
  const scan = Buffer.from(
      Array.from({ length: pitch * height }, (_, i) =>
        color === 3 ? (i + seed) % 2 : (29 * i + seed) % 256,
      ),
    ),
    palette = Buffer.from([3, 5, 7, 101, 19, 253]);
  const raw = Buffer.alloc(height * (pitch + 1)),
    rgb = [];
  for (let y = 0; y < height; y++) {
    raw[y * (pitch + 1)] = y;
    for (let x = 0; x < pitch; x++) {
      const i = y * pitch + x,
        left = x >= stride ? scan[i - stride] : 0,
        up = y ? scan[i - pitch] : 0,
        corner = y && x >= stride ? scan[i - pitch - stride] : 0;
      const p = left + up - corner,
        neighbors = [left, up, corner],
        dist = neighbors.map((v) => Math.abs(p - v));
      raw[y * (pitch + 1) + x + 1] =
        scan[i] - [0, left, up, Math.floor((left + up) / 2), neighbors[dist.indexOf(Math.min(...dist))]][y];
      if (x % stride === 0) {
        if (color === 3) rgb.push(...palette.subarray(scan[i] * 3, scan[i] * 3 + 3));
        else if (color === 0 || color === 4) rgb.push(scan[i], scan[i], scan[i]);
        else rgb.push(...scan.subarray(i, i + 3));
      }
    }
  }
  const h = Buffer.alloc(13);
  h.writeUInt32BE(width);
  h.writeUInt32BE(height, 4);
  h[8] = 8;
  h[9] = color;
  const data = deflateSync(raw),
    hdr = chunk('IHDR', h),
    end = chunk('IEND'),
    body = chunk('IDAT', data);
  const bytes = Buffer.concat([
    signature,
    hdr,
    ...(color === 3 ? [chunk('PLTE', palette)] : []),
    chunk('IDAT', data.subarray(0, 2)),
    chunk('IDAT', data.subarray(2)),
    end,
  ]);
  return { bytes, rgb: Buffer.from(rgb), hdr, body, end, data, h, raw, palette };
}
test('PNG decoding covers every 8-bit color model and every row filter', () => {
  for (const c of [0, 2, 3, 4, 6]) {
    const sample = pixels(c);
    const image = decodePng('memory', sample.bytes);
    assert.deepEqual(image.rgb, sample.rgb);
    assert.equal(image.bitDepth, 8);
    assert.equal(image.colorType, c);
  }
});
test('PNG chunk structure, CRC, palette, compressed stream and scanline validation', () => {
  const { hdr, body, end, h, data, raw } = pixels(),
    indexed = pixels(3);
  const pack = (...chunks) => Buffer.concat([signature, ...chunks]);
  const badCrc = Buffer.from(body);
  badCrc[badCrc.length - 1] ^= 1;
  const depth = Buffer.from(h);
  depth[8] = 16;
  const filter = Buffer.from(raw);
  filter[0] = 5;
  for (const bytes of [
    Buffer.alloc(8),
    pack(body, end),
    pack(hdr, hdr, body, end),
    pack(chunk('IHDR', depth), body, end),
    pack(hdr, badCrc, end),
    pack(hdr, body),
    pack(hdr, end),
    pack(hdr, body, end, Buffer.of(0)),
    pack(hdr, chunk('unkn'), body, end),
    pack(hdr, chunk('ABCD'), body, end),
    pack(hdr, body, chunk('tEXt'), body, end),
    pack(indexed.hdr, indexed.body, end),
    pack(indexed.hdr, chunk('PLTE', Buffer.alloc(3)), indexed.body, end),
    pack(hdr, chunk('IDAT', Buffer.concat([data, data])), end),
    pack(hdr, chunk('IDAT', deflateSync(raw.subarray(1))), end),
    pack(hdr, chunk('IDAT', deflateSync(filter)), end),
  ])
    assert.throws(() => decodePng('memory', bytes));
});
test('pixel sanity and round diffs distinguish corrupt identical bytes, blanks, missing, changed, removed and added screens', (t) => {
  const dir = temp(t),
    p = (n) => path.join(dir, n);
  const write = (n, b) => fs.writeFileSync(p(n), b);
  const image = pixels();
  write('a', image.bytes);
  write('copy', image.bytes);
  write('b', pixels(2, 50).bytes);
  write('size', pixels(2, 0, 3).bytes);
  write('bad', image.bytes.subarray(0, -1));
  write(
    'blank',
    Buffer.concat([
      signature,
      image.hdr,
      chunk('IDAT', deflateSync(Buffer.alloc(image.raw.length))),
      image.end,
    ]),
  );
  assert.throws(() => diffPngPair(p('bad'), p('bad')));
  assert.throws(() => diffPngPair(p('a'), p('a'), -1));
  const result = checkPngSanity(['a', 'copy', 'bad', 'blank', 'missing'].map(p));
  assert.deepEqual(result.blank, [p('blank')]);
  assert.deepEqual(result.corrupt, [p('bad')]);
  assert.deepEqual(result.duplicate_groups, [[p('a'), p('copy')]]);
  assert.deepEqual(result.missing, [p('missing')]);
  assert.equal(diffPngPair(p('a'), p('size')).same_dimensions, false);
  assert.equal(diffPngPair(p('a'), p('b'), 255).changed_ratio, 0);
  const diff = compareRounds(
    { removed: p('a'), same: p('a'), changed: p('a') },
    { added: p('b'), same: p('a'), changed: p('b') },
    ['same'],
  );
  assert.deepEqual(
    [diff.removed_screens, diff.added_screens, diff.no_effect_warnings, diff.unexpected_regressions],
    [['removed'], ['added'], ['same'], ['changed']],
  );
});
const screen = (id, theme = 'dark') => ({
  screen_id: id,
  path: 's.png',
  theme,
  shell: 'web',
  domain: 'home',
  viewport: '7x5',
});
const manifest = (screens) => ({ tier: 'tier2', schema_version: '2.0', generated_at: 'now', screens });
test('report separates matching findings by severity and uses the scorecard pass count', (t) => {
  const image = path.join(temp(t), 'screen.png');
  fs.writeFileSync(image, pixels().bytes);
  const screens = ['A', 'B'].map((id) => ({ ...screen(id), path: image }));
  const evidence = manifest(screens);
  const finding = { origin: 'unknown', summary: 'Text is clipped', rule_tag: 'clipping' };
  const card = computeRoundScore(evidence, ['P2'], [], [{
    screen_verdicts: screens.map((s) => ({ screen_id: s.screen_id, micro_score: 10, status: 'pass' })),
    traced_defects: [
      { ...finding, severity: 'P0', screen_ids: ['A'] },
      { ...finding, severity: 'P2', screen_ids: ['B'] },
    ],
  }]);
  const report = generateRoundReport(card, evidence, {}, 'skills/frontbuild');
  assert.equal(card.pass_count, 2);
  assert.match(report, /^> [^\n]*Passing screens 2\/2/m);
  assert.match(report, /### 1\. Text is clipped\s+- P0 · Critical[^\n]*Affected screens \(1\) · A$/m);
  assert.match(report, /## P2 detail suggestions\s+- Detail review · Unattributed · B · Text is clipped$/m);
  assert.match(report, /\| A<br>[^\n]+❌ Blocked \| 1 \|/);
  assert.match(report, /\| B<br>[^\n]+✅ Pass \| 0 \|/);
});

test('weights, slices, caps, attribution, calibration, parity, plateau and evidence gates', () => {
  for (const profile of ['A', 'B'])
    for (let mask = 1; mask < 32; mask++) {
      const p = ['P1', 'P2', 'P3', 'P4', 'P5'].filter((_, i) => mask & (1 << i));
      assert.equal(
        Object.values(normalizeWeights(p, profile)).reduce((n, w) => n + Math.round(w * 10000), 0),
        10000,
      );
    }
  assert.throws(() => normalizeWeights([]));
  assert.throws(() => buildSemanticSlices([], 0));
  const screens = [screen('a'), screen('b', 'light')],
    m = manifest(screens);
  assert.equal(buildSemanticSlices(screens)[0].screens.length, 2);
  const visual = [
    {
      screens: screens.map((s) => ({
        screen_id: s.screen_id,
        ...Object.fromEntries(DIMENSIONS.map((d) => [d, 10])),
        cap_triggered: s.screen_id === 'a',
        flaws: [],
      })),
    },
  ];
  const p2 = [
    {
      screen_verdicts: screens.map((s) => ({ screen_id: s.screen_id, status: 'pass', micro_score: 10 })),
      traced_defects: [],
    },
  ];
  const calculate = () => computeRoundScore(m, ['P1', 'P2'], visual, p2);
  let card = calculate();
  assert.equal(card.screens[0].panel_scores.P1, 8.6);
  assert.equal(card.parity_warning, true);
  p2[0].screen_verdicts[0].status = 'blocked';
  card = calculate();
  assert.ok(card.screens[0].composite <= 7.9 && card.global_average <= 8.49);
  assert.match(card.blocker_reasons.join(), /P2 blocked/);
  assert.equal(card.blockers[0].code, 'p2_blocked');
  p2[0].screen_verdicts[0].status = 'pass';
  visual[0].screens[0].cap_triggered = false;
  for (const severity of ['P0', 'P1']) {
    p2[0].traced_defects = [{ severity, origin: 'product', screen_ids: ['a'] }];
    assert.equal(calculate().screens[0].composite, severity === 'P0' ? 7.9 : 9.2);
  }
  for (const origin of ['fixture', 'unknown', 'false_positive']) {
    p2[0].traced_defects = [{ origin, severity: 'P0', screen_ids: ['a'] }];
    assert.equal(calculate().stop_gate_passed, origin === 'false_positive');
  }
  visual[0].screens[0].flaws = [{ detail: 'overlap', severity: 'P0' }];
  for (const origin of ['false_positive', 'fixture', 'product', 'unknown']) {
    p2[0].traced_defects = [{ origin, severity: 'P0', screen_ids: ['a'], summary: 'overlap' }];
    const result = calculate();
    assert.equal(result.product_p0, origin === 'unknown' ? 0 : 1);
    assert.equal(
      result.product_issues.some((issue) => issue.panel === 'P1'),
      ['false_positive', 'fixture'].includes(origin),
    );
    assert.equal(result.stop_gate_passed, false);
  }
  visual[0].screens[0].flaws = [];
  p2[0].traced_defects = [];
  for (const [index, p] of ['P3', 'P4', 'P5'].entries()) {
    const probes = [null, null, null];
    probes[index] = {
      dimension_score: 10,
      issues: [],
      [p === 'P5' ? 'flow_results' : 'probe_results']: [
        { status: 'BLOCKER', score: 10, mapped_screens: ['a'], probe_id: 'x', flow_id: 'x' },
      ],
    };
    assert.equal(computeRoundScore(m, ['P2', p], [], p2, ...probes).stop_gate_passed, false);
  }
  const score = computeRoundScore(
    m,
    ['P1'],
    visual,
    [],
    null,
    null,
    null,
    { adjustments: [{ screen_id: 'a', delta: -1 }] },
    null,
    [9.49, 9.51],
    null,
    { removed_screens: ['old'] },
  );
  assert.equal(score.parity_delta, -1);
  assert.equal(score.plateau_triggered, true);
  assert.equal(score.stop_gate_passed, false);
  screens[0].sanity = { state_ready: false, capture_error: 'fail' };
  assert.equal(calculate().blocker_reasons.length, 2);
  delete screens[0].sanity;
  assert.deepEqual(computePruningPlan(calculate(), ['other.ts']).pruned_screens, []);
  assert.equal(computePruningPlan(calculate(), ['src/theme.css']).shared_layer_touched, true);
  assert.deepEqual(computePruningPlan(calculate(), []).pruned_panels, ['P1', 'P2']);
});
test('manifest paths, BOM, nested flow PNGs, carried evidence and schema pointers', (t) => {
  const dir = temp(t),
    p = (n) => path.join(dir, n);
  fs.writeFileSync(p('s.png'), pixels().bytes);
  writeJsonAtomic(p('flow.json'), { steps: [{ image: 's.png' }] });
  const m = { ...manifest([screen('首頁 1')]), flows_report: 'flow.json' };
  writeTextAtomic(p('m.json'), '\uFEFF' + JSON.stringify(m));
  const loaded = loadManifest(p('m.json'), [dir]);
  assert.deepEqual(loaded.flow_shots, [p('s.png')]);
  const merged = mergePrunedManifest(loaded, manifest([]), ['首頁 1'], ['P5']);
  assert.ok(merged.screens[0].carried_forward);
  const dest = p('stage'),
    staged = copyImages([p('s.png')], path.join(dest, 'shots'));
  copyProbeReports(merged, dest, staged, true);
  assert.deepEqual(readJson(path.join(dest, merged.flows_report)), { steps: [{ image: 'shots/s.png' }] });
  writeJsonAtomic(p('flow.json'), { nested: ['../outside.png'] });
  assert.throws(() => loadManifest(p('m.json'), [dir]), /outside/);
  assert.throws(() => childPath(dir, '../x'));
  writeJsonAtomic(p('m.json'), manifest([screen('a'), screen('a')]));
  assert.throws(() => loadManifest(p('m.json')), /unique/);
  const sch = {
    type: 'array',
    items: { $ref: '#/$defs/a~1b' },
    $defs: { 'a/b': { type: 'integer', minimum: 1 } },
  };
  assert.deepEqual(inlineSchema(sch).items, { type: 'integer', minimum: 1 });
  for (const v of [[1.5], [0], [false]]) assert.throws(() => validateSchema(v, sch));
  assert.throws(() => inlineSchema({ $ref: '#/$defs/a', $defs: { a: { $ref: '#/$defs/a' } } }));
});
test('workspace snapshots protect dirty Git content and non-Git hashes; invalid repositories fail closed', (t) => {
  const dir = temp(t),
    p = (n) => path.join(dir, n);
  fs.writeFileSync(p('owned'), 'v1');
  assert.deepEqual(captureDirtySnapshot(dir), []);
  const before = captureWorkspaceSnapshot(dir);
  fs.writeFileSync(p('owned'), 'v2');
  fs.writeFileSync(p('other'), 'new');
  const check = verifyDirtyProtection(dir, before, [], captureWorkspaceSnapshot(dir));
  assert.deepEqual(check.modified_baseline, ['owned']);
  assert.deepEqual(check.outside_owned, ['other']);
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  git('init', '--quiet');
  git('add', 'owned');
  fs.writeFileSync(p('owned'), 'v3');
  const entry = captureDirtySnapshot(dir)
    .map(JSON.parse)
    .find((e) => e[0] === 'owned');
  assert.equal(entry[1], 'AM');
  assert.equal(entry[3], sha256Hex('v3'));
  fs.mkdirSync(p('broken'));
  fs.writeFileSync(p('broken/.git'), 'gitdir: ../nonexistent');
  assert.throws(() => captureDirtySnapshot(p('broken')), /git/);
});
test('tier detection, inferred shells, legacy import, lock recovery and idempotent archive', (t) => {
  const dir = temp(t),
    p = (n) => path.join(dir, n);
  assert.equal(detectProjectTier(dir).recommended_tier, 'tier0');
  writeJsonAtomic(p('package.json'), { dependencies: { next: '*' } });
  assert.equal(detectProjectTier(dir).recommended_tier, 'tier2');
  fs.writeFileSync(p('playwright.config.ts'), '');
  assert.equal(detectProjectTier(dir).recommended_tier, 'tier1');
  fs.mkdirSync(p('shots'));
  const png = p('shots/01-desktop_settings-dark_7x5.png');
  fs.writeFileSync(png, pixels().bytes);
  const s = inferredManifest([png], 'test').screens[0];
  assert.deepEqual([s.shell, s.domain, s.profile], ['desktop', 'settings', 'B']);
  writeTextAtomic(p('anchor.md'), 'Quiet planes of color.\n');
  importLegacyBaseline(dir, p('anchor.md'), undefined, undefined, p('shots'));
  const home = p('.frontbuild'),
    base = p('.frontbuild/baseline');
  fs.renameSync(base, p('.frontbuild/old'));
  fs.writeFileSync(p('.frontbuild/.baseline.lock'), '');
  fs.utimesSync(p('.frontbuild/.baseline.lock'), new Date(0), new Date(0));
  assert.throws(
    () =>
      publishBaseline(home, () => {
        throw Error('interrupted');
      }),
    /interrupted/,
  );
  assert.ok(fs.existsSync(path.join(base, 'style_anchor.md')));
  const change = createChange(dir, 'example', 'proposal', 'delta', 'tasks'),
    rd = path.join(change, 'rounds/r2');
  fs.mkdirSync(rd, { recursive: true });
  fs.mkdirSync(path.join(change, 'rounds/r1'));
  fs.copyFileSync(png, path.join(rd, 's.png'));
  assert.throws(() => archiveChangeToBaseline(dir, 'example', rd), /scorecard/);
  const evidence = inferredManifest([path.join(rd, 's.png')], 'test');
  writeJsonAtomic(path.join(rd, 'evidence_manifest.json'), evidence);
  writeJsonAtomic(
    path.join(rd, 'scorecard.json'),
    computeRoundScore(
      evidence,
      ['P2'],
      [],
      [{ screen_verdicts: [{ screen_id: 's', status: 'pass', micro_score: 10 }] }],
    ),
  );
  writeJsonAtomic(path.join(rd, 'verdict_cache.json'), {
    screen_hashes: { s: sha256Hex(fs.readFileSync(png)) },
  });
  archiveChangeToBaseline(dir, 'example', rd);
  archiveChangeToBaseline(dir, 'example', rd);
  assert.equal(fs.existsSync(path.join(change, 'rounds/r1')), false);
  assert.equal(fs.readFileSync(path.join(base, 'spec.md'), 'utf8').split('## ').length, 2);
});
test('dead JSON lock owners recover even with a legacy recovery marker', (t) => {
  const dir = temp(t),
    lock = path.join(dir, '.baseline.lock');
  const deadPid = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
  writeJsonAtomic(lock, { pid: deadPid, createdAt: Date.now() });
  fs.writeFileSync(path.join(dir, '.baseline.recover'), '');
  publishBaseline(dir, () => {
    const owner = readJson(lock);
    assert.equal(owner.pid, process.pid);
    assert.ok(owner.createdAt > 0);
  });
  assert.equal(fs.existsSync(lock), false);
});

test('archive lock times out without replacing a live owner', async (t) => {
  const dir = temp(t), lock = path.join(dir, '.archive.lock');
  const owner = { pid: process.pid, nonce: 'live', createdAt: Date.now() };
  writeJsonAtomic(lock, owner);
  let now = owner.createdAt;
  t.mock.method(Date, 'now', () => (now += 5001));
  await assert.rejects(withArchiveLock(dir, () => assert.fail('entered locked archive')), /Could not acquire archive lock/);
  assert.deepEqual(readJson(lock), owner);
});

test('committed baseline survives cleanup failure and reclaims its own unreleased lock', (t) => {
  const home = temp(t);
  const publish = (value) => publishBaseline(home, (stage) => writeTextAtomic(path.join(stage, 'spec.md'), value));
  publish('first');
  const remove = fs.rmSync, unlink = fs.unlinkSync, write = fs.writeFileSync;
  const old = path.join(home, 'old'), lock = path.join(home, '.baseline.lock');
  const busy = () => Object.assign(new Error('busy'), { code: 'EPERM' });
  let attempts = 0;
  let full = false, attemptedSidecar = false;
  try {
    fs.rmSync = (p, opts) => {
      if (p === old && fs.existsSync(old)) { full = true; throw busy(); }
      return remove(p, opts);
    };
    fs.writeFileSync = (p, ...args) => {
      if (full && typeof p !== 'number' && !fs.existsSync(p)) {
        attemptedSidecar = true;
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
      return write(p, ...args);
    };
    fs.unlinkSync = (p) => {
      if (p === lock) { attempts++; throw busy(); }
      return unlink(p);
    };
    publish('second');
  } finally {
    fs.rmSync = remove;
    fs.unlinkSync = unlink;
    fs.writeFileSync = write;
  }
  assert.ok(full);
  assert.equal(attemptedSidecar, false);
  assert.ok(attempts >= 2 && attempts <= 6);
  assert.ok(readJson(lock).nonce);
  const released = readJson(lock);
  assert.equal(released.released, true);
  const baseline = path.join(home, 'baseline');
  assert.equal(fs.readFileSync(path.join(baseline, 'spec.md'), 'utf8'), 'second');
  assert.ok(fs.existsSync(path.join(baseline, 'cleanup_pending.json')));
  const moduleUrl = new URL('../dist/engine/spec-baseline.js', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e',
    'const {publishBaseline} = await import(process.argv[1]); publishBaseline(process.argv[2], () => {});',
    moduleUrl, home], { timeout: 10000 });
  assert.equal(fs.existsSync(lock), false);
  // Simulate losing the on-disk release flag while the original process still remembers its nonce.
  delete released.released;
  writeJsonAtomic(lock, released);
  publish('third');
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(path.join(baseline, 'cleanup_pending.json')), false);
  assert.equal(fs.existsSync(lock), false);
});

test('legacy shots reject escaping junctions and motion reports require staged PNGs', (t) => {
  const root = temp(t), outside = temp(t);
  const shots = path.join(root, 'shots');
  fs.mkdirSync(shots);
  fs.writeFileSync(path.join(outside, 's.png'), pixels().bytes);
  const escape = path.join(shots, 'escape');
  try {
    fs.symlinkSync(outside, escape, 'junction');
  } catch (err) {
    if (err.code !== 'EPERM') throw err;
    fs.mkdirSync(escape);
    fs.copyFileSync(path.join(outside, 's.png'), path.join(escape, 's.png'));
    const realpath = fs.realpathSync.native;
    t.mock.method(fs.realpathSync, 'native', (p) => {
      if (p === escape || p.startsWith(escape + path.sep)) return path.join(outside, path.relative(escape, p));
      return realpath(p);
    });
  }
  const linked = path.join(shots, 'escape/s.png');
  const anchor = path.join(root, 'anchor.md');
  fs.writeFileSync(anchor, 'Quiet colors.');
  assert.throws(() => importLegacyBaseline(root, anchor, undefined, undefined, shots), /outside|linked/i);
  assert.throws(() => inferredManifest([linked], 'legacy', 'legacy', shots), /outside|linked/i);
  assert.throws(() => copyImages([linked], path.join(root, 'dest'), shots), /outside|linked/i);
  const motion_report = path.join(root, 'motion.json');
  writeJsonAtomic(motion_report, { probes: [{ frames: ['missing.png'] }] });
  assert.throws(() => copyProbeReports({ motion_report }, root, {}), /staged/i);
});

test('nested gitlink content changes invalidate the parent dirty snapshot', (t) => {
  const root = temp(t),
    upstream = path.join(root, 'nested');
  const git = (cwd, ...args) =>
    execFileSync(
      'git',
      [
        '-C',
        cwd,
        '-c',
        'user.name=fixture',
        '-c',
        'user.email=test@example.com',
        '-c',
        'protocol.file.allow=always',
        ...args,
      ],
      { stdio: 'pipe' },
    );
  git(root, 'init', '-q');
  fs.mkdirSync(upstream);
  git(upstream, 'init', '-q', '--separate-git-dir=' + path.join(root, '.git', 'nested-objects'));
  fs.writeFileSync(path.join(upstream, 'file'), 'initial');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-qm', 'initial');
  fs.writeFileSync(
    path.join(root, '.gitmodules'),
    '[submodule "nested"]\n\tpath = nested\n\turl = ./nested.git\n',
  );
  git(root, 'add', '.gitmodules');
  git(
    root,
    'update-index',
    '--add',
    '--cacheinfo',
    '160000',
    git(upstream, 'rev-parse', 'HEAD').toString().trim(),
    'nested',
  );
  git(root, 'commit', '-qm', 'submodule');
  const file = path.join(root, 'nested/file');
  fs.writeFileSync(file, 'edit one');
  const before = captureDirtySnapshot(root);
  fs.writeFileSync(file, 'edit two');
  assert.deepEqual(verifyDirtyProtection(root, before).modified_baseline, ['nested']);
});

test('npm argv and a quoted batch path run safely through Windows cmd', async (t) => {
  const root = temp(t);
  assert.match((await runCommand(['npm', '--version'], root)).stdout, /^\d+\./);
  if (process.platform !== 'win32') return;
  const batch = path.join(root, 'echo value.cmd');
  fs.writeFileSync(batch, '@echo off\r\nnode -p "process.argv[1]" %1\r\n');
  assert.equal((await runCommand([batch, 'a & b'], root)).stdout.trim(), 'a & b');
  for (const arg of ['a\nb', 'a\rb', 'a\0b']) await assert.rejects(runCommand([batch, arg], root), /Invalid/);
});

test('design CSV quoting, BM25 ties and empty hits, reasoning, persistence and blind scrubbing', (t) => {
  const dir = temp(t);
  assert.deepEqual(parseCsv('\uFEFFa,b\r\n"x,y","a""b\r\nc"\r\n'), [{ a: 'x,y', b: 'a"b\r\nc' }]);
  assert.throws(() => parseCsv('a\n"unterminated'));
  const index = new BM25().fit(['test common', 'test common', 'absent']);
  assert.deepEqual(
    index.score('test').map((r) => r[0]),
    [0, 1, 2],
  );
  assert.equal(searchDomain('qqqqqqq').count, 0);
  assert.ok(searchStack('local state', 'react').count > 0);
  assert.ok(searchStack('foo', 'missing').error);
  const design = generateDesignSystem('healthcare dashboard', 'Clinic', {
    persist: true,
    format: 'markdown',
    outputDir: dir,
    page: 'dashboard',
  });
  assert.match(design, /### Avoid/);
  assert.match(design, /### Typography/);
  assert.ok(fs.existsSync(path.join(dir, 'design-system/clinic/pages/dashboard.md')));
  assert.equal(lintStyleAnchor('src/a.ts target score 9.50').ok, false);
  assert.equal(scrubAnchorPreserveLines('a\n\n#abc\n'), 'a\n\n#abc\n');
  const confidential = 'proposal.md spec-delta.md tasks.md PRODUCT.md DESIGN.md 8.25 / 10 7/10 user prompt user asked user requested';
  assert.deepEqual(sanitizeFactsForBlindP1([{summary:confidential}]), [{summary:''}]);
  assert.deepEqual(sanitizeFactsForBlindP1([], [{ probe_id:'load', status:'PASS', notes:'secret', summary:'secret' }]),
    [{probe_id:'load',status:'PASS'}]);
  assert.deepEqual(sanitizeFactsForBlindP1([{ summary: 'Read src/a.ts', file_line: 'private' }]), [
    { summary: 'Read' },
  ]);
});
test('command runner propagates failures and cancellation', async (t) => {
  const dir = temp(t);
  await assert.rejects(runCommand([process.execPath, '-e', 'process.exit(7)'], dir), /failed \(7\)/);
  await assert.rejects(
    runCommand([process.execPath, '-e', 'setInterval(()=>{},10000)'], dir, {
      signal: AbortSignal.timeout(100),
    }),
    /aborted/,
  );
});
