from __future__ import annotations

"""Human confirmation of UNKNOWN sites at execute time.

`akasha execute --id <planId> --confirm <candidateId>[:keep][,...]` derives an executable plan from the
frozen one. Only the named UNKNOWN candidates change role, each with human_confirmation evidence:

- ``<candidateId>`` (RENAME_SYMBOL only) becomes MUST_CHANGE with a raw recipe that replaces exactly the old
  spelling at the candidate's frozen location with newName. A span whose text is no longer the old spelling
  refuses.
- ``<candidateId>:keep`` (any operation) becomes DO_NOT_TOUCH; the residue record lists its hits as
  HUMAN_CONFIRMED instead of leaving them RESIDUE_UNCLASSIFIED.

The derived plan keeps the frozen plan's drift pins and goes through the same execution gate, transaction,
and three independent checks as any plan, so a wrong confirmation ends in a typed refusal and rollback.
"""

import copy
import hashlib
import re
from pathlib import Path
from typing import Any

from akasha_candidate_universe_v0 import accounting_for, add_unknown_candidates, derive_state, digest
from akasha_plan_evidence_v1 import authoritative_plan_summary
from akasha_raw_recipe_v0 import RawRecipeRefusal, compile_raw_recipe
from akasha_residue_plan_v1 import plan_residue

SCHEMA = "akasha.human_confirmation.v1"
MUST_CHANGE, DO_NOT_TOUCH, UNKNOWN = "MUST_CHANGE", "DO_NOT_TOUCH", "UNKNOWN"
CONFIRM_ITEM = re.compile(r"([A-Za-z0-9][A-Za-z0-9_.-]{0,127})(?::(keep))?")
KEEP_STATE = {"RENAME_SYMBOL": "NOT_TARGET_SYMBOL", "CHANGE_CONTRACT_OR_SIGNATURE": "NOT_TARGET_CONTRACT"}
SPAN_CODES = {"RECIPE_PREIMAGE_MISMATCH", "RECIPE_SPAN_OUT_OF_RANGE", "RAW_SPAN_UNRESOLVED", "RECIPE_ENCODING_UNSUPPORTED"}


class ConfirmRefusal(RuntimeError):
    def __init__(self, code: str, detail: str) -> None:
        super().__init__(f"{code}: {detail}")
        self.code, self.detail = code, detail


def parse_confirm(spec: str) -> list[tuple[str, str]]:
    items = [item.strip() for item in str(spec or "").split(",")]
    if not items or any(not item for item in items):
        raise ConfirmRefusal("CONFIRM_INPUT_INVALID", "Pass --confirm <candidateId>[:keep][,<candidateId>[:keep]...].")
    choices = []
    for item in items:
        match = CONFIRM_ITEM.fullmatch(item)
        if not match:
            raise ConfirmRefusal("CONFIRM_INPUT_INVALID", f"Not a candidate confirmation: {item[:80]}")
        choices.append((match.group(1), DO_NOT_TOUCH if match.group(2) else MUST_CHANGE))
    ids = [candidate_id for candidate_id, _role in choices]
    if len(ids) != len(set(ids)):
        raise ConfirmRefusal("CONFIRM_INPUT_INVALID", "Each candidate may be confirmed once.")
    return choices


def _sha(path: Path) -> str | None:
    return hashlib.sha256(path.read_bytes()).hexdigest().upper() if path.is_file() else None


