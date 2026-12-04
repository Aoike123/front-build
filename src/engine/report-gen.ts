import fs from 'node:fs';
import path from 'node:path';
import { assertUnlinked, childPath, readJson, sha256Hex, sourcePath, writeBytesAtomic, writeJsonAtomic } from './fs-utils.js';
import { normalizeWeights, round } from './scoring.js';
import { diffPngPair, type DiffReport } from './pixel-diff.js';
import { metricLabel, resolveCatalog, t, type Catalog, type MessageKey } from './i18n.js';
import type {
  EvidenceManifest,
  Panel,
  PanelScores,
  PruningPlan,
  Scorecard,
  ScoredIssue,
  SessionMode,
} from '../workflows/types.js';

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
export const BLIND_RUBRICS = {
  P1: ['visual/blind-craft-floor.md', 'visual/blind-polish.md', 'visual/blind-interface-review.md'],
  P2: ['micro/blind-web-design-guidelines.md', 'micro/blind-break-ui.md'],
};

const portable = (p: string) => p.split(path.sep).join('/');
export function copyImages(imagePaths: Iterable<string>, dest: string, sourceRoot?: string): Record<string, string> {
  dest = assertUnlinked(dest);
  fs.mkdirSync(dest, { recursive: true });
  const sources = [...new Set(imagePaths)].map(
    (original) => [original, sourcePath(original, sourceRoot)] as const,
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
export interface ArtifactManifest {
  project_root: string;
  change_id: string;
  run_id: string;
  round: number;
  files: { path: string; sha256: string }[];
}
type ArtifactOwner = Omit<ArtifactManifest, 'files'>;
export function artifactChangeDir(base: string, projectRoot: string, changeId: string) {
  const projectId = sha256Hex(fs.realpathSync.native(projectRoot)).slice(0, 8);
  return childPath(childPath(base, projectId), changeId);
}
export function artifactRoundDir(artifactDir: string, projectRoot: string, changeId: string, round: number) {
  return childPath(artifactChangeDir(childPath(artifactDir, 'frontbuild-shots'), projectRoot, changeId), 'r' + round);
}
export type ArtifactKind = 'judge' | 'spot';
export function artifactManifestFile(roundDir: string, kind: ArtifactKind) {
  return kind === 'spot' ? childPath(childPath(roundDir, 'spot-verify'), 'spot_manifest.json')
    : childPath(roundDir, 'artifact_manifest.json');
}
export function stageImagesToArtifact(images: Iterable<string>, artifactDir: string, owner: ArtifactOwner, sourceRoot?: string, kind: ArtifactKind = 'judge') {
  const file = artifactManifestFile(artifactRoundDir(artifactDir, owner.project_root, owner.change_id, owner.round), kind);
  const dest = path.dirname(file);
  const prior = fs.existsSync(file) ? readJson<ArtifactManifest>(file) : undefined;
  if (prior && (prior.project_root !== owner.project_root || prior.change_id !== owner.change_id || prior.round !== owner.round))
    throw new Error('Artifact manifest ownership mismatch: ' + file);
  const paths = copyImages(images, dest, sourceRoot);
  const files = new Map(prior?.run_id === owner.run_id
    ? prior.files.map((entry) => [entry.path, entry])
    : []);
  for (const p of Object.values(paths)) {
    const name = path.basename(p);
    files.set(name, { path: name, sha256: sha256Hex(fs.readFileSync(p)) });
  }
  writeJsonAtomic(file, { ...owner, files: [...files.values()] } satisfies ArtifactManifest);
  return paths;
}
export function collectRubricInventory(skillRoot: string, enabledPanels: Iterable<Panel>) {
  return Object.fromEntries(
    [...enabledPanels].map((panel) => [
      panel,
      (panel === 'P1' ? BLIND_RUBRICS.P1 : panel === 'P2' ? [...BLIND_RUBRICS.P2, ...RUBRICS.P2] : RUBRICS[panel]).map((rel) => {
        const p = path.resolve(skillRoot, 'rubrics', rel);
        const lines = fs.readFileSync(p, 'utf8').split(/\r\n|[\n\r]/);
        if (lines.at(-1) === '') lines.pop();
        return { path: portable(p), line_count: lines.length };
      }),
    ]),
  );
}
function display(catalog: Catalog, value: unknown): string {
  if (value == null) return '—';
  if (typeof value === 'boolean') return t(catalog, value ? 'yes' : 'no');
  if (Array.isArray(value)) return value.map((v) => display(catalog, v)).join(', ') || '—';
  if (typeof value === 'object')
    return Object.entries(value)
      .map(([k, v]) => metricLabel(catalog, k) + ' · ' + display(catalog, v))
      .join(', ');
  return String(value);
}
function cell(catalog: Catalog, value: unknown) {
  return display(catalog, value)
    .replaceAll('|', '\\|')
    .replace(/[\r\n]+/g, ' ');
}
function table(catalog: Catalog, headers: string[], rows: unknown[][]) {
  if (!rows.length) return t(catalog, 'none');
  return [headers, headers.map(() => '---'), ...rows]
    .map((row) => '| ' + row.map((v) => cell(catalog, v)).join(' | ') + ' |')
    .join('\n');
}
function carousel(catalog: Catalog, cards: [string, string][], paths: Record<string, string>) {
  if (!cards.length) return t(catalog, 'noEvidence');
  const slides = cards.map(([label, p]) => {
    const url = paths[p].replaceAll('<', '%3C').replaceAll('>', '%3E');
    return '![' + cell(catalog, label).replaceAll(']', '\\]') + '](<' + url + '>)';
  });
  return '```carousel\n' + slides.join('\n<!-- slide -->\n') + '\n```';
}
function imagePaths(images: string[], artifactDir: string | null | undefined, owner?: ArtifactOwner, sourceRoot?: string, kind: ArtifactKind = 'judge') {
  if (!artifactDir) return Object.fromEntries(images.map((p) => [p, portable(sourcePath(p, sourceRoot))]));
  if (!owner) throw new Error('Missing artifact owner');
  return stageImagesToArtifact(images, artifactDir, owner, sourceRoot, kind);
}
export interface ReportContract {
  locale?: string;
  round_index: number;
  max_rounds: number;
  next_action: 'spot_verify' | 'await_user_decision' | 'archive' | 'fix_and_continue' | 'stop';
  mode: SessionMode;
  auto: boolean;
  style_anchor_summary?: string;
}

export function nextRoundAction(
  card: Scorecard,
  mode: SessionMode,
  auto: boolean,
  round: number,
  max: number,
): ReportContract['next_action'] {
  if (mode === 'audit') return 'stop';
  if (card.stop_gate_passed) return auto ? 'archive' : 'await_user_decision';
  return card.plateau_triggered || round >= max ? 'stop' : 'fix_and_continue';
}

type DecisionId = 'verify' | 'approve_archive' | 'reject' | 'continue' | 'approve_anyway' | 'extend' | 'accept' | 'start_polish' | 'end';
export interface Decision {
  recommended: DecisionId;
  options: { id: DecisionId; label: string; effect: string; next: { tool: string; args: Record<string, unknown> } }[];
}

export function buildDecision(card: Scorecard, contract: ReportContract): Decision {
  const tr = t.bind(null, resolveCatalog(contract.locale));
  const finish = 'frontbuild_finish', session = 'frontbuild_session';
  const archive = { tool: finish, args: { action: 'archive', user_decision: 'approve' } };
  const status = { tool: session, args: { action: 'status' } };
  const polish = { tool: session, args: { action: 'start', mode: 'polish' } };
  const verify = [...card.screens].sort((a, b) => Number(b.status === 'blocked') - Number(a.status === 'blocked') ||
    a.composite - b.composite).slice(0, 3).map((s) => s.screen_id);
  const options: Record<DecisionId, [MessageKey, MessageKey, Decision['options'][number]['next']]> = {
    verify: ['verifyFirst', 'verifyConsequence', { tool: finish, args: { action: 'spot_verify', screen_ids: verify } }],
    approve_archive: ['archiveDirectly', 'autoConsequence', archive],
    reject: ['reject', 'rejectEffect', status],
    continue: ['continue', 'continueConsequence', { tool: 'frontbuild_fix_gate', args: { action: 'prepare' } }],
    approve_anyway: ['approveAnyway', 'acceptEffect', archive],
    extend: ['extend', 'extendEffect', { tool: session, args: { ...polish.args, max_rounds: Math.max(contract.round_index, contract.max_rounds) + 1 } }],
    accept: ['accept', 'acceptEffect', archive],
    start_polish: ['startPolish', 'polishEffect', polish],
    end: ['endAudit', 'endEffect', status],
  };
  let ids: DecisionId[];
  switch (contract.next_action) {
    case 'spot_verify': ids = ['verify', 'approve_archive', 'reject']; break;
    case 'await_user_decision': ids = ['approve_archive', 'verify', 'reject']; break;
    case 'archive': ids = ['approve_archive']; break;
    case 'fix_and_continue': ids = ['continue', 'approve_anyway', 'verify']; break;
    case 'stop':
      ids = contract.mode === 'audit' ? ['end', 'start_polish'] :
        card.plateau_triggered ? ['accept', 'extend'] : ['extend', 'accept'];
      break;
  }
  return {
    recommended: ids[0],
    options: ids.map((id) => {
      const [label, effect, next] = options[id];
      return { id, label: tr(label), effect: tr(effect, { next: contract.round_index + 1, max: contract.max_rounds }), next };
    }),
  };
}

function renderDecision(card: Scorecard, contract: ReportContract, catalog: Catalog, blocked: boolean) {
  const decision = buildDecision(card, contract);
  return decision.options.map(({ id, label, effect, next }) => {
    const title = id === decision.recommended ? '**' + t(catalog, 'recommended') + ' · ' + label + '**' : label;
    const condition = blocked && next.args.action === 'archive' ? '  \n  ' + t(catalog, 'archiveCondition') : '';
    return '- ' + title + ' — ' + effect + condition;
  }).join('\n');
}

function scoreParts(value: number, threshold: number) {
  const score = round(value);
  const gap = score - threshold;
  const near = round(Math.abs(gap), 12) < 0.01;
  return { near, gap, number: near ? score.toFixed(4) : round(score, 2).toFixed(2) };
}

export function formatScore(value: number, threshold: number, locale?: string): string {
  const { number, near, gap } = scoreParts(value, threshold);
  if (!near) return number;
  const key = gap < 0 ? 'belowThreshold' : gap > 0 ? 'aboveThreshold' : 'atThreshold';
  const distance = Math.abs(gap);
  const gapText = distance && distance < 0.00005 ? distance.toPrecision(2) : distance.toFixed(4);
  return number + ' (' + t(resolveCatalog(locale), key, { gap: gapText }) + ')';
}

const gateText = (threshold: number) => threshold === round(threshold, 2) ? threshold.toFixed(2) : String(threshold);

function groupIssues(issues: ScoredIssue[]) {
  const groups = new Map<string, ScoredIssue[]>();
  for (const issue of issues) {
    const key = JSON.stringify([issue.panel, issue.severity, issue.rule_tag, issue.zone, issue.summary]);
    const group = groups.get(key) ?? [];
    group.push(issue);
    groups.set(key, group);
  }
  return [...groups.values()]
    .map((group) => ({
      ...group[0],
      origins: [...new Set(group.map((i) => i.origin).filter((o) => o !== 'false_positive'))],
      screen_ids: [...new Set(group.flatMap((i) => i.screen_ids))].sort(),
      file_line: [...new Set(group.map((i) => i.file_line).filter(Boolean))].join(', '),
      fix_hint: [...new Set(group.map((i) => i.fix_hint).filter(Boolean))].join(' · '),
    }))
    .sort((a, b) => a.severity.localeCompare(b.severity) || b.screen_ids.length - a.screen_ids.length);
}

export function generateAuditReport(
  card: Scorecard,
  contract: ReportContract,
  skillRoot: string,
  diff: Partial<DiffReport>,
  pruning?: PruningPlan | null,
) {
  const catalog = resolveCatalog(contract.locale);
  const tr = t.bind(null, catalog);
  const grid = (headers: MessageKey[], rows: unknown[][]) =>
    table(
      catalog,
      headers.map((k) => tr(k)),
      rows,
    );
  const panels = card.enabled_panels;
  const multi = panels.length > 1;
  const score = (v?: number) => v === undefined ? null : formatScore(v, card.stop_gate.threshold, catalog);
  const weights = (values: PanelScores) =>
    panels
      .filter((p) => values[p] !== undefined)
      .map((p) => tr(p) + ' ' + Number((values[p]! * 100).toFixed(2)) + '%')
      .join(' · ');
  const inventory = collectRubricInventory(skillRoot, panels);
  const sections = [
    '# ' + tr('auditTitle', { n: contract.round_index }),
    '## ' + tr('reference'),
    grid(
      ['setting', 'value'],
      [
        [tr('locale'), contract.locale ?? 'en'],
        [tr('mode'), tr(contract.mode === 'anchor' ? 'anchorMode' : contract.mode)],
        [tr('auto'), contract.auto],
        [tr('round_index'), contract.round_index],
        [tr('max_rounds'), contract.max_rounds],
        [tr('nextAction'), tr(contract.next_action)],
        [tr('gate'), tr(card.stop_gate.mode) + ' ≥ ' + gateText(card.stop_gate.threshold)],
        [tr('average'), score(card.global_average)],
        [tr('median'), score(card.median)],
        [tr('delta'), card.delta?.toFixed(4)],
      ],
    ),
    '### ' + tr('anchor'),
    contract.style_anchor_summary?.replace(/^/gm, '> ') || tr('noAnchor'),
    '### ' + tr('rubrics'),
    grid(
      ['panel', 'rubricFile', 'lines'],
      panels.flatMap((p) => inventory[p].map((f) => [tr(p), portable(path.relative(skillRoot, f.path)), f.line_count])),
    ),
    tr('bands'),
    ...(multi ? [grid(
      ['profile', 'weights'],
      (['A', 'B'] as const).map((p) => [p, weights(normalizeWeights(panels, p))]),
    )] : []),
    '## ' + tr('matrix'),
    grid(
      [
        'screen', 'shell', 'theme', 'viewport', ...panels, ...(multi ? ['weights' as const] : []), 'composite',
        'productP0', 'productP1', 'captureAndUnattributedBlockers',
      ],
      card.screens.map((r) => [
        r.screen_id,
        r.shell,
        r.theme,
        r.viewport,
        ...panels.map((p) => score(r.panel_scores[p])),
        ...(multi ? [weights(r.weights)] : []),
        score(r.composite),
        r.product_p0,
        r.product_p1,
        r.fixture_blockers + r.unknown_blockers,
      ]),
    ),
    '## ' + tr('parity'),
    grid(
      ['setting', 'group', 'value'],
      [
        ...Object.entries(card.per_shell).map(([k, v]) => [tr('shell'), k, score(v)]),
        ...Object.entries(card.per_theme).map(([k, v]) => [tr('theme'), k, score(v)]),
        [tr('parity_delta'), null, card.parity_delta],
        [tr('parity_warning'), null, card.parity_warning],
      ],
    ),
    '## ' + tr('dismissed'),
    grid(
      ['severity', 'screen', 'original', 'location', 'withdrawal'],
      (card.false_positive_issues ?? []).map((i) => [
        tr(`severity${i.severity}`),
        i.screen_ids,
        i.summary,
        i.file_line,
        i.fix_hint,
      ]),
    ),
    '## ' + tr('pruning'),
    grid(
      ['setting', 'value'],
      [...Object.entries(pruning ?? {}), ...Object.entries(diff).filter(([k]) => k !== 'screens')].map(
        ([k, v]) => [metricLabel(catalog, k), v],
      ),
    ),
  ];
  if (diff.screens && Object.keys(diff.screens).length) {
    sections.push(
      grid(
        ['screen', 'changed_ratio', 'mean_abs_delta', 'same_dimensions', 'prev_size', 'curr_size'],
        Object.entries(diff.screens).map(([id, v]) => [
          id,
          v.changed_ratio,
          v.mean_abs_delta,
          v.same_dimensions,
          v.prev_size,
          v.curr_size,
        ]),
      ),
    );
  }
  return sections.join('\n\n') + '\n';
}

export function generateRoundReport(
  card: Scorecard,
  manifest: EvidenceManifest,
  options: Partial<ReportContract> & { project_root?: string; change_id?: string; run_id?: string },
  _skillRoot: string,
  artifactDir?: string | null,
  diff: Partial<DiffReport> | null = {},
  _pruning?: PruningPlan | null,
  history: { round_index?: number; global_average: number }[] | null = [],
  roundDir?: string,
  stagedPaths?: Record<string, string>,
  previousCard?: Scorecard,
) {
  const catalog = resolveCatalog(options.locale);
  const tr = t.bind(null, catalog);
  const priorAverage = previousCard?.global_average ?? history?.at(-1)?.global_average ??
    (card.delta == null ? undefined : round(card.global_average - card.delta));
  const lastRound = history?.at(-1)?.round_index ?? (history?.length || Number(priorAverage !== undefined));
  const n = options.round_index ?? lastRound + 1;
  const { mode = 'polish', auto = false, max_rounds = 3 } = options;
  const contract = {
    ...options,
    mode,
    auto,
    max_rounds,
    round_index: n,
    next_action: options.next_action ?? nextRoundAction(card, mode, auto, n, max_rounds),
  };
  const rows = [...card.screens].sort(
    (a, b) => b.composite - a.composite || a.screen_id.localeCompare(b.screen_id),
  );
  const evidence = new Map(manifest.screens.map((s) => [s.screen_id, s.path]));
  const staged = stagedPaths ?? imagePaths(
    [...evidence.values(), ...(manifest.filmstrips ?? []), ...(manifest.flow_shots ?? [])],
    artifactDir,
    options.project_root && options.change_id && options.run_id
      ? { project_root: options.project_root, change_id: options.change_id, run_id: options.run_id, round: n } : undefined,
    roundDir,
  );
  const paths = Object.fromEntries(Object.entries(staged).map(([src, target]) => {
    if (!roundDir) return [src, target];
    const relative = path.relative(roundDir, target);
    // Windows cannot form a relative link across volumes. The round retains its own evidence copy.
    return [src, portable(path.isAbsolute(relative) ? path.relative(roundDir, src) : relative)];
  }));
  function shot(id: string, label = id): [string, string] {
    const p = evidence.get(id);
    if (!p) throw new Error('Missing report evidence for ' + id);
    return [label, p];
  }

  const blockers =
    card.blockers?.map((b) =>
      tr(b.code, {
        panel: b.panel ? tr(b.panel) : '',
        subject: b.subject,
        detail: b.detail ?? '',
      }),
    ) ??
    card.blocker_reasons ??
    [];
  const findings = [...(card.product_issues ?? []), ...(card.unattributed_issues ?? [])];
  const issues = groupIssues(findings);
  const fixture = groupIssues(card.fixture_issues ?? []);
  const criticalScreens = new Set(
    [...findings, ...(card.fixture_issues ?? [])]
      .filter((i) => i.severity === 'P0')
      .flatMap((i) => i.screen_ids),
  );
  const all = [...issues, ...fixture];
  const score = (value: number) => formatScore(value, card.stop_gate.threshold, catalog);
  const shown = new Set<string>();
  const major = all.filter((i) => i.severity !== 'P2');
  const count = blockers.length + major.length;
  const blocked = Boolean(blockers.length || card.product_p0 || card.fixture_p0 || card.unknown_p0);
  const screenStates = rows.map((r) => {
    const affected = major.filter((i) => i.screen_ids.includes(r.screen_id));
    const flows =
      r.flow_blocker_count ??
      Number(r.sanity?.state_ready === false) + Number(Boolean(r.sanity?.capture_error));
    const isBlocked = flows > 0 || criticalScreens.has(r.screen_id);
    const status = r.status ? ({ blocked: 'screenBlocked', work: 'screenWork', pass: 'screenPass' } as const)[r.status] : isBlocked
      ? 'screenBlocked'
      : affected.length || r.composite < card.stop_gate.threshold
        ? 'screenWork'
        : 'screenPass';
    return { row: r, status, count: affected.length + flows } as const;
  });
  const verdict = tr(blocked ? 'blocked' : card.stop_gate_passed ? 'passed' : 'notPassed');
  const alert = blocked ? 'CAUTION' : card.stop_gate_passed ? 'TIP' : 'WARNING';
  const sections = [
    '# ' + tr('roundTitle', { n, verdict }),
    tr('panelsSubtitle', { panels: card.enabled_panels.map((p) => tr(p)).join(' · ') }),
    '> [!' +
      alert +
      ']\n> ' +
      tr('summary', {
        average: score(card.global_average),
        threshold: gateText(card.stop_gate.threshold),
        count,
        passing: card.screen_pass_count ?? screenStates.filter((s) => s.status === 'screenPass').length,
        total: rows.length,
      }),
    '## ' + tr('decision'),
    renderDecision(card, contract, catalog, blocked),
  ];
  if (previousCard) sections.push('## ' + tr('compared'));
  if (priorAverage !== undefined && card.global_average < priorAverage)
    sections.push('> [!WARNING]\n> ' + tr('averageDropped', { before: score(priorAverage), after: score(card.global_average) }));
  if (previousCard) {
    const indexIssues = (c: Scorecard) => {
      const indexed = new Map<string, string>();
      for (const i of [...c.product_issues, ...c.fixture_issues, ...c.unattributed_issues]) {
        for (const sid of i.screen_ids.length ? i.screen_ids : ['']) {
          const key = JSON.stringify([i.panel, i.rule_tag, i.zone ?? '', sid]);
          indexed.set(key, [tr(i.panel), i.rule_tag, i.zone, sid, i.summary].filter(Boolean).join(' · '));
        }
      }
      return indexed;
    };
    const prior = indexIssues(previousCard), current = indexIssues(card);
    const changes = [
      ['fixedIssues', [...prior].filter(([key]) => !current.has(key))],
      ['newIssues', [...current].filter(([key]) => !prior.has(key))],
      ['persistingIssues', [...current].filter(([key]) => prior.has(key))],
    ] as const;
    for (const [key, entries] of changes)
      sections.push('### ' + tr(key) + ' (' + entries.length + ')', entries.map(([, v]) => '- ' + cell(catalog, v)).join('\n') || tr('none'));
  }
  sections.push('## ' + tr('mustFix'));
  if (blockers.length)
    sections.push('### ' + tr('flowBlockers'), blockers.map((s) => '- ' + cell(catalog, s)).join('\n'));
  let number = 0;
  function issueCards(list: typeof issues, heading = '### ') {
    for (const i of list) {
      sections.push(
        heading + ++number + '. ' + cell(catalog, i.summary),
        [
          '- ' +
            [
              '**' + tr('issueSeverity') + '** ' + tr(`severity${i.severity}`),
              '**' + tr('panel') + '** ' + tr(i.panel),
              '**' + tr('origin') + '** ' + i.origins.map((o) => tr(o)).join(', '),
            ].join(' · '),
          '- **' + tr('affected', { count: i.screen_ids.length }) + '** ' + display(catalog, i.screen_ids),
          '- **' + tr('zone') + '** ' + (i.zone || '—'),
          '- **' + tr('location') + '** ' + (i.file_line ? '`' + i.file_line + '`' : tr('notLocated')),
          '- ' + tr('suggestion') + ' · ' + (i.fix_hint || tr('reviewArea')),
        ].join('\n'),
      );
      if (i.screen_ids.length) {
        const visible = i.screen_ids.slice(0, 3);
        visible.forEach((id) => shown.add(id));
        sections.push(
          carousel(
            catalog,
            visible.map((id) => shot(id)),
            paths,
          ),
        );
      }
    }
  }
  issueCards(issues.filter((i) => i.severity !== 'P2'));
  const fixtureMajor = fixture.filter((i) => i.severity !== 'P2');
  if (fixtureMajor.length) {
    sections.push('### ' + tr('fixture'));
    issueCards(fixtureMajor, '#### ');
  }
  if (!count) sections.push(tr('none'));
  sections.push('## ' + tr('detailSuggestions'));
  function detailList(items: typeof issues) {
    return items
      .filter((i) => i.severity === 'P2')
      .map(
        (i) =>
          '- ' +
          [tr(i.panel), ...i.origins.map((o) => tr(o)), i.screen_ids.join(', '), i.summary, i.fix_hint]
            .filter(Boolean)
            .map((v) => cell(catalog, v))
            .join(' · '),
      )
      .join('\n');
  }
  const details = detailList(issues);
  const fixtureDetails = detailList(fixture);
  if (details) sections.push(details);
  if (fixtureDetails) sections.push('### ' + tr('fixture'), fixtureDetails);
  if (!details && !fixtureDetails) sections.push(tr('none'));
  sections.push(
    '## ' + tr('screenStatus'),
    table(
      catalog,
      [tr('screen'), tr('composite'), tr('status'), tr('count')],
      screenStates.map(({ row, status, count }) => [
        row.screen_id + '<br>' + [row.shell, row.theme, row.viewport].join(' · '),
        score(row.composite),
        tr(status),
        count,
      ]),
    ),
    '## ' + tr('trend'),
  );
  const priorPoints = history?.length ? history : priorAverage === undefined ? [] : [{ round_index: n - 1, global_average: priorAverage }];
  const points = [...priorPoints, { round_index: n, global_average: card.global_average }];
  sections.push(
    points.length === 1
      ? tr('firstRound')
      : [
          '```mermaid',
          'xychart-beta',
          '    x-axis [' + points.map((p, i) => 'R' + (p.round_index ?? i + 1)).join(', ') + ']',
          '    y-axis "' + tr('average') + '" ' + round(Math.max(0, Math.min(...points.map((p) => p.global_average)) - 0.5)) + ' --> 10',
          '    line [' + points.map((p) => scoreParts(p.global_average, card.stop_gate.threshold).number).join(', ') + ']',
          '```',
        ].join('\n'),
  );
  if (points.length > 1)
    sections.push(points.map((p, i) => 'R' + (p.round_index ?? i + 1) + ' · ' + score(p.global_average)).join(' / '));

  sections.push('## ' + tr('evidence'));
  const viewports = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!viewports.has(row.domain)) viewports.set(row.domain, new Set());
    viewports.get(row.domain)!.add(row.viewport);
  }
  const threshold = card.stop_gate.threshold;
  const best = screenStates.filter((s) => !shown.has(s.row.screen_id) && s.status === 'screenPass').slice(0, 3).map((s) => s.row);
  const groups: [MessageKey, typeof rows][] = [
    ['best', best],
    ['near', rows.filter((r) => !shown.has(r.screen_id) && r.composite >= threshold - 0.7 && r.composite < threshold).slice(0, 3)],
    [
      'changed',
      rows.filter(
        (r) => (diff?.screens?.[r.screen_id]?.changed_ratio ?? 0) > 0 || viewports.get(r.domain)!.size > 1,
      ),
    ],
    [
      'lowest',
      screenStates
        .filter((s, i) => s.status === 'screenBlocked' || (i >= rows.length - 3 && !best.includes(s.row)))
        .map((s) => s.row),
    ],
  ];
  for (const [title, group] of groups) {
    const unique = group.filter((r) => !shown.has(r.screen_id));
    if (!unique.length) continue;
    unique.forEach((r) => shown.add(r.screen_id));
    sections.push(
      '### ' + tr(title),
      carousel(
        catalog,
        unique.map((r) => shot(r.screen_id, r.screen_id + ' · ' + score(r.composite))),
        paths,
      ),
    );
  }
  for (const k of ['filmstrips', 'flow_shots'] as const) {
    if (manifest[k]?.length)
      sections.push(
        '### ' + tr(k),
        carousel(
          catalog,
          manifest[k].map((p) => [path.parse(p).name, p]),
          paths,
        ),
      );
  }
  if (card.plateau_triggered) sections.push(tr('plateau'));
  const auditName = 'frontbuild-r' + n + '.audit.md';
  sections.push('[' + auditName + '](./' + auditName + ')');
  return sections.join('\n\n') + '\n';
}

