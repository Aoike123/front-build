/**
 * frontbuild Isolated Fixture Blueprint 2/4: Lifecycle & Overlay Probe (P3 ONLY)
 *
 * Isolation Rules:
 * - Created & executed ONLY when Panel 3 is selected.
 * - Outputs ONLY `lifecycle.json` (never mixes with static shots, motion, or E2E flows).
 * - Verifies 6-stage lifecycle: Open + elementFromPoint hit-test, initial focus,
 *   pointer drag-out accidental-dismissal guard, Esc top-layer isolation, teardown +
 *   focus restoration, and 60ms rapid reopen resilience.
 */
import fs from 'node:fs';
import path from 'node:path';

export const LIFECYCLE_PROBES = [
  {
    probe_id: 'L1-primary-dialog',
    name: 'Primary modal open/drag-guard/Esc/focus-restore/rapid-reopen',
    urlPath: '/',
    triggerSelector: '[data-testid="open-settings"]',
    layerSelector: '[role="dialog"]',
    backdropSelector: '[data-testid="dialog-backdrop"]',
    mapped_screens: ['01-home-dark-1440x900'],
  },
];

async function runProbe(page, spec) {
  const checks = {};
  await page.goto(spec.url, { waitUntil: 'networkidle' });

  const trigger = page.locator(spec.triggerSelector).first();
  await trigger.focus();
  await trigger.click();
  await page.waitForSelector(spec.layerSelector, { state: 'visible', timeout: 5000 });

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
  const layerBox = await page.locator(spec.layerSelector).first().boundingBox();
  if (layerBox) {
    await page.mouse.move(layerBox.x + 20, layerBox.y + 20);
    await page.mouse.down();
    await page.mouse.move(Math.max(2, layerBox.x - 40), Math.max(2, layerBox.y - 40));
    await page.mouse.up();
    await page.waitForTimeout(150);
  }
  checks.drag_out_guard_held = await page.locator(spec.layerSelector).first().isVisible();

  // 4. Esc dismissal + clean teardown + focus restoration
  await page.keyboard.press('Escape');
  await page.waitForTimeout(260);
  checks.closed_on_escape = !(await page.locator(spec.layerSelector).first().isVisible());
  checks.focus_restored = await page.evaluate((trigSel) => {
    const trig = document.querySelector(trigSel);
    return Boolean(trig && document.activeElement === trig);
  }, spec.triggerSelector);

  // 5. 60ms rapid reopen resilience
  await trigger.click();
  await page.waitForTimeout(40);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(60);
  await trigger.click();
  await page.waitForTimeout(240);
  checks.rapid_reopen_ok = await page.locator(spec.layerSelector).first().isVisible();

  const blockers = ['hit_test_visible', 'drag_out_guard_held', 'closed_on_escape', 'rapid_reopen_ok'].filter(
    (k) => !checks[k],
  );
  const warnings = ['initial_focus_in_layer', 'focus_restored'].filter((k) => !checks[k]);
  const status = blockers.length > 0 ? 'BLOCKER' : warnings.length > 0 ? 'WARN' : 'PASS';
  return { probe_id: spec.probe_id, name: spec.name, mapped_screens: spec.mapped_screens, status, checks, blockers, warnings };
}

async function main() {
  const outArgIdx = process.argv.indexOf('--out');
  const outPath = path.resolve(outArgIdx > -1 ? process.argv[outArgIdx + 1] : '.frontbuild/lifecycle.json');
  const urlArgIdx = process.argv.indexOf('--base-url');
  const baseUrl = urlArgIdx > -1 ? process.argv[urlArgIdx + 1] : 'http://127.0.0.1:4173';
  const { chromium } = await import('playwright');

  const browser = await chromium.launch();
  const results = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    for (const spec of LIFECYCLE_PROBES) {
      results.push(await runProbe(page, { ...spec, url: `${baseUrl}${spec.urlPath}` }));
    }
    await context.close();
  } finally {
    await browser.close();
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify({ generated_at: new Date().toISOString(), probes: results }, null, 2), 'utf8');
  console.log(`Lifecycle probe complete -> ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
