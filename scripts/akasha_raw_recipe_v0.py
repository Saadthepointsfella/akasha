from __future__ import annotations

"""Canonical raw-byte recipe compiler, preflight, and atomic actuator.

Semantic adapters end here. Execution below this boundary operates only on
exact repository bytes and never reinterprets source coordinates.
"""

import base64
import hashlib
import json
import os
import subprocess
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterable

SCHEMA_VERSION = "akasha.raw_recipe.v1"
PREFLIGHT_COMPLETE = "RECIPE_PREFLIGHT_COMPLETE"
SUPPORTED_ENCODINGS = {"UTF-8", "UTF-8-BOM"}


def canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def sha_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest().upper()


def digest(value: Any) -> str:
    return sha_bytes(canonical_json(value).encode("utf-8"))


def deterministic_pack_sha(value: dict[str, Any]) -> str:
    """Stamp semantic/executable identity without a machine-local checkout path."""
    payload = json.loads(canonical_json(value))
    payload.pop("packSha256", None)
    repository = payload.get("repository")
    if isinstance(repository, dict):
        repository.pop("root", None)
    return digest(payload)


class RawRecipeRefusal(RuntimeError):
    def __init__(self, code: str, detail: str, extra: dict[str, Any] | None = None) -> None:
        super().__init__(f"{code}: {detail}")
        self.code = code
        self.detail = detail
        self.extra = extra or {}

    def as_dict(self) -> dict[str, Any]:
        return {"state": "REFUSED", "reason": self.code, "detail": self.detail, **self.extra}


@dataclass(frozen=True)
class RawPreflightPlan:
    repository: Path
    recipes: tuple[dict[str, Any], ...]
    originals: dict[str, bytes]
    outputs: dict[str, bytes]
    file_shas: dict[str, str]
    readiness: dict[str, Any]


def _safe_path(repo: Path, relative: str, *, must_exist: bool = True) -> Path:
    rel = str(relative).replace("\\", "/")
    if not rel or rel.startswith("/") or ".." in Path(rel).parts:
        raise RawRecipeRefusal("RECIPE_PATH_OUTSIDE_ROOT", rel)
    root = repo.resolve()
    path = (root / rel).resolve(strict=False)
    try:
        path.relative_to(root)
    except ValueError as error:
        raise RawRecipeRefusal("RECIPE_PATH_OUTSIDE_ROOT", rel) from error
    if must_exist and not path.is_file():
        raise RawRecipeRefusal("RECIPE_FILE_NOT_FOUND", rel)
    return path


def _decode_source(raw: bytes, declared: str | None = None) -> tuple[str, str, int]:
    has_bom = raw.startswith(b"\xef\xbb\xbf")
    encoding = "UTF-8-BOM" if has_bom else "UTF-8"
    if declared is not None and declared not in SUPPORTED_ENCODINGS:
        raise RawRecipeRefusal("RECIPE_ENCODING_UNSUPPORTED", str(declared))
    if declared is not None and declared != encoding:
        raise RawRecipeRefusal("RECIPE_ENCODING_UNSUPPORTED", f"declared {declared}, observed {encoding}")
    payload = raw[3:] if has_bom else raw
    try:
        return payload.decode("utf-8", errors="strict"), encoding, 3 if has_bom else 0
    except UnicodeDecodeError as error:
        raise RawRecipeRefusal("RECIPE_ENCODING_UNSUPPORTED", "source is not strict UTF-8") from error


def _line_start_bytes(raw: bytes, line: int, bom: int) -> int:
    if line < 0:
        raise RawRecipeRefusal("RECIPE_SPAN_OUT_OF_RANGE", f"negative line {line}")
    at = bom
    for _ in range(line):
        newline = raw.find(b"\n", at)
        if newline < 0:
            raise RawRecipeRefusal("RECIPE_SPAN_OUT_OF_RANGE", f"line {line}")
        at = newline + 1
    return at


