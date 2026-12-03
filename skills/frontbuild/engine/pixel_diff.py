"""Decode 8-bit PNG screenshots and compare their RGB channels (alpha discarded)."""

import hashlib
import os
import struct
import zlib
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


SIGNATURE = b"\x89PNG\r\n\x1a\n"
CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}


def _unfilter(row, previous, stride, method):
    if method == 0:
        return
    if method == 2:
        row[:] = bytes((a + b) & 255 for a, b in zip(row, previous))
        return
    if method not in (1, 3, 4):
        raise ValueError("Unknown PNG scanline filter")
    for i in range(len(row)):
        left = row[i - stride] if i >= stride else 0
        if method == 1:
            prediction = left
        elif method == 3:
            prediction = (left + previous[i]) // 2
        else:
            up = previous[i]
            corner = previous[i - stride] if i >= stride else 0
            a, b, c = abs(up - corner), abs(left - corner), abs(left + up - 2 * corner)
            prediction = left if a <= b and a <= c else up if b <= c else corner
        row[i] = (row[i] + prediction) & 255


def _read_png_dimensions(data):
    if len(data) < 24 or not data.startswith(SIGNATURE):
        raise ValueError("Invalid PNG signature")
    length, tag = struct.unpack_from(">I4s", data, 8)
    if length != 13 or tag != b"IHDR":
        raise ValueError("Missing PNG header")
    width, height = struct.unpack_from(">II", data, 16)
    if not (0 < width <= 0x7fffffff and 0 < height <= 0x7fffffff):
        raise ValueError("Unsupported PNG dimensions")
    return [width, height]


def decode_png(path, data=None):
    if data is None:
        data = Path(path).read_bytes()
    if not data.startswith(SIGNATURE):
        raise ValueError("Invalid PNG signature")
    offset = len(SIGNATURE)
    header = palette = None
    compressed = bytearray()
    seen_data = closed_data = False
    while offset + 12 <= len(data):
        length, tag = struct.unpack_from(">I4s", data, offset)
        if not tag.isalpha() or tag[2] & 32 or length > 0x7fffffff:
            raise ValueError("Invalid PNG chunk type or length")
        end = offset + 8 + length
        if end + 4 > len(data):
            raise ValueError("Truncated PNG chunk")
        payload = data[offset + 8:end]
        if zlib.crc32(payload, zlib.crc32(tag)) != struct.unpack_from(">I", data, end)[0]:
            raise ValueError("Bad PNG chunk checksum")
        offset = end + 4
        if not header and tag != b"IHDR":
            raise ValueError("Missing PNG header")
        if seen_data and tag != b"IDAT":
            closed_data = True
        if tag == b"IHDR":
            if header or length != 13:
                raise ValueError("Invalid IHDR")
            header = struct.unpack(">IIBBBBB", payload)
            width, height, depth, color, comp, filt, interlace = header
            if (not 0 < width <= 0x7fffffff or not 0 < height <= 0x7fffffff
                    or depth != 8 or color not in CHANNELS or any((comp, filt, interlace))):
                raise ValueError("Unsupported PNG header")
        elif tag == b"PLTE":
            if palette or seen_data or color in (0, 4) or not 0 < length <= 768 or length % 3:
                raise ValueError("Invalid PNG palette")
            palette = [payload[i:i + 3] for i in range(0, length, 3)]
        elif tag == b"IDAT":
            if closed_data or (color == 3 and not palette):
                raise ValueError("Invalid IDAT sequence")
            seen_data = True
            compressed.extend(payload)
        elif tag == b"IEND":
            if length or not seen_data or offset != len(data):
                raise ValueError("Invalid PNG end")
            break
        elif not tag[0] & 32:
            raise ValueError("Unknown critical PNG chunk")
    else:
        raise ValueError("Missing PNG end")

    stride = CHANNELS[color]
    pitch = width * stride
    expected = (pitch + 1) * height
    decoder = zlib.decompressobj()
    try:
        raw = decoder.decompress(compressed, expected + 1)
    except (OverflowError, zlib.error) as exc:
        raise ValueError("Invalid PNG stream") from exc
    if len(raw) != expected or not decoder.eof or decoder.unused_data:
        raise ValueError("Incorrect PNG scanline data")
    previous = bytearray(pitch)
    rgb = bytearray()
    for start in range(0, expected, pitch + 1):
        row = bytearray(raw[start + 1:start + 1 + pitch])
        _unfilter(row, previous, stride, raw[start])
        if color == 2:
            rgb.extend(row)
        elif color == 6:
            packed = bytearray(3 * width)
            for i in range(3):
                packed[i::3] = row[i::4]
            rgb.extend(packed)
        elif color == 3:
            try:
                rgb.extend(b"".join(palette[index] for index in row))
            except IndexError as exc:
                raise ValueError("Invalid palette index") from exc
        else:
            gray = row[::stride]
            packed = bytearray(3 * width)
            packed[::3] = packed[1::3] = packed[2::3] = gray
            rgb.extend(packed)
        previous = row
    return {"width": width, "height": height, "color_type": color, "bit_depth": depth, "rgb": bytes(rgb)}


