"""Deterministic evidence and scoring tools for frontbuild."""

import json
import os
import shutil
import tempfile
from pathlib import Path


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def write_text(path, text):
    """Publish complete files, including checkpoints, in one rename."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(text.encode("utf-8"))
            stream.close()
            os.replace(temporary, path)
        finally:
            if temporary.exists():
                temporary.unlink()


def write_json(path, value):
    write_text(path, json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n")


def child_path(parent, name):
    """Resolve a single directory entry, including a containment check for links."""
    parent = Path(parent).resolve()
    if not name or name in (".", "..") or any(c in name for c in "/\\:\0"):
        raise ValueError("Expected a single path component: %r" % name)
    path = parent / name
    if path.resolve().parent != parent or path.resolve() != path:
        raise ValueError("Unexpected linked path: %s" % path)
    return path


def load_manifest(path):
    """Return validated evidence with paths resolved against its manifest."""
    path = Path(path).resolve()
    data = read_json(path)
    schema = read_json(Path(__file__).resolve().parents[1] / "templates/evidence_manifest.schema.json")
    validate(data, schema)
    ids = [s["screen_id"] for s in data["screens"]]
    if len(set(ids)) != len(ids) or not all(ids):
        raise ValueError("Screen IDs must be nonempty and unique")
    for screen in data["screens"]:
        screen["path"] = str((path.parent / screen["path"]).resolve())
    for key in ("lifecycle_report", "motion_report", "flows_report"):
        if data.get(key):
            data[key] = str((path.parent / data[key]).resolve())
    for key in ("filmstrips", "flow_shots"):
        if key in data:
            data[key] = [str((path.parent / item).resolve()) for item in data[key]]
    if data.get("flows_report"):
        report = Path(data["flows_report"])
        shots = list(data.get("flow_shots", []))
        def collect(name):
            shots.append(str((report.parent / name).resolve()))
            return name
        _map_png_refs(read_json(report), collect)
        if shots:
            data["flow_shots"] = list(dict.fromkeys(shots))
    return data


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
        target = dest / (key + ".json")
        def relocate(name):
            original = str((source.parent / name).resolve())
            staged = staged_images.get(original)
            return Path(staged).relative_to(dest).as_posix() if staged else original
        if key in ("motion_report", "flows_report"):
            write_json(target, _map_png_refs(read_json(source), relocate))
        elif source.resolve() != target.resolve():
            shutil.copyfile(source, target)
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