def _line_payload(raw: bytes, line: int, bom: int) -> tuple[int, bytes]:
    start = _line_start_bytes(raw, line, bom)
    end = raw.find(b"\n", start)
    if end < 0:
        end = len(raw)
    payload = raw[start:end]
    if payload.endswith(b"\r"):
        payload = payload[:-1]
    return start, payload


def _utf16_units_to_byte(line_bytes: bytes, units: int) -> int:
    try:
        text = line_bytes.decode("utf-8", errors="strict")
    except UnicodeDecodeError as error:
        raise RawRecipeRefusal("RECIPE_ENCODING_UNSUPPORTED", "line is not strict UTF-8") from error
    used = 0
    prefix: list[str] = []
    for char in text:
        if used == units:
            break
        width = 2 if ord(char) > 0xFFFF else 1
        if used + width > units:
            raise RawRecipeRefusal("RECIPE_SPAN_OUT_OF_RANGE", "UTF-16 column splits surrogate pair")
        used += width
        prefix.append(char)
    if used != units:
        raise RawRecipeRefusal("RECIPE_SPAN_OUT_OF_RANGE", f"UTF-16 column {units}")
    return len("".join(prefix).encode("utf-8"))


def _codepoint_to_byte(text: str, offset: int, bom: int) -> int:
    if offset < 0 or offset > len(text):
        raise RawRecipeRefusal("RECIPE_SPAN_OUT_OF_RANGE", f"codepoint {offset}")
    return bom + len(text[:offset].encode("utf-8"))


