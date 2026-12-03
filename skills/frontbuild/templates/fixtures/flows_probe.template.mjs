/**
 * frontbuild Isolated Fixture Blueprint 4/4: Zero-Config E2E Task Usability Probe (P5 ONLY)
 *
 * Architecture:
 * - Bounded concurrency (`runPool`) with STRICT per-flow isolated BrowserContext (zero route/storage bleed).
 * - Supports Playwright `page.route()` / `harPath` / `storageState` — NEVER couples to real backend!
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  clampConcurrency,
  createIsolatedContext,
  defaultConcurrency,
  isDirectRun,
  parseCommonArgs,
  runPool,
  waitForPageReady,
  withPreviewServer,
} from './_shared_harness.mjs';

export const FLOW_SPECS = [
  {
    flow_id: 'F1-primary-user-flow',
    name: 'Clean-state primary task -> live draft validation -> save -> status sync',
    urlPath: '/',
    readySelector: 'main',
    harPath: '',
    mapped_screens: ['01-home-dark-1440x900'],
    async setupRoutes(context, page) {
      await page.route('**/api/example/validate', async (route) => {
        const body = route.request().postDataJSON ? route.request().postDataJSON() || {} : {};
        if (!body.value) {
          return route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ error: '缺少必填项' }),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, items: ['option-a', 'option-b'] }),
        });
      });
    },
    async execute(page, stepShot) {
      await stepShot('01-initial');
      return { status: 'PASS', notes: 'Replace with real clean-state click/input/assert steps for this project.' };
    },
  },
];

async function runSingleFlow(browser, outDir, spec, contextOpts) {
  const { context, page } = await createIsolatedContext(browser, spec, contextOpts);
  const shots = [];
  const stepShot = async (label) => {
    const sp = path.join(outDir, 'shots', `${spec.flow_id}-${label}.png`);
    await page.screenshot({ path: sp });
    shots.push(sp);
  };
  try {
    if (typeof spec.setupRoutes === 'function') {
      await spec.setupRoutes(context, page);
    }
    await page.goto(`${contextOpts.baseUrl}${spec.urlPath}`, { waitUntil: 'domcontentloaded' });
    await waitForPageReady(page, { readySelector: spec.readySelector });
    const res = await spec.execute(page, stepShot);
    return { flow_id: spec.flow_id, name: spec.name, mapped_screens: spec.mapped_screens, shots, ...res };
  } catch (err) {
    await stepShot('error').catch(() => {});
    return { flow_id: spec.flow_id, name: spec.name, mapped_screens: spec.mapped_screens, shots, status: 'BLOCKER', notes: String(err) };
  } finally {
    await context.close();
  }
}

export async function runFlowProbes({
  browser,
  baseUrl,
  outDir = path.resolve('.frontbuild/flows'),
  flows: flowSpecs = FLOW_SPECS,
  concurrency = defaultConcurrency(),
  semaphore,
  blockExternalOrigins,
  storageState = '',
}) {
  fs.mkdirSync(path.join(outDir, 'shots'), { recursive: true });
  const contextOpts = { baseUrl, storageState, blockExternalOrigins };
  const flows = await runPool(
    flowSpecs, concurrency, (spec) => runSingleFlow(browser, outDir, spec, contextOpts), { semaphore },
  );
  const flowShots = flows.reduce((acc, f) => acc.concat(f.shots || []), []);
  const outJson = path.join(outDir, 'flows.json');
  fs.writeFileSync(
    outJson,
    JSON.stringify(
      { generated_at: new Date().toISOString(), concurrency: clampConcurrency(concurrency), flows },
      null,
      2,
    ),
    'utf8',
  );
  return { outPath: outJson, flows, flow_shots: flowShots };
}

async function main() {
  const opts = parseCommonArgs(process.argv.slice(2));
  const outDir = opts.outDir || path.resolve('.frontbuild/flows');
  const { chromium } = await import('playwright');

  await withPreviewServer({ baseUrl: opts.baseUrl }, async (baseUrl) => {
    const browser = await chromium.launch();
    try {
      const res = await runFlowProbes({
        browser,
        baseUrl,
        outDir,
        concurrency: opts.concurrency,
        storageState: opts.storageState,
      });
      console.log(`Flows probe complete -> ${res.outPath}`);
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
