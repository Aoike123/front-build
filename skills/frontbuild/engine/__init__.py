"""Deterministic evidence and scoring tools for frontbuild."""

import copy
import json
import os
import re
import tempfile
from pathlib import Path


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def _write_bytes(path, data):
    """Publish complete files, including checkpoints, in one rename."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(data)
            stream.close()
            os.replace(temporary, path)
        finally:
            if temporary.exists():
                temporary.unlink()


def write_text(path, text):
    _write_bytes(path, text.encode("utf-8"))


def write_json(path, value):
    write_text(path, json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n")


def child_path(parent, name):
    """Resolve a single directory entry, including a containment check for links."""
    parent = Path(parent).resolve()
    if not name or name in (".", "..") or any(c in name for c in "/\\:\0"):
        raise ValueError("Expected a single path component: %r" % name)
    path = parent / name
    if path.is_symlink() or path.resolve() != path:
        raise ValueError("Unexpected linked path: %s" % path)
    return path


SCREEN_ID = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]*")


def load_manifest(path, allowed_roots=None):
    """Return validated evidence with paths resolved against its manifest."""
    path = Path(path).resolve()
    data = read_json(path)
    schema = read_json(Path(__file__).resolve().parents[1] / "templates/evidence_manifest.schema.json")
    validate(data, schema)
    ids = [s["screen_id"] for s in data["screens"]]
    if len(set(ids)) != len(ids) or not all(ids):
        raise ValueError("Screen IDs must be nonempty and unique")
    roots = None if allowed_roots is None else [Path(root).resolve() for root in allowed_roots]

    def resolve(base, name):
        resolved = (base / name).resolve()
        if roots is not None and not any(root == resolved or root in resolved.parents for root in roots):
            raise ValueError("Evidence path outside allowed roots: " + str(resolved))
        return str(resolved)

    for screen in data["screens"]:
        if screen["path"] or roots is not None:
            screen["path"] = resolve(path.parent, screen["path"])
    for key in ("lifecycle_report", "motion_report", "flows_report"):
        if data.get(key):
            data[key] = resolve(path.parent, data[key])
    for key in ("filmstrips", "flow_shots"):
        if key in data:
            data[key] = [resolve(path.parent, item) for item in data[key]]
    if data.get("flows_report"):
        report = Path(data["flows_report"])
        shots = list(data.get("flow_shots", []))
        def collect(name):
            shots.append(resolve(report.parent, name))
            return name
        _map_png_refs(read_json(report), collect)
        if shots:
            data["flow_shots"] = list(dict.fromkeys(shots))
    return data


_PRUNED_PANEL_KEYS = {
    "P3": ("lifecycle_report",),
    "P4": ("motion_report", "filmstrips"),
    "P5": ("flows_report", "flow_shots"),
}


def merge_pruned_manifest(previous_manifest, partial_manifest, pruned_screens=None, pruned_panels=None):
    """Merge an incremental partial manifest with carried-forward screens and pruned probes."""
    pruned_set = set(pruned_screens or [])
    pruned_panel_set = set(pruned_panels or [])
    partial_by_id = {s["screen_id"]: dict(copy.deepcopy(s), carried_forward=False) for s in partial_manifest.get("screens", [])}
    prev_by_id = {s["screen_id"]: copy.deepcopy(s) for s in previous_manifest.get("screens", [])}

    merged_screens = []
    seen = set()
    for prev_screen in previous_manifest.get("screens", []):
        sid = prev_screen["screen_id"]
        if sid in partial_by_id:
            merged_screens.append(partial_by_id[sid])
            seen.add(sid)
        elif sid in pruned_set:
            carried = copy.deepcopy(prev_by_id[sid])
            carried["carried_forward"] = True
            merged_screens.append(carried)
            seen.add(sid)
    for partial_screen in partial_manifest.get("screens", []):
        sid = partial_screen["screen_id"]
        if sid not in seen:
            merged_screens.append(partial_by_id[sid])
            seen.add(sid)

    merged = copy.deepcopy(partial_manifest)
    merged["schema_version"] = "2.0"
    merged.setdefault("tier", previous_manifest.get("tier", "tier2"))
    merged["screens"] = merged_screens

    for panel in pruned_panel_set:
        keys = _PRUNED_PANEL_KEYS.get(panel, ())
        if not keys:
            continue
        primary = keys[0]
        if not merged.get(primary) and previous_manifest.get(primary):
            for key in keys:
                if key in previous_manifest and previous_manifest[key] is not None:
                    merged[key] = copy.deepcopy(previous_manifest[key])

    metrics = dict(merged.get("lane_metrics") or {})
    metrics["carried_forward_screens"] = sum(1 for s in merged_screens if s.get("carried_forward"))
    merged["lane_metrics"] = metrics

    schema = read_json(Path(__file__).resolve().parents[1] / "templates/evidence_manifest.schema.json")
    validate(merged, schema)
    return merged


def _map_png_refs(value, transform):
    if isinstance(value, str) and value.lower().endswith(".png"):
        return transform(value)
    if isinstance(value, list):
        return [_map_png_refs(item, transform) for item in value]
    if isinstance(value, dict):
        return {key: _map_png_refs(item, transform) for key, item in value.items()}
    return value


def copy_probe_reports(manifest, dest, staged_images, relative=False):
    """Keep nested step-shot references valid when a fixture report is moved."""
    for key in ("lifecycle_report", "motion_report", "flows_report"):
        if not manifest.get(key):
            continue
        source = Path(manifest[key])
        target = child_path(dest, key + ".json")
        def relocate(name):
            original = str((source.parent / name).resolve())
            staged = staged_images.get(original)
            return Path(staged).relative_to(dest).as_posix() if staged else original
        if key in ("motion_report", "flows_report"):
            write_json(target, _map_png_refs(read_json(source), relocate))
        elif source.resolve() != target.resolve():
            _write_bytes(target, source.read_bytes())
        manifest[key] = target.name if relative else str(target)


def validate(value, schema, location="$", root=None):
    """Validate the JSON Schema keywords used by the two bundled contracts."""
    if root is None:
        root = schema
    if "$ref" in schema:
        target = root
        for key in schema["$ref"].split("/")[1:]:
            target = target[key]
        return validate(value, target, location, root)
    kinds = {"array": list, "object": dict, "string": str, "integer": int,
             "number": (int, float), "boolean": bool, "null": type(None)}
    types = schema.get("type")
    if isinstance(types, str):
        types = [types]
    if types and not any(isinstance(value, kinds[t]) and
                         not (type(value) is bool and t in ("integer", "number"))
                         for t in types):
        raise ValueError("%s expected %s" % (location, types))
    if ("enum" in schema and value not in schema["enum"]
            or "const" in schema and value != schema["const"]):
        raise ValueError("Invalid value at " + location)
    if isinstance(value, (int, float)) and not schema.get("minimum", float("-inf")) <= value <= schema.get("maximum", float("inf")):
        raise ValueError("Out of range at " + location)
    if isinstance(value, list):
        if len(value) < schema.get("minItems", 0):
            raise ValueError("Missing items at " + location)
        for i, item in enumerate(value):
            validate(item, schema.get("items", {}), "%s[%d]" % (location, i), root)
    if isinstance(value, dict):
        missing = set(schema.get("required", [])) - value.keys()
        if missing:
            raise ValueError("%s missing %s" % (location, sorted(missing)))
        for key, item in value.items():
            sub = schema.get("properties", {}).get(key, schema.get("additionalProperties", {}))
            if sub is False:
                raise ValueError("Unexpected field %s.%s" % (location, key))
            if isinstance(sub, dict):
                validate(item, sub, location + "." + key, root)