def _normalized(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def _normalized_boundary_map(text: str, bom: int) -> tuple[str, list[int]]:
    normalized: list[str] = []
    boundaries = [bom]
    byte_at = bom
    index = 0
    while index < len(text):
        char = text[index]
        if char == "\r":
            if index + 1 < len(text) and text[index + 1] == "\n":
                byte_at += 2
                index += 2
            else:
                byte_at += 1
                index += 1
            normalized.append("\n")
            boundaries.append(byte_at)
            continue
        encoded = char.encode("utf-8")
        byte_at += len(encoded)
        index += 1
        normalized.append(char)
        boundaries.append(byte_at)
    return "".join(normalized), boundaries


def resolve_coordinate(raw: bytes, evidence: dict[str, Any], expected_text: str | None = None) -> tuple[int, int]:
    text, _encoding, bom = _decode_source(raw)
    kind = str(evidence.get("kind") or "")
    if kind == "RAW_BYTE_RANGE":
        return int(evidence["byteStart"]), int(evidence["byteEnd"])
    if kind == "PYTHON_CODEPOINT_OFFSET":
        return _codepoint_to_byte(text, int(evidence["start"]), bom), _codepoint_to_byte(text, int(evidence["end"]), bom)
    if kind in {"UTF8_BYTE_COLUMN", "UTF16_LSP_LINE_COLUMN", "LINE_CODEPOINT_COLUMN"}:
        start_spec = evidence.get("start") or {}
        end_spec = evidence.get("end") or {}
        def point(spec: dict[str, Any]) -> int:
            line = int(spec["line"])
            character = int(spec["character"])
            line_start, line_bytes = _line_payload(raw, line, bom)
            if kind == "UTF8_BYTE_COLUMN":
                if character < 0 or character > len(line_bytes):
                    raise RawRecipeRefusal("RECIPE_SPAN_OUT_OF_RANGE", f"UTF-8 column {character}")
                # A byte column must land on a UTF-8 code-point boundary.
                line_bytes[:character].decode("utf-8", errors="strict")
                return line_start + character
            if kind == "UTF16_LSP_LINE_COLUMN":
                return line_start + _utf16_units_to_byte(line_bytes, character)
            line_text = line_bytes.decode("utf-8", errors="strict")
            if character < 0 or character > len(line_text):
                raise RawRecipeRefusal("RECIPE_SPAN_OUT_OF_RANGE", f"codepoint column {character}")
            return line_start + len(line_text[:character].encode("utf-8"))
        return point(start_spec), point(end_spec)
    if kind == "NORMALIZED_TEXT_OFFSET":
        normalized, boundaries = _normalized_boundary_map(text, bom)
        start = int(evidence["start"])
        end = int(evidence["end"])
        needle = expected_text if expected_text is not None else str(evidence.get("preimage") or normalized[start:end])
        if start < 0 or end < start or end > len(normalized) or normalized[start:end] != needle:
            raise RawRecipeRefusal("RAW_SPAN_UNRESOLVED", "normalized offset does not identify expected text")
        # The normalized coordinate and strict expected preimage jointly identify
        # one boundary-mapped raw span. Duplicate text elsewhere is harmless;
        # re-searching by text alone would be the ambiguous operation.
        return boundaries[start], boundaries[end]
    raise RawRecipeRefusal("RAW_SPAN_UNRESOLVED", f"unsupported coordinate adapter {kind}")


def _replacement_bytes(replacement: str | bytes, raw_preimage: bytes, semantic_preimage: str | None) -> bytes:
    if isinstance(replacement, bytes):
        return replacement
    value = replacement
    if semantic_preimage is not None and "\n" in value and "\r" not in value:
        normalized_preimage = _normalized(semantic_preimage)
        if normalized_preimage.count("\n") == value.count("\n"):
            newline_bytes: list[bytes] = []
            cursor = 0
            while cursor < len(raw_preimage):
                if raw_preimage[cursor:cursor + 2] == b"\r\n":
                    newline_bytes.append(b"\r\n"); cursor += 2
                elif raw_preimage[cursor:cursor + 1] == b"\n":
                    newline_bytes.append(b"\n"); cursor += 1
                elif raw_preimage[cursor:cursor + 1] == b"\r":
                    newline_bytes.append(b"\r"); cursor += 1
                else:
                    cursor += 1
            parts = value.split("\n")
            output = bytearray(parts[0].encode("utf-8"))
            for newline, part in zip(newline_bytes, parts[1:]):
                output.extend(newline); output.extend(part.encode("utf-8"))
            return bytes(output)
    return value.encode("utf-8")


def compile_raw_recipe(
    repo: str | Path, *, recipe_id: str, operation: str, candidate_id: str,
    path: str, coordinate: dict[str, Any], preimage: str | bytes,
    replacement: str | bytes, semantic_evidence: Iterable[Any] = (),
    preview: dict[str, Any] | None = None,
) -> dict[str, Any]:
    root = Path(repo).resolve()
    source = _safe_path(root, path)
    raw = source.read_bytes()
    semantic_preimage = preimage.decode("utf-8") if isinstance(preimage, bytes) else preimage
    start, end = resolve_coordinate(raw, coordinate, semantic_preimage)
    if start < 0 or end < start or end > len(raw):
        raise RawRecipeRefusal("RECIPE_SPAN_OUT_OF_RANGE", f"{path}:{start}-{end}")
    frozen = raw[start:end]
    expected_normalized = preimage if isinstance(preimage, bytes) else preimage.encode("utf-8")
    if coordinate.get("kind") == "NORMALIZED_TEXT_OFFSET":
        try:
            observed = _normalized(frozen.decode("utf-8", errors="strict")).encode("utf-8")
        except UnicodeDecodeError as error:
            raise RawRecipeRefusal("RECIPE_PREIMAGE_MISMATCH", recipe_id) from error
        if observed != expected_normalized:
            raise RawRecipeRefusal("RECIPE_PREIMAGE_MISMATCH", recipe_id)
    elif frozen != expected_normalized:
        raise RawRecipeRefusal("RECIPE_PREIMAGE_MISMATCH", recipe_id)
    _text, encoding, _bom = _decode_source(raw)
    replacement_bytes = _replacement_bytes(replacement, frozen, semantic_preimage if isinstance(preimage, str) else None)
    recipe: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "recipeId": recipe_id,
        "operation": operation,
        "candidateId": candidate_id,
        "path": str(path).replace("\\", "/"),
        "fileSha256": sha_bytes(raw),
        "encoding": encoding,
        "byteStart": start,
        "byteEnd": end,
        "preimageBytesBase64": base64.b64encode(frozen).decode("ascii"),
        "preimageSha256": sha_bytes(frozen),
        "replacementBytesBase64": base64.b64encode(replacement_bytes).decode("ascii"),
        "replacementSha256": sha_bytes(replacement_bytes),
        "semanticEvidence": list(semantic_evidence),
        "sourceCoordinateEvidence": coordinate,
    }
    if preview is not None:
        recipe["preview"] = preview
    recipe["rawRecipeSha256"] = digest(recipe)
    return recipe


