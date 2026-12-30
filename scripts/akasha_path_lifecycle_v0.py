from __future__ import annotations

"""Canonical path lifecycle and whole-patch transaction.

Raw recipes continue to own existing-file bytes.  This module adds explicit
create/delete/relocate ownership and commits both kinds of mutation once, from
one immutable preflight snapshot.
"""

import base64
import hashlib
import json
import os
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterable

from akasha_raw_recipe_v0 import RawPreflightPlan, RawRecipeRefusal, _atomic_replace, preflight_raw_recipes, sha_bytes
from akasha_independent_verify_v1 import IndependentVerifier, VerifyFailure
from akasha_validation_plan_v0 import ValidationPlanRefusal, execute_validation_plan, failure_summary, validate_validation_plan


SCHEMA_VERSION = "akasha.move_path_lifecycle.v0"
ACTION_TYPES = {"MODIFY_FILE", "CREATE_FILE", "DELETE_FILE", "RELOCATE_FILE"}


class PathLifecycleRefusal(RuntimeError):
    def __init__(self, code: str, detail: str, extra: dict[str, Any] | None = None) -> None:
        super().__init__(f"{code}: {detail}")
        self.code = code
        self.detail = detail
        self.extra = extra or {}

    def as_dict(self) -> dict[str, Any]:
        return {"state": "REFUSED", "reason": self.code, "detail": self.detail, **self.extra}


def _canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def digest(value: Any) -> str:
    return hashlib.sha256(_canonical(value).encode("utf-8")).hexdigest().upper()


def _safe_path(repo: Path, relative: str, *, must_exist: bool | None = None) -> Path:
    rel = str(relative).replace("\\", "/")
    if not rel or rel.startswith("/") or ".." in Path(rel).parts:
        raise PathLifecycleRefusal("PATH_OUTSIDE_REPOSITORY", rel)
    root = repo.resolve()
    path = (root / rel).resolve(strict=False)
    try:
        path.relative_to(root)
    except ValueError as error:
        raise PathLifecycleRefusal("PATH_OUTSIDE_REPOSITORY", rel) from error
    if must_exist is True and not path.is_file():
        raise PathLifecycleRefusal("PATH_SOURCE_MISSING", rel)
    if must_exist is False and path.exists():
        raise PathLifecycleRefusal("PATH_DESTINATION_COLLISION", rel)
    return path


def make_path_action(action_type: str, **fields: Any) -> dict[str, Any]:
    if action_type not in ACTION_TYPES:
        raise PathLifecycleRefusal("PATH_ACTION_UNKNOWN", action_type)
    action = {"schemaVersion": SCHEMA_VERSION, "actionType": action_type, **fields}
    action["pathActionSha256"] = digest(action)
    return action


def validate_path_action(action: dict[str, Any]) -> None:
    if action.get("schemaVersion") != SCHEMA_VERSION or action.get("actionType") not in ACTION_TYPES:
        raise PathLifecycleRefusal("PATH_ACTION_SCHEMA_UNSUPPORTED", str(action.get("schemaVersion")))
    stamped = dict(action)
    claimed = stamped.pop("pathActionSha256", None)
    if claimed != digest(stamped):
        raise PathLifecycleRefusal("PATH_ACTION_SHA_MISMATCH", str(action.get("actionId") or action.get("path")))


@dataclass(frozen=True)
class FileState:
    content: bytes | None
    mode: int | None


@dataclass(frozen=True)
class PathPreflightPlan:
    repository: Path
    raw: RawPreflightPlan
    actions: tuple[dict[str, Any], ...]
    originals: dict[str, FileState]
    outputs: dict[str, FileState]
    affected_paths: tuple[str, ...]
    readiness: dict[str, Any]


def _read_state(path: Path) -> FileState:
    if not path.exists():
        return FileState(None, None)
    if not path.is_file():
        raise PathLifecycleRefusal("PATH_NOT_REGULAR_FILE", str(path))
    return FileState(path.read_bytes(), stat.S_IMODE(path.stat().st_mode))


