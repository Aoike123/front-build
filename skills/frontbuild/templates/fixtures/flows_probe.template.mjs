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
  probeScreens,
  selectProbes,
  runPool,
  untilAborted,
  waitForPageReady,
  withFixtureBrowser,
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
    async execute(page, stepShot, runStep) {
      // Wrap each real action/assertion in await runStep(async () => { ... }).
      return { status: 'WARN', notes: 'No project-specific flow steps configured.' };
    },
  },
];

async function executeFlow(context, page, spec, stepShot, { baseUrl, signal }) {
  if (spec.setupRoutes) await untilAborted(spec.setupRoutes(context, page, signal), signal);
  await page.goto(baseUrl + spec.urlPath, { waitUntil: 'domcontentloaded' });
  const { stateReady } = await waitForPageReady(page, {
    signal, readySelector: spec.readySelector, waitGoneSelector: spec.waitGoneSelector,
  });
  if (!stateReady) {
    return { status: 'BLOCKER', notes: 'The initial state was not ready. No flow steps executed.' };
  }

  let completedSteps = 0;
  const runStep = async (action) => {
    signal?.throwIfAborted();
    await untilAborted(action(), signal);
    completedSteps++;
  };
  const result = await untilAborted(spec.execute?.(page, stepShot, runStep, signal), signal);
  if (!result || !['PASS', 'WARN', 'FAIL', 'BLOCKER'].includes(result.status)) {
    return { status: 'WARN', notes: 'The flow did not report a supported result.' };
  }
  if (result.status === 'PASS' && !completedSteps) {
    return { status: 'WARN', notes: 'No completed action or assertion was recorded with runStep.' };
  }
  return result;
}

async function runSingleFlow(browser, outDir, spec, contextOpts) {
  const { close, context, page } = await createIsolatedContext(browser, spec, contextOpts);
  const shots = [];
  const stepShot = async (label) => {
    const sp = path.join(outDir, 'shots', `${spec.flow_id}-${label}.png`);
    await page.screenshot({ path: sp });
    shots.push(sp);
  };
  try {
    const result = await executeFlow(context, page, spec, stepShot, contextOpts).catch((err) => ({
      status: 'BLOCKER', notes: String(err),
    }));
    contextOpts.signal?.throwIfAborted();
    if (!shots.length || result.status === 'BLOCKER') await stepShot(result.status === 'BLOCKER' ? 'error' : 'final');
    return {
      ...result, flow_id: spec.flow_id, name: spec.name, mapped_screens: spec.mapped_screens, shots,
    };
  } finally {
    await close();
  }
}

export async function runFlowProbes({
  browser,
  signal,
  baseUrl,
  outDir = path.resolve('.frontbuild/flows'),
  flows: flowSpecs = FLOW_SPECS,
  concurrency = defaultConcurrency(),
  semaphore,
  blockExternalOrigins,
  only = null,
  storageState = '',
}) {
  fs.mkdirSync(path.join(outDir, 'shots'), { recursive: true });
  const contextOpts = { signal, baseUrl, storageState, blockExternalOrigins };
  const targets = selectProbes(flowSpecs, only);
  const flows = await runPool(
    targets, concurrency, (spec) => runSingleFlow(browser, outDir, spec, contextOpts), { semaphore },
  );
  signal?.throwIfAborted();
  const flowShots = flows.flatMap((f) => f.shots);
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
  const screens = targets.flatMap((spec, i) => probeScreens(spec, flows[i].shots.at(-1), 'mapped_flows'));
  return { outPath: outJson, flows, flow_shots: flowShots, screens };
}

async function main() {
  const opts = parseCommonArgs(process.argv.slice(2));
  const outDir = opts.outDir || path.resolve('.frontbuild/flows');
  const { chromium } = await import('playwright');

  await withFixtureBrowser({ baseUrl: opts.baseUrl }, chromium, async ({ browser, baseUrl, signal }) => {
    const res = await runFlowProbes({
      browser,
      signal,
      baseUrl,
      outDir,
      only: opts.only,
      concurrency: opts.concurrency,
      storageState: opts.storageState,
    });
    console.log(`Flows probe complete -> ${res.outPath}`);
  });
}

if (isDirectRun(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
