/**
 * frontbuild Isolated Fixture Blueprint 1/4: Static Multi-Viewport Capture (P1 & P2)
 *
 * Isolation Rules:
 * - Standalone executable; NEVER couples to real backend services (use preview shell / local mock).
 * - Built-in 5 Hard Sanity Gates:
 *   1. document.fonts.ready + reduced-motion static freeze
 *   2. Zero uncaught pageerror & zero critical 404/500 asset failures
 *   3. Zero broken images (complete && naturalWidth > 0)
 *   4. Explicit state-ready selector assertion per screen (prevents fake/missing popover shots)
 *   5. 50ms lightweight DOM telemetry (horizontal overflow + leaked developer token regex scan)
 * - Windows-safe ephemeral port allocation + try/finally child process cleanup.
 *
 * Usage:
 *   node static_capture.mjs --out-dir .frontbuild/changes/<id>/rounds/r1/shots [--only s01,s02]
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';

// Replace with project-specific screens during Stage 2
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
    actions: [],
  },
];

const LEAK_PATTERNS = [
  /[A-Z]:\\Users\\/i,
  /\/Users\/[a-zA-Z0-9._-]+\//,
  /\b(undefined|NaN|\[object Object\])\b/,
];

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function killTree(child) {
  if (!child || child.killed) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/f', '/t'], { stdio: 'ignore' });
  } else {
    child.kill('SIGTERM');
  }
}

async function waitForHttp(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Preview server did not become ready at ${url} within ${timeoutMs}ms`);
}

function parseArgs(argv) {
  const opts = { outDir: path.resolve('.frontbuild/tmp-shots'), only: null, baseUrl: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out-dir' && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (argv[i] === '--only' && argv[i + 1]) opts.only = new Set(argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    else if (argv[i] === '--base-url' && argv[i + 1]) opts.baseUrl = argv[++i];
  }
  return opts;
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.outDir, { recursive: true });

  // Dynamically import Playwright from the target project
  const { chromium } = await import('playwright');

  let serverProc = null;
  let baseUrl = opts.baseUrl;
  try {
    if (!baseUrl) {
      const port = await getFreePort();
      baseUrl = `http://127.0.0.1:${port}`;
      // Adapt command to target project's static preview / isolated frontend dev harness
      serverProc = spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
        stdio: 'ignore',
        env: { ...process.env, FRONTBUILD_MOCK: '1' },
      });
      await waitForHttp(baseUrl);
    }

    const browser = await chromium.launch();
    const manifestScreens = [];
    try {
      const targets = opts.only ? SCREENS.filter((s) => opts.only.has(s.screen_id)) : SCREENS;
      for (const spec of targets) {
        const [w, h] = spec.viewport.split('x').map(Number);
        const context = await browser.newContext({
          viewport: { width: w, height: h },
          colorScheme: spec.theme === 'light' ? 'light' : 'dark',
          reducedMotion: 'reduce',
        });
        const page = await context.newPage();
        const pageErrors = [];
        const failedAssets = [];
        page.on('pageerror', (err) => pageErrors.push(String(err)));
        page.on('response', (res) => {
          if (res.status() >= 400 && !res.url().endsWith('/favicon.ico')) {
            failedAssets.push(`${res.status()} ${res.url()}`);
          }
        });

        await page.goto(`${baseUrl}${spec.urlPath}`, { waitUntil: 'networkidle' });
        for (const act of spec.actions || []) {
          if (act.type === 'click') await page.locator(act.selector).first().click();
          if (act.type === 'waitMs') await page.waitForTimeout(act.ms);
        }

        // Gate 1 & 4: Fonts + explicit state-ready selector
        let stateReady = false;
        try {
          await page.waitForSelector(spec.readySelector, { state: 'visible', timeout: 8000 });
          stateReady = true;
        } catch {
          stateReady = false;
        }
        const fontsReady = await page.evaluate(async () => {
          if (!document.fonts) return true;
          await document.fonts.ready;
          return true;
        });

        // Gate 3 & 5: Broken images + 50ms DOM sanity telemetry
        const domTelemetry = await page.evaluate((patterns) => {
          const imgs = Array.from(document.querySelectorAll('img')).filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          const brokenImages = imgs.filter((img) => !img.complete || img.naturalWidth === 0).length;
          const horizontalOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 2;
          const text = (document.body?.innerText || '').slice(0, 60000);
          const leaked = [];
          for (const raw of patterns) {
            const re = new RegExp(raw.source, raw.flags);
            const m = text.match(re);
            if (m) leaked.push(m[0]);
          }
          return { brokenImages, horizontalOverflow, leakedTokens: Array.from(new Set(leaked)) };
        }, LEAK_PATTERNS.map((r) => ({ source: r.source, flags: r.flags })));

        const filename = `${spec.screen_id}.png`;
        const shotPath = path.join(opts.outDir, filename);
        await page.screenshot({ path: shotPath, fullPage: false, animations: 'disabled' });
        await context.close();

        manifestScreens.push({
          screen_id: spec.screen_id,
          filename,
          path: shotPath,
          shell: spec.shell,
          domain: spec.domain,
          theme: spec.theme,
          viewport: spec.viewport,
          profile: spec.profile || 'A',
          ready_selector: spec.readySelector,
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
        });
      }
    } finally {
      await browser.close();
    }

    const manifestPath = path.join(opts.outDir, 'evidence_manifest.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          schema_version: '1.0',
          generated_at: new Date().toISOString(),
          adapter: 'frontbuild-static-capture',
          screens: manifestScreens,
        },
        null,
        2,
      ),
      'utf8',
    );
    console.log(`Captured ${manifestScreens.length} screens -> ${manifestPath}`);
  } finally {
    killTree(serverProc);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
