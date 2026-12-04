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
import { RUBRICS } from '../engine/report-gen.js';
import type { SessionState, FrontbuildSessionInput, Panel, PanelInput, FixtureLanes } from './types.js';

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
  const checkpoint = childPath(roundDir(state), 'round_state.json');
  if (
    fs.existsSync(checkpoint) &&
    readJson<{ next_action?: string }>(checkpoint).next_action === 'fix_and_continue'
  )
    return state.round_index + 1;
  return state.round_index;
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
const roles = { P1: 'p1_visual', P2: 'p2_micro', P3: 'p3_lifecycle', P4: 'p4_motion', P5: 'p5_usability' };
export function rubricPaths(panel: Panel) {
  return RUBRICS[panel].map((p) => path.join(skillRoot, 'rubrics', p));
}
export function packet(kind: string, panel: Panel, schema: string, locale: string | undefined, payload: object) {
  return {
    kind,
    output_language: locale ?? 'en',
    role_path: path.join(skillRoot, 'roles', roles[panel] + '.md'),
    rubric_paths: rubricPaths(panel),
    schema: panelSchema(schema),
    payload,
  };
}
export function validateReview(schema: string, value: unknown, panel?: Panel) {
  validateSchema(value, panelSchema(schema));
  if (!panel) return;
  const receipts = (value as { rubrics_loaded: string[] }).rubrics_loaded.map((p) => p.replaceAll('\\', '/'));
  for (const rel of RUBRICS[panel]) {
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
    if (state.archived_round === undefined) {
      const { archived } = inspectBaseline(home, state.change_id);
      if (archived) {
        state.locale ??= (resume ? input.locale : undefined) ?? 'en';
        const saved = checkpointArchivedRound(state, archived.receipt.final_round);
        return { session: state, next_action: 'stop', ...(saved ? {} : { cleanup_pending: ['session_save_pending'] }) };
      }
    }
    if (resume && state.locale === undefined) {
      state.locale = input.locale ?? 'en';
      saveSession(state);
    }
    if (state.archived_round !== undefined) return { session: state, next_action: 'stop' };
    const checkpoint = childPath(roundDir(state), 'round_state.json');
    const round = fs.existsSync(checkpoint)
      ? readJson<{
          step: string;
          run_id: string;
          next_action?: string;
          pending_tasks?: { output_language?: string }[];
        }>(checkpoint)
      : null;
    if (resume && round?.pending_tasks?.some((task) => task.output_language === undefined)) {
      for (const task of round.pending_tasks) task.output_language ??= state.locale;
      writeJsonAtomic(checkpoint, round);
    }
    const needsAnchor = state.panels.includes('P1') && !fs.existsSync(anchorPath(root));
    return {
      session: state,
      run_id: round?.run_id,
      tasks: resume ? round?.pending_tasks : undefined,
      next_action: round?.next_action ?? round?.step ?? (needsAnchor ? 'anchor' : 'capture'),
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
  const needsAnchor =
    mode === 'new' || mode === 'anchor' || (panels.includes('P1') && !fs.existsSync(anchorPath(root)));
  return {
    session: state,
    tier,
    next_action: needsAnchor ? 'anchor' : 'capture',
  };
}
