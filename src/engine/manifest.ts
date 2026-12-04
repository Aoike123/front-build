import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { EvidenceManifest, Panel } from '../workflows/types.js';
import {
  canonicalPath,
  childPath,
  readJson,
  sha256Hex,
  skillRoot,
  sourcePath,
  writeJsonAtomic,
} from './fs-utils.js';
import { validateSchema, type JsonSchema } from './schema-validator.js';
import { copyImages } from './report-gen.js';

export const SCREEN_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
export const probeReports = { P3: 'lifecycle_report', P4: 'motion_report', P5: 'flows_report' } as const;
const reports = Object.values(probeReports);
const images = ['filmstrips', 'flow_shots'] as const;
type ProbePanel = keyof typeof probeReports;
export interface SpotProbeReport { path: string; digest: string }

function check(data: unknown): asserts data is EvidenceManifest {
  validateSchema(data, readJson<JsonSchema>(path.join(skillRoot, 'templates/evidence_manifest.schema.json')));
  const ids = (data as EvidenceManifest).screens.map((s) => s.screen_id);
  if (new Set(ids).size !== ids.length || ids.some((id) => !id.trim()))
    throw new Error('Screen IDs must be nonempty and unique');
}
export function readManifestFile(file: string) {
  const data = readJson(file);
  check(data);
  return data;
}
function mapPngRefs(value: unknown, fn: (name: string) => string): unknown {
  if (typeof value === 'string' && /\.png$/i.test(value)) return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapPngRefs(v, fn));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapPngRefs(v, fn)]));
  }
  return value;
}

function evidenceInventory(manifest: EvidenceManifest, identify: (file: string) => string) {
  return {
    screens: manifest.screens.map(({ path: png, ...fields }) => ({ ...fields, png: identify(png) })),
    reports: reports.map((key) => manifest[key] ? identify(manifest[key]) : null),
    images: images.map((key) => (manifest[key] ?? []).map((file) => identify(file))),
  };
}

// Hash the bytes the panels inspect, including lifecycle shots outside the screen inventory.
export function evidenceDigest(manifest: EvidenceManifest): string {
  const hashFile = (file: string) => sha256Hex(fs.readFileSync(file));
  const lifecycleShots: string[] = [];
  const lifecycle = manifest.lifecycle_report;
  if (lifecycle) {
    mapPngRefs(readJson(lifecycle), (name) => {
      lifecycleShots.push(hashFile(path.resolve(path.dirname(lifecycle), name)));
      return name;
    });
  }
  const evidence = { ...evidenceInventory(manifest, hashFile), lifecycleShots };
  return sha256Hex(JSON.stringify(evidence, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
      : value,
  ));
}

export function matchesEvidenceDigest(manifest: EvidenceManifest, checkpoint: EvidenceManifest, expected?: string) {
  return !!expected && isDeepStrictEqual(evidenceInventory(manifest, path.resolve), evidenceInventory(checkpoint, path.resolve))
    && evidenceDigest(manifest) === expected;
}
export function verifyEvidenceDigest(manifest: EvidenceManifest, checkpoint: EvidenceManifest, expected?: string) {
  if (!matchesEvidenceDigest(manifest, checkpoint, expected))
    throw new Error('Frozen evidence differs from audit (evidence digest mismatch); re-capture first');
}
function inside(root: string, p: string) {
  const rel = path.relative(root, p);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}
export function loadManifest(manifestPath: string, allowedRoots?: readonly string[], probeEvidence?: Set<string>): EvidenceManifest {
  const roots = allowedRoots?.map(canonicalPath);
  function resolve(base: string, name: string) {
    const p = canonicalPath(path.resolve(base, name));
    if (roots && !roots.some((r) => inside(r, p)))
      throw new Error('Evidence path outside allowed roots: ' + p);
    return p;
  }
  const manifest = canonicalPath(manifestPath);
  const base = path.dirname(manifest);
  const data = readManifestFile(manifest);
  for (const s of data.screens) if (s.path || roots) s.path = resolve(base, s.path);
  for (const k of reports) if (data[k]) data[k] = resolve(base, data[k]);
  for (const k of images) if (data[k]) data[k] = data[k].map((p) => resolve(base, p));
  if (data.lifecycle_report) {
    const dir = path.dirname(data.lifecycle_report);
    mapPngRefs(readJson(data.lifecycle_report), (name) => {
      const png = resolve(dir, name);
      probeEvidence?.add(png);
      return png;
    });
  }
  if (data.flows_report) {
    const dir = path.dirname(data.flows_report);
    const shots = new Set(data.flow_shots);
    mapPngRefs(readJson(data.flows_report), (name) => {
      shots.add(resolve(dir, name));
      return name;
    });
    if (shots.size) data.flow_shots = [...shots];
  }
  if (probeEvidence) {
    if (data.motion_report) {
      const dir = path.dirname(data.motion_report);
      mapPngRefs(readJson(data.motion_report), (name) => {
        probeEvidence.add(resolve(dir, name));
        return name;
      });
    }
    for (const key of reports) if (data[key]) probeEvidence.add(data[key]);
    for (const key of images) for (const png of data[key] ?? []) probeEvidence.add(png);
  }
  return data;
}

