from __future__ import annotations

"""Typed, shared validation planning and execution for Akasha operations.

Operation adapters declare requirements.  This module is the only place that
normalizes, merges, and executes validation commands.  It never installs tools
or evaluates shell strings.
"""

import hashlib
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Iterable


SCHEMA_VERSION = "akasha.validation_plan.v0"
RESULT_SCHEMA_VERSION = "akasha.validation_result.v0"
STEP_CLASSES = {
    "COMPILE",
    "TYPECHECK",
    "FORMAT_CHECK",
    "LINT",
    "TEST",
    "CUSTOM_REPOSITORY_VALIDATION",
}


class ValidationPlanRefusal(RuntimeError):
    def __init__(self, code: str, detail: str) -> None:
        super().__init__(f"{code}: {detail}")
        self.code = code
        self.detail = detail


def _canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _digest(value: Any) -> str:
    return hashlib.sha256(_canonical(value).encode("utf-8")).hexdigest().upper()


def _plan_digest(value: Any) -> str:
    """Validation identity excludes the machine-local checkout root."""
    payload = json.loads(_canonical(value))
    identity = payload.get("repositoryIdentity")
    if isinstance(identity, dict):
        identity.pop("root", None)
    return _digest(payload)


def _stream_digest(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8", errors="replace")).hexdigest().upper()


def _safe_cwd(repo: Path, relative: str) -> Path:
    rel = str(relative or ".").replace("\\", "/")
    if rel.startswith("/") or ".." in Path(rel).parts:
        raise ValidationPlanRefusal("VALIDATION_CWD_OUTSIDE_ROOT", rel)
    target = (repo.resolve() / rel).resolve(strict=False)
    try:
        target.relative_to(repo.resolve())
    except ValueError as error:
        raise ValidationPlanRefusal("VALIDATION_CWD_OUTSIDE_ROOT", rel) from error
    if not target.is_dir():
        raise ValidationPlanRefusal("VALIDATION_CWD_NOT_FOUND", rel)
    return target


def make_validation_plan(
    *,
    language: str,
    repository_identity: dict[str, Any],
    steps: Iterable[dict[str, Any]],
    environment_assumptions: Iterable[str] = (),
    rollback_on_failure: bool = True,
) -> dict[str, Any]:
    normalized: list[dict[str, Any]] = []
    for index, value in enumerate(steps, 1):
        argv = [str(item) for item in value.get("argv") or []]
        if not argv:
            raise ValidationPlanRefusal("VALIDATION_STEP_EMPTY", str(value.get("stepId") or index))
        step_class = str(value.get("class") or "CUSTOM_REPOSITORY_VALIDATION")
        if step_class not in STEP_CLASSES:
            raise ValidationPlanRefusal("VALIDATION_STEP_CLASS_UNKNOWN", step_class)
        environment = {str(key): str(item) for key, item in sorted((value.get("environment") or {}).items())}
        normalized.append({
            "stepId": str(value.get("stepId") or f"V{index:02d}"),
            "class": step_class,
            "argv": argv,
            "cwd": str(value.get("cwd") or ".").replace("\\", "/"),
            "timeoutSeconds": int(value.get("timeoutSeconds") or 600),
            "environment": environment,
            "required": bool(value.get("required", True)),
            "reason": str(value.get("reason") or "operation validation requirement"),
        })
    plan: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "language": str(language),
        "repositoryIdentity": repository_identity,
        "steps": normalized,
        "environmentAssumptions": sorted({str(item) for item in environment_assumptions}),
        "rollbackOnFailure": bool(rollback_on_failure),
        "state": "AVAILABLE" if normalized else "VALIDATION_PLAN_UNAVAILABLE",
    }
    plan["validationPlanSha256"] = _plan_digest(plan)
    return plan


