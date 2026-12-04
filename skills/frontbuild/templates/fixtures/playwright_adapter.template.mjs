/**
 * frontbuild Tier 1 Native Runner Adapter (`@playwright/test` / Vitest Browser / Storybook)
 *
 * Plug directly into an existing project's Playwright test suite to reuse its native
 * `webServer`, parallel `workers`, `retries`, `storageState`, and MSW/Storybook setup.
 *
 * 1. Inside your `.spec.ts` files:
 *    `await frontbuildScreenshot(page, { screen_id, shell, domain, theme, viewport, source_paths }, { outDir, testInfo })`
 * 2. In `playwright.config.ts`:
 *    `reporter: [['./frontbuild.reporter.mjs', { outDir: '.frontbuild/tmp-shots' }]]`
 *    Each run prints its isolated manifest path. A successful run also publishes to
 *    manifestPath or FRONTBUILD_MANIFEST_PATH when configured. When outDir matches
 *    FRONTBUILD_ROUND_DIR, the default publication path is outDir/evidence_manifest.json.
 *    Parallel capture lanes receive their own run ID and manifest destination from capture.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { collectDomSanity } from './static_capture.mjs';
import { createRunId, validateScreenId, waitForPageReady } from './_shared_harness.mjs';

function scopeKey(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function resolveOutDir(outDir) {
  return path.resolve(outDir || process.env.FRONTBUILD_OUT_DIR || process.env.FRONTBUILD_ROUND_DIR || '.frontbuild/tmp-shots');
}

function writeAtomic(file, json) {
  const temp = file + '.' + createRunId() + '.tmp';
  try {
    fs.writeFileSync(temp, json, { flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export async function frontbuildScreenshot(page, screenMeta, opts = {}) {
  const screenId = validateScreenId(screenMeta.screen_id);
  const runId = process.env.FRONTBUILD_LANE_RUN_ID || opts.runId || process.env.FRONTBUILD_RUN_ID || createRunId();
  let testInfo = opts.testInfo;
  if (!testInfo && !opts.testId && process.env.TEST_WORKER_INDEX !== undefined) {
    const { test } = await import('@playwright/test');
    testInfo = test.info();
  }
  const testId = testInfo?.testId || opts.testId || createRunId();
  const retry = testInfo?.retry ?? opts.retry ?? 0;
  const outDir = resolveOutDir(opts.outDir);
  const runDir = path.join(outDir, scopeKey(runId));
  fs.mkdirSync(runDir, { recursive: true });

  const { stateReady, fontsReady } = await waitForPageReady(page, {
    readySelector: screenMeta.readySelector || opts.readySelector,
    waitGoneSelector: screenMeta.waitGoneSelector || opts.waitGoneSelector,
    signal: opts.signal,
  });
  const dom = await collectDomSanity(page);
  const key = scopeKey(testId, retry, screenId);
  const filename = key + '.png';
  const shotPath = path.join(runDir, filename);
  const masks = (opts.maskSelectors || screenMeta.maskSelectors || []).map((sel) => page.locator(sel));

  await page.screenshot({
    path: shotPath,
    fullPage: false,
    animations: 'disabled',
    ...(masks.length ? { mask: masks } : {}),
  });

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

  const sidecarPath = path.join(runDir, key + '.frontbuild.json');
  writeAtomic(sidecarPath, JSON.stringify(entry, null, 2));
  return entry;
}

// Playwright workers inherit their reporter's run ID. Embedded runs may share a parent process.
const activeReporters = new Set();

export class FrontbuildManifestReporter {
  constructor(options = {}) {
    const envId = process.env.FRONTBUILD_RUN_ID;
    const publishing = [...activeReporters].find((reporter) => reporter.runId === envId);
    this.inheritedRunId = publishing ? publishing.inheritedRunId : envId;
    const laneId = process.env.FRONTBUILD_LANE_RUN_ID;
    this.runId = laneId || options.runId || this.inheritedRunId || createRunId();
    this.outDir = resolveOutDir(options.outDir);
    this.tier = options.tier || 'tier1';
    this.runDir = path.join(this.outDir, scopeKey(this.runId));
    this.manifestPath = path.join(this.runDir, 'evidence_manifest.json');
    const destination = laneId ? process.env.FRONTBUILD_MANIFEST_PATH : options.manifestPath || process.env.FRONTBUILD_MANIFEST_PATH;
    const roundDir = process.env.FRONTBUILD_ROUND_DIR;
    if (destination) this.publishPath = path.resolve(destination);
    else if (roundDir && path.relative(this.outDir, path.resolve(roundDir)) === '') {
      this.publishPath = path.join(this.outDir, 'evidence_manifest.json');
    }
    this.extraReports = options.extraReports || {};
    this.startedAt = 0;
    this.workers = 1;
  }

  onBegin(config) {
    activeReporters.add(this);
    process.env.FRONTBUILD_RUN_ID = this.runId;
    fs.mkdirSync(this.runDir, { recursive: true });
    fs.rmSync(this.manifestPath, { force: true });
    for (const file of fs.readdirSync(this.runDir, { withFileTypes: true })) {
      if (file.isFile() && file.name.endsWith('.frontbuild.json')) {
        fs.unlinkSync(path.join(this.runDir, file.name));
      }
    }
    this.startedAt = Date.now();
    this.workers = (config && config.workers) || 1;
  }

  onEnd(result) {
    activeReporters.delete(this);
    if (process.env.FRONTBUILD_RUN_ID === this.runId) {
      const restore = [...activeReporters].at(-1)?.runId ?? this.inheritedRunId;
      if (restore) process.env.FRONTBUILD_RUN_ID = restore;
      else delete process.env.FRONTBUILD_RUN_ID;
    }
    if (!fs.existsSync(this.runDir)) return;
    const files = fs
      .readdirSync(this.runDir)
      .filter((f) => f.endsWith('.frontbuild.json'))
      .sort();
    const screens = [];
    const byScreen = new Map();
    const consumed = [];
    for (const file of files) {
      const fullPath = path.join(this.runDir, file);
      const entry = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      if (entry.run_id !== this.runId) continue;
      consumed.push(fullPath);
      const prev = byScreen.get(entry.screen_id);
      if (prev) {
        if (prev.test_id !== entry.test_id) {
          console.error(`Duplicate screen_id: ${entry.screen_id} in tests ${prev.test_id} and ${entry.test_id}`);
          return { status: 'failed' };
        }
        if ((entry.retry || 0) >= (prev.retry || 0)) {
          byScreen.set(entry.screen_id, entry);
        }
      } else {
        byScreen.set(entry.screen_id, entry);
      }
    }
    for (const entry of byScreen.values()) screens.push(entry);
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
    const json = JSON.stringify(manifest, null, 2);
    writeAtomic(this.manifestPath, json);
    if (this.publishPath && this.publishPath !== this.manifestPath && (!result || result.status === 'passed')) {
      fs.mkdirSync(path.dirname(this.publishPath), { recursive: true });
      writeAtomic(this.publishPath, json);
    }
    for (const fullPath of consumed) fs.rmSync(fullPath, { force: true });
    console.log('Frontbuild evidence manifest: ' + this.manifestPath);
    return this.manifestPath;
  }
}

export default FrontbuildManifestReporter;
