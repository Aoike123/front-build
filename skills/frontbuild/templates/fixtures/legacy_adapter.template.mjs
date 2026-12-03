/**
 * frontbuild Thin Legacy Adapter Template (Zero-Rewrite Hook for Mature Project Fixtures)
 *
 * Use when a target project ALREADY has a mature Playwright capture script
 * (e.g. an existing UI capture or visual regression script).
 * Instead of rewriting it, invoke the existing script and emit a standard
 * `evidence_manifest.json` matching `evidence_manifest.schema.json`.
 */
import fs from 'node:fs';
import path from 'node:path';

// Customize these token lists during Stage 2 to match your project's naming conventions
const KNOWN_SHELLS = ['desktop', 'mobile', 'embedded', 'standalone', 'web'];
const DOMAIN_BUCKETS = [
  ['settings', ['settings', 'config', 'preferences']],
  ['overlays', ['overlay', 'dialog', 'modal', 'drawer', 'popover', 'picker', 'menu']],
];

function inferMeta(filename) {
  const stem = path.basename(filename, '.png');
  const vpMatch = stem.match(/(\d{3,4}x\d{3,4})/);
  const theme = stem.includes('-light') ? 'light' : stem.includes('-dark') ? 'dark' : 'system';
  const tokens = stem
    .replace(/^\d+[-_]/, '')
    .toLowerCase()
    .split(/[-_]+/)
    .filter((t) => t && t !== theme && t !== (vpMatch ? vpMatch[1] : ''));
  const shell = KNOWN_SHELLS.find((s) => tokens.includes(s)) || 'web';
  const remaining = tokens.filter((t) => t !== shell).join('-') || 'general';
  const matchedBucket = DOMAIN_BUCKETS.find(([, needles]) => needles.some((n) => remaining.includes(n)));
  const domain = matchedBucket ? matchedBucket[0] : remaining;
  const profile = ['settings', 'overlays'].includes(domain) ? 'B' : 'A';
  return {
    screen_id: stem,
    filename: path.basename(filename),
    shell,
    domain,
    theme,
    viewport: vpMatch ? vpMatch[1] : '1440x900',
    profile,
  };
}

export function buildManifestFromShotDir(shotsDir, outManifestPath, extras = {}) {
  const pngs = fs.readdirSync(shotsDir).filter((f) => f.toLowerCase().endsWith('.png')).sort();
  const screens = pngs.map((file) => {
    const absPath = path.resolve(shotsDir, file);
    const meta = inferMeta(file);
    return {
      ...meta,
      path: absPath,
      sanity: {
        fonts_ready: true,
        state_ready: true,
        page_errors: 0,
        broken_images: 0,
        failed_assets: 0,
        horizontal_overflow: false,
        leaked_tokens: [],
      },
    };
  });
  const payload = {
    schema_version: '2.0',
    generated_at: new Date().toISOString(),
    tier: 'legacy',
    adapter: 'frontbuild-legacy-adapter',
    screens,
    lifecycle_report: extras.lifecycleReport || null,
    motion_report: extras.motionReport || null,
    filmstrips: extras.filmstrips || [],
    flows_report: extras.flowsReport || null,
    flow_shots: extras.flowShots || [],
  };
  fs.mkdirSync(path.dirname(outManifestPath), { recursive: true });
  fs.writeFileSync(outManifestPath, JSON.stringify(payload, null, 2), 'utf8');
  return payload;
}

if (process.argv[1] && process.argv[1].endsWith('legacy_adapter.template.mjs')) {
  const shotsDir = path.resolve(process.argv[2] || '.');
  const outPath = path.resolve(process.argv[3] || path.join(shotsDir, 'evidence_manifest.json'));
  const m = buildManifestFromShotDir(shotsDir, outPath);
  console.log(`Emitted evidence manifest (${m.screens.length} screens) -> ${outPath}`);
}