def validate_validation_plan(plan: dict[str, Any]) -> None:
    if plan.get("schemaVersion") != SCHEMA_VERSION:
        raise ValidationPlanRefusal("VALIDATION_PLAN_SCHEMA_UNSUPPORTED", str(plan.get("schemaVersion")))
    stamped = dict(plan)
    claimed = stamped.pop("validationPlanSha256", None)
    if claimed != _plan_digest(stamped):
        raise ValidationPlanRefusal("VALIDATION_PLAN_SHA_MISMATCH", "plan differs from its stamp")
    if plan.get("state") != "AVAILABLE" or not plan.get("steps"):
        raise ValidationPlanRefusal("VALIDATION_PLAN_UNAVAILABLE", "no accepted validation steps")
    if plan.get("rollbackOnFailure") is not True:
        raise ValidationPlanRefusal("VALIDATION_ROLLBACK_REQUIRED", "rollbackOnFailure must be true")
    seen: set[str] = set()
    for step in plan["steps"]:
        step_id = str(step.get("stepId") or "")
        if not step_id or step_id in seen:
            raise ValidationPlanRefusal("VALIDATION_STEP_ID_INVALID", step_id)
        seen.add(step_id)
        if step.get("class") not in STEP_CLASSES or not step.get("argv"):
            raise ValidationPlanRefusal("VALIDATION_STEP_INVALID", step_id)


def merge_validation_plans(plans: Iterable[dict[str, Any]]) -> dict[str, Any]:
    rows = list(plans)
    if not rows:
        raise ValidationPlanRefusal("VALIDATION_PLAN_UNAVAILABLE", "patch has no validation plan")
    for plan in rows:
        validate_validation_plan(plan)
    identities = {_canonical(plan["repositoryIdentity"]) for plan in rows}
    if len(identities) != 1:
        raise ValidationPlanRefusal("VALIDATION_REPOSITORY_IDENTITY_MISMATCH", "subplans target different snapshots")
    languages = sorted({str(plan["language"]) for plan in rows})
    unique: dict[str, dict[str, Any]] = {}
    for plan in rows:
        for step in plan["steps"]:
            key = _canonical({key: step[key] for key in ("class", "argv", "cwd", "timeoutSeconds", "environment", "required")})
            unique.setdefault(key, dict(step))
    steps: list[dict[str, Any]] = []
    for index, key in enumerate(sorted(unique), 1):
        step = dict(unique[key])
        step["stepId"] = f"PV{index:02d}"
        steps.append(step)
    return make_validation_plan(
        language=languages[0] if len(languages) == 1 else "mixed",
        repository_identity=rows[0]["repositoryIdentity"],
        steps=steps,
        environment_assumptions={item for plan in rows for item in plan.get("environmentAssumptions") or []},
    )


