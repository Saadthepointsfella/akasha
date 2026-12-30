"""Orchestration-only repeat verdicts; never plans or executes an operation."""
from __future__ import annotations

import hashlib
import subprocess
from pathlib import Path
from typing import Any


def source_snapshot(repo: Path) -> dict[str, str | None]:
    result = subprocess.run(
        ["git", "-c", f"safe.directory={repo.as_posix()}", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        cwd=repo, capture_output=True, check=True,
    )
    names = sorted(set(result.stdout.decode("utf-8").split("\0")) - {""})
    return {name: hashlib.sha256((repo / name).read_bytes()).hexdigest()
            if (repo / name).is_file() else None for name in names}


def classify_repeat_preview(operation: str, repeat_result: dict[str, Any],
                            previous_receipt: dict[str, Any],
                            repository_state: dict[str, Any]) -> dict[str, Any]:
    """Accept only exact operation states plus independently measured safety facts."""
    op_state = repeat_result.get("operationState") or {}
    state = repeat_result.get("code") or repeat_result.get("status") or op_state.get("state") or op_state.get("aggregate")
    reason = None
    if previous_receipt.get("status") != "VERIFIED" or repository_state.get("receiptShaValid") is not True:
        reason = "PREVIOUS_RECEIPT_NOT_VERIFIED"
    elif previous_receipt.get("operation") != operation:
        reason = "PREVIOUS_OPERATION_MISMATCH"
    elif previous_receipt.get("protectedMutations") != 0 or previous_receipt.get("outOfScopeMutations") != 0:
        reason = "ORIGINAL_MUTATION_BOUNDARY_FAILED"
    elif repository_state.get("before") is None or repository_state.get("before") != repository_state.get("after"):
        reason = "REPEAT_SOURCE_CHANGED"
    elif repository_state.get("executionAttempted") is not False or repository_state.get("transactionsBefore") != repository_state.get("transactionsAfter"):
        reason = "REPEAT_EXECUTION_DETECTED"
    elif operation == "MOVE_SYMBOL_OR_FILE":
        # TS/Python retain their existing structured state; Rust retains its
        # exact refusal code. Neither is rewritten to a generic NO_OP.
        if state not in {"MOVE_SOURCE_ABSENT_DESTINATION_PRESENT", "MOVE_ALREADY_APPLIED"}:
            reason = "UNEXPECTED_MOVE_REPEAT_STATE"
        elif repository_state.get("sourcePresent") is not False:
            reason = "MOVE_SOURCE_STILL_PRESENT"
        elif repository_state.get("destinationPresent") is not True:
            reason = "MOVE_DESTINATION_ABSENT"
    elif operation in {"API_CALL_PATTERN_MIGRATION", "CHANGE_CONTRACT_OR_SIGNATURE"}:
        if state != "NO_OP_ALREADY_COMPLIANT":
            reason = "UNEXPECTED_REPEAT_STATE"
    elif operation == "RENAME_SYMBOL":
        if state not in {"NO_OP_ALREADY_RENAMED", "RENAME_ALREADY_COMPLIANT"}:
            reason = "UNEXPECTED_RENAME_REPEAT_STATE"
    else:
        reason = "UNSUPPORTED_REPEAT_OPERATION"
    if reason is None and not repeat_result.get("code"):
        if repeat_result.get("rawRecipeCount") != 0 or repeat_result.get("pathActions") != 0:
            reason = "REPEAT_HAS_WRITES"
    return {"accepted": reason is None, "operation": operation, "state": state,
            "reason": reason, "zeroRepeatMutation": repository_state.get("before") == repository_state.get("after")}
