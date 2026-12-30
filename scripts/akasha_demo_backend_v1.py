from __future__ import annotations

"""Deterministic Akasha V1 backend demo orchestration.

This module owns fixture materialization only.  Planning, execution,
validation, verification, classification, and receipts are delegated to the
ordinary OperationService and CustomOperationService implementations.
"""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from akasha_operation_service_v0 import OperationService, OperationServiceRefusal
from akasha_patch_plan_v0 import make_patch_intent, repository_identity
from akasha_custom_operation_v1 import CustomOperationRefusal
from akasha_repeat_preview_v1 import classify_repeat_preview, source_snapshot


SCHEMA = "akasha.demo_backend.v1"
IDENTITY = {
    "repositoryId": "akasha-v1-demo",
    "canonicalRootFingerprint": "B68E9ADA4010066F304C6098901FC07E5A54349D91F1FB9B5696C02FB2EAFF19",
}
SCENARIOS = {"base", "rename", "move", "contract", "f2", "custom", "unknown", "all"}
LANGUAGES = ("typescript", "python", "rust")


def _json(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def _write(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def _run(argv: list[str], cwd: Path, *, check: bool = True) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    env["GIT_CONFIG_GLOBAL"] = os.devnull
    result = subprocess.run(argv, cwd=cwd, env=env, text=True, encoding="utf-8", errors="replace", capture_output=True)
    if check and result.returncode:
        raise RuntimeError(f"{' '.join(argv)} failed ({result.returncode}): {result.stderr[-4000:]}")
    return result


def template_root() -> Path:
    explicit = os.environ.get("AKASHA_DEMO_TEMPLATE")
    if explicit:
        root = Path(explicit).resolve()
    else:
        package_root = Path(__file__).resolve().parents[2] if Path(__file__).resolve().parent.name == "core4" else Path(__file__).resolve().parents[1]
        root = package_root / "examples" / "akasha-v1-demo"
    if not (root / "demo-manifest.json").is_file():
        raise RuntimeError(f"AKASHA_DEMO_TEMPLATE_MISSING: {root}")
    return root


def default_demo_root() -> Path:
    return Path(os.environ.get("AKASHA_DEMO_ROOT", Path.home() / ".akasha" / "demo" / "akasha-v1-demo")).resolve()


def default_state_root() -> Path:
    return Path(os.environ.get("AKASHA_DEMO_STATE", Path.home() / ".akasha" / "demo" / "state")).resolve()


def _assert_demo_owned(path: Path) -> None:
    allowed = (Path.home() / ".akasha" / "demo").resolve()
    scratch = (Path.cwd() / ".tmp").resolve()
    resolved = path.resolve(strict=False)
    explicit = [Path(value).resolve(strict=False) for key in ("AKASHA_DEMO_ROOT", "AKASHA_DEMO_STATE") if (value := os.environ.get(key))]
    explicitly_owned = any(resolved == root or root in resolved.parents for root in explicit)
    if not explicitly_owned and resolved != allowed and allowed not in resolved.parents and resolved != scratch and scratch not in resolved.parents:
        raise RuntimeError(f"DEMO_RESET_OUTSIDE_OWNED_ROOT_REFUSED: {resolved}")


def _remove(path: Path) -> None:
    if not path.exists():
        return
    _assert_demo_owned(path)
    def retry(function: Any, target: str, _error: Any) -> None:
        os.chmod(target, 0o700)
        function(target)
    shutil.rmtree(path, onexc=retry)


def _link_dependencies(repo: Path, template: Path) -> dict[str, Any]:
    package_root = template.parents[1]
    # Source checkouts keep dependencies under the package root; npm commonly
    # hoists an installed package's dependencies beside it in the prefix-level
    # node_modules directory.  Select the first real TypeScript installation.
    candidates = [package_root / "node_modules", package_root.parent]
    source = next((row for row in candidates if (row / "typescript" / "package.json").is_file()), candidates[0])
    target = repo / "node_modules"
    if not (source / "typescript" / "package.json").is_file():
        return {"typescript": "UNAVAILABLE", "reason": "PACKAGED_TYPESCRIPT_DEPENDENCY_MISSING"}
    if target.exists():
        return {"typescript": "READY", "kind": "existing"}
    if os.name == "nt":
        result = _run(["cmd", "/c", "mklink", "/J", str(target), str(source)], repo, check=False)
        if result.returncode:
            return {"typescript": "UNAVAILABLE", "reason": result.stderr.strip() or result.stdout.strip()}
        kind = "junction"
    else:
        target.symlink_to(source, target_is_directory=True)
        kind = "symlink"
    return {"typescript": "READY", "kind": kind, "source": source.as_posix()}


def reset(scenario: str, repo: Path, state: Path) -> dict[str, Any]:
    if scenario not in SCENARIOS:
        raise RuntimeError(f"DEMO_SCENARIO_UNKNOWN: {scenario}")
    template = template_root()
    _remove(repo)
    _remove(state)
    repo.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(template, repo, ignore=shutil.ignore_patterns("README.md"))
    packaged_ignore = repo / "gitignore.demo"
    if packaged_ignore.is_file():
        shutil.copyfile(packaged_ignore, repo / ".gitignore")
        packaged_ignore.unlink()
    # The demo repository is relocatable, but custom-operation definitions are
    # repository-bound.  A stable explicit identity prevents the checkout path
    # (or its temporary directory name) from becoming part of that contract.
    _write(repo / ".akasha" / "repository-identity.json", IDENTITY)
    if scenario != "unknown":
        (repo / "python" / "unknown_refusal.py").unlink(missing_ok=True)
    _run(["git", "init", "--initial-branch=main"], repo)
    _run(["git", "config", "user.name", "Akasha Demo"], repo)
    _run(["git", "config", "user.email", "demo@akasha.invalid"], repo)
    _run(["git", "config", "core.autocrlf", "false"], repo)
    _run(["git", "add", "--all"], repo)
    _run(["git", "commit", "-m", "Akasha V1 deterministic demo baseline"], repo)
    dependency = _link_dependencies(repo, template)
    state.mkdir(parents=True, exist_ok=True)
    record = {
        "schemaVersion": SCHEMA,
        "status": "RESET",
        "scenario": scenario.upper() + "_READY" if scenario != "all" else "BASE",
        "repository": repo.as_posix(),
        "stateRoot": state.as_posix(),
        "sourceCommit": _run(["git", "rev-parse", "HEAD"], repo).stdout.strip(),
        "sourceTree": _run(["git", "rev-parse", "HEAD^{tree}"], repo).stdout.strip(),
        "dependencyResolution": dependency,
        "stalePlansCleared": True,
        "staleReceiptsCleared": True,
        "indexInvalidated": True,
    }
    _write(state / "demo-session.json", record)
    return record


def _rust_position(repo: Path, relative: str, needle: str) -> dict[str, Any]:
    text = (repo / relative).read_text(encoding="utf-8")
    offset = text.index(needle)
    line = text.count("\n", 0, offset)
    previous = text.rfind("\n", 0, offset)
    return {"path": relative, "line": line, "character": offset if previous < 0 else offset - previous - 1}


def run_public_f2(repo: Path, state: Path, mode: str, language: str = '') -> dict[str, Any]:
    """Use the same resolver/compiler/transaction path as an external client."""
    _assert_demo_owned(repo)
    node = os.environ.get('AKASHA_NODE_PATH') or shutil.which('node')
    if not node: raise RuntimeError('NODE_RUNTIME_MISSING')
    module_dir = Path(__file__).resolve().parent
    bundled = (module_dir.parent if module_dir.name == 'core4' else module_dir) / 'akasha-demo-public-f2-v2.cjs'
    source = Path(__file__).with_name('akasha-demo-public-f2-v2.ts')
    if bundled.is_file(): command = [node, str(bundled)]
    else:
        tsx = Path(__file__).parents[1] / 'node_modules/tsx/dist/cli.mjs'
        if not tsx.is_file(): raise RuntimeError('DEMO_PUBLIC_F2_ENTRY_UNAVAILABLE')
        command = [node, str(tsx), str(source)]
    command += ['--repo',str(repo),'--state',str(state),'--mode',mode,'--language',language,'--authorize-rust-load']
    result = _run(command,repo,check=False)
    if result.returncode: raise RuntimeError('DEMO_PUBLIC_F2_REFUSED: '+result.stderr[-2000:])
    return json.loads(result.stdout)


def build_intent(repo: Path, operation: str, language: str) -> dict[str, Any]:
    manifest = _json(repo / "demo-manifest.json")
    identity = repository_identity(repo)
    if operation == "rename":
        row = manifest["rename"][language]
        details: dict[str, Any] = {"oldName": row["oldName"]}
        target: Any = row["target"]
        if language == "rust":
            source = (repo / "rust/rename/mod.rs").read_text(encoding="utf-8")
            current_name = row["oldName"] if f"PaymentProcessor {{ fn {row['oldName']}" in source else row["newName"]
            target = str(row["target"]).rsplit("::", 1)[0] + "::" + current_name
            details.update({"oldName": current_name, "newName": row["newName"], "position": _rust_position(repo, "rust/rename/mod.rs", f"{current_name}(&self"), "targetDir": str(repo / ".akasha" / "rust-target"), "readinessTimeoutSeconds": 120})
        return make_patch_intent("RENAME_SYMBOL", target, language=language, newName=row["newName"], operationDetails=details)
    if operation == "move":
        row = manifest["move"][language]
        details = {"sourcePath": row["sourcePath"], "oldModule": row["oldModule"], "newModule": row["newModule"], "symbol": row["symbol"]}
        return make_patch_intent("MOVE_SYMBOL_OR_FILE", row["target"], language=language, destination=row["destination"], operationDetails=details)
    if operation == "contract":
        row = manifest["contract"][language]
        return make_patch_intent(
            "CHANGE_CONTRACT_OR_SIGNATURE", row["target"], language=language,
            delta={"kind": "INSERT_PARAMETER", "parameter": row["parameter"]},
            callerAdaptation={"kind": "INSERT_ARGUMENT", "expression": row["callerExpression"], "position": int(row.get("callerPosition", 0))},
            expectedRepositoryIdentity=identity, operationDetails={},
        )
    if operation == "f2":
        raise RuntimeError('DEMO_F2_USES_PUBLIC_RUNTIME_V2: resolve a public target via run_public_f2')
    if operation == "unknown":
        row = manifest["unknown"]
        return make_patch_intent("RENAME_SYMBOL", row["target"], language="python", newName=row["newName"], operationDetails={"oldName": row["oldName"]})
    raise RuntimeError(f"DEMO_OPERATION_UNKNOWN: {operation}")


def _candidate_state(row: dict[str, Any]) -> str:
    value = str(row.get("operationState") or row.get("migrationState") or "")
    return "ALREADY_COMPLIANT" if "ALREADY" in value else str(row.get("status") or "UNKNOWN")


def _node_id(path: str) -> str:
    return "FILE-" + hashlib.sha256(path.encode("utf-8")).hexdigest()[:20].upper()


def live_preview(service: OperationService, intent: dict[str, Any]) -> dict[str, Any]:
    preview = service.preview(intent)
    plan = service._load_plan(preview["planId"])
    candidates = (plan.get("candidateUniverse") or {}).get("candidates") or []
    normalized = []
    for row in candidates:
        path = str(row.get("path") or "")
        normalized.append({
            "candidateId": row.get("candidateId"), "nodeId": _node_id(path), "fileId": _node_id(path), "path": path,
            "state": _candidate_state(row), "textualEditRequired": bool(row.get("textualEditRequired")),
            "evidenceReferences": row.get("evidenceRefIds") or row.get("semanticEvidence") or [],
            "negativeEvidence": row.get("negativeEvidence") or [], "span": row.get("span") or row.get("range"),
        })
    counts = {key: sum(1 for row in normalized if row["state"] == key) for key in ("MUST_CHANGE", "DO_NOT_TOUCH", "UNKNOWN", "ALREADY_COMPLIANT")}
    projection = {key: [row["nodeId"] for row in normalized if row["state"] == state] for key, state in (("mustNodeIds", "MUST_CHANGE"), ("dntNodeIds", "DO_NOT_TOUCH"), ("unknownNodeIds", "UNKNOWN"), ("alreadyCompliantNodeIds", "ALREADY_COMPLIANT"))}
    projection["affectedFileIds"] = sorted({_node_id(path) for path in preview["affectedFiles"]})
    return {
        **preview,
        "language": intent["language"],
        "candidateCount": len(candidates), "mustChange": counts["MUST_CHANGE"], "doNotTouch": counts["DO_NOT_TOUCH"],
        "unknown": counts["UNKNOWN"], "alreadyCompliant": counts["ALREADY_COMPLIANT"],
        "semanticNoText": preview["semanticNoTextParticipants"], "rawRecipeCount": len(plan.get("rawRecipes") or []),
        "pathActions": len(plan.get("pathLifecycleActions") or []), "validationPlan": plan["validationPlan"],
        "candidates": normalized, "mosaicProjection": projection,
    }


def run_one(repo: Path, state: Path, operation: str, language: str) -> dict[str, Any]:
    if operation == 'f2':
        result = run_public_f2(repo,state,'f2',language)
        classification = classify_repeat_preview("API_CALL_PATTERN_MIGRATION", result["secondPreview"], result["receipt"], result["repeatEvidence"])
        result.update(repeatClassification=classification, idempotent=classification["accepted"])
        if not classification["accepted"]: result["status"] = "FAIL"
        return result
    service = OperationService(repo, state)
    intent = build_intent(repo, operation, language)
    before = repository_identity(repo)
    preview = live_preview(service, intent)
    if operation == "unknown":
        refused = None
        try:
            service.execute(preview["planId"])
        except OperationServiceRefusal as error:
            refused = error.code
        after = repository_identity(repo)
        before_status = _run(["git", "status", "--porcelain"], repo).stdout
        return {"operation": operation, "language": language, "preview": preview, "executionRefusal": refused, "zeroMutations": before["tree"] == after["tree"] and not before_status, "status": "PASS" if preview["unknown"] > 0 and preview["executionReadiness"]["state"] == "REFUSED" and refused and before["tree"] == after["tree"] and not before_status else "FAIL"}
    receipt = service.execute(preview["planId"])
    verified = service.verify(receipt["receiptId"])
    repeat_before = source_snapshot(repo)
    transactions_before = sorted(str(p.relative_to(state)) for p in state.rglob("receipts/*.json"))
    try:
        second = live_preview(OperationService(repo, state / "post"), build_intent(repo, operation, language))
    except OperationServiceRefusal as error:
        second = {"code": error.code}
    repeat_state = {
        "before": repeat_before, "after": source_snapshot(repo),
        "receiptShaValid": verified["receiptShaValid"], "executionAttempted": False,
        "transactionsBefore": transactions_before,
        "transactionsAfter": sorted(str(p.relative_to(state)) for p in state.rglob("receipts/*.json")),
    }
    if operation == "move":
        move = _json(repo / "demo-manifest.json")["move"][language]
        repeat_state.update(sourcePresent=(repo / move["sourcePath"]).exists(),
                            destinationPresent=(repo / move["destination"]).is_file())
    repeat_classification = classify_repeat_preview(intent["operation"], second, receipt, repeat_state)
    idempotent = repeat_classification["accepted"]
    status = "PASS" if preview["unknown"] == 0 and preview["executionReadiness"]["state"] == "READY" and receipt["status"] == "VERIFIED" and verified["receiptShaValid"] and idempotent else "FAIL"
    return {"operation": operation, "language": language, "preview": preview, "receipt": receipt, "verification": verified, "secondPreview": second, "repeatClassification": repeat_classification, "repeatEvidence": repeat_state, "idempotent": idempotent, "status": status}


def custom_parameters() -> dict[str, Any]:
    return {
        "typescriptTarget": {"canonicalTarget": "typescript/events.ts::emit", "repositoryIdentity": IDENTITY},
        "pythonTarget": {"canonicalTarget": "python/events.py::emit", "repositoryIdentity": IDENTITY},
        "rustTarget": {"canonicalTarget": "rust/events.rs::emit", "repositoryIdentity": IDENTITY},
    }


def run_custom(repo: Path, state: Path) -> dict[str, Any]:
    if _json(repo/'demo-manifest.json').get('schemaVersion') == 'akasha.demo_manifest.v2':
        return run_public_f2(repo,state,'custom')
    service = OperationService(repo, state)
    custom = service._custom()
    definition = _json(repo / "custom-operations" / "normalize-event-dispatch-v2.json")
    validation = custom.validate(definition)
    saved = custom.save(definition)
    preview = custom.preview(definition, custom_parameters())
    receipt = custom.execute(preview["patchPlanId"])
    verified = custom.verify(receipt["receiptId"])
    second = custom.preview(definition, custom_parameters())
    status = "PASS" if validation["status"] == "VALID" and preview["aggregate"]["unknown"] == 0 and receipt["status"] == "VERIFIED" and verified["receiptShaValid"] and second["aggregateStatus"] == "NO_OP_ALREADY_COMPLIANT" else "FAIL"
    return {"status": status, "validation": validation, "persistence": saved, "preview": preview, "receipt": receipt, "verification": verified, "secondPreview": second}


def run_optional_composition(repo: Path, state: Path) -> dict[str, Any]:
    service = OperationService(repo, state)
    custom = service._custom()
    manifest = _json(repo / "demo-manifest.json")
    definition = _json(repo / "custom-operations" / "rename-and-expand-payment-contract.json")
    parameters = {
        "renameTarget": {"canonicalTarget": manifest["rename"]["python"]["target"], "repositoryIdentity": IDENTITY},
        "contractTarget": {"canonicalTarget": manifest["contract"]["python"]["target"], "repositoryIdentity": IDENTITY},
    }
    validation = custom.validate(definition)
    preview = custom.preview(definition, parameters)
    receipt = custom.execute(preview["patchPlanId"])
    verified = custom.verify(receipt["receiptId"])
    second = custom.preview(definition, parameters)
    status = "PASS" if validation["status"] == "VALID" and preview["aggregate"]["unknown"] == 0 and receipt["status"] == "VERIFIED" and verified["receiptShaValid"] and second["aggregateStatus"] == "NO_OP_ALREADY_COMPLIANT" else "FAIL"
    return {"status": status, "validation": validation, "preview": preview, "receipt": receipt, "verification": verified, "secondPreview": second}


def smoke(repo: Path, state: Path, output: Path | None = None) -> dict[str, Any]:
    rows: list[dict[str, Any]] = []
    for operation in ("rename", "move", "contract", "f2"):
        for language in LANGUAGES:
            reset(operation, repo, state)
            rows.append(run_one(repo, state, operation, language))
    reset("custom", repo, state)
    custom = run_custom(repo, state)
    reset("custom", repo, state)
    optional_composition = run_optional_composition(repo, state)
    reset("unknown", repo, state)
    unknown = run_one(repo, state, "unknown", "python")
    core = all(row["status"] == "PASS" for row in rows)
    result = {
        "schemaVersion": SCHEMA,
        "status": "PASS" if core and custom["status"] == "PASS" and optional_composition["status"] == "PASS" and unknown["status"] == "PASS" else "FAIL",
        "markers": {
            "DEMO_BACKEND_CORE4_X3_PASS": core,
            "DEMO_BACKEND_CUSTOM_OPERATION_PASS": custom["status"] == "PASS" and optional_composition["status"] == "PASS",
            "DEMO_BACKEND_UNKNOWN_REFUSAL_PASS": unknown["status"] == "PASS",
            "DEMO_BACKEND_IDEMPOTENCE_PASS": core and custom["status"] == "PASS",
            "PACKAGED_DEMO_MOVE_REPEAT_STATE_PASS": all(row["status"] == "PASS" and row["repeatClassification"]["accepted"] for row in rows if row["operation"] == "move"),
            "DEMO_BACKEND_MOSAIC_PROJECTION_PASS": all(bool(row["preview"]["mosaicProjection"]) for row in rows),
            "AKASHA_DEMO_BACKEND_FULL_SMOKE_PASS": core and custom["status"] == "PASS" and optional_composition["status"] == "PASS" and unknown["status"] == "PASS",
        },
        "core4x3": rows,
        "customOperation": custom,
        "optionalComposition": optional_composition,
        "unknownRefusal": unknown,
    }
    if output:
        _write(output, result)
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description="Akasha V1 deterministic demo backend")
    parser.add_argument("command", choices=("reset", "materialize", "smoke"))
    parser.add_argument("scenario", nargs="?", default="all")
    parser.add_argument("--repo", default=str(default_demo_root()))
    parser.add_argument("--state-dir", default=str(default_state_root()))
    parser.add_argument("--output")
    args = parser.parse_args()
    repo, state = Path(args.repo).resolve(), Path(args.state_dir).resolve()
    try:
        result = smoke(repo, state, Path(args.output).resolve() if args.output else None) if args.command == "smoke" else reset(args.scenario, repo, state)
        print(json.dumps(result, indent=2, sort_keys=True))
        return 0 if result.get("status") in {"PASS", "RESET"} else 1
    except (OperationServiceRefusal, CustomOperationRefusal, RuntimeError) as error:
        print(json.dumps({"schemaVersion": SCHEMA, "status": "FAIL", "reason": getattr(error, "code", type(error).__name__), "detail": str(error)}, indent=2))
        return 8


if __name__ == "__main__":
    raise SystemExit(main())
