import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { sha256Hex } from './fs-utils.js';
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
    for (let b = 0; b < 8; b++)
        i = (i >>> 1) ^ (i & 1 ? 0xedb88320 : 0);
    return i >>> 0;
});
function crc32(bytes) {
    let crc = 0xffffffff;
    for (const b of bytes)
        crc = (crc >>> 8) ^ crcTable[(crc ^ b) & 255];
    return (crc ^ 0xffffffff) >>> 0;
}
function paeth(left, up, corner) {
    const a = Math.abs(up - corner), b = Math.abs(left - corner), c = Math.abs(left + up - 2 * corner);
    return a <= b && a <= c ? left : b <= c ? up : corner;
}
export function decodePng(filePath, buf = readFileSync(filePath)) {
    if (!buf.subarray(0, 8).equals(signature))
        throw new Error('Invalid PNG signature');
    let width = 0, height = 0, colorType = -1, bitDepth = 0;
    let palette;
    let closed = false, ended = false;
    const chunks = [];
    for (let offset = 8; offset + 12 <= buf.length;) {
        const length = buf.readUInt32BE(offset);
        // latin1 preserves the high bit so a non-ASCII tag cannot pass as ASCII.
        const tag = buf.toString('latin1', offset + 4, offset + 8);
        const end = offset + 8 + length;
        if (length > 0x7fffffff || !/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(tag))
            throw new Error('Invalid PNG chunk type or length');
        if (end + 4 > buf.length)
            throw new Error('Truncated PNG chunk');
        if (crc32(buf.subarray(offset + 4, end)) !== buf.readUInt32BE(end))
            throw new Error('Bad PNG chunk checksum');
        const data = buf.subarray(offset + 8, end);
        offset = end + 4;
        if (!width && tag !== 'IHDR')
            throw new Error('Missing PNG header');
        if (chunks.length && tag !== 'IDAT')
            closed = true;
        switch (tag) {
            case 'IHDR':
                if (width || length !== 13)
                    throw new Error('Invalid IHDR');
                width = data.readUInt32BE(0);
                height = data.readUInt32BE(4);
                bitDepth = data[8];
                colorType = data[9];
                if (!width ||
                    !height ||
                    Math.max(width, height) > 0x7fffffff ||
                    bitDepth !== 8 ||
                    !channels[colorType] ||
                    data[10] ||
                    data[11] ||
                    data[12])
                    throw new Error('Unsupported PNG header');
                break;
            case 'PLTE':
                if (palette ||
                    chunks.length ||
                    colorType === 0 ||
                    colorType === 4 ||
                    !length ||
                    length > 768 ||
                    length % 3)
                    throw new Error('Invalid PNG palette');
                palette = data;
                break;
            case 'IDAT':
                if (closed || (colorType === 3 && !palette))
                    throw new Error('Invalid IDAT sequence');
                chunks.push(data);
                break;
            case 'IEND':
                if (length || !chunks.length || offset !== buf.length)
                    throw new Error('Invalid PNG end');
                ended = true;
                break;
            default:
                if (tag[0] === tag[0].toUpperCase())
                    throw new Error('Unknown critical PNG chunk');
        }
    }
    if (!ended)
        throw new Error('Missing PNG end');
    const stride = channels[colorType], pitch = width * stride, expected = (pitch + 1) * height;
    if (!Number.isSafeInteger(expected))
        throw new Error('Unsupported PNG dimensions');
    const compressed = Buffer.concat(chunks);
    // The info option also exposes consumed input, including detection of trailing streams.
    const { buffer: raw, engine } = inflateSync(compressed, {
        info: true,
        maxOutputLength: expected,
    });
    if (raw.length !== expected || engine.bytesWritten !== compressed.length)
        throw new Error('Incorrect PNG scanline data');
    const rgb = Buffer.allocUnsafe(width * height * 3);
    let previous = new Uint8Array(pitch);
    let dst = 0;
    for (let start = 0; start < raw.length; start += pitch + 1) {
        const filter = raw[start], row = raw.subarray(start + 1, start + pitch + 1);
        if (filter > 4)
            throw new Error('Unknown PNG scanline filter');
        if (filter)
            for (let i = 0; i < pitch; i++) {
                const left = i >= stride ? row[i - stride] : 0, up = previous[i];
                const delta = filter === 1
                    ? left
                    : filter === 2
                        ? up
                        : filter === 3
                            ? (left + up) >>> 1
                            : paeth(left, up, i >= stride ? previous[i - stride] : 0);
                row[i] += delta;
            }
        for (let i = 0; i < pitch; i += stride) {
            if (colorType === 3) {
                const k = row[i] * 3;
                if (k >= palette.length)
                    throw new Error('Invalid palette index');
                rgb[dst++] = palette[k];
                rgb[dst++] = palette[k + 1];
                rgb[dst++] = palette[k + 2];
            }
            else {
                const gray = colorType === 0 || colorType === 4;
                rgb[dst++] = row[i];
                rgb[dst++] = gray ? row[i] : row[i + 1];
                rgb[dst++] = gray ? row[i] : row[i + 2];
            }
        }
        previous = row;
    }
    return { width, height, colorType, bitDepth, rgb };
}
export function checkPngSanity(paths, blankVarianceThreshold = 2.0) {
    const missing = [], corrupt = [], blank = [];
    const hashes = new Map();
    for (const p of paths) {
        try {
            const bytes = readFileSync(p), { rgb } = decodePng(p, bytes);
            const digest = sha256Hex(bytes);
            if (!hashes.has(digest))
                hashes.set(digest, []);
            hashes.get(digest).push(p);
            const sums = [0, 0, 0], squares = [0, 0, 0], count = rgb.length / 3;
            for (let i = 0; i < rgb.length; i++) {
                sums[i % 3] += rgb[i];
                squares[i % 3] += rgb[i] ** 2;
            }
            if (sums.every((sum, c) => squares[c] / count - (sum / count) ** 2 < blankVarianceThreshold))
                blank.push(p);
        }
        catch (err) {
            (err.code === 'ENOENT' ? missing : corrupt).push(p);
        }
    }
    const duplicate_groups = [...hashes.values()].filter((g) => g.length > 1);
    return {
        ok: !(missing.length || corrupt.length || blank.length || duplicate_groups.length),
        missing,
        corrupt,
        blank,
        duplicate_groups,
    };
}
export function diffPngPair(prevPath, currPath, channelTolerance = 4) {
    if (!(channelTolerance >= 0 && channelTolerance <= 255))
        throw new Error('channelTolerance must be between 0 and 255');
    const prevBytes = readFileSync(prevPath), currBytes = readFileSync(currPath);
    const prev = decodePng(prevPath, prevBytes);
    const prev_size = [prev.width, prev.height];
    if (prevBytes.equals(currBytes)) {
        return {
            same_dimensions: true,
            changed_ratio: 0,
            mean_abs_delta: 0,
            prev_size,
            curr_size: [...prev_size],
        };
    }
    const curr = decodePng(currPath, currBytes), curr_size = [curr.width, curr.height];
    const same_dimensions = prev.width === curr.width && prev.height === curr.height;
    let changed = 0, sum = 0;
    if (same_dimensions)
        for (let i = 0; i < curr.rgb.length; i += 3) {
            let max = 0;
            for (let k = i; k < i + 3; k++) {
                const d = Math.abs(prev.rgb[k] - curr.rgb[k]);
                sum += d;
                max = Math.max(d, max);
            }
            if (max > channelTolerance)
                changed++;
        }
    return {
        same_dimensions,
        changed_ratio: same_dimensions ? changed / (curr.width * curr.height) : 1,
        mean_abs_delta: sum / curr.rgb.length,
        prev_size,
        curr_size,
    };
}
export function compareRounds(prevMap, currMap, expectedChanged = [], regressionThreshold = 0.002, noEffectThreshold = 0.0001) {
    const expected = new Set(expectedChanged);
    const prev = Object.keys(prevMap).sort(), curr = Object.keys(currMap).sort();
    const keys = prev.filter((k) => Object.hasOwn(currMap, k));
    const screens = Object.fromEntries(keys.map((k) => [k, diffPngPair(prevMap[k], currMap[k])]));
    return {
        screens,
        expected_changed: [...expected].sort(),
        unexpected_regressions: keys.filter((k) => !expected.has(k) && screens[k].changed_ratio >= regressionThreshold),
        no_effect_warnings: keys.filter((k) => expected.has(k) && screens[k].changed_ratio < noEffectThreshold),
        added_screens: curr.filter((k) => !Object.hasOwn(prevMap, k)),
        removed_screens: prev.filter((k) => !Object.hasOwn(currMap, k)),
    };
}
