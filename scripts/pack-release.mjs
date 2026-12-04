import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('..', import.meta.url));
const includes = [
  'plugin.json',
  '.claude-plugin',
  '.codex-plugin',
  'mcp_config.json',
  '.mcp.json',
  '.mcp.codex.json',
  'package.json',
  'bin',
  'dist',
  'assets',
  'skills',
  'README.md',
  'README.zh-CN.md',
  'LICENSE',
];
const scripts = 'skills/frontbuild/anchor/impeccable/scripts/';
const platforms = ['windows-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'];
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  return n >>> 0;
});
function crc32(bytes) {
  let n = 0xffffffff;
  for (const byte of bytes) n = (n >>> 8) ^ crcTable[(n ^ byte) & 255];
  return ~n >>> 0;
}
function inventory(root) {
  const files = [];
  function visit(name) {
    if (
      name.startsWith(scripts + 'bin/') ||
      name === scripts + 'bin' ||
      name.split('/').includes('__pycache__')
    )
      return;
    const p = path.join(root, name),
      stat = fs.lstatSync(p);
    if (stat.isSymbolicLink()) throw new Error('Unexpected linked bundle entry: ' + name);
    if (stat.isDirectory()) for (const n of fs.readdirSync(p).sort()) visit(name + '/' + n);
    else if (stat.isFile() && !/\.py[co]?$/.test(name))
      files.push({ name, bytes: fs.readFileSync(p), mode: name === scripts + 'impeccable' ? 0o755 : 0o644 });
  }
  includes.forEach(visit);
  if (!files.some((f) => f.name === 'dist/mcp/server.js'))
    throw new Error('Build the MCP server before packaging');
  return files;
}
function zip(files) {
  const records = [],
    central = [];
  let offset = 0;
  for (const { name, bytes, mode } of files) {
    const filename = Buffer.from(name),
      body = deflateRawSync(bytes),
      crc = crc32(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(33, 12); // DOS date 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(filename.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(0x0314, 4);
    local.copy(entry, 6, 4, 30);
    entry.writeUInt32LE(((0o100000 | mode) * 65536) >>> 0, 38);
    entry.writeUInt32LE(offset, 42);
    records.push(local, filename, body);
    central.push(entry, filename);
    offset += local.length + filename.length + body.length;
  }
  const index = Buffer.concat(central),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...records, index, end]);
}
function tarGz(files) {
  const blocks = [];
  for (const { name, mode, bytes } of files) {
    let base = name,
      prefix = '';
    if (Buffer.byteLength(name) > 100) {
      const cut = name
        .split('/')
        .map((_, i, a) => a.slice(0, i).join('/').length)
        .reverse()
        .find(
          (i) =>
            i > 0 &&
            Buffer.byteLength(name.slice(0, i)) <= 155 &&
            Buffer.byteLength(name.slice(i + 1)) <= 100,
        );
      if (!cut) throw new Error('Name too long for ustar: ' + name);
      base = name.slice(cut + 1);
      prefix = name.slice(0, cut);
    }
    const h = Buffer.alloc(512);
    const oct = (n, offset, size) => {
      const s = n.toString(8).padStart(size - 1, '0');
      if (s.length >= size) throw new Error('ustar field overflow');
      h.write(s, offset);
    };
    h.write(base);
    oct(mode, 100, 8);
    oct(0, 108, 8);
    oct(0, 116, 8);
    oct(bytes.length, 124, 12);
    oct(0, 136, 12);
    h.fill(32, 148, 156);
    h.write('0', 156);
    h.write('ustar\0', 257);
    h.write('00', 263);
    h.write(prefix, 345);
    oct(
      h.reduce((a, b) => a + b, 0),
      148,
      7,
    );
    h[154] = 0;
    blocks.push(h, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
export function checkReleaseVersions(tag, root = project) {
  if (typeof tag !== 'string' || !/^v\d+\.\d+\.\d+(?:-[\w-]+(?:\.[\w-]+)*)?(?:\+[\w-]+(?:\.[\w-]+)*)?$/.test(tag))
    throw new Error('Expected a version tag such as v1.2.3');
  for (const name of ['package.json', 'plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json']) {
    const { version } = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
    if (version !== tag.slice(1)) throw new Error(`Version mismatch: ${name} has ${version}, tag is ${tag}`);
  }
}

export async function packRelease({
  tag,
  root = project,
  outDir = path.join(root, 'dist-release'),
  dryRun = false,
  fetchAsset = fetch,
}) {
  checkReleaseVersions(tag, root);
  const files = inventory(root),
    prefix = 'front-build-' + tag + '-';
  fs.mkdirSync(outDir, { recursive: true });
  const stage = fs.mkdtempSync(path.join(outDir, '.pack-')),
    sums = [];
  function save(name, bytes) {
    sums.push(hash(bytes) + '  ' + name);
    fs.writeFileSync(path.join(stage, name), bytes);
  }
  try {
    save(prefix + 'portable.zip', zip(files));
    if (!dryRun) {
      const version = fs.readFileSync(path.join(root, scripts, 'VERSION'), 'utf8').trim();
      if (!/^[\w.-]+$/.test(version)) throw new Error('Invalid pinned engine version');
      const pins = new Map(
        fs
          .readFileSync(path.join(root, scripts, 'engine-checksums.txt'), 'utf8')
          .split(/\r?\n/)
          .map((l) => l.trim().split(/\s+/))
          .filter(([v]) => v === version)
          .map(([, asset, sha]) => [asset, sha]),
      );
      for (const plat of platforms) {
        const win = plat === 'windows-x64',
          asset = 'impeccable-' + plat + (win ? '.exe' : ''),
          expected = pins.get(asset);
        if (!expected || !/^[0-9a-f]{64}$/.test(expected)) throw new Error('Missing digest for ' + asset);
        const url =
          'https://github.com/pbakaus/impeccable/releases/download/engine-v' + version + '/' + asset;
        const response = await fetchAsset(url);
        if (!response.ok) throw new Error('Download failed (' + response.status + '): ' + url);
        const bytes = Buffer.from(await response.arrayBuffer());
        if (hash(bytes) !== expected) throw new Error('SHA-256 mismatch for ' + asset);
        const items = [
          ...files,
          { name: scripts + 'bin/' + plat + '/impeccable' + (win ? '.exe' : ''), bytes, mode: 0o755 },
        ];
        save(prefix + plat + (win ? '.zip' : '.tar.gz'), win ? zip(items) : tarGz(items));
      }
    }
    sums.sort((a, b) => a.slice(66).localeCompare(b.slice(66)));
    fs.writeFileSync(path.join(stage, 'SHA256SUMS.txt'), sums.join('\n') + '\n');
    for (const name of [...sums.map((s) => s.slice(66)), 'SHA256SUMS.txt'])
      fs.renameSync(path.join(stage, name), path.join(outDir, name));
    return sums;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
function isDirectRun(importMetaUrl) {
  try {
    return fs.realpathSync.native(path.resolve(process.argv[1])) === fs.realpathSync.native(fileURLToPath(importMetaUrl));
  } catch {
    return false;
  }
}
if (isDirectRun(import.meta.url)) {
  const args = process.argv.slice(2),
    get = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
  const result = await packRelease({
    tag: get('--tag') ?? process.env.RELEASE_TAG ?? (args.includes('--dry-run')
      ? 'v' + JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8')).version : undefined),
    outDir: get('--out-dir'),
    dryRun: args.includes('--dry-run'),
  });
  console.log(result.join('\n'));
}