def derive_confirmed_plan(repo: Path, plan: dict[str, Any], spec: str) -> dict[str, Any]:
    """Return the executable plan for these confirmations. The caller has already run the drift check."""
    root = Path(repo).resolve()
    choices = parse_confirm(spec)
    universe = copy.deepcopy(plan.get("candidateUniverse") or {})
    candidates = {str(row.get("candidateId")): row for row in universe.get("candidates") or []}
    evidence = copy.deepcopy(plan.get("publicEvidence") or {"candidates": []})
    evidence_rows = {str(row.get("candidateId")): row for row in evidence.get("candidates") or []}
    for candidate_id, _role in choices:
        if candidate_id not in candidates:
            raise ConfirmRefusal("CONFIRM_CANDIDATE_NOT_IN_PLAN", f"{candidate_id} is not a candidate of {plan.get('planId')}.")
        if candidates[candidate_id].get("status") != UNKNOWN:
            raise ConfirmRefusal("CONFIRM_CANDIDATE_NOT_UNKNOWN", f"{candidate_id} is already {candidates[candidate_id].get('status')}; only UNKNOWN sites can be confirmed.")
    readiness = plan.get("executionReadiness") or {}
    if "intent" not in plan or readiness.get("reason") != "EXECUTION_REFUSED_UNKNOWN_CANDIDATES":
        raise ConfirmRefusal("CONFIRM_PLAN_NOT_CONFIRMABLE", "Only a single-operation plan refused for UNKNOWN sites accepts --confirm.")
    operation, intent = str(plan["operation"]), plan["intent"]
    old, new = (intent.get("operationDetails") or {}).get("oldName"), intent.get("newName")
    recipes = list(plan.get("rawRecipes") or [])
    confirmations, pins = [], {}
    for index, (candidate_id, role) in enumerate(choices):
        row, public = candidates[candidate_id], evidence_rows.get(candidate_id) or {}
        location = public.get("sourceLocation") or {}
        path = str(location.get("path") or row.get("path") or "")
        if not location.get("line1Based") or not location.get("column1Based") or not location.get("sourceSha256"):
            raise ConfirmRefusal("CONFIRM_SPAN_UNAVAILABLE", f"{candidate_id} has no frozen source location to confirm.")
        if _sha(root / path) != location["sourceSha256"]:
            raise ConfirmRefusal("SOURCE_DRIFT_AFTER_PREVIEW", f"Changed since preview: {path}")
        pins[path] = location["sourceSha256"]
        proof = {"authority": "human_confirmation", "confirmedBy": "human", "planId": plan.get("planId"), "role": role,
                 "detail": "a person confirmed this site at execute"}
        line, column = int(location["line1Based"]), int(location["column1Based"])
        lines = (root / path).read_text(encoding="utf-8", errors="replace").splitlines()
        record = {"candidateId": candidate_id, "confirmedBy": "human", "role": role, "path": path,
                  "span": {"line1Based": line, "column1Based": column}, "lineText": lines[line - 1] if 0 < line <= len(lines) else None,
                  "fileSha256": location["sourceSha256"]}
        if role == MUST_CHANGE:
            if operation != "RENAME_SYMBOL" or not isinstance(old, str) or not isinstance(new, str):
                raise ConfirmRefusal("CONFIRM_NO_RECIPE_DERIVABLE", f"{operation} has no recipe a confirmation can derive; use {candidate_id}:keep or change the intent.")
            coordinate = {"kind": "LINE_CODEPOINT_COLUMN", "start": {"line": line - 1, "character": column - 1},
                          "end": {"line": line - 1, "character": column - 1 + len(old)}}
            try:
                recipe = compile_raw_recipe(root, recipe_id=f"CONFIRM-{index:05d}", operation=operation, candidate_id=candidate_id,
                                            path=path, coordinate=coordinate, preimage=old, replacement=new, semantic_evidence=[proof],
                                            preview={"operationState": "NEEDS_RENAME", "role": row.get("role"), "confirmedBy": "human"})
            except RawRecipeRefusal as error:
                if error.code in SPAN_CODES:
                    raise ConfirmRefusal("CONFIRM_SPAN_TEXT_MISMATCH", f"{path}:{line}:{column} does not read {old!r}.") from error
                raise
            recipes.append(recipe)
            record["span"].update(spelling=old, replacement=new, recipeId=recipe["recipeId"])
            row.update(status=MUST_CHANGE, operationState="NEEDS_RENAME", textualEditRequired=True, recipeId=recipe["recipeId"],
                       semanticEvidence=[*(row.get("semanticEvidence") or []), proof])
            public.update(role=MUST_CHANGE, operationState="NEEDS_RENAME", textualEditRequired=True, reason="HUMAN_CONFIRMED",
                          unknownReason=None, confirmedBy="human")
        else:
            state = KEEP_STATE.get(operation, row.get("operationState"))
            row.update(status=DO_NOT_TOUCH, textualEditRequired=False, negativeEvidence=[*(row.get("negativeEvidence") or []), proof],
                       **({"operationState": state} if state is not None else {}))
            public.update(role=DO_NOT_TOUCH, operationState=state, positiveDntEvidence=[proof], reason="HUMAN_CONFIRMED",
                          unknownReason=None, confirmedBy="human")
        confirmations.append(record)
    rows = sorted(candidates.values(), key=lambda item: str(item.get("candidateId")))
    universe.pop("universeSha256", None)
    universe["candidates"] = rows
    universe["accounting"] = accounting_for(rows)
    construction = universe.get("construction") or {}
    if isinstance(universe.get("migrationStateAccounting"), dict):
        universe["migrationStateAccounting"].update(
            dntMembers=sum(row.get("status") == DO_NOT_TOUCH for row in rows),
            membershipUnknownMembers=sum(row.get("status") == UNKNOWN and not row.get("semanticEvidence") for row in rows))
    universe["state"] = derive_state(built=True, complete=construction.get("completeForOperation") is True and construction.get("independentOfProviderResults") is True,
                                     reconciled=universe.get("reconciled") is True, accounting_valid=universe.get("accountingValid") is True,
                                     unknown=universe["accounting"]["unknown"])
    universe["universeSha256"] = digest(universe)
    residue, unclassified = plan_residue(root, [intent], recipes, plan.get("pathLifecycleActions") or [], evidence["candidates"], operation)
    residue["fileSha256"] = {**residue["fileSha256"], **pins, **(plan.get("residue") or {}).get("fileSha256", {})}
    if unclassified:
        universe = add_unknown_candidates(universe, unclassified)
    derived = copy.deepcopy(plan)
    added = sorted({record["path"] for record in confirmations if record["role"] == MUST_CHANGE})
    claims = derived["dependencyClaims"]
    claims["writesPaths"] = sorted({*claims.get("writesPaths", []), *added})
    derived.update(candidateUniverse=universe, publicEvidence=evidence, rawRecipes=recipes, residue=residue,
                   affectedFiles=sorted({*derived.get("affectedFiles", []), *added}), textualEdits=len(recipes))
    unknown = int(universe["accounting"]["unknown"])
    derived["semanticClosure"] = {"state": universe.get("state"), "candidateCount": int(universe["accounting"]["candidateCount"]),
                                  "mustChange": int(universe["accounting"]["mustChange"]), "doNotTouch": int(universe["accounting"]["doNotTouch"]),
                                  "unknown": unknown}
    derived["executionReadiness"] = {**readiness, "recipeCount": len(recipes), "state": "REFUSED" if unknown else "READY",
                                     "reason": "EXECUTION_REFUSED_UNKNOWN_CANDIDATES" if unknown else None}
    derived["summary"] = authoritative_plan_summary(derived)
    derived["humanConfirmation"] = {"schemaVersion": SCHEMA, "planId": plan.get("planId"), "planSha": plan.get("planSha"),
                                    "confirmations": confirmations}
    return derived


__all__ = ["ConfirmRefusal", "derive_confirmed_plan", "parse_confirm"]
