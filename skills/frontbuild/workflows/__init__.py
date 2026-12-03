"""Shared Antigravity workflow primitives and normal Python package imports."""

import ast
import asyncio
import hashlib
import importlib.machinery
import inspect
import json
import os
import re
import subprocess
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


async def run_tasks(runtime, raw, tasks, save_checkpoints=True, pending_checkpoints=None, extra_fingerprint=None):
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
            material = [prompt_key, schema, task.get("evidence_key")]
            if extra_fingerprint is not None:
                material.append(extra_fingerprint)
            if "extra_fingerprint" in task:
                material.append(task["extra_fingerprint"])
            fingerprint = hashlib.sha256(encoded(material).encode()).hexdigest()
            try:
                cached = load_checkpoint(raw, name)
                if isinstance(cached, dict) and cached.get("fingerprint") == fingerprint and "result" in cached:
                    check_result(cached["result"])
                    if "check_checkpoint" not in task or task["check_checkpoint"](cached):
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
                checkpoint = {"fingerprint": fingerprint, "result": result}
                if save_checkpoints:
                    save_checkpoint(raw, name, checkpoint)
                elif pending_checkpoints is not None:
                    pending_checkpoints[name] = checkpoint
                return result, None
        except Exception as exc:
            return None, "%s: %s" % (name, exc)

    outcomes = await runtime["parallel"](tasks, attempt) if tasks else []
    failures = [error for _, error in outcomes if error]
    if failures:
        raise RuntimeError("\n".join(failures))
    return [value for value, _ in outcomes]


async def _terminate_process_tree(process):
    if process.returncode is not None:
        return
    if os.name == "nt":
        subprocess.run(["taskkill", "/pid", str(process.pid), "/f", "/t"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    else:
        import signal
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except OSError:
            process.terminate()
    try:
        await asyncio.wait_for(process.wait(), timeout=2.0)
    except asyncio.TimeoutError:
        if os.name != "nt":
            import signal
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except OSError:
                process.kill()
        else:
            process.kill()
        await process.wait()


async def _run_single_command(runtime, command, root):
    if "run_shell" in runtime:
        result = runtime["run_shell"](command, root)
        return await result if inspect.isawaitable(result) else result
    options = dict(cwd=str(root), stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    if os.name != "nt":
        options["start_new_session"] = True
    if isinstance(command, (list, tuple)):
        process = await asyncio.create_subprocess_exec(*command, **options)
    else:
        process = await asyncio.create_subprocess_shell(command, **options)
    try:
        stdout, stderr = await process.communicate()
    except BaseException:
        await _terminate_process_tree(process)
        raise
    if process.returncode:
        raise RuntimeError("Command failed (%d): %s\n%s\n%s" % (
            process.returncode, command, stdout.decode(errors="replace"), stderr.decode(errors="replace")))


async def run_commands(runtime, commands, root):
    for command in commands:
        await _run_single_command(runtime, command, root)


async def run_command_lanes(runtime, parallel_cmds, serial_cmds, root, max_concurrency=4):
    """Run independent Lane A commands concurrently, then exclusive Lane B commands sequentially."""
    if parallel_cmds:
        if not isinstance(max_concurrency, int) or max_concurrency < 1:
            raise ValueError("max_concurrency must be a positive integer")
        semaphore = asyncio.Semaphore(min(4, max_concurrency))
        async def _attempt(cmd):
            try:
                async with semaphore:
                    await _run_single_command(runtime, cmd, root)
                return None
            except Exception as exc:
                return "%s: %s" % (cmd, exc)
        errors = [err for err in await runtime["parallel"](parallel_cmds, _attempt) if err]
        if errors:
            raise RuntimeError("\n".join(errors))
    if serial_cmds:
        await run_commands(runtime, serial_cmds, root)