export function generateSpotVerifyReport(
  pairs: { screen_id: string; before: string; after: string; diff?: { changed_ratio: number } }[],
  artifactDir?: string | null,
  locale?: string,
  owner?: ArtifactOwner,
  reportDir?: string,
  generatedFiles?: string[],
  conclusion?: { all_refreshed?: boolean; blockers_cleared?: number },
) {
  const catalog = resolveCatalog(locale);
  const images = pairs.flatMap((p) => [p.before, p.after]);
  const paths = imagePaths(images, artifactDir, owner, undefined, 'spot');
  if (owner && artifactDir && generatedFiles) generatedFiles.push(...Object.values(paths),
    artifactManifestFile(artifactRoundDir(artifactDir, owner.project_root, owner.change_id, owner.round), 'spot'));
  if (reportDir) for (const p of images) paths[p] = portable(path.relative(reportDir, paths[p]));
  const sections = ['# ' + t(catalog, 'spotTitle')];
  for (const p of pairs) {
    const diff = p.diff ?? diffPngPair(p.before, p.after);
    sections.push(
      '### ' +
        p.screen_id +
        ' · ' +
        t(catalog, 'pixelChange', { percent: (diff.changed_ratio * 100).toFixed(4) }),
      carousel(
        catalog,
        [
          [t(catalog, 'before'), p.before],
          [t(catalog, 'after'), p.after],
        ],
        paths,
      ),
    );
  }
  const refreshed = conclusion?.all_refreshed ?? pairs.length > 0;
  sections.push('## ' + t(catalog, 'conclusion'), [
    t(catalog, 'refreshed') + ' · ' + t(catalog, refreshed ? 'yes' : 'no'),
    t(catalog, 'clearedCount', { count: conclusion?.blockers_cleared ?? 0 }),
  ].join('  \n'), t(catalog, refreshed ? 'spotNext' : 'spotRetry'));
  return sections.join('\n\n') + '\n';
}
