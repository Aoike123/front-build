import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { callTool, InvalidToolInput } from '../dist/mcp/tools.js';
import { validateSchema } from '../dist/engine/schema-validator.js';
const root = fileURLToPath(new URL('..', import.meta.url));
// Parse the wire independently from the server's implementation.
function client(t, framing, { env = process.env, onProgress } = {}) {
  const child = spawn(process.execPath, ['bin/run-node.cjs', 'dist/mcp/server.js'], {
    cwd: root,
    env,
    stdio: 'pipe',
    windowsHide: true,
  });
  const ended = once(child, 'close');
  t.after(async () => {
    child.stdin.end();
    await ended;
  });
  let bytes = Buffer.alloc(0),
    stderr = '',
    seq = 0;
  const pending = new Map();
  child.stderr.on('data', (d) => (stderr += d));
  child.stdout.on('data', (d) => {
    bytes = Buffer.concat([bytes, d]);
    while (bytes.length) {
      let json;
      if (framing === 'length') {
        const mark = bytes.indexOf('\r\n\r\n');
        if (mark < 0) break;
        const header = bytes.toString('ascii', 0, mark);
        assert.match(header, /^Content-Length: \d+$/);
        const length = Number(header.split(':')[1]),
          start = mark + 4;
        if (bytes.length < start + length) break;
        json = bytes.toString('utf8', start, start + length);
        bytes = bytes.subarray(start + length);
      } else {
        const end = bytes.indexOf(10);
        if (end < 0) break;
        json = bytes.toString('utf8', 0, end);
        bytes = bytes.subarray(end + 1);
      }
      const message = JSON.parse(json);
      assert.equal(message.jsonrpc, '2.0');
      if (message.method === 'notifications/progress' && onProgress) {
        onProgress(message.params);
        continue;
      }
      assert.ok(pending.has(message.id), 'unexpected notification response');
      pending.get(message.id).resolve(message);
      pending.delete(message.id);
    }
  });
  child.once('close', (code) => {
    for (const { reject } of pending.values()) reject(Error('Server exited ' + code + ': ' + stderr));
  });
  function write(json) {
    const frame = Buffer.from(
      framing === 'length' ? 'Content-Length: ' + Buffer.byteLength(json) + '\r\n\r\n' + json : json + '\n',
    );
    for (let i = 0; i < frame.length; i += 13) child.stdin.write(frame.subarray(i, i + 13));
  }
  function request(method, params) {
    const id = ++seq,
      promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    write(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    return promise;
  }
  return {
    request,
    end: () => child.stdin.end(),
    signal: () => child.kill('SIGTERM'),
    ended,
    get lastId() {
      return seq;
    },
    notify: (method, params) => write(JSON.stringify({ jsonrpc: '2.0', method, params })),
    malformed() {
      const p = new Promise((resolve, reject) => pending.set(null, { resolve, reject }));
      write('{invalid');
      return p;
    },
  };
}
for (const framing of ['line', 'length'])
  test(
    'real stdio MCP child handles ' + framing + ' framing, Unicode, notifications and errors',
    { timeout: 20000 },
    async (t) => {
      const c = client(t, framing);
      const init = await c.request('initialize', {
        protocolVersion: '2025-06-18',
        clientInfo: { name: '測試', version: '1' },
        capabilities: {},
      });
      assert.equal(init.result.protocolVersion, '2025-06-18');
      assert.ok(init.result.capabilities.tools);
      c.notify('notifications/initialized');
      const [ping, list] = await Promise.all([c.request('ping'), c.request('tools/list')]);
      assert.deepEqual(ping.result, {});
      for (const tool of list.result.tools) assert.equal(tool.inputSchema.type, 'object');
      const project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'frontbuild-mcp-')));
      t.after(() => fs.rmSync(project, { recursive: true, force: true }));
      const tool = (name, args) =>
        c.request('tools/call', { name, arguments: { project_root: project, ...args } });
      const opened = await tool('frontbuild_session', { action: 'start', change_id: '測試', mode: 'audit' });
      assert.equal(opened.result.isError, false);
      assert.equal(JSON.parse(opened.result.content[0].text).session.change_id, '測試');
      const frozen = await tool('frontbuild_anchor', {
        action: 'freeze',
        style_anchor_md: '保留清楚的視覺層次。',
      });
      assert.equal(JSON.parse(frozen.result.content[0].text).next_action, 'capture');
      assert.equal(
        (await tool('frontbuild_anchor', { action: 'freeze', style_anchor_md: 'src/main.ts' })).result
          .isError,
        true,
      );
      assert.equal(
        (await tool('frontbuild_capture', { fixture_lanes: { parallel: [{ cmd: [42] }], serial: [] } })).error
          .code,
        -32602,
      );
      assert.equal((await tool('frontbuild_anchor', { action: 'freeze' })).error.code, -32602);
      assert.equal((await tool('frontbuild_judge', { step: 'trace', run_id: 'run', p2_traced: [] })).error.code, -32602);
      assert.equal((await tool('unknown', {})).error.code, -32602);
      assert.equal((await c.request('unknown')).error.code, -32601);
      assert.equal((await c.malformed()).error.code, -32700);
      assert.deepEqual((await c.request('ping')).result, {});
      const semanticProject = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'frontbuild-sem-')));
      t.after(() => fs.rmSync(semanticProject, { recursive: true, force: true }));
      const semanticStart = await c.request('tools/call', {
        name: 'frontbuild_session',
        arguments: { project_root: semanticProject, action: 'start', panels: ['visual', 'motion'] },
      });
      assert.equal(semanticStart.result.isError, false);
      const semanticBody = JSON.parse(semanticStart.result.content[0].text);
      assert.deepEqual(semanticBody.session.panels, ['P1', 'P2', 'P4']);
      assert.equal(semanticBody.next_action, 'anchor');
      const probeOnlyProject = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'frontbuild-probe-')));
      t.after(() => fs.rmSync(probeOnlyProject, { recursive: true, force: true }));
      const probeOnlyStart = await c.request('tools/call', {
        name: 'frontbuild_session',
        arguments: { project_root: probeOnlyProject, action: 'start', panels: ['lifecycle'] },
      });
      assert.equal(probeOnlyStart.result.isError, false);
      const probeOnlyBody = JSON.parse(probeOnlyStart.result.content[0].text);
      assert.deepEqual(probeOnlyBody.session.panels, ['P3']);
      assert.equal(probeOnlyBody.next_action, 'capture');
    },
  );

