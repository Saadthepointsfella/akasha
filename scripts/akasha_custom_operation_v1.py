from __future__ import annotations

"""Repository-scoped, data-only compositions over the existing Core-4 service."""

import copy
import hashlib
import json
import re
import subprocess
from pathlib import Path
from typing import Any

from akasha_patch_plan_v0 import PatchPlanRefusal, compile_patch_plan, execute_patch_plan, make_patch_intent, repository_identity, stable_digest, verify_patch_receipt
from akasha_plan_evidence_v1 import authoritative_plan_summary


CUSTOM_SCHEMA = "akasha.custom_operation.v1"
PUBLIC_F2_CUSTOM_SCHEMA = "akasha.custom_operation.v2"
PUBLIC_MOVE_CUSTOM_SCHEMA = "akasha.custom_operation.v3"
PUBLIC_CORE4_CUSTOM_SCHEMA = "akasha.custom_operation.v4"
PUBLIC_CUSTOM_SCHEMAS = {PUBLIC_F2_CUSTOM_SCHEMA, PUBLIC_MOVE_CUSTOM_SCHEMA, PUBLIC_CORE4_CUSTOM_SCHEMA}
CORE4 = {"RENAME_SYMBOL", "MOVE_SYMBOL_OR_FILE", "CHANGE_CONTRACT_OR_SIGNATURE", "API_CALL_PATTERN_MIGRATION"}
LANGUAGES = {"typescript", "python", "rust"}
PARAMETER_TYPES = {
    "STRING", "IDENTIFIER", "INTEGER", "ENUM", "BOOLEAN", "REPOSITORY_RELATIVE_PATH",
    "CANONICAL_TARGET", "LANGUAGE_EXPRESSION", "CONTRACT_PARAMETER_DECLARATION",
}
FORBIDDEN_KEYS = {
    "editsites", "affectedfiles", "rawrecipes", "bytestart", "byteend", "preimage", "replacement",
    "mustchange", "donottouch", "unknown", "validationcommands", "validationargv", "validationsteps",
    "shell", "script", "command", "callerlist", "referencelist",
}
MAX_DEFINITION_BYTES = 65_536
MAX_PARAMETERS = 16
MAX_ENUM_VALUES = 32


class CustomOperationRefusal(RuntimeError):
    def __init__(self, code: str, detail: str, extra: dict[str, Any] | None = None) -> None:
        super().__init__(f"{code}: {detail}")
        self.code = code
        self.detail = detail
        self.extra = extra or {}


def _canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _sha(value: Any) -> str:
    return hashlib.sha256(_canonical(value).encode("utf-8")).hexdigest().upper()


def _git(repo: Path, *args: str) -> str | None:
    result = subprocess.run(["git", "-c", f"safe.directory={repo.resolve()}", *args], cwd=repo, text=True, encoding="utf-8", errors="replace", capture_output=True)
    return result.stdout.strip() if result.returncode == 0 else None


def repository_definition_identity(repo: str | Path) -> dict[str, str]:
    root = Path(repo).resolve()
    explicit = root / ".akasha/repository-identity.json"
    if explicit.is_file():
        row = json.loads(explicit.read_text(encoding="utf-8"))
        repository_id = str(row.get("repositoryId") or "")
        fingerprint = str(row.get("canonicalRootFingerprint") or "").upper()
        if not repository_id or not re.fullmatch(r"[0-9A-F]{64}", fingerprint):
            raise CustomOperationRefusal("CUSTOM_OPERATION_REPOSITORY_MISMATCH", "invalid explicit repository identity")
        return {"repositoryId": repository_id, "canonicalRootFingerprint": fingerprint}
    remote = _git(root, "config", "--get", "remote.origin.url")
    initial = _git(root, "rev-list", "--max-parents=0", "HEAD")
    basis = remote or initial
    if not basis:
        raise CustomOperationRefusal("CUSTOM_OPERATION_REPOSITORY_MISMATCH", "repository has no stable remote or initial commit identity")
    name = Path((remote or root.name).removesuffix(".git")).name or root.name
    repository_id = re.sub(r"[^a-zA-Z0-9._-]+", "-", name).strip("-")[:128]
    return {"repositoryId": repository_id, "canonicalRootFingerprint": hashlib.sha256(basis.encode("utf-8")).hexdigest().upper()}