def route_validation_plan(
    repo: str | Path,
    language: str,
    repository_identity: dict[str, Any],
    *,
    explicit_steps: Iterable[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Build conservative defaults without installing or fetching anything."""
    root = Path(repo).resolve()
    if explicit_steps is not None:
        raise ValidationPlanRefusal("ARBITRARY_VALIDATION_STEPS_REFUSED", "validation argv is runtime-owned")
    steps: list[dict[str, Any]] = []
    if language == "typescript":
        # Source-driven operations must remain executable before repository
        # dependencies are installed. `git diff --check` is the trusted,
        # static-safe floor; a configured repository-local compiler adds the
        # stronger semantic check when it is already available.
        steps.append({"class": "FORMAT_CHECK", "argv": ["git", "diff", "--check"], "timeoutSeconds": 300, "reason": "static-safe changed-line integrity check; no repository code execution"})
    elif language == "python":
        parser = "import ast,pathlib; files=[p for p in pathlib.Path('.').rglob('*.py') if not any(x in {'.git','.akasha','.venv','venv','site-packages'} for x in p.parts)]; [(ast.parse(p.read_text(encoding='utf-8'),filename=str(p))) for p in files]"
        steps.append({"class": "COMPILE", "argv": [sys.executable, "-B", "-c", parser], "timeoutSeconds": 1200, "environment": {"PYTHONDONTWRITEBYTECODE": "1"}, "reason": "static-safe host Python AST parse; writes no bytecode and installs no dependencies"})
    elif language == "rust" and (root / "Cargo.toml").is_file():
        steps.append({"class": "COMPILE", "argv": ["cargo", "check", "--locked", "--offline", "--all-targets"], "timeoutSeconds": 7200, "environment": {"CARGO_NET_OFFLINE": "true"}, "reason": "repository-native locked offline Cargo check"})
    return make_validation_plan(
        language=language,
        repository_identity=repository_identity,
        steps=steps,
        environment_assumptions=["no automatic dependency installation", "commands execute without a shell"],
    )


def execute_validation_plan(repo: str | Path, plan: dict[str, Any]) -> dict[str, Any]:
    validate_validation_plan(plan)
    root = Path(repo).resolve()
    results: list[dict[str, Any]] = []
    for step in plan["steps"]:
        cwd = _safe_cwd(root, str(step["cwd"]))
        env = dict(os.environ)
        env.update({str(key): str(value) for key, value in (step.get("environment") or {}).items()})
        started = time.perf_counter()
        try:
            process = subprocess.run(
                [str(item) for item in step["argv"]],
                cwd=cwd,
                env=env,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=int(step["timeoutSeconds"]),
            )
            exit_code = process.returncode
            stdout, stderr = process.stdout, process.stderr
            status = "PASS" if exit_code == 0 else "FAIL"
        except subprocess.TimeoutExpired as error:
            exit_code = 124
            stdout = str(error.stdout or "")
            stderr = str(error.stderr or "")
            status = "TIMEOUT"
        row = {
            "stepId": step["stepId"],
            "class": step["class"],
            "command": step["argv"],
            "cwd": step["cwd"],
            "exitStatus": exit_code,
            "wallMs": round((time.perf_counter() - started) * 1000, 3),
            "stdoutSha256": _stream_digest(stdout),
            "stderrSha256": _stream_digest(stderr),
            "status": status,
            "required": step["required"],
        }
        if status != "PASS":
            # Bounded diagnostics make a typed refusal actionable while the
            # full-stream digests remain the authoritative output identity.
            row["stdoutTail"] = stdout[-4000:]
            row["stderrTail"] = stderr[-4000:]
        results.append(row)
        if step["required"] and status != "PASS":
            break
    passed = len(results) == len(plan["steps"]) and all(row["status"] == "PASS" or not row["required"] for row in results)
    result: dict[str, Any] = {
        "schemaVersion": RESULT_SCHEMA_VERSION,
        "validationPlanSha256": plan["validationPlanSha256"],
        "steps": results,
        "status": "PASS" if passed else "FAIL",
    }
    stable = {**result, "steps": [{key: value for key, value in row.items() if key != "wallMs"} for row in results]}
    result["validationResultSha256"] = _digest(stable)
    return result


SOURCE_MENTION = re.compile(r"[\w.\-/\\:]+\.(?:pyi?|[cm]?tsx?|[cm]?jsx?|rs|toml)\b")


def failure_summary(repo: str | Path, result: dict[str, Any]) -> str:
    root = Path(repo).resolve()
    step = next(row for row in result["steps"] if row["status"] != "PASS")
    files: set[str] = set()
    for mention in SOURCE_MENTION.findall(str(step.get("stdoutTail") or "") + "\n" + str(step.get("stderrTail") or "")):
        candidate = Path(mention.replace("\\", "/"))
        try:
            relative = (candidate.resolve() if candidate.is_absolute() else (root / candidate).resolve()).relative_to(root)
        except (OSError, ValueError):
            continue
        if (root / relative).is_file():
            files.add(relative.as_posix())
    named = ", ".join(sorted(files)) if files else "no repository file named in its output"
    return f"Validation step {step['stepId']} ({step['class']}) failed: {named}"


__all__ = [
    "SCHEMA_VERSION",
    "STEP_CLASSES",
    "ValidationPlanRefusal",
    "execute_validation_plan",
    "failure_summary",
    "make_validation_plan",
    "merge_validation_plans",
    "route_validation_plan",
    "validate_validation_plan",
]
