"""Shared Antigravity workflow primitives and normal Python package imports."""

import ast
import hashlib
import importlib.machinery
import inspect
import json
import re
import sys
from pathlib import Path

SKILL_ROOT = Path(__file__).resolve().parent.parent
if str(SKILL_ROOT) not in sys.path:
    sys.path.insert(0, str(SKILL_ROOT))

from engine import child_path, read_json, validate, write_json


class _WorkflowLoader(importlib.machinery.SourceFileLoader):
    """Use the host's compile flag for scripts imported from this directory."""
    def exec_module(self, module):
        filename = self.get_filename(module.__name__)
        code = compile(self.get_data(filename), filename, "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
        body = eval(code, vars(module))
        if inspect.iscoroutine(body):
            try:
                body.send(None)  # The guarded host entry is skipped on normal imports.
            except StopIteration:
                return
            finally:
                body.close()
            raise ImportError("Workflow suspended during import: " + filename)


sys.path_importer_cache[__path__[0]] = importlib.machinery.FileFinder(
    __path__[0], (_WorkflowLoader, importlib.machinery.SOURCE_SUFFIXES))


def load_checkpoint(raw_dir, task):
    path = child_path(raw_dir, task + ".json")
    return read_json(path) if path.is_file() else None


def save_checkpoint(raw_dir, task, value):
    write_json(child_path(raw_dir, task + ".json"), value)


def encoded(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def inline_schema(node, root, seen=()):
    """Recursively expand local JSON Pointer $ref nodes for hosts without $ref support."""
    if isinstance(node, list):
        return [inline_schema(item, root, seen) for item in node]
    if not isinstance(node, dict):
        return node
    if "$ref" in node:
        ref = node["$ref"]
        if not isinstance(ref, str) or not ref.startswith("#/"):
            raise ValueError("Unsupported $ref: " + str(ref))
        if ref in seen:
            raise ValueError("Circular $ref: " + ref)
        target = root
        for part in ref[2:].split("/"):
            target = target[part.replace("~1", "/").replace("~0", "~")]
        expanded = inline_schema(target, root, seen + (ref,))
        extras = {k: inline_schema(v, root, seen) for k, v in node.items() if k != "$ref"}
        if extras and isinstance(expanded, dict):
            return dict(expanded, **extras)
        return expanded
    return {k: inline_schema(v, root, seen) for k, v in node.items() if k not in ("definitions", "$defs")}


def resolve_panel_schema(schemas, panel_name):
    return inline_schema(schemas["panels"][panel_name], schemas)


def round_dir(config):
    number = int(config["round_index"])
    if number < 1:
        raise ValueError("round_index must be positive")
    return Path(config["change_dir"]).resolve() / "rounds" / ("r%d" % number)


async def run_tasks(runtime, raw, tasks):
    """Wait for every sibling before surfacing failures; reuse only matching evidence."""
    schemas = read_json(SKILL_ROOT / "roles/schemas.json")

    async def attempt(task):
        name = task["name"]
        try:
            schema = resolve_panel_schema(schemas, task["schema"])
            def check_result(value):
                validate(value, schema)
                if task.get("check"):
                    task["check"](value)
                if "rubrics_loaded" in schema["properties"]:
                    from engine.report_gen import RUBRICS
                    loaded = {Path(p.replace("\\", "/")).stem for p in value["rubrics_loaded"]}
                    missing = [p for p in RUBRICS[name[:2]] if Path(p).stem not in loaded]
                    if missing:
                        raise ValueError("Missing rubric receipts: " + ", ".join(missing))
            prompt_key = task["prompt"]
            if task.get("neutral_dir"):
                prompt_key = prompt_key.replace(Path(task["neutral_dir"]).as_posix(), "<visual-evidence>")
            fingerprint = hashlib.sha256(encoded([prompt_key, schema, task.get("evidence_key")]).encode()).hexdigest()
            try:
                cached = load_checkpoint(raw, name)
                if isinstance(cached, dict) and cached.get("fingerprint") == fingerprint and "result" in cached:
                    check_result(cached["result"])
                    return cached["result"], None
            except (KeyError, ValueError):
                pass  # An incomplete or obsolete checkpoint is recomputed.
            for trial in range(2):
                try:
                    result = await runtime["agent"](task["prompt"], schema=schema, role=name,
                                                    type_name=task.get("type_name", "research"))
                    check_result(result)
                except Exception as exc:
                    if getattr(exc, "denied", False) or trial == 1:
                        raise
                    continue
                save_checkpoint(raw, name, {"fingerprint": fingerprint, "result": result})
                return result, None
        except Exception as exc:
            return None, "%s: %s" % (name, exc)

    outcomes = await runtime["parallel"](tasks, attempt) if tasks else []
    failures = [error for _, error in outcomes if error]
    if failures:
        raise RuntimeError("\n".join(failures))
    return [value for value, _ in outcomes]


async def _run_single_command(runtime, command, root):
    result = await runtime["call_tool"]("run_command", CommandLine=command, Cwd=str(root),
                                        WaitMsBeforeAsync=10000)
    background = re.search(r"(?im)^(?:Background )?Command ID:\s*([\w-]+)", str(result))
    while True:
        # Ignore terminal output when interpreting the tool's status envelope.
        status = re.split(r"(?im)^(?:Output(?: snapshot)?|Stdout|Stderr):", str(result))[0]
        code = re.search(r"(?:exit code|exited with code)[:\s]+(-?\d+)", status, re.I)
        if code and int(code.group(1)) == 0:
            break
        if code or re.search(r"\b(?:failed|error|cancell?ed)\b", status, re.I):
            raise RuntimeError("Command failed: %s\n%s" % (command, result))
        if re.search(r"completed successfully|\bstatus:\s*(?:done|success)\b", status, re.I):
            break
        if not background or not re.search(r"command id:|running|pending|in.progress", status, re.I):
            raise RuntimeError("Unrecognized command result: " + str(result))
        result = await runtime["call_tool"]("command_status", CommandId=background.group(1),
                                            WaitDurationSeconds=10, OutputCharacterCount=2000)


async def run_commands(runtime, commands, root):
    for command in commands:
        await _run_single_command(runtime, command, root)


async def run_command_lanes(runtime, parallel_cmds, serial_cmds, root):
    """Run independent Lane A commands concurrently, then exclusive Lane B commands sequentially."""
    if parallel_cmds:
        async def _attempt(cmd):
            try:
                await _run_single_command(runtime, cmd, root)
                return None
            except Exception as exc:
                return "%s: %s" % (cmd, exc)
        errors = [err for err in await runtime["parallel"](parallel_cmds, _attempt) if err]
        if errors:
            raise RuntimeError("\n".join(errors))
    if serial_cmds:
        await run_commands(runtime, serial_cmds, root)
