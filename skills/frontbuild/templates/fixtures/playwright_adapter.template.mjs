/**
 * frontbuild Tier 1 Native Runner Adapter (`@playwright/test` / Vitest Browser / Storybook)
 *
 * Plug directly into an existing project's Playwright test suite to reuse its native
 * `webServer`, parallel `workers`, `retries`, `storageState`, and MSW/Storybook setup.
 *
 * 1. Inside your `.spec.ts` files:
 *    `await frontbuildScreenshot(page, { screen_id, shell, domain, theme, viewport, source_paths }, { outDir })`
 * 2. In `playwright.config.ts`:
 *    `reporter: [['./frontbuild.reporter.mjs', { outDir: '.frontbuild/tmp-shots' }]]`
 */
import fs from 'node:fs';
import path from 'node:path';
import { collectDomSanity } from './static_capture.mjs';
import { createRunId, waitForPageReady } from './_shared_harness.mjs';

function safeSegment(value) {
  return String(value || 'screen').replace(/[^A-Za-z0-9_.-]/g, '_');
}

export async function frontbuildScreenshot(page, screenMeta, opts = {}) {
  const outDir = path.resolve(opts.outDir || process.env.FRONTBUILD_OUT_DIR || '.frontbuild/tmp-shots');
  fs.mkdirSync(outDir, { recursive: true });

  const { stateReady, fontsReady } = await waitForPageReady(page, {
    readySelector: screenMeta.readySelector || opts.readySelector,
    waitGoneSelector: screenMeta.waitGoneSelector || opts.waitGoneSelector,
  });
  const dom = await collectDomSanity(page);
  const filename = `${screenMeta.screen_id}.png`;
  const shotPath = path.join(outDir, filename);
  const masks = (opts.maskSelectors || screenMeta.maskSelectors || []).map((sel) => page.locator(sel));

  await page.screenshot({
    path: shotPath,
    fullPage: false,
    animations: 'disabled',
    ...(masks.length ? { mask: masks } : {}),
  });

  const runId = opts.runId || process.env.FRONTBUILD_RUN_ID || '';
  const testId = (opts.testInfo && opts.testInfo.testId) || opts.testId || '';
  const retry = Number((opts.testInfo && opts.testInfo.retry) !== undefined ? opts.testInfo.retry : (opts.retry || 0));
  const entry = {
    run_id: runId,
    test_id: testId,
    retry,
    screen_id: screenMeta.screen_id,
    filename,
    path: shotPath,
    shell: screenMeta.shell || 'web',
    domain: screenMeta.domain || 'general',
    theme: screenMeta.theme || 'dark',
    viewport: screenMeta.viewport || '1440x900',
    profile: screenMeta.profile || 'A',
    ready_selector: screenMeta.readySelector || '',
    source_paths: screenMeta.source_paths || [],
    carried_forward: false,
    sanity: {
      fonts_ready: fontsReady,
      state_ready: stateReady,
      page_errors: Number(opts.pageErrors || 0),
      broken_images: dom.brokenImages,
      failed_assets: Number(opts.failedAssets || 0),
      horizontal_overflow: dom.horizontalOverflow,
      leaked_tokens: dom.leakedTokens,
      notes: opts.notes || '',
    },
  };

  // Scope sidecar by runId + screen_id (and testId when provided) so retries update
  // cleanly without colliding across concurrent test runs.
  const scope = runId ? `${safeSegment(runId)}.` : '';
  const owner = testId ? `${safeSegment(testId)}.` : '';
  const sidecarPath = path.join(outDir, `${scope}${owner}${safeSegment(screenMeta.screen_id)}.frontbuild.json`);
  const tempPath = `${sidecarPath}.${createRunId()}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(entry, null, 2), 'utf8');
    fs.renameSync(tempPath, sidecarPath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
  return entry;
}

export class FrontbuildManifestReporter {
  constructor(options = {}) {
    this.inheritedRunId = process.env.FRONTBUILD_RUN_ID;
    this.runId = this.inheritedRunId || createRunId();
    this.outDir = path.resolve(options.outDir || process.env.FRONTBUILD_OUT_DIR || '.frontbuild/tmp-shots');
    this.tier = options.tier || 'tier1';
    this.extraReports = options.extraReports || {};
    this.startedAt = 0;
    this.workers = 1;
  }

  onBegin(config) {
    process.env.FRONTBUILD_RUN_ID = this.runId;
    fs.mkdirSync(this.outDir, { recursive: true });
    const prefix = `${safeSegment(this.runId)}.`;
    for (const file of fs.readdirSync(this.outDir, { withFileTypes: true })) {
      if (file.isFile() && file.name.startsWith(prefix) && file.name.endsWith('.frontbuild.json')) {
        fs.unlinkSync(path.join(this.outDir, file.name));
      }
    }
    this.startedAt = Date.now();
    this.workers = (config && config.workers) || 1;
  }

  onEnd() {
    if (!this.inheritedRunId && process.env.FRONTBUILD_RUN_ID === this.runId) {
      delete process.env.FRONTBUILD_RUN_ID;
    }
    if (!fs.existsSync(this.outDir)) return null;
    const files = fs
      .readdirSync(this.outDir)
      .filter((f) => f.endsWith('.frontbuild.json'))
      .sort();
    const screens = [];
    const byScreen = new Map();
    const consumed = [];
    for (const file of files) {
      const fullPath = path.join(this.outDir, file);
      const entry = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      if (entry.run_id !== this.runId) continue;
      consumed.push(fullPath);
      const prev = byScreen.get(entry.screen_id);
      if (prev) {
        if (prev.test_id && entry.test_id && prev.test_id !== entry.test_id) {
          throw new Error(`Duplicate screen_id: ${entry.screen_id}`);
        }
        if ((entry.retry || 0) >= (prev.retry || 0)) {
          byScreen.set(entry.screen_id, entry);
        }
      } else {
        byScreen.set(entry.screen_id, entry);
      }
    }
    for (const entry of byScreen.values()) screens.push(entry);
    for (const fullPath of consumed) {
      fs.rmSync(fullPath, { force: true });
    }
    const manifest = {
      schema_version: '2.0',
      run_id: this.runId,
      generated_at: new Date().toISOString(),
      tier: this.tier,
      adapter: 'frontbuild-playwright-reporter',
      lane_metrics: {
        capture_ms: this.startedAt ? Date.now() - this.startedAt : 0,
        concurrency: Math.max(1, Number(this.workers) || 1),
        retried_screens: 0,
        failed_screens: screens.filter((s) => s.sanity && s.sanity.capture_error).length,
        carried_forward_screens: 0,
      },
      screens,
      lifecycle_report: this.extraReports.lifecycle_report || null,
      motion_report: this.extraReports.motion_report || null,
      filmstrips: this.extraReports.filmstrips || [],
      flows_report: this.extraReports.flows_report || null,
      flow_shots: this.extraReports.flow_shots || [],
    };
    const outPath = path.join(this.outDir, 'evidence_manifest.json');
    fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2), 'utf8');
    return outPath;
  }
}

export default FrontbuildManifestReporter;
