import fs from 'node:fs';
import path from 'node:path';
import { assertUnlinked, childPath, sha256Hex, writeBytesAtomic } from './fs-utils.js';
import { normalizeWeights } from './scoring.js';
import { diffPngPair, type DiffReport } from './pixel-diff.js';
import type { EvidenceManifest, Panel, PruningPlan, Scorecard } from '../workflows/types.js';

export const RUBRICS: Record<Panel, string[]> = {
  P1: ['visual/craft-floor.md', 'visual/polish.md', 'visual/interface-review.md'],
  P2: ['micro/web-design-guidelines.md', 'micro/break-ui.md'],
  P3: [
    'lifecycle/accessibility-engineering.md',
    'lifecycle/state-machine.md',
    'lifecycle/better-accessibility/overview.md',
  ],
  P4: ['motion/review-animations.md', 'motion/animation-performance.md'],
  P5: ['usability/critique-rubric.md'],
};
const PANEL_LABEL: Record<Panel, string> = {
  P1: '视觉美学',
  P2: '细节找茬',
  P3: '交互与无障碍',
  P4: '动效流畅度',
  P5: '任务可用性',
};
const SEVERITY_LABEL: Record<'P0' | 'P1' | 'P2', string> = {
  P0: '阻断级',
  P1: '主要问题',
  P2: '细节建议',
};
const portable = (p: string) => p.split(path.sep).join('/');
export function copyImages(imagePaths: Iterable<string>, dest: string): Record<string, string> {
  dest = assertUnlinked(dest);
  fs.mkdirSync(dest, { recursive: true });
  const sources = [...new Set(imagePaths)].map(
    (original) => [original, fs.realpathSync.native(original)] as const,
  );
  const used = new Map<string, string>();
  for (const [, source] of sources)
    if (!path.relative(path.dirname(source), dest)) used.set(path.basename(source).toLowerCase(), source);
  const result: [string, string][] = [];
  for (const [original, source] of sources) {
    if (path.extname(source).toLowerCase() !== '.png') throw new Error('Expected PNG: ' + source);
    let name = path.basename(source),
      bytes: Buffer | undefined;
    const collision = () => {
      const target = childPath(dest, name);
      const owner = used.get(name.toLowerCase());
      if (owner !== undefined) return owner !== source;
      if (!fs.existsSync(target) || !path.relative(source, target)) return false;
      bytes ??= fs.readFileSync(source);
      return !fs.statSync(target).isFile() || !bytes.equals(fs.readFileSync(target));
    };
    if (collision()) name = sha256Hex(source) + '-' + name;
    while (collision()) name = 'copy-' + name;
    const target = childPath(dest, name);
    used.set(name.toLowerCase(), source);
    if (path.relative(source, target)) writeBytesAtomic(target, bytes ?? fs.readFileSync(source));
    result.push([original, portable(target)]);
  }
  return Object.fromEntries(result);
}
export function stageImagesToArtifact(images: Iterable<string>, artifactDir: string, roundLabel: string) {
  return copyImages(images, childPath(childPath(artifactDir, 'frontbuild-shots'), roundLabel));
}
export function collectRubricInventory(skillRoot: string, enabledPanels: Iterable<Panel>) {
  return Object.fromEntries(
    [...enabledPanels].map((panel) => [
      panel,
      RUBRICS[panel].map((rel) => {
        const p = path.resolve(skillRoot, 'rubrics', rel);
        const lines = fs.readFileSync(p, 'utf8').split(/\r\n|[\n\r]/);
        if (lines.at(-1) === '') lines.pop();
        return { path: portable(p), line_count: lines.length };
      }),
    ]),
  );
}
function cell(value: unknown) {
  if (value == null) return '—';
  return (typeof value === 'object' ? JSON.stringify(value) : String(value))
    .replaceAll('|', '\\|')
    .replace(/[\r\n]+/g, ' ');
}
function table(headers: string[], rows: unknown[][]) {
  return [headers, headers.map(() => '---'), ...rows]
    .map((row) => '| ' + row.map(cell).join(' | ') + ' |')
    .join('\n');
}
function carousel(cards: [string, string][], paths: Record<string, string>) {
  if (!cards.length) return '无对应证据';
  const slides = cards.map(
    ([label, p]) =>
      '![' +
      cell(label).replaceAll(']', '\\]') +
      '](<' +
      paths[p].replaceAll('<', '%3C').replaceAll('>', '%3E') +
      '>)',
  );
  return '```carousel\n' + slides.join('\n<!-- slide -->\n') + '\n```';
}
function imagePaths(images: string[], artifactDir: string | null | undefined, label: string) {
  return artifactDir
    ? stageImagesToArtifact(images, artifactDir, label)
    : Object.fromEntries(images.map((p) => [p, portable(fs.realpathSync.native(p))]));
}
interface ReportContract extends Record<string, unknown> {
  round_index?: number;
  max_rounds?: number;
  style_anchor_summary?: string;
}
export function generateRoundReport(
  card: Scorecard,
  manifest: EvidenceManifest,
  contract: ReportContract,
  skillRoot: string,
  artifactDir?: string | null,
  diff: Partial<DiffReport> | null = {},
  pruning?: PruningPlan | null,
  history: { round_index?: number; global_average: number }[] | null = [],
): string {
  diff ??= {};
  history ??= [];
  const panels = card.enabled_panels,
    n = contract.round_index ?? history.length + 1;
  const rows = [...card.screens].sort(
    (a, b) => b.composite - a.composite || (a.screen_id < b.screen_id ? -1 : 1),
  );
  const evidence = new Map(manifest.screens.map((s) => [s.screen_id, s.path]));
  const paths = imagePaths(
    [...evidence.values(), ...(manifest.filmstrips ?? []), ...(manifest.flow_shots ?? [])],
    artifactDir,
    'r' + n,
  );
  const inventory = collectRubricInventory(skillRoot, panels);
  const sections = [
    '## 一、评审参考基准（Reference）',
    'R' +
      n +
      ' / ' +
      (contract.max_rounds ?? '∞') +
      ' · ' +
      panels.map((p) => PANEL_LABEL[p]).join(', ') +
      ' · ' +
      card.stop_gate.mode +
      ' ≥ ' +
      card.stop_gate.threshold.toFixed(2),
    table(['契约', '约定'], Object.entries(contract)),
    '风格锚点 · ' + (contract.style_anchor_summary ?? '未提供摘要'),
    table(
      ['维度', '标尺文件', '行数'],
      panels.flatMap((p) => inventory[p].map((f) => [PANEL_LABEL[p], f.path, f.line_count])),
    ),
    '评分区间 · 9.5+ 商用品质 / 8.8–9.4 局部待修 / ≤8.6 结构性缺陷',
    table(
      ['Profile', '归一化权重'],
      (['A', 'B'] as const).map((profile) => [
        profile,
        Object.fromEntries(
          Object.entries(normalizeWeights(panels, profile)).map(([p, w]) => [
            PANEL_LABEL[p as Panel] ?? p,
            w,
          ]),
        ),
      ]),
    ),
    '## 二、本轮量化评分与实机对照（Scoring + Real Evidence）',
    table(
      ['均分', '中位数', '达标屏', '产品阻断', '夹具阻断', '待归属阻断', 'Δ', '停线'],
      [
        [
          card.global_average,
          card.median,
          card.pass_count + '/' + rows.length,
          card.product_p0,
          card.fixture_p0,
          card.unknown_p0,
          card.delta,
          card.stop_gate_passed,
        ],
      ],
    ),
    table(
      ['维度', '组别', '结果'],
      [
        ...Object.entries(card.per_shell).map(([k, v]) => ['Shell', k, v]),
        ...Object.entries(card.per_theme).map(([k, v]) => ['Theme', k, v]),
        ['Dark − Light', 'Δ', card.parity_delta],
        ['Parity', '偏差告警', card.parity_warning],
      ],
    ),
  ];
  if (card.blocker_reasons?.length)
    sections.push(
      table(
        ['阻断原因'],
        card.blocker_reasons.map((reason) => [reason]),
      ),
    );
  const viewports = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!viewports.has(row.domain)) viewports.set(row.domain, new Set());
    viewports.get(row.domain)!.add(row.viewport);
  }
  const groups: [string, typeof rows][] = [
    ['Top Benchmarks', rows.filter((r) => r.composite >= 9.5).slice(0, 3)],
    ['Near-Pass', rows.filter((r) => r.composite >= 8.8 && r.composite < 9.5).slice(0, 3)],
    [
      'Key Modified & Multi-Viewport',
      rows.filter(
        (r) => (diff.screens?.[r.screen_id]?.changed_ratio ?? 0) > 0 || viewports.get(r.domain)!.size > 1,
      ),
    ],
    [
      '低分与阻断证据',
      rows.filter((r, i) => i >= rows.length - 3 || r.product_p0 || r.fixture_blockers || r.unknown_blockers),
    ],
  ];
  for (const [name, group] of groups)
    sections.push(
      '### ' + name,
      carousel(
        group.map((r) => {
          const p = evidence.get(r.screen_id);
          if (!p) throw new Error('Missing report evidence for ' + r.screen_id);
          return [r.screen_id + ' · ' + r.composite.toFixed(2), p];
        }),
        paths,
      ),
    );
  for (const [k, title] of [
    ['filmstrips', '动效帧序列'],
    ['flow_shots', '任务流截图'],
  ] as const) {
    if (manifest[k]?.length)
      sections.push(
        '### ' + title,
        carousel(
          manifest[k].map((p) => [path.parse(p).name, p]),
          paths,
        ),
      );
  }
  sections.push(
    table(
      ['屏幕', 'Shell', '主题', '视口', ...panels.map((p) => PANEL_LABEL[p]), '权重', '综合分', '阻断项', '主要项'],
      rows.map((r) => [
        r.screen_id,
        r.shell,
        r.theme,
        r.viewport,
        ...panels.map((p) => r.panel_scores[p]),
        Object.fromEntries(
          Object.entries(r.weights).map(([p, w]) => [PANEL_LABEL[p as Panel] ?? p, w]),
        ),
        r.composite,
        r.product_p0,
        r.product_p1,
      ]),
    ),
    '## 三、下一轮可执行迭代路径（Iteration Path）',
    [
      ...history.map((h, i) => 'R' + (h.round_index ?? i + 1) + ' ' + h.global_average.toFixed(2)),
      'R' + n + ' ' + card.global_average.toFixed(2),
    ].join(' → '),
  );
  for (const severity of ['P0', 'P1', 'P2'] as const) {
    const issues = (
      [
        ['Product', card.product_issues],
        ['Fixture', card.fixture_issues],
        ['Unknown', card.unattributed_issues],
      ] as const
    ).flatMap(([kind, list]) =>
      (list ?? [])
        .filter((i) => i.severity === severity)
        .map((i) => [
          '[' + kind + ']',
          i.screen_ids.join(', '),
          i.summary,
          i.file_line || '待追踪',
          i.fix_hint || '复核该区域',
        ]),
    );
    sections.push(
      '### ' + SEVERITY_LABEL[severity],
      issues.length ? table(['归属', '屏幕', '问题', 'file:line', '行动'], issues) : '无',
    );
  }
  if (card.false_positive_issues?.length)
    sections.push(
      '### Dismissed False Positives（已核实误判 · 不计入扣分与停线）',
      table(
        ['原级别', '屏幕', '原误判描述', '源码依据 (file:line)', '撤回说明'],
        card.false_positive_issues.map((i) => [
          SEVERITY_LABEL[i.severity],
          i.screen_ids.join(', '),
          i.summary,
          i.file_line,
          i.fix_hint,
        ]),
      ),
    );
  sections.push(
    table(
      ['Smart pruning / 像素差异', '结果'],
      [...Object.entries(pruning ?? {}), ...Object.entries(diff).filter(([k]) => k !== 'screens')],
    ),
  );
  if (card.plateau_triggered)
    sections.push('**平台期告警（Plateau）** 连续两轮增幅低于 0.05，请复核后续范围。');
  sections.push('请抽检实机证据，选择通过（Check）、退回（Reject）或指定屏幕定点复拍（Spot-Verify）。');
  return sections.join('\n\n') + '\n';
}
export function generateSpotVerifyReport(
  pairs: { screen_id: string; before: string; after: string; diff?: { changed_ratio: number } }[],
  artifactDir?: string | null,
  title = 'Spot-Verify 定点复拍对比证据',
) {
  const paths = imagePaths(
    pairs.flatMap((p) => [p.before, p.after]),
    artifactDir,
    'spot-verify',
  );
  const sections = ['# ' + title];
  for (const p of pairs) {
    const diff = p.diff ?? diffPngPair(p.before, p.after);
    sections.push(
      '### ' + p.screen_id + ' · 像素变化 ' + (diff.changed_ratio * 100).toFixed(4) + '%',
      carousel(
        [
          ['Before', p.before],
          ['After', p.after],
        ],
        paths,
      ),
    );
  }
  return sections.join('\n\n') + '\n';
}