def definition_preimage(definition: dict[str, Any]) -> dict[str, Any]:
    row = copy.deepcopy(definition)
    row.pop("definitionSha256", None)
    row.pop("runtimeLocators", None)
    metadata = row.get("metadata")
    if isinstance(metadata, dict):
        metadata.pop("createdAt", None)
    return row


def definition_sha256(definition: dict[str, Any]) -> str:
    return _sha(definition_preimage(definition))


def stamp_definition(definition: dict[str, Any]) -> dict[str, Any]:
    row = copy.deepcopy(definition)
    row["definitionSha256"] = definition_sha256(row)
    return row


def _normalized_key(value: str) -> str:
    return re.sub(r"[^a-z0-9]", "", value.lower())


def _walk_forbidden(value: Any, path: str = "$") -> None:
    if isinstance(value, dict):
        for key, child in value.items():
            if _normalized_key(str(key)) in FORBIDDEN_KEYS:
                raise CustomOperationRefusal("CUSTOM_OPERATION_FORBIDDEN_AUTHORITY", f"{path}.{key}")
            _walk_forbidden(child, f"{path}.{key}")
    elif isinstance(value, list):
        for index, child in enumerate(value):
            _walk_forbidden(child, f"{path}[{index}]")
    elif isinstance(value, str) and "${" in value:
        raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", f"free-form interpolation is forbidden at {path}")


def _refs(value: Any, path: str = "$") -> list[tuple[str, str]]:
    rows: list[tuple[str, str]] = []
    if isinstance(value, dict):
        if value.get("kind") == "PARAM_REF" and set(value) == {"kind", "parameter"}:
            rows.append((str(value["parameter"]), path))
        elif value.get("kind") == "LITERAL" and set(value) == {"kind", "value"}:
            return rows
        else:
            for key, child in value.items():
                rows.extend(_refs(child, f"{path}.{key}"))
    elif isinstance(value, list):
        for index, child in enumerate(value):
            rows.extend(_refs(child, f"{path}[{index}]"))
    return rows


def _validate_parameter_value(parameter: dict[str, Any], value: Any, repo_identity: dict[str, str]) -> Any:
    kind, name = str(parameter["type"]), str(parameter["name"])
    if kind in {"STRING", "LANGUAGE_EXPRESSION", "CONTRACT_PARAMETER_DECLARATION"}:
        if not isinstance(value, str) or not value:
            raise CustomOperationRefusal("CUSTOM_OPERATION_PARAMETER_TYPE_MISMATCH", name)
    elif kind == "IDENTIFIER":
        if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", value):
            raise CustomOperationRefusal("CUSTOM_OPERATION_PARAMETER_TYPE_MISMATCH", name)
    elif kind == "INTEGER":
        if not isinstance(value, int) or isinstance(value, bool):
            raise CustomOperationRefusal("CUSTOM_OPERATION_PARAMETER_TYPE_MISMATCH", name)
    elif kind == "BOOLEAN":
        if not isinstance(value, bool):
            raise CustomOperationRefusal("CUSTOM_OPERATION_PARAMETER_TYPE_MISMATCH", name)
    elif kind == "ENUM":
        if value not in (parameter.get("enumValues") or []):
            raise CustomOperationRefusal("CUSTOM_OPERATION_PARAMETER_TYPE_MISMATCH", name)
    elif kind == "REPOSITORY_RELATIVE_PATH":
        if not isinstance(value, str) or not value or Path(value).is_absolute() or ".." in Path(value).parts or "\\" in value:
            raise CustomOperationRefusal("CUSTOM_OPERATION_PARAMETER_TYPE_MISMATCH", name)
    elif kind == "CANONICAL_TARGET":
        if not isinstance(value, dict) or "canonicalTarget" not in value or value.get("repositoryIdentity") != repo_identity:
            raise CustomOperationRefusal("CUSTOM_OPERATION_PARAMETER_TYPE_MISMATCH", name)
        return copy.deepcopy(value["canonicalTarget"])
    return copy.deepcopy(value)