def _state_row(state: FileState) -> dict[str, Any]:
    return {
        "exists": state.content is not None,
        "sha256": sha_bytes(state.content) if state.content is not None else None,
        "mode": state.mode,
    }


def source_tree_identity(repo: Path, states: dict[str, FileState]) -> dict[str, Any]:
    def git_value(rev: str) -> str | None:
        import subprocess
        result = subprocess.run(
            ["git", "-c", f"safe.directory={repo.resolve()}", "rev-parse", rev],
            cwd=repo,
            text=True,
            encoding="utf-8",
            errors="replace",
            capture_output=True,
        )
        return result.stdout.strip() if result.returncode == 0 else None
    rows = {path: _state_row(state) for path, state in sorted(states.items())}
    return {"commit": git_value("HEAD"), "gitTree": git_value("HEAD^{tree}"), "affectedPaths": rows, "affectedDigest": digest(rows)}


def drifted_paths(repo: str | Path, source_tree: dict[str, Any]) -> list[str]:
    root = Path(repo).resolve()
    return sorted(
        relative for relative, row in (source_tree.get("affectedPaths") or {}).items()
        if _state_row(_read_state(_safe_path(root, relative)))["sha256"] != row.get("sha256")
    )


def _decode_created(action: dict[str, Any]) -> bytes:
    try:
        content = base64.b64decode(str(action["createdBytesBase64"]), validate=True)
    except Exception as error:  # noqa: BLE001
        raise PathLifecycleRefusal("CREATE_BYTES_INVALID", str(action.get("path"))) from error
    if sha_bytes(content) != str(action.get("createdSha256") or "").upper():
        raise PathLifecycleRefusal("CREATE_SHA_MISMATCH", str(action.get("path")))
    return content


