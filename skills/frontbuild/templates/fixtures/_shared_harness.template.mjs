/**
 * frontbuild Shared Fixture Harness (Zero External Dependencies, Node 20+ ESM)
 *
 * Copy alongside generated fixture scripts as `_shared_harness.mjs`.
 * Provides:
 * - Unified preview server lifecycle (`withPreviewServer`, `getFreePort`, `waitForHttp`, `killTree`)
 * - Bounded async concurrency pool (`runPool`) & per-item retry (`withRetry`)
 * - Strict per-task isolated BrowserContext factory (`createIsolatedContext`: storageState, HAR, clock, freeze CSS)
 * - Deterministic page readiness gate (`waitForPageReady`: replaces brittle networkidle)
 * - Unified CLI argument parsing (`parseCommonArgs`) & entry guard (`isDirectRun`)
 */
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export function validateScreenId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(id)) {
    throw new Error('Invalid screen_id: ' + id);
  }
  return id;
}

// A probe can be selected directly or through any of its assigned screens.
export function selectProbes(specs, only) {
  return specs.flatMap((spec) => {
    const id = spec.probe_id ?? spec.flow_id;
    const mapped = spec.mapped_screens?.length ? spec.mapped_screens : [id];
    const selected = only && !only.has(id) ? mapped.filter((s) => only.has(s)) : mapped;
    return selected.length ? [{ ...spec, mapped_screens: selected.map(validateScreenId) }] : [];
  });
}

export function probeScreens(spec, shot, mapping) {
  return spec.mapped_screens.map((screen_id) => ({
    screen_id,
    filename: path.basename(shot),
    path: path.resolve(shot),
    shell: spec.shell || 'web',
    domain: spec.domain || 'general',
    theme: spec.theme || 'dark',
    viewport: spec.viewport || '1440x900',
    [mapping]: [spec.probe_id ?? spec.flow_id],
  }));
}

export function untilAborted(work, signal) {
  if (!signal) return work;
  let cancel;
  const aborted = new Promise((_, reject) => {
    cancel = () => reject(signal.reason);
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener('abort', cancel));
}

export function createRunId() {
  return typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
}

export function defaultConcurrency() {
  const cpus = os.cpus ? os.cpus().length : 4;
  return Math.min(4, Math.max(1, Math.floor(cpus / 2)));
}

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export async function killTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/pid', String(child.pid), '/f', '/t'], { stdio: 'ignore' });
    if (result.status !== 0 && child.exitCode === null && child.signalCode === null && child.kill()) {
      throw result.error || new Error(`taskkill failed to clean up the preview process tree (exit ${result.status})`);
    }
    return;
  }
  function signalTree(signal) {
    try {
      return process.kill(-child.pid, signal);
    } catch (err) {
      if (err.code !== 'ESRCH') throw err;
      return child.exitCode === null && child.signalCode === null && child.kill(signal);
    }
  }
  if (!signalTree('SIGTERM')) return;
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    if (!signalTree(0)) return;
  }
  signalTree('SIGKILL');
}

