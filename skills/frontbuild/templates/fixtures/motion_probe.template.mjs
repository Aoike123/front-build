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
  probeScreens,
  selectProbes,
  waitForPageReady,
  withFixtureBrowser,
} from './_shared_harness.mjs';

export const MOTION_PROBES = [
  {
    probe_id: 'A1-dialog-shutter',
    kind: 'modal',
    urlPath: '/',
    readySelector: 'main',
    triggerSelector: '[data-testid="open-settings"]',
    targetSelector: '[role="dialog"]',
    backdropSelector: '[data-testid="dialog-backdrop"]',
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

async function measureWindow(page, triggerFn, targetSelector, durationMs = 320) {
  await page.evaluate(() => {
    const motion = { deltas: [], cls: 0, loafs: [], last: performance.now(), running: true };
    window.__fbMotion = motion;
    const clsObs = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (!e.hadRecentInput) motion.cls += e.value || 0;
      }
    });
    try { clsObs.observe({ type: 'layout-shift', buffered: false }); } catch {}

    let loafObs = null;
    try {
      loafObs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          motion.loafs.push(Number((e.duration || 0).toFixed(2)));
        }
      });
      loafObs.observe({ type: 'long-animation-frame', buffered: false });
    } catch {
      loafObs = null;
    }

    motion.observers = [clsObs, loafObs].filter(Boolean);
    const tick = (now) => {
      if (!motion.running) return;
      motion.deltas.push(now - motion.last);
      motion.last = now;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  await triggerFn();
  const props = await scanNonCompositorProps(page, targetSelector, NON_COMPOSITOR_PROPS);
  await page.waitForTimeout(durationMs);

  const metrics = await page.evaluate(() => {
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
  return { metrics, props };
}

async function scanNonCompositorProps(page, targetSelector, banned) {
  return page.evaluate(({ sel, bannedList }) => {
    const found = new Set();
    const elements = Array.from(document.querySelectorAll(sel));
    for (const el of elements) {
      const tp = getComputedStyle(el).transitionProperty.split(',').map((s) => s.trim());
      for (const p of tp) {
        if (bannedList.includes(p)) found.add(p);
      }
    }
    if (typeof document.getAnimations === 'function') {
      for (const anim of document.getAnimations()) {
        const eff = anim.effect;
        const target = eff && eff.target;
        if (!target || !elements.some((el) => el.contains(target))) continue;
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
  }, { sel: targetSelector, bannedList: banned });
}

async function captureFilmstrip(page, spec, outDir) {
  const framePaths = [];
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
  signal,
  baseUrl,
  outDir = path.resolve('.frontbuild/motion'),
  probes: probeSpecs = MOTION_PROBES,
  blockExternalOrigins,
  only = null,
  storageState = '',
}) {
  fs.mkdirSync(path.join(outDir, 'frames'), { recursive: true });
  const probes = [];
  const reducedMotionSweep = [];
  const filmstrips = [];
  const screens = [];
  const contextOpts = { signal, baseUrl, storageState, blockExternalOrigins };

  // Lane B strictly runs sequentially (concurrency = 1) with an isolated context per probe
  const targets = selectProbes(probeSpecs, only);
  for (const spec of targets) {
    const { close: closeContext, page } = await createIsolatedContext(browser, spec, contextOpts);
    try {
      await page.goto(`${baseUrl}${spec.urlPath}`, { waitUntil: 'domcontentloaded' });
      await waitForPageReady(page, { signal: contextOpts.signal, readySelector: spec.readySelector || spec.triggerSelector });
      const layers = [spec.targetSelector, spec.scrimSelector || spec.backdropSelector].filter(Boolean);
      const selector = layers.join(', ');
      const open = await measureWindow(page, () => page.locator(spec.triggerSelector).first().click(), selector);
      let close = null;
      let closeDetached = null;
      if (spec.closeKey) {
        const nodes = await page.locator(selector).elementHandles();
        close = await measureWindow(page, () => page.keyboard.press(spec.closeKey), selector);
        // Closed layers may stay mounted, even after they stop matching the open selector.
        closeDetached = nodes.length > 0 && await page.waitForFunction(
          ({ nodes, selector }) => nodes.every((node) => !node.isConnected) && !document.querySelector(selector),
          { nodes, selector }, { timeout: 1500 },
        ).then(() => true, () => false);
        signal?.throwIfAborted();
      }
      if (!closeDetached) {
        // Replay the entrance from the initial page even if dismissal failed or is unspecified.
        await page.goto(`${baseUrl}${spec.urlPath}`, { waitUntil: 'domcontentloaded' });
        await waitForPageReady(page, { signal: contextOpts.signal, readySelector: spec.readySelector || spec.triggerSelector });
      }
      const { framePaths, captureMode } = await captureFilmstrip(page, spec, outDir);
      filmstrips.push(...framePaths);
      screens.push(...probeScreens(spec, framePaths[framePaths.length - 1], 'mapped_motion_probes'));
      const metrics = close ? [open.metrics, close.metrics] : [open.metrics];
      const nonCompositor = Array.from(new Set(open.props.concat(close ? close.props : [])));
      probes.push({
        probe_id: spec.probe_id,
        kind: spec.kind,
        mapped_screens: spec.mapped_screens,
        openMetrics: open.metrics,
        closeMetrics: close && close.metrics,
        closeDetached,
        nonCompositorProps: nonCompositor,
        capture_mode: captureMode,
        framePaths,
        status:
          closeDetached === false || metrics.some((m) => m.jank50 > 0 || m.loafCount > 0) || nonCompositor.length > 0
            ? 'FAIL'
            : metrics.some((m) => m.p95Ms > 22)
              ? 'WARN'
              : 'PASS',
      });
    } finally {
      await closeContext();
    }
  }

  for (const spec of targets) {
    const { close, page: rmPage } = await createIsolatedContext(browser, spec, {
      ...contextOpts,
      reducedMotion: 'reduce',
    });
    try {
      await rmPage.goto(`${baseUrl}${spec.urlPath}`, { waitUntil: 'domcontentloaded' });
      await waitForPageReady(rmPage, { signal, readySelector: spec.readySelector || spec.triggerSelector });
      await rmPage.locator(spec.triggerSelector).first().click();
      const leakSelector = [spec.targetSelector, spec.scrimSelector || spec.backdropSelector,
        'button, [role="tab"], [role="dialog"], a'].filter(Boolean).join(', ');
      const leaks = await rmPage.evaluate((selector) => {
        const bad = [];
        for (const el of document.querySelectorAll(selector)) {
          const cs = getComputedStyle(el);
          const td = cs.transitionDuration;
          const ad = cs.animationDuration;
          const allZero = [td, ad].every((list) => list.split(',').every((duration) => {
            const value = duration.trim().match(/^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)(?:ms|s)$/i);
            return value && Number(value[1]) === 0;
          }));
          if (!allZero) bad.push({ tag: el.tagName, cls: el.className, td, ad });
        }
        return bad.slice(0, 10);
      }, leakSelector);
      reducedMotionSweep.push({ probe_id: `RM-${spec.probe_id}`, status: leaks.length === 0 ? 'PASS' : 'FAIL', leaks });
    } finally {
      await close();
    }
  }

  signal?.throwIfAborted();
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
  return { outPath: outJson, probes, filmstrips, reducedMotionSweep, screens };
}

async function main() {
  const opts = parseCommonArgs(process.argv.slice(2));
  const outDir = opts.outDir || path.resolve('.frontbuild/motion');
  const { chromium } = await import('playwright');

  await withFixtureBrowser({ baseUrl: opts.baseUrl }, chromium, async ({ browser, baseUrl, signal }) => {
    const res = await runMotionProbes({ browser, baseUrl, signal, only: opts.only, outDir, storageState: opts.storageState });
    console.log(`Motion probe complete -> ${res.outPath}`);
  });
}

if (isDirectRun(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