// The engine validator handles the field constraints and anyOf. Apply the
// advertised allOf/if/then clauses as a client would when selecting an action.
function validateAdvertised(input, { allOf = [], ...base }) {
  validateSchema(input, base);
  for (const clause of allOf) {
    try { validateSchema(input, clause.if); }
    catch { continue; }
    validateSchema(input, clause.then);
  }
}

test('tools/list and callTool agree on each action, step and conditional input', async (t) => {
  const trace = { step: 'trace', run_id: 'r', evidence_key: 'e', p2_traced: [] };
  const finalize = { step: 'finalize', run_id: 'r', calibrate: true };
  const valid = {
    frontbuild_session: [
      { action: 'start' }, { action: 'status' },
      { action: 'import', style_anchor_path: 'a' }, { action: 'import_legacy', style_anchor_path: 'a' },
    ],
    frontbuild_anchor: [
      { action: 'brief', brief: {} }, { action: 'design_search', query: 'q' }, { action: 'concept_seed', mode: 'read' },
      { action: 'visual_picker', key: 'k' }, { action: 'visual_picker', mocks_dir: 'm', payload_path: 'p' },
      { action: 'freeze', style_anchor_path: 'a' }, { action: 'freeze', style_anchor_md: 'a' },
    ],
    frontbuild_capture: [{}],
    frontbuild_judge: [
      { step: 'beat1', run_id: 'r' }, { step: 'beat1', run_id: 'r', calibrate: false },
      trace, { ...trace, calibrate: true }, { ...finalize, p1_slices: [] },
      { ...finalize, calibration: { adjustments: [], cross_shell_findings: [], parity_summary: '' } },
    ],
    frontbuild_fix_gate: [{ action: 'prepare' }, { action: 'verify', results: [] }],
    frontbuild_finish: [{ action: 'spot_verify', screen_ids: ['s'] }, { action: 'archive' }],
  };
  const invalid = {
    frontbuild_anchor: [
      { action: 'freeze', design_md: 'a' }, { action: 'visual_picker', mocks_dir: 'm' },
      { action: 'visual_picker', payload_path: 'p' },
    ],
    frontbuild_judge: [
      { step: 'beat1', run_id: 'r', p1_slices: [] }, { ...trace, p2: [] }, finalize,
    ],
    frontbuild_fix_gate: [{ action: 'prepare', results: [] }],
  };
  const c = client(t, 'line');
  const { result } = await c.request('tools/list');
  assert.deepEqual(result.tools.map((tool) => tool.name).sort(), Object.keys(valid).sort());
  // Abort after input validation so every accepted variant can be tested without workflow state.
  const signal = AbortSignal.abort(new Error('validated'));
  for (const { name, inputSchema } of result.tools) {
    const cases = valid[name];
    const selector = name === 'frontbuild_judge' ? 'step' : 'action';
    const expected = [...new Set(cases.map((args) => args[selector]))];
    if (name === 'frontbuild_capture') {
      assert.equal(inputSchema.properties.action, undefined);
      assert.equal(inputSchema.properties.step, undefined);
    } else {
      assert.deepEqual(inputSchema.properties[selector].enum, expected);
      assert.deepEqual(inputSchema.allOf.map((clause) => clause.if.properties[selector].const), expected);
    }
    for (const args of cases) {
      const input = { project_root: root, ...args };
      validateAdvertised(input, inputSchema);
      await assert.rejects(callTool(name, input, signal), (error) => error === signal.reason);
    }
    for (const args of [...(invalid[name] ?? []), { ...cases[0], unknown: true }, { [selector]: 'unknown' }]) {
      const input = { project_root: root, ...args };
      assert.throws(() => validateAdvertised(input, inputSchema));
      await assert.rejects(callTool(name, input, signal), InvalidToolInput);
    }
  }
});

