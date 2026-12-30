from __future__ import annotations

"""Shared candidate-universe completeness and execution gate v0.

Operation plugins own candidate generation.  This module owns only the common
accounting invariant: a provider result is evidence about a universe, never the
universe itself.
"""

import hashlib
import json
import re
import subprocess
from pathlib import Path
from typing import Any, Protocol

UNIVERSE_NOT_BUILT = "UNIVERSE_NOT_BUILT"
UNIVERSE_PARTIAL = "UNIVERSE_PARTIAL"
UNIVERSE_RECONCILED_WITH_UNKNOWN = "UNIVERSE_RECONCILED_WITH_UNKNOWN"
UNIVERSE_RECONCILED_COMPLETE = "UNIVERSE_RECONCILED_COMPLETE"
UNIVERSE_STATES = {
    UNIVERSE_NOT_BUILT,
    UNIVERSE_PARTIAL,
    UNIVERSE_RECONCILED_WITH_UNKNOWN,
    UNIVERSE_RECONCILED_COMPLETE,
}
STATUSES = {"MUST_CHANGE", "DO_NOT_TOUCH", "UNKNOWN"}
BOUNDARY_SCHEMA = "akasha.program_boundary.v1"
OUTSIDE_PROVIDER_PROGRAM = "OUTSIDE_PROVIDER_PROGRAM"
LANGUAGE_SUFFIXES = {
    "typescript": (".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".astro", ".mdx"),
    "python": (".py", ".pyi"),
    "rust": (".rs",),
}
UNKNOWN_OPERATION_STATES = {
    "RENAME_SYMBOL": "UNKNOWN_RENAME_STATE",
    "rename": "UNKNOWN_RENAME_STATE",
    "CHANGE_CONTRACT_OR_SIGNATURE": "UNKNOWN_CONTRACT_STATE",
}


class CandidateUniversePlugin(Protocol):
    """Operation-specific seam; implementations may use different syntax/indexes."""

    def build_candidate_universe(self, operation: str, target: dict[str, Any], repo: str) -> dict[str, Any]: ...
    def adjudicate_candidate(self, candidate: dict[str, Any], semantic_evidence: list[dict[str, Any]]) -> dict[str, Any]: ...


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(value: Any) -> str:
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest().upper()


def accounting_for(candidates: list[dict[str, Any]]) -> dict[str, int]:
    counts = {status: 0 for status in STATUSES}
    for row in candidates:
        status = str(row.get("status"))
        if status in counts:
            counts[status] += 1
    return {
        "candidateCount": len(candidates),
        "mustChange": counts["MUST_CHANGE"],
        "doNotTouch": counts["DO_NOT_TOUCH"],
        "unknown": counts["UNKNOWN"],
    }


def _loaded_digest(loaded: list[str]) -> str:
    return hashlib.sha256("\n".join(loaded).encode("utf-8")).hexdigest().upper()


def reconcile_program_boundary(
    *, repo: str | Path, language: str, provider: str, loaded_files: Any, needles: Any,
) -> dict[str, Any]:
    root = Path(repo).resolve()
    loaded = sorted({str(path).replace("\\", "/").removeprefix("./") for path in loaded_files})
    words = sorted({str(needle) for needle in needles if needle})
    listed = subprocess.run(
        ["git", "-c", f"safe.directory={root.as_posix()}", "ls-files", "-z"], cwd=root, capture_output=True,
    )
    tracked = sorted(
        name for name in listed.stdout.decode("utf-8", errors="replace").split("\0")
        if name.endswith(LANGUAGE_SUFFIXES[language])
    ) if listed.returncode == 0 else []
    loaded_set = set(loaded)
    outside = [path for path in tracked if path not in loaded_set]
    patterns = [(word, re.compile(r"(?<![A-Za-z0-9_$])" + re.escape(word) + r"(?![A-Za-z0-9_$])")) for word in words]
    hits: list[dict[str, Any]] = []
    for relative in outside:
        file = root / relative
        if not patterns or not file.is_file():
            continue
        text = file.read_bytes().decode("utf-8-sig", errors="replace")
        for line_index, line in enumerate(text.split("\n")):
            for word, pattern in patterns:
                for match in pattern.finditer(line):
                    hits.append({"path": relative, "line": line_index + 1, "column": match.start() + 1, "needle": word})
    return {
        "schemaVersion": BOUNDARY_SCHEMA,
        "language": language,
        "provider": provider,
        "needles": words,
        "loadedFiles": loaded,
        "loadedFileCount": len(loaded),
        "loadedFilesSha256": _loaded_digest(loaded),
        "trackedFileCount": len(tracked),
        "outsideFileCount": len(outside),
        "outsideHits": hits,
        "reconciled": listed.returncode == 0 or not words,
    }


def boundary_complete(boundary: Any) -> bool:
    return (
        isinstance(boundary, dict)
        and boundary.get("schemaVersion") == BOUNDARY_SCHEMA
        and boundary.get("reconciled") is True
        and isinstance(boundary.get("loadedFiles"), list)
        and boundary.get("loadedFileCount") == len(boundary["loadedFiles"])
        and boundary.get("loadedFilesSha256") == _loaded_digest(boundary["loadedFiles"])
        and isinstance(boundary.get("outsideHits"), list)
    )


def outside_candidates(boundary: dict[str, Any], operation_family: str) -> list[dict[str, Any]]:
    rows = []
    for hit in boundary.get("outsideHits") or []:
        line, column, needle = int(hit["line"]) - 1, int(hit["column"]) - 1, str(hit["needle"])
        rows.append({
            "candidateId": "OUTSIDE-" + hashlib.sha256(f"{hit['path']}:{line}:{column}:{needle}".encode()).hexdigest()[:24].upper(),
            "path": hit["path"],
            "span": {"kind": "LINE_CODEPOINT_COLUMN", "start": {"line": line, "character": column}, "end": {"line": line, "character": column + len(needle)}},
            "spelling": needle,
            "status": "UNKNOWN",
            "role": "UNKNOWN",
            "operationRole": "UNKNOWN",
            "operationState": UNKNOWN_OPERATION_STATES.get(operation_family, "UNKNOWN_STATE"),
            "reason": OUTSIDE_PROVIDER_PROGRAM,
            "textualEditRequired": False,
            "semanticEvidence": [],
            "negativeEvidence": [],
            "ownershipEvidence": [{"authority": "git_tracked_source", "provider": boundary.get("provider"), "providerLoaded": False}],
        })
    return rows


def derive_state(*, built: bool, complete: bool, reconciled: bool, accounting_valid: bool, unknown: int) -> str:
    if not built:
        return UNIVERSE_NOT_BUILT
    if not complete or not reconciled or not accounting_valid:
        return UNIVERSE_PARTIAL
    if unknown:
        return UNIVERSE_RECONCILED_WITH_UNKNOWN
    return UNIVERSE_RECONCILED_COMPLETE


def make_universe(
    *,
    universe_id: str,
    operation_family: str,
    target_semantic_id: str,
    builder: str,
    candidates: list[dict[str, Any]],
    candidate_sources: list[str],
    boundary: dict[str, Any],
    independent_of_provider_results: bool = True,
) -> dict[str, Any]:
    rows = sorted((dict(row) for row in [*candidates, *outside_candidates(boundary, operation_family)]), key=lambda row: str(row.get("candidateId")))
    construction_complete = boundary_complete(boundary)
    accounting = accounting_for(rows)
    ids = [str(row.get("candidateId")) for row in rows]
    statuses_valid = all(row.get("status") in STATUSES for row in rows)
    accounting_valid = len(ids) == len(set(ids)) and statuses_valid and (
        accounting["candidateCount"]
        == accounting["mustChange"] + accounting["doNotTouch"] + accounting["unknown"]
    )
    reconciled = construction_complete and accounting_valid
    state = derive_state(
        built=True,
        complete=construction_complete and independent_of_provider_results,
        reconciled=reconciled,
        accounting_valid=accounting_valid,
        unknown=accounting["unknown"],
    )
    universe: dict[str, Any] = {
        "schemaVersion": "akasha.candidate_universe.v1",
        "universeId": universe_id,
        "operationFamily": operation_family,
        "targetSemanticId": target_semantic_id,
        "builder": builder,
        "construction": {
            "candidateSources": sorted(set(candidate_sources)),
            "independentOfProviderResults": independent_of_provider_results,
            "completeForOperation": construction_complete,
        },
        "programBoundary": boundary,
        "candidates": rows,
        "accounting": accounting,
        "accountingValid": accounting_valid,
        "reconciled": reconciled,
        "state": state,
        "providerDisagreements": sum(bool(row.get("providerDisagreement")) for row in rows),
    }
    universe["universeSha256"] = digest(universe)
    return universe


def add_unknown_candidates(universe: dict[str, Any], rows: list[dict[str, Any]]) -> dict[str, Any]:
    updated = {key: value for key, value in universe.items() if key != "universeSha256"}
    updated["candidates"] = sorted([*universe["candidates"], *rows], key=lambda row: str(row.get("candidateId")))
    updated["accounting"] = accounting_for(updated["candidates"])
    construction = universe["construction"]
    updated["state"] = derive_state(built=True, complete=construction["completeForOperation"] and construction["independentOfProviderResults"],
                                    reconciled=universe["reconciled"], accounting_valid=universe["accountingValid"], unknown=updated["accounting"]["unknown"])
    if isinstance(universe.get("migrationStateAccounting"), dict):
        updated["migrationStateAccounting"] = {**universe["migrationStateAccounting"],
            "membershipUnknownMembers": universe["migrationStateAccounting"].get("membershipUnknownMembers", 0) + len(rows)}
    updated["universeSha256"] = digest(updated)
    return updated


def validate_universe(universe: Any) -> list[str]:
    errors: list[str] = []
    if not isinstance(universe, dict):
        return ["candidateUniverse is absent or not an object"]
    if universe.get("schemaVersion") != "akasha.candidate_universe.v1":
        errors.append("candidateUniverse.schemaVersion is not akasha.candidate_universe.v1")
    for key in ("universeId", "operationFamily", "targetSemanticId", "builder"):
        if not isinstance(universe.get(key), str) or not universe.get(key):
            errors.append("candidateUniverse." + key + " is required")
    construction = universe.get("construction") or {}
    boundary = universe.get("programBoundary")
    complete = boundary_complete(boundary)
    if not complete:
        errors.append("candidateUniverse.programBoundary is absent or inconsistent")
    if construction.get("completeForOperation") is not complete:
        errors.append("candidateUniverse.construction.completeForOperation does not match programBoundary")
    if construction.get("independentOfProviderResults") is not True:
        errors.append("candidate universe is not independently constructed")
    if not isinstance(construction.get("candidateSources"), list) or not construction.get("candidateSources"):
        errors.append("candidate universe lacks construction sources")
    rows = universe.get("candidates")
    if not isinstance(rows, list) or not rows:
        errors.append("candidate universe must contain at least the root candidate")
        rows = []
    ids: list[str] = []
    for index, row in enumerate(rows):
        label = f"candidateUniverse.candidates[{index}]"
        candidate_id = str(row.get("candidateId") or "")
        if not candidate_id:
            errors.append(label + ".candidateId is required")
        ids.append(candidate_id)
        if row.get("status") not in STATUSES:
            errors.append(label + ".status is invalid")
        if not isinstance(row.get("path"), str) or not row.get("path"):
            errors.append(label + ".path is required")
        if not isinstance(row.get("span"), dict):
            errors.append(label + ".span is required")
        for evidence_key in ("semanticEvidence", "negativeEvidence", "ownershipEvidence"):
            if not isinstance(row.get(evidence_key), list):
                errors.append(label + "." + evidence_key + " must be an array")
        if row.get("status") == "DO_NOT_TOUCH" and not row.get("negativeEvidence"):
            errors.append(label + ": DO_NOT_TOUCH lacks positive non-membership/non-obligation evidence")
    if universe.get("operationFamily") == "API_CALL_PATTERN_MIGRATION":
        migration_states={"OLD_SHAPE","ALREADY_COMPLIANT","UNKNOWN_STATE"}
        target_rows=[row for row in rows if row.get("semanticEvidence")]
        for index,row in enumerate(target_rows):
            label=f"candidateUniverse.targetCandidates[{index}]"
            state=row.get("migrationState")
            if state not in migration_states:
                errors.append(label+".migrationState is required and invalid")
            if not isinstance(row.get("stateEvidence"),list) or not row.get("stateEvidence"):
                errors.append(label+".stateEvidence must retain positive or unknown-state evidence")
            if state=="OLD_SHAPE" and row.get("status")=="MUST_CHANGE" and (not row.get("textualEditRequired") or not row.get("recipeId")):
                errors.append(label+": OLD_SHAPE editable member lacks recipe/textual edit")
            if state=="ALREADY_COMPLIANT" and (row.get("status")!="MUST_CHANGE" or row.get("textualEditRequired") or row.get("recipeId") is not None):
                errors.append(label+": ALREADY_COMPLIANT must remain a no-text semantic member")
            if state=="UNKNOWN_STATE" and (row.get("status")!="UNKNOWN" or row.get("textualEditRequired") or row.get("recipeId") is not None):
                errors.append(label+": UNKNOWN_STATE must be UNKNOWN with no recipe")
        state_accounting=universe.get("migrationStateAccounting") or {}
        expected_state={
            "semanticTargetMembers":len(target_rows),
            "oldShapeMembers":sum(row.get("migrationState")=="OLD_SHAPE" for row in target_rows),
            "alreadyCompliantMembers":sum(row.get("migrationState")=="ALREADY_COMPLIANT" for row in target_rows),
            "unknownStateMembers":sum(row.get("migrationState")=="UNKNOWN_STATE" for row in target_rows),
            "dntMembers":sum(row.get("status")=="DO_NOT_TOUCH" for row in rows),
            "membershipUnknownMembers":sum(row.get("status")=="UNKNOWN" and not row.get("semanticEvidence") for row in rows),
            "textualEdits":sum(bool(row.get("textualEditRequired")) for row in target_rows),
        }
        for key,value in expected_state.items():
            if state_accounting.get(key)!=value:
                errors.append(f"candidateUniverse.migrationStateAccounting.{key} {state_accounting.get(key)!r} != {value}")
        if state_accounting.get("targetStateSumValid") is not True:
            errors.append("candidateUniverse.migrationStateAccounting.targetStateSumValid must be true")
        if state_accounting.get("candidatePartitionValid") is not True:
            errors.append("candidateUniverse.migrationStateAccounting.candidatePartitionValid must be true")
    if universe.get("operationFamily") == "CHANGE_CONTRACT_OR_SIGNATURE":
        roles = {"ROOT_DECLARATION", "CONTRACT_DECLARATION", "IMPLEMENTATION", "OVERRIDE", "CALL_SITE", "SEMANTIC_NO_TEXT", "POSITIVE_DNT", "UNKNOWN"}
        states = {"NEEDS_CONTRACT_CHANGE", "NEEDS_CALL_ADAPTATION", "ALREADY_COMPLIANT", "SEMANTIC_NO_TEXT", "UNKNOWN_CONTRACT_STATE", "NOT_TARGET_CONTRACT"}
        for index, row in enumerate(rows):
            label = f"candidateUniverse.contractCandidates[{index}]"
            if row.get("role") not in roles:
                errors.append(label + ".role is required and invalid")
            if row.get("operationState") not in states:
                errors.append(label + ".operationState is required and invalid")
            if row.get("operationState") in {"NEEDS_CONTRACT_CHANGE", "NEEDS_CALL_ADAPTATION"} and (
                row.get("status") != "MUST_CHANGE" or row.get("textualEditRequired") is not True
            ):
                errors.append(label + ": required text change must be MUST_CHANGE with textualEditRequired")
            if row.get("operationState") in {"ALREADY_COMPLIANT", "SEMANTIC_NO_TEXT"} and (
                row.get("status") != "MUST_CHANGE" or row.get("textualEditRequired")
            ):
                errors.append(label + ": no-text participant must remain MUST_CHANGE with no textual edit")
            if row.get("operationState") == "UNKNOWN_CONTRACT_STATE" and row.get("status") != "UNKNOWN":
                errors.append(label + ": UNKNOWN_CONTRACT_STATE must block as UNKNOWN")
            if row.get("operationState") == "NOT_TARGET_CONTRACT" and row.get("status") != "DO_NOT_TOUCH":
                errors.append(label + ": NOT_TARGET_CONTRACT must be positive DO_NOT_TOUCH")
    if universe.get("operationFamily") == "RENAME_SYMBOL":
        roles = {
            "ROOT_DECLARATION", "REFERENCE", "IMPORT_OR_EXPORT", "CONTRACT_DECLARATION",
            "IMPLEMENTATION", "OVERRIDE", "TYPE_REFERENCE", "STATIC_STRING", "SEMANTIC_NO_TEXT",
            "POSITIVE_DNT", "DYNAMIC_RISK", "UNKNOWN",
        }
        states = {"NEEDS_RENAME", "ALREADY_RENAMED", "SEMANTIC_NO_TEXT", "UNKNOWN_RENAME_STATE", "NOT_TARGET_SYMBOL"}
        for index, row in enumerate(rows):
            label = f"candidateUniverse.renameCandidates[{index}]"
            if row.get("role") not in roles:
                errors.append(label + ".role is required and invalid")
            if row.get("operationState") not in states:
                errors.append(label + ".operationState is required and invalid")
            if row.get("operationState") == "NEEDS_RENAME" and (
                row.get("status") != "MUST_CHANGE" or row.get("textualEditRequired") is not True
            ):
                errors.append(label + ": NEEDS_RENAME must be an executable MUST_CHANGE")
            if row.get("operationState") in {"ALREADY_RENAMED", "SEMANTIC_NO_TEXT"} and (
                row.get("status") != "MUST_CHANGE" or row.get("textualEditRequired")
            ):
                errors.append(label + ": no-text rename participant must remain MUST_CHANGE")
            if row.get("operationState") == "UNKNOWN_RENAME_STATE" and row.get("status") != "UNKNOWN":
                errors.append(label + ": UNKNOWN_RENAME_STATE must block as UNKNOWN")
            if row.get("operationState") == "NOT_TARGET_SYMBOL" and row.get("status") != "DO_NOT_TOUCH":
                errors.append(label + ": NOT_TARGET_SYMBOL must be positive DO_NOT_TOUCH")
    if complete:
        present = {str(row.get("candidateId")): row.get("status") for row in rows}
        for row in outside_candidates(boundary, str(universe.get("operationFamily"))):
            if present.get(row["candidateId"]) != "UNKNOWN":
                errors.append(f"candidateUniverse outside-program hit {row['path']} is not an UNKNOWN candidate")
    if len(ids) != len(set(ids)):
        errors.append("candidate universe contains duplicate candidate ids")
    expected = accounting_for(rows)
    accounting = universe.get("accounting") or {}
    for key, value in expected.items():
        if accounting.get(key) != value:
            errors.append(f"candidateUniverse.accounting.{key} {accounting.get(key)!r} != {value}")
    accounting_valid = not any("accounting." in error or "duplicate candidate" in error or ".status is invalid" in error for error in errors)
    if universe.get("accountingValid") is not accounting_valid:
        errors.append("candidateUniverse.accountingValid does not match computed accounting")
    expected_reconciled = complete and accounting_valid
    if universe.get("reconciled") is not expected_reconciled:
        errors.append("candidateUniverse.reconciled does not match construction/accounting")
    expected_state = derive_state(
        built=True,
        complete=complete and construction.get("independentOfProviderResults") is True,
        reconciled=expected_reconciled,
        accounting_valid=accounting_valid,
        unknown=expected["unknown"],
    )
    if universe.get("state") != expected_state:
        errors.append(f"candidateUniverse.state {universe.get('state')!r} != {expected_state}")
    unstamped = dict(universe)
    claimed = unstamped.pop("universeSha256", None)
    actual = digest(unstamped)
    if claimed != actual:
        errors.append(f"candidateUniverse.universeSha256 mismatch: {claimed} != {actual}")
    return errors


def execution_gate(pack: dict[str, Any], execution_readiness: dict[str, Any] | None = None) -> dict[str, Any]:
    """Central universe-aware gate used before any deterministic pack mutation."""
    universe = pack.get("candidateUniverse")
    if universe is None:
        return {
            "allowed": False,
            "code": "EXECUTION_REFUSED_UNIVERSE_UNPROVEN",
            "legacyStatus": "LEGACY_UNIVERSE_UNPROVEN",
            "reason": "execution pack predates independent candidate-universe proof",
        }
    from rust_move_module_identity_v1 import identity_contract_error
    identity_error = identity_contract_error(universe, pack.get('language'))
    if identity_error:
        return {"allowed": False, "code": identity_error,
                "reason": "Rust Move requires current contextual module-identity evidence; rebuild the historical plan."}
    errors = validate_universe(universe)
    if errors:
        return {
            "allowed": False,
            "code": "EXECUTION_REFUSED_UNIVERSE_UNPROVEN",
            "reason": "; ".join(errors),
        }
    nodes = pack.get("nodes") or []
    node_verdicts: dict[str, str] = {}
    for node in nodes:
        candidate_id = str(node.get("candidateId"))
        status = str(node.get("status"))
        prior = node_verdicts.get(candidate_id)
        if prior is not None and prior != status:
            return {"allowed": False, "code": "EXECUTION_REFUSED_UNIVERSE_UNPROVEN", "reason": candidate_id + " has conflicting node verdicts"}
        node_verdicts[candidate_id] = status
    universe_verdicts = {str(row["candidateId"]): str(row["status"]) for row in universe["candidates"]}
    family_complete = node_verdicts == universe_verdicts and bool((pack.get("summary") or {}).get("reconciliation", {}).get("sumMatchesUniverse"))
    protected_complete = all(
        row.get("status") != "DO_NOT_TOUCH" or bool(row.get("negativeEvidence"))
        for row in universe["candidates"]
    )
    validation = pack.get("validation") or {}
    validation_configured = bool(validation.get("commands")) and validation.get("rollbackOnFailure") is True
    unknown = int(universe["accounting"]["unknown"])
    proof = {
        "candidateUniverseExists": True,
        "reconciled": universe.get("reconciled") is True,
        "accountingValid": universe.get("accountingValid") is True,
        "unknown": unknown,
        "familyClosureComplete": family_complete,
        "protectedSetComplete": protected_complete,
        "validationConfigured": validation_configured,
    }
    semantic = {"state": "COMPLETE" if universe.get("state") == UNIVERSE_RECONCILED_COMPLETE and unknown == 0 else "INCOMPLETE", "unknown": unknown}
    if universe.get("state") != UNIVERSE_RECONCILED_COMPLETE or unknown:
        return {"allowed": False, "code": "EXECUTION_REFUSED_UNKNOWN_CANDIDATES", "reason": f"candidate universe retains {unknown} UNKNOWN", "proof": proof, "semanticClosure": semantic, "executionReadiness": {"state": "NOT_BUILT"}}
    if not all((family_complete, protected_complete, validation_configured)):
        return {"allowed": False, "code": "EXECUTION_REFUSED_UNIVERSE_UNPROVEN", "reason": "closure/protected/validation proof is incomplete", "proof": proof, "semanticClosure": semantic, "executionReadiness": {"state": "NOT_BUILT"}}
    raw_recipes = pack.get("rawRecipes")
    if raw_recipes is None:
        return {
            "allowed": False,
            "code": "LEGACY_RECIPE_COORDINATES_UNPROVEN",
            "reason": "pack has no canonical raw-byte recipes",
            "proof": proof,
            "semanticClosure": semantic,
            "executionReadiness": {"state": "NOT_BUILT"},
        }
    readiness = execution_readiness if execution_readiness is not None else pack.get("executionReadiness")
    if not isinstance(readiness, dict):
        readiness = {"state": "PREFLIGHT_PENDING"}
    ready = (
        readiness.get("state") == "READY"
        and readiness.get("marker") == "RECIPE_PREFLIGHT_COMPLETE"
        and int(readiness.get("checkedRecipes", -1)) == len(raw_recipes)
        and int(readiness.get("readyRecipes", -1)) == len(raw_recipes)
    )
    if not ready:
        code = str(readiness.get("reason") or "RECIPE_PREFLIGHT_INCOMPLETE")
        return {"allowed": False, "code": code, "reason": str(readiness.get("detail") or "raw recipe replay has not completed"), "proof": proof, "semanticClosure": semantic, "executionReadiness": readiness}
    return {"allowed": True, "code": "EXECUTION_ALLOWED", "proof": proof, "semanticClosure": semantic, "executionReadiness": readiness}


def closure_universe_gate(closure: dict[str, Any]) -> dict[str, Any]:
    """Universe-only gate for legacy closure-mode artifacts before activation."""
    universe = closure.get("candidateUniverse")
    if universe is None:
        return {
            "allowed": False,
            "code": "EXECUTION_REFUSED_UNIVERSE_UNPROVEN",
            "legacyStatus": "LEGACY_UNIVERSE_UNPROVEN",
            "reason": "closure predates independent candidate-universe proof",
        }
    errors = validate_universe(universe)
    if errors:
        return {"allowed": False, "code": "EXECUTION_REFUSED_UNIVERSE_UNPROVEN", "reason": "; ".join(errors)}
    if universe.get("state") != UNIVERSE_RECONCILED_COMPLETE:
        return {
            "allowed": False,
            "code": "EXECUTION_REFUSED_UNKNOWN_CANDIDATES",
            "reason": f"candidate universe state is {universe.get('state')}",
            "proof": {"unknown": universe["accounting"]["unknown"], "state": universe["state"]},
        }
    if closure.get("closureState") != "VERIFIED_COMPLETE":
        return {"allowed": False, "code": "EXECUTION_REFUSED_UNIVERSE_UNPROVEN", "reason": "family closure is not VERIFIED_COMPLETE"}
    return {
        "allowed": True,
        "code": "EXECUTION_ALLOWED",
        "proof": {
            "candidateCount": universe["accounting"]["candidateCount"],
            "unknown": universe["accounting"]["unknown"],
            "state": universe["state"],
            "providerDisagreements": universe.get("providerDisagreements", 0),
        },
    }


def receipt_fields(pack: dict[str, Any], *, executed_obligations: int, protected_mutations: int, validation_result: str, status: str) -> dict[str, Any]:
    universe = pack.get("candidateUniverse") or {}
    accounting = universe.get("accounting") or {}
    receipt = {
        "status": status,
        "operation": pack.get("effectFamily") or pack.get("operationFamily") or pack.get("operation"),
        "universeBuilder": universe.get("builder"),
        "candidateCount": accounting.get("candidateCount"),
        "mustChangeCount": accounting.get("mustChange"),
        "dntCount": accounting.get("doNotTouch"),
        "unknownCount": accounting.get("unknown"),
        "reconciliationStatus": universe.get("state", UNIVERSE_NOT_BUILT),
        "providerDisagreements": universe.get("providerDisagreements", 0),
        "executedObligations": executed_obligations,
        "protectedMutations": protected_mutations,
        "validationResult": validation_result,
        "packSHA": pack.get("packSha256"),
        "semanticClosure": {
            "state": "COMPLETE" if accounting.get("unknown") == 0 else "INCOMPLETE",
            "unknown": accounting.get("unknown"),
        },
        "executionReadiness": pack.get("executionReadiness") or {"state": "NOT_BUILT"},
    }
    receipt["receiptSHA"] = digest(receipt)
    return receipt