function probeHttpOnce(urlStr, signal, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      resolve(false);
      return;
    }
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.request(
      parsed,
      { method: 'GET', timeout: timeoutMs, signal },
      (res) => {
        res.resume();
        resolve(typeof res.statusCode === 'number' && res.statusCode < 400);
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

export async function waitForHttp(urlStr, timeoutMs = 20000, stop) {
  const signal = typeof stop === 'function' ? undefined : stop;
  const check = () => {
    signal?.throwIfAborted();
    if (typeof stop === 'function' && stop()) throw new Error('Preview readiness aborted');
  };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    check();
    const ready = await probeHttpOnce(urlStr, signal);
    check();
    if (ready) return;
    await delay(250, undefined, { signal });
  }
  throw new Error(`Preview server did not become ready at ${urlStr} within ${timeoutMs}ms`);
}

export async function withPreviewServer(opts, fn) {
  const options = opts || {};
  const controller = new AbortController();
  const signal = controller.signal;
  const onSignal = () => controller.abort(new Error('Fixture run interrupted'));
  const onAbort = () => controller.abort(options.signal.reason);
  options.signal?.throwIfAborted();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  let serverProc;
  try {
    if (options.baseUrl) {
      return await untilAborted(fn(options.baseUrl, signal), signal);
    }
    const port = await getFreePort();
    signal.throwIfAborted();
    const baseUrl = `http://127.0.0.1:${port}`;
    const defaultCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    const viteBin = path.resolve(process.cwd(), 'node_modules/vite/bin/vite.js');
    const previewArgs = ['preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'];
    const args = options.serverArgs || ['vite', ...previewArgs];
    const useLocalVite = !options.serverCmd && args[0] === 'vite' && fs.existsSync(viteBin);
    const serverCmd = options.serverCmd || (useLocalVite ? process.execPath : defaultCmd);
    const serverArgs = useLocalVite ? [viteBin, ...args.slice(1)] : args;
    const env = { ...process.env, FRONTBUILD_MOCK: '1', ...(options.env || {}) };
    serverProc = spawn(serverCmd, serverArgs, {
      stdio: 'ignore', env,
      shell: process.platform === 'win32' && !options.serverCmd && !useLocalVite,
      detached: process.platform !== 'win32',
    });
    serverProc.once('error', (err) => controller.abort(err));
    serverProc.once('exit', (code, signal) => {
      controller.abort(new Error(`Preview server exited (${signal || code})`));
    });
    await waitForHttp(baseUrl, options.timeoutMs || 20000, signal);
    signal.throwIfAborted();
    return await untilAborted(fn(baseUrl, signal), signal);
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    try {
      await killTree(serverProc);
    } catch (err) {
      if (!signal.aborted) throw err;
      throw new AggregateError([signal.reason, err], `${signal.reason}. Preview cleanup: ${err.message}`);
    }
  }
}

// Closing the owned browser interrupts Playwright calls, including user flow callbacks.
export async function withFixtureBrowser(options, chromium, fn) {
  let launch;
  let browser;
  try {
    return await withPreviewServer(options, async (baseUrl, signal) => {
      launch = chromium.launch();
      browser = await untilAborted(launch, signal);
      signal.throwIfAborted();
      return fn({ browser, baseUrl, signal });
    });
  } finally {
    if (browser) await browser.close();
    else if (launch) void launch.then((lateBrowser) => lateBrowser?.close()).catch(() => {});
  }
}

export function clampConcurrency(limit) {
  return Math.min(4, Math.max(1, Math.floor(Number(limit)) || 1));
}

export function createSemaphore(limit) {
  let available = clampConcurrency(limit);
  const waiting = [];
  return {
    acquire() {
      if (!available) return new Promise((resolve) => waiting.push(resolve));
      available--;
      return Promise.resolve();
    },
    release() {
      if (waiting.length) waiting.shift()();
      else available++;
    },
  };
}

export async function runPool(items, concurrency, workerFn, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.min(list.length, clampConcurrency(concurrency));
  const results = new Array(list.length);
  let cursor = 0;
  let aborted = false;
  let firstError;

  async function worker() {
    try {
      while (!aborted && cursor < list.length) {
        const idx = cursor++;
        if (opts.semaphore) await opts.semaphore.acquire();
        try {
          if (aborted) return;
          results[idx] = await workerFn(list[idx], idx);
        } finally {
          if (opts.semaphore) opts.semaphore.release();
        }
      }
    } catch (err) {
      if (!aborted) firstError = err;
      aborted = true;
    }
  }

  const workers = [];
  for (let i = 0; i < limit; i++) {
    workers.push(worker());
  }
  await Promise.allSettled(workers);
  if (aborted) throw firstError;
  return results;
}

export async function withRetry(fn, retries = 1) {
  const maxRetries = Math.max(0, Number(retries) || 0);
  let attempt = 0;
  while (true) {
    try {
      const value = await fn(attempt);
      return { value, retries: attempt };
    } catch (err) {
      if (attempt >= maxRetries) throw err;
      attempt += 1;
    }
  }
}

export function parseViewport(viewport) {
  const parts = String(viewport || '1440x900').split('x').map(Number);
  const width = parts[0] > 0 ? parts[0] : 1440;
  const height = parts[1] > 0 ? parts[1] : 900;
  return { width, height };
}

export async function createIsolatedContext(browser, spec, opts = {}) {
  const { signal } = opts;
  signal?.throwIfAborted();
  const contextOptions = {
    viewport: parseViewport(spec && spec.viewport),
    colorScheme: spec && spec.theme === 'light' ? 'light' : 'dark',
  };
  if (opts.reducedMotion) {
    contextOptions.reducedMotion = opts.reducedMotion;
  } else if (opts.freezeStatic) {
    contextOptions.reducedMotion = 'reduce';
  }
  const storageState = (spec && spec.storageState) || opts.storageState;
  if (storageState) {
    contextOptions.storageState = storageState;
  }

  if (spec && spec.harPath) contextOptions.serviceWorkers = 'block';
  const context = await browser.newContext(contextOptions);
  let closing;
  const close = () => {
    signal?.removeEventListener('abort', onAbort);
    return closing ??= context.close();
  };
  const onAbort = () => { close().catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    signal?.throwIfAborted();
    if (spec && spec.harPath) {
      await context.routeFromHAR(spec.harPath, {
        url: spec.harUrl || '**/api/**',
        update: false,
      });
    }
    const base = opts.baseUrl && new URL(opts.baseUrl);
    const blockExternal = opts.blockExternalOrigins === undefined
      ? base && ['127.0.0.1', 'localhost'].includes(base.hostname)
      : opts.blockExternalOrigins;
    if (blockExternal) {
      const allowed = new Set((spec && spec.allowExternalOrigins) || []);
      if (base) allowed.add(base.origin);
      // Playwright tries the newest route first. Keep same-origin HAR replay in the chain.
      await context.route('**/*', (route) => {
        const request = route.request();
        if (['xhr', 'fetch'].includes(request.resourceType()) && !allowed.has(new URL(request.url()).origin)) {
          return route.abort();
        }
        return route.fallback();
      });
    }
    const page = await context.newPage();
    if (spec && spec.fixedTime && page.clock && typeof page.clock.install === 'function') {
      await page.clock.install({ time: new Date(spec.fixedTime) });
    }
    if (opts.freezeStatic) {
      await page.addInitScript(() => {
        const inject = () => {
          if (document.querySelector('style[data-frontbuild-freeze]')) return;
          const style = document.createElement('style');
          style.setAttribute('data-frontbuild-freeze', '1');
          style.textContent = [
            '*, *::before, *::after {',
            '  caret-color: transparent !important;',
            '  transition-duration: 0s !important;',
            '  animation-duration: 0s !important;',
            '}',
          ].join('\n');
          const target = document.head || document.documentElement;
          if (target) target.appendChild(style);
        };
        if (document.head || document.documentElement) inject();
        else document.addEventListener('DOMContentLoaded', inject, { once: true });
      });
    }
    return { context, page, close };
  } catch (err) {
    await close().catch(() => {});
    throw err;
  }
}

export async function waitForPageReady(page, opts = {}) {
  const { signal } = opts;
  signal?.throwIfAborted();
  const timeoutMs = opts.timeoutMs || 8000;
  let stateReady = true;
  if (opts.readySelector) {
    try {
      await untilAborted(page.waitForSelector(opts.readySelector, { state: 'visible', timeout: timeoutMs }), signal);
    } catch {
      signal?.throwIfAborted();
      stateReady = false;
    }
  }
  if (opts.waitGoneSelector) {
    try {
      await untilAborted(page.waitForSelector(opts.waitGoneSelector, { state: 'hidden', timeout: timeoutMs }), signal);
    } catch {
      signal?.throwIfAborted();
      stateReady = false;
    }
  }
  const assetsReady = page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) {
      await document.fonts.ready;
    }
    const imgs = Array.from(document.querySelectorAll('img')).filter((img) => {
      const r = img.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && typeof img.decode === 'function';
    });
    await Promise.all(imgs.map((img) => img.decode().catch(() => {})));
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    return true;
  });
  let timer;
  try {
    const fontsReady = await untilAborted(Promise.race([
      assetsReady,
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]), signal);
    return { stateReady, fontsReady };
  } finally {
    clearTimeout(timer);
  }
}

