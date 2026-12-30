from __future__ import annotations

"""Bounded 1-4 operation PatchIntent/PatchPlan compiler and transaction owner."""

import hashlib
import json
import subprocess
from pathlib import Path
from typing import Any, Iterable

from akasha_independent_verify_v1 import IndependentVerifier, VerifyFailure, check_fresh, reverify
from akasha_path_lifecycle_v0 import PathLifecycleRefusal, apply_patch_transaction, drifted_paths, preflight_patch_inputs
from akasha_residue_plan_v1 import plan_residue
from akasha_validation_plan_v0 import merge_validation_plans
from akasha_plan_evidence_v1 import authoritative_plan_summary, compose_candidate_evidence
from rust_move_module_identity_v1 import identity_contract_error


PATCH_INTENT_SCHEMA = "akasha.patch_intent.v0"
PATCH_PLAN_SCHEMA = "akasha.patch_plan.v0"
PATCH_RECEIPT_SCHEMA = "akasha.patch_receipt.v0"
DEPENDENCY_KINDS = {"INDEPENDENT", "ORDERED_DEPENDENCY", "CONFLICT", "UNKNOWN_DEPENDENCY"}


class PatchPlanRefusal(RuntimeError):
    def __init__(self, code: str, detail: str, plan: dict[str, Any] | None = None) -> None:
        super().__init__(f"{code}: {detail}")
        self.code = code
        self.detail = detail
        self.plan = plan


def _canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _stable(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: _stable(item) for key, item in value.items() if key not in {"root", "wallMs", "preflightWallMs"}}
    if isinstance(value, list):
        return [_stable(item) for item in value]
    return value


def stable_digest(value: Any) -> str:
    return hashlib.sha256(_canonical(_stable(value)).encode("utf-8")).hexdigest().upper()


def repository_identity(repo: Path) -> dict[str, str]:
    def rev(name: str) -> str:
        result = subprocess.run(
            ["git", "-c", f"safe.directory={repo.resolve()}", "rev-parse", name],
            cwd=repo, text=True, encoding="utf-8", errors="replace", capture_output=True,
        )
        if result.returncode:
            raise PatchPlanRefusal("REPOSITORY_IDENTITY_UNAVAILABLE", result.stderr.strip())
        return result.stdout.strip()
    return {"root": str(repo.resolve()), "commit": rev("HEAD"), "tree": rev("HEAD^{tree}")}


def assert_fresh(repo: Path, identity: dict[str, Any], intents: list[dict[str, Any]], residue: dict[str, Any] | None) -> None:
    if str(Path(identity.get("root") or "").resolve()) != str(repo.resolve()) or residue is None:
        raise PatchPlanRefusal("SOURCE_DRIFT_AFTER_PREVIEW", "The plan was not built for this repository's working tree.")
    try:
        check_fresh(repo, intents, residue.get("fileSha256") or {})
    except VerifyFailure as error:
        raise PatchPlanRefusal(error.code, error.detail) from error


def make_patch_intent(operation: str, target: str, **fields: Any) -> dict[str, Any]:
    intent = {"schemaVersion": PATCH_INTENT_SCHEMA, "operation": operation, "target": target, **fields}
    intent["intentSha256"] = stable_digest(intent)
    return intent


def validate_patch_intent(intent: dict[str, Any]) -> None:
    if intent.get("schemaVersion") != PATCH_INTENT_SCHEMA:
        raise PatchPlanRefusal("PATCH_INTENT_SCHEMA_UNSUPPORTED", str(intent.get("schemaVersion")))
    stamped = dict(intent)
    claimed = stamped.pop("intentSha256", None)
    if claimed != stable_digest(stamped):
        raise PatchPlanRefusal("PATCH_INTENT_SHA_MISMATCH", str(intent.get("target")))


def _claims(subplan: dict[str, Any]) -> dict[str, set[str]]:
    row = subplan.get("dependencyClaims") or {}
    return {key: {str(item) for item in row.get(key) or []} for key in (
        "readsSemanticIds", "writesSemanticIds", "readsPaths", "writesPaths", "createsPaths", "deletesPaths"
    )}


