/**
 * frontbuild Shared Fixture Harness (Zero External Dependencies, Node 14-24 ESM)
 *
 * Copy alongside generated fixture scripts as `_shared_harness.mjs`.
 * Provides:
 * - Unified preview server lifecycle (`withPreviewServer`, `getFreePort`, `waitForHttp`, `killTree`)
 * - Bounded async concurrency pool (`runPool`) & per-item retry (`withRetry`)
 * - Strict per-task isolated BrowserContext factory (`createIsolatedContext`: storageState, HAR, clock, freeze CSS)
 * - Deterministic page readiness gate (`waitForPageReady`: replaces brittle networkidle)
 * - Unified CLI argument parsing (`parseCommonArgs`) & entry guard (`isDirectRun`)
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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

export function killTree(child) {
  if (!child || child.killed) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/f', '/t'], { stdio: 'ignore' });
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore already exited child
    }
  }
}

function probeHttpOnce(urlStr, timeoutMs = 2000) {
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
      { method: 'GET', timeout: timeoutMs },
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

export async function waitForHttp(urlStr, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeHttpOnce(urlStr)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Preview server did not become ready at ${urlStr} within ${timeoutMs}ms`);
}

export async function withPreviewServer(opts, fn) {
  const options = opts || {};
  if (options.baseUrl) {
    return fn(options.baseUrl);
  }
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const defaultCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const serverCmd = options.serverCmd || defaultCmd;
  const serverArgs = options.serverArgs || [
    'vite',
    'preview',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
  ];
  const env = { ...process.env, FRONTBUILD_MOCK: '1', ...(options.env || {}) };
  const serverProc = spawn(serverCmd, serverArgs, { stdio: 'ignore', env });
  try {
    await waitForHttp(baseUrl, options.timeoutMs || 20000);
    return await fn(baseUrl);
  } finally {
    killTree(serverProc);
  }
}

export async function runPool(items, concurrency, workerFn) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.min(list.length, Math.max(1, Number(concurrency) || 1));
  const results = new Array(list.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= list.length) break;
      results[idx] = await workerFn(list[idx], idx);
    }
  }

  const workers = [];
  for (let i = 0; i < limit; i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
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

  const context = await browser.newContext(contextOptions);
  if (spec && spec.harPath && typeof context.routeFromHAR === 'function') {
    await context.routeFromHAR(spec.harPath, {
      url: spec.harUrl || '**/api/**',
      update: false,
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
  return { context, page };
}

export async function waitForPageReady(page, opts = {}) {
  const timeoutMs = opts.timeoutMs || 8000;
  let stateReady = true;
  if (opts.readySelector) {
    try {
      await page.waitForSelector(opts.readySelector, { state: 'visible', timeout: timeoutMs });
    } catch {
      stateReady = false;
    }
  }
  if (opts.waitGoneSelector) {
    try {
      await page.waitForSelector(opts.waitGoneSelector, { state: 'hidden', timeout: timeoutMs });
    } catch {
      stateReady = false;
    }
  }
  const fontsReady = await page.evaluate(async () => {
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
  return { stateReady, fontsReady };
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
    else if (arg === '--concurrency' && argv[i + 1]) opts.concurrency = Math.max(1, Number(argv[++i]) || 1);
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
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(importMetaUrl));
  } catch {
    return false;
  }
}