def validate_raw_recipe(recipe: dict[str, Any]) -> None:
    if recipe.get("schemaVersion") != SCHEMA_VERSION:
        raise RawRecipeRefusal("LEGACY_RECIPE_COORDINATES_UNPROVEN", str(recipe.get("recipeId") or recipe.get("id")))
    stamped = dict(recipe)
    claimed = stamped.pop("rawRecipeSha256", None)
    if claimed != digest(stamped):
        raise RawRecipeRefusal("RECIPE_PREIMAGE_HASH_MISMATCH", "raw recipe identity mismatch")


def preflight_raw_recipes(repo: str | Path, recipes: Iterable[dict[str, Any]]) -> RawPreflightPlan:
    started = time.perf_counter()
    root = Path(repo).resolve()
    rows = tuple(recipes)
    by_path: dict[str, list[dict[str, Any]]] = {}
    originals: dict[str, bytes] = {}
    outputs: dict[str, bytes] = {}
    file_shas: dict[str, str] = {}
    bytes_hashed = 0
    for recipe in rows:
        validate_raw_recipe(recipe)
        relative = str(recipe["path"]).replace("\\", "/")
        by_path.setdefault(relative, []).append(recipe)
    for relative, file_recipes in sorted(by_path.items()):
        path = _safe_path(root, relative)
        raw = path.read_bytes()
        originals[relative] = raw
        bytes_hashed += len(raw)
        observed_sha = sha_bytes(raw)
        file_shas[relative] = observed_sha
        for recipe in file_recipes:
            if recipe.get("encoding") not in SUPPORTED_ENCODINGS:
                raise RawRecipeRefusal("RECIPE_ENCODING_UNSUPPORTED", relative)
            _decode_source(raw, str(recipe["encoding"]))
            if str(recipe["fileSha256"]).upper() != observed_sha:
                raise RawRecipeRefusal("RECIPE_FILE_SHA_MISMATCH", relative)
            start, end = int(recipe["byteStart"]), int(recipe["byteEnd"])
            if start < 0 or end < start or end > len(raw):
                raise RawRecipeRefusal("RECIPE_SPAN_OUT_OF_RANGE", str(recipe["recipeId"]))
            try:
                preimage = base64.b64decode(str(recipe["preimageBytesBase64"]), validate=True)
                replacement = base64.b64decode(str(recipe["replacementBytesBase64"]), validate=True)
            except Exception as error:  # noqa: BLE001
                raise RawRecipeRefusal("RECIPE_PREIMAGE_HASH_MISMATCH", str(recipe["recipeId"])) from error
            if sha_bytes(preimage) != str(recipe["preimageSha256"]).upper():
                raise RawRecipeRefusal("RECIPE_PREIMAGE_HASH_MISMATCH", str(recipe["recipeId"]))
            if sha_bytes(replacement) != str(recipe["replacementSha256"]).upper():
                raise RawRecipeRefusal("RECIPE_REPLACEMENT_HASH_MISMATCH", str(recipe["recipeId"]))
            if raw[start:end] != preimage:
                raise RawRecipeRefusal("RECIPE_PREIMAGE_MISMATCH", str(recipe["recipeId"]))
        ordered = sorted(file_recipes, key=lambda row: (int(row["byteStart"]), int(row["byteEnd"]), str(row["recipeId"])))
        for left, right in zip(ordered, ordered[1:]):
            left_start, left_end = int(left["byteStart"]), int(left["byteEnd"])
            right_start, right_end = int(right["byteStart"]), int(right["byteEnd"])
            if left_end > right_start and left_end > left_start and right_end > right_start:
                raise RawRecipeRefusal("RECIPE_OVERLAP_CONFLICT", f"{left['recipeId']}/{right['recipeId']}")
            if left_start == left_end == right_start == right_end and not (left.get("insertionOrder") is not None and right.get("insertionOrder") is not None):
                raise RawRecipeRefusal("RECIPE_INSERTION_ORDER_AMBIGUOUS", f"{left['recipeId']}/{right['recipeId']}")
        output = raw
        for recipe in sorted(file_recipes, key=lambda row: (int(row["byteStart"]), int(row.get("insertionOrder", 0)), str(row["recipeId"])), reverse=True):
            start, end = int(recipe["byteStart"]), int(recipe["byteEnd"])
            replacement = base64.b64decode(str(recipe["replacementBytesBase64"]), validate=True)
            output = output[:start] + replacement + output[end:]
        outputs[relative] = output
    wall_ms = round((time.perf_counter() - started) * 1000, 3)
    readiness = {
        "state": "READY",
        "marker": PREFLIGHT_COMPLETE,
        "checkedRecipes": len(rows),
        "readyRecipes": len(rows),
        "filesRead": len(by_path),
        "bytesHashed": bytes_hashed,
        "preflightWallMs": wall_ms,
    }
    return RawPreflightPlan(root, rows, originals, outputs, file_shas, readiness)


