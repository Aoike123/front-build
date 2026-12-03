/**
 * frontbuild Tier 2 Unified Dual-Lane Fixture Runner
 *
 * Single shared preview server + single Chromium launch:
 * - Lane A (Parallel Bounded Pool): static_capture (P1/P2) + lifecycle_probe (P3) + flows_probe (P5)
 * - Lane B (Serial Exclusive CPU): motion_probe (P4) runs ONLY after all Lane A contexts close
 *
 * Usage:
 *   node run_fixtures.mjs --out-dir .frontbuild/changes/<id>/rounds/r1 --panels P1,P2,P3,P4,P5 [--only s01,s02] [--skip-panels P4] [--concurrency 4]
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  clampConcurrency,
  createRunId,
  createSemaphore,
  defaultConcurrency,
  isDirectRun,
  parseCommonArgs,
  withPreviewServer,
} from './_shared_harness.mjs';
import { captureStaticScreens } from './static_capture.mjs';
import { runLifecycleProbes } from './lifecycle_probe.mjs';
import { runMotionProbes } from './motion_probe.mjs';
import { runFlowProbes } from './flows_probe.mjs';

export async function runDualLaneFixtures(opts = {}) {
  const outDir = path.resolve(opts.outDir || '.frontbuild/round-evidence');
  const enabled = new Set(opts.panels || ['P1', 'P2']);
  for (const p of opts.skipPanels || []) {
    enabled.delete(p);
  }
  const concurrency = clampConcurrency(opts.concurrency === undefined ? defaultConcurrency() : opts.concurrency);
  const runId = createRunId();
  const runners = {
    captureStaticScreens: (opts.runners && opts.runners.captureStaticScreens) || captureStaticScreens,
    runLifecycleProbes: (opts.runners && opts.runners.runLifecycleProbes) || runLifecycleProbes,
    runMotionProbes: (opts.runners && opts.runners.runMotionProbes) || runMotionProbes,
    runFlowProbes: (opts.runners && opts.runners.runFlowProbes) || runFlowProbes,
  };

  fs.mkdirSync(outDir, { recursive: true });
  const startedAt = Date.now();
  const needStatic = enabled.has('P1') || enabled.has('P2');
  const needP3 = enabled.has('P3');
  const needP5 = enabled.has('P5');
  const needP4 = enabled.has('P4');

  // Lane A: Concurrent I/O pool across isolated BrowserContexts
  const fixtureOptions = {
    browser: opts.browser,
    baseUrl: opts.baseUrl,
    storageState: opts.storageState || '',
    blockExternalOrigins: opts.blockExternalOrigins,
  };
  const laneA = { ...fixtureOptions, concurrency, semaphore: createSemaphore(concurrency) };
  const laneATasks = [
    async () => needStatic && runners.captureStaticScreens({
      ...laneA,
      outDir: path.join(outDir, 'shots'),
      only: opts.only || null,
      failFast: Boolean(opts.failFast),
    }),
    async () => needP3 && runners.runLifecycleProbes({ ...laneA, outPath: path.join(outDir, 'lifecycle.json') }),
    async () => needP5 && runners.runFlowProbes({ ...laneA, outDir: path.join(outDir, 'flows') }),
  ];
  const settled = await Promise.allSettled(laneATasks.map((run) => run()));
  const failure = settled.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
  const [staticResult, lifecycleResult, flowsResult] = settled.map((result) => result.value);

  // Lane B: Serial CPU-clean exclusive motion lane (strictly AFTER Lane A finishes)
  let motionResult = null;
  if (needP4) {
    motionResult = await runners.runMotionProbes({
      ...fixtureOptions,
      outDir: path.join(outDir, 'motion'),
    });
  }

  const staticMetrics = (staticResult && staticResult.metrics) || {};
  const manifest = {
    schema_version: '2.0',
    run_id: runId,
    generated_at: new Date().toISOString(),
    tier: 'tier2',
    adapter: 'frontbuild-dual-lane',
    lane_metrics: {
      capture_ms: Date.now() - startedAt,
      concurrency,
      retried_screens: staticMetrics.retried_screens || 0,
      failed_screens: staticMetrics.failed_screens || 0,
      carried_forward_screens: 0,
    },
    screens: (staticResult && staticResult.screens) || [],
    lifecycle_report: lifecycleResult ? lifecycleResult.outPath : null,
    motion_report: motionResult ? motionResult.outPath : null,
    filmstrips: motionResult ? motionResult.filmstrips || [] : [],
    flows_report: flowsResult ? flowsResult.outPath : null,
    flow_shots: flowsResult ? flowsResult.flow_shots || [] : [],
  };

  const manifestPath = path.join(outDir, 'evidence_manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return { manifestPath, manifest };
}

async function main() {
  const opts = parseCommonArgs(process.argv.slice(2));
  const outDir = opts.outDir || path.resolve('.frontbuild/round-evidence');
  const { chromium } = await import('playwright');

  await withPreviewServer({ baseUrl: opts.baseUrl }, async (baseUrl) => {
    const browser = await chromium.launch();
    try {
      const { manifestPath, manifest } = await runDualLaneFixtures({
        browser,
        baseUrl,
        outDir,
        panels: opts.panels,
        skipPanels: opts.skipPanels,
        only: opts.only,
        concurrency: opts.concurrency,
        storageState: opts.storageState,
        failFast: opts.failFast,
      });
      console.log(`Dual-lane capture complete (${manifest.screens.length} screens) -> ${manifestPath}`);
    } finally {
      await browser.close();
    }
  });
}

if (isDirectRun(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
