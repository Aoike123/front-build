import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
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
function client(t, framing) {
  const child = spawn(process.execPath, ['bin/run-node.cjs', 'dist/mcp/server.js'], {
    cwd: root,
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