test('callTool replays a d53968b beat1 receipt with calibrate false', async (t) => {
  const project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'frontbuild-replay-')));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const { session } = await callTool('frontbuild_session', { project_root: project, action: 'start' });
  const dir = path.join(project, '.frontbuild', 'changes', session.change_id, 'rounds', 'r1');
  fs.mkdirSync(dir, { recursive: true });
  // d53968b hashed the entire input with sorted keys, including an explicit false.
  const input = { calibrate: false, project_root: project, run_id: 'legacy-run', step: 'beat1' };
  const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const response = { run_id: input.run_id, round_index: 1, next_action: 'trace', evidence_key: 'legacy-key', tasks: [] };
  fs.writeFileSync(path.join(dir, 'round_state.json'), JSON.stringify({
    run_id: input.run_id, step: 'trace', trace_key: response.evidence_key,
    receipt: { step: 'beat1', digest, response },
  }));
  assert.deepEqual(await callTool('frontbuild_judge', input), response);
});

test('CLI accepts a valid input and reports a judge field on the wrong step', (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'frontbuild-cli-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const cli = (name, input) => spawnSync(process.execPath, ['dist/cli.js', name, '-'], {
    cwd: root, encoding: 'utf8', input: JSON.stringify({ project_root: project, ...input }),
  });
  const start = cli('frontbuild_session', { action: 'start', change_id: 'cli' });
  assert.equal(start.status, 0, start.stderr);
  assert.equal(JSON.parse(start.stdout).session.change_id, 'cli');
  const invalid = cli('frontbuild_judge', { step: 'beat1', run_id: 'r', p1_slices: [] });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Unexpected field \$\.p1_slices/);
});

for (const stop of ['cancel', 'EOF', ...(process.platform === 'win32' ? [] : ['SIGTERM'])])
  test(
    'MCP ' + stop + ' terminates the capture subprocess tree and releases the project lock',
    { timeout: 30000 },
    async (t) => {
      const c = client(t, 'line');
      const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'frontbuild-abort-')));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const call = (name, args) =>
        c.request('tools/call', { name, arguments: { project_root: root, ...args } });
      await call('frontbuild_session', { action: 'start' });
      await call('frontbuild_anchor', { action: 'freeze', style_anchor_md: 'Soft directional light.' });
      const command =
        'const cp=require("child_process"),fs=require("fs");const p=cp.spawn(process.execPath,["-e","setTimeout(()=>{},15000)"],{stdio:"ignore"});fs.writeFileSync("child.pid",String(p.pid));';
      const pending = call('frontbuild_capture', {
        fixture_lanes: {
          parallel: [[process.execPath, '-e', command]],
          serial: [[process.execPath, '-e', 'require("fs").writeFileSync("ran-b","bad")']],
        },
      });
      const id = c.lastId,
        pidFile = path.join(root, 'child.pid'),
        until = Date.now() + 15000;
      let settled;
      pending.then(
        (value) => (settled = { value }),
        (error) => (settled = { error: String(error) }),
      );
      while (!fs.existsSync(pidFile) && !settled && Date.now() < until)
        await new Promise((r) => setTimeout(r, 25));
      assert.ok(fs.existsSync(pidFile), settled ? JSON.stringify(settled) : 'timed out waiting for child.pid');
      const home = path.join(root, '.frontbuild');
      const [ticket] = fs.readdirSync(home).filter((name) => name.startsWith('.workflow-'));
      const claim = JSON.parse(fs.readFileSync(path.join(home, ticket)));
      assert.ok(Number.isInteger(claim.pid) && Number.isFinite(claim.createdAt));
      assert.equal(ticket, '.workflow-' + claim.pid + '-' + claim.nonce);
      assert.ok(claim.child_pgids.length && claim.child_pgids.every((pid) => Number.isInteger(pid) && pid > 0));
      if (stop === 'EOF') c.end();
      else if (stop === 'SIGTERM') c.signal();
      else c.notify('notifications/cancelled', { requestId: id });
      assert.equal((await pending).result.isError, true);
      if (stop !== 'cancel') assert.equal((await c.ended)[0], 0);
      assert.deepEqual(
        fs.readdirSync(path.join(root, '.frontbuild')).filter((n) => n.startsWith('.workflow-')),
        [],
      );
      assert.equal(fs.existsSync(path.join(root, 'ran-b')), false);
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      // A POSIX process reparented to init can briefly be a zombie after group termination.
      let alive = true;
      for (let i = 0; i < 40 && alive; i++) {
        try {
          process.kill(pid, 0);
          if (process.platform === 'linux' && /\) Z /.test(fs.readFileSync('/proc/' + pid + '/stat', 'utf8')))
            alive = false;
        } catch (e) {
          if (e.code === 'ESRCH' || e.code === 'ENOENT') alive = false;
          else throw e;
        }
        if (alive) await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(alive, false);
    },
  );

