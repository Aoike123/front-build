import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('..', import.meta.url));
const names = [
  'frontbuild_session',
  'frontbuild_anchor',
  'frontbuild_capture',
  'frontbuild_judge',
  'frontbuild_fix_gate',
  'frontbuild_finish',
];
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
      assert.deepEqual(list.result.tools.map((t) => t.name).sort(), [...names].sort());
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
for (const stop of ['cancel', 'EOF', ...(process.platform === 'win32' ? [] : ['SIGTERM'])])
  test(
    'MCP ' + stop + ' terminates the capture subprocess tree and releases the project lock',
    { timeout: 20000 },
    async (t) => {
      const c = client(t, 'line');
      const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'frontbuild-abort-')));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const call = (name, args) =>
        c.request('tools/call', { name, arguments: { project_root: root, ...args } });
      await call('frontbuild_session', { action: 'start' });
      await call('frontbuild_anchor', { action: 'freeze', style_anchor_md: 'Soft directional light.' });
      const command =
        'const cp=require("child_process"),fs=require("fs");const p=cp.spawn(process.execPath,["-e","setTimeout(()=>{},8000)"],{stdio:"ignore"});fs.writeFileSync("child.pid",String(p.pid));';
      const pending = call('frontbuild_capture', {
        fixture_lanes: {
          parallel: [[process.execPath, '-e', command]],
          serial: [[process.execPath, '-e', 'require("fs").writeFileSync("ran-b","bad")']],
        },
      });
      const id = c.lastId,
        pidFile = path.join(root, 'child.pid'),
        until = Date.now() + 6000;
      while (!fs.existsSync(pidFile) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
      assert.ok(fs.existsSync(pidFile));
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
