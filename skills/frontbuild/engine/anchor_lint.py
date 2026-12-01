"""Aesthetic charter checks and the allowlist at the blind review boundary."""

import re


PATH = re.compile(
    r"(?:[a-z]:[\\/]|/(?:Users|home)/|(?:[\w.-]+[/\\])*(?:src|nodes|components)[/\\])"
    r"[^\s,;()\x60]*|(?:[\w@.+-]+[/\\])*[\w.-]*\.(?:tsx?|jsx?|vue|svelte|s?css)\b"
    r"(?::\d+(?:-\d+)?)?|(?:[\w.-]+[/\\])*[\w.-]+\.\w+:\d+(?:-\d+)?", re.I)
SELECTOR = re.compile(r"(?<![\w.])\.[a-z_][\w-]*|--[a-z]+-[\w-]+|"
                      r"#(?!(?:[a-f0-9]{3,4}|[a-f0-9]{6}|[a-f0-9]{8})\b)[a-z_][\w-]*", re.I)
GOAL = re.compile(
    r"(?:target[_ -]?score|stop[_ -]?gate|目标分|停线|历史均分|上轮)"
    r"(?:\s*[:=≥>]*\s*\d+(?:\.\d+)?)?|(?:>=|≥)\s*9\.5(?:0+)?\b|"
    r"\b(?:score\s*(?:goal|target)|target|aim for|goal)\s*[:=≥>]*\s*\d+(?:\.\d+)?(?:/10)?|"
    r"(?<!\d)9\.50\b|\bround\s*\d+\b|\bR\d+\b(?:\s*[:=]?\s*\d+(?:\.\d+)?)?", re.I)
CHECKS = (("source path", PATH), ("CSS selector or token", SELECTOR), ("score or round", GOAL))
VISUAL_FIELDS = ("screen_id", "screen_ids", "mapped_screens", "zone", "summary",
                 "visual_evidence", "notes", "status", "severity", "rule_tag")
INLINE_PATH = re.compile(r"(?:[\w@.+-]+[/\\])+[\w.-]+\.\w+(?::\d+)?")
BLIND_WORDS = re.compile(r"\b(?:round|file_line|fix_hint|source_paths|target_score|round_index|"
                         r"history_scores|user_prompt|origin_path)\b", re.I)


def lint_style_anchor(text, path=None):
    lines = text.splitlines()
    errors = ["Line %d: %s" % (n, label) for n, line in enumerate(lines, 1)
              for label, pattern in CHECKS if pattern.search(line)]
    warnings = []
    nonempty = sum(bool(line.strip()) for line in lines)
    if not nonempty:
        warnings.append("Empty anchor")
    elif nonempty < 10:
        warnings.append("Fewer than 10 non-empty lines")
    if len(lines) > 160:
        warnings.append("More than 160 lines")
    return {"ok": not errors, "errors": errors, "warnings": warnings,
            "line_count": len(lines), "path": path}


def scrub_visual_text(value):
    for pattern in (PATH, INLINE_PATH, SELECTOR, GOAL, BLIND_WORDS):
        value = pattern.sub("", value)
    return " ".join(value.split())


def sanitize_facts_for_blind_p1(defects, probe_summaries=None):
    facts = []
    for record in list(defects) + list(probe_summaries or []):
        fact = {}
        for key in VISUAL_FIELDS:
            value = record.get(key)
            if isinstance(value, str):
                fact[key] = scrub_visual_text(value)
            elif isinstance(value, list):
                fact[key] = [scrub_visual_text(s) for s in value if isinstance(s, str)]
        if fact:
            facts.append(fact)
    return facts
