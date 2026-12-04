import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { spawnSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { packRelease } from '../scripts/pack-release.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
let dir, harness, runner, motion, adapter, legacy, staticCapture, lifecycle, flows;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-templates-'));
  const src = path.join(root, 'skills/frontbuild/templates/fixtures');
  const templates = fs.readdirSync(src).filter((n) => n.endsWith('.template.mjs'));
  assert.equal(templates.length, 8);
  for (const name of templates)
    fs.copyFileSync(path.join(src, name), path.join(dir, name.replace('.template.mjs', '.mjs')));
  [harness, runner, motion, adapter, legacy, staticCapture, lifecycle, flows] = await Promise.all(
    [
      '_shared_harness',
      'run_fixtures',
      'motion_probe',
      'playwright_adapter',
      'legacy_adapter',
      'static_capture',
      'lifecycle_probe',
      'flows_probe',
    ].map((n) => import(pathToFileURL(path.join(dir, n + '.mjs')))),
  );
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('static-only Tier 2 installation does not import unmounted probe modules', async () => {
  const mounted = path.join(dir, 'only-static');
  fs.mkdirSync(mounted);
  for (const file of ['run_fixtures.mjs', '_shared_harness.mjs'])
    fs.copyFileSync(path.join(dir, file), path.join(mounted, file));
  fs.writeFileSync(
    path.join(mounted, 'static_capture.mjs'),
    'export async function captureStaticScreens(){return {screens:[{screen_id:"static"}]}}',
  );
  const { runDualLaneFixtures } = await import(pathToFileURL(path.join(mounted, 'run_fixtures.mjs')));
  const { manifest } = await runDualLaneFixtures({ panels: ['P1', 'P2'], outDir: mounted });
  assert.equal(manifest.screens[0].screen_id, 'static');
  assert.equal(manifest.motion_report, null);
});

test('manual releases validate tags and verify and package that exact ref', () => {
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8');
  const script = /Validate manual release tag[\s\S]*?<<'NODE'\n([\s\S]*?)\n\s+NODE/.exec(
    workflow.replaceAll('\r\n', '\n'),
  )[1];
  for (const [tag, ok] of [
    ['v1.2.3-rc.1', true],
    ['', false],
    ['main', false],
    ['v1.2', false],
    ['v1.2.3..bad', false],
  ]) {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, RELEASE_TAG: tag },
    });
    assert.equal(r.status === 0, ok, tag);
  }
  const checkouts = workflow.match(/uses: actions\/checkout@v4\s+with:\s+ref: [^\n]+/g);
  assert.equal(checkouts.length, 2);
  for (const checkout of checkouts)
    assert.ok(checkout.includes("inputs.tag != '' && format('refs/tags/{0}', inputs.tag) || github.ref"));
  assert.ok(workflow.includes('test "$(git rev-parse HEAD)" = "$VERIFIED_SHA"'));
});

test(
  'preview SIGINT and SIGTERM handlers tear down the detached server tree',
  { timeout: 20000 },
  async () => {
    for (const sig of ['SIGINT', 'SIGTERM']) {
      const pidFile = path.join(dir, sig + '.pid');
      const server =
        'const fs=require("fs"),p=require("child_process").spawn(process.execPath,["-e","setTimeout(()=>{},9000)"],{stdio:"ignore"}); fs.writeFileSync(process.argv[1],String(p.pid)); setTimeout(()=>{},9000);';
      const harnessUrl = pathToFileURL(path.join(dir, '_shared_harness.mjs')).href;
      const script =
        'import {withPreviewServer} from ' +
        JSON.stringify(harnessUrl) +
        ';import fs from "node:fs";' +
        'const file=' +
        JSON.stringify(pidFile) +
        '; const timer=setInterval(()=>{if(fs.existsSync(file)){clearInterval(timer);process.emit(' +
        JSON.stringify(sig) +
        ')}},20);' +
        'await withPreviewServer({serverCmd:process.execPath,serverArgs:["-e",' +
        JSON.stringify(server) +
        ',file]},()=>{}).catch(()=>{});';
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        stdio: 'ignore',
        windowsHide: true,
      });
      assert.equal((await once(child, 'close'))[0], 0);
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      try {
        process.kill(pid, 0);
        assert.equal(process.platform, 'linux');
        assert.match(fs.readFileSync('/proc/' + pid + '/stat', 'utf8'), /\) Z /);
      } catch (e) {
        if (!['ESRCH', 'ENOENT'].includes(e.code)) throw e;
      }
    }
  },
);

