from __future__ import annotations

"""Advisory hints for UNKNOWN sites. A hint is output only: never a role, a plan input, or readiness.

Data shapes
-----------
Site (one per UNKNOWN candidate, the scorer's input)::

    {"candidateId", "question": "Must this site change?", "operation", "path", "line", "column",
     "spelling", "reason", "lineText", "context": [{"line", "text"}, ...], "oldName"?, "newName"?}

Answer (the yes/no choice shape, one per candidateId)::

    {"type": "choice", "choice": "yes" | "no", "confidence": 0..1,
     "probabilities": {"yes": p, "no": 1 - p}, "scorer": "<name>"}

A scorer is a Python file named by AKASHA_SITE_SCORER that exposes ``score(sites) -> {candidateId: answer}``.
It runs in a child process with a time limit (AKASHA_SITE_SCORER_TIMEOUT_SECONDS, default 60). A scorer that
raises, times out, or returns a malformed answer yields ``suggestion: None`` plus a diagnostic; it never
fails preview.
"""

import json
import math
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

QUESTION = "Must this site change?"
CONTEXT_LINES = 2
SCORER_ENV = "AKASHA_SITE_SCORER"
TIMEOUT_ENV = "AKASHA_SITE_SCORER_TIMEOUT_SECONDS"

# Runs in the child: stdlib only, loads the scorer by path, prints {"name", "answers"}.
_RUNNER = r"""
import importlib.util, json, os, sys
path = sys.argv[1]
sys.path.insert(0, os.path.dirname(os.path.abspath(path)))
spec = importlib.util.spec_from_file_location("akasha_site_scorer_plugin", path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
sites = json.loads(sys.stdin.read())
answers = module.score(sites)
name = getattr(module, "NAME", None)
sys.stdout.write("\n" + json.dumps({"name": name if isinstance(name, str) else None, "answers": answers}))
"""


def _context(lines: list[str], line: int) -> list[dict[str, Any]]:
    first, last = max(1, line - CONTEXT_LINES), min(len(lines), line + CONTEXT_LINES)
    return [{"line": number, "text": lines[number - 1]} for number in range(first, last + 1)]


