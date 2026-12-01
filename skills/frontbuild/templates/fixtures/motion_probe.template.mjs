/**
 * frontbuild Isolated Fixture Blueprint 3/4: 3-Layer Motion & Reduced-Motion Probe (P4 ONLY)
 *
 * Isolation Rules:
 * - Created & executed ONLY when Panel 4 is selected.
 * - Outputs ONLY `motion.json` + 5-frame sequence screenshots for Filmstrip inspection.
 * - Measures Layer 1 (rAF FPS, P95 frame delta, >33ms/>50ms jank, CLS),
 *   Layer 2 (WAAPI / GPU compositor property whitelist),
 *   Layer 3 (5-frame capture progression),
 *   Layer 4 (prefers-reduced-motion: reduce zero-leak sweep RM-*).
 */
import fs from 'node:fs';
import path from 'node:path';

export const MOTION_PROBES = [
  {
    probe_id: 'A1-dialog-shutter',
    kind: 'modal',
    urlPath: '/',
    triggerSelector: '[data-testid="open-settings"]',
    targetSelector: '[role="dialog"]',
    closeKey: 'Escape',
    mapped_screens: ['01-home-dark-1440x900'],
  },
];

const NON_COMPOSITOR_PROPS = new Set(['width', 'height', 'top', 'left', 'right', 'bottom', 'margin', 'padding']);

async function measureWindow(page, triggerFn, durationMs = 320) {
  await page.evaluate(() => {
    window.__fbMotion = { deltas: [], cls: 0, last: performance.now(), running: true };
    const po = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (!e.hadRecentInput) window.__fbMotion.cls += e.value || 0;
      }
    });
    try { po.observe({ type: 'layout-shift', buffered: false }); } catch {}
    window.__fbMotion.po = po;
    const tick = (now) => {
      if (!window.__fbMotion.running) return;
      window.__fbMotion.deltas.push(now - window.__fbMotion.last);
      window.__fbMotion.last = now;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  await triggerFn();
  await page.waitForTimeout(durationMs);

  return page.evaluate(() => {
    window.__fbMotion.running = false;
    try { window.__fbMotion.po.disconnect(); } catch {}
    const deltas = window.__fbMotion.deltas.slice(1);
    const sorted = [...deltas].sort((a, b) => a - b);
    const avgDelta = deltas.length ? deltas.reduce((a, b) => a + b, 0) / deltas.length : 16.7;
    const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 16.7;
    return {
      frames: deltas.length,
      avgFPS: Number((1000 / Math.max(avgDelta, 1)).toFixed(1)),
      p95Ms: Number(p95.toFixed(2)),
      jank33: deltas.filter((d) => d > 33.4).length,
      jank50: deltas.filter((d) => d > 50).length,
      cls: Number(window.__fbMotion.cls.toFixed(4)),
    };
  });
}

async function main() {
  const outDirIdx = process.argv.indexOf('--out-dir');
  const outDir = path.resolve(outDirIdx > -1 ? process.argv[outDirIdx + 1] : '.frontbuild/motion');
  const urlIdx = process.argv.indexOf('--base-url');
  const baseUrl = urlIdx > -1 ? process.argv[urlIdx + 1] : 'http://127.0.0.1:4173';
  const { chromium } = await import('playwright');
  fs.mkdirSync(path.join(outDir, 'frames'), { recursive: true });

  const browser = await chromium.launch();
  const probes = [];
  const reducedMotionSweep = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    for (const spec of MOTION_PROBES) {
      await page.goto(`${baseUrl}${spec.urlPath}`, { waitUntil: 'networkidle' });
      const openMetrics = await measureWindow(page, () => page.locator(spec.triggerSelector).first().click());
      const nonCompositor = await page.evaluate((sel, banned) => {
        const el = document.querySelector(sel);
        if (!el) return [];
        const tp = getComputedStyle(el).transitionProperty.split(',').map((s) => s.trim());
        return tp.filter((p) => banned.includes(p));
      }, spec.targetSelector, Array.from(NON_COMPOSITOR_PROPS));

      // Capture 5 frames across reopen for Layer 3 Filmstrip review
      const framePaths = [];
      if (spec.closeKey) {
        await page.keyboard.press(spec.closeKey);
        await page.waitForTimeout(260);
      }
      await page.locator(spec.triggerSelector).first().click();
      for (let i = 1; i <= 5; i++) {
        const fp = path.join(outDir, 'frames', `${spec.probe_id}-f${i}.png`);
        await page.screenshot({ path: fp });
        framePaths.push(fp);
        await page.waitForTimeout(45);
      }
      probes.push({
        probe_id: spec.probe_id,
        kind: spec.kind,
        mapped_screens: spec.mapped_screens,
        openMetrics,
        nonCompositorProps: nonCompositor,
        framePaths,
        status: openMetrics.jank50 > 0 || nonCompositor.length > 0 ? 'FAIL' : openMetrics.p95Ms > 22 ? 'WARN' : 'PASS',
      });
    }
    await context.close();

    // Layer 4: prefers-reduced-motion: reduce zero-leak sweep
    const rmCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    const rmPage = await rmCtx.newPage();
    for (const spec of MOTION_PROBES) {
      await rmPage.goto(`${baseUrl}${spec.urlPath}`, { waitUntil: 'networkidle' });
      const leaks = await rmPage.evaluate(() => {
        const bad = [];
        for (const el of Array.from(document.querySelectorAll('button, [role="tab"], [role="dialog"], a')).slice(0, 120)) {
          const cs = getComputedStyle(el);
          const td = parseFloat(cs.transitionDuration) || 0;
          const ad = parseFloat(cs.animationDuration) || 0;
          if (td > 0.01 || ad > 0.01) bad.push({ tag: el.tagName, cls: el.className, td, ad });
        }
        return bad.slice(0, 10);
      });
      reducedMotionSweep.push({ probe_id: `RM-${spec.probe_id}`, status: leaks.length === 0 ? 'PASS' : 'FAIL', leaks });
    }
    await rmCtx.close();
  } finally {
    await browser.close();
  }

  const outJson = path.join(outDir, 'motion.json');
  fs.writeFileSync(outJson, JSON.stringify({ generated_at: new Date().toISOString(), probes, reducedMotionSweep }, null, 2), 'utf8');
  console.log(`Motion probe complete -> ${outJson}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
