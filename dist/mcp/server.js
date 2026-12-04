import { once } from 'node:events';
import { FrameReader, encodeFrame } from './protocol.js';
import { tools, callTool, InvalidToolInput } from './tools.js';
const reader = new FrameReader(), pending = new Map();
const active = new Set();
let closing = false;
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
let output = Promise.resolve();
function write(frame, message) {
    output = output.then(async () => {
        if (!process.stdout.write(encodeFrame({ jsonrpc: '2.0', ...message }, frame.framing)))
            await once(process.stdout, 'drain');
    });
    return output;
}
async function handle(frame) {
    const send = (id, result) => write(frame, { id, result });
    const error = (id, code, message) => write(frame, { id, error: { code, message } });
    let req;
    try {
        req = JSON.parse(frame.body);
    }
    catch {
        return error(null, -32700, 'Parse error');
    }
    if (!req ||
        req.jsonrpc !== '2.0' ||
        typeof req.method !== 'string' ||
        (Object.hasOwn(req, 'id') && typeof req.id !== 'string' && typeof req.id !== 'number'))
        return error(null, -32600, 'Invalid Request');
    if (!Object.hasOwn(req, 'id')) {
        if (req.method === 'notifications/cancelled')
            pending.get(req.params?.requestId)?.abort();
        return;
    }
    const { id, method, params } = req;
    switch (method) {
        case 'initialize':
            return send(id, {
                protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
                capabilities: { tools: {} },
                serverInfo: { name: 'frontbuild', version: '2.1.0' },
            });
        case 'ping':
            return send(id, {});
        case 'tools/list':
            return send(id, { tools });
        case 'tools/call': {
            if (typeof params?.name !== 'string' || pending.has(id))
                return error(id, -32602, 'Invalid tool call');
            const ctl = new AbortController();
            pending.set(id, ctl);
            try {
                const token = params._meta?.progressToken;
                const onReady = token === undefined ? undefined : (picker) => write(frame, { method: 'notifications/progress', params: {
                        progressToken: token, progress: 0, message: JSON.stringify(picker),
                    } });
                const value = await callTool(params.name, params.arguments ?? {}, ctl.signal, onReady);
                const isError = !!value && typeof value === 'object' && 'error' in value;
                return send(id, { content: [{ type: 'text', text: JSON.stringify(value) }], isError });
            }
            catch (e) {
                if (e instanceof InvalidToolInput)
                    return error(id, -32602, e.message);
                return send(id, {
                    isError: true,
                    content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }],
                });
            }
            finally {
                pending.delete(id);
            }
        }
        default:
            return error(id, -32601, 'Method not found');
    }
}
function terminate() {
    closing = true;
    for (const ctl of pending.values())
        ctl.abort();
    process.stdin.destroy();
}
process.stdout.on('error', (err) => {
    if (err.code !== 'EPIPE')
        process.exitCode = 1;
    terminate();
});
process.on('SIGTERM', terminate);
process.on('SIGINT', terminate);
try {
    for await (const chunk of process.stdin) {
        for (const frame of reader.push(chunk)) {
            const task = handle(frame).catch((e) => process.stderr.write(String(e) + '\n'));
            active.add(task);
            void task.finally(() => active.delete(task));
        }
    }
    reader.end();
}
catch (e) {
    if (!closing && e.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
        process.stderr.write(String(e) + '\n');
        process.exitCode = 1;
    }
}
finally {
    terminate();
    await Promise.allSettled(active);
}
