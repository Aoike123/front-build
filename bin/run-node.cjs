'use strict';

// This bootstrap must also parse on the host's older system Node.
var fs = require('fs');
var path = require('path');
var os = require('os');
var cp = require('child_process');
var env = process.env;
var win = process.platform === 'win32';
var exe = win ? 'node.exe' : 'node';
var root = path.resolve(__dirname, '..');
var seen = Object.create(null);

function standard(candidate) {
  if (!candidate || !fs.existsSync(candidate)) return null;
  try {
    candidate = fs.realpathSync(candidate);
    if (process.versions.electron && candidate === fs.realpathSync(process.execPath)) return null;
    if (seen[candidate] || path.basename(candidate).toLowerCase() !== exe ||
        /(?:^|[\\/])(?:antigravity|electron)(?:[\\/ .-]|$)/i.test(candidate)) return null;
    seen[candidate] = true;
    var probe = cp.spawnSync(candidate, ['-p',
      '!process.versions.electron && Number(process.versions.node.split(".")[0]) >= 20'
    ], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    return probe.status === 0 && probe.stdout.trim() === 'true' ? candidate : null;
  } catch (err) { return null; }
}

function versions(dir) {
  if (!dir) return [];
  try {
    return fs.readdirSync(dir).filter(function (v) { return /^v?\d+\.\d+\.\d+$/.test(v); })
      .sort(function (a, b) {
        var av = a.replace(/^v/, '').split('.');
        var bv = b.replace(/^v/, '').split('.');
        return bv[0] - av[0] || bv[1] - av[1] || bv[2] - av[2];
      }).reduce(function (all, v) {
        return all.concat([path.join(dir, v, exe), path.join(dir, v, 'bin', exe),
          path.join(dir, v, 'installation', exe), path.join(dir, v, 'installation', 'bin', exe)]);
      }, []);
  } catch (err) { return []; }
}

function findNode() {
  var home = os.homedir();
  var paths = [env.FRONTBUILD_NODE_BIN, process.execPath].concat((env.PATH || '').split(path.delimiter)
    .filter(Boolean).map(function (p) { return path.join(p.replace(/^"|"$/g, ''), exe); }));
  var dirs = [env.NVM_HOME, env.NVM_DIR, path.join(home, '.nvm'), env.FNM_DIR,
    path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'fnm'),
    path.join(home, 'Library', 'Application Support', 'fnm'),
    path.join(env.VOLTA_HOME || path.join(home, '.volta'), 'tools', 'image', 'node')];
  if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, 'nvm'),
    path.join(env.LOCALAPPDATA, 'Author Software', 'nvm'), path.join(env.LOCALAPPDATA, 'fnm'));
  if (env.APPDATA) dirs.push(path.join(env.APPDATA, 'nvm'), path.join(env.APPDATA, 'fnm'));
  dirs.filter(Boolean).forEach(function (dir) {
    [dir, path.join(dir, 'installs'), path.join(dir, 'versions', 'node'), path.join(dir, 'node-versions')]
      .forEach(function (p) { paths = paths.concat(versions(p)); });
  });
  [env.NVM_SYMLINK, env.ProgramFiles && path.join(env.ProgramFiles, 'nodejs'),
    '/opt/homebrew/bin', '/opt/homebrew/opt/node@22/bin', '/opt/homebrew/opt/node@20/bin',
    '/usr/local/bin', '/usr/bin'].filter(Boolean)
    .forEach(function (p) { paths.push(path.join(p, exe)); });
  for (var i = 0; i < paths.length; i++) {
    var selected = standard(paths[i]);
    if (selected) return selected;
  }
  throw new Error('Standard Node >= 20 required. Set FRONTBUILD_NODE_BIN to the node executable.');
}

function main() {
  var node = findNode();
  var args = process.argv.slice(2);
  var mode = args[0];
  if (!mode) throw new Error('Usage: run-node.cjs --print-node|--npm|--typecheck|--build|--test|--exec <script>|<script>');
  var dir = path.dirname(node);
  env.PATH = dir + path.delimiter + (env.PATH || '');
  if (mode === '--print-node') { console.log(node); return; }
  if (mode === '--npm') {
    var cli = [path.join(dir, 'node_modules/npm/bin/npm-cli.js'),
      path.resolve(dir, '../lib/node_modules/npm/bin/npm-cli.js'),
      path.resolve(dir, '../share/nodejs/npm/bin/npm-cli.js')].filter(fs.existsSync)[0];
    if (!cli) throw new Error('npm not found alongside ' + node);
    args[0] = cli;
  } else if (mode === '--typecheck' || mode === '--build') {
    args = [path.join(root, 'node_modules/typescript/bin/tsc'), '-p', path.join(root, 'tsconfig.json')]
      .concat(mode === '--typecheck' ? ['--noEmit'] : [], args.slice(1));
  } else if (mode === '--exec') {
    args.shift();
    if (!args.length) throw new Error('--exec requires a script');
  }
  spawnPassthrough(node, args);
}

function spawnPassthrough(node, args) {
  var mcp = args[0] && path.resolve(args[0]) === path.join(root, 'dist', 'mcp', 'server.js');
  var child = cp.spawn(node, args, {
    stdio: mcp ? ['pipe', 'inherit', 'inherit'] : 'inherit', windowsHide: true,
    detached: !win && !process.stdin.isTTY
  });
  var timer;
  if (mcp) {
    process.stdin.pipe(child.stdin);
    child.stdin.on('error', function (err) { if (err.code !== 'EPIPE') console.error(err.message); });
  }
  ['SIGINT', 'SIGTERM'].forEach(function (signal) {
    process.on(signal, function () {
      if (timer) return;
      if (mcp) {
        process.stdin.unpipe(child.stdin);
        process.stdin.pause();
        child.stdin.end();
      } else child.kill(signal);
      timer = setTimeout(function () {
        if (win) cp.spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
        else {
          try { process.kill(-child.pid, 'SIGKILL'); } catch (err) { child.kill('SIGKILL'); }
        }
      }, 5000);
    });
  });
  child.on('error', function (err) { console.error(err.message); process.exitCode = 1; });
  child.on('exit', function (code, signal) {
    clearTimeout(timer);
    if (mcp) {
      process.stdin.unpipe(child.stdin);
      process.stdin.pause();
    }
    process.exitCode = code === null ? 128 + (os.constants.signals[signal] || 1) : code;
  });
}

try { main(); } catch (err) { console.error(err.message); process.exitCode = 1; }
