"""Measure a site scorer on sites whose role a READY plan proved (train split only).

MUST_CHANGE candidates are "yes"; DO_NOT_TOUCH candidates and residue DO_NOT_TOUCH rows are "no".
Usage: python calibrate.py <run dir> <work dir> <scorer.py> [--bins 10]
"""
from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
from pathlib import Path


def load_scorer(path: str):
    spec = importlib.util.spec_from_file_location("scorer", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def line_text(repo: Path, path: str, line: int) -> str:
    try:
        return (repo / path).read_text(encoding="utf-8", errors="replace").split("\n")[line - 1].rstrip("\r")
    except (OSError, IndexError):
        return ""


def sites(run: Path, work: Path):
    for preview in sorted((run / "raw" / "train").glob("*/*-preview.json")):
        text = preview.read_text(encoding="utf-8", errors="replace")
        try:
            plan = json.loads(text[text.index("{"):])
        except (ValueError, json.JSONDecodeError):
            continue
        if plan.get("status") != "READY":
            continue
        repo_name, op = preview.parent.name, preview.name.removesuffix("-preview.json")
        intent = json.loads((preview.parent / f"{op}-intent.json").read_text(encoding="utf-8"))
        old = intent["target"]["symbolName"].split(".")[-1].split("::")[-1]
        repo = work / "repos" / repo_name
        for row in plan.get("candidates") or []:
            role = row.get("role")
            location = row.get("sourceLocation") or {}
            if role not in {"MUST_CHANGE", "DO_NOT_TOUCH"} or not location.get("line1Based"):
                continue
            yield role == "MUST_CHANGE", "provider", {
                "candidateId": f"{repo_name}/{op}/{row['candidateId']}", "path": row.get("path"), "line": location["line1Based"],
                "column": location.get("column1Based") or 1, "spelling": old, "reason": row.get("reason"),
                "lineText": line_text(repo, row.get("path"), location["line1Based"]), "operation": intent["operation"], "oldName": old}
        for index, row in enumerate((plan.get("residue") or {}).get("doNotTouch") or []):
            text_line = row.get("text") or line_text(repo, row["path"], row["line1Based"])
            yield False, "residue", {
                "candidateId": f"{repo_name}/{op}/residue{index}", "path": row["path"], "line": row["line1Based"],
                "column": (text_line.find(old) + 1) or 1, "spelling": old, "reason": row.get("reason"),
                "lineText": text_line, "operation": intent["operation"], "oldName": old}


def main() -> None:
    run, work, scorer_path = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
    bins = int(sys.argv[sys.argv.index("--bins") + 1]) if "--bins" in sys.argv else 10
    rows = list(sites(run, work))
    scorer = load_scorer(scorer_path)
    answers = scorer.score([site for _truth, _source, site in rows])
    scored = [(truth, source, answers[site["candidateId"]]["probabilities"]["yes"]) for truth, source, site in rows]
    n = len(scored)
    positives = sum(truth for truth, _s, _p in scored)
    correct = sum((p >= 0.5) == truth for truth, _s, p in scored)
    brier = sum((p - truth) ** 2 for truth, _s, p in scored) / n
    base_rate = positives / n
    report = {"scorer": getattr(scorer, "NAME", scorer_path), "sites": n, "mustChange": positives, "doNotTouch": n - positives,
              "accuracy": round(correct / n, 4), "majorityBaselineAccuracy": round(max(base_rate, 1 - base_rate), 4),
              "brier": round(brier, 4), "brierOfConstantBaseRate": round(base_rate * (1 - base_rate), 4), "bySource": {}, "calibration": []}
    for source in sorted({s for _t, s, _p in scored}):
        part = [(t, p) for t, s, p in scored if s == source]
        report["bySource"][source] = {"sites": len(part), "accuracy": round(sum((p >= 0.5) == t for t, p in part) / len(part), 4)}
    for b in range(bins):
        low, high = b / bins, (b + 1) / bins
        part = [(t, p) for t, _s, p in scored if low <= p < high or (b == bins - 1 and p == 1.0)]
        if part:
            report["calibration"].append({"bin": f"{low:.1f}-{high:.1f}", "sites": len(part),
                                          "meanPredictedYes": round(sum(p for _t, p in part) / len(part), 3),
                                          "observedYes": round(sum(t for t, _p in part) / len(part), 3)})
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
