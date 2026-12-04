/**
 * frontbuild Isolated Fixture Blueprint 1/4: Static Multi-Viewport Capture (P1 & P2)
 *
 * Copy alongside `_shared_harness.mjs` (from `_shared_harness.template.mjs`) during Stage 2.
 *
 * Architecture:
 * - Bounded concurrency pool (`runPool`) with strict per-screen isolated BrowserContext.
 * - Single-screen retry (`withRetry`) + structured `sanity.capture_error` fallback (never aborts whole batch unless `--fail-fast`).
 * - Built-in 5 Hard Sanity Gates + optional `harPath` / `storageState` / `fixedTime` / `maskSelectors` / `source_paths`.
 *
 * Usage:
 *   node static_capture.mjs --out-dir .frontbuild/changes/<id>/rounds/r1/shots [--only s01,s02] [--concurrency 4]
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  clampConcurrency,
  createIsolatedContext,
  createRunId,
  defaultConcurrency,
  isDirectRun,
  parseCommonArgs,
  runPool,
  waitForPageReady,
  withFixtureBrowser,
  withRetry,
} from './_shared_harness.mjs';

export const SCREENS = [
  {
    screen_id: '01-home-dark-1440x900',
    shell: 'web',
    domain: 'home',
    theme: 'dark',
    viewport: '1440x900',
    profile: 'A',
    urlPath: '/?theme=dark',
    readySelector: 'main',
    waitGoneSelector: '',
    source_paths: ['src/pages/Home.tsx'],
    maskSelectors: [],
    harPath: '',
    fixedTime: '',
    actions: [],
  },
];

export const LEAK_PATTERNS = [
  /[A-Z]:\\Users\\/i,
  /\/Users\/[a-zA-Z0-9._-]+\//,
  /\b(undefined|NaN|\[object Object\])\b/,
];

export async function collectDomSanity(page) {
  return page.evaluate((patterns) => {
    const imgs = Array.from(document.querySelectorAll('img')).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const brokenImages = imgs.filter((img) => !img.complete || img.naturalWidth === 0).length;
    const horizontalOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 2;
    const text = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 60000);
    const leaked = [];
    for (const raw of patterns) {
      const re = new RegExp(raw.source, raw.flags);
      const m = text.match(re);
      if (m) leaked.push(m[0]);
    }
    return { brokenImages, horizontalOverflow, leakedTokens: Array.from(new Set(leaked)) };
  }, LEAK_PATTERNS.map((r) => ({ source: r.source, flags: r.flags })));
}

async function captureSingleScreen(browser, outDir, spec, contextOpts) {
  const { close, page } = await createIsolatedContext(browser, spec, contextOpts);
  try {
    const pageErrors = [];
    const failedAssets = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('response', (res) => {
      if (res.status() >= 400 && !res.url().endsWith('/favicon.ico')) {
        failedAssets.push(`${res.status()} ${res.url()}`);
      }
    });

    await page.goto(`${contextOpts.baseUrl}${spec.urlPath}`, { waitUntil: 'domcontentloaded' });
    for (const act of spec.actions || []) {
      if (act.type === 'click') await page.locator(act.selector).first().click();
      if (act.type === 'waitMs') await page.waitForTimeout(act.ms);
    }

    const { stateReady, fontsReady } = await waitForPageReady(page, { signal: contextOpts.signal,
      readySelector: spec.readySelector,
      waitGoneSelector: spec.waitGoneSelector,
    });
    const domTelemetry = await collectDomSanity(page);

    const filename = `${spec.screen_id}.png`;
    const shotPath = path.join(outDir, filename);
    const mask = (spec.maskSelectors || []).map((sel) => page.locator(sel));
    await page.screenshot({
      path: shotPath,
      fullPage: false,
      animations: 'disabled',
      ...(mask.length ? { mask } : {}),
    });

    return {
      screen_id: spec.screen_id,
      filename,
      path: shotPath,
      shell: spec.shell,
      domain: spec.domain,
      theme: spec.theme,
      viewport: spec.viewport,
      profile: spec.profile || 'A',
      ready_selector: spec.readySelector || '',
      source_paths: spec.source_paths || [],
      carried_forward: false,
      sanity: {
        fonts_ready: fontsReady,
        state_ready: stateReady,
        page_errors: pageErrors.length,
        broken_images: domTelemetry.brokenImages,
        failed_assets: failedAssets.length,
        horizontal_overflow: domTelemetry.horizontalOverflow,
        leaked_tokens: domTelemetry.leakedTokens,
        notes: [...pageErrors, ...failedAssets].slice(0, 5).join(' | '),
      },
    };
  } finally {
    await close();
  }
}

export async function captureStaticScreens({
  browser,
  signal,
  baseUrl,
  outDir,
  screens = SCREENS,
  only = null,
  concurrency = defaultConcurrency(),
  semaphore,
  blockExternalOrigins,
  storageState = '',
  failFast = false,
}) {
  fs.mkdirSync(outDir, { recursive: true });
  const targets = only ? screens.filter((s) =>
    [s.screen_id, ...(s.mapped_lifecycle_probes || []), ...(s.mapped_motion_probes || []), ...(s.mapped_flows || [])]
      .some((id) => only.has(id)),
  ) : screens;
  const startedAt = Date.now();
  let retriedScreens = 0;
  let failedScreens = 0;
  const contextOpts = { signal, baseUrl, storageState, blockExternalOrigins, freezeStatic: true };

  const captured = await runPool(targets, concurrency, async (spec) => {
    try {
      const { value, retries } = await withRetry(
        () => captureSingleScreen(browser, outDir, spec, contextOpts),
        1,
      );
      if (retries > 0) retriedScreens += 1;
      value.sanity.retries = retries;
      return value;
    } catch (err) {
      signal?.throwIfAborted();
      if (failFast) throw err;
      failedScreens += 1;
      return {
        screen_id: spec.screen_id,
        filename: `${spec.screen_id}.png`,
        path: path.join(outDir, `${spec.screen_id}.png`),
        shell: spec.shell,
        domain: spec.domain,
        theme: spec.theme,
        viewport: spec.viewport,
        profile: spec.profile || 'A',
        ready_selector: spec.readySelector || '',
        source_paths: spec.source_paths || [],
        carried_forward: false,
        sanity: {
          fonts_ready: false,
          state_ready: false,
          page_errors: 0,
          broken_images: 0,
          failed_assets: 0,
          horizontal_overflow: false,
          leaked_tokens: [],
          capture_error: String(err && err.stack ? err.stack : err),
          retries: 1,
          notes: String(err),
        },
      };
    }
  }, { semaphore });

  return {
    screens: captured,
    metrics: {
      capture_ms: Date.now() - startedAt,
      concurrency: clampConcurrency(concurrency),
      retried_screens: retriedScreens,
      failed_screens: failedScreens,
    },
  };
}

async function main() {
  const opts = parseCommonArgs(process.argv.slice(2));
  const outDir = opts.outDir || path.resolve('.frontbuild/tmp-shots');
  const { chromium } = await import('playwright');

  await withFixtureBrowser({ baseUrl: opts.baseUrl }, chromium, async ({ browser, baseUrl, signal }) => {
    const result = await captureStaticScreens({
      browser,
      signal,
      baseUrl,
      outDir,
      only: opts.only,
      concurrency: opts.concurrency,
      storageState: opts.storageState,
      failFast: opts.failFast,
    });

    const manifestPath = path.join(outDir, 'evidence_manifest.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          schema_version: '2.0',
          run_id: createRunId(),
          generated_at: new Date().toISOString(),
          tier: 'tier2',
          adapter: 'frontbuild-static-capture',
          lane_metrics: result.metrics,
          screens: result.screens,
        },
        null,
        2,
      ),
      'utf8',
    );
    console.log(`Captured ${result.screens.length} screens -> ${manifestPath}`);
  });
}

if (isDirectRun(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
