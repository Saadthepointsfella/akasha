from __future__ import annotations

"""Common Akasha mutation lifecycle: capabilities, preview, execute, verify."""

import argparse
import json
import os
import re
import sys
import tempfile
from dataclasses import asdict
from pathlib import Path
from typing import Any

from akasha_api_call_migration_v0 import ApiCallMigrationContext, build_api_call_candidate_universe, build_api_call_migration_pack
from akasha_candidate_universe_v0 import add_unknown_candidates, execution_gate, make_universe, reconcile_program_boundary
from akasha_contract_operation_v0 import ContractRefusal, build_contract_product_pack
from akasha_custom_operation_v1 import CustomOperationRefusal, CustomOperationService
from akasha_rename_operation_v0 import RenameRefusal, build_rename_product_pack
from akasha_move_candidate_universe_v0 import MoveContext, build_move_candidate_universe, build_move_product_pack
from akasha_patch_plan_v0 import (
    PatchPlanRefusal,
    compile_patch_plan,
    execute_patch_plan,
    repository_identity,
    stable_digest,
    validate_patch_intent,
    verify_patch_receipt,
)
from akasha_independent_verify_v1 import IndependentVerifier, VerifyFailure, reverify
from akasha_human_confirm_v1 import ConfirmRefusal, derive_confirmed_plan
from akasha_site_scorer_v1 import suggest
from akasha_path_lifecycle_v0 import PathLifecycleRefusal, apply_patch_transaction, drifted_paths, preflight_patch_inputs
from akasha_plan_evidence_v1 import (
    PlanEvidenceRefusal, authoritative_plan_summary, freeze_candidate_evidence,
    list_plan_candidates, explain_plan_candidate,
)
from akasha_raw_recipe_v0 import RawRecipeRefusal, compile_raw_recipe, preflight_raw_recipes
from akasha_residue_plan_v1 import plan_residue, rename_capture_unknowns
from akasha_validation_plan_v0 import ValidationPlanRefusal, route_validation_plan
from build_rust_verified_closure_v0 import build_closure
from rust_native_semantic_provider_v0 import Position, RustAnalyzerNotReady
from akasha_public_f2_compiler_v1 import compile_public_f2
from akasha_public_intent_compiler_v1 import PublicCompilerRefusal, compile_bound_intent
from rust_move_module_identity_v1 import identity_contract_error, RustModuleIdentityRefusal


SERVICE_SCHEMA_VERSION = "akasha.operation_service.v0"
PLAN_SCHEMA_VERSION = "akasha.operation_plan.v0"
RECEIPT_SCHEMA_VERSION = "akasha.operation_receipt.v0"


class OperationServiceRefusal(RuntimeError):
    def __init__(self, code: str, detail: str, extra: dict[str, Any] | None = None) -> None:
        self.extra = extra or {}
        diagnostics = ""
        validation = self.extra.get("validation")
        if isinstance(validation, dict):
            failed = next((row for row in validation.get("steps") or [] if row.get("status") != "PASS"), None)
            if failed:
                diagnostics = "\n" + str(failed.get("stderrTail") or failed.get("stdoutTail") or "")
        super().__init__(f"{code}: {detail}{diagnostics}")
        self.code = code
        self.detail = detail


