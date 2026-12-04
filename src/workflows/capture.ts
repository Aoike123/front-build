import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  childPath,
  createRunId,
  readJson,
  runCommand,
  sha256Hex,
  writeJsonAtomic,
  writeBytesAtomic,
} from '../engine/fs-utils.js';
import { evidenceDigest, matchesEvidenceDigest, loadManifest, readManifestFile, mergePrunedManifest, copyProbeReports, probeReports, SCREEN_ID_RE } from '../engine/manifest.js';
import { checkPngSanity, compareRounds, stripPngMetadata, type DiffReport } from '../engine/pixel-diff.js';
import { buildSemanticSlices, computePruningPlan, normalizeWeights, PROBES } from '../engine/scoring.js';
import { copyImages } from '../engine/report-gen.js';
import { lintStyleAnchor } from '../engine/anchor-lint.js';
import { captureWorkspaceSnapshot, withArchiveLock, workspaceSha } from '../engine/spec-baseline.js';
import {
  anchorPath,
  inProject,
  normalizePanels,
  packet,
  restorePacket,
  positive,
  projectHome,
  roundDir,
  saveSession,
  sessionState,
} from './session.js';
import { workflowState, assertAllowed } from './state.js';
import { verifiedFix } from './fix-gate.js';
import type {
  CaptureSanity,
  Command,
  EvidenceManifest,
  FrontbuildCaptureInput,
  LaneEntry,
  Panel,
  P1ScreenEval,
  P1Calibration,
  P2BlindPhase1,
  P2TracePhase2,
  P3Lifecycle,
  P4Motion,
  P5Usability,
  MicroVerdict,
  RoundState,
  Scorecard,
  TracedDefect,
} from './types.js';