def validate_custom_operation_definition(definition: dict[str, Any], repo: str | Path) -> dict[str, Any]:
    serialized = _canonical(definition).encode("utf-8")
    if len(serialized) > MAX_DEFINITION_BYTES:
        raise CustomOperationRefusal("CUSTOM_OPERATION_DEFINITION_TOO_LARGE", str(len(serialized)))
    required = {"schema", "operationId", "name", "displayName", "description", "repositoryIdentity", "parameters", "steps", "metadata", "definitionSha256"}
    public_f2 = definition.get('schema') in PUBLIC_CUSTOM_SCHEMAS
    if public_f2:
        required.add('previousId')
    if set(definition) != required or definition.get("schema") not in {CUSTOM_SCHEMA, *PUBLIC_CUSTOM_SCHEMAS}:
        raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", "top-level shape")
    if public_f2 and not re.fullmatch(r'COP-[A-Z0-9][A-Z0-9-]{2,63}', str(definition.get('previousId') or '')):
        raise CustomOperationRefusal('CUSTOM_OPERATION_SCHEMA_INVALID', 'previousId')
    if public_f2 and definition.get('previousId') == definition.get('operationId'):
        raise CustomOperationRefusal('CUSTOM_OPERATION_SCHEMA_INVALID', 'versioned operation must mint a new ID')
    if not re.fullmatch(r"COP-[A-Z0-9][A-Z0-9-]{2,63}", str(definition.get("operationId") or "")):
        raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", "operationId")
    if not re.fullmatch(r"[a-z][a-z0-9-]{1,63}", str(definition.get("name") or "")):
        raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", "name")
    if not 1 <= len(str(definition.get("displayName") or "")) <= 96 or not 1 <= len(str(definition.get("description") or "")) <= 2048:
        raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", "displayName/description")
    expected_identity = repository_definition_identity(repo)
    if definition.get("repositoryIdentity") != expected_identity:
        raise CustomOperationRefusal("CUSTOM_OPERATION_REPOSITORY_MISMATCH", _canonical({"expected": expected_identity, "observed": definition.get("repositoryIdentity")}))
    metadata = definition.get("metadata")
    if not isinstance(metadata, dict) or set(metadata) != {"createdBy", "createdAt", "schemaVersion"} or metadata.get("createdBy") not in {"agent", "user"} or metadata.get("schemaVersion") != ('4' if definition.get('schema') == PUBLIC_CORE4_CUSTOM_SCHEMA else '3' if definition.get('schema') == PUBLIC_MOVE_CUSTOM_SCHEMA else '2' if public_f2 else '1'):
        raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", "metadata")
    parameters = definition.get("parameters")
    if not isinstance(parameters, list) or len(parameters) > MAX_PARAMETERS:
        raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", "parameters")
    parameter_map: dict[str, dict[str, Any]] = {}
    allowed_parameter_keys = {"name", "type", "required", "description", "default", "enumValues", "language"}
    for parameter in parameters:
        if not isinstance(parameter, dict) or not {"name", "type", "required", "description"}.issubset(parameter) or not set(parameter).issubset(allowed_parameter_keys):
            raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", "parameter shape")
        name, kind = str(parameter["name"]), str(parameter["type"])
        if name in parameter_map or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,63}", name) or kind not in PARAMETER_TYPES or not isinstance(parameter["required"], bool):
            raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", f"parameter {name}")
        if kind == "ENUM" and (not parameter.get("enumValues") or len(parameter["enumValues"]) > MAX_ENUM_VALUES):
            raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", f"enum {name}")
        parameter_map[name] = parameter
    steps = definition.get("steps")
    if not isinstance(steps, list) or not steps:
        raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", "steps")
    if len(steps) > 4:
        raise CustomOperationRefusal("CUSTOM_OPERATION_STEP_LIMIT_EXCEEDED", str(len(steps)))
    step_ids: list[str] = []
    for step in steps:
        if not isinstance(step, dict) or set(step) != {"stepId", "operation", "language", "target", "intentTemplate", "dependsOn"}:
            raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", "step shape")
        step_id = str(step["stepId"])
        if step_id in step_ids or not re.fullmatch(r"[a-z][a-z0-9-]{0,63}", step_id):
            raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", f"stepId {step_id}")
        step_ids.append(step_id)
        if step["operation"] not in CORE4:
            raise CustomOperationRefusal("CUSTOM_OPERATION_NOT_EXPRESSIBLE_IN_V1", str(step["operation"]))
        if step["language"] not in LANGUAGES or not isinstance(step["intentTemplate"], dict) or not isinstance(step["dependsOn"], list):
            raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", step_id)
        if definition.get('schema') == PUBLIC_MOVE_CUSTOM_SCHEMA:
            template = step['intentTemplate']
            if step['operation'] != 'MOVE_SYMBOL_OR_FILE' or set(template) != {'destination'}:
                raise CustomOperationRefusal('CUSTOM_OPERATION_FORBIDDEN_AUTHORITY', 'V3 contains only public Move destination intent')
            _validate_parameter_value({'name':step_id,'type':'REPOSITORY_RELATIVE_PATH'}, template['destination'], expected_identity)
        elif definition.get('schema') == PUBLIC_F2_CUSTOM_SCHEMA:
            if step['operation'] != 'API_CALL_PATTERN_MIGRATION':
                raise CustomOperationRefusal('CUSTOM_OPERATION_PUBLIC_VARIANT_NOT_INTEGRATED', step_id)
            template = step['intentTemplate']
            migration = template.get('migration')
            if set(template) != {'migration'} or not isinstance(migration, dict) or set(migration) != {'kind','oldRoles','newRoles'}:
                raise CustomOperationRefusal('CUSTOM_OPERATION_FORBIDDEN_AUTHORITY', 'V2 contains only public migration engineering intent')
            old, new = migration.get('oldRoles'), migration.get('newRoles')
            if migration['kind'] != 'REORDER_POSITIONAL_2' or not isinstance(old, list) or not isinstance(new, list) or len(old) != 2 or len(new) != 2 or any(not isinstance(x,str) or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*',x) for x in old+new) or len(set(old)) != 2 or new != list(reversed(old)):
                raise CustomOperationRefusal('CUSTOM_OPERATION_SCHEMA_INVALID', 'V2 bounded migration role order')
        elif definition.get('schema') == PUBLIC_CORE4_CUSTOM_SCHEMA:
            # The public runtime validates the closed shared intent schema after
            # data-only substitution. Native validation also rejects an engine
            # descriptor masquerading as a public template.
            expected = {'RENAME_SYMBOL': {'newName'}, 'MOVE_SYMBOL_OR_FILE': {'destination'},
                        'CHANGE_CONTRACT_OR_SIGNATURE': {'delta'}, 'API_CALL_PATTERN_MIGRATION': {'migration'}}
            if set(step['intentTemplate']) != expected[step['operation']]:
                raise CustomOperationRefusal('CUSTOM_OPERATION_FORBIDDEN_AUTHORITY', 'V4 requires public engineering fields only')
        target = step["target"]
        if not isinstance(target, dict) or target.get("kind") not in {"STATIC_TARGET", "PARAM_TARGET"}:
            raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", f"target {step_id}")
        if target["kind"] == "STATIC_TARGET" and set(target) != {"kind", "canonicalTarget"}:
            raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", f"target {step_id}")
        if public_f2 and target['kind'] == 'STATIC_TARGET':
            _validate_public_target(target['canonicalTarget'], step_id)
        if target["kind"] == "PARAM_TARGET":
            parameter = parameter_map.get(str(target.get("parameter")))
            if set(target) != {"kind", "parameter"} or not parameter or parameter["type"] != "CANONICAL_TARGET":
                raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", f"target parameter {step_id}")
        for parameter_name, reference_path in _refs(step["intentTemplate"]):
            if parameter_name not in parameter_map:
                raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", f"undefined parameter {parameter_name} at {reference_path}")
    known_steps = set(step_ids)
    for step in steps:
        for dependency in step["dependsOn"]:
            if dependency == step["stepId"] or dependency not in known_steps:
                raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", f"dependency {dependency}")
    pending = {step["stepId"]: set(step["dependsOn"]) for step in steps}
    while pending:
        ready = [step_id for step_id, dependencies in pending.items() if not dependencies]
        if not ready:
            raise CustomOperationRefusal("CUSTOM_OPERATION_DEPENDENCY_CYCLE", ",".join(sorted(pending)))
        for step_id in ready:
            pending.pop(step_id)
            for dependencies in pending.values():
                dependencies.discard(step_id)
    _walk_forbidden(definition)
    if definition.get("definitionSha256") != definition_sha256(definition):
        raise CustomOperationRefusal("CUSTOM_OPERATION_DEFINITION_TAMPERED", str(definition.get("operationId")))
    return copy.deepcopy(definition)


def _validate_public_target(value: Any, name: str) -> None:
    if not isinstance(value,dict) or set(value) != {'kind','targetRef'} or value['kind'] != 'SYMBOL' or not re.fullmatch(r'TARGET-[A-F0-9]{24,64}',str(value['targetRef'])):
        raise CustomOperationRefusal('CUSTOM_OPERATION_PARAMETER_TYPE_MISMATCH', name)


def _resolve_template(value: Any, values: dict[str, Any]) -> Any:
    if isinstance(value, dict):
        if value.get("kind") == "PARAM_REF" and set(value) == {"kind", "parameter"}:
            return copy.deepcopy(values[str(value["parameter"])])
        if value.get("kind") == "LITERAL" and set(value) == {"kind", "value"}:
            return copy.deepcopy(value["value"])
        return {key: _resolve_template(child, values) for key, child in value.items()}
    if isinstance(value, list):
        return [_resolve_template(child, values) for child in value]
    return copy.deepcopy(value)


def instantiate_custom_operation(definition: dict[str, Any], parameter_values: dict[str, Any], repo: str | Path) -> list[dict[str, Any]]:
    validated = validate_custom_operation_definition(definition, repo)
    if not isinstance(parameter_values, dict):
        raise CustomOperationRefusal("CUSTOM_OPERATION_PARAMETER_TYPE_MISMATCH", "parameterValues")
    parameters = {str(row["name"]): row for row in validated["parameters"]}
    unknown = sorted(set(parameter_values) - set(parameters))
    if unknown:
        raise CustomOperationRefusal("CUSTOM_OPERATION_UNKNOWN_PARAMETER", ",".join(unknown))
    identity = repository_definition_identity(repo)
    bound: dict[str, Any] = {}
    for name, parameter in parameters.items():
        if name in parameter_values:
            value = parameter_values[name]
        elif "default" in parameter:
            value = parameter["default"]
        elif parameter["required"]:
            raise CustomOperationRefusal("CUSTOM_OPERATION_PARAMETER_MISSING", name)
        else:
            continue
        if validated['schema'] in PUBLIC_CUSTOM_SCHEMAS and parameter['type'] == 'CANONICAL_TARGET':
            _validate_public_target(value, name)
            bound[name] = copy.deepcopy(value)
        else:
            bound[name] = _validate_parameter_value(parameter, value, identity)
    intents: list[dict[str, Any]] = []
    for step in validated["steps"]:
        target_row = step["target"]
        if target_row['kind'] == 'PARAM_TARGET' and str(target_row['parameter']) not in bound:
            raise CustomOperationRefusal('CUSTOM_OPERATION_TARGET_UNRESOLVED', str(step['stepId']))
        target = copy.deepcopy(target_row["canonicalTarget"]) if target_row["kind"] == "STATIC_TARGET" else copy.deepcopy(bound[str(target_row["parameter"])])
        if not target:
            raise CustomOperationRefusal("CUSTOM_OPERATION_TARGET_UNRESOLVED", str(step["stepId"]))
        fields = _resolve_template(step["intentTemplate"], bound)
        if not isinstance(fields, dict):
            raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", f"intentTemplate {step['stepId']}")
        if validated['schema'] in PUBLIC_CUSTOM_SCHEMAS:
            intents.append({'operation':step['operation'],'target':target,**fields})
            continue
        if step["operation"] == "CHANGE_CONTRACT_OR_SIGNATURE":
            fields.setdefault("expectedRepositoryIdentity", repository_identity(repo))
        intents.append(make_patch_intent(
            str(step["operation"]), target, language=str(step["language"]), customStepId=str(step["stepId"]),
            customDependsOn=list(step["dependsOn"]), **fields,
        ))
    return intents


class CustomOperationService:
    def __init__(self, operation_service: Any) -> None:
        self.operation_service = operation_service
        self.repository = Path(operation_service.repository).resolve()
        self.state_dir = Path(operation_service.state_dir).resolve()
        self.local_dir = self.state_dir / "operations"
        self.repository_dir = self.repository / ".akasha/operations"

    def validate(self, definition: dict[str, Any]) -> dict[str, Any]:
        row = validate_custom_operation_definition(definition, self.repository)
        return {"schemaVersion": "akasha.custom_operation_validation.v1", "status": "VALID", "marker": "CUSTOM_OPERATION_DEFINITION_VALIDATION_PASS", "operationId": row["operationId"], "name": row["name"], "definitionSha256": row["definitionSha256"]}

    def _paths(self) -> list[tuple[str, Path]]:
        rows: list[tuple[str, Path]] = []
        for origin, root in (("LOCAL", self.local_dir), ("REPOSITORY", self.repository_dir)):
            if root.is_dir():
                rows.extend((origin, path) for path in sorted(root.glob("*.json")))
        return rows

    def list(self) -> dict[str, Any]:
        operations: list[dict[str, Any]] = []
        seen: set[tuple[str, str]] = set()
        for origin, path in self._paths():
            try:
                definition = validate_custom_operation_definition(json.loads(path.read_text(encoding="utf-8")), self.repository)
                key = (origin, definition["name"])
                if key in seen:
                    continue
                seen.add(key)
                operations.append({"origin": origin, "name": definition["name"], "displayName": definition["displayName"], "operationId": definition["operationId"], "definitionSha256": definition["definitionSha256"], "steps": len(definition["steps"]), "status": "VALID"})
            except (OSError, ValueError, CustomOperationRefusal) as error:
                operations.append({"origin": origin, "file": path.name, "status": "REJECTED", "reason": getattr(error, "code", "CUSTOM_OPERATION_SCHEMA_INVALID")})
        return {"schemaVersion": "akasha.custom_operation_list.v1", "builtInOperations": sorted(CORE4), "customOperations": operations}

    def _load(self, name_or_id: str) -> tuple[str, Path, dict[str, Any]]:
        for origin, path in self._paths():
            try:
                definition = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if name_or_id in {str(definition.get("name")), str(definition.get("operationId"))}:
                return origin, path, validate_custom_operation_definition(definition, self.repository)
        raise CustomOperationRefusal("CUSTOM_OPERATION_NOT_FOUND", name_or_id)

    def get(self, name_or_id: str) -> dict[str, Any]:
        origin, path, definition = self._load(name_or_id)
        return {"schemaVersion": "akasha.custom_operation_get.v1", "origin": origin, "storageFile": path.name, "definition": definition}

    def save(self, definition: dict[str, Any], *, origin: str = "LOCAL", repository_write_approved: bool = False) -> dict[str, Any]:
        validated = validate_custom_operation_definition(definition, self.repository)
        selected = origin.upper()
        if selected not in {"LOCAL", "REPOSITORY"}:
            raise CustomOperationRefusal("CUSTOM_OPERATION_SCHEMA_INVALID", f"origin {origin}")
        if selected == "REPOSITORY" and not repository_write_approved:
            raise CustomOperationRefusal("CUSTOM_OPERATION_REPOSITORY_WRITE_PERMISSION_REQUIRED", validated["name"], {"proposedPath": f".akasha/operations/{validated['name']}.json"})
        root = self.repository_dir if selected == "REPOSITORY" else self.local_dir
        root.mkdir(parents=True, exist_ok=True)
        path = root / f"{validated['name']}.json"
        temporary = path.with_suffix(f".json.{hashlib.sha256(validated['definitionSha256'].encode()).hexdigest()[:8]}.tmp")
        temporary.write_text(json.dumps(validated, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        temporary.replace(path)
        reloaded = validate_custom_operation_definition(json.loads(path.read_text(encoding="utf-8")), self.repository)
        return {"schemaVersion": "akasha.custom_operation_persistence.v1", "status": "SAVED", "origin": selected, "name": validated["name"], "definitionSha256": reloaded["definitionSha256"], "shaStable": reloaded["definitionSha256"] == validated["definitionSha256"], "targetRepositoryWrite": selected == "REPOSITORY"}

    def delete(self, name_or_id: str, *, repository_write_approved: bool = False) -> dict[str, Any]:
        origin, path, definition = self._load(name_or_id)
        if origin == "REPOSITORY" and not repository_write_approved:
            raise CustomOperationRefusal("CUSTOM_OPERATION_REPOSITORY_WRITE_PERMISSION_REQUIRED", definition["name"])
        path.unlink()
        return {"schemaVersion": "akasha.custom_operation_delete.v1", "status": "DELETED", "origin": origin, "name": definition["name"]}

    def preview(self, definition: dict[str, Any], parameter_values: dict[str, Any]) -> dict[str, Any]:
        validated = validate_custom_operation_definition(definition, self.repository)
        intents = instantiate_custom_operation(validated, parameter_values, self.repository)
        if validated['schema'] == PUBLIC_CORE4_CUSTOM_SCHEMA:
            resolved = getattr(self.operation_service, '_public_resolved_targets', {})
            steps = []
            for intent in intents:
                target = resolved.get((intent.get('target') or {}).get('targetRef'))
                if target is None:
                    raise CustomOperationRefusal('PUBLIC_TARGET_RESOLUTION_REQUIRED', 'Resolve every public Custom target first')
                steps.append({'intent': intent, 'resolvedTarget': target})
            self.operation_service.validate_public_composition(steps)
        if validated['schema'] in PUBLIC_CUSTOM_SCHEMAS:
            intents = [self.operation_service.compile_public_f2_intent(intent) for intent in intents]
            for step, intent in zip(validated['steps'], intents, strict=True):
                intent.update(customStepId=step['stepId'], customDependsOn=list(step['dependsOn']))
                intent.pop('intentSha256')
                intent['intentSha256'] = stable_digest(intent)
        capability_rows: list[dict[str, Any]] = []
        subplans: list[dict[str, Any]] = []
        for step, intent in zip(validated["steps"], intents, strict=True):
            capability = ((self.operation_service.capabilities({"language": step["language"]}).get("operations") or {}).get(step["operation"]) or {})
            state = "READY" if capability.get("status") == "AVAILABLE" else "UNSUPPORTED" if capability.get("status") in {"UNAVAILABLE", "EXPERIMENTAL"} else "BLOCKED"
            capability_rows.append({"stepId": step["stepId"], "language": step["language"], "operation": step["operation"], "state": state, "reason": capability.get("reason")})
            if state != "READY":
                raise CustomOperationRefusal("CUSTOM_OPERATION_CAPABILITY_UNAVAILABLE", step["stepId"], {"capabilities": capability_rows})
            subplans.append(self.operation_service._build_subplan(intent, persist=False))
        unknowns: list[dict[str, Any]] = []
        for step, subplan in zip(validated["steps"], subplans, strict=True):
            for candidate in (subplan.get("candidateUniverse") or {}).get("candidates") or []:
                if candidate.get("status") == "UNKNOWN":
                    unknowns.append({"stepId": step["stepId"], "language": step["language"], "operation": step["operation"], "path": candidate.get("path"), "reason": candidate.get("reason") or candidate.get("reasonCode"), "candidateId": candidate.get("candidateId")})
        if unknowns:
            raise CustomOperationRefusal("PATCHPLAN_UNKNOWN_BLOCKS_EXECUTION", f"{len(unknowns)} unknown candidate(s)", {"unknownCandidates": unknowns})
        try:
            plan = compile_patch_plan(self.repository, intents, subplans)
        except PatchPlanRefusal as error:
            raise CustomOperationRefusal(error.code, error.detail) from error
        aggregate = copy.deepcopy(plan["summary"])
        binding_sha = _sha(parameter_values)
        plan.update({
            "customOperation": {"operationId": validated["operationId"], "name": validated["name"], "definitionSha256": validated["definitionSha256"]},
            "definitionSnapshot": validated,
            "parameterValues": copy.deepcopy(parameter_values),
            "parameterValuesSha256": binding_sha,
            "customSteps": [{
                "stepId": step["stepId"], "language": step["language"], "primitive": step["operation"], "operation": step["operation"], "planId": subplan["planId"],
                "preview": {
                    **{key: subplan.get(key) for key in ("semanticClosure", "operationState", "affectedFiles", "textualEdits", "semanticNoTextParticipants", "executionReadiness")},
                    "summary": subplan.get("summary") or authoritative_plan_summary(subplan),
                    "candidates": [{**copy.deepcopy(row),
                        "state": "ALREADY_COMPLIANT" if "ALREADY_COMPLIANT" in str(row.get("operationState") or "") else row["role"],
                    } for row in subplan["publicEvidence"]["candidates"]] if subplan.get("publicEvidence") else None,
                },
            } for step, subplan in zip(validated["steps"], subplans, strict=True)],
            "aggregate": aggregate,
            "capabilityEvaluation": capability_rows,
        })
        plan["aggregateStatus"] = "NO_OP_ALREADY_COMPLIANT" if not aggregate["rawRecipes"] and not aggregate["pathActions"] else "READY"
        plan.pop("patchPlanSha", None)
        plan.pop("patchPlanId", None)
        plan["patchPlanSha"] = stable_digest(plan)
        plan["patchPlanId"] = "PATCHPLAN-" + plan["patchPlanSha"][:24]
        self.operation_service._write_plan(plan)
        return plan

    def preview_saved(self, name_or_id: str, parameter_values: dict[str, Any]) -> dict[str, Any]:
        return self.preview(self._load(name_or_id)[2], parameter_values)

    def execute(self, patch_plan_id: str) -> dict[str, Any]:
        plan = self.operation_service._load_plan(patch_plan_id)
        custom = plan.get("customOperation")
        definition = plan.get("definitionSnapshot")
        if not isinstance(custom, dict) or not isinstance(definition, dict):
            raise CustomOperationRefusal("CUSTOM_OPERATION_NOT_FOUND", patch_plan_id)
        validated = validate_custom_operation_definition(definition, self.repository)
        if validated["definitionSha256"] != custom.get("definitionSha256"):
            raise CustomOperationRefusal("CUSTOM_OPERATION_DEFINITION_TAMPERED", patch_plan_id)
        if _sha(plan.get("parameterValues") or {}) != plan.get("parameterValuesSha256"):
            raise CustomOperationRefusal("CUSTOM_OPERATION_DEFINITION_TAMPERED", "parameter binding")
        try:
            receipt = execute_patch_plan(self.repository, plan, self.operation_service.state_dir / "verification")
        except PatchPlanRefusal as error:
            raise CustomOperationRefusal(error.code, error.detail) from error
        receipt.update({"customOperation": custom, "definitionSha256": validated["definitionSha256"], "parameterValuesSha256": plan["parameterValuesSha256"], "customSteps": plan["customSteps"], "substeps": plan["customSteps"]})
        receipt.pop("receiptId", None)
        receipt.pop("patchReceiptSha", None)
        receipt.pop("receiptSha", None)
        receipt["receiptId"] = "CUSTOMRECEIPT-" + stable_digest(receipt)[:24]
        digest = stable_digest(receipt)
        receipt["patchReceiptSha"] = digest
        receipt["receiptSha"] = digest
        self.operation_service._write_receipt(receipt)
        return receipt

    def verify(self, receipt_id: str) -> dict[str, Any]:
        receipt = self.operation_service._load_receipt(receipt_id)
        result = verify_patch_receipt(self.operation_service.repository, receipt, self.operation_service.state_dir / "verification")
        result.update({"customOperation": receipt.get("customOperation"), "definitionSha256": receipt.get("definitionSha256"), "parameterValuesSha256": receipt.get("parameterValuesSha256")})
        return result


__all__ = [
    "CustomOperationRefusal", "CustomOperationService", "definition_sha256", "instantiate_custom_operation",
    "repository_definition_identity", "stamp_definition", "validate_custom_operation_definition",
]