def build_sites(repo: Path, plan: dict[str, Any], rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """One site per UNKNOWN evidence row, read from the frozen plan and the preview-time tree."""
    intent = plan.get("intent") or {}
    old = (intent.get("operationDetails") or {}).get("oldName")
    new = intent.get("newName")
    texts: dict[str, list[str]] = {}
    sites = []
    for row in rows:
        location = row.get("sourceLocation") or {}
        path, line = str(row.get("path") or ""), location.get("line1Based")
        if path not in texts:
            try:
                texts[path] = (repo / path).read_text(encoding="utf-8", errors="replace").splitlines()
            except OSError:
                texts[path] = []
        lines = texts[path]
        line_text = lines[line - 1] if isinstance(line, int) and 0 < line <= len(lines) else None
        sites.append({
            "candidateId": row["candidateId"], "question": QUESTION, "operation": plan.get("operation"),
            "path": path, "line": line, "column": location.get("column1Based"),
            "spelling": old if isinstance(old, str) else None, "reason": row.get("reason"),
            "lineText": line_text, "context": _context(lines, line) if line_text is not None else [],
            **({"oldName": old} if isinstance(old, str) else {}), **({"newName": new} if isinstance(new, str) else {}),
        })
    return sites


def _probability(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not 0 <= value <= 1:
        return None
    return float(value)


def validate_answer(answer: Any, default_name: str) -> dict[str, Any] | None:
    if not isinstance(answer, dict) or answer.get("type") != "choice" or answer.get("choice") not in {"yes", "no"}:
        return None
    confidence = _probability(answer.get("confidence"))
    probabilities = answer.get("probabilities")
    if confidence is None or not isinstance(probabilities, dict) or set(probabilities) != {"yes", "no"}:
        return None
    yes, no = _probability(probabilities["yes"]), _probability(probabilities["no"])
    if yes is None or no is None or abs(yes + no - 1) > 1e-6:
        return None
    name = answer.get("scorer", default_name)
    if not isinstance(name, str) or not name.strip() or len(name) > 120:
        return None
    return {"type": "choice", "choice": answer["choice"], "confidence": confidence,
            "probabilities": {"yes": yes, "no": no}, "scorer": name}


def _diagnostic(code: str, message: str, candidate_id: str | None = None) -> dict[str, Any]:
    return {"code": code, "message": message[:300], "candidateId": candidate_id}


def score_sites(sites: list[dict[str, Any]], env: dict[str, str] | None = None) -> tuple[dict[str, dict[str, Any] | None], dict[str, Any]]:
    """Return ({candidateId: answer or None}, scorer report). Never raises."""
    env = dict(os.environ if env is None else env)
    configured = env.get(SCORER_ENV) or ""
    answers: dict[str, dict[str, Any] | None] = {site["candidateId"]: None for site in sites}
    report: dict[str, Any] = {"configured": bool(configured), "name": None, "diagnostics": []}
    if not configured or not sites:
        return answers, report
    path = Path(configured)
    default_name = path.stem
    report["name"] = default_name
    if not path.is_file():
        report["diagnostics"].append(_diagnostic("SITE_SCORER_NOT_FOUND", "AKASHA_SITE_SCORER does not name a file."))
        return answers, report
    try:
        timeout = float(env.get(TIMEOUT_ENV) or 60)
    except ValueError:
        timeout = 60.0
    try:
        process = subprocess.run([sys.executable, "-B", "-c", _RUNNER, str(path.resolve())], cwd=path.resolve().parent,
                                 input=json.dumps(sites), capture_output=True, text=True, encoding="utf-8", errors="replace",
                                 timeout=timeout, env={**env, "PYTHONDONTWRITEBYTECODE": "1"})
    except subprocess.TimeoutExpired:
        report["diagnostics"].append(_diagnostic("SITE_SCORER_TIMED_OUT", f"The scorer did not answer within {timeout:g} seconds."))
        return answers, report
    except OSError as error:
        report["diagnostics"].append(_diagnostic("SITE_SCORER_FAILED", f"The scorer could not start: {type(error).__name__}."))
        return answers, report
    if process.returncode:
        last = (process.stderr.strip().splitlines() or ["no error text"])[-1]
        report["diagnostics"].append(_diagnostic("SITE_SCORER_RAISED", last))
        return answers, report
    try:
        output = json.loads(process.stdout.rsplit("\n", 1)[-1])
    except (json.JSONDecodeError, IndexError):
        report["diagnostics"].append(_diagnostic("SITE_SCORER_MALFORMED_OUTPUT", "The scorer output is not JSON."))
        return answers, report
    returned = output.get("answers") if isinstance(output, dict) else None
    if isinstance(output, dict) and isinstance(output.get("name"), str) and output["name"].strip():
        default_name = report["name"] = output["name"][:120]
    if not isinstance(returned, dict):
        report["diagnostics"].append(_diagnostic("SITE_SCORER_MALFORMED_OUTPUT", "score(sites) must return {candidateId: answer}."))
        return answers, report
    for candidate_id in answers:
        if candidate_id not in returned:
            report["diagnostics"].append(_diagnostic("SITE_SCORER_NO_ANSWER", "The scorer gave no answer for this site.", candidate_id))
            continue
        answers[candidate_id] = validate_answer(returned[candidate_id], default_name)
        if answers[candidate_id] is None:
            report["diagnostics"].append(_diagnostic("SITE_SCORER_MALFORMED_ANSWER", "The answer is not a valid yes/no choice.", candidate_id))
    return answers, report


def suggest(repo: Path, plan: dict[str, Any], rows: list[dict[str, Any]]) -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
    """Site input and advisory answer per UNKNOWN row, keyed by candidateId."""
    sites = build_sites(repo, plan, rows)
    answers, report = score_sites(sites)
    by_id = {site["candidateId"]: site for site in sites}
    return {key: {"site": by_id[key], "suggestion": answers[key]} for key in by_id}, report


__all__ = ["QUESTION", "build_sites", "score_sites", "suggest", "validate_answer"]
