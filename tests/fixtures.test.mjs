import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { runInNewContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { packRelease } from '../scripts/pack-release.mjs';
import { session, roundDir } from '../dist/workflows/session.js';
import { capture } from '../dist/workflows/capture.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const releaseTag = 'v' + JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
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
        ',file]},()=>{throw Error("unexpected callback")}).then(()=>{process.exitCode=1},' +
        'err=>{if(!/abort|interrupted/i.test(String(err))){console.error(err);process.exitCode=1}});';
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        stdio: ['ignore', 'ignore', 'inherit'],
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
        async elementHandles() { return [{}]; },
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
    async waitForFunction() {},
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

function resetReporterEnv(t) {
  for (const key of ['FRONTBUILD_RUN_ID', 'FRONTBUILD_ROUND_DIR', 'FRONTBUILD_MANIFEST_PATH', 'FRONTBUILD_OUT_DIR']) {
    const previous = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test('playwright_adapter handles retries cleanly AND leaves concurrent run sidecars intact', async (t) => {
  resetReporterEnv(t);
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
          return { screens: [{ screen_id: 'shared' }], metrics: {} };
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
  const cliManifest = path.join(shots, 'from-cli.json');
  const cli = spawnSync(process.execPath, [path.join(dir, 'legacy_adapter.mjs'), shots, cliManifest]);
  assert.equal(cli.status, 0, cli.stderr.toString());
  const [entry] = JSON.parse(fs.readFileSync(cliManifest)).screens;
  assert.equal(entry.sanity?.fonts_ready, undefined);
  assert.equal(entry.sanity?.page_errors, undefined);
});

test('direct-run guards recognize scripts invoked through a linked directory', (t) => {
  const linkBase = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-link-'));
  t.after(() => fs.rmSync(linkBase, { recursive: true, force: true }));
  const target = path.join(linkBase, 'target');
  const linkDir = path.join(linkBase, 'link');
  fs.mkdirSync(path.join(target, 'scripts'), { recursive: true });
  fs.symlinkSync(target, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

  const script = path.join(linkDir, 'legacy_adapter.mjs');
  fs.copyFileSync(path.join(dir, 'legacy_adapter.mjs'), script);
  const manifest = path.join(target, 'manifest.json');
  const cli = spawnSync(process.execPath, [script, target, manifest], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.ok(fs.existsSync(manifest), 'legacy adapter should write the manifest');

  const packScript = path.join(linkDir, 'scripts/pack-release.mjs');
  fs.copyFileSync(path.join(root, 'scripts/pack-release.mjs'), packScript);
  fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ version: '1.2.3' }));
  fs.writeFileSync(path.join(target, 'plugin.json'), JSON.stringify({ version: '1.2.4' }));
  const pack = spawnSync(process.execPath, [packScript, '--dry-run', '--tag', 'v1.2.3'], { encoding: 'utf8' });
  assert.notEqual(pack.status, 0);
  assert.match(pack.stderr, /Version mismatch: plugin\.json/);

  const url = pathToFileURL(fs.realpathSync.native(script)).href;
  const original = process.argv[1];
  try {
    process.argv[1] = script;
    assert.equal(harness.isDirectRun(url), true);
    process.argv[1] = path.join(linkDir, 'missing.mjs');
    assert.equal(harness.isDirectRun(url), false);
    process.argv[1] = packScript;
    assert.equal(harness.isDirectRun(url), false);
  } finally {
    process.argv[1] = original;
  }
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
    async elementHandles() { return [{}]; },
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
    async screenshot({ path: p }) { fs.writeFileSync(p, 'image'); },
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
function fixtureBrowser(makePage) {
  return {
    async newContext(options) {
      const page = makePage(options);
      return { async newPage() { return page; }, async close() {} };
    },
  };
}

function probePage() {
  const element = {
    async elementHandles() { return [{}]; },
    first() { return this; },
    async focus() {}, async click() {}, async waitFor() {},
    async boundingBox() { return null; }, async isVisible() { return true; },
  };
  return {
    locator() { return element; },
    keyboard: { async press() {} },
    async waitForFunction() {},
    async goto() {}, async waitForSelector() {}, async waitForTimeout() {}, async route() {},
    async screenshot({ path: p }) { fs.writeFileSync(p, 'captured'); },
    async evaluate(fn) {
      const code = String(fn);
      if (code.includes('bannedList') || code.includes('transitionDuration')) return [];
      if (code.includes('deltas.slice')) return { jank50: 0, loafCount: 0, p95Ms: 16 };
      if (code.includes('activeDuration')) return 0;
      return true;
    },
  };
}

test('specialist-only runner captures mapped screens and --only filters every probe lane', async () => {
  const browser = fixtureBrowser(probePage);
  const specs = (base, key) => ['keep', 'skip'].map((id) => ({
    ...base, [key]: base[key] + '-' + id, mapped_screens: [id, 'other-' + id, 'unselected'],
  }));
  const runners = {
    runLifecycleProbes: (opts) => lifecycle.runLifecycleProbes({
      ...opts, probes: specs(lifecycle.LIFECYCLE_PROBES[0], 'probe_id'),
    }),
    runMotionProbes: (opts) => motion.runMotionProbes({ ...opts, probes: specs(motion.MOTION_PROBES[0], 'probe_id') }),
    runFlowProbes: (opts) => flows.runFlowProbes({ ...opts, flows: specs(flows.FLOW_SPECS[0], 'flow_id') }),
  };
  for (const panels of [['P3'], ['P4'], ['P5'], ['P3', 'P4', 'P5']]) {
    const outDir = path.join(dir, 'specialists-' + panels.join('-'));
    const selected = ['keep', 'other-keep'];
    const opts = harness.parseCommonArgs(['--panels', panels.join(','), '--only', selected.join(',')]);
    const { manifestPath } = await runner.runDualLaneFixtures({ ...opts, browser, baseUrl: 'https://fixture.test', outDir, runners });
    const manifest = JSON.parse(fs.readFileSync(manifestPath));
    assert.deepEqual(manifest.screens.map((s) => s.screen_id), selected);
    for (const screen of manifest.screens) assert.ok(fs.statSync(screen.path).size > 0);
    for (const [panel, key, report, list, id] of [
      ['P3', 'mapped_lifecycle_probes', 'lifecycle_report', 'probes', 'probe_id'],
      ['P4', 'mapped_motion_probes', 'motion_report', 'probes', 'probe_id'],
      ['P5', 'mapped_flows', 'flows_report', 'flows', 'flow_id'],
    ]) {
      if (!panels.includes(panel)) continue;
      const results = JSON.parse(fs.readFileSync(manifest[report]))[list];
      assert.equal(results.length, 1);
      assert.match(results[0][id], /-keep$/);
      for (const screen of manifest.screens) assert.deepEqual(screen[key], [results[0][id]]);
      assert.deepEqual(results[0].mapped_screens, selected);
      const shot = results[0].shot || results[0].framePaths?.[0] || results[0].shots[0];
      assert.ok(fs.existsSync(path.resolve(path.dirname(manifest[report]), shot)));
      if (panel === 'P3') assert.match(shot, /^lifecycle-shots\/[\w-]+\.png$/);
    }
  }
  const filter = harness.parseCommonArgs(['--only', 'F1-primary-user-flow-skip']);
  const byId = await runners.runFlowProbes({ ...filter, browser, baseUrl: 'https://fixture.test', outDir: path.join(dir, 'flow-id') });
  assert.deepEqual(byId.flows.map((f) => f.flow_id), ['F1-primary-user-flow-skip']);
});

test('an unopened dialog produces a failed result and the remaining probes reach lifecycle.json', async () => {
  const browser = fixtureBrowser(() => {
    const page = probePage();
    const locator = page.locator;
    page.locator = (selector) => selector === '#absent'
      ? { first() { return this; }, async waitFor() { throw Error('not visible'); } }
      : locator(selector);
    return page;
  });
  const base = lifecycle.LIFECYCLE_PROBES[0];
  const report = await lifecycle.runLifecycleProbes({
    browser, baseUrl: 'https://fixture.test', concurrency: 1,
    probes: [{ ...base, probe_id: 'broken', layerSelector: '#absent' }, base],
    outPath: path.join(dir, 'open-failure', 'lifecycle.json'),
  });
  const [failed, healthy] = JSON.parse(fs.readFileSync(report.outPath)).probes;
  assert.equal(failed.status, 'FAIL');
  assert.match(failed.notes, /not visible/);
  assert.ok(fs.existsSync(path.join(path.dirname(report.outPath), failed.shot)));
  assert.equal(healthy.status, 'PASS');
});

test('lifecycle blocks an unready page and fails a missing built-in ARIA role or label', async () => {
  const browser = fixtureBrowser(() => {
    const page = probePage();
    page.waitForSelector = async (selector) => { if (selector === '#missing') throw Error('not ready'); };
    const evaluate = page.evaluate;
    page.evaluate = (fn, arg) => String(fn).includes("getAttribute('aria-label')") ? false : evaluate(fn, arg);
    return page;
  });
  const base = lifecycle.LIFECYCLE_PROBES[0];
  const reportDir = path.join(dir, 'lifecycle-status');
  const { outPath, screens } = await lifecycle.runLifecycleProbes({
    browser, baseUrl: 'https://fixture.test', outPath: path.join(reportDir, 'report.json'),
    probes: [
      { ...base, probe_id: '../unready', readySelector: '#missing' },
      { ...base, probe_id: 'aria' },
    ],
  });
  const { probes, axe_available } = JSON.parse(fs.readFileSync(outPath));
  assert.equal(axe_available, false);
  assert.deepEqual(probes.map((p) => p.status), ['BLOCKER', 'FAIL']);
  assert.equal(probes[0].checks.state_ready, false);
  assert.equal(probes[0].checks.opened, undefined);
  assert.equal(probes[1].checks.builtin_aria_role_ok, false);
  probes.forEach((p, i) => {
    assert.match(p.shot, /^lifecycle-shots\/[\w-]+\.png$/);
    assert.equal(path.join(reportDir, p.shot), screens[i].path);
    assert.ok(fs.statSync(screens[i].path).isFile());
  });
});

test('flow PASS requires readiness and a completed step', async () => {
  let executed = false;
  const browser = fixtureBrowser(() => ({
    ...probePage(), async waitForSelector(selector) { if (selector === '#missing') throw Error('missing'); },
  }));
  const { flows: results } = await flows.runFlowProbes({
    browser, baseUrl: 'https://fixture.test', outDir: path.join(dir, 'flow-results'),
    flows: [
      { flow_id: 'unready', readySelector: '#missing', execute() { executed = true; } },
      { flow_id: 'placeholder', execute: () => ({ status: 'PASS' }) },
      { flow_id: 'configured', async execute(page, shot, runStep) {
        await runStep(() => page.locator('button').first().click());
        return { status: 'PASS' };
      } },
    ],
  });
  assert.equal(executed, false);
  assert.deepEqual(results.map((r) => r.status), ['BLOCKER', 'WARN', 'PASS']);
  assert.match(results[1].notes, /No completed/);
});

test('motion records attached hidden layers and checks every CSS duration for zero', async () => {
  const browser = fixtureBrowser(() => {
    const page = probePage();
    const node = { isConnected: true };
    page.locator().elementHandles = async () => [node];
    page.waitForFunction = async (fn, arg) => {
      // The closed selector no longer matches, but the original hidden node is still connected.
      if (!runInNewContext('(' + fn + ')(args)', { args: arg, document: { querySelector: () => null } })) {
        throw Error('still in DOM');
      }
    };
    const evaluate = page.evaluate;
    page.evaluate = async (fn, arg) => {
      if (!String(fn).includes('transitionDuration')) return evaluate(fn, arg);
      const styles = [
        { tagName: 'DIV', transitionDuration: '0s, 0.001s', animationDuration: '0s' },
        { tagName: 'A', transitionDuration: '0ms', animationDuration: '0s, 1ms' },
        { tagName: 'BUTTON', transitionDuration: '0ms, 0.0s', animationDuration: '0s' },
      ];
      return runInNewContext('(' + fn + ')(selector)', {
        selector: arg, document: { querySelectorAll: () => styles }, getComputedStyle: (el) => el,
      });
    };
    return page;
  });
  const report = await motion.runMotionProbes({ browser, baseUrl: 'https://fixture.test', outDir: path.join(dir, 'durations') });
  assert.equal(report.probes[0].closeDetached, false);
  assert.equal(report.reducedMotionSweep[0].status, 'FAIL');
  assert.deepEqual(Array.from(report.reducedMotionSweep[0].leaks, (l) => l.tag), ['DIV', 'A']);
});

test('concurrent Playwright runs isolate PNGs, sidecars and manifests across tests and retries', async (t) => {
  resetReporterEnv(t);
  const outDir = path.join(dir, 'concurrent');
  const reporters = Array.from({ length: 2 }, () => {
    const reporter = new adapter.FrontbuildManifestReporter({ outDir });
    reporter.onBegin({ workers: 2 });
    return reporter;
  });
  assert.notEqual(reporters[0].runId, reporters[1].runId);
  const capture = (reporter, testId, retry) => adapter.frontbuildScreenshot({
    ...probePage(), async screenshot({ path: p }) { fs.writeFileSync(p, reporter.runId + retry); },
  }, { screen_id: 's1' }, { outDir, runId: reporter.runId, testId, retry });
  const shots = await Promise.all(reporters.flatMap((r) => [capture(r, 'test', 1), capture(r, 'test', 0)]));
  assert.equal(new Set(shots.map((s) => s.path)).size, 4);
  for (const shot of shots) assert.equal(fs.readFileSync(shot.path, 'utf8'), shot.run_id + shot.retry);
  const publicPath = path.join(outDir, 'evidence_manifest.json');
  const paths = reporters.map((r) => {
    const privatePath = r.onEnd({ status: 'passed' });
    assert.equal(fs.existsSync(publicPath), false);
    assert.equal(privatePath, path.join(r.runDir, 'evidence_manifest.json'));
    assert.equal(path.dirname(r.runDir), outDir);
    return privatePath;
  });
  assert.notEqual(paths[0], paths[1]);
  paths.forEach((p, i) => {
    const manifest = JSON.parse(fs.readFileSync(p));
    assert.equal(manifest.run_id, reporters[i].runId);
    assert.deepEqual(manifest.screens.map((s) => s.retry), [1]);
    assert.equal(path.dirname(manifest.screens[0].path), reporters[i].runDir);
    assert.equal(fs.readFileSync(manifest.screens[0].path, 'utf8'), reporters[i].runId + '1');
  });
  const conflict = new adapter.FrontbuildManifestReporter({ outDir, runId: 'conflict' });
  conflict.onBegin({});
  const owners = await Promise.all(['test/b', 'test_b'].map((t) => capture(conflict, t, 0)));
  assert.notEqual(owners[0].path, owners[1].path);
  assert.deepEqual(conflict.onEnd(), { status: 'failed' });
  assert.equal(fs.existsSync(conflict.manifestPath), false);
  assert.equal(fs.existsSync(publicPath), false);
  const invalidDir = path.join(dir, 'invalid');
  for (const screen_id of ['../outside', '-bad', '', 'file/name']) {
    await assert.rejects(adapter.frontbuildScreenshot({}, { screen_id }, { outDir: invalidDir }), /Invalid screen_id/);
  }
  assert.equal(fs.existsSync(invalidDir), false);
});

test('capture collects both Playwright lane manifests from one shared round directory', async (t) => {
  const project = path.join(dir, 'parallel-project');
  fs.mkdirSync(project);
  const base = { project_root: project, change_id: 'parallel' };
  const { session: state } = session({ ...base, action: 'start', panels: ['P2'] });
  const script = path.join(project, 'lane.mjs');
  fs.writeFileSync(script, `
    import fs from 'node:fs';
    import path from 'node:path';
    import Reporter, { frontbuildScreenshot } from ${JSON.stringify(pathToFileURL(path.join(dir, 'playwright_adapter.mjs')).href)};
    const [id, png] = process.argv.slice(2);
    const outDir = process.env.FRONTBUILD_ROUND_DIR;
    const reporter = new Reporter({ outDir, runId: 'configured', manifestPath: path.join(outDir, 'shared.json') });
    reporter.onBegin({ workers: 1 });
    await frontbuildScreenshot({
      evaluate: async (_fn, args) => args ? {} : true,
      screenshot: async ({ path }) => fs.writeFileSync(path, Buffer.from(png, 'base64')),
    }, { screen_id: id }, { testId: 'test' });
    reporter.onEnd({ status: 'passed' });
    fs.writeFileSync(path.join(outDir, id + '.txt'), reporter.publishPath);
  `);
  const parallel = [
    ['a', 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGNgZGL+9fcEAAXTAsa9rLB0AAAAAElFTkSuQmCC'],
    ['b', 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGNgYmL+9fcEAAXZAscvic93AAAAAElFTkSuQmCC'],
  ].map((args) => [process.execPath, script, ...args]);
  const serial = [[process.execPath, '-e',
    'const fs=require("fs"),p=require("path").join(process.env.FRONTBUILD_ROUND_DIR,"evidence_manifest.json");' +
    'require("assert/strict").deepEqual(JSON.parse(fs.readFileSync(p)).screens.map(s=>s.screen_id),["a","b"]);']];
  const result = await capture({ ...base, declared_screens: ['a', 'b'], fixture_lanes: { parallel, serial } });
  const round = JSON.parse(fs.readFileSync(path.join(roundDir(state), 'round_state.json')));
  t.after(() => fs.rmSync(round.neutral_dir, { recursive: true, force: true }));
  assert.deepEqual(round.manifest.screens.map((s) => s.screen_id), ['a', 'b']);
  const sharedDir = path.join(roundDir(state), 'runs', result.run_id);
  const paths = ['a', 'b'].map((id) => fs.readFileSync(path.join(sharedDir, id + '.txt'), 'utf8'));
  assert.notEqual(paths[0], paths[1]);
  assert.deepEqual(paths.map((p) => JSON.parse(fs.readFileSync(p)).screens.map((s) => s.screen_id)), [['a'], ['b']]);
});

test('Playwright publishes only to the matching round directory or an explicit manifest destination', async (t) => {
  resetReporterEnv(t);
  const roundDir = path.join(dir, 'reporter-round');
  const sharedDir = path.join(dir, 'reporter-shared');
  const roundManifest = path.join(roundDir, 'evidence_manifest.json');
  process.env.FRONTBUILD_ROUND_DIR = roundDir;
  async function finish(options, status = 'passed') {
    const reporter = new adapter.FrontbuildManifestReporter(options);
    reporter.onBegin({});
    const shot = await adapter.frontbuildScreenshot(probePage(), { screen_id: 'home' }, {
      outDir: options.outDir, testId: 'home-test',
    });
    const privatePath = reporter.onEnd({ status });
    const json = fs.readFileSync(privatePath, 'utf8');
    assert.equal(JSON.parse(json).screens[0].path, shot.path);
    assert.equal(path.dirname(shot.path), path.dirname(privatePath));
    return json;
  }

  // A capture command supplies the round via its environment to both the reporter and workers.
  const round = await finish({});
  assert.equal(fs.readFileSync(roundManifest, 'utf8'), round);
  const matched = await finish({ outDir: path.relative(process.cwd(), roundDir) });
  assert.equal(fs.readFileSync(roundManifest, 'utf8'), matched);
  await finish({ outDir: sharedDir });
  assert.equal(fs.existsSync(path.join(sharedDir, 'evidence_manifest.json')), false);
  assert.equal(fs.readFileSync(roundManifest, 'utf8'), matched);

  const envManifest = path.join(dir, 'env-publication', 'custom.json');
  const optionManifest = path.join(dir, 'option-publication', 'custom.json');
  process.env.FRONTBUILD_MANIFEST_PATH = envManifest;
  const fromEnv = await finish({ outDir: roundDir });
  assert.equal(fs.readFileSync(envManifest, 'utf8'), fromEnv);
  assert.equal(fs.readFileSync(roundManifest, 'utf8'), matched);
  const fromOption = await finish({ outDir: sharedDir, manifestPath: optionManifest });
  await finish({ outDir: sharedDir, manifestPath: optionManifest }, 'failed');
  assert.equal(fs.readFileSync(optionManifest, 'utf8'), fromOption);
  assert.equal(fs.readFileSync(envManifest, 'utf8'), fromEnv);
  assert.equal(fs.existsSync(path.join(sharedDir, 'evidence_manifest.json')), false);
});

test('abort rejects a hanging Chromium launch and closes a browser that arrives later', { timeout: 3000 }, async () => {
  const controller = new AbortController();
  let finishLaunch;
  let called = false;
  let closes = 0;
  const chromium = { launch: () => new Promise((resolve) => { finishLaunch = resolve; }) };
  const run = harness.withFixtureBrowser({ baseUrl: 'https://fixture.test', signal: controller.signal }, chromium,
    () => { called = true; });
  assert.equal(typeof finishLaunch, 'function');
  controller.abort(new Error('cancel pending launch'));
  let timer;
  try {
    await Promise.race([
      assert.rejects(run, /cancel pending launch/),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('still waiting for launch')), 1000); }),
    ]);
  } finally {
    clearTimeout(timer);
    finishLaunch({ async close() { closes++; } });
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(called, false);
  assert.equal(closes, 1);
});

test('abort during readiness rejects and closes the in-flight context and browser', { timeout: 4000 }, async () => {
  for (const how of ['abort', 'SIGINT', 'SIGTERM']) {
    const controller = new AbortController();
    const closed = [];
    let reachedEvaluate = false;
    const interrupt = () => how === 'abort' ? controller.abort() : process.emit(how);
    const context = {
      async newPage() {
        return {
          waitForSelector() { setImmediate(interrupt); return new Promise(() => {}); },
          evaluate() { reachedEvaluate = true; },
        };
      },
      async close() { closed.push('context'); },
    };
    const chromium = { async launch() { return {
      async newContext() { return context; }, async close() { closed.push('browser'); },
    }; } };
    let readiness;
    await assert.rejects(harness.withFixtureBrowser({ baseUrl: 'https://fixture.test', signal: controller.signal }, chromium,
      async ({ browser, signal }) => {
        const { page, close } = await harness.createIsolatedContext(browser, {}, { signal });
        try {
          readiness = harness.waitForPageReady(page, { readySelector: 'main', signal });
          await readiness;
        } finally { await close(); }
      },
    ), /abort|interrupted/i);
    await assert.rejects(readiness, /abort|interrupted/i);
    assert.equal(reachedEvaluate, false);
    assert.deepEqual(closed.sort(), ['browser', 'context']);
  }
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

test('pack script rejects every package or plugin version mismatch before creating archives', () => {
  const fixture = path.join(dir, 'versions');
  fs.mkdirSync(path.join(fixture, 'scripts'), { recursive: true });
  const script = path.join(fixture, 'scripts/pack-release.mjs');
  fs.copyFileSync(path.join(root, 'scripts/pack-release.mjs'), script);
  const manifests = ['package.json', 'plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json'];
  for (const invalid of manifests) {
    for (const name of manifests) {
      const file = path.join(fixture, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ version: name === invalid ? '1.2.4' : '1.2.3' }));
    }
    const result = spawnSync(process.execPath, [script, '--dry-run', '--tag', 'v1.2.3'], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes('Version mismatch: ' + invalid), result.stderr);
    assert.equal(fs.existsSync(path.join(fixture, 'dist-release')), false);
  }
});

function checkSkillLinks(bundle) {
  const skill = path.join(bundle, 'skills/frontbuild');
  const roles = path.join(skill, 'roles');
  const rubrics = path.join(skill, 'rubrics');
  const docs = [path.join(skill, 'SKILL.md'), ...fs.readdirSync(roles)
    .filter((name) => name.endsWith('.md')).map((name) => path.join(roles, name)),
    ...fs.readdirSync(rubrics, { recursive: true }).filter((name) => name.endsWith('.md'))
      .map((name) => path.join(rubrics, name))];
  let checkedLinks = 0;
  for (const doc of docs) {
    const markdown = fs.readFileSync(doc, 'utf8').replace(/^```[^\n]*\n[\s\S]*?^```[^\n]*/gm, '');
    const targets = /(?:\]\(\s*|^\s*\[[^\]]+\]:\s*)(?:<([^>]+)>|([^\s)]+))/gm;
    for (const match of markdown.matchAll(targets)) {
      const link = match[1] || match[2];
      if (/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(link)) continue;
      const target = path.resolve(path.dirname(doc), decodeURIComponent(link.split(/[?#]/)[0]));
      if (path.extname(target).toLowerCase() === '.md') checkedLinks++;
      else if (doc.startsWith(rubrics + path.sep)) continue;
      assert.ok(fs.existsSync(target), path.relative(bundle, doc) + ' links to missing ' + link);
    }
  }
  assert.ok(checkedLinks > 0, 'Expected relative Markdown links in the packaged skill documentation');
}

test('consumer smoke verifies skill links and required rubrics, then lists six tools from another cwd', async () => {
  const outDir = path.join(dir, 'smoke');
  let archive = process.env.FRONTBUILD_SMOKE_ARCHIVE;
  if (!archive) {
    await packRelease({ tag: releaseTag, dryRun: true, outDir });
    archive = path.join(outDir, `front-build-${releaseTag}-portable.zip`);
  }
  const bundle = path.join(outDir, 'plugin');
  fs.mkdirSync(bundle, { recursive: true });
  if (process.platform === 'win32') execFileSync('tar.exe', ['-xf', archive, '-C', bundle]);
  else execFileSync('unzip', ['-q', archive, '-d', bundle]);
  checkSkillLinks(bundle);
  const { RUBRICS, BLIND_RUBRICS } = await import(pathToFileURL(path.join(bundle, 'dist/engine/report-gen.js')));
  const rubricDir = path.join(bundle, 'skills/frontbuild/rubrics');
  const required = [...Object.values(RUBRICS), ...Object.values(BLIND_RUBRICS)].flat();
  assert.ok(required.length > 0, 'Packaged RUBRICS inventory is empty');
  for (const rel of required) {
    const file = path.resolve(rubricDir, rel);
    assert.ok(file.startsWith(rubricDir + path.sep), 'Rubric outside packaged rubric directory: ' + rel);
    assert.ok(fs.statSync(file, { throwIfNoEntry: false })?.isFile(), 'Missing required rubric: ' + rel);
  }
  const cwd = path.join(outDir, 'consumer');
  fs.mkdirSync(cwd);
  const { command, args } = JSON.parse(fs.readFileSync(path.join(bundle, '.mcp.json'))).mcpServers.frontbuild;
  assert.equal(command, 'node');
  const child = spawn(process.execPath, args.map((arg) => arg.replace('${CLAUDE_PLUGIN_ROOT}', bundle)), {
    cwd, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  const exit = once(child, 'close');
  const timer = setTimeout(() => child.kill(), 10000);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (request) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...request }) + '\n');
  async function request(id, method, params) {
    send({ id, method, params });
    const line = await lines.next();
    assert.equal(line.done, false, 'MCP closed before ' + method);
    const response = JSON.parse(line.value);
    assert.equal(response.id, id);
    assert.ok(response.result, JSON.stringify(response));
    return response.result;
  }
  try {
    const init = await request(1, 'initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'consumer-smoke', version: '1' },
    });
    assert.equal(init.protocolVersion, '2024-11-05');
    assert.ok(init.capabilities.tools);
    send({ method: 'notifications/initialized' });
    const { tools } = await request(2, 'tools/list', {});
    assert.equal(tools.length, 6);
    child.stdin.end();
    assert.equal((await exit)[0], 0);
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  }
});

test('release archives have runnable entry points, exclusions, pinned binaries and Unix executable modes', async () => {
  const outDir = path.join(dir, 'packages'),
    prefix = 'skills/frontbuild/anchor/impeccable/scripts/';
  await packRelease({ tag: releaseTag, outDir, dryRun: true });
  const portable = zipEntries(fs.readFileSync(path.join(outDir, `front-build-${releaseTag}-portable.zip`)));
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
  await assert.rejects(packRelease({ root: fixture, tag: releaseTag, outDir, fetchAsset }), /SHA-256/);
  fs.writeFileSync(pins, fs.readFileSync(pins, 'utf8').replace(/[a-f0-9]{64}/g, hash(fake)));
  const sums = await packRelease({ root: fixture, tag: releaseTag, outDir, fetchAsset });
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
