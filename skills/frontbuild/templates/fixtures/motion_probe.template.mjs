/**
 * frontbuild Isolated Fixture Blueprint 3/4: 4-Layer Motion & Reduced-Motion Probe (P4 ONLY — Lane B Serial Exclusive)
 *
 * Architecture:
 * - Lane B Serial Exclusive (`concurrency = 1`) with fresh isolated BrowserContext per probe (prevents CPU starvation).
 * - Layer 1: rAF FPS, P95 frame delta, >33ms/>50ms jank, CLS, AND Long Animation Frames (LoAF).
 * - Layer 2: `transitionProperty` + full `document.getAnimations()` keyframe compositor property scan.
 * - Layer 3: Deterministic WAAPI-scrub 5-frame Filmstrip capture (`0%, 25%, 50%, 75%, 100%`) eliminating screenshot I/O drift.
 * - Layer 4: `prefers-reduced-motion: reduce` zero-leak sweep (`RM-*`).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  createIsolatedContext,
  isDirectRun,
  parseCommonArgs,
  waitForPageReady,
  withPreviewServer,
} from './_shared_harness.mjs';

export const MOTION_PROBES = [
  {
    probe_id: 'A1-dialog-shutter',
    kind: 'modal',
    urlPath: '/',
    readySelector: 'main',
    triggerSelector: '[data-testid="open-settings"]',
    targetSelector: '[role="dialog"]',
    closeKey: 'Escape',
    mapped_screens: ['01-home-dark-1440x900'],
  },
];

const NON_COMPOSITOR_PROPS = [
  'width',
  'height',
  'top',
  'left',
  'right',
  'bottom',
  'margin',
  'padding',
  'box-shadow',
  'filter',
];

async function measureWindow(page, triggerFn, durationMs = 320) {
  await page.evaluate(() => {
    window.__fbMotion = { deltas: [], cls: 0, loafs: [], last: performance.now(), running: true };
    const clsObs = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (!e.hadRecentInput) window.__fbMotion.cls += e.value || 0;
      }
    });
    try { clsObs.observe({ type: 'layout-shift', buffered: false }); } catch {}

    let loafObs = null;
    try {
      loafObs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          window.__fbMotion.loafs.push(Number((e.duration || 0).toFixed(2)));
        }
      });
      loafObs.observe({ type: 'long-animation-frame', buffered: false });
    } catch {
      loafObs = null;
    }

    window.__fbMotion.observers = [clsObs, loafObs].filter(Boolean);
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
    for (const obs of window.__fbMotion.observers || []) {
      try { obs.disconnect(); } catch {}
    }
    const deltas = window.__fbMotion.deltas.slice(1);
    const sorted = [...deltas].sort((a, b) => a - b);
    const avgDelta = deltas.length ? deltas.reduce((a, b) => a + b, 0) / deltas.length : 16.7;
    const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 16.7;
    const loafs = window.__fbMotion.loafs || [];
    return {
      frames: deltas.length,
      avgFPS: Number((1000 / Math.max(avgDelta, 1)).toFixed(1)),
      p95Ms: Number(p95.toFixed(2)),
      jank33: deltas.filter((d) => d > 33.4).length,
      jank50: deltas.filter((d) => d > 50).length,
      cls: Number(window.__fbMotion.cls.toFixed(4)),
      loafCount: loafs.length,
      maxLoafMs: loafs.length ? Math.max(...loafs) : 0,
    };
  });
}

async function scanNonCompositorProps(page, targetSelector, banned) {
  return page.evaluate((sel, bannedList) => {
    const found = new Set();
    const el = document.querySelector(sel);
    if (el) {
      const tp = getComputedStyle(el).transitionProperty.split(',').map((s) => s.trim());
      for (const p of tp) {
        if (bannedList.includes(p)) found.add(p);
      }
    }
    if (typeof document.getAnimations === 'function') {
      for (const anim of document.getAnimations()) {
        const eff = anim.effect;
        const target = eff && eff.target;
        if (!target || (el && !el.contains(target) && target !== el)) continue;
        if (eff && typeof eff.getKeyframes === 'function') {
          for (const kf of eff.getKeyframes()) {
            for (const key of Object.keys(kf)) {
              const kebab = key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
              if (bannedList.includes(kebab)) found.add(kebab);
            }
          }
        }
      }
    }
    return Array.from(found);
  }, targetSelector, banned);
}

async function captureFilmstrip(page, spec, outDir) {
  const framePaths = [];
  if (spec.closeKey) {
    await page.keyboard.press(spec.closeKey);
    await page.locator(spec.targetSelector).first().waitFor({ state: 'hidden', timeout: 1500 }).catch(() => {});
  }
  await page.locator(spec.triggerSelector).first().click();

  const waapiDuration = await page.evaluate((sel) => {
    if (typeof document.getAnimations !== 'function') return 0;
    const root = document.querySelector(sel);
    const active = document.getAnimations().filter((anim) => {
      const target = anim.effect && anim.effect.target;
      return !root || !target || root === target || root.contains(target);
    });
    if (!active.length) return 0;
    let maxDur = 0;
    for (const anim of active) {
      const timing = anim.effect && anim.effect.getComputedTiming ? anim.effect.getComputedTiming() : {};
      const dur = Number(timing.activeDuration || timing.duration || 0);
      if (Number.isFinite(dur) && dur > maxDur) maxDur = dur;
      anim.pause();
    }
    window.__fbScrubAnims = active;
    return maxDur;
  }, spec.targetSelector);

  const fractions = [0, 0.25, 0.5, 0.75, 1.0];
  let captureMode = 'raf-fallback';

  if (waapiDuration > 0) {
    captureMode = 'waapi-scrub';
    for (let i = 0; i < fractions.length; i++) {
      const t = waapiDuration * fractions[i];
      await page.evaluate((ms) => {
        for (const anim of window.__fbScrubAnims || []) {
          try { anim.currentTime = ms; } catch {}
        }
        return new Promise((r) => requestAnimationFrame(() => r()));
      }, t);
      const fp = path.join(outDir, 'frames', `${spec.probe_id}-f${i + 1}.png`);
      await page.screenshot({ path: fp });
      framePaths.push(fp);
    }
    await page.evaluate(() => {
      for (const anim of window.__fbScrubAnims || []) {
        try { anim.play(); } catch {}
      }
      window.__fbScrubAnims = [];
    });
  } else {
    for (let i = 1; i <= 5; i++) {
      const fp = path.join(outDir, 'frames', `${spec.probe_id}-f${i}.png`);
      await page.screenshot({ path: fp });
      framePaths.push(fp);
    }
  }
  return { framePaths, captureMode };
}

export async function runMotionProbes({
  browser,
  baseUrl,
  outDir = path.resolve('.frontbuild/motion'),
  probes: probeSpecs = MOTION_PROBES,
  storageState = '',
}) {
  fs.mkdirSync(path.join(outDir, 'frames'), { recursive: true });
  const probes = [];
  const reducedMotionSweep = [];
  const filmstrips = [];

  // Lane B strictly runs sequentially (concurrency = 1) with an isolated context per probe
  for (const spec of probeSpecs) {
    const { context, page } = await createIsolatedContext(browser, spec, { storageState });
    try {
      await page.goto(`${baseUrl}${spec.urlPath}`, { waitUntil: 'domcontentloaded' });
      await waitForPageReady(page, { readySelector: spec.readySelector || spec.triggerSelector });
      const openMetrics = await measureWindow(page, () => page.locator(spec.triggerSelector).first().click());
      const nonCompositor = await scanNonCompositorProps(page, spec.targetSelector, NON_COMPOSITOR_PROPS);
      const { framePaths, captureMode } = await captureFilmstrip(page, spec, outDir);
      filmstrips.push(...framePaths);
      probes.push({
        probe_id: spec.probe_id,
        kind: spec.kind,
        mapped_screens: spec.mapped_screens,
        openMetrics,
        nonCompositorProps: nonCompositor,
        capture_mode: captureMode,
        framePaths,
        status:
          openMetrics.jank50 > 0 || openMetrics.loafCount > 0 || nonCompositor.length > 0
            ? 'FAIL'
            : openMetrics.p95Ms > 22
              ? 'WARN'
              : 'PASS',
      });
    } finally {
      await context.close();
    }
  }

  for (const spec of probeSpecs) {
    const { context: rmCtx, page: rmPage } = await createIsolatedContext(browser, spec, {
      reducedMotion: 'reduce',
      storageState,
    });
    try {
      await rmPage.goto(`${baseUrl}${spec.urlPath}`, { waitUntil: 'domcontentloaded' });
      await waitForPageReady(rmPage, { readySelector: spec.readySelector || spec.triggerSelector });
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
    } finally {
      await rmCtx.close();
    }
  }

  const outJson = path.join(outDir, 'motion.json');
  fs.writeFileSync(
    outJson,
    JSON.stringify(
      { generated_at: new Date().toISOString(), lane: 'serial-exclusive', probes, reducedMotionSweep },
      null,
      2,
    ),
    'utf8',
  );
  return { outPath: outJson, probes, filmstrips, reducedMotionSweep };
}

async function main() {
  const opts = parseCommonArgs(process.argv.slice(2));
  const outDir = opts.outDir || path.resolve('.frontbuild/motion');
  const { chromium } = await import('playwright');

  await withPreviewServer({ baseUrl: opts.baseUrl }, async (baseUrl) => {
    const browser = await chromium.launch();
    try {
      const res = await runMotionProbes({ browser, baseUrl, outDir, storageState: opts.storageState });
      console.log(`Motion probe complete -> ${res.outPath}`);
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
