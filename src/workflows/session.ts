import fs from 'node:fs';
import path from 'node:path';
import { resolveCatalog } from '../engine/i18n.js';
import {
  childPath,
  canonicalPath,
  readJson,
  writeJsonAtomic,
  skillRoot,
  createRunId,
} from '../engine/fs-utils.js';
import {
  detectProjectTier,
  initProjectProfile,
  createChange,
  inspectBaseline,
  importLegacyBaseline,
} from '../engine/spec-baseline.js';
import { normalizeWeights } from '../engine/scoring.js';
import { inlineSchema, validateSchema, type JsonSchema } from '../engine/schema-validator.js';
import { BLIND_RUBRICS, RUBRICS } from '../engine/report-gen.js';
import type { SessionState, FrontbuildSessionInput, Panel, PanelInput, FixtureLanes } from './types.js';

import { workflowState, nextAction, recoverCapture } from './state.js';

const PANEL_ALIAS: Record<PanelInput, Panel[]> = {
  P1: ['P1'],
  P2: ['P2'],
  P3: ['P3'],
  P4: ['P4'],
  P5: ['P5'],
  visual: ['P1', 'P2'],
  micro: ['P2'],
  lifecycle: ['P3'],
  motion: ['P4'],
  usability: ['P5'],
};
export function normalizePanels(raw?: PanelInput[]): Panel[] {
  if (!raw?.length) return ['P1', 'P2'];
  return [...new Set(raw.flatMap((p) => PANEL_ALIAS[p]))];
}
function normalizeLanes(lanes?: FixtureLanes): FixtureLanes | undefined {
  if (!lanes) return undefined;
  const mapEntry = (entry: FixtureLanes['parallel'][number]) =>
    typeof entry === 'object' && !Array.isArray(entry) && entry.panels
      ? { ...entry, panels: normalizePanels(entry.panels) }
      : entry;
  return {
    parallel: lanes.parallel.map(mapEntry),
    serial: lanes.serial.map(mapEntry),
  };
}

export const projectHome = (root: string) => childPath(fs.realpathSync.native(root), '.frontbuild');
export function inProject(root: string, value: string) {
  root = fs.realpathSync.native(root);
  const resolved = canonicalPath(path.resolve(root, value));
  const rel = path.relative(root, resolved);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
    throw new Error('Path outside project: ' + value);
  return resolved;
}
export function positive(n: number, label: string) {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(label + ' must be a positive integer');
  return n;
}
export function changeDir(state: SessionState) {
  return childPath(childPath(projectHome(state.project_root), 'changes'), state.change_id);
}
export function roundDir(state: SessionState, index = state.round_index) {
  return childPath(childPath(changeDir(state), 'rounds'), 'r' + positive(index, 'round_index'));
}
export function saveSession(state: SessionState) {
  writeJsonAtomic(childPath(changeDir(state), 'session.json'), state);
}
export function checkpointArchivedRound(state: SessionState, round: number) {
  if (state.archived_round === round) return true;
  state.archived_round = round;
  try {
    saveSession(state);
    return true;
  } catch {
    // The publish receipt remains authoritative while the session checkpoint is unwritable.
    return false;
  }
}
export function workRound(state: SessionState, explicit?: number) {
  if (explicit !== undefined) return positive(explicit, 'round_index');
  return workflowState(state).target;
}
function readStoredSession(input: { project_root: string; change_id?: string }): SessionState {
  const home = projectHome(input.project_root);
  const id = input.change_id ?? readJson<{ change_id: string }>(childPath(home, 'active.json')).change_id;
  const state = readJson<SessionState>(childPath(childPath(childPath(home, 'changes'), id), 'session.json'));
  if (state.change_id !== id || path.relative(state.project_root, fs.realpathSync.native(input.project_root)))
    throw new Error('Session identity mismatch');
  return state;
}
export function sessionState(input: { project_root: string; change_id?: string }): SessionState {
  const state = readStoredSession(input);
  state.locale ??= 'en';
  return state;
}
export const anchorPath = (root: string) =>
  childPath(childPath(projectHome(root), 'baseline'), 'style_anchor.md');
const schemaBook = () =>
  readJson<JsonSchema & { panels: Record<string, JsonSchema> }>(path.join(skillRoot, 'roles/schemas.json'));