def preflight_patch_inputs(
    repo: str | Path,
    raw_recipes: Iterable[dict[str, Any]],
    path_actions: Iterable[dict[str, Any]],
) -> PathPreflightPlan:
    root = Path(repo).resolve()
    try:
        raw = preflight_raw_recipes(root, raw_recipes)
    except RawRecipeRefusal as error:
        raise PathLifecycleRefusal(error.code, error.detail, error.extra) from error
    actions = tuple(path_actions)
    for action in actions:
        validate_path_action(action)
    raw_paths = set(raw.outputs)
    lifecycle_owners: dict[str, str] = {}
    touched = set(raw_paths)
    for action in actions:
        kind = str(action["actionType"])
        if kind in {"MODIFY_FILE", "CREATE_FILE", "DELETE_FILE"}:
            touched.add(str(action["path"]).replace("\\", "/"))
        else:
            touched.add(str(action["sourcePath"]).replace("\\", "/"))
            touched.add(str(action["destinationPath"]).replace("\\", "/"))
    originals = {relative: _read_state(_safe_path(root, relative)) for relative in sorted(touched)}
    outputs = dict(originals)
    for relative, content in raw.outputs.items():
        outputs[relative] = FileState(content, originals[relative].mode)
    for action in actions:
        kind = str(action["actionType"])
        action_id = str(action.get("actionId") or action.get("pathActionSha256"))
        if kind == "MODIFY_FILE":
            path = str(action["path"]).replace("\\", "/")
            if path in lifecycle_owners:
                raise PathLifecycleRefusal("DUPLICATE_LIFECYCLE_OWNERSHIP", path)
            lifecycle_owners[path] = action_id
            source = originals[path]
            if source.content is None or sha_bytes(source.content) != str(action.get("sourceSha256") or "").upper():
                raise PathLifecycleRefusal("MODIFY_SOURCE_SHA_MISMATCH", path)
            if path not in raw_paths:
                raise PathLifecycleRefusal("MODIFY_WITHOUT_RAW_RECIPE", path)
        elif kind == "CREATE_FILE":
            path = str(action["path"]).replace("\\", "/")
            _safe_path(root, path, must_exist=False)
            if action.get("expectedAbsent") is not True:
                raise PathLifecycleRefusal("CREATE_ABSENCE_PROOF_REQUIRED", path)
            if path in lifecycle_owners or path in raw_paths:
                raise PathLifecycleRefusal("DUPLICATE_LIFECYCLE_OWNERSHIP", path)
            lifecycle_owners[path] = action_id
            outputs[path] = FileState(_decode_created(action), int(action.get("mode") or 0o644))
        elif kind == "DELETE_FILE":
            path = str(action["path"]).replace("\\", "/")
            source = originals[path]
            if source.content is None or sha_bytes(source.content) != str(action.get("sourceSha256") or "").upper():
                raise PathLifecycleRefusal("DELETE_SOURCE_SHA_MISMATCH", path)
            if path in lifecycle_owners or path in raw_paths:
                raise PathLifecycleRefusal("EDIT_DELETE_CONFLICT", path)
            lifecycle_owners[path] = action_id
            outputs[path] = FileState(None, None)
        else:
            source_path = str(action["sourcePath"]).replace("\\", "/")
            destination_path = str(action["destinationPath"]).replace("\\", "/")
            source = originals[source_path]
            _safe_path(root, source_path, must_exist=True)
            _safe_path(root, destination_path, must_exist=False)
            if source.content is None or sha_bytes(source.content) != str(action.get("sourceSha256") or "").upper():
                raise PathLifecycleRefusal("RELOCATE_SOURCE_SHA_MISMATCH", source_path)
            if action.get("destinationExpectedAbsent") is not True:
                raise PathLifecycleRefusal("RELOCATE_DESTINATION_ABSENCE_REQUIRED", destination_path)
            if source_path in lifecycle_owners or destination_path in lifecycle_owners:
                raise PathLifecycleRefusal("DUPLICATE_LIFECYCLE_OWNERSHIP", f"{source_path}->{destination_path}")
            if source_path in raw_paths or destination_path in raw_paths:
                raise PathLifecycleRefusal("EDIT_RELOCATE_REQUIRES_COMPOSITE_COMPILER", f"{source_path}->{destination_path}")
            lifecycle_owners[source_path] = action_id
            lifecycle_owners[destination_path] = action_id
            outputs[source_path] = FileState(None, None)
            outputs[destination_path] = FileState(source.content, source.mode)
    readiness = {
        "state": "READY",
        "marker": "RAW_PATH_PREFLIGHT_COMPLETE",
        "rawRecipes": len(raw.recipes),
        "pathActions": len(actions),
        "affectedPaths": len(touched),
        "logicalTreeDigest": digest({path: _state_row(state) for path, state in sorted(outputs.items())}),
    }
    return PathPreflightPlan(root, raw, actions, originals, outputs, tuple(sorted(touched)), readiness)


def _restore(plan: PathPreflightPlan) -> None:
    for relative in sorted(plan.affected_paths, key=lambda value: (value.count("/"), value), reverse=True):
        path = _safe_path(plan.repository, relative)
        original = plan.originals[relative]
        if path.exists():
            path.unlink()
        if original.content is not None:
            path.parent.mkdir(parents=True, exist_ok=True)
            _atomic_replace(path, original.content)
            if original.mode is not None:
                os.chmod(path, original.mode)
    # Remove only empty directories introduced by destination paths.
    for relative in sorted(plan.affected_paths, key=lambda value: value.count("/"), reverse=True):
        parent = _safe_path(plan.repository, relative).parent
        while parent != plan.repository:
            try:
                parent.rmdir()
            except OSError:
                break
            parent = parent.parent


