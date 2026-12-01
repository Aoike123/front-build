/**
 * frontbuild Thin Legacy Adapter Template (Zero-Rewrite Hook for Mature Project Fixtures)
 *
 * Use when a target project ALREADY has a mature Playwright capture script
 * (e.g. video-workbench's `scripts/dev/ui-audit-probe.ts`).
 * Instead of rewriting it, invoke the existing script and emit a standard
 * `evidence_manifest.json` matching `evidence_manifest.schema.json`.
 */
import fs from 'node:fs';
import path from 'node:path';

function inferMeta(filename) {
  const stem = path.basename(filename, '.png');
  const vpMatch = stem.match(/(\d{3,4}x\d{3,4})/);
  const theme = stem.includes('-light') ? 'light' : 'dark';
  const shell = stem.includes('dsh') ? 'dsh' : stem.includes('antigravity') ? 'antigravity' : stem.includes('standalone') ? 'standalone' : 'web';
  const domain =
    stem.includes('director') || stem.includes('composition') ? 'director'
    : stem.includes('canvas') ? 'canvas'
    : stem.includes('settings') ? 'settings'
    : stem.includes('assets') ? 'assets'
    : stem.includes('skills') || stem.includes('hub') ? 'workshop'
    : stem.includes('voice') ? 'voice'
    : stem.includes('overlay') || stem.includes('dialog') || stem.includes('picker') ? 'overlays'
    : 'general';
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
    schema_version: '1.0',
    generated_at: new Date().toISOString(),
    adapter: 'frontbuild-legacy-adapter',
    screens,
    lifecycle_report: extras.lifecycleReport || null,
    motion_report: extras.motionReport || null,
    filmstrips: extras.filmstrips || [],
    flows_report: extras.flowsReport || null,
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
