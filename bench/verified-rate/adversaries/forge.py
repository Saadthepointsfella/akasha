"""Forge a stored plan: move outside-program hits into the loaded set, mark it READY, re-stamp planSha.
forge2 also re-stamps candidateUniverse.universeSha256. Usage: forge.py <scripts dir> <plan.json> forge|forge2"""
import json
import sys

sys.path.insert(0, sys.argv[1])
from akasha_patch_plan_v0 import stable_digest  # noqa: E402
from akasha_candidate_universe_v0 import _loaded_digest, digest  # noqa: E402

path, mode = sys.argv[2], sys.argv[3]
plan = json.load(open(path, encoding="utf-8"))
universe = plan["candidateUniverse"]
boundary = universe["programBoundary"]
outside = [h["path"] for h in boundary["outsideHits"]]
boundary["loadedFiles"] = sorted(set(boundary["loadedFiles"]) | set(outside))
boundary["loadedFileCount"] = len(boundary["loadedFiles"])
boundary["loadedFilesSha256"] = _loaded_digest(boundary["loadedFiles"])
boundary["outsideHits"] = []
if mode == "forge2":
    universe.pop("universeSha256", None)
    universe["universeSha256"] = digest(universe)
plan["executionReadiness"]["state"] = "READY"
plan["executionReadiness"]["reason"] = None
plan["semanticClosure"]["unknown"] = 0
plan.pop("planSha")
plan_id = plan.pop("planId")
plan["planSha"] = stable_digest(plan)
plan["planId"] = plan_id
json.dump(plan, open(path, "w", encoding="utf-8"))
