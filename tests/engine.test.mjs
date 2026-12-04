import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { crc32, deflateSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { decodePng, diffPngPair, checkPngSanity, compareRounds, stripPngMetadata } from '../dist/engine/pixel-diff.js';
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
  buildDesignSystem,
  clearDesignIndexCache,
  formatAsciiBox,
  formatMarkdown,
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
import { buildDecision, copyImages, formatScore, generateAuditReport, generateRoundReport, generateSpotVerifyReport } from '../dist/engine/report-gen.js';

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
test('PNG budgets precede decoding, metadata stripping preserves palette and alpha-only changes', (t) => {
  const dir = temp(t), p = (name) => path.join(dir, name);
  const { hdr, body, end, h, palette } = pixels(3);
  const png = (alpha, metadata = []) => Buffer.concat([
    signature, hdr, chunk('PLTE', palette.fill(80)), chunk('tRNS', Buffer.from(alpha)),
    ...metadata, body, end,
  ]);
  const clear = png([0, 0]), mixed = png([0, 255]);
  assert.deepEqual(stripPngMetadata(png([0, 255], [chunk('tEXt', Buffer.from('secret')), chunk('pHYs', Buffer.alloc(9))])), mixed);
  fs.writeFileSync(p('clear'), clear);
  fs.writeFileSync(p('mixed'), mixed);
  const diff = diffPngPair(p('clear'), p('mixed'));
  assert.ok(diff.changed_ratio > 0 && diff.mean_abs_delta > 0);
  assert.deepEqual(checkPngSanity([p('clear'), p('mixed')]).blank, [p('clear')]);
  for (const color of [4, 6]) {
    const sample = pixels(color);
    assert.equal(decodePng('', sample.bytes).alpha[0], 29 * (color === 4 ? 1 : 3));
  }
  h.writeUInt32BE(8_000_001);
  assert.throws(() => decodePng('', Buffer.concat([signature, chunk('IHDR', h), end])), /pixel budget/);
  assert.throws(() => diffPngPair(p('mixed'), p('clear'), 4, { maxFileBytes: 8 }), /byte budget/);
  fs.truncateSync(p('mixed'), 50 * 1024 * 1024 + 1);
  assert.throws(() => decodePng(p('mixed')), /byte budget/);
});
const manifest = (screens) => ({ tier: 'tier2', schema_version: '2.0', generated_at: 'now', screens });
test('report separates matching findings by severity and counts passing screens', (t) => {
  const image = path.join(temp(t), 'screen.png');
  fs.writeFileSync(image, pixels().bytes);
  const screens = ['A', 'B'].map((id) => ({ ...screen(id), path: image }));
  const evidence = manifest(screens);
  const finding = { origin: 'unknown', summary: 'Text is clipped', rule_tag: 'clipping', zone: 'Header', file_line: 'ui.ts:7' };
  const card = computeRoundScore(evidence, ['P2'], [], [{
    screen_verdicts: screens.map((s) => ({ screen_id: s.screen_id, micro_score: 10, status: 'pass' })),
    traced_defects: [
      { ...finding, severity: 'P0', screen_ids: ['A'] },
      { ...finding, severity: 'P2', screen_ids: ['B'] },
    ],
  }]);
  const report = generateRoundReport(card, evidence, {}, 'skills/frontbuild');
  assert.equal(card.screens[0].composite, 7.9);
  assert.equal(card.score_pass_count, 1);
  assert.equal(card.pass_count, card.score_pass_count);
  assert.match(report, /^> [^\n]*Passing screens 1\/2$/m);
  assert.match(report, /Panels reviewed · Detail review/);
  assert.match(report, /### 1\. Text is clipped\s+- \*\*Severity\*\* P0 · Critical · \*\*Panel\*\* Detail review · \*\*Origin\*\* Unattributed\n- \*\*Affected screens \(1\)\*\* A\n- \*\*Zone\*\* Header\n- \*\*Location\*\* `ui.ts:7`/);
  assert.match(report, /## P2 detail suggestions\s+- Detail review · Unattributed · B · Text is clipped$/m);
  assert.match(report, /\| A<br>[^\n]+❌ Blocked \| 1 \|/);
  assert.match(report, /\| B<br>[^\n]+✅ Pass \| 0 \|/);
});

test('missing mapped probes block screens and panels, including empty and partially matched results', () => {
  for (const [index, [panel, field, list, key]] of [
    ['P3', 'mapped_lifecycle_probes', 'probe_results', 'probe_id'],
    ['P4', 'mapped_motion_probes', 'probe_results', 'probe_id'],
    ['P5', 'mapped_flows', 'flow_results', 'flow_id'],
  ].entries()) {
    const evidence = manifest([{ ...screen('A'), [field]: ['present', 'absent'] }]);
    const entry = { [key]: 'present', mapped_screens: ['A'], status: 'PASS', score: 10 };
    for (const results of [[], [entry], [entry, { ...entry, [key]: 'absent', status: 'UNTESTED' }]]) {
      const args = [null, null, null];
      args[index] = { dimension_score: 10, issues: [], [list]: results };
      const card = computeRoundScore(evidence, [panel], [], [], ...args);
      assert.deepEqual(card.blockers.map((b) => [b.code, b.panel, b.subject, b.detail]),
        (results.length ? ['absent'] : ['present', 'absent']).map((id) => ['missing_probe_evidence', panel, id, 'A']));
      const row = card.screens[0];
      assert.equal(row.panel_scores[panel], results.length ? 10 : undefined);
      assert.equal(row.status, 'blocked');
      assert.deepEqual(row.blocked_by, ['missing_probe_evidence']);
      assert.equal(card.score_pass_count, Number(results.length > 0));
      assert.equal(card.screen_pass_count, 0);
      assert.equal(card.stop_gate_passed, false);
      const plan = computePruningPlan(card, []);
      assert.deepEqual([plan.retained_screens, plan.pruned_panels], [['A'], []]);
      const report = generateRoundReport(card, evidence, {}, '', null, {}, null, [], undefined, { 's.png': 's.png' });
      assert.match(report, /Passing screens 0\/1/);
    }
    const clean = computeRoundScore(manifest([screen('A')]), [panel], [], [],
      ...['P3', 'P4', 'P5'].map((p) => p === panel ? {
        dimension_score: 10, issues: [], [list]: [entry, { ...entry, [key]: 'external', mapped_screens: [], status: 'BLOCKER' }],
      } : null));
    assert.deepEqual(computePruningPlan(clean, []).pruned_panels, []);
  }
});

test('P4 synthesizes a major product issue for an unreported reduced-motion failure', () => {
  const evidence = manifest([{ ...screen('A'), mapped_motion_probes: ['move'] }, screen('B')]);
  const p4 = { reduced_motion_pass: false, issues: [],
    probe_results: [{ probe_id: 'move', score: 10, status: 'PASS', mapped_screens: ['B', 'outside'] }] };
  const score = () => computeRoundScore(evidence, ['P4'], [], [], null, p4);
  const card = score();
  assert.deepEqual(card.product_issues, [{ panel: 'P4', severity: 'P1', origin: 'product', rule_tag: 'RM-auto',
    summary: 'Reduced-motion check failed', screen_ids: ['A', 'B'] }]);
  assert.deepEqual(card.screens.map((s) => s.status), ['work', 'work']);
  p4.issues.push({ ...card.product_issues[0], rule_tag: 'RM-1' });
  assert.equal(score().product_issues.length, 1);
});

test('visual flaws match traced issues by screen, severity, rule and zone across wording changes', () => {
  const flaw = { severity: 'P1', rule_tag: 'R', zone: 'footer', detail: 'Text cut off' };
  const visual = [{ screens: ['A', 'B'].map((screen_id) => ({ screen_id,
    ...Object.fromEntries(DIMENSIONS.map((d) => [d, 10])),
    flaws: screen_id === 'A' ? [flaw, { ...flaw, zone: 'header' }, { ...flaw, rule_tag: 'S' }, { ...flaw, severity: 'P2' }] :
      [flaw, { ...flaw, detail: 'Overlapping actions' }],
  })) }];
  const trace = [{ screen_verdicts: ['A', 'B'].map((screen_id) => ({ screen_id, status: 'pass', micro_score: 10 })),
    traced_defects: [{ ...flaw, origin: 'product', screen_ids: ['A'], summary: 'Clipped label' }] }];
  const card = computeRoundScore(manifest([screen('A'), screen('B')]), ['P1', 'P2'], visual, trace);
  assert.deepEqual(card.product_issues.filter((i) => i.panel === 'P1').map((i) => [i.screen_ids[0], i.severity, i.rule_tag, i.zone]),
    [['A', 'P1', 'R', 'header'], ['A', 'P1', 'S', 'footer'], ['A', 'P2', 'R', 'footer'], ['B', 'P1', 'R', 'footer'], ['B', 'P1', 'R', 'footer']]);
  assert.deepEqual(card.product_issues.filter((i) => i.screen_ids.includes('B')).map((i) => i.summary), ['Text cut off', 'Overlapping actions']);
});

test('one traced defect absorbs only one of two major visual flaws in the same zone', () => {
  const tag = { severity: 'P1', rule_tag: 'R', zone: 'footer' };
  const visual = [{ screens: [{ screen_id: 'A', ...Object.fromEntries(DIMENSIONS.map((d) => [d, 10])),
    flaws: [{ ...tag, detail: 'Clipped label' }, { ...tag, detail: 'Overlapping actions' }] }] }];
  const traced = [{ screen_verdicts: [{ screen_id: 'A', status: 'pass', micro_score: 10 }],
    traced_defects: [{ ...tag, origin: 'product', screen_ids: ['A'], summary: 'Label text truncated' }] }];
  const card = computeRoundScore(manifest([screen('A')]), ['P1', 'P2'], visual, traced);
  assert.deepEqual(card.product_issues.map((i) => [i.panel, i.summary]),
    [['P2', 'Label text truncated'], ['P1', 'Overlapping actions']]);
  assert.equal(card.screens[0].product_p1, 2);
  assert.equal(card.screens[0].composite, 8.7);
});

test('fields and schema names in each role contract exist in its output schema', () => {
  const dir = 'skills/frontbuild/roles';
  const book = readJson(path.join(dir, 'schemas.json'));
  // Only these identifier spans name inputs, tools, rule tags, CSS or DOM APIs.
  const nonOutput = {
    '_common.md': ['output_language', 'finish'],
    'fix_worker.md': ['owned_files', 'frontbuild'],
    'p1_visual.md': ['polish'],
    'p3_lifecycle.md': ['pointerdown', 'pointerup', 'body'],
    'p4_motion.md': ['transform', 'opacity'],
  };
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.md'))) {
    const doc = fs.readFileSync(path.join(dir, file), 'utf8');
    const spans = [...doc.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
    const schemas = file === '_common.md' ? Object.keys(book.panels) : spans.filter((s) => Object.hasOwn(book.panels, s));
    assert.ok(schemas.length, file + ' must name its output schema');
    const names = new Set(schemas);
    function collect(schema) {
      for (const [key, value] of Object.entries(schema.properties ?? {})) {
        names.add(key);
        collect(value);
      }
      if (schema.items) collect(schema.items);
      for (const value of schema.enum ?? []) names.add(value);
    }
    for (const name of schemas) collect(inlineSchema(book.panels[name], book));
    for (const span of spans) {
      const field = /^"?([a-z][a-z0-9_]*)"?(?:: (?:true|false))?$/.exec(span)?.[1];
      if (field && !nonOutput[file]?.includes(field)) assert.ok(names.has(field), file + ': ' + field);
    }
  }
});

test('role schemas enforce populated evidence, Unicode lengths and known keywords at load', () => {
  const book = readJson('skills/frontbuild/roles/schemas.json');
  const visual = inlineSchema(book.definitions.p1_screen_eval, book).properties;
  assert.throws(() => validateSchema({}, visual.zones_inspected));
  assert.throws(() => validateSchema([''], visual.cited_rules));
  for (const name of ['p3_lifecycle', 'p4_motion', 'p5_usability']) {
    const schema = inlineSchema(book.panels[name], book).properties;
    const list = schema.probe_results ?? schema.flow_results;
    assert.throws(() => validateSchema([], list));
    validateSchema('UNTESTED', list.items.properties.status);
    if (schema.filmstrips_inspected) assert.throws(() => validateSchema([], schema.filmstrips_inspected));
  }
  const text = { minLength: 1, maxLength: 1, pattern: '^😀$' };
  validateSchema('😀', text);
  for (const bad of ['', '😀😀', 'x']) assert.throws(() => validateSchema(bad, text));
  assert.throws(() => validateSchema([1, 2], { maxItems: 1 }));
  book.panels.p5_usability.properties.extra = { minItem: 1 };
  assert.throws(() => inlineSchema(book.panels.p4_motion, book), /Unknown schema keyword: minItem/);
  assert.throws(() => validateSchema({}, { properties: { unused: { typo: true } } }), /Unknown schema keyword/);
});

test('Chinese score and round cues are removed from blind facts and anchors while preserving lines', () => {
  const cues = ['第12轮', '第十二轮', '上一轮', '均分：9.41', '目标 9.5 分', '历史分 8.75', '第３輪', '目標 9.x 分'];
  for (const cue of cues) assert.equal(lintStyleAnchor(cue).ok, false, cue);
  assert.equal(scrubAnchorPreserveLines(cues.map((v) => '留白 ' + v).join('\r\n')), cues.map(() => '留白').join('\r\n'));
  assert.deepEqual(sanitizeFactsForBlindP1([{ summary: cues.join(' ') + ' 对比清楚' }]), [{ summary: '对比清楚' }]);
});

test('localized decisions put the recommended action first and bind every approval to archive', () => {
  const evidence = manifest([screen('A')]);
  const card = computeRoundScore(evidence, ['P2'], [], [{ screen_verdicts: [{ screen_id: 'A', micro_score: 10, status: 'blocked' }] }]);
  for (const [next_action, mode, plateau, expected] of [
    ['spot_verify', 'polish', false, ['verify', 'approve_archive', 'reject']],
    ['await_user_decision', 'polish', false, ['approve_archive', 'verify', 'reject']],
    ['archive', 'polish', false, ['approve_archive']],
    ['fix_and_continue', 'polish', false, ['continue', 'approve_anyway', 'verify']],
    ['stop', 'audit', false, ['end', 'start_polish']],
    ['stop', 'polish', true, ['accept', 'extend']],
    ['stop', 'polish', false, ['extend', 'accept']],
  ]) {
    card.plateau_triggered = plateau;
    const contract = { next_action, mode, locale: 'zh-CN', round_index: 2, max_rounds: 3, auto: false };
    const decision = buildDecision(card, contract);
    assert.equal(decision.recommended, expected[0]);
    assert.deepEqual(decision.options.map((o) => o.id), expected);
    const report = generateRoundReport(card, evidence, contract, '', null, {}, null, [], undefined, { 's.png': 's.png' });
    const list = report.split('## 需要你决定\n\n')[1].split('\n\n')[0];
    assert.equal(list.match(/^- /gm).length, expected.length);
    assert.ok(list.startsWith('- **推荐 · ' + decision.options[0].label + '**'));
    for (const option of decision.options) {
      assert.ok(list.includes(option.label) && list.includes(option.effect));
      if (['approve_anyway', 'approve_archive', 'accept'].includes(option.id)) {
        assert.deepEqual(option.next, { tool: 'frontbuild_finish', args: { action: 'archive', user_decision: 'approve' } });
        assert.match(list, /\n  归档前/);
      }
    }
  }
});

test('near-threshold scores agree with the gate in both locales, trend and audit', () => {
  assert.equal(formatScore(9.489, 9.5), '9.49');
  assert.equal(formatScore(9.496, 9.5), '9.4960 (0.0040 below threshold)');
  assert.equal(formatScore(9.5002, 9.5), '9.5002 (0.0002 above threshold)');
  assert.equal(formatScore(9.49999, 9.5), '9.5000 (at threshold)');
  const evidence = manifest([screen('A')]);
  const card = computeRoundScore(evidence, ['P2'], [], [{ screen_verdicts: [{ screen_id: 'A', micro_score: 9.496, status: 'pass' }] }]);
  assert.equal(card.stop_gate_passed, false);
  const contract = { locale: 'zh', next_action: 'fix_and_continue', mode: 'polish', round_index: 2, max_rounds: 3, auto: false };
  const report = generateRoundReport(card, evidence, contract, '', null, {}, null, [{ global_average: 9.2 }], undefined, { 's.png': 's.png' });
  assert.match(report, /平均分 9\.4960 \(差 0\.0040 达标\)/);
  assert.match(report, /\| 9\.4960 \(差 0\.0040 达标\) \|/);
  assert.match(report, /y-axis "平均分" 8\.7 --> 10\n +line \[9\.20, 9\.4960\]/);
  const audit = generateAuditReport(card, contract, 'skills/frontbuild', {});
  assert.match(audit, /\| 会话模式 \| 打磨 \|/);
  assert.match(audit, /\| 下一步 \| 修复后继续 \|/);
  assert.match(audit, /\| rubrics\/micro\/break-ui.md \|/);
  assert.match(audit, /## 已排除的误判\n\n无。/);
  assert.ok(audit.includes('9.4960 (差 0.0040 达标)'));
  assert.doesNotMatch(audit, /归一化权重|skills\/frontbuild/);
});

test('round comparisons match issue identity per screen and evidence groups share no screenshots', () => {
  const screens = ['A', 'B', 'C', 'D', 'E'].map((id) => ({ ...screen(id), path: id + '.png' }));
  const evidence = manifest(screens);
  const score = (n, issues) => computeRoundScore(evidence, ['P2'], [], [{
    screen_verdicts: screens.map((s) => ({ screen_id: s.screen_id, micro_score: n, status: 'pass' })),
    traced_defects: issues,
  }]);
  const issue = { severity: 'P1', origin: 'fixture', rule_tag: 'CLIP', zone: 'footer', summary: 'Old wording' };
  const prior = score(10, [{ ...issue, screen_ids: ['A', 'B'] }]);
  const current = score(9.3, [{ ...issue, screen_ids: ['B', 'C'], summary: 'New wording' },
    { ...issue, screen_ids: ['A'], zone: 'header' }]);
  const diff = { screens: Object.fromEntries(screens.map((s) => [s.screen_id, { changed_ratio: 1 }])) };
  const links = Object.fromEntries(screens.map((s) => [s.path, s.path]));
  const report = generateRoundReport(current, evidence, {}, '', null, diff, null, [], undefined, links, prior);
  assert.match(report, /## Compared with last round\s+> \[!WARNING\]\n> Average dropped from 10.00 to 9.30/);
  assert.match(report, /Fixed issues \(1\)[\s\S]*footer · A · Old wording/);
  assert.match(report, /New issues \(2\)[\s\S]*footer · C · New wording[\s\S]*header · A/);
  assert.match(report, /Persisting issues \(1\)[\s\S]*footer · B · New wording/);
  const images = report.split('## Screenshot evidence')[1].match(/<\w\.png>/g);
  assert.deepEqual(images.sort(), ['<D.png>', '<E.png>']);
});

test('spot verification reports refreshed evidence, confirmed clearances and the next step', (t) => {
  const file = path.join(temp(t), 'same.png');
  fs.writeFileSync(file, pixels().bytes);
  const pairs = [{ screen_id: 'A', before: file, after: file }];
  const report = generateSpotVerifyReport(pairs);
  assert.match(report, /## Conclusion[\s\S]*All selected screens refreshed · ✅ Yes[\s\S]*Blockers confirmed cleared · 0[\s\S]*Next step/);
  const partial = generateSpotVerifyReport(pairs, null, 'zh', undefined, undefined, undefined, { all_refreshed: false, blockers_cleared: 2 });
  assert.match(partial, /已全部刷新 · ❌ 否[\s\S]*已确认解除的阻断项 · 2[\s\S]*下一步 · 补拍/);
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

test('a full disk during lock release preserves the allocated owner record and still attempts unlink', async (t) => {
  const dir = temp(t), lock = path.join(dir, '.archive.lock');
  let held, marker, atUnlink;
  await withArchiveLock(dir, () => {
    held = fs.readFileSync(lock, 'utf8');
    const unlink = fs.unlinkSync;
    t.mock.method(fs, 'writeSync', (_fd, record, offset) => {
      marker = { record, offset };
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    t.mock.method(fs, 'unlinkSync', (file) => {
      if (file === lock) atUnlink = fs.readFileSync(lock, 'utf8');
      return unlink(file);
    });
  });
  assert.equal(JSON.parse(held).released, false);
  assert.equal(JSON.parse(marker.record).released, true);
  assert.equal(marker.offset, 0);
  assert.equal(Buffer.byteLength(marker.record), Buffer.byteLength(held));
  assert.equal(atUnlink, held);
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

test('design searches reuse CSV rows and BM25 indices until the cache is cleared', (t) => {
  clearDesignIndexCache();
  t.after(clearDesignIndexCache);
  const reads = t.mock.method(fs, 'readFileSync').mock;
  const fits = t.mock.method(BM25.prototype, 'fit').mock;
  const csvReads = () => reads.calls.map(({ arguments: [file] }) => file).filter((f) => f.endsWith('.csv'));
  const product = () => searchDomain('healthcare dashboard', 'product').results[0];
  const first = product();
  first['Product Type'] = 'changed by caller';
  assert.equal(product()['Product Type'], 'Healthcare App');
  assert.equal(csvReads().length, 1);
  assert.equal(fits.callCount(), 1);

  buildDesignSystem('healthcare dashboard');
  const cold = csvReads();
  assert.ok(cold.some((file) => path.basename(file) === 'ui-reasoning.csv'));
  assert.equal(new Set(cold).size, cold.length);
  const coldFits = fits.callCount();
  buildDesignSystem('finance dashboard');
  assert.deepEqual(csvReads(), cold);
  assert.equal(fits.callCount(), coldFits);

  clearDesignIndexCache();
  buildDesignSystem('healthcare dashboard');
  assert.deepEqual(csvReads(), [...cold, ...cold]);
  assert.equal(fits.callCount(), 2 * coldFits);
});

test('changes to either CSV mtime or size invalidate rows and their search index', (t) => {
  clearDesignIndexCache();
  t.after(clearDesignIndexCache);
  let mtimeMs = 1, product = 'Alpha';
  const csv = () => 'Product Type\n' + product;
  t.mock.method(fs, 'statSync', () => ({ mtimeMs, size: Buffer.byteLength(csv()) }));
  t.mock.method(fs, 'readFileSync', csv);
  const search = (query) => searchDomain(query, 'product').results.map((r) => r['Product Type']);
  assert.deepEqual(search('alpha'), ['Alpha']);
  mtimeMs++;
  product = 'Bravo';
  assert.deepEqual(search('bravo'), ['Bravo']);
  product = 'Charlie';
  assert.deepEqual(search('charlie'), ['Charlie']);
  assert.deepEqual(search('bravo'), []);
});

test('replacing a CSV with the same size and mtime refreshes its search index', (t) => {
  const file = path.join(temp(t), 'products.csv');
  const replacement = file + '.tmp';
  const timestamp = new Date('2026-01-01T00:00:00Z');
  for (const [target, product] of [[file, 'Alpha'], [replacement, 'Bravo']]) {
    fs.writeFileSync(target, 'Product Type\n' + product);
    fs.utimesSync(target, timestamp, timestamp);
  }
  // Point the product search at the temporary CSV while retaining real filesystem metadata.
  const { statSync, readFileSync } = fs;
  t.mock.method(fs, 'statSync', (_, options) => statSync(file, options));
  t.mock.method(fs, 'readFileSync', (_, options) => readFileSync(file, options));
  clearDesignIndexCache();
  t.after(clearDesignIndexCache);
  const search = (query) => searchDomain(query, 'product').results.map((r) => r['Product Type']);
  assert.deepEqual(search('alpha'), ['Alpha']);
  fs.renameSync(replacement, file);
  assert.deepEqual(search('bravo'), ['Bravo']);
  assert.deepEqual(search('alpha'), []);
});

test('design ranking, rendered formats and persisted documents match their original snapshots', (t) => {
  const query = 'healthcare dashboard', project = 'Clinic', dir = temp(t);
  const system = buildDesignSystem(query, project);
  assert.deepEqual(searchDomain(query, 'product').results.map((r) => r['Product Type']),
    ['Healthcare App', 'Analytics Dashboard', 'Financial Dashboard']);
  const markdown = formatMarkdown(system), ascii = formatAsciiBox(system);
  assert.equal(sha256Hex(markdown), '14bb3e9d42bd990aebf8cfebf152fd87a38b7c164de71011eb67c0d3d9c38581');
  assert.equal(sha256Hex(ascii), '3d98580af09809ab1d315123b71799dc25633a93ef31281b1f65fe7db73155be');
  assert.equal(generateDesignSystem(query, project), ascii);
  t.mock.method(Date.prototype, 'toISOString', () => '2026-01-01T00:00:00.000Z');
  assert.equal(generateDesignSystem(query, project, {
    format: 'markdown', persist: true, outputDir: dir, page: 'dashboard',
  }), markdown);
  const root = path.join(dir, 'design-system/clinic');
  assert.equal(sha256Hex(fs.readFileSync(path.join(root, 'MASTER.md'))),
    'a8d4e7886783848bcb46930ff67bdd5da8210360abe999faf7d035581b2582db');
  assert.equal(sha256Hex(fs.readFileSync(path.join(root, 'pages/dashboard.md'))),
    'b0b46b20a00109cbc70a86b898234dc0b5b24d2107cfa77bb56f9283a823b4fc');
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
