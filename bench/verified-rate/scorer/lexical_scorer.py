"""A local site scorer for AKASHA_SITE_SCORER. It reads only the site's own line, never runs code, calls no service.

It answers "must this site change?" in the yes/no choice shape. It is a measured heuristic for hints, not evidence:
Akasha never lets a suggestion change a role or unblock execution.
"""
from __future__ import annotations

import math
import re

NAME = "lexical-v1"
TEST_PATH = re.compile(r"(^|/)(tests?|testing|__tests__|benches|examples)/|(^|/)test_[^/]*\.py$|\.(test|spec)\.[cm]?[jt]sx?$")
DOC_PATH = re.compile(r"\.(md|rst|txt|adoc)$|(^|/)(docs?|changelog|changes)", re.I)


def _features(site: dict) -> dict[str, float]:
    text = str(site.get("lineText") or "")
    name = str(site.get("spelling") or site.get("oldName") or "")
    column = max(int(site.get("column") or 1) - 1, 0)
    before, after = text[:column], text[column + len(name):]
    stripped = text.lstrip()
    in_string = sum(before.count(q) for q in "\"'`") % 2 == 1
    return {
        "call": 1.0 if re.match(r"\s*\(", after) else 0.0,
        "attribute": 1.0 if before.rstrip().endswith(".") else 0.0,
        "import": 1.0 if re.match(r"(from\s+\S+\s+)?import\b|use\s|export\s*\{|import\s*\{", stripped) else 0.0,
        "comment": 1.0 if re.match(r"(#|//|/\*|\*)", stripped) else 0.0,
        "doctest": 1.0 if re.match(r"(>>>|\.\.\.\s|///|//!)", stripped) else 0.0,
        "string": 1.0 if in_string else 0.0,
        "doc_file": 1.0 if DOC_PATH.search(str(site.get("path") or "")) else 0.0,
        "test_file": 1.0 if TEST_PATH.search(str(site.get("path") or "")) else 0.0,
        "definition": 1.0 if re.search(r"\b(def|class|fn|function|struct|enum|trait|interface|type|const|let)\s+$", before) else 0.0,
    }


WEIGHTS = {"bias": 0.6, "call": 1.2, "attribute": 0.3, "import": 1.5, "comment": -2.5, "doctest": 0.4,
           "string": -2.0, "doc_file": -3.0, "test_file": 0.2, "definition": 1.5}


def _answer(site: dict) -> dict:
    features = _features(site)
    z = WEIGHTS["bias"] + sum(WEIGHTS[key] * value for key, value in features.items())
    yes = round(1 / (1 + math.exp(-z)), 6)
    choice = "yes" if yes >= 0.5 else "no"
    return {"type": "choice", "choice": choice, "confidence": round(max(yes, 1 - yes), 6),
            "probabilities": {"yes": yes, "no": round(1 - yes, 6)}, "scorer": NAME}


def score(sites: list[dict]) -> dict[str, dict]:
    return {str(site["candidateId"]): _answer(site) for site in sites}