def apply_patch_transaction(
    repo: str | Path,
    raw_recipes: Iterable[dict[str, Any]],
    path_actions: Iterable[dict[str, Any]],
    validation_plan: dict[str, Any],
    verifier: IndependentVerifier,
    *,
    before_commit: Callable[[], None] | None = None,
) -> dict[str, Any]:
    try:
        validate_validation_plan(validation_plan)
        plan = preflight_patch_inputs(repo, raw_recipes, path_actions)
    except (ValidationPlanRefusal, PathLifecycleRefusal) as error:
        if isinstance(error, PathLifecycleRefusal):
            raise
        raise PathLifecycleRefusal(error.code, error.detail) from error
    if before_commit is not None:
        before_commit()
    # One barrier checks both expected presence and expected absence before any write.
    for relative, expected in plan.originals.items():
        current = _read_state(_safe_path(plan.repository, relative))
        if _state_row(current) != _state_row(expected):
            raise PathLifecycleRefusal("SOURCE_DRIFT_AFTER_PREFLIGHT", relative)
    source_before = source_tree_identity(plan.repository, plan.originals)
    try:
        verifier.capture_before(sorted(plan.outputs))
    except (RuntimeError, OSError, ValueError) as error:
        raise PathLifecycleRefusal("VERIFY_BASELINE_UNAVAILABLE", str(error)[-2000:]) from error
    validation: dict[str, Any] | None = None
    try:
        # Write final bytes first. Destinations were proven absent and no path has
        # more than one lifecycle owner. Deletes occur only after all writes land.
        for relative, state in sorted(plan.outputs.items()):
            if state.content is None:
                continue
            path = _safe_path(plan.repository, relative)
            path.parent.mkdir(parents=True, exist_ok=True)
            _atomic_replace(path, state.content)
            if state.mode is not None:
                os.chmod(path, state.mode)
        for relative, state in sorted(plan.outputs.items(), reverse=True):
            if state.content is None:
                path = _safe_path(plan.repository, relative)
                if path.exists():
                    path.unlink()
        validation = execute_validation_plan(plan.repository, validation_plan)
        if validation["status"] != "PASS":
            raise PathLifecycleRefusal("VALIDATION_FAILED", failure_summary(plan.repository, validation), {"validation": validation})
        verification = verifier.check_after()
    except Exception as error:
        _restore(plan)
        if isinstance(error, PathLifecycleRefusal):
            raise
        if isinstance(error, VerifyFailure):
            raise PathLifecycleRefusal(error.code, error.detail, {"locations": error.locations}) from error
        raise PathLifecycleRefusal("PATCH_TRANSACTION_FAILED", str(error)) from error
    after_states = {relative: _read_state(_safe_path(plan.repository, relative)) for relative in plan.affected_paths}
    source_after = source_tree_identity(plan.repository, after_states)
    actions = list(plan.actions)
    files_relocated = [
        {"sourcePath": row["sourcePath"], "destinationPath": row["destinationPath"]}
        for row in actions if row["actionType"] == "RELOCATE_FILE"
    ]
    return {
        "status": "VERIFIED",
        "marker": "RAW_PATH_TRANSACTION_PASS",
        "executionReadiness": plan.readiness,
        "rawRecipesApplied": len(plan.raw.recipes),
        "filesModified": sorted(set(plan.raw.outputs)),
        "filesCreated": sorted(str(row["path"]) for row in actions if row["actionType"] == "CREATE_FILE"),
        "filesDeleted": sorted(str(row["path"]) for row in actions if row["actionType"] == "DELETE_FILE"),
        "filesRelocated": files_relocated,
        "validationResult": validation,
        "independentVerification": verification,
        "sourceTreeBefore": source_before,
        "sourceTreeAfter": source_after,
    }


__all__ = [
    "ACTION_TYPES",
    "PathLifecycleRefusal",
    "apply_patch_transaction",
    "digest",
    "drifted_paths",
    "make_path_action",
    "preflight_patch_inputs",
    "source_tree_identity",
    "validate_path_action",
]