def classify_dependency(left: dict[str, Any], right: dict[str, Any]) -> dict[str, Any]:
    if not left.get("dependencyClaimsComplete", True) or not right.get("dependencyClaimsComplete", True):
        return {"kind": "UNKNOWN_DEPENDENCY", "reason": "DEPENDENCY_CLAIMS_INCOMPLETE"}
    a, b = _claims(left), _claims(right)
    semantic_write_conflict = a["writesSemanticIds"] & b["writesSemanticIds"]
    create_delete_conflict = (a["createsPaths"] & (b["createsPaths"] | b["deletesPaths"])) | (b["createsPaths"] & a["deletesPaths"])
    if semantic_write_conflict or create_delete_conflict:
        return {"kind": "CONFLICT", "reason": "DECLARED_WRITE_OWNERSHIP_CONFLICT", "semanticIds": sorted(semantic_write_conflict), "paths": sorted(create_delete_conflict)}
    dependency = (a["writesSemanticIds"] & b["readsSemanticIds"]) | (b["writesSemanticIds"] & a["readsSemanticIds"])
    path_dependency = (a["createsPaths"] & b["readsPaths"]) | (b["createsPaths"] & a["readsPaths"])
    if dependency or path_dependency:
        explicit = set(left.get("explicitCompositeCompilers") or []) & set(right.get("explicitCompositeCompilers") or [])
        if not explicit:
            return {"kind": "UNKNOWN_DEPENDENCY", "reason": "DEPENDENCY_REQUIRES_EXPLICIT_COMPOSITE_COMPILER", "semanticIds": sorted(dependency), "paths": sorted(path_dependency)}
        return {"kind": "ORDERED_DEPENDENCY", "reason": "EXPLICIT_COMPOSITE_COMPILER", "compiler": sorted(explicit)[0]}
    return {"kind": "INDEPENDENT", "reason": "DECLARED_READ_WRITE_SETS_DISJOINT"}


def _execution_order(intents: list[dict[str, Any]], subplans: list[dict[str, Any]]) -> list[str]:
    """Topologically order declared custom steps without treating a declaration as proof."""
    step_ids = [str(row.get("customStepId") or index) for index, row in enumerate(intents)]
    by_step = {step_id: str(subplans[index]["planId"]) for index, step_id in enumerate(step_ids)}
    pending = {step_id: {str(item) for item in intents[index].get("customDependsOn") or []} for index, step_id in enumerate(step_ids)}
    ordered: list[str] = []
    while pending:
        ready = [step_id for step_id in step_ids if step_id in pending and not pending[step_id]]
        if not ready:
            raise PatchPlanRefusal("PATCHPLAN_UNKNOWN_DEPENDENCY", "declared dependency graph is cyclic or unresolved")
        for step_id in ready:
            ordered.append(by_step[step_id])
            pending.pop(step_id)
            for dependencies in pending.values():
                dependencies.discard(step_id)
    return ordered


