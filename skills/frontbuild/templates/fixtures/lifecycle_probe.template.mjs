/**
 * frontbuild Isolated Fixture Blueprint 2/4: Lifecycle, Overlay & A11y Probe (P3 ONLY)
 *
 * Architecture:
 * - Bounded concurrency (`runPool`) with STRICT per-probe isolated BrowserContext (zero cross-probe state bleed).
 * - State-based Playwright waits replacing brittle fixed timeouts (only retains 60ms rapid-reopen stress interval).
 * - Optional `@axe-core/playwright` WCAG 2.1 AA scan (auto-detected via dynamic import; degrades gracefully if absent).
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

export const LIFECYCLE_PROBES = [
  {
    probe_id: 'L1-primary-dialog',
    name: 'Primary modal open/drag-guard/Esc/focus-restore/rapid-reopen',
    urlPath: '/',
    readySelector: 'main',
    triggerSelector: '[data-testid="open-settings"]',
    layerSelector: '[role="dialog"]',
    backdropSelector: '[data-testid="dialog-backdrop"]',
    mapped_screens: ['01-home-dark-1440x900'],
  },
];

async function tryLoadAxeBuilder() {
  try {
    const mod = await import('@axe-core/playwright');
    return mod.default || mod.AxeBuilder || null;
  } catch {
    return null;
  }
}

async function runSingleProbe(browser, spec, AxeBuilder, contextOpts) {
  const { context, page } = await createIsolatedContext(browser, spec, contextOpts);
  try {
    const checks = {};
    await page.goto(`${contextOpts.baseUrl}${spec.urlPath}`, { waitUntil: 'domcontentloaded' });
    await waitForPageReady(page, { readySelector: spec.readySelector || spec.triggerSelector });

    const trigger = page.locator(spec.triggerSelector).first();
    const layer = page.locator(spec.layerSelector).first();
    await trigger.focus();
    await trigger.click();
    await layer.waitFor({ state: 'visible', timeout: 5000 });

    // 1. Hit-test visibility (no z-index occlusion)
    checks.hit_test_visible = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return Boolean(hit && (el === hit || el.contains(hit)));
    }, spec.layerSelector);

    // 2. Initial focus enters layer
    checks.initial_focus_in_layer = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      return Boolean(el && document.activeElement && el.contains(document.activeElement));
    }, spec.layerSelector);

    // 3. Pointer drag-out accidental dismissal guard
    const layerBox = await layer.boundingBox();
    if (layerBox) {
      await page.mouse.move(layerBox.x + 20, layerBox.y + 20);
      await page.mouse.down();
      await page.mouse.move(Math.max(2, layerBox.x - 40), Math.max(2, layerBox.y - 40));
      await page.mouse.up();
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    }
    checks.drag_out_guard_held = await layer.isVisible();

    // Optional @axe-core/playwright WCAG 2.1 AA audit on open layer
    let axeViolations = [];
    if (AxeBuilder) {
      const axeRes = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
      axeViolations = (axeRes.violations || [])
        .filter((v) => v.impact === 'critical' || v.impact === 'serious')
        .map((v) => ({
          id: v.id,
          impact: v.impact,
          help: v.help,
          nodes: (v.nodes || []).length,
        }));
    } else {
      checks.builtin_aria_role_ok = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        const role = el.getAttribute('role');
        const label = el.getAttribute('aria-label') || el.getAttribute('aria-labelledby');
        return Boolean(role && label);
      }, spec.layerSelector);
    }

    // 4. Esc dismissal + clean teardown + focus restoration
    await page.keyboard.press('Escape');
    try {
      await layer.waitFor({ state: 'hidden', timeout: 1500 });
      checks.closed_on_escape = true;
    } catch {
      checks.closed_on_escape = false;
    }
    checks.focus_restored = await page.evaluate((trigSel) => {
      const trig = document.querySelector(trigSel);
      return Boolean(trig && document.activeElement === trig);
    }, spec.triggerSelector);

    // 5. Deliberate 60ms rapid reopen resilience stress test
    await trigger.click();
    await page.waitForTimeout(40);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(60);
    await trigger.click();
    try {
      await layer.waitFor({ state: 'visible', timeout: 1500 });
      checks.rapid_reopen_ok = true;
    } catch {
      checks.rapid_reopen_ok = false;
    }

    const blockers = ['hit_test_visible', 'drag_out_guard_held', 'closed_on_escape', 'rapid_reopen_ok'].filter(
      (k) => !checks[k],
    );
    if (axeViolations.some((v) => v.impact === 'critical')) {
      blockers.push('axe_critical_violation');
    }
    const warnings = ['initial_focus_in_layer', 'focus_restored'].filter((k) => !checks[k]);
    if (axeViolations.some((v) => v.impact === 'serious')) {
      warnings.push('axe_serious_violation');
    }
    const status = blockers.length > 0 ? 'BLOCKER' : warnings.length > 0 ? 'WARN' : 'PASS';
    return {
      probe_id: spec.probe_id,
      name: spec.name,
      mapped_screens: spec.mapped_screens,
      status,
      checks,
      axe_available: Boolean(AxeBuilder),
      axe_violations: axeViolations,
      blockers,
      warnings,
    };
  } finally {
    await context.close();
  }
}

export async function runLifecycleProbes({
  browser,
  baseUrl,
  outPath = path.resolve('.frontbuild/lifecycle.json'),
  probes = LIFECYCLE_PROBES,
  concurrency = defaultConcurrency(),
  semaphore,
  blockExternalOrigins,
  storageState = '',
}) {
  const AxeBuilder = await tryLoadAxeBuilder();
  const contextOpts = { baseUrl, storageState, blockExternalOrigins };
  const results = await runPool(
    probes, concurrency, (spec) => runSingleProbe(browser, spec, AxeBuilder, contextOpts), { semaphore },
  );
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        generated_at: new Date().toISOString(),
        axe_available: Boolean(AxeBuilder),
        concurrency: clampConcurrency(concurrency),
        probes: results,
      },
      null,
      2,
    ),
    'utf8',
  );
  return { outPath, probes: results, axe_available: Boolean(AxeBuilder) };
}

async function main() {
  const opts = parseCommonArgs(process.argv.slice(2));
  const outPath = opts.out || (opts.outDir ? path.join(opts.outDir, 'lifecycle.json') : path.resolve('.frontbuild/lifecycle.json'));
  const { chromium } = await import('playwright');

  await withPreviewServer({ baseUrl: opts.baseUrl }, async (baseUrl) => {
    const browser = await chromium.launch();
    try {
      const res = await runLifecycleProbes({
        browser,
        baseUrl,
        outPath,
        concurrency: opts.concurrency,
        storageState: opts.storageState,
      });
      console.log(`Lifecycle probe complete -> ${res.outPath}`);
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