export function panelSchema(name: string) {
  const book = schemaBook();
  return inlineSchema(book.panels[name], book);
}
const reviews = {
  p1_visual: { role: 'p1_visual', schema: 'p1_visual_slice', rubrics: BLIND_RUBRICS.P1 },
  p1_calibration: { role: 'p1_calibration', schema: 'p1_calibration', rubrics: BLIND_RUBRICS.P1 },
  p2_blind: { role: 'p2_micro', schema: 'p2_blind_phase1', rubrics: BLIND_RUBRICS.P2 },
  p2_trace: { role: 'p2_micro', schema: 'p2_trace_phase2', rubrics: RUBRICS.P2 },
  p3: { role: 'p3_lifecycle', schema: 'p3_lifecycle', rubrics: RUBRICS.P3 },
  p4: { role: 'p4_motion', schema: 'p4_motion', rubrics: RUBRICS.P4 },
  p5: { role: 'p5_usability', schema: 'p5_usability', rubrics: RUBRICS.P5 },
};
type ReviewKind = keyof typeof reviews;
export function rubricPaths(kind: ReviewKind) {
  return reviews[kind].rubrics.map((p) => path.join(skillRoot, 'rubrics', p));
}
function packetFiles(kind: ReviewKind) {
  return {
    common_path: path.join(skillRoot, 'roles', '_common.md'),
    role_path: path.join(skillRoot, 'roles', reviews[kind].role + '.md'),
    rubric_paths: rubricPaths(kind),
  };
}
export function packet(kind: ReviewKind, locale: string | undefined, payload: object) {
  return {
    kind,
    output_language: locale ?? 'en',
    ...packetFiles(kind),
    schema: panelSchema(reviews[kind].schema),
    payload,
  };
}
// Rebind persisted packets to the installed role and rubric files on resume or replay.
export function restorePacket(task: ReturnType<typeof packet>, locale?: string) {
  return { ...task, ...packetFiles(task.kind), output_language: task.output_language ?? locale ?? 'en' };
}
export function validateReview(kind: ReviewKind | 'fix_worker_result', value: unknown) {
  const schema = panelSchema(kind === 'fix_worker_result' ? kind : reviews[kind].schema);
  validateSchema(value, schema);
  if (kind === 'fix_worker_result' || !schema.properties?.rubrics_loaded) return;
  const receipts = (value as { rubrics_loaded: string[] }).rubrics_loaded.map((p) => p.replaceAll('\\', '/'));
  for (const rel of reviews[kind].rubrics) {
    if (!receipts.some((p) => p === rel || p.endsWith('/' + rel) || p === path.basename(rel)))
      throw new Error('Missing rubric receipt: ' + rel);
  }
}
export function session(input: FrontbuildSessionInput) {
  const root = fs.realpathSync.native(input.project_root),
    home = projectHome(root);
  if (input.action === 'status' || (input.action === 'start' && input.mode === 'resume')) {
    const resume = input.action === 'start';
    const state = resume ? readStoredSession(input) : sessionState(input);
    const max = resume && input.max_rounds !== undefined ? positive(input.max_rounds, 'max_rounds') : state.max_rounds;
    if (resume && state.archived_round === undefined) recoverCapture(state);
    const { phase, file: checkpoint, round, archivedRound, archiveReady } = workflowState(state);
    const needsSave = resume && (state.locale === undefined || max !== state.max_rounds);
    state.locale ??= (resume ? input.locale : undefined) ?? 'en';
    state.max_rounds = max;
    let saved = true;
    if (archivedRound !== undefined && state.archived_round !== archivedRound)
      saved = checkpointArchivedRound(state, archivedRound);
    else if (needsSave) saveSession(state);
    if (resume && round?.pending_tasks) {
      const tasks = round.pending_tasks.map((task) => restorePacket(task, state.locale));
      if (JSON.stringify(tasks) !== JSON.stringify(round.pending_tasks)) {
        round.pending_tasks = tasks;
        writeJsonAtomic(checkpoint, round);
      }
    }
    if (resume) writeJsonAtomic(childPath(home, 'active.json'), { change_id: state.change_id });
    return {
      session: state,
      run_id: round?.run_id,
      ...(round?.step === 'trace' ? { evidence_key: round.trace_key ?? round.run_id } : {}),
      tasks: resume ? round?.pending_tasks : undefined,
      phase, next_action: nextAction(phase, archiveReady),
      ...(saved ? {} : { cleanup_pending: ['session_save_pending'] }),
    };
  }
  if (input.action !== 'start') {
    const resolve = (s?: string) => (s ? path.resolve(root, s) : undefined);
    const result = importLegacyBaseline(
      root,
      path.resolve(root, input.style_anchor_path),
      resolve(input.baseline_doc_path),
      resolve(input.roadmap_doc_path),
      resolve(input.shots_dir),
    );
    return { ...result, next_action: 'start' };
  }
  const id = input.change_id ?? createRunId();
  const target = childPath(childPath(home, 'changes'), id);
  if (fs.existsSync(target)) throw new Error('Change already exists. Resume it with mode=resume.');
  const tier = detectProjectTier(root),
    panels = normalizePanels(input.panels);
  normalizeWeights(panels);
  const gate = input.stop_gate ?? { mode: 'average', threshold: 9.5 };
  if (!['average', 'per_screen'].includes(gate.mode) || !(gate.threshold >= 0 && gate.threshold <= 10))
    throw new Error('Invalid stop gate');
  const mode = input.mode ?? 'polish',
    max = positive(input.max_rounds ?? (mode === 'audit' ? 1 : 3), 'max_rounds');
  const profile = initProjectProfile(
    root,
    input.fast_gate_cmds,
    input.final_gate_cmds,
    input.redlines,
    undefined,
    input.fixture_tier ?? tier.recommended_tier,
    normalizeLanes(input.fixture_lanes),
  );
  const locale = input.locale ?? 'en';
  const catalog = resolveCatalog(locale);
  function template(name: string) {
    const base = path.join(skillRoot, 'templates', name);
    const localized = base + '.' + catalog + '.template.md';
    return fs.readFileSync(catalog !== 'en' && fs.existsSync(localized) ? localized : base + '.template.md', 'utf8');
  }
  const parentGeneration = inspectBaseline(home).generation;
  createChange(root, id, template('proposal'), template('spec_delta'), template('tasks'));
  const state: SessionState = {
    parent_generation: parentGeneration,
    ...(['anchor', 'new'].includes(mode) ? { anchor_pending: true } : {}),
    locale,
    project_root: root,
    change_id: id,
    mode,
    panels: [...new Set(panels)],
    auto: input.auto ?? false,
    max_rounds: max,
    round_index: 1,
    stop_gate: gate,
    profile,
  };
  saveSession(state);
  writeJsonAtomic(childPath(home, 'active.json'), { change_id: id });
  const { phase } = workflowState(state);
  return {
    session: state,
    tier,
    phase, next_action: nextAction(phase),
  };
}