export const reports = probeReports;
export const probeKinds = { P3: 'p3', P4: 'p4', P5: 'p5' } as const;
export type Probe = keyof typeof reports;
export type Probes = { P3?: P3Lifecycle; P4?: P4Motion; P5?: P5Usability };
export const probeKeys = Object.keys(reports) as Probe[];
export interface VerdictCache {
  run_id?: string;
  style_anchor_sha256: string;
  enabled_panels: Panel[];
  screen_hashes: Record<string, string>;
  p1_screens: Record<string, P1ScreenEval>;
  p2_verdicts: Record<string, MicroVerdict>;
  p2_traced_defects: TracedDefect[];
  p1_adjustments: Record<string, P1Calibration['adjustments'][number]>;
  probes: Probes;
  capture_workspace_sha?: string;
  reusable?: boolean;
  capture_head?: string;
  workspace_snapshot?: string[];
  head?: string;
}
export interface AuditRound extends RoundState {
  original_screen_hashes: Record<string, string>;
  panels: Panel[];
  anchor: string;
  style_anchor_sha256: string;
  capture_workspace_sha: string;
  capture_workspace_snapshot: string[];
  capture_head: string;
  neutral_dir: string;
  aliases: Record<string, string>;
  slices: { slice_id: string; screen_ids: string[] }[];
  cached_ids: string[];
  cached_probes: Probe[];
  cache?: VerdictCache;
  screen_hashes: Record<string, string>;
  diff: DiffReport;
  changed_files: string[];
  artifact_dir: string;
  phase1?: P2BlindPhase1[];
  traced?: P2TracePhase2[];
  probes?: Probes;
  trace_key?: string;
  next_action?: string;
  pending_tasks?: ReturnType<typeof packet>[];
  receipt?: { step: string; digest: string; response: Record<string, unknown> };
}
export function revision(root: string) {
  const r = spawnSync('git', ['-C', root, 'rev-parse', '--verify', 'HEAD'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return r.stdout?.trim() ?? '';
}
function hashScreens(manifest: EvidenceManifest, neutral: boolean) {
  return Object.fromEntries(manifest.screens.map((screen) => {
    const bytes = fs.readFileSync(screen.path);
    return [screen.screen_id, sha256Hex(neutral ? stripPngMetadata(bytes) : bytes)];
  }));
}
// The judge compares both the staged visual content and the anonymous copies against these hashes.
export const hashes = (manifest: EvidenceManifest) => hashScreens(manifest, true);
export const byId = (m: EvidenceManifest) => Object.fromEntries(m.screens.map((s) => [s.screen_id, s.path]));

function blindSanity(sanity: CaptureSanity = {}) {
  const fields = ['viewport', 'dpr', 'fonts_ready', 'state_ready', 'layout_shift', 'overflow_px', 'contrast_samples'] as const;
  return Object.fromEntries(fields.flatMap((key): [string, unknown][] => {
    const value = sanity[key];
    if (key === 'viewport' && typeof value === 'string' && /^\d+x\d+$/.test(value)) return [[key, value]];
    if (key === 'contrast_samples' && Array.isArray(value) && value.every(Number.isFinite)) return [[key, value]];
    return typeof value === 'boolean' || Number.isFinite(value) ? [[key, value]] : [];
  }));
}
export function cleanNeutral(state: AuditRound) {
  if (!state.neutral_dir || !fs.existsSync(state.neutral_dir)) return;
  const temp = fs.realpathSync.native(os.tmpdir());
  if (
    path.dirname(state.neutral_dir) !== temp ||
    path.basename(state.neutral_dir) !== 'frontbuild-visual-' + state.run_id
  )
    throw new Error('Invalid neutral directory');
  const dir = childPath(temp, path.basename(state.neutral_dir));
  // Only remove our own generated image names. Never recursively delete a path from a checkpoint.
  for (const e of fs.readdirSync(dir)) {
    if (!/^image-[1-9]\d*\.png$/.test(e)) throw new Error('Unexpected neutral directory entry');
    fs.unlinkSync(childPath(dir, e));
  }
  fs.rmdirSync(dir);
}
export function blindScreens(state: AuditRound, slice: AuditRound['slices'][number], telemetry = false) {
  return slice.screen_ids.map((alias) => {
    const s = state.manifest.screens.find((s) => state.aliases[s.screen_id] === alias)!;
    return {
      screen_id: alias,
      image: childPath(state.neutral_dir, alias.replace('screen-', 'image-') + '.png'),
      theme: s.theme,
      ...(/^\d+x\d+$/.test(s.viewport) ? { viewport: s.viewport } : {}),
      ...(telemetry ? { sanity: blindSanity(s.sanity) } : {}),
    };
  });
}

function expandShellRoundDir(command: string) {
  const win = process.platform === 'win32',
    variable = win ? '%FRONTBUILD_ROUND_DIR%' : '$FRONTBUILD_ROUND_DIR';
  let quote = '',
    out = '';
  for (let i = 0; i < command.length; ) {
    if (command.startsWith('{round_dir}', i)) {
      out +=
        quote === '"' ? variable : quote === "'" ? "'" + '"' + variable + '"' + "'" : '"' + variable + '"';
      i += '{round_dir}'.length;
      continue;
    }
    const c = command[i++];
    out += c;
    if ((win ? c === '^' && !quote : c === '\\' && quote !== "'") && i < command.length) out += command[i++];
    else if (c === quote) quote = '';
    else if (!quote && (c === '"' || (!win && c === "'"))) quote = c;
  }
  return out;
}
export function formatLaneCommands(
  entries: LaneEntry[],
  panels: Panel[],
  dir: string,
  pruning: boolean,
  retained: string[],
  skipped: Panel[],
): Command[] {
  const only = pruning && retained.length ? ['--only', [...retained].sort().join(',')] : [];
  if (only.length && retained.some((s) => !SCREEN_ID_RE.test(s)))
    throw new Error('Invalid screen ID for --only');
  const noStatic = pruning && !retained.length;
  const skip = new Set<Panel>(skipped);
  if (noStatic) {
    skip.add('P1');
    skip.add('P2');
  }
  const flags = skip.size ? ['--skip-panels', [...skip].sort().join(',')] : [];
  const commands: Command[] = [];
  for (const entry of entries) {
    const opts = typeof entry === 'object' && !Array.isArray(entry) ? entry : { cmd: entry };
    const active = (opts.panels?.length ? normalizePanels(opts.panels) : panels).filter((p) =>
      panels.includes(p),
    );
    if (!active.length || active.every((p) => skip.has(p))) continue;
    const cmd = opts.cmd,
      raw = typeof cmd === 'string' ? cmd : cmd.join(' ');
    const supportsPanels = opts.supports_panels || raw.includes('{panels_flag}');
    if (
      noStatic &&
      !supportsPanels &&
      (raw.includes('static_capture') || (!opts.panels && raw.includes('{only_flag}')))
    )
      continue;
    if (noStatic && opts.panels && !supportsPanels && active.some((p) => p === 'P1' || p === 'P2'))
      throw new Error('Mixed lane requires supports_panels');
    let result: Command = typeof cmd === 'string' ? cmd : [...cmd];
    for (const [token, parts, append] of [
      ['{only_flag}', only, opts.supports_only],
      ['{panels_flag}', flags, supportsPanels],
    ] as const) {
      if (Array.isArray(result)) {
        if (result.includes(token)) result = result.flatMap((a) => (a === token ? parts : a));
        else if (append) result.push(...parts);
      } else if (result.includes(token)) result = result.replaceAll(token, parts.join(' '));
      else if (append && parts.length) result += ' ' + parts.join(' ');
    }
    // String commands retain the caller's shell quoting. Expand the path through
    // an environment variable, so project directory names never become shell code.
    if (typeof result === 'string') {
      result = expandShellRoundDir(result).trim();
    } else result = result.map((arg) => arg.replaceAll('{round_dir}', () => dir));
    if (result.length) commands.push(result);
  }
  return commands;
}
export async function runLanes(
  parallel: Command[],
  serial: Command[],
  root: string,
  dir: string,
  max: number,
  signal?: AbortSignal,
) {
  const controller = new AbortController(),
    abort = () => controller.abort(signal?.reason);
  signal?.throwIfAborted();
  signal?.addEventListener('abort', abort, { once: true });
  const isolate = parallel.length + serial.length > 1;
  const lanePaths = isolate
    ? parallel.map((_, i) => childPath(dir, 'lane-' + i + '.manifest.json')) : [];
  const shared = childPath(dir, 'evidence_manifest.json');
  const publications: string[] = [];
  function collect(paths: string[]) {
    const published = paths.filter((file) => fs.existsSync(file));
    if (!published.length) return false;
    publications.push(...published);
    if (fs.existsSync(shared)) published.unshift(shared);
    // All publications share a base directory. A serial probe may still need to write a referenced report.
    const manifests = published.map(readManifestFile);
    writeJsonAtomic(shared, combineLaneManifests(manifests, path.basename(dir)));
    return true;
  }
  const run = (c: Command, manifestPath?: string) =>
    runCommand(c, root, {
      signal: controller.signal,
      env: {
        ...process.env, FRONTBUILD_ROUND_DIR: dir,
        ...(manifestPath && { FRONTBUILD_MANIFEST_PATH: manifestPath, FRONTBUILD_LANE_RUN_ID: createRunId() }),
      },
    });
  let next = 0;
  try {
    const workers = Array.from({ length: Math.min(4, max, parallel.length) }, async () => {
      while (next < parallel.length) {
        controller.signal.throwIfAborted();
        try {
          const i = next++;
          await run(parallel[i], lanePaths[i]);
        } catch (e) {
          if (!controller.signal.aborted) controller.abort(e);
          throw e;
        }
      }
    });
    await Promise.allSettled(workers);
    controller.signal.throwIfAborted();
    let collected = collect(lanePaths);
    for (const [i, c] of serial.entries()) {
      const output = isolate ? childPath(dir, 'serial-' + i + '.manifest.json') : undefined;
      await run(c, output);
      if (output && collect([output])) collected = true;
    }
    return { combined: collected ? shared : undefined, publications };
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

export function combineLaneManifests(manifests: EvidenceManifest[], run_id: string): EvidenceManifest {
  if (manifests.length === 1) {
    const [manifest] = manifests;
    return manifest.fixture_paths ? { ...manifest, fixture_paths: [...new Set(manifest.fixture_paths)] } : manifest;
  }
  const combined: EvidenceManifest = {
    schema_version: '2.0', tier: manifests[0].tier, run_id, generated_at: new Date().toISOString(),
    screens: manifests.flatMap((m) => m.screens),
  };
  if (new Set(combined.screens.map((s) => s.screen_id)).size !== combined.screens.length)
    throw new Error('Duplicate screen_id across fixture lanes');
  for (const key of Object.values(reports)) {
    const files = new Set(manifests.flatMap((m) => m[key] ? [m[key]] : []));
    if (files.size > 1) throw new Error('Conflicting ' + key + ' across fixture lanes');
    if (files.size) combined[key] = [...files][0];
  }
  for (const key of ['filmstrips', 'flow_shots'] as const)
    combined[key] = [...new Set(manifests.flatMap((m) => m[key] ?? []))];
  if (manifests.some((m) => m.fixture_paths))
    combined.fixture_paths = [...new Set(manifests.flatMap((m) => m.fixture_paths ?? []))];
  return combined;
}

export async function capture(input: FrontbuildCaptureInput, signal?: AbortSignal) {
  return withArchiveLock(projectHome(input.project_root), () => captureRound(input, signal), signal);
}
async function captureRound(input: FrontbuildCaptureInput, signal?: AbortSignal) {
  const session = sessionState(input),
    root = session.project_root;
  const { phase, target, archivedRound } = workflowState(session);
  if (phase === 'archived') throw new Error('Change already archived at round ' + archivedRound);
  assertAllowed(phase, 'capture');
  const n = positive(input.round_index ?? target, 'round_index');
  if (n > session.max_rounds || (session.mode === 'audit' && n > 1))
    throw new Error('Capture exceeds round limit');
  const decisionRound = phase === 'awaiting_user_decision' && n === target + 1;
  if (n !== target && !decisionRound) throw new Error('Unexpected capture round ' + n);
  const currentDir = roundDir(session, n);
  const previousState = n > 1 ? childPath(roundDir(session, n - 1), 'round_state.json') : undefined;
  const needsFix = session.mode === 'polish' && previousState && fs.existsSync(previousState) &&
    readJson<AuditRound>(previousState).next_action === 'fix_and_continue';
  if ((needsFix || fs.existsSync(childPath(currentDir, 'ownership.json'))) && !verifiedFix(root, currentDir))
    throw new Error('Workspace changed since fix verification');
  const run_id = createRunId();
  const dir = childPath(childPath(currentDir, 'runs'), run_id);
  const panels = input.enabled_panels ? normalizePanels(input.enabled_panels) : session.panels;
  normalizeWeights(panels);
  const max = positive(input.max_concurrency ?? 4, 'max_concurrency'),
    sliceSize = positive(input.max_per_slice ?? 10, 'max_per_slice');
  const anchorFile = anchorPath(root);
  const anchor = fs.existsSync(anchorFile) ? fs.readFileSync(anchorFile, 'utf8') : '';
  if (panels.includes('P1')) {
    const lint = lintStyleAnchor(anchor);
    if (!anchor.trim() || !lint.ok) throw new Error('Invalid style anchor: ' + lint.errors.join(', '));
  }
  const anchorHash = anchor ? sha256Hex(anchor) : '';
  const previous = n > 1 ? roundDir(session, n - 1) : childPath(projectHome(root), 'baseline');
  const priorPath = childPath(previous, 'evidence_manifest.json');
  const prior = fs.existsSync(priorPath) ? loadManifest(priorPath, [root]) : undefined;
  const currentWorkspace = captureWorkspaceSnapshot(root);
  const currentHead = revision(root);
  const statePath = childPath(currentDir, 'round_state.json');
  const oldState = fs.existsSync(statePath) ? readJson<AuditRound>(statePath) : undefined;
  const request = { ...input, project_root: root, change_id: session.change_id, round_index: n };
  const supplied = input.manifest_path ? inProject(root, input.manifest_path) : undefined;
  function inputDigest() {
    if (!supplied || !fs.existsSync(supplied)) return null;
    const files = new Set([supplied]);
    const raw = loadManifest(supplied, [root], files);
    for (const screen of raw.screens) files.add(screen.path);
    return [...files].sort().map((p) => [p, fs.existsSync(p) ? sha256Hex(fs.readFileSync(p)) : null]);
  }
  const requestDigest = (workspace: string[], head: string) => sha256Hex(JSON.stringify(
    [request, workspace, head, anchorHash, inputDigest()], (_k, v) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]])) : v,
  ));
  // Reports and spot evidence can be published inside the project after capture.
  if (oldState?.request_digest &&
      oldState.request_digest === requestDigest(oldState.capture_workspace_snapshot, currentHead) &&
      workspaceSha(currentWorkspace, oldState.generated_paths) ===
        workspaceSha(oldState.capture_workspace_snapshot, oldState.generated_paths))
    return { run_id: oldState.run_id, round_index: n, tasks: oldState.pending_tasks?.map((t) => restorePacket(t, session.locale)) ?? [],
      next_action: oldState.next_action ?? oldState.step,
      ...(oldState.step === 'trace' ? { evidence_key: oldState.trace_key ?? oldState.run_id } : {}) };
  const ids = input.declared_screens?.map((s) => (typeof s === 'string' ? s : s.screen_id));
  const expected = input.expected_changed ?? [];
  const declared = [
    ...new Set(ids ?? [...(n > 1 ? (prior?.screens.map((s) => s.screen_id) ?? []) : []), ...expected]),
  ];
  let changed = input.changed_files ?? [],
    cache: VerdictCache | undefined,
    pruned: string[] = [],
    cachedProbes: Probe[] = [];
  const cachePath = childPath(previous, 'verdict_cache.json'),
    scorePath = childPath(previous, 'scorecard.json');
  if (
    n > 1 &&
    prior &&
    input.enable_pruning !== false &&
    fs.existsSync(cachePath) &&
    fs.existsSync(scorePath)
  ) {
    const c = readJson<VerdictCache>(cachePath);
    const previousRoundPath = childPath(previous, 'round_state.json');
    const previousRound = fs.existsSync(previousRoundPath)
      ? readJson<AuditRound>(previousRoundPath)
      : undefined;
    c.p1_screens ??= {};
    c.p2_verdicts ??= {};
    c.p2_traced_defects ??= [];
    c.p1_adjustments ??= {};
    c.probes ??= {};
    c.screen_hashes ??= {};
    if (c.workspace_snapshot) {
      const a = new Set(c.workspace_snapshot),
        b = new Set(currentWorkspace);
      changed = [
        ...changed,
        ...new Set([...a, ...b].filter((x) => !a.has(x) || !b.has(x)).map((x) => String(JSON.parse(x)[0]))),
      ];
    }
    if (
      previousRound?.step === 'done' && c.run_id === previousRound.run_id &&
      matchesEvidenceDigest(prior, previousRound.manifest, previousRound.evidence_digest) &&
      c.reusable === true &&
      c.capture_workspace_sha === sha256Hex(JSON.stringify(c.workspace_snapshot)) &&
      c.style_anchor_sha256 === anchorHash &&
      c.head === currentHead &&
      panels.every((p) => c.enabled_panels.includes(p))
    ) {
      cache = c;
      const card = readJson<Scorecard>(scorePath);
      const priorScreens = new Map(prior.screens.map((s) => [s.screen_id, s]));
      card.screens = card.screens
        .filter((s) => priorScreens.has(s.screen_id))
        .map((s) => ({ ...s, source_paths: priorScreens.get(s.screen_id)!.source_paths ?? [] }));
      const plan = computePruningPlan(
        card,
        changed,
        {
          expected_changed: [
            ...expected,
            ...Object.values(c.p2_verdicts)
              .filter((v) => v.status === 'blocked')
              .map((v) => v.screen_id),
          ],
        },
        session.profile.shared_globs,
        session.stop_gate.threshold,
      );
      const oldHashes = hashScreens(prior, false);
      pruned = plan.pruned_screens.filter(
        (id) =>
          declared.includes(id) &&
          oldHashes[id] === c.screen_hashes[id] &&
          (!panels.includes('P1') || Object.hasOwn(c.p1_screens, id)) &&
          (!panels.includes('P2') || Object.hasOwn(c.p2_verdicts, id)),
      );
      const normal = (p: string) => path.posix.normalize(p.replaceAll('\\', '/'));
      const changes = new Set(changed.map(normal));
      const touchesInput = (v: object) =>
        ['fixture_paths', 'source_paths'].some((k) => {
          const names = (v as Record<string, unknown>)[k];
          return Array.isArray(names) && names.some((n) => typeof n === 'string' && changes.has(normal(n)));
        });
      const codeChanged =
        [...changes].some((p) =>
          /(?:^|\/)(?:src|sources?|fixtures?|probes?|static_capture|run_fixtures|\w+_probe)(?:[./_-]|$)/i.test(
            p,
          ),
        ) || prior.screens.some(touchesInput);
      if (
        !plan.shared_layer_touched &&
        !codeChanged &&
        !touchesInput(prior) &&
        declared.every((id) => Object.hasOwn(oldHashes, id)) &&
        prior.screens.every((s) => declared.includes(s.screen_id))
      ) {
        cachedProbes = probeKeys.filter((p) => {
          const probe = c.probes[p];
          if (!probe || !prior[reports[p]] || !panels.includes(p) || !plan.pruned_panels.includes(p))
            return false;
          const entries = 'flow_results' in probe ? probe.flow_results : probe.probe_results;
          return (
            !touchesInput(probe) &&
            entries.length > 0 &&
            entries.every((e) => {
              const key = 'flow_id' in e ? e.flow_id : e.probe_id;
              const mapped = [
                ...e.mapped_screens,
                ...prior.screens.filter((s) => s[PROBES[p][0]]?.includes(key)).map((s) => s.screen_id),
              ];
              return (
                e.status !== 'BLOCKER' &&
                !touchesInput(e) &&
                mapped.length > 0 &&
                mapped.every((id) => pruned.includes(id))
              );
            })
          );
        });
      }
    }
  }
  const active = !!(pruned.length || cachedProbes.length),
    retained = declared.filter((id) => !pruned.includes(id));
  const lanes = input.fixture_lanes ?? session.profile.fixture_lanes;
  const format = (l: LaneEntry[]) => formatLaneCommands(l, panels, dir, active, retained, cachedProbes);
  const parallel = format(lanes.parallel),
    serial = format(lanes.serial);
  fs.mkdirSync(dir, { recursive: true });
  const manifestFile = supplied ?? childPath(dir, 'evidence_manifest.json');
  const executes = parallel.length + serial.length > 0;
  const time = (p: string) => fs.statSync(p, { bigint: true }).mtimeNs;
  const existing = executes && fs.existsSync(manifestFile) ? loadManifest(manifestFile, [root]) : undefined;
  const previousTime = existing && time(manifestFile);
  const previousPngs = new Map(
    existing?.screens
      .filter((s) => fs.existsSync(s.path))
      .map((s) => [s.path, { time: time(s.path), hash: sha256Hex(fs.readFileSync(s.path)) }]),
  );
  let floor = 0n;
  if (executes) {
    const stamp = childPath(dir, '.capture-floor-' + createRunId());
    fs.writeFileSync(stamp, '', { flag: 'wx' });
    try {
      floor = time(stamp);
    } finally {
      fs.unlinkSync(stamp);
    }
  }
  const { combined: collected } = await runLanes(parallel, serial, root, dir, max, signal);
  const synth =
    prior &&
    active &&
    !retained.length &&
    !parallel.length &&
    !serial.length &&
    probeKeys.every((p) => !panels.includes(p) || cachedProbes.includes(p)) &&
    (!supplied || !!(lanes.parallel.length + lanes.serial.length));
  const manifests = collected && collected !== manifestFile ? [loadManifest(collected, [root])] : [];
  if (!synth && (!manifests.length || fs.existsSync(manifestFile))) {
    const shared = loadManifest(manifestFile, [root]);
    const stamp = time(manifestFile);
    const refreshed =
      existing &&
      ((shared.run_id && shared.run_id !== existing.run_id) || shared.generated_at !== existing.generated_at);
    if (!executes || refreshed || (stamp >= floor && (previousTime === undefined || stamp > previousTime)))
      manifests.push(shared);
    else if (!manifests.length) throw new Error('Fixture did not refresh manifest');
  }
  let manifest: EvidenceManifest = synth
    ? { schema_version: '2.0', tier: prior!.tier, generated_at: new Date().toISOString(), screens: [] }
    : combineLaneManifests(manifests, run_id);
  if (executes) {
    for (const screen of manifest.screens) {
      const old = previousPngs.get(screen.path);
      const hash = sha256Hex(fs.readFileSync(screen.path));
      const mtime = time(screen.path);
      if (!(old && old.hash !== hash) && !(mtime >= floor && (!old || mtime > old.time)))
        throw new Error('Fixture did not refresh PNG: ' + screen.screen_id);
    }
  }
  if (active && prior) {
    const refreshed = manifest.screens.filter(
      (s) =>
        pruned.includes(s.screen_id) &&
        sha256Hex(fs.readFileSync(s.path)) !== cache?.screen_hashes[s.screen_id],
    );
    cachedProbes = cachedProbes.filter((p) => !refreshed.length && !manifest[reports[p]]);
    manifest = mergePrunedManifest(prior, manifest, pruned, cachedProbes);
  }
  const present = new Set(manifest.screens.map((s) => s.screen_id));
  for (const id of ids ?? (cache ? declared : expected)) {
    if (!present.has(id)) throw new Error('Missing retained/declared screen: ' + id);
  }
  if (!present.size) throw new Error('Empty evidence manifest');
  const paths = manifest.screens.map((s) => s.path);
  const sanity = checkPngSanity([...new Set(paths.map((p) => fs.realpathSync.native(p)))]);
  writeJsonAtomic(childPath(dir, 'png_sanity.json'), sanity);
  if (!sanity.ok || manifest.screens.some((s) => s.sanity?.capture_error))
    throw new Error('Invalid capture evidence: ' + JSON.stringify(sanity));
  const mapped = copyImages(
    [...paths, ...(manifest.filmstrips ?? []), ...(manifest.flow_shots ?? [])],
    childPath(dir, 'shots'),
    root,
  );
  for (const s of manifest.screens) s.path = mapped[s.path];
  for (const k of ['flow_shots', 'filmstrips'] as const)
    if (manifest[k]) manifest[k] = manifest[k].map((p) => mapped[p]);
  copyProbeReports(manifest, dir, mapped, false, root);
  const screenHashes = hashScreens(manifest, false),
    diff = compareRounds(prior ? byId(prior) : {}, byId(manifest), expected);
  const cached = manifest.screens
    .filter(
      (s) =>
        s.carried_forward &&
        pruned.includes(s.screen_id) &&
        screenHashes[s.screen_id] === cache?.screen_hashes[s.screen_id],
    )
    .map((s) => s.screen_id);
  const fresh = manifest.screens.filter((s) => !cached.includes(s.screen_id));
  const aliases = Object.fromEntries(fresh.map((s, i) => [s.screen_id, 'screen-' + (i + 1)]));
  const slices = buildSemanticSlices(
    fresh.map((s) => ({ ...s, screen_id: aliases[s.screen_id] })),
    sliceSize,
  ).map(({ slice_id, screen_ids }) => ({ slice_id, screen_ids }));
  const neutral = childPath(fs.realpathSync.native(os.tmpdir()), 'frontbuild-visual-' + run_id);
  const capturedWorkspace = captureWorkspaceSnapshot(root);
  const capturedHead = revision(root);
  const state: AuditRound = {
    request_digest: requestDigest(capturedWorkspace, capturedHead),
    capture_workspace_snapshot: capturedWorkspace,
    capture_workspace_sha: sha256Hex(JSON.stringify(capturedWorkspace)),
    capture_head: capturedHead,
    round_index: n,
    run_id,
    manifest,
    step: 'beat1',
    panels,
    anchor,
    style_anchor_sha256: anchorHash,
    neutral_dir: neutral,
    slices,
    aliases,
    cached_ids: cached,
    cached_probes: cachedProbes,
    cache,
    screen_hashes: hashes(manifest),
    original_screen_hashes: screenHashes,
    evidence_schema: 2,
    evidence_digest: evidenceDigest(manifest),
    diff,
    changed_files: changed,
    artifact_dir: input.artifact_dir ? path.resolve(root, input.artifact_dir) : currentDir,
  };
  fs.mkdirSync(neutral, { mode: 0o700 });
  try {
    fresh.forEach((s, i) => {
      const bytes = stripPngMetadata(fs.readFileSync(s.path));
      fs.writeFileSync(childPath(neutral, 'image-' + (i + 1) + '.png'), bytes);
    });
    const tasks = panels.includes('P2')
      ? slices.map((slice) =>
          packet('p2_blind', session.locale, {
            slice_id: slice.slice_id,
            screens: blindScreens(state, slice, true),
          }),
        )
      : [];
    for (const p of probeKeys.filter((p) => panels.includes(p) && !cachedProbes.includes(p))) {
      const report = manifest[reports[p]];
      if (!report) throw new Error('Missing ' + p + ' evidence report');
      tasks.push(
        packet(probeKinds[p], session.locale, {
          evidence: readJson(report),
          screens: manifest.screens,
          images: p === 'P4' ? manifest.filmstrips : p === 'P5' ? manifest.flow_shots : [],
        }),
      );
    }
    writeJsonAtomic(childPath(dir, 'evidence_manifest.json'), manifest);
    writeJsonAtomic(childPath(dir, 'pixel_diff.json'), diff);
    state.pending_tasks = tasks;
    state.capture_tasks = tasks;
    const manifestPointer = childPath(currentDir, 'evidence_manifest.json');
    const priorManifest = fs.existsSync(manifestPointer) ? fs.readFileSync(manifestPointer) : undefined;
    const priorState = oldState && fs.readFileSync(statePath);
    const journal = childPath(currentDir, 'capture_pending.json');
    writeJsonAtomic(journal, { pid: process.pid, prior_manifest: priorManifest?.toString('base64') ?? null });

    let manifestSwitched = false, stateSwitched = false;
    try {
      writeJsonAtomic(manifestPointer, manifest);
      manifestSwitched = true;
      writeJsonAtomic(statePath, state);
      stateSwitched = true;
      session.round_index = n;
      saveSession(session);
    } catch (error) {
      if (stateSwitched) {
        if (priorState) writeBytesAtomic(statePath, priorState);
        else fs.unlinkSync(statePath);
      }
      if (manifestSwitched) {
        if (priorManifest) writeBytesAtomic(manifestPointer, priorManifest);
        else fs.unlinkSync(manifestPointer);
      }
      fs.unlinkSync(journal);
      throw error;
    }
  } catch (error) {
    // A second I/O failure during rollback can leave this run committed.
    // Retain its anonymous images for the journal recovery in that case.
    if (!fs.existsSync(statePath) || readJson<AuditRound>(statePath).run_id !== run_id)
      cleanNeutral(state);
    throw error;
  }
  const cleanup_pending: string[] = [];
  try {
    fs.unlinkSync(childPath(currentDir, 'capture_pending.json'));
  } catch {
    cleanup_pending.push('capture_pending.json');
  }
  if (oldState) {
    try {
      cleanNeutral(oldState);
    } catch {
      cleanup_pending.push(oldState.neutral_dir);
    }
  }
  return { run_id, round_index: n, tasks: state.pending_tasks!, next_action: 'beat1',
    ...(cleanup_pending.length ? { cleanup_pending } : {}) };
}