// Freeze a partial rerun with the untouched rows of the previous verified report.
// Resolve each report's relative images before merging rows from different directories.
export function stageSpotProbeReport(panel: ProbePanel, before: EvidenceManifest, after: EvidenceManifest,
  dest: string, root: string): SpotProbeReport {
  const key = probeReports[panel], list = panel === 'P5' ? 'flows' : 'probes';
  const read = (file?: string | null) => file
    ? mapPngRefs(readJson(file), (p) => path.resolve(path.dirname(file), p)) as Record<string, unknown>
    : {};
  const original = read(before[key]), fresh = read(after[key]);
  const merged = { ...original, ...fresh };
  const oldImages = new Set<string>();
  mapPngRefs(original, (p) => { oldImages.add(p); return p; });
  for (const field of panel === 'P4' ? [list, 'reducedMotionSweep'] : [list]) {
    const rows = fresh[field];
    if (!Array.isArray(rows)) continue;
    const id = panel === 'P5' ? 'flow_id' : 'probe_id';
    const updated = new Set(rows.map((r) => r?.[id]).filter((value) => typeof value === 'string'));
    const prior = original[field];
    merged[field] = [...(Array.isArray(prior) ? prior.filter((r) => !updated.has(r?.[id])) : []), ...rows];
  }
  const imageKey = panel === 'P4' ? 'filmstrips' : panel === 'P5' ? 'flow_shots' : undefined;
  const paths = new Set(imageKey ? [...(before[imageKey] ?? []).filter((p) => !oldImages.has(p)), ...(after[imageKey] ?? [])] : []);
  mapPngRefs(merged, (p) => { paths.add(p); return p; });
  const dir = childPath(dest, panel);
  const staged = copyImages(paths, childPath(dir, 'shots'), root);
  const file = childPath(dir, key + '.json');
  writeJsonAtomic(file, mapPngRefs(merged, (p) => path.relative(dir, staged[p]).split(path.sep).join('/')));
  const manifest: EvidenceManifest = {
    schema_version: '2.0', tier: after.tier, generated_at: after.generated_at, screens: [], [key]: file,
    ...(imageKey && { [imageKey]: [...new Set(Object.values(staged))] }),
  };
  const snapshot = childPath(dir, 'manifest.json');
  writeJsonAtomic(snapshot, manifest);
  return { path: snapshot, digest: evidenceDigest(manifest) };
}

export function loadSpotProbeReport(ref: SpotProbeReport, spotDir: string, files?: Set<string>) {
  const file = sourcePath(ref.path, spotDir);
  const manifest = loadManifest(file, [path.dirname(file)], files);
  if (evidenceDigest(manifest) !== ref.digest) throw new Error('Spot probe evidence digest mismatch');
  return manifest;
}

export function mergePrunedManifest(
  previous: EvidenceManifest,
  partial: EvidenceManifest,
  prunedScreens: Iterable<string> | null = [],
  prunedPanels: Iterable<Panel> | null = [],
): EvidenceManifest {
  check(previous);
  const merged = structuredClone(partial);
  const retained = new Set(prunedScreens);
  const pending = new Map(merged.screens.map((s) => [s.screen_id, { ...s, carried_forward: false }]));
  if (pending.size !== merged.screens.length) throw new Error('Duplicate partial screen IDs');
  merged.screens = [];
  for (const s of previous.screens) {
    const replacement = pending.get(s.screen_id);
    if (replacement) {
      merged.screens.push(replacement);
      pending.delete(s.screen_id);
    } else if (retained.has(s.screen_id))
      merged.screens.push({ ...structuredClone(s), carried_forward: true });
  }
  merged.screens.push(...pending.values());
  merged.schema_version = '2.0';
  merged.tier ??= previous.tier;
  for (const panel of prunedPanels ?? []) {
    const key =
      panel === 'P3'
        ? 'lifecycle_report'
        : panel === 'P4'
          ? 'motion_report'
          : panel === 'P5'
            ? 'flows_report'
            : null;
    if (!key || merged[key] || !previous[key]) continue;
    merged[key] = previous[key];
    const shots = panel === 'P4' ? 'filmstrips' : panel === 'P5' ? 'flow_shots' : null;
    if (shots && previous[shots]) merged[shots] = [...previous[shots]];
  }
  merged.lane_metrics = {
    ...merged.lane_metrics,
    carried_forward_screens: merged.screens.filter((s) => s.carried_forward).length,
  };
  check(merged);
  return merged;
}

export function copyProbeReports(
  manifest: EvidenceManifest,
  dest: string,
  stagedImages: Record<string, string>,
  relative = false,
  sourceRoot?: string,
): void {
  const staged = new Map(
    Object.entries(stagedImages).map(([p, target]) => [canonicalPath(p), canonicalPath(target)]),
  );
  for (const key of reports) {
    const source = manifest[key];
    if (!source) continue;
    const target = childPath(dest, key + '.json');
    const updated = mapPngRefs(readJson(source), (name) => {
      const orig = canonicalPath(path.resolve(path.dirname(source), name));
      // Lifecycle probe shots can be independent of the screen/filmstrip inventory.
      if (key === 'lifecycle_report' && !staged.has(orig)) {
        const copied = copyImages([orig], childPath(dest, 'shots'), sourceRoot ?? path.dirname(source));
        staged.set(orig, canonicalPath(copied[orig]));
      }
      const shot = staged.get(orig);
      if (!shot || !fs.statSync(shot, { throwIfNoEntry: false })?.isFile())
        throw new Error('PNG reference has no staged image: ' + name);
      if (!inside(canonicalPath(dest), shot)) throw new Error('Staged image outside destination: ' + shot);
      return path.relative(dest, shot).split(path.sep).join('/');
    });
    writeJsonAtomic(target, updated);
    manifest[key] = relative ? path.basename(target) : target;
  }
}
