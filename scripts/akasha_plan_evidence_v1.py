"""Read-only public projections of frozen engine facts, never classification authority.

Coordinates are frozen while source bytes still match the compiled plan. Neither
list/explain nor a serializer re-reads subsequently edited source to relocate them.
"""
from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path
from typing import Any

from akasha_raw_recipe_v0 import RawRecipeRefusal, resolve_coordinate

SCHEMA = "akasha.plan_evidence.v1"
ROLES = ("MUST_CHANGE", "DO_NOT_TOUCH", "UNKNOWN")


class PlanEvidenceRefusal(RuntimeError):
    def __init__(self, code: str, detail: str) -> None:
        super().__init__(f"{code}: {detail}")
        self.code, self.detail = code, detail


def _location(root: Path, row: dict[str, Any], operation: str,
              coordinates: dict[str, Any]) -> tuple[dict[str, Any] | None, str | None]:
    relative = str(row.get("path") or "")
    try:
        file = (root / relative).resolve(strict=True)
        file.relative_to(root.resolve())
        raw = file.read_bytes()
        span = copy.deepcopy(coordinates.get(str(row.get("candidateId"))) or row.get("span") or row.get("range") or {})
        # These two existing census adapters emit zero-based codepoint columns.
        # Rust Rename does NOT: its explicit provider coordinate tag is required.
        if not span.get("kind") and operation in {"API_CALL_PATTERN_MIGRATION", "MOVE_SYMBOL_OR_FILE"}:
            span["kind"] = "LINE_CODEPOINT_COLUMN"
        start, end = resolve_coordinate(raw, span)
        bom = 3 if raw.startswith(b"\xef\xbb\xbf") else 0
        if not bom <= start <= end <= len(raw):
            raise ValueError("source bounds")
        raw[start:end].decode("utf-8", errors="strict")
        prefix = raw[bom:start].decode("utf-8", errors="strict").replace("\r\n", "\n").replace("\r", "\n")
        return {"path": relative, "line1Based": prefix.count("\n") + 1,
                "column1Based": len(prefix.rsplit("\n", 1)[-1]) + 1,
                "coordinateUnit": "UNICODE_CODEPOINT", "encoding": "UTF-8",
                "sourceSha256": hashlib.sha256(raw).hexdigest().upper()}, None
    except (OSError, ValueError, KeyError, TypeError, RawRecipeRefusal):
        return None, "SOURCE_LOCATION_NOT_AVAILABLE_FROM_FROZEN_COORDINATES"


def freeze_candidate_evidence(root: Path, plan: dict[str, Any],
                              coordinates: dict[str, Any] | None = None) -> dict[str, Any]:
    rows = []
    operation = str(plan["operation"])
    for candidate in plan["candidateUniverse"]["candidates"]:
        location, unavailable = _location(root, candidate, operation, coordinates or {})
        semantic = copy.deepcopy(candidate.get("semanticEvidence") or [])
        negative = copy.deepcopy(candidate.get("negativeEvidence") or [])
        state = candidate.get("operationState") or candidate.get("migrationState")
        # A role is never synthesized from state, lack of edits, or a name match.
        role = candidate.get("status")
        if role not in ROLES:
            raise PlanEvidenceRefusal("PLAN_CANDIDATE_ROLE_INVALID", str(candidate.get("candidateId")))
        reason = candidate.get("reason") or candidate.get("reasonCode") or candidate.get("unknownReason")
        if reason is None:
            reason = next((e.get("detail") for e in [*semantic, *negative] if isinstance(e, dict) and e.get("detail")), None)
        rows.append({
            "candidateId": candidate["candidateId"], "role": role,
            "operationState": state, "language": plan["language"], "operation": operation,
            "canonicalTarget": copy.deepcopy(plan["target"]),
            "candidateIdentity": {"candidateId": candidate["candidateId"], "path": candidate.get("path"),
                                  "symbolId": candidate.get("symbolId"), "fileId": candidate.get("fileId"),
                                  "syntacticRole": candidate.get("role") or candidate.get("operationRole")},
            "path": candidate.get("path"), "sourceLocation": location,
            "sourceLocationUnavailableReason": unavailable, "reason": reason,
            "positiveDntEvidence": negative if role == "DO_NOT_TOUCH" else [],
            "unknownReason": (candidate.get("unknownReason") or reason) if role == "UNKNOWN" else None,
            "evidenceReferences": copy.deepcopy(candidate.get("evidenceRefIds") or semantic),
            "textualEditRequired": candidate.get("textualEditRequired"),
        })
    return {"schemaVersion": SCHEMA, "candidates": rows}


def compose_candidate_evidence(intents: list[dict[str, Any]], subplans: list[dict[str, Any]]) -> dict[str, Any] | None:
    if any("publicEvidence" not in plan for plan in subplans):
        return None  # Legacy compiled plans cannot manufacture missing evidence.
    rows = []
    for index, (intent, plan) in enumerate(zip(intents, subplans, strict=True)):
        for candidate in plan["publicEvidence"]["candidates"]:
            rows.append({**copy.deepcopy(candidate), "step": {
                "stepIndex": index + 1, "stepId": intent.get("customStepId"),
                "planId": plan["planId"], "operation": plan["operation"], "language": plan["language"],
            }})
    return {"schemaVersion": SCHEMA, "candidates": rows}