def _inspect_png_sanity(path, blank_variance_threshold):
    try:
        raw_bytes = path.read_bytes()
        rgb = decode_png(path, data=raw_bytes)["rgb"]
        digest = hashlib.sha256(raw_bytes).hexdigest()
    except FileNotFoundError:
        return ("missing", str(path), None)
    except (ValueError, OSError):
        return ("corrupt", str(path), None)
    variances = []
    for channel in range(3):
        values = rgb[channel::3]
        mean = sum(values) / len(values)
        variances.append(sum(x * x for x in values) / len(values) - mean ** 2)
    if max(variances) < blank_variance_threshold:
        return ("blank", str(path), digest)
    return ("ok", str(path), digest)


def check_png_sanity(paths, blank_variance_threshold=2.0):
    missing, corrupt, blank = [], [], []
    hashes = defaultdict(list)
    path_list = [Path(p) for p in paths]
    if len(path_list) >= 4:
        workers = min(4, os.cpu_count() or 2)
        with ThreadPoolExecutor(max_workers=workers) as pool:
            outcomes = list(pool.map(lambda p: _inspect_png_sanity(p, blank_variance_threshold), path_list))
    else:
        outcomes = [_inspect_png_sanity(p, blank_variance_threshold) for p in path_list]
    for status, item_path, digest in outcomes:
        if status == "missing":
            missing.append(item_path)
        elif status == "corrupt":
            corrupt.append(item_path)
        else:
            hashes[digest].append(item_path)
            if status == "blank":
                blank.append(item_path)
    duplicates = [group for group in hashes.values() if len(group) > 1]
    return {"ok": not any((missing, corrupt, blank, duplicates)), "missing": missing,
            "corrupt": corrupt, "blank": blank, "duplicate_groups": duplicates}


def diff_png_pair(prev_path, curr_path, channel_tolerance=4):
    if not 0 <= channel_tolerance <= 255:
        raise ValueError("channel_tolerance must be between 0 and 255")
    prev_bytes = Path(prev_path).read_bytes()
    curr_bytes = Path(curr_path).read_bytes()
    if prev_bytes == curr_bytes:
        size = _read_png_dimensions(prev_bytes)
        return {"same_dimensions": True, "changed_ratio": 0.0, "mean_abs_delta": 0.0,
                "prev_size": size, "curr_size": size}
    prev, curr = decode_png(prev_path, data=prev_bytes), decode_png(curr_path, data=curr_bytes)
    psize, csize = ([item["width"], item["height"]] for item in (prev, curr))
    ratio, mean = 1.0, 0.0
    if psize == csize:
        a, b = prev["rgb"], curr["rgb"]
        changed = total = 0
        if a != b:
            for i in range(0, len(a), 3):
                r, g, blue = abs(a[i]-b[i]), abs(a[i+1]-b[i+1]), abs(a[i+2]-b[i+2])
                total += r + g + blue
                changed += max(r, g, blue) > channel_tolerance
        ratio, mean = changed / (len(a) // 3), total / len(a)
    return {"same_dimensions": psize == csize, "changed_ratio": ratio, "mean_abs_delta": mean,
            "prev_size": psize, "curr_size": csize}


def compare_rounds(prev_map, curr_map, expected_changed=None, regression_threshold=0.002,
                   no_effect_threshold=0.0001):
    expected = set(expected_changed or [])
    shared_keys = sorted(prev_map.keys() & curr_map.keys())
    if len(shared_keys) >= 4:
        workers = min(4, os.cpu_count() or 2)
        with ThreadPoolExecutor(max_workers=workers) as pool:
            diffs = list(pool.map(lambda k: diff_png_pair(prev_map[k], curr_map[k]), shared_keys))
        screens = dict(zip(shared_keys, diffs))
    else:
        screens = {key: diff_png_pair(prev_map[key], curr_map[key]) for key in shared_keys}
    return {"screens": screens, "expected_changed": sorted(expected),
            "unexpected_regressions": [k for k, v in screens.items() if k not in expected and v["changed_ratio"] >= regression_threshold],
            "no_effect_warnings": [k for k, v in screens.items() if k in expected and v["changed_ratio"] < no_effect_threshold],
            "added_screens": sorted(curr_map.keys() - prev_map.keys()),
            "removed_screens": sorted(prev_map.keys() - curr_map.keys())}
