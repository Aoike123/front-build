import fs from 'node:fs';
import path from 'node:path';
import {
  assertUnlinked,
  childPath,
  readJson,
  runCommand,
  sha256Hex,
  writeJsonAtomic,
} from '../engine/fs-utils.js';
import { sharedFile } from '../engine/scoring.js';
import { captureWorkspaceSnapshot, verifyDirtyProtection } from '../engine/spec-baseline.js';
import { revision } from './capture.js';
import { roundDir, sessionState, validateReview, workRound } from './session.js';
import type { FixWorker, FrontbuildFixGateInput, FixWorkerResult } from './types.js';

const key = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
function owned(root: string, name: string) {
  const parts = name.replaceAll('\\', '/').split('/');
  if (
    parts.some((s) => !s || s === '.' || s === '..' || /[*?[\]:\0]/.test(s)) ||
    ['.git', '.frontbuild'].includes(parts[0].toLowerCase())
  )
    throw new Error('Expected literal project-relative file: ' + name);
  const p = parts.reduce(childPath, root);
  if (fs.existsSync(p) && !fs.statSync(p).isFile()) throw new Error('Expected file: ' + name);
  return key(parts.join('/'));
}
interface Boundary {
  workers: FixWorker[];
  assignment: string;
  before: string[];
  beforeHashes: Record<string, string | null>;
  head: string;
}
function digests(root: string, files: string[]) {
  return Object.fromEntries(
    files.map((f) => {
      const p = assertUnlinked(path.join(root, f));
      return [f, fs.existsSync(p) ? sha256Hex(fs.readFileSync(p)) : null];
    }),
  );
}
export async function fixGate(input: FrontbuildFixGateInput, signal?: AbortSignal) {
  const session = sessionState(input),
    root = session.project_root,
    profile = session.profile;
  const dir = roundDir(session, workRound(session, input.round_index));
  const file = childPath(dir, 'ownership.json'),
    checkpoint = childPath(dir, 'fix_checkpoint.json');
  const base = profile.dirty_baseline_snapshot;
  function protect(boundary: Boundary) {
    if (revision(root) !== boundary.head) throw new Error('Workspace HEAD changed during fix wave');
    const snapshot = captureWorkspaceSnapshot(root),
      files = Object.keys(boundary.beforeHashes),
      ownedSet = new Set(files);
    const name = (s: string) => key(String(JSON.parse(s)[0]));
    const protectedResult = verifyDirtyProtection(root, base, undefined, snapshot);
    const unowned = verifyDirtyProtection(
      root,
      boundary.before.filter((v) => !ownedSet.has(name(v))),
      files,
      snapshot,
    );
    if (!protectedResult.ok || !unowned.ok)
      throw new Error('Dirty protection failed: ' + JSON.stringify({ protectedResult, unowned }));
    return { snapshot, digests: digests(root, files) };
  }
  if (input.action === 'prepare') {
    const workers = [...(input.wave_a ? [input.wave_a] : []), ...(input.wave_b ?? [])],
      ids = new Set<string>(),
      files = new Set<string>();
    const dirty = new Set(base.map((s) => key(String(JSON.parse(s)[0]))));
    for (const w of workers) {
      if (!w.worker_id.trim() || ids.has(w.worker_id) || !w.owned_files.length)
        throw new Error('Worker needs unique ID and owned files');
      ids.add(w.worker_id);
      for (const f of w.owned_files) {
        const k = owned(root, f);
        if (files.has(k) || dirty.has(k)) throw new Error('Overlapping or protected dirty file: ' + f);
        if (w !== input.wave_a && sharedFile(k, profile.shared_globs))
          throw new Error('Wave B shared file: ' + f);
        files.add(k);
      }
    }
    const assignment = sha256Hex(
      JSON.stringify([input.wave_a, input.wave_b ?? [], profile.redlines, profile.fast_gate_cmds]),
    );
    const prior = fs.existsSync(file) ? readJson<Boundary>(file) : undefined;
    if (prior && prior.assignment !== assignment)
      throw new Error('Fix assignments already frozen for this round');
    const boundary = prior ?? {
      workers,
      assignment,
      before: captureWorkspaceSnapshot(root),
      beforeHashes: digests(root, [...files]),
      head: revision(root),
    };
    const current = protect(boundary);
    const assignments = workers.map((worker) => ({ ...worker, output_language: session.locale ?? 'en' }));
    if (fs.existsSync(checkpoint)) {
      const saved = readJson<{ binding: string; results: FixWorkerResult[] }>(checkpoint);
      if (saved.binding !== binding(boundary, current, saved.results))
        throw new Error('Checkpoint hashes changed');
      return { assignments, redlines: profile.redlines, next_action: 'capture', cached: true };
    }
    writeJsonAtomic(file, boundary);
    return {
      assignments,
      wave_a: input.wave_a ? assignments[0] : undefined,
      wave_b: input.wave_a ? assignments.slice(1) : assignments,
      redlines: profile.redlines,
      next_action: 'verify',
    };
  }
  const boundary = readJson<Boundary>(file),
    results = input.results;
  function binding(b: Boundary, current: ReturnType<typeof protect>, r: FixWorkerResult[]) {
    return sha256Hex(JSON.stringify([b, current, r]));
  }
  function verify() {
    const current = protect(boundary);
    const entries = (s: string[]) => new Map(s.map((e) => [key(String(JSON.parse(e)[0])), e]));
    const before = entries(boundary.before),
      now = entries(current.snapshot);
    const checked = new Set<string>();
    for (const r of results) {
      validateReview('fix_worker_result', r);
      const w = boundary.workers.find((w) => w.worker_id === r.worker_id);
      if (!w || checked.has(r.worker_id) || r.status !== 'done')
        throw new Error('Incomplete, duplicate or unknown worker');
      checked.add(r.worker_id);
      const actual = w.owned_files
        .map((f) => owned(root, f))
        .filter((k) => before.get(k) !== now.get(k) || boundary.beforeHashes[k] !== current.digests[k])
        .sort();
      const reported = r.files_changed.map((k) => owned(root, k)).sort();
      if (JSON.stringify(actual) !== JSON.stringify(reported))
        throw new Error('Workspace diff disagrees with files_changed for ' + r.worker_id);
    }
    if (checked.size !== boundary.workers.length) throw new Error('Missing worker result');
    return binding(boundary, current, results);
  }
  const beforeGate = verify();
  if (fs.existsSync(checkpoint)) {
    if (readJson<{ binding: string }>(checkpoint).binding !== beforeGate)
      throw new Error('Checkpoint hashes changed');
    return { cached: true, next_action: 'capture' };
  }
  let bound: string;
  try {
    for (const cmd of profile.fast_gate_cmds) await runCommand(cmd, root, { signal });
  } finally {
    bound = verify();
  }
  writeJsonAtomic(checkpoint, { binding: bound, results });
  return { cached: false, results, next_action: 'capture' };
}