def authoritative_plan_summary(plan: dict[str, Any]) -> dict[str, int | None]:
    evidence = plan.get("publicEvidence")
    rows = evidence.get("candidates") if isinstance(evidence, dict) else None
    closure = plan.get("semanticClosure") or {}
    def count_role(role: str, key: str) -> int | None:
        return sum(row["role"] == role for row in rows) if rows is not None else closure.get(key)
    recipes, actions = plan.get("rawRecipes"), plan.get("pathLifecycleActions")
    subplans = plan.get("operationSubplans")
    semantic_no_text = plan.get("semanticNoTextParticipants")
    if subplans is not None:
        values = [(sub.get("summary") or {}).get("semanticNoText") for sub in subplans]
        semantic_no_text = sum(values) if all(isinstance(n, int) for n in values) else None
    paths = {row["path"] for row in recipes} if recipes is not None else None
    if paths is not None and actions is not None:
        for action in actions:
            paths.update(str(action[k]) for k in ("path", "sourcePath", "destinationPath") if action.get(k))
    def action_count(kind: str) -> int | None:
        return sum(row.get("actionType") == kind for row in actions) if actions is not None else None
    steps = (plan.get("validationPlan") or {}).get("steps")
    return {
        "candidateCount": len(rows) if rows is not None else closure.get("candidateCount"),
        "mustChange": count_role("MUST_CHANGE", "mustChange"),
        "doNotTouch": count_role("DO_NOT_TOUCH", "doNotTouch"), "unknown": count_role("UNKNOWN", "unknown"),
        "alreadyCompliant": sum("ALREADY_COMPLIANT" in str(row.get("operationState") or "") or row.get("operationState") == "ALREADY_RENAMED" for row in rows) if rows is not None else None,
        "semanticNoText": semantic_no_text, "affectedFiles": len(paths) if paths is not None and actions is not None else None,
        "rawRecipes": len(recipes) if recipes is not None else None, "pathActions": len(actions) if actions is not None else None,
        "relocations": action_count("RELOCATE_FILE"), "creates": action_count("CREATE_FILE"), "deletes": action_count("DELETE_FILE"),
        "validationSteps": len(steps) if steps is not None else None,
    }


def _rows(plan: dict[str, Any]) -> list[dict[str, Any]]:
    evidence = plan.get("publicEvidence")
    if not isinstance(evidence, dict) or evidence.get("schemaVersion") != SCHEMA:
        raise PlanEvidenceRefusal("PLAN_EVIDENCE_UNAVAILABLE", "This plan predates frozen public evidence; preview again.")
    return evidence["candidates"]


def _bounded(row: dict[str, Any], limit: int = 5) -> dict[str, Any]:
    result = copy.deepcopy(row)
    for key in ("evidenceReferences", "positiveDntEvidence"):
        evidence = result[key]
        result[key] = {"items": evidence[:limit], "shown": min(limit, len(evidence)), "total": len(evidence)}
    return result


def list_plan_candidates(plan: dict[str, Any], *, role: str = "ANY", operation_state: str | None = None,
                         cursor: str | None = None, limit: int = 20) -> dict[str, Any]:
    if role not in (*ROLES, "ANY") or type(limit) is not int or not 1 <= limit <= 20:
        raise PlanEvidenceRefusal("PLAN_CANDIDATE_QUERY_INVALID", "role must be declared; limit must be 1–20.")
    plan_id = plan.get("planId") or plan.get("patchPlanId")
    scope = hashlib.sha256(json.dumps([plan_id, role, operation_state], separators=(",", ":")).encode()).hexdigest()[:16]
    offset = 0
    if cursor is not None:
        try:
            prefix, number = cursor.split(":")
            if prefix != scope or not number.isascii() or not number.isdigit(): raise ValueError("cursor scope")
            offset = int(number)
        except (ValueError, AttributeError):
            raise PlanEvidenceRefusal("PLAN_CANDIDATE_CURSOR_INVALID", "Cursor belongs to a different plan or filter.") from None
    rows = [row for row in _rows(plan) if (role == "ANY" or row["role"] == role)
            and (operation_state is None or row.get("operationState") == operation_state)]
    if offset > len(rows):
        raise PlanEvidenceRefusal("PLAN_CANDIDATE_CURSOR_INVALID", "Cursor is beyond the frozen result.")
    page = rows[offset:offset + limit]
    return {"schemaVersion": SCHEMA, "planId": plan_id, "rows": [_bounded(row) for row in page],
            "shown": len(page), "total": len(rows),
            "nextCursor": f"{scope}:{offset + len(page)}" if offset + len(page) < len(rows) else None}


def explain_plan_candidate(plan: dict[str, Any], candidate_id: str) -> dict[str, Any]:
    matches = [row for row in _rows(plan) if row["candidateId"] == candidate_id]
    if not matches:
        raise PlanEvidenceRefusal("PLAN_CANDIDATE_NOT_FOUND", "Candidate is not in this frozen plan.")
    # A candidate can participate in several custom steps: retain identity and
    # each step's role/state instead of silently choosing the first occurrence.
    return {"schemaVersion": SCHEMA, "planId": plan.get("planId") or plan.get("patchPlanId"),
            "candidateId": candidate_id, "occurrences": [_bounded(row) for row in matches[:4]],
            "shown": min(4, len(matches)), "total": len(matches)}
