import fs from 'node:fs';
import { childPath, processExists, readJson, writeBytesAtomic, writeJsonAtomic } from '../engine/fs-utils.js';
import { inspectBaseline, type SpotReceipt } from '../engine/spec-baseline.js';
import { anchorPath, projectHome, roundDir, saveSession } from './session.js';
import { verifiedFix } from './fix-gate.js';
import type { RoundState, SessionState } from './types.js';

type StoredRound = RoundState & {
  next_action?: string;
  trace_key?: string;
  pending_tasks?: RoundState['capture_tasks'];
};
interface Observations {
  archived: boolean;
  round?: StoredRound;
  fixRequired: boolean;
  ownership: boolean;
  verified: boolean;
  anchorRequired: boolean;
}
const transitions = {
  archived: { when: (s) => s.archived, next: 'stop', allowed: ['finish.archive'] },
  stopped: { when: (s) => s.round?.next_action === 'stop', next: 'stop', allowed: ['finish.archive'] },
  'awaiting_review:beat1': { when: (s) => s.round?.step === 'beat1', next: 'beat1', allowed: ['capture', 'judge.beat1'] },
  'awaiting_review:trace': { when: (s) => s.round?.step === 'trace', next: 'trace', allowed: ['capture', 'judge.trace'] },
  'awaiting_review:finalize': { when: (s) => s.round?.step === 'finalize', next: 'finalize', allowed: ['capture', 'judge.finalize'] },
  awaiting_user_decision: {
    when: (s) => ['spot_verify', 'await_user_decision', 'archive'].includes(s.round?.next_action ?? ''),
    next: 'await_user_decision', allowed: ['capture', 'finish.spot_verify', 'finish.archive'],
  },
  awaiting_fix_verify: { when: (s) => s.ownership && !s.verified, next: 'verify', allowed: ['fix_gate.prepare', 'fix_gate.verify'] },
  awaiting_fix: { when: (s) => s.fixRequired && !s.ownership, next: 'prepare', allowed: ['fix_gate.prepare'] },
  awaiting_anchor: { when: (s) => s.anchorRequired && !s.ownership, next: 'anchor', allowed: ['anchor', 'fix_gate.prepare'] },
  awaiting_capture: { when: () => true, next: 'capture', allowed: ['anchor', 'capture', 'fix_gate.prepare', 'fix_gate.verify'] },
} satisfies Record<string, { when: (s: Observations) => boolean; next: string; allowed: string[] }>;
export type Phase = keyof typeof transitions;
export const phases = Object.keys(transitions) as Phase[];

export function assertAllowed(phase: Phase, tool: string, action?: string) {
  const family = tool.replace(/^frontbuild_/, '');
  const name = action ? family + '.' + action : family;
  const allowed = transitions[phase].allowed;
  if (!allowed.includes(name) && !allowed.includes(family)) throw new Error(name + ' unavailable while ' + phase);
}
export function nextAction(phase: Phase, archiveReady = false) {
  return phase === 'awaiting_user_decision' && archiveReady ? 'archive' : transitions[phase].next;
}

// round_state is the commit record. Recover a projection left between renames
// by an interrupted publisher, including rN+1 before the session save.
export function recoverCapture(session: SessionState) {
  for (const n of [session.round_index, session.round_index + 1]) {
    const dir = roundDir(session, n);
    const journal = childPath(dir, 'capture_pending.json');
    if (!fs.existsSync(journal)) continue;
    const pending = readJson<{ pid: number; prior_manifest: string | null }>(journal);
    if (pending.pid !== process.pid && processExists(pending.pid)) continue;
    const stateFile = childPath(dir, 'round_state.json');
    const manifest = childPath(dir, 'evidence_manifest.json');
    if (fs.existsSync(stateFile)) {
      const round = readJson<RoundState>(stateFile);
      writeJsonAtomic(manifest, round.manifest);
      session.round_index = n;
    } else if (pending.prior_manifest !== null)
      writeBytesAtomic(manifest, Buffer.from(pending.prior_manifest, 'base64'));
    else fs.rmSync(manifest, { force: true });
    // Persist the index before retiring the recovery marker.
    saveSession(session);
    fs.unlinkSync(journal);
  }
}
export function workflowState(session: SessionState) {
  const root = session.project_root;
  const archivedRound = session.archived_round ??
    inspectBaseline(projectHome(root), session.change_id).archived?.receipt.final_round;
  const file = childPath(roundDir(session), 'round_state.json');
  const round = archivedRound === undefined && fs.existsSync(file)
    ? readJson<StoredRound>(file)
    : undefined;
  const continuing = round?.next_action === 'fix_and_continue';
  const target = session.round_index + (continuing ? 1 : 0);
  const dir = roundDir(session, target);
  const observed: Observations = {
    archived: archivedRound !== undefined,
    round,
    fixRequired: continuing && session.mode === 'polish',
    ownership: fs.existsSync(childPath(dir, 'ownership.json')),
    verified: archivedRound === undefined && (!round || continuing) &&
      fs.existsSync(childPath(dir, 'ownership.json')) && fs.existsSync(childPath(dir, 'fix_checkpoint.json')) &&
      verifiedFix(root, dir),
    anchorRequired: !!session.anchor_pending || ((session.panels.includes('P1') ||
      ['new', 'anchor'].includes(session.mode)) && !fs.existsSync(anchorPath(root))),
  };
  const phase = phases.find((p) => transitions[p].when(observed))!;
  let archiveReady = round?.next_action === 'archive';
  if (phase === 'awaiting_user_decision' && !archiveReady && round) {
    const spot = childPath(childPath(dir, 'spot-verify'), 'verified.json');
    const receipt = fs.existsSync(spot) ? readJson<SpotReceipt>(spot) : undefined;
    archiveReady = receipt?.run_id === round.run_id && receipt.round_index === session.round_index;
  }
  return { phase, file, round, target, archivedRound, archiveReady };
}