def execution_readiness(repo: str | Path, recipes: Iterable[dict[str, Any]]) -> dict[str, Any]:
    try:
        return preflight_raw_recipes(repo, recipes).readiness
    except RawRecipeRefusal as error:
        return error.as_dict()


def frozen_execution_readiness(plan: RawPreflightPlan) -> dict[str, Any]:
    """Deterministic readiness stamp; live wall timing stays off pack identity."""
    return {key: value for key, value in plan.readiness.items() if key != "preflightWallMs"}


def _atomic_replace(path: Path, content: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, temporary = tempfile.mkstemp(prefix=".akasha-raw-", dir=path.parent)
    try:
        with os.fdopen(handle, "wb") as output:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def apply_raw_preflight_plan(
    plan: RawPreflightPlan,
    validation_commands: Iterable[Iterable[str]] = (),
    *, before_commit: Callable[[], None] | None = None,
) -> dict[str, Any]:
    if plan.readiness.get("marker") != PREFLIGHT_COMPLETE:
        raise RawRecipeRefusal("RECIPE_PREFLIGHT_INCOMPLETE", "plan is not authorized")
    if before_commit is not None:
        before_commit()
    # TOCTOU barrier: all files rechecked before the first write.
    for relative, expected in plan.file_shas.items():
        current = _safe_path(plan.repository, relative).read_bytes()
        if sha_bytes(current) != expected:
            raise RawRecipeRefusal("FILE_CHANGED_AFTER_PREFLIGHT", relative)
    written: list[str] = []
    validation: list[dict[str, Any]] = []
    try:
        for relative, output in sorted(plan.outputs.items()):
            _atomic_replace(_safe_path(plan.repository, relative), output)
            written.append(relative)
        for command in validation_commands:
            argv = [str(value) for value in command]
            result = subprocess.run(argv, cwd=plan.repository, capture_output=True, text=True, encoding="utf-8", errors="replace")
            row = {"command": argv, "exitCode": result.returncode, "stdout": result.stdout, "stderr": result.stderr}
            validation.append(row)
            if result.returncode:
                raise RawRecipeRefusal("VALIDATION_FAILED", " ".join(argv), {"validation": validation})
    except Exception:
        for relative in written:
            _atomic_replace(_safe_path(plan.repository, relative), plan.originals[relative])
        raise
    return {
        "ok": True,
        "marker": "RAW_BYTE_TRANSACTION_PASS",
        "filesChanged": sorted(plan.outputs),
        "recipesApplied": len(plan.recipes),
        "validation": validation,
        "executionReadiness": plan.readiness,
    }