test('project ticket with a dead owner remains until its child group exits', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'frontbuild-ticket-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const c = client(t, 'line');
  const start = (id) => c.request('tools/call', { name: 'frontbuild_session',
    arguments: { project_root: dir, action: 'start', change_id: id } });
  assert.equal((await start('first')).result.isError, false);
  const owner = spawn(process.execPath, ['-e', ''], { windowsHide: true });
  const pid = owner.pid;
  await once(owner, 'close');
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'], {
    detached: process.platform !== 'win32', windowsHide: true, stdio: 'ignore',
  });
  const closed = once(child, 'close');
  t.after(() => { if (child.exitCode === null && !child.killed) child.kill(); });
  const nonce = randomUUID();
  const ticket = path.join(dir, '.frontbuild', '.workflow-' + pid + '-' + nonce);
  fs.writeFileSync(ticket, JSON.stringify({ pid, createdAt: Date.now(), nonce, child_pgids: [child.pid] }));
  assert.equal((await start('second')).result.isError, true);
  assert.ok(fs.existsSync(ticket));
  child.kill();
  await closed;
  assert.equal((await start('second')).result.isError, false);
  assert.equal(fs.existsSync(ticket), false);
  const live = path.join(dir, '.frontbuild', '.workflow-' + process.pid + '-' + randomUUID());
  fs.writeFileSync(live, '');
  assert.equal((await start('third')).result.isError, true);
  assert.equal(fs.statSync(live).size, 0);
  fs.unlinkSync(live);
  fs.writeFileSync(ticket, '');
  assert.equal((await start('third')).result.isError, false);
  assert.equal(fs.existsSync(ticket), false);
});

test('picker sends its URL before waiting and revalidates the active change on answer', { timeout: 30000 }, async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'frontbuild-picker-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const windows = process.platform === 'win32';
  const program = path.join(dir, 'picker.cjs');
  const stub = path.join(dir, windows ? 'picker.cmd' : 'picker');
  fs.writeFileSync(program, [
    'const fs=require("fs");',
    'if (process.argv.includes("--start")) console.log("URL http://localhost:9000 KEY pick");',
    'else { const timer=setInterval(()=>{ if(fs.existsSync("answer")) { clearInterval(timer); console.log(\'ANSWER {"optionId":"A"}\'); } },25); }',
  ].join('\n'));
  fs.writeFileSync(stub, windows ? '@echo off\r\n"' + process.execPath + '" "%~dp0picker.cjs" %*\r\n'
    : '#!/bin/sh\nexec node "$(dirname "$0")/picker.cjs" "$@"\n', { mode: 0o755 });
  fs.mkdirSync(path.join(dir, 'mocks'));
  fs.writeFileSync(path.join(dir, 'payload.json'), '{}');
  let reportReady;
  const progress = new Promise((resolve) => { reportReady = resolve; });
  const c = client(t, 'line', { env: { ...process.env, IMPECCABLE_BIN: stub }, onProgress: reportReady });
  const tool = (name, args, meta) => c.request('tools/call', { name,
    arguments: { project_root: dir, ...args }, _meta: meta });
  await tool('frontbuild_session', { action: 'start', change_id: 'first' });
  const pending = tool('frontbuild_anchor', { action: 'visual_picker', mocks_dir: 'mocks', payload_path: 'payload.json', wait: true },
    { progressToken: 'picker' });
  const event = await Promise.race([progress, pending.then((reply) => { throw Error(JSON.stringify(reply)); })]);
  assert.equal(event.progressToken, 'picker');
  assert.deepEqual(JSON.parse(event.message), { key: 'pick', url: 'http://localhost:9000' });
  const poll = await tool('frontbuild_anchor', { action: 'visual_picker', key: 'pick', wait: false });
  assert.equal(JSON.parse(poll.result.content[0].text).next_action, 'visual_picker');
  assert.equal((await tool('frontbuild_session', { action: 'start', change_id: 'second' })).result.isError, false);
  fs.writeFileSync(path.join(dir, 'answer'), 'ready');
  assert.match((await pending).result.content[0].text, /Stale picker answer/);
});