test('Semaphore & runPool cap <= 4 + drain on error', async () => {
  const sem = harness.createSemaphore(10);
  let active = 0,
    maxActive = 0;
  await assert.rejects(
    harness.runPool(
      [1, 2, 3, 4, 5, 6],
      8,
      async (n) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 20));
        try {
          if (n === 2) throw new Error('boom');
        } finally {
          active--;
        }
      },
      { semaphore: sem },
    ),
    /boom/,
  );
  assert.ok(maxActive <= 4, 'concurrency must stay <= 4, got ' + maxActive);
  assert.equal(active, 0, 'in-flight workers must finish before runPool rejects');
});

test('createIsolatedContext closes context on setup error', async () => {
  let closed = false;
  await assert.rejects(
    harness.createIsolatedContext(
      {
        async newContext() {
          return {
            async routeFromHAR() {
              throw new Error('har-fail');
            },
            async close() {
              closed = true;
            },
          };
        },
      },
      { viewport: '1440x900', theme: 'dark', harPath: 'missing.har' },
    ),
    /har-fail/,
  );
  assert.equal(closed, true);
});

test('motion_probe single-object page.evaluate + open/close metrics + reduced-motion click', async () => {
  let evalArgCount = 0;
  let rmClicked = false;
  const makePage = (isRm) => ({
    locator() {
      return {
        first() {
          return {
            async click() {
              if (isRm) rmClicked = true;
            },
            async waitFor() {},
          };
        },
      };
    },
    keyboard: { async press() {} },
    async goto() {},
    async waitForTimeout() {},
    async screenshot() {},
    async evaluate(fn, arg) {
      if (arguments.length > 2) evalArgCount = arguments.length;
      const src = String(fn);
      if (src.includes('bannedList')) {
        assert.ok(arg && Array.isArray(arg.bannedList), 'bannedList must arrive inside single arg object');
        return [];
      }
      if (src.includes('transitionDuration')) return [];
      if (src.includes('deltas.slice')) {
        return {
          frames: 10,
          avgFPS: 60,
          p95Ms: 16.7,
          jank33: 0,
          jank50: 0,
          cls: 0,
          loafCount: 0,
          maxLoafMs: 0,
        };
      }
      if (src.includes('document.fonts')) return { stateReady: true, fontsReady: true };
      if (src.includes('getBoundingClientRect')) return true;
      return 0;
    },
  });
  let ctxIdx = 0;
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-motion-'));
  try {
    const mRes = await motion.runMotionProbes({
      browser: {
        async newContext() {
          const p = makePage(ctxIdx++ > 0);
          return {
            async route() {},
            async newPage() {
              return p;
            },
            async close() {},
          };
        },
      },
      baseUrl: 'http://127.0.0.1:4173',
      outDir: tmpOut,
    });
    assert.equal(evalArgCount, 0);
    assert.ok(mRes.probes[0].closeMetrics && mRes.probes[0].closeDetached === true);
    assert.equal(rmClicked, true);
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('playwright_adapter handles retries cleanly AND leaves concurrent run sidecars intact', async () => {
  const tDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-tier1-'));
  try {
    const foreign = path.join(tDir, 'foreign-run.s1.frontbuild.json');
    fs.writeFileSync(foreign, JSON.stringify({ screen_id: 's_other', run_id: 'foreign-run' }));
    const rep = new adapter.FrontbuildManifestReporter({ outDir: tDir });
    rep.onBegin({ workers: 2 });
    assert.equal(fs.existsSync(foreign), true, 'must not delete sidecar of another concurrent run');
    const fakePage = {
      locator() {
        return {};
      },
      async screenshot({ path: p }) {
        fs.writeFileSync(p, 'png');
      },
      async waitForSelector() {},
      async evaluate() {
        return {
          stateReady: true,
          fontsReady: true,
          brokenImages: 0,
          horizontalOverflow: false,
          leakedTokens: [],
        };
      },
    };
    await adapter.frontbuildScreenshot(
      fakePage,
      { screen_id: 's1' },
      { outDir: tDir, testInfo: { testId: 't1', retry: 0 } },
    );
    await adapter.frontbuildScreenshot(
      fakePage,
      { screen_id: 's1' },
      { outDir: tDir, testInfo: { testId: 't1', retry: 1 } },
    );
    const outManifest = rep.onEnd();
    const parsed = JSON.parse(fs.readFileSync(outManifest, 'utf8'));
    assert.equal(parsed.run_id, rep.runId);
    assert.equal(parsed.screens.length, 1);
    assert.equal(parsed.screens[0].retry, 1);
    assert.equal(fs.existsSync(foreign), true);
  } finally {
    fs.rmSync(tDir, { recursive: true, force: true });
  }
});

test('run_fixtures shares real semaphore <= 4 across competing Lane A tasks and emits run_id', async () => {
  const rfDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-rf-'));
  try {
    let seenSem = new Set();
    let rfActive = 0,
      rfMax = 0;
    const compete = async (o) => {
      seenSem.add(o.semaphore);
      assert.equal(typeof o.semaphore.acquire, 'function');
      await Promise.all(
        [1, 2, 3].map(async () => {
          await o.semaphore.acquire();
          try {
            rfActive++;
            rfMax = Math.max(rfMax, rfActive);
            await new Promise((r) => setTimeout(r, 15));
          } finally {
            rfActive--;
            o.semaphore.release();
          }
        }),
      );
    };
    const res = await runner.runDualLaneFixtures({
      outDir: rfDir,
      panels: ['P1', 'P2', 'P3', 'P5'],
      concurrency: 8,
      runners: {
        async captureStaticScreens(o) {
          await compete(o);
          return { screens: [], metrics: {} };
        },
        async runLifecycleProbes(o) {
          await compete(o);
          return { outPath: path.join(rfDir, 'lifecycle.json') };
        },
        async runFlowProbes(o) {
          await compete(o);
          return { outPath: path.join(rfDir, 'flows.json'), flow_shots: [] };
        },
      },
    });
    assert.equal(seenSem.size, 1);
    assert.ok(rfMax <= 4 && rfMax >= 2, 'shared semaphore must cap total active slots <= 4, got ' + rfMax);
    assert.ok(res.manifest.run_id && res.manifest.lane_metrics.concurrency === 4);
  } finally {
    fs.rmSync(rfDir, { recursive: true, force: true });
  }
});

test('legacy adapter infers metadata and forwards probe reports', () => {
  const shots = path.join(dir, 'legacy');
  fs.mkdirSync(shots);
  fs.writeFileSync(path.join(shots, '01-web-settings-light-640x480.png'), 'fixture');
  const result = legacy.buildManifestFromShotDir(shots, path.join(shots, 'manifest.json'), {
    motionReport: 'motion.json',
  });
  assert.equal(result.screens[0].theme, 'light');
  assert.equal(result.screens[0].viewport, '640x480');
  assert.equal(result.motion_report, 'motion.json');
});
test('static capture filters by --only, retries and surfaces persistent failures', async () => {
  let attempts = 0;
  const result = await staticCapture.captureStaticScreens({
    browser: {
      newContext() {
        attempts++;
        throw Error('offline');
      },
    },
    outDir: path.join(dir, 'static'),
    screens: ['s', 'ignored'].map((screen_id) => ({ screen_id })),
    only: new Set(['s']),
  });
  assert.equal(attempts, 2);
  assert.equal(result.metrics.failed_screens, 1);
  assert.equal(result.screens.length, 1);
  assert.match(result.screens[0].sanity.capture_error, /offline/);
});
test('lifecycle and flow runners isolate failures and persist their evidence', async () => {
  let closed = 0;
  const page = {
    goto() {
      throw Error('navigation failed');
    },
    screenshot({ path: p }) {
      fs.writeFileSync(p, 'image');
    },
  };
  const browser = {
    async newContext() {
      return {
        async newPage() {
          return page;
        },
        async close() {
          closed++;
        },
      };
    },
  };
  await assert.rejects(
    lifecycle.runLifecycleProbes({
      browser,
      baseUrl: 'https://example.invalid',
      outPath: path.join(dir, 'life.json'),
    }),
    /navigation failed/,
  );
  const element = {
    async focus() {},
    async click() {},
    async waitFor() {},
    async boundingBox() {
      return null;
    },
    async isVisible() {
      return false;
    },
  };
  const healthy = {
    async goto() {},
    async waitForSelector() {},
    async waitForTimeout() {},
    async evaluate() {
      return true;
    },
    keyboard: { async press() {} },
    locator() {
      return { first: () => element };
    },
  };
  const report = await lifecycle.runLifecycleProbes({
    browser: {
      async newContext() {
        return {
          async newPage() {
            return healthy;
          },
          async close() {
            closed++;
          },
        };
      },
    },
    baseUrl: 'https://example.invalid',
    outPath: path.join(dir, 'life.json'),
  });
  assert.equal(report.probes[0].status, 'BLOCKER');
  assert.ok(fs.existsSync(report.outPath));
  const flow = await flows.runFlowProbes({
    browser,
    baseUrl: 'https://example.invalid',
    flows: [{ flow_id: 'demo', mapped_screens: ['s'], urlPath: '/' }],
    outDir: path.join(dir, 'flows'),
  });
  assert.equal(flow.flows[0].status, 'BLOCKER');
  assert.ok(fs.existsSync(flow.flow_shots[0]));
  assert.ok(closed >= 2);
});
function zipEntries(bytes) {
  const end = bytes.length - 22,
    entries = new Map();
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  let at = bytes.readUInt32LE(end + 16);
  for (let i = 0; i < bytes.readUInt16LE(end + 10); i++) {
    assert.equal(bytes.readUInt32LE(at), 0x02014b50);
    const n = bytes.readUInt16LE(at + 28),
      size = bytes.readUInt32LE(at + 20);
    const name = bytes.toString('utf8', at + 46, at + 46 + n),
      local = bytes.readUInt32LE(at + 42),
      start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    entries.set(name, {
      mode: (bytes.readUInt32LE(at + 38) >>> 16) & 0o777,
      bytes: inflateRawSync(bytes.subarray(start, start + size)),
    });
    at += 46 + n + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
  }
  return entries;
}
function tarEntries(bytes) {
  const data = gunzipSync(bytes),
    entries = new Map();
  for (let i = 0; i + 512 <= data.length && data[i]; ) {
    const str = (at, n) => data.toString('utf8', i + at, i + at + n).split('\0')[0],
      size = parseInt(str(124, 12), 8),
      prefix = str(345, 155);
    entries.set((prefix ? prefix + '/' : '') + str(0, 100), {
      mode: parseInt(str(100, 8), 8),
      bytes: data.subarray(i + 512, i + 512 + size),
    });
    i += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}
test('release archives have runnable entry points, exclusions, pinned binaries and Unix executable modes', async () => {
  const outDir = path.join(dir, 'packages'),
    prefix = 'skills/frontbuild/anchor/impeccable/scripts/';
  await packRelease({ tag: 'dry', outDir, dryRun: true });
  const portable = zipEntries(fs.readFileSync(path.join(outDir, 'front-build-dry-portable.zip')));
  assert.equal(portable.get(prefix + 'impeccable').mode, 0o755);
  for (const name of [
    'dist/mcp/server.js',
    'dist/cli.js',
    'bin/run-node.cjs',
    '.mcp.json',
    '.mcp.codex.json',
    'mcp_config.json',
    '.claude-plugin/plugin.json',
    '.codex-plugin/plugin.json',
  ])
    assert.ok(portable.has(name), name);
  assert.ok(
    [...portable.keys()].every(
      (p) =>
        !/^(src|tests|scripts|node_modules|dist-release)\//.test(p) &&
        !p.endsWith('.py') &&
        !p.startsWith(prefix + 'bin/'),
    ),
  );
  // Feed known bytes through the real verification and archive writers without network access.
  const fixture = path.join(dir, 'pack-fixture');
  for (const [name, { bytes }] of portable) {
    const p = path.join(fixture, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, bytes);
  }
  const fake = Buffer.from('test-engine'),
    hash = (b) => createHash('sha256').update(b).digest('hex');
  const pins = path.join(fixture, prefix, 'engine-checksums.txt');
  const fetchAsset = async () => new Response(fake);
  await assert.rejects(packRelease({ root: fixture, tag: 'offline', outDir, fetchAsset }), /SHA-256/);
  fs.writeFileSync(pins, fs.readFileSync(pins, 'utf8').replace(/[a-f0-9]{64}/g, hash(fake)));
  const sums = await packRelease({ root: fixture, tag: 'offline', outDir, fetchAsset });
  assert.equal(sums.length, 6);
  for (const line of sums) {
    const [sum, name] = line.split('  '),
      bytes = fs.readFileSync(path.join(outDir, name));
    assert.equal(hash(bytes), sum);
    const contents = name.endsWith('.zip') ? zipEntries(bytes) : tarEntries(bytes);
    assert.ok(JSON.parse(contents.get('.mcp.codex.json').bytes).mcpServers.frontbuild);
    assert.doesNotMatch(contents.get('.mcp.codex.json').bytes.toString(), /\$\{CLAUDE_PLUGIN_ROOT\}/);
    assert.equal(contents.get(prefix + 'impeccable').mode, 0o755);
    const engines = [...contents].filter(([p]) => p.startsWith(prefix + 'bin/'));
    assert.equal(engines.length, name.includes('portable') ? 0 : 1);
    for (const [, entry] of engines) {
      assert.equal(entry.mode, 0o755);
      assert.deepEqual(entry.bytes, fake);
    }
  }
});