export function parseCommonArgs(argv) {
  const opts = {
    outDir: '',
    out: '',
    baseUrl: '',
    only: null,
    concurrency: defaultConcurrency(),
    panels: null,
    skipPanels: new Set(),
    storageState: '',
    failFast: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out-dir' && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (arg === '--out' && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (arg === '--base-url' && argv[i + 1]) opts.baseUrl = argv[++i];
    else if (arg === '--storage-state' && argv[i + 1]) opts.storageState = path.resolve(argv[++i]);
    else if (arg === '--concurrency' && argv[i + 1]) opts.concurrency = clampConcurrency(argv[++i]);
    else if (arg === '--fail-fast') opts.failFast = true;
    else if (arg === '--only' && argv[i + 1]) {
      opts.only = new Set(argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg === '--panels' && argv[i + 1]) {
      opts.panels = new Set(argv[++i].split(',').map((s) => s.trim().toUpperCase()).filter(Boolean));
    } else if (arg === '--skip-panels' && argv[i + 1]) {
      for (const p of argv[++i].split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)) {
        opts.skipPanels.add(p);
      }
    }
  }
  return opts;
}

export function isDirectRun(importMetaUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync.native(path.resolve(process.argv[1])) === fs.realpathSync.native(fileURLToPath(importMetaUrl));
  } catch {
    return false;
  }
}