def _compose_raw_recipes(subplans: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    recipes: list[dict[str, Any]] = []
    decisions: list[dict[str, Any]] = []
    by_exact: dict[tuple[Any, ...], dict[str, Any]] = {}
    by_path: dict[str, list[dict[str, Any]]] = {}
    for subplan in subplans:
        for recipe in subplan.get("rawRecipes") or []:
            exact = (
                recipe["path"], int(recipe["byteStart"]), int(recipe["byteEnd"]),
                recipe["preimageSha256"], recipe["replacementSha256"],
            )
            if exact in by_exact:
                decisions.append({"kind": "EXACT_DUPLICATE_COALESCED", "kept": by_exact[exact]["recipeId"], "coalesced": recipe["recipeId"]})
                continue
            for prior in by_path.get(str(recipe["path"]), []):
                left_start, left_end = int(prior["byteStart"]), int(prior["byteEnd"])
                right_start, right_end = int(recipe["byteStart"]), int(recipe["byteEnd"])
                if left_start == left_end == right_start == right_end:
                    raise PatchPlanRefusal("PATCH_RECIPE_INSERTION_CONFLICT", f"{prior['recipeId']}/{recipe['recipeId']}")
                if left_end > right_start and right_end > left_start:
                    raise PatchPlanRefusal("PATCH_RECIPE_OVERLAP_CONFLICT", f"{prior['recipeId']}/{recipe['recipeId']}")
            by_exact[exact] = recipe
            by_path.setdefault(str(recipe["path"]), []).append(recipe)
            recipes.append(recipe)
    return sorted(recipes, key=lambda row: (row["path"], int(row["byteStart"]), str(row["recipeId"]))), decisions


def _compose_path_actions(subplans: list[dict[str, Any]], raw_paths: set[str]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    actions: list[dict[str, Any]] = []
    decisions: list[dict[str, Any]] = []
    modify_by_path: dict[str, dict[str, Any]] = {}
    final_owners: dict[str, tuple[str, str]] = {}
    deleted: set[str] = set()
    for subplan in subplans:
        owner = str(subplan["planId"])
        composite_owned = {str(path) for path in subplan.get("compositeOwnedPaths") or []}
        for action in subplan.get("pathLifecycleActions") or []:
            kind = str(action["actionType"])
            if kind == "MODIFY_FILE":
                path = str(action["path"])
                prior = modify_by_path.get(path)
                if prior:
                    if prior["sourceSha256"] != action["sourceSha256"]:
                        raise PatchPlanRefusal("PATCH_MODIFY_SOURCE_IDENTITY_CONFLICT", path)
                    decisions.append({"kind": "MODIFY_ACTION_COALESCED", "path": path})
                else:
                    modify_by_path[path] = action
                    actions.append(action)
                continue
            owned_paths: list[str]
            if kind in {"CREATE_FILE", "DELETE_FILE"}:
                owned_paths = [str(action["path"])]
            else:
                owned_paths = [str(action["sourcePath"]), str(action["destinationPath"])]
            for path in owned_paths:
                if path in final_owners:
                    prior_kind, prior_owner = final_owners[path]
                    code = "PATCH_CREATE_DESTINATION_COLLISION" if kind == "CREATE_FILE" or prior_kind == "CREATE_FILE" else "PATCH_PATH_OWNERSHIP_CONFLICT"
                    raise PatchPlanRefusal(code, f"{path}:{prior_owner}/{owner}")
                final_owners[path] = (kind, owner)
            if kind == "DELETE_FILE":
                deleted.add(str(action["path"]))
            if kind == "RELOCATE_FILE":
                deleted.add(str(action["sourcePath"]))
            actions.append(action)
        conflicts = raw_paths & deleted
        unowned = conflicts - composite_owned
        if unowned:
            raise PatchPlanRefusal("PATCH_EDIT_DELETE_CONFLICT", ",".join(sorted(unowned)))
    lifecycle_paths = sorted(final_owners)
    for index, left in enumerate(lifecycle_paths):
        for right in lifecycle_paths[index + 1:]:
            if left.startswith(right + "/") or right.startswith(left + "/"):
                raise PatchPlanRefusal("PATCH_NESTED_PATH_LIFECYCLE_AMBIGUOUS", f"{left}/{right}")
    return actions, decisions


def _check_rust_move_identity(intent: dict[str, Any], subplan: dict[str, Any]) -> None:
    if intent.get('language') == 'rust' and intent.get('operation') == 'MOVE_SYMBOL_OR_FILE':
        universe = subplan.get('candidateUniverse') or {}
        error = identity_contract_error(universe, 'rust')
        if error:
            raise PatchPlanRefusal(error, 'Rebuild the Rust Move subplan with contextual identity evidence.')
        if any(row.get('status') == 'UNKNOWN' for row in universe.get('candidates', [])):
            raise PatchPlanRefusal('PATCHPLAN_UNKNOWN_BLOCKS_EXECUTION', str(subplan.get('planId')))


def compile_patch_plan(repo: str | Path, intents: Iterable[dict[str, Any]], subplans: Iterable[dict[str, Any]]) -> dict[str, Any]:
    root = Path(repo).resolve()
    intent_rows, plan_rows = list(intents), list(subplans)
    if not 1 <= len(intent_rows) <= 4 or len(intent_rows) != len(plan_rows):
        raise PatchPlanRefusal("PATCHPLAN_V1_ARITY_REFUSED", f"intents={len(intent_rows)} subplans={len(plan_rows)}")
    for intent in intent_rows:
        validate_patch_intent(intent)
    for intent, subplan in zip(intent_rows, plan_rows):
        _check_rust_move_identity(intent, subplan)
    identity = repository_identity(root)
    for intent, subplan in zip(intent_rows, plan_rows):
        assert_fresh(root, subplan.get("repositoryIdentity") or {}, [intent], subplan.get("residue"))
        if int((subplan.get("semanticClosure") or {}).get("unknown") or 0) > 0:
            raise PatchPlanRefusal("PATCHPLAN_UNKNOWN_BLOCKS_EXECUTION", str(subplan.get("planId")))
    dependency_pairs: list[dict[str, Any]] = []
    for left_index, left in enumerate(plan_rows):
        for right_index in range(left_index + 1, len(plan_rows)):
            right = plan_rows[right_index]
            row = classify_dependency(left, right)
            row = {**row, "leftPlanId": left["planId"], "rightPlanId": right["planId"]}
            dependency_pairs.append(row)
            if row["kind"] in {"CONFLICT", "UNKNOWN_DEPENDENCY"}:
                raise PatchPlanRefusal("PATCHPLAN_" + row["kind"], str(row.get("reason")))
    by_step = {str(intent.get("customStepId")): index for index, intent in enumerate(intent_rows) if intent.get("customStepId")}
    for index, intent in enumerate(intent_rows):
        for dependency_step in intent.get("customDependsOn") or []:
            other = by_step.get(str(dependency_step))
            if other is None:
                raise PatchPlanRefusal("PATCHPLAN_UNKNOWN_DEPENDENCY", f"missing declared step {dependency_step}")
            left, right = sorted((index, other))
            pair = next((row for row in dependency_pairs if row["leftPlanId"] == plan_rows[left]["planId"] and row["rightPlanId"] == plan_rows[right]["planId"]), None)
            if not pair or pair["kind"] != "ORDERED_DEPENDENCY":
                raise PatchPlanRefusal("PATCHPLAN_UNKNOWN_DEPENDENCY", f"declared dependency {dependency_step}->{intent.get('customStepId')} is not independently proven")
    if not dependency_pairs:
        dependency = {"kind": "INDEPENDENT", "reason": "single operation", "pairs": []}
    else:
        kinds = {row["kind"] for row in dependency_pairs}
        dependency = {
            "kind": "ORDERED_DEPENDENCY" if "ORDERED_DEPENDENCY" in kinds else "INDEPENDENT",
            "reason": "PAIRWISE_DEPENDENCIES_PROVEN",
            "pairs": dependency_pairs,
        }
    recipes, raw_decisions = _compose_raw_recipes(plan_rows)
    actions, path_decisions = _compose_path_actions(plan_rows, {str(row["path"]) for row in recipes})
    validation = merge_validation_plans([row["validationPlan"] for row in plan_rows])
    preflight = preflight_patch_inputs(root, recipes, actions)
    evidence = [row for subplan in plan_rows for row in (subplan.get("publicEvidence") or {}).get("candidates") or []]
    residue, unclassified = plan_residue(root, intent_rows, recipes, actions, evidence, "PATCH")
    if unclassified:
        raise PatchPlanRefusal("PATCHPLAN_UNKNOWN_BLOCKS_EXECUTION", "Unclassified residue: " + ", ".join(
            sorted({f"{row['path']}:{row['span']['start']['line'] + 1}" for row in unclassified})))
    totals = {key: sum(int((row.get("semanticClosure") or {}).get(key) or 0) for row in plan_rows) for key in ("candidateCount", "mustChange", "doNotTouch", "unknown")}
    plan: dict[str, Any] = {
        "schemaVersion": PATCH_PLAN_SCHEMA,
        "repositoryIdentity": identity,
        "sourceSnapshotIdentity": {"commit": identity["commit"], "tree": identity["tree"]},
        "residue": residue,
        "intents": intent_rows,
        "operationSubplans": [{
            "planId": row["planId"], "planSha": row["planSha"], "operation": row["operation"],
            "candidateUniverseSummary": row["semanticClosure"], "dependencyClaims": row.get("dependencyClaims") or {},
            "summary": row.get("summary") or authoritative_plan_summary(row),
            **({'candidateUniverse': row['candidateUniverse']} if intent.get('language') == 'rust' and intent.get('operation') == 'MOVE_SYMBOL_OR_FILE' else {}),
        } for intent, row in zip(intent_rows, plan_rows)],
        "semanticDependency": dependency,
        "executionOrdering": _execution_order(intent_rows, plan_rows),
        "rawRecipes": recipes,
        "pathLifecycleActions": actions,
        "conflictDecisions": [*raw_decisions, *path_decisions],
        "validationPlan": validation,
        "semanticClosure": totals,
        "executionReadiness": {**preflight.readiness, "state": "READY", "reason": None},
    }
    evidence = compose_candidate_evidence(intent_rows, plan_rows)
    if evidence is not None:
        plan["publicEvidence"] = evidence
    plan["summary"] = authoritative_plan_summary(plan)
    plan["patchPlanSha"] = stable_digest(plan)
    plan["patchPlanId"] = "PATCHPLAN-" + plan["patchPlanSha"][:24]
    return plan


def execute_patch_plan(repo: str | Path, plan: dict[str, Any], verification_dir: Path, *, before_commit: Any = None) -> dict[str, Any]:
    stamped = dict(plan)
    claimed = stamped.pop("patchPlanSha", None)
    stamped.pop("patchPlanId", None)
    if plan.get("schemaVersion") != PATCH_PLAN_SCHEMA or claimed != stable_digest(stamped):
        raise PatchPlanRefusal("PATCHPLAN_SHA_MISMATCH", str(plan.get("patchPlanId")))
    for intent, subplan in zip(plan.get('intents', []), plan.get('operationSubplans', [])):
        _check_rust_move_identity(intent, subplan)
    root = Path(repo).resolve()
    assert_fresh(root, plan["repositoryIdentity"], plan["intents"], plan.get("residue"))
    verifier = IndependentVerifier(root, plan["intents"], plan["residue"], Path(verification_dir))
    verifier.check_fresh()
    try:
        transaction = apply_patch_transaction(root, plan["rawRecipes"], plan["pathLifecycleActions"], plan["validationPlan"], verifier, before_commit=before_commit)
    except PathLifecycleRefusal as error:
        raise PatchPlanRefusal(error.code, error.detail) from error
    actual_paths = set(transaction["filesModified"]) | set(transaction["filesCreated"]) | set(transaction["filesDeleted"])
    for row in transaction["filesRelocated"]:
        actual_paths.update((str(row["sourcePath"]), str(row["destinationPath"])))
    allowed_paths: set[str] = set()
    for summary in plan["operationSubplans"]:
        claims = summary.get("dependencyClaims") or {}
        for key in ("writesPaths", "createsPaths", "deletesPaths"):
            allowed_paths.update(str(value) for value in claims.get(key) or [])
    out_of_scope_mutations = sorted(actual_paths - allowed_paths)
    if out_of_scope_mutations:
        raise PatchPlanRefusal("MUTATION_SCOPE_CONTRACT_VIOLATED", ", ".join(out_of_scope_mutations))
    actual_changed_files = sorted(actual_paths)
    receipt: dict[str, Any] = {
        "schemaVersion": PATCH_RECEIPT_SCHEMA,
        "patchPlanId": plan["patchPlanId"], "patchPlanSha": plan["patchPlanSha"],
        "intents": plan["intents"],
        "operationSummaries": plan["operationSubplans"],
        "candidateTotals": plan["semanticClosure"],
        "rawRecipeCount": len(plan["rawRecipes"]),
        "filesModified": transaction["filesModified"], "filesCreated": transaction["filesCreated"],
        "filesDeleted": transaction["filesDeleted"], "filesRelocated": transaction["filesRelocated"],
        "actualChangedFiles": actual_changed_files,
        "protectedMutations": 0, "protectedMutationPaths": [],
        "outOfScopeMutations": len(out_of_scope_mutations), "outOfScopeMutationPaths": out_of_scope_mutations,
        "conflictDecisions": plan["conflictDecisions"], "validation": transaction["validationResult"],
        "validationResult": transaction["validationResult"],
        "independentVerification": transaction["independentVerification"],
        "sourceTreeBefore": transaction["sourceTreeBefore"], "sourceTreeAfter": transaction["sourceTreeAfter"],
        "substeps": plan["operationSubplans"],
        "subplanIdentities": [row["planSha"] for row in plan["operationSubplans"]],
        "status": "VERIFIED",
    }
    receipt["receiptId"] = "PATCHRECEIPT-" + stable_digest(receipt)[:24]
    digest = stable_digest(receipt)
    receipt["patchReceiptSha"] = digest
    receipt["receiptSha"] = digest
    return receipt


def verify_patch_receipt(repo: str | Path, receipt: dict[str, Any], verification_dir: Path) -> dict[str, Any]:
    stamped = dict(receipt)
    claimed = stamped.pop("patchReceiptSha", None)
    public_claimed = stamped.pop("receiptSha", None)
    digest = stable_digest(stamped)
    valid = receipt.get("schemaVersion") == PATCH_RECEIPT_SCHEMA and claimed == digest and public_claimed == digest and receipt.get("status") == "VERIFIED"
    drifted = drifted_paths(repo, receipt["sourceTreeAfter"]) if valid else []
    if drifted:
        raise PatchPlanRefusal("RECEIPT_SOURCE_DRIFTED", "Changed since this receipt was written: " + ", ".join(drifted))
    if valid:
        try:
            reverify(Path(repo), receipt["independentVerification"], Path(verification_dir))
        except VerifyFailure as error:
            raise PatchPlanRefusal(error.code, error.detail) from error
    return {"receiptId": receipt.get("receiptId"), "status": "VERIFIED" if valid else "INVALID_RECEIPT", "receiptShaValid": valid}


__all__ = [
    "PatchPlanRefusal", "classify_dependency", "compile_patch_plan", "assert_fresh", "execute_patch_plan",
    "make_patch_intent", "stable_digest", "validate_patch_intent", "verify_patch_receipt",
]
