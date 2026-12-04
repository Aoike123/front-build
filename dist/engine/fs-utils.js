import * as fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
export const skillRoot = fileURLToPath(new URL('../../skills/frontbuild/', import.meta.url));
export function readJson(p) {
    return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
}
// Resolve even a future output path, checking the nearest existing ancestor.
// A dangling symlink must never be mistaken for an ordinary missing component.
export function canonicalPath(p) {
    const absolute = path.resolve(p);
    if (fs.lstatSync(absolute, { throwIfNoEntry: false }))
        return fs.realpathSync.native(absolute);
    if (absolute === path.dirname(absolute))
        throw new Error('Missing filesystem root: ' + absolute);
    return path.join(canonicalPath(path.dirname(absolute)), path.basename(absolute));
}
export function assertUnlinked(p) {
    const absolute = path.resolve(p);
    const parent = path.dirname(absolute);
    if (parent !== absolute)
        assertUnlinked(parent);
    if (fs.lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink() ||
        path.relative(absolute, canonicalPath(absolute)) !== '') {
        throw new Error('Unexpected linked path: ' + absolute);
    }
    return absolute;
}
export function sourcePath(p, root) {
    if (!root)
        return assertUnlinked(p);
    const source = fs.realpathSync.native(p);
    const rel = path.relative(assertUnlinked(root), source);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
        throw new Error('Evidence path outside allowed source root: ' + p);
    return source;
}
export function childPath(parent, name) {
    if (!name ||
        name === '.' ||
        name === '..' ||
        /[\\/:\0]/.test(name) ||
        (process.platform === 'win32' &&
            (/[. ]$/.test(name) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)))) {
        throw new Error('Expected a single path component: ' + name);
    }
    return assertUnlinked(path.join(parent, name));
}
export function writeBytesAtomic(p, data) {
    const dir = path.dirname(p);
    fs.mkdirSync(dir, { recursive: true });
    const temp = path.join(dir, '.frontbuild-' + randomUUID() + '.tmp');
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
        try {
            fs.writeFileSync(fd, data);
        }
        finally {
            fs.closeSync(fd);
        }
        fs.renameSync(temp, p);
    }
    finally {
        if (fs.existsSync(temp))
            fs.unlinkSync(temp);
    }
}
export function writeTextAtomic(p, text) {
    writeBytesAtomic(p, text);
}
export function writeJsonAtomic(p, val) {
    const json = JSON.stringify(val, (_key, value) => {
        if (typeof value === 'number' && !Number.isFinite(value))
            throw new Error('Non-finite JSON number');
        return value;
    }, 2);
    if (json === undefined)
        throw new Error('Expected a JSON value');
    writeTextAtomic(p, json + '\n');
}
export function sha256Hex(value) {
    return createHash('sha256').update(value).digest('hex');
}
export function createRunId() {
    return randomUUID();
}
export function runCommand(cmd, cwd, opts = {}) {
    return new Promise((resolve, reject) => {
        opts.signal?.throwIfAborted();
        const windows = process.platform === 'win32';
        let shell = typeof cmd === 'string';
        let program = typeof cmd === 'string' ? cmd : cmd[0];
        let args = typeof cmd === 'string' ? [] : cmd.slice(1);
        if (!program)
            throw new Error('Expected a command');
        if (windows && typeof cmd !== 'string') {
            if (cmd.some((s) => /[\r\n\0]/.test(s)))
                throw new Error('Invalid Windows command argument');
            if (/\.[cm]?js$/i.test(program)) {
                args.unshift(program);
                program = process.execPath;
            }
            else if (!/\.(?:exe|com)$/i.test(program)) {
                const env = opts.env ?? process.env;
                const dirs = [cwd, ...(env.PATH ?? env.Path ?? '').split(path.delimiter)];
                const extensions = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';').filter(Boolean);
                const resolved = !path.extname(program) &&
                    dirs
                        .flatMap((dir) => extensions.map((ext) => path.resolve(dir.replace(/^"|"$/g, ''), program + ext)))
                        .find((p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile());
                if (resolved)
                    program = resolved;
                if (!/\.(?:exe|com)$/i.test(program)) {
                    // cmd expands percent variables even inside quotes. Batch launchers may
                    // also enable delayed expansion or interpolate %* a second time.
                    const batch = [program, ...args];
                    if (batch.some((s) => /["%!]/.test(s)))
                        throw new Error('Unrepresentable Windows batch argument');
                    program = batch.map((s) => '"' + s + '"').join(' ');
                    args = [];
                    shell = true;
                }
            }
        }
        const child = spawn(program, args, {
            cwd,
            shell,
            detached: !windows,
            windowsHide: true,
            env: opts.env,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        const stdout = [], stderr = [];
        child.stdout.on('data', (chunk) => stdout.push(chunk));
        child.stderr.on('data', (chunk) => stderr.push(chunk));
        let failure;
        let escalation;
        function killGroup(signal) {
            try {
                process.kill(-child.pid, signal);
            }
            catch (err) {
                if (err.code !== 'ESRCH')
                    throw err;
            }
        }
        function cancel(reason) {
            if (failure || !child.pid)
                return;
            failure = reason;
            if (windows) {
                const killed = spawnSync('taskkill', ['/pid', String(child.pid), '/f', '/t'], { windowsHide: true });
                if (killed.status !== 0)
                    child.kill();
            }
            else {
                killGroup('SIGTERM');
                // A shell can exit before a grandchild that ignores SIGTERM.
                escalation = new Promise((done, fail) => setTimeout(() => {
                    try {
                        killGroup('SIGKILL');
                        done();
                    }
                    catch (err) {
                        fail(err);
                    }
                }, 500));
            }
        }
        const abort = () => cancel(new Error('Command aborted', { cause: opts.signal?.reason }));
        const timeout = opts.timeoutMs ?? opts.timeout;
        const timer = timeout === undefined ? undefined : setTimeout(() => cancel(new Error('Command timed out')), timeout);
        opts.signal?.addEventListener('abort', abort, { once: true });
        child.once('error', reject);
        child.once('close', (code, signal) => {
            clearTimeout(timer);
            opts.signal?.removeEventListener('abort', abort);
            const out = Buffer.concat(stdout).toString(), err = Buffer.concat(stderr).toString();
            if (failure)
                Promise.resolve(escalation).then(() => reject(failure), reject);
            else if (code === null || !(opts.acceptedExitCodes ?? [0]).includes(code))
                reject(new Error('Command failed (' + (code ?? signal) + '): ' + program + '\n' + out + '\n' + err));
            else
                resolve({ stdout: out, stderr: err, code });
        });
    });
}