def _load_json(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def _write_json(path: Path, value: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def _semantic_closure(universe: dict[str, Any]) -> dict[str, Any]:
    accounting = universe.get("accounting") or {}
    return {
        "state": universe.get("state"),
        "candidateCount": int(accounting.get("candidateCount") or 0),
        "mustChange": int(accounting.get("mustChange") or 0),
        "doNotTouch": int(accounting.get("doNotTouch") or 0),
        "unknown": int(accounting.get("unknown") or 0),
    }


def reverify_receipt(repo: Path, receipt: dict[str, Any], store: Path) -> None:
    drifted = drifted_paths(repo, receipt["sourceTreeAfter"])
    if drifted:
        raise OperationServiceRefusal("RECEIPT_SOURCE_DRIFTED", "Changed since this receipt was written: " + ", ".join(drifted))
    try:
        reverify(repo, receipt["independentVerification"], store)
    except VerifyFailure as error:
        raise OperationServiceRefusal(error.code, error.detail) from error


def _validation_from_intent(repo: Path, language: str, identity: dict[str, Any], details: dict[str, Any]) -> dict[str, Any]:
    # Public intents may describe the change, never arbitrary commands.  The
    # operation runtime owns validation routing and always executes argv
    # directly without a shell.
    return route_validation_plan(repo, language, identity)


class OperationService:
    def __init__(self, repository: str | Path, state_dir: str | Path | None = None) -> None:
        self.repository = Path(repository).resolve()
        self.state_dir = Path(state_dir).resolve() if state_dir else self.repository / ".akasha/operation-service/v0"
        self.plan_dir = self.state_dir / "plans"
        self.receipt_dir = self.state_dir / "receipts"
        self.verification_dir = self.state_dir / "verification"
        explicit_registry = os.environ.get("AKASHA_OPERATION_REGISTRY")
        adjacent_registry = Path(__file__).resolve().with_name("operation-registry.v0.json")
        source_registry = Path(__file__).resolve().parents[1] / "schemas/operation-registry.v0.json"
        registry_path = Path(explicit_registry).resolve() if explicit_registry else adjacent_registry if adjacent_registry.is_file() else source_registry
        self.registry = _load_json(registry_path)

    def _write_plan(self, plan: dict[str, Any]) -> None:
        _write_json(self.plan_dir / f"{plan['patchPlanId']}.json", plan)

    def preview_public_f2(self, payload: dict[str, Any]) -> dict[str, Any]:
        # Internal transport from the shared schema-validating public runtime.
        intent = compile_public_f2(self.repository, payload["intent"], payload["resolvedTarget"],
                                   repository_identity(self.repository), self.registry, self.state_dir)
        result = self.preview(intent)
        result["status"] = "NO_OP_ALREADY_COMPLIANT" if result["unknown"] == 0 and result["rawRecipeCount"] == 0 else result["executionReadiness"]["state"]
        return result

    def compile_public_intent(self, intent: dict[str, Any], target: dict[str, Any]) -> dict[str, Any]:
        identity = repository_identity(self.repository)
        if intent['operation'] == 'API_CALL_PATTERN_MIGRATION':
            return compile_public_f2(self.repository, intent, target, identity, self.registry, self.state_dir)
        return compile_bound_intent(self.repository, intent, target, identity)

    def preview_public(self, payload: dict[str, Any]) -> dict[str, Any]:
        result = self.preview(self.compile_public_intent(payload['intent'], payload['resolvedTarget']))
        result['status'] = 'NO_OP_ALREADY_COMPLIANT' if result['executionReadiness']['state'] == 'READY' and result['unknown'] == 0 and result['rawRecipeCount'] == 0 and result['pathActions'] == 0 else result['executionReadiness']['state']
        return result

    def validate_public_composition(self, steps: list[dict[str, Any]]) -> None:
        if not 1 <= len(steps) <= 4:
            raise PublicCompilerRefusal('PUBLIC_PATCH_ARITY_REFUSED', 'Supply one to four public intents before duplicate coalescing.')
        for index, left in enumerate(steps):
            for right in steps[index + 1:]:
                operations = {left['intent']['operation'], right['intent']['operation']}
                if operations != {'RENAME_SYMBOL', 'CHANGE_CONTRACT_OR_SIGNATURE'}:
                    continue
                keys = ('path', 'canonicalSymbol', 'line1Based', 'language', 'sourceSha256')
                if all(left['resolvedTarget'].get(key) == right['resolvedTarget'].get(key) for key in keys):
                    raise PublicCompilerRefusal('SAME_TARGET_COMPOSITION_EXPLICITLY_UNSUPPORTED', 'Rename and Contract on one resolved symbol require an explicit composite compiler; preview them individually.')

    def preview_public_patch(self, payload: dict[str, Any]) -> dict[str, Any]:
        steps = payload['steps']
        self.validate_public_composition(steps)
        # Exact compiled engineering-intent equality is duplicate request
        # normalization, not permission to merge distinct semantic writes.
        intents = []
        seen = set()
        for row in steps:
            intent = self.compile_public_intent(row['intent'], row['resolvedTarget'])
            identity = stable_digest(intent)
            if identity not in seen:
                seen.add(identity)
                intents.append(intent)
        return self.preview_patch(intents)

    def compile_public_f2_intent(self, intent: dict[str, Any]) -> dict[str, Any]:
        reference = (intent.get('target') or {}).get('targetRef')
        target = getattr(self, '_public_resolved_targets', {}).get(reference)
        if target is None:
            raise PublicCompilerRefusal('PUBLIC_TARGET_RESOLUTION_REQUIRED', 'Custom F2 targets must pass the shared public resolver.')
        return self.compile_public_intent(intent, target)

    def _write_receipt(self, receipt: dict[str, Any]) -> None:
        _write_json(self.receipt_dir / f"{receipt['receiptId']}.json", receipt)

    def _load_receipt(self, receipt_id: str) -> dict[str, Any]:
        path = self.receipt_dir / f"{receipt_id}.json"
        if not path.is_file():
            raise OperationServiceRefusal("RECEIPT_NOT_FOUND", receipt_id)
        return _load_json(path)

    def _custom(self) -> CustomOperationService:
        return CustomOperationService(self)

    def capabilities(self, target: dict[str, Any]) -> dict[str, Any]:
        language = str(target.get("language") or "").lower()
        operations = {
            operation: value["availability"].get(language, {"status": "UNAVAILABLE", "reason": "LANGUAGE_NOT_SUPPORTED"})
            for operation, value in self.registry["operations"].items()
        }
        aliases = {
            "rename": "RENAME_SYMBOL", "move": "MOVE_SYMBOL_OR_FILE",
            "change_contract": "CHANGE_CONTRACT_OR_SIGNATURE", "migrate_calls": "API_CALL_PATTERN_MIGRATION",
            "effect": "EFFECT_PROPAGATION", "propagate_family": "STRUCTURAL_SIBLING_FAMILY_PROPAGATION",
        }
        return {
            "schemaVersion": SERVICE_SCHEMA_VERSION,
            "target": target,
            "language": language,
            "capabilities": {name: operations[operation] for name, operation in aliases.items()},
            "operations": operations,
            "registrySchemaVersion": self.registry["schemaVersion"],
        }

    def _assert_available(self, operation: str, language: str) -> None:
        row = ((self.registry.get("operations") or {}).get(operation) or {}).get("availability", {}).get(language)
        if not row or row.get("status") != "AVAILABLE":
            raise OperationServiceRefusal(str((row or {}).get("reason") or "OPERATION_UNAVAILABLE"), f"{operation}/{language}")

    def _f2_subplan(self, intent: dict[str, Any], identity: dict[str, Any]) -> dict[str, Any]:
        details = intent.get("operationDetails") or {}
        context_row = dict(details.get("engineContext") or {})
        if not context_row:
            raise OperationServiceRefusal("F2_TARGET_DESCRIPTOR_REQUIRED", "bounded recipe/role configuration is absent")
        context_row["language"] = str(intent["language"])
        context_row["canonical_target"] = str(intent["target"])
        context_row["old_api_shape"] = str(intent["oldShape"])
        context_row["new_api_shape"] = str(intent["newShape"])
        context_row["repository_identity"] = {"commit": identity["commit"], "tree": identity["tree"]}
        context = ApiCallMigrationContext(**context_row)
        universe = build_api_call_candidate_universe(
            self.repository,
            context,
            details.get("semanticFacts") or {},
            provider_positives=set(details.get("providerPositives") or []),
            provider_evidence_supplied=bool(details.get("providerEvidenceSupplied")),
        )
        validation = _validation_from_intent(self.repository, context.language, identity, details)
        pack = build_api_call_migration_pack(self.repository, context, universe, [step["argv"] for step in validation.get("steps") or []])
        raw = pack.get("rawRecipes") or []
        affected = sorted({row["path"] for row in universe["candidates"] if row.get("status") == "MUST_CHANGE"})
        return {
            "enginePack": pack,
            "candidateUniverse": universe,
            "rawRecipes": raw,
            "pathLifecycleActions": [],
            "validationPlan": validation,
            "operationState": universe.get("migrationStateAccounting") or {},
            "affectedFiles": affected,
            "textualEdits": len(raw),
            "semanticNoTextParticipants": sum(1 for row in universe["candidates"] if row.get("status") == "MUST_CHANGE" and not row.get("textualEditRequired")),
            "dependencyClaims": {
                "readsSemanticIds": [intent["target"]], "writesSemanticIds": [],
                "readsPaths": affected, "writesPaths": sorted({row["path"] for row in raw}),
                "createsPaths": [], "deletesPaths": [],
            },
            "dependencyClaimsComplete": True,
        }

    def _move_subplan(self, intent: dict[str, Any], identity: dict[str, Any]) -> dict[str, Any]:
        details = intent.get("operationDetails") or {}
        try:
            context = MoveContext(
                language=str(intent["language"]), target_semantic_id=str(intent["target"]),
                source_path=str(details["sourcePath"]), destination_path=str(intent["destination"]),
                old_module=str(details["oldModule"]), new_module=str(details["newModule"]), symbol=str(details["symbol"]),
            )
        except KeyError as error:
            raise OperationServiceRefusal("MOVE_TARGET_DESCRIPTOR_REQUIRED", str(error)) from error
        source = self.repository / context.source_path
        destination = self.repository / context.destination_path
        if not source.exists() and destination.is_file():
            if context.language == "rust":
                # Presence alone is not a proof of a historical Rust relocation.
                # Preserve a truthful non-applicable state, never fabricate an
                # executable identity-verified no-op from two filesystem bits.
                raise OperationServiceRefusal("MOVE_SOURCE_ABSENT_DESTINATION_PRESENT",
                    "Move is non-applicable: source is absent and destination exists; no second relocation is planned.")
            candidate = {
                "candidateId": "MOVE-ALREADY-" + stable_digest({"target": context.target_semantic_id, "destination": context.destination_path})[:20],
                "path": context.destination_path, "status": "MUST_CHANGE", "operationState": "ALREADY_COMPLIANT",
                "operationRole": "DECLARATION_RELOCATION", "textualEditRequired": False,
                "semanticEvidence": [{"authority": "path_lifecycle", "destinationPresent": True, "sourceAbsent": True}],
                "negativeEvidence": [], "ownershipEvidence": [{"authority": "git_tracked_source"}],
            }
            universe = make_universe(
                universe_id="move-applied-" + stable_digest({"target": context.target_semantic_id, "destination": context.destination_path})[:20],
                operation_family="MOVE_SYMBOL_OR_FILE", target_semantic_id=context.target_semantic_id,
                builder="move_already_applied_path_state_v0", candidates=[candidate],
                candidate_sources=["source/destination path lifecycle state"],
                boundary=reconcile_program_boundary(
                    repo=self.repository, language=context.language, provider="move_already_applied_path_state_v0",
                    loaded_files=[], needles=[context.old_module],
                ),
            )
            validation = _validation_from_intent(self.repository, context.language, identity, details)
            pack = {
                "schemaVersion": "akasha.move_execution_pack.v0", "candidateUniverse": universe,
                "rawRecipes": [], "pathLifecycleActions": [], "executionReadiness": {"state": "READY"},
            }
            return {
                "enginePack": pack, "candidateUniverse": universe, "rawRecipes": [], "pathLifecycleActions": [],
                "validationPlan": validation, "operationState": {"state": "MOVE_ALREADY_APPLIED", "sourcePath": context.source_path, "destinationPath": context.destination_path, "symbol": context.symbol},
                "affectedFiles": [context.destination_path], "textualEdits": 0, "semanticNoTextParticipants": 1,
                "dependencyClaims": {"readsSemanticIds": [intent["target"]], "writesSemanticIds": [], "readsPaths": [context.destination_path], "writesPaths": [], "createsPaths": [], "deletesPaths": []},
                "dependencyClaimsComplete": True,
            }
        try:
            universe = build_move_candidate_universe(
                self.repository, context,
                provider_positives=set(details.get("providerPositives") or []),
                provider_evidence_supplied=bool(details.get("providerEvidenceSupplied")),
            )
        except RustModuleIdentityRefusal as error:
            raise OperationServiceRefusal(error.code,error.detail) from error
        validation = _validation_from_intent(self.repository, context.language, identity, details)
        try:
            pack = build_move_product_pack(self.repository, context, universe, validation)
        except ValidationPlanRefusal as error:
            raise OperationServiceRefusal(error.code, error.detail) from error
        raw = pack["rawRecipes"]
        affected = sorted({row["path"] for row in universe["candidates"] if row.get("status") == "MUST_CHANGE"} | {context.destination_path})
        return {
            "enginePack": pack,
            "candidateUniverse": universe,
            "rawRecipes": raw,
            "pathLifecycleActions": pack["pathLifecycleActions"],
            "validationPlan": validation,
            "operationState": {"sourcePath": context.source_path, "destinationPath": context.destination_path, "symbol": context.symbol},
            "affectedFiles": affected,
            "textualEdits": pack['summary']['textualEdits'],
            "semanticNoTextParticipants": pack["summary"]["semanticNoText"],
            "dependencyClaims": {
                "readsSemanticIds": [intent["target"]], "writesSemanticIds": [intent["target"]],
                "readsPaths": [context.source_path, *sorted({row["path"] for row in raw})],
                "writesPaths": sorted({row["path"] for row in raw}),
                "createsPaths": [context.destination_path], "deletesPaths": [context.source_path],
            },
            "dependencyClaimsComplete": True,
        }

    def _contract_subplan(self, intent: dict[str, Any], identity: dict[str, Any]) -> dict[str, Any]:
        details = intent.get("operationDetails") or {}
        validation = _validation_from_intent(self.repository, str(intent["language"]), identity, details)
        try:
            pack = build_contract_product_pack(
                self.repository,
                intent,
                validation,
                provider_positives=set(details.get("providerPositives") or []),
                provider_omissions=set(details.get("providerOmissions") or []),
            )
        except ContractRefusal as error:
            raise OperationServiceRefusal(error.code, error.detail) from error
        universe = pack["candidateUniverse"]
        raw = pack["rawRecipes"]
        affected = sorted({
            str(row["path"]) for row in universe["candidates"]
            if row.get("status") == "MUST_CHANGE" and row.get("textualEditRequired")
        })
        target_id = str((intent.get("target") or {}).get("canonicalSymbol") or intent.get("target"))
        state = pack["operationState"]
        return {
            "enginePack": pack,
            "candidateUniverse": universe,
            "rawRecipes": raw,
            "pathLifecycleActions": [],
            "validationPlan": validation,
            "operationState": state,
            "affectedFiles": affected,
            "textualEdits": len(raw),
            "semanticNoTextParticipants": int((state.get("counts") or {}).get("SEMANTIC_NO_TEXT") or 0),
            "previewDetails": {
                "contractFamily": pack["contractFamilyUniverse"]["accounting"],
                "callUniverse": pack["callUniverse"]["accounting"],
                "stateCounts": state["counts"],
            },
            "dependencyClaims": {
                "readsSemanticIds": [target_id],
                "writesSemanticIds": [target_id],
                "readsPaths": sorted({str(row["path"]) for row in universe["candidates"]}),
                "writesPaths": sorted({str(row["path"]) for row in raw}),
                "createsPaths": [],
                "deletesPaths": [],
            },
            "dependencyClaimsComplete": True,
        }

    def _rust_rename_subplan(self, intent: dict[str, Any], identity: dict[str, Any]) -> dict[str, Any]:
        """Adapt the existing Rust Rename provider/closure to the shared raw transaction."""
        details = intent.get("operationDetails") or {}
        try:
            position = Position.from_dict(details["position"])
            old_name = str(details["oldName"])
            new_name = str(details["newName"])
        except (KeyError, TypeError, ValueError) as error:
            raise OperationServiceRefusal("RUST_RENAME_TARGET_DESCRIPTOR_REQUIRED", str(error)) from error
        if old_name == new_name:
            candidate = {
                "candidateId": "REN-ALREADY-" + stable_digest({"target": intent["target"], "position": asdict(position)})[:20],
                "path": position.path,
                "status": "MUST_CHANGE",
                "operationState": "ALREADY_RENAMED", "role": "ROOT_DECLARATION",
                "span": {"kind":"LINE_UTF16_COLUMN", "start":{"line":position.line,"character":position.character},
                         "end":{"line":position.line,"character":position.character+len(old_name.encode('utf-16-le'))//2}},
                "textualEditRequired": False,
                "semanticEvidence": [{"authority": "requested_name_equals_current_name", "name": old_name}],
                "negativeEvidence": [],
                "ownershipEvidence": [{"authority": "rust_source_position", "line": position.line, "character": position.character}],
            }
            universe = make_universe(
                universe_id="rust-rename-applied-" + stable_digest({"target": intent["target"], "identity": identity})[:20],
                operation_family="RENAME_SYMBOL",
                target_semantic_id=str(intent["target"]),
                builder="rust_rename_already_compliant_v0",
                candidates=[candidate],
                candidate_sources=["requested/current symbol name equality at the canonical source position"],
                boundary=reconcile_program_boundary(
                    repo=self.repository, language="rust", provider="rust_rename_already_compliant_v0", loaded_files=[], needles=[],
                ),
            )
            validation = _validation_from_intent(self.repository, "rust", identity, details)
            readiness = preflight_raw_recipes(self.repository, []).readiness
            pack = {
                "schemaVersion": "akasha.rust_rename_execution_pack.v0",
                "operationFamily": "RENAME_SYMBOL",
                "candidateUniverse": universe,
                "nodes": [{"candidateId": candidate["candidateId"], "status": candidate["status"]}],
                "summary": {"reconciliation": {"sumMatchesUniverse": True}},
                "validation": {"commands": [step["argv"] for step in validation["steps"]], "rollbackOnFailure": True},
                "rawRecipes": [],
                "executionReadiness": readiness,
            }
            return {
                "enginePack": pack,
                "candidateUniverse": universe,
                "rawRecipes": [],
                "pathLifecycleActions": [],
                "validationPlan": validation,
                "operationState": {"state": "RENAME_ALREADY_COMPLIANT", "from": old_name, "to": new_name, "position": asdict(position)},
                "affectedFiles": [position.path],
                "textualEdits": 0,
                "semanticNoTextParticipants": 1,
                "dependencyClaims": {
                    "readsSemanticIds": [intent["target"]], "writesSemanticIds": [],
                    "readsPaths": [position.path], "writesPaths": [], "createsPaths": [], "deletesPaths": [],
                },
                "dependencyClaimsComplete": True,
            }
        closure = build_closure(
            self.repository,
            position,
            old_name,
            new_name,
            Path(details["targetDir"]).resolve() if details.get("targetDir") else None,
            float(details.get("readinessTimeoutSeconds") or 120.0),
        )
        universe = closure["candidateUniverse"]
        raw: list[dict[str, Any]] = []
        try:
            for index, row in enumerate(closure.get("mustChange") or []):
                source = row.get("sourceCoordinateEvidence") or {}
                raw.append(
                    compile_raw_recipe(
                        self.repository,
                        recipe_id=f"REN-{index:04d}",
                        operation="RENAME_SYMBOL",
                        candidate_id=str(row["candidateId"]),
                        path=str(row["path"]),
                        coordinate={"kind": source.get("kind"), "start": row["range"]["start"], "end": row["range"]["end"]},
                        preimage=str(row.get("oldText") or old_name),
                        replacement=str(row.get("newText") or new_name),
                        semantic_evidence=list(row.get("evidenceRefIds") or []),
                        preview={"semanticRange": row["range"]},
                    )
                )
            # Positive DNT is checked against exact bytes but never submitted.
            for index, row in enumerate(closure.get("doNotTouch") or []):
                source = row.get("sourceCoordinateEvidence") or {}
                compile_raw_recipe(
                    self.repository,
                    recipe_id=f"DNT-{index:04d}",
                    operation="RENAME_SYMBOL_PROTECTED_CHECK",
                    candidate_id=str(row["candidateId"]),
                    path=str(row["path"]),
                    coordinate={"kind": source.get("kind"), "start": row["range"]["start"], "end": row["range"]["end"]},
                    preimage=str(row.get("text") or old_name),
                    replacement=str(row.get("text") or old_name),
                    semantic_evidence=list(row.get("evidenceRefIds") or []),
                )
            readiness = preflight_raw_recipes(self.repository, raw).readiness
        except RawRecipeRefusal as error:
            raise OperationServiceRefusal(error.code, error.detail) from error
        validation = _validation_from_intent(self.repository, "rust", identity, details)
        nodes = [{"candidateId": row["candidateId"], "status": row["status"]} for row in universe["candidates"]]
        pack = {
            "schemaVersion": "akasha.rust_rename_execution_pack.v0",
            "operationFamily": "RENAME_SYMBOL",
            "candidateUniverse": universe,
            "nodes": nodes,
            "summary": {"reconciliation": {"sumMatchesUniverse": True}},
            "validation": {"commands": [step["argv"] for step in validation["steps"]], "rollbackOnFailure": True},
            "rawRecipes": raw,
            "executionReadiness": readiness,
        }
        affected = sorted({row["path"] for row in closure.get("mustChange") or []})
        return {
            "candidateCoordinates": {
                str(row["candidateId"]): {**(row.get("sourceCoordinateEvidence") or {}), **row["range"]}
                for key in ("mustChange", "doNotTouch", "unknown") for row in closure.get(key) or []
                if row.get("candidateId") and row.get("range")
            },
            "enginePack": pack,
            "candidateUniverse": universe,
            "rawRecipes": raw,
            "pathLifecycleActions": [],
            "validationPlan": validation,
            "operationState": {"from": old_name, "to": new_name, "position": asdict(position)},
            "affectedFiles": affected,
            "textualEdits": len(raw),
            "semanticNoTextParticipants": 0,
            "dependencyClaims": {
                "readsSemanticIds": [intent["target"]], "writesSemanticIds": [intent["target"]],
                "readsPaths": affected, "writesPaths": affected, "createsPaths": [], "deletesPaths": [],
            },
            "dependencyClaimsComplete": True,
        }

    def _rename_subplan(self, intent: dict[str, Any], identity: dict[str, Any]) -> dict[str, Any]:
        """Compile TypeScript/Python Rename through the shared product lifecycle."""
        details = intent.get("operationDetails") or {}
        validation = _validation_from_intent(self.repository, str(intent["language"]), identity, details)
        try:
            pack = build_rename_product_pack(self.repository, intent, validation)
        except RenameRefusal as error:
            raise OperationServiceRefusal(error.code, error.detail) from error
        universe = pack["candidateUniverse"]
        raw = pack["rawRecipes"]
        affected = sorted({str(row["path"]) for row in raw})
        target = intent.get("target") or {}
        target_id = str(target.get("canonicalSymbol") if isinstance(target, dict) else target)
        return {
            "enginePack": pack,
            "candidateUniverse": universe,
            "rawRecipes": raw,
            "pathLifecycleActions": [],
            "validationPlan": validation,
            "operationState": pack["operationState"],
            "affectedFiles": affected,
            "textualEdits": len(raw),
            "semanticNoTextParticipants": int(pack["operationState"]["counts"].get("SEMANTIC_NO_TEXT") or 0),
            "previewDetails": {
                "renameStateCounts": pack["operationState"]["counts"],
                "renameProvider": pack["providerEvidence"].get("provider"),
            },
            "dependencyClaims": {
                "readsSemanticIds": [target_id], "writesSemanticIds": [target_id],
                "readsPaths": sorted({str(row["path"]) for row in universe["candidates"]}),
                "writesPaths": affected, "createsPaths": [], "deletesPaths": [],
            },
            "dependencyClaimsComplete": True,
        }

    def _public_rename_equal_subplan(self, intent: dict[str, Any], identity: dict[str, Any]) -> dict[str, Any]:
        """A current, source-verified declaration already has the requested name.

        This proves only the identity no-op, not a fabricated full rename closure.
        The private anchor is produced by the public compiler, never caller JSON.
        """
        details = intent['operationDetails']
        anchor = details['nameEqualityAnchor']
        target_id = str(intent['target'])
        candidate = {
            'candidateId': 'REN-EQUAL-' + stable_digest(anchor)[:20],
            'path': anchor['path'], 'status': 'MUST_CHANGE',
            'operationState': 'ALREADY_RENAMED', 'role':'ROOT_DECLARATION', 'span':anchor['span'], 'textualEditRequired': False,
            'semanticEvidence': [{'authority': 'source_verified_declaration_name_equality', **anchor}],
            'negativeEvidence': [], 'ownershipEvidence': [{'authority': 'resolved_source_anchor'}],
        }
        universe = make_universe(universe_id='rename-equal-'+stable_digest(anchor)[:20],
            operation_family='RENAME_SYMBOL', target_semantic_id=target_id,
            builder='public_rename_name_equality_v1', candidates=[candidate],
            candidate_sources=['current source declaration equals requested name'],
            boundary=reconcile_program_boundary(repo=self.repository, language=intent['language'],
                provider='public_rename_name_equality_v1', loaded_files=[], needles=[]))
        validation = _validation_from_intent(self.repository, intent['language'], identity, details)
        pack = {'schemaVersion':'akasha.rename_identity_noop.v1',
                'candidateUniverse': universe, 'rawRecipes': [],
                'nodes':[{'candidateId':candidate['candidateId'],'status':candidate['status']}],
                'summary':{'reconciliation':{'sumMatchesUniverse':True}},
                'validation':{'commands':[step['argv'] for step in validation['steps']], 'rollbackOnFailure':True},
                'executionReadiness': preflight_raw_recipes(self.repository, []).readiness}
        return {'enginePack': pack, 'candidateUniverse': universe, 'rawRecipes': [],
            'pathLifecycleActions': [], 'validationPlan': validation,
            'operationState': {'state':'RENAME_ALREADY_APPLIED', 'from':anchor['name'], 'to':intent['newName']},
            'affectedFiles': [], 'textualEdits': 0, 'semanticNoTextParticipants': 1,
            'dependencyClaims': {'readsSemanticIds':[target_id], 'writesSemanticIds':[],
                'readsPaths':[anchor['path']], 'writesPaths':[], 'createsPaths':[], 'deletesPaths':[]},
            'dependencyClaimsComplete': True}

    def _build_subplan(self, intent: dict[str, Any], *, persist: bool = True) -> dict[str, Any]:
        validate_patch_intent(intent)
        operation, language = str(intent["operation"]), str(intent.get("language") or "")
        self._assert_available(operation, language)
        identity = repository_identity(self.repository)
        if operation == 'RENAME_SYMBOL' and (intent.get('operationDetails') or {}).get('nameEqualityAnchor'):
            specifics = self._public_rename_equal_subplan(intent, identity)
        elif operation == "API_CALL_PATTERN_MIGRATION":
            specifics = self._f2_subplan(intent, identity)
        elif operation == "MOVE_SYMBOL_OR_FILE":
            specifics = self._move_subplan(intent, identity)
        elif operation == "CHANGE_CONTRACT_OR_SIGNATURE":
            specifics = self._contract_subplan(intent, identity)
        elif operation == "RENAME_SYMBOL":
            specifics = self._rust_rename_subplan(intent, identity) if language == "rust" else self._rename_subplan(intent, identity)
        else:
            raise OperationServiceRefusal("OPERATION_ADAPTER_NOT_EXPOSED_V0", operation)
        universe = specifics["candidateUniverse"]
        closure = _semantic_closure(universe)
        gate = execution_gate(specifics["enginePack"], specifics["enginePack"].get("executionReadiness"))
        readiness = {
            "state": "READY" if gate["allowed"] else "REFUSED",
            "recipeCount": len(specifics["rawRecipes"]),
            "preflightPassed": bool((specifics["enginePack"].get("executionReadiness") or {}).get("state") == "READY"),
            "reason": None if gate["allowed"] else gate["code"],
        }
        plan: dict[str, Any] = {
            "schemaVersion": PLAN_SCHEMA_VERSION,
            "operation": operation, "target": intent["target"], "language": language,
            "repositoryIdentity": identity, "intent": intent, "semanticClosure": closure,
            "operationState": specifics["operationState"], "affectedFiles": specifics["affectedFiles"],
            "textualEdits": specifics["textualEdits"],
            "semanticNoTextParticipants": specifics["semanticNoTextParticipants"],
            "executionReadiness": readiness, "validationPlan": specifics["validationPlan"],
            "operationDetails": {
                "engineSchemaVersion": specifics["enginePack"]["schemaVersion"],
                **(specifics.get("previewDetails") or {}),
            },
            "candidateUniverse": universe, "rawRecipes": specifics["rawRecipes"],
            "pathLifecycleActions": specifics["pathLifecycleActions"],
            "dependencyClaims": specifics["dependencyClaims"],
            "dependencyClaimsComplete": specifics["dependencyClaimsComplete"],
        }
        plan["publicEvidence"] = freeze_candidate_evidence(self.repository, plan, specifics.get("candidateCoordinates"))
        plan["residue"], unclassified = plan_residue(self.repository, [intent], specifics["rawRecipes"], specifics["pathLifecycleActions"],
                                                     plan["publicEvidence"]["candidates"], operation)
        unclassified += rename_capture_unknowns(self.repository, intent, specifics["rawRecipes"])
        if unclassified:
            plan["candidateUniverse"] = add_unknown_candidates(universe, unclassified)
            plan["semanticClosure"] = _semantic_closure(plan["candidateUniverse"])
            plan["executionReadiness"] = {**readiness, "state": "REFUSED", "reason": "EXECUTION_REFUSED_UNKNOWN_CANDIDATES"}
            plan["publicEvidence"] = freeze_candidate_evidence(self.repository, plan, specifics.get("candidateCoordinates"))
        plan["summary"] = authoritative_plan_summary(plan)
        plan["planSha"] = stable_digest(plan)
        plan["planId"] = "PLAN-" + plan["planSha"][:24]
        if persist:
            _write_json(self.plan_dir / f"{plan['planId']}.json", plan)
        return plan

    def preview(self, intent: dict[str, Any]) -> dict[str, Any]:
        plan = self._build_subplan(intent)
        result = {key: plan[key] for key in (
            "planId", "operation", "target", "repositoryIdentity", "semanticClosure", "operationState",
            "affectedFiles", "textualEdits", "semanticNoTextParticipants", "executionReadiness", "validationPlan", "planSha", "operationDetails", "summary",
        )}
        result["residue"] = {"terms": [term["id"] for term in plan["residue"]["terms"]], "doNotTouch": plan["residue"]["doNotTouch"]}
        candidates = (plan.get("candidateUniverse") or {}).get("candidates") or []
        normalized = [{
            **row,
            # Legacy UI presentation state is retained as an alias, never role authority.
            "state": "ALREADY_COMPLIANT" if "ALREADY_COMPLIANT" in str(row.get("operationState") or "") else row["role"],
        } for row in plan["publicEvidence"]["candidates"]]
        # Advisory only: computed after the plan is frozen, so a hint never reaches the plan hash or a role.
        unknown_rows = [row for row in normalized if row["role"] == "UNKNOWN"]
        hints, result["siteScorer"] = suggest(self.repository, plan, unknown_rows)
        for row in unknown_rows:
            hint = hints[row["candidateId"]]
            diagnostic = next((item["code"] for item in result["siteScorer"]["diagnostics"] if item["candidateId"] in {None, row["candidateId"]}), None)
            row.update(lineText=hint["site"]["lineText"], suggestion=hint["suggestion"], suggestionDiagnostic=diagnostic)
        summary = plan["summary"]
        result.update({
            "language": plan["language"], "candidateCount": len(candidates),
            "mustChange": summary["mustChange"], "doNotTouch": summary["doNotTouch"],
            "unknown": summary["unknown"], "alreadyCompliant": summary["alreadyCompliant"],
            "semanticNoText": plan["semanticNoTextParticipants"], "rawRecipeCount": len(plan.get("rawRecipes") or []),
            "pathActions": len(plan.get("pathLifecycleActions") or []), "candidates": normalized,
            "mosaicProjection": {
                "mustNodeIds": [row["candidateId"] for row in normalized if row["state"] == "MUST_CHANGE"],
                "dntNodeIds": [row["candidateId"] for row in normalized if row["state"] == "DO_NOT_TOUCH"],
                "unknownNodeIds": [row["candidateId"] for row in normalized if row["state"] == "UNKNOWN"],
                "alreadyCompliantNodeIds": [row["candidateId"] for row in normalized if row["state"] == "ALREADY_COMPLIANT"],
                "affectedPaths": plan["affectedFiles"],
            },
        })
        return result

    def _load_plan(self, plan_id: str) -> dict[str, Any]:
        if not re.fullmatch(r"(?:PLAN|PATCHPLAN)-[A-F0-9]{24,64}", plan_id):
            raise OperationServiceRefusal("WRONG_IDENTIFIER_KIND", "Expected planId or patchPlanId, not a receipt or path.")
        path = self.plan_dir / f"{plan_id}.json"
        if not path.is_file():
            raise OperationServiceRefusal("PLAN_NOT_FOUND", plan_id)
        return _load_json(path)

    def _evidence_plan(self, plan_id: str) -> dict[str, Any]:
        plan = self._load_plan(plan_id)
        stamped = dict(plan)
        sha_key, id_key = ("patchPlanSha", "patchPlanId") if "patchPlanId" in plan else ("planSha", "planId")
        claimed = stamped.pop(sha_key, None)
        stored_id = stamped.pop(id_key, None)
        if stored_id != plan_id or claimed != stable_digest(stamped):
            raise OperationServiceRefusal("PLAN_SHA_MISMATCH", "Frozen plan evidence failed integrity verification.")
        return plan

    def list_plan_candidates(self, payload: dict[str, Any]) -> dict[str, Any]:
        return list_plan_candidates(self._evidence_plan(str(payload.get("planId") or "")),
                                    role=payload.get("role", "ANY"), operation_state=payload.get("operationState"),
                                    cursor=payload.get("cursor"), limit=payload.get("limit", 20))

    def explain_plan_candidate(self, payload: dict[str, Any]) -> dict[str, Any]:
        return explain_plan_candidate(self._evidence_plan(str(payload.get("planId") or "")), str(payload.get("candidateId") or ""))

    def _verifier(self, plan: dict[str, Any]) -> IndependentVerifier:
        if str(Path(plan["repositoryIdentity"]["root"]).resolve()) != str(self.repository) or "residue" not in plan:
            raise OperationServiceRefusal("SOURCE_DRIFT_AFTER_PREVIEW", "The plan was not built for this repository's working tree.")
        verifier = IndependentVerifier(self.repository, plan["intents"] if "intents" in plan else [plan["intent"]], plan["residue"], self.verification_dir)
        try:
            verifier.check_fresh()
        except VerifyFailure as error:
            raise OperationServiceRefusal(error.code, error.detail) from error
        return verifier

    def _assert_plan_gate(self, plan: dict[str, Any]) -> None:
        universe = plan.get("candidateUniverse") or {}
        try:
            readiness = preflight_raw_recipes(self.repository, plan["rawRecipes"]).readiness
        except RawRecipeRefusal as error:
            raise OperationServiceRefusal(error.code, error.detail) from error
        gate = execution_gate({
            "candidateUniverse": universe, "language": plan.get("language"), "rawRecipes": plan["rawRecipes"],
            "nodes": [{"candidateId": row.get("candidateId"), "status": row.get("status")} for row in universe.get("candidates") or []],
            "summary": {"reconciliation": {"sumMatchesUniverse": universe.get("accountingValid") is True}},
            "validation": {"commands": [step["argv"] for step in plan["validationPlan"]["steps"]],
                           "rollbackOnFailure": plan["validationPlan"]["rollbackOnFailure"]},
        }, readiness)
        if not gate["allowed"]:
            raise OperationServiceRefusal(gate["code"], str(gate.get("reason") or "The stored plan fails the execution gate."))

    def _confirmed(self, plan: dict[str, Any], confirm: str) -> dict[str, Any]:
        """Derive the plan a person confirmed. Drift is checked against the frozen pins before any span is read."""
        self._verifier(plan)
        try:
            return derive_confirmed_plan(self.repository, plan, confirm)
        except ConfirmRefusal as error:
            raise OperationServiceRefusal(error.code, error.detail) from error
        except RawRecipeRefusal as error:
            raise OperationServiceRefusal(error.code, error.detail) from error

    def execution_preflight(self, plan_id: str, confirm: str | None = None) -> dict[str, Any]:
        """Physical readiness report; execution retains all final native guards.

        Reuse the frozen-plan integrity reader and transaction's own preimage/
        path checker. No recipes or validation commands come from the caller.
        Writability probes are uniquely named and removed before returning.
        """
        plan = self._evidence_plan(plan_id)
        if confirm is not None:
            plan = self._confirmed(plan, confirm)
        if (plan.get('executionReadiness') or {}).get('state') != 'READY' or (plan.get('semanticClosure') or {}).get('unknown'):
            raise OperationServiceRefusal('EXECUTION_REFUSED_UNKNOWN_CANDIDATES', 'The frozen plan is not executable.')
        self._verifier(plan)
        try:
            checked = preflight_patch_inputs(self.repository, plan['rawRecipes'], plan['pathLifecycleActions'])
        except PathLifecycleRefusal as error:
            raise OperationServiceRefusal(error.code, error.detail, error.extra) from error
        directories = {self.repository}
        for relative in checked.affected_paths:
            destination = self.repository / relative
            if destination.exists() and not os.access(destination, os.W_OK):
                raise OperationServiceRefusal('REPOSITORY_NOT_WRITABLE', 'A planned destination is not writable.')
            parent = destination.parent
            while not parent.exists() and parent != self.repository:
                parent = parent.parent
            directories.add(parent)
        try:
            for directory in sorted(directories):
                with tempfile.NamedTemporaryFile(prefix='.akasha-preflight-', dir=directory, delete=True) as probe:
                    probe.write(b'preflight'); probe.flush()
        except OSError as error:
            raise OperationServiceRefusal('REPOSITORY_NOT_WRITABLE', 'A planned destination directory is not writable.') from error
        return {'schemaVersion': 'akasha.server_execution_preflight.v1', 'status': 'READY',
                'planId': plan_id, 'repositoryBound': True, 'planExists': True,
                'planReady': True, 'sourceIdentityCurrent': True, 'repositoryWritable': True,
                'preimages': checked.readiness, 'finalTransactionGuardsStillRequired': True}

    def execute(self, plan_id: str, confirm: str | None = None) -> dict[str, Any]:
        plan = self._load_plan(plan_id)
        stamped = dict(plan)
        claimed = stamped.pop("planSha", None)
        stamped.pop("planId", None)
        if claimed != stable_digest(stamped):
            raise OperationServiceRefusal("PLAN_SHA_MISMATCH", plan_id)
        if plan.get('operation')=='MOVE_SYMBOL_OR_FILE' and plan.get('language')=='rust':
            identity_error=identity_contract_error(plan.get('candidateUniverse') or {},'rust')
            if identity_error:
                raise OperationServiceRefusal(identity_error,'Rebuild this historical Rust Move plan with contextual identity evidence.')
        if confirm is not None:
            plan = self._confirmed(plan, confirm)
        if plan["executionReadiness"]["state"] != "READY" or plan["semanticClosure"]["unknown"]:
            raise OperationServiceRefusal(str(plan["executionReadiness"].get("reason") or "EXECUTION_REFUSED_UNKNOWN_CANDIDATES"), plan_id)
        verifier = self._verifier(plan)
        self._assert_plan_gate(plan)
        try:
            allowed_paths = set(plan.get("dependencyClaims", {}).get("writesPaths") or [])
            allowed_paths.update(plan.get("dependencyClaims", {}).get("createsPaths") or [])
            allowed_paths.update(plan.get("dependencyClaims", {}).get("deletesPaths") or [])
            planned_paths = {str(row.get("path")) for row in plan.get("rawRecipes") or [] if row.get("path")}
            for row in plan.get("pathLifecycleActions") or []:
                planned_paths.update(str(row[key]) for key in ("path", "sourcePath", "destinationPath") if row.get(key))
            unexpected_planned = sorted(planned_paths - allowed_paths)
            if unexpected_planned:
                raise OperationServiceRefusal("OUT_OF_SCOPE_MUTATION_PLANNED", ", ".join(unexpected_planned))
            transaction = apply_patch_transaction(
                self.repository, plan["rawRecipes"], plan["pathLifecycleActions"], plan["validationPlan"], verifier,
            )
        except PathLifecycleRefusal as error:
            raise OperationServiceRefusal(error.code, error.detail, error.extra) from error
        actual_paths = set(transaction["filesModified"]) | set(transaction["filesCreated"]) | set(transaction["filesDeleted"])
        for row in transaction["filesRelocated"]:
            actual_paths.update((str(row["sourcePath"]), str(row["destinationPath"])))
        candidates_by_path: dict[str, list[dict[str, Any]]] = {}
        for row in plan.get("candidateUniverse", {}).get("candidates") or []:
            if row.get("path"):
                candidates_by_path.setdefault(str(row["path"]), []).append(row)
        edited_candidate_ids = {str(row.get("candidateId")) for row in plan.get("rawRecipes") or [] if row.get("candidateId")}
        # A file may legitimately contain both exact target edits and positive
        # DNT sites. Raw byte recipes protect each DNT preimage; path-level
        # protection applies only when the entire file is outside the target.
        # Some semantic providers (notably rust-analyzer rename) do not carry a
        # textualEditRequired convenience flag, so recipe membership is the
        # authoritative proof that a MUST_CHANGE candidate edits the file.
        protected_paths = {
            path for path, rows in candidates_by_path.items()
            if any(row.get("status") == "DO_NOT_TOUCH" for row in rows)
            and not any(
                row.get("status") == "MUST_CHANGE"
                and (row.get("textualEditRequired") or str(row.get("candidateId")) in edited_candidate_ids)
                for row in rows
            )
        }
        protected_mutations = sorted(actual_paths & protected_paths)
        out_of_scope_mutations = sorted(actual_paths - allowed_paths)
        if protected_mutations or out_of_scope_mutations:
            raise OperationServiceRefusal(
                "MUTATION_SCOPE_CONTRACT_VIOLATED",
                json.dumps({"protected": protected_mutations, "outOfScope": out_of_scope_mutations}, sort_keys=True),
            )
        receipt: dict[str, Any] = {
            "schemaVersion": RECEIPT_SCHEMA_VERSION,
            "planSha": plan["planSha"], "operation": plan["operation"],
            "semanticClosure": plan["semanticClosure"], "executionReadiness": plan["executionReadiness"],
            "executedObligations": len(plan["rawRecipes"]) + len(plan["pathLifecycleActions"]),
            "filesModified": transaction["filesModified"], "filesCreated": transaction["filesCreated"],
            "filesDeleted": transaction["filesDeleted"], "filesRelocated": transaction["filesRelocated"],
            "protectedMutations": len(protected_mutations), "protectedMutationPaths": protected_mutations,
            "outOfScopeMutations": len(out_of_scope_mutations), "outOfScopeMutationPaths": out_of_scope_mutations,
            "validationResult": transaction["validationResult"],
            "independentVerification": transaction["independentVerification"],
            "sourceTreeBefore": transaction["sourceTreeBefore"], "sourceTreeAfter": transaction["sourceTreeAfter"],
            "status": "VERIFIED",
        }
        if "humanConfirmation" in plan:
            receipt.update(planId=plan_id, humanConfirmations=plan["humanConfirmation"]["confirmations"],
                           confirmedPlanSha=stable_digest(plan))
        receipt["receiptId"] = "RECEIPT-" + stable_digest(receipt)[:24]
        receipt["receiptSha"] = stable_digest(receipt)
        _write_json(self.receipt_dir / f"{receipt['receiptId']}.json", receipt)
        return receipt

    def verify(self, receipt_id: str) -> dict[str, Any]:
        path = self.receipt_dir / f"{receipt_id}.json"
        if not path.is_file():
            raise OperationServiceRefusal("RECEIPT_NOT_FOUND", receipt_id)
        receipt = _load_json(path)
        stamped = dict(receipt)
        claimed = stamped.pop("receiptSha", None)
        valid = claimed == stable_digest(stamped) and receipt.get("status") == "VERIFIED"
        if valid:
            reverify_receipt(self.repository, receipt, self.verification_dir)
        return {"receiptId": receipt_id, "status": "VERIFIED" if valid else "INVALID_RECEIPT", "receiptShaValid": valid}

    def preview_patch(self, intents: list[dict[str, Any]]) -> dict[str, Any]:
        subplans = [self._build_subplan(intent) for intent in intents]
        try:
            plan = compile_patch_plan(self.repository, intents, subplans)
        except PatchPlanRefusal as error:
            raise OperationServiceRefusal(error.code, error.detail) from error
        _write_json(self.plan_dir / f"{plan['patchPlanId']}.json", plan)
        return plan

    def list_custom(self) -> dict[str, Any]:
        return self._custom().list()

    def get_custom(self, name_or_id: str) -> dict[str, Any]:
        return self._custom().get(name_or_id)

    def validate_custom(self, definition: dict[str, Any]) -> dict[str, Any]:
        return self._custom().validate(definition)

    def preview_custom(self, payload: dict[str, Any]) -> dict[str, Any]:
        # Private envelope set by the common public runtime, never a definition field.
        self._public_resolved_targets = payload.get('resolvedTargets') or {}
        values = payload.get("parameterValues") or {}
        if payload.get("definition") is not None:
            return self._custom().preview(payload["definition"], values)
        return self._custom().preview_saved(str(payload.get("name") or payload.get("operationId") or ""), values)

    def save_custom(self, payload: dict[str, Any]) -> dict[str, Any]:
        return self._custom().save(payload.get("definition") or payload, origin=str(payload.get("origin") or "LOCAL"), repository_write_approved=payload.get("repositoryWriteApproved") is True)

    def execute_custom(self, patch_plan_id: str) -> dict[str, Any]:
        return self._custom().execute(patch_plan_id)

    def verify_custom(self, receipt_id: str) -> dict[str, Any]:
        return self._custom().verify(receipt_id)

    def delete_custom(self, name_or_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        return self._custom().delete(name_or_id, repository_write_approved=payload.get("repositoryWriteApproved") is True)

    def execute_patch(self, patch_plan_id: str) -> dict[str, Any]:
        plan = self._load_plan(patch_plan_id)
        try:
            receipt = execute_patch_plan(self.repository, plan, self.verification_dir)
        except PatchPlanRefusal as error:
            raise OperationServiceRefusal(error.code, error.detail) from error
        _write_json(self.receipt_dir / f"{receipt['receiptId']}.json", receipt)
        return receipt

    def verify_patch(self, receipt_id: str) -> dict[str, Any]:
        path = self.receipt_dir / f"{receipt_id}.json"
        if not path.is_file():
            raise OperationServiceRefusal("RECEIPT_NOT_FOUND", receipt_id)
        return verify_patch_receipt(self.repository, _load_json(path), self.verification_dir)


def main() -> int:
    parser = argparse.ArgumentParser(description="Akasha common operation service v0")
    parser.add_argument("command", choices=(
        "capabilities", "preview", "preview-public-f2", "preview-public", "preview-public-patch", "execute", "verify", "preview-patch", "execute-patch", "verify-patch",
        "list-custom", "get-custom", "validate-custom", "preview-custom", "save-custom", "execute-custom", "verify-custom", "delete-custom",
        "list-plan-candidates", "explain-plan-candidate", "execution-preflight",
    ))
    parser.add_argument("--repo", required=True)
    parser.add_argument("--state-dir")
    parser.add_argument("--input", help="JSON input file for capabilities/preview/preview-patch")
    parser.add_argument("--id", help="plan or receipt id")
    parser.add_argument("--confirm", help="execute/execution-preflight: <candidateId>[:keep][,...] confirmed by a person")
    args = parser.parse_args()
    service = OperationService(args.repo, args.state_dir)
    try:
        payload = _load_json(Path(args.input)) if args.input else {}
        if args.command == "capabilities": result = service.capabilities(payload)
        elif args.command == "preview": result = service.preview(payload)
        elif args.command == "preview-public-f2": result = service.preview_public_f2(payload)
        elif args.command == "preview-public": result = service.preview_public(payload)
        elif args.command == "preview-public-patch": result = service.preview_public_patch(payload)
        elif args.command == "execution-preflight": result = service.execution_preflight(str(args.id), args.confirm)
        elif args.command == "execute": result = service.execute(str(args.id), args.confirm)
        elif args.command == "verify": result = service.verify(str(args.id))
        elif args.command == "preview-patch": result = service.preview_patch(payload.get("intents") or [])
        elif args.command == "execute-patch": result = service.execute_patch(str(args.id))
        elif args.command == "verify-patch": result = service.verify_patch(str(args.id))
        elif args.command == "list-custom": result = service.list_custom()
        elif args.command == "get-custom": result = service.get_custom(str(args.id or payload.get("name") or ""))
        elif args.command == "validate-custom": result = service.validate_custom(payload.get("definition") or payload)
        elif args.command == "preview-custom": result = service.preview_custom(payload)
        elif args.command == "save-custom": result = service.save_custom(payload)
        elif args.command == "execute-custom": result = service.execute_custom(str(args.id))
        elif args.command == "verify-custom": result = service.verify_custom(str(args.id))
        elif args.command == "list-plan-candidates": result = service.list_plan_candidates(payload)
        elif args.command == "explain-plan-candidate": result = service.explain_plan_candidate(payload)
        else: result = service.delete_custom(str(args.id or payload.get("name") or ""), payload)
        print(json.dumps(result, indent=2, sort_keys=True))
        return 0
    except (OperationServiceRefusal, CustomOperationRefusal, PlanEvidenceRefusal, PublicCompilerRefusal, PatchPlanRefusal, RustAnalyzerNotReady) as error:
        print(json.dumps({"status": "REFUSED", "reason": error.code, "detail": error.detail,
                         **({"expectedInput":error.expected_input} if getattr(error,'expected_input',None) else {}),
                         **({"evidence": error.extra} if getattr(error, "extra", None) else {}),
                         # Native evidence for the local diagnostic file; the CLI never publishes it.
                         **({"diagnostic": error.diagnostic} if getattr(error, "diagnostic", None) else {})}, indent=2))
        return 8


if __name__ == "__main__":
    raise SystemExit(main())
