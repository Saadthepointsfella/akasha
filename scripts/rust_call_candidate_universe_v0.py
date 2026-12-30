from __future__ import annotations

"""Deterministic Rust call candidate-universe builder v0.

This syntax/index pass deliberately over-approximates independently of
rust-analyzer incoming_calls.  Semantic providers adjudicate candidates after
construction; silence never deletes a syntax candidate.
"""

import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path
from typing import Any

from akasha_candidate_universe_v0 import make_universe, reconcile_program_boundary

CALL = re.compile(r"\b(?P<expr>[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*)\s*\(")
METHOD_CALL = re.compile(r"\.\s*(?P<expr>[A-Za-z_][A-Za-z0-9_]*)\s*\(")
USE = re.compile(r"\buse\s+(?P<body>[^;]+);", re.DOTALL)


def mask_rust_non_code(text: str) -> str:
    """Preserve offsets while blanking comments and string/char literals."""
    out = list(text)
    index = 0
    state = "code"
    block_depth = 0
    while index < len(text):
        pair = text[index:index + 2]
        char = text[index]
        if state == "code":
            if pair == "//":
                out[index:index + 2] = "  "
                state = "line"
                index += 2
                continue
            if pair == "/*":
                out[index:index + 2] = "  "
                state = "block"
                block_depth = 1
                index += 2
                continue
            if char == '"':
                out[index] = " "
                state = "string"
            elif char == "'" and index + 2 < len(text):
                # A Rust lifetime (`'a`) is code, not a character literal.  Only
                # mask the compact character-literal shapes here; over-masking a
                # lifetime could silently remove a call candidate.
                closes_char = text[index + 2] == "'" or (
                    text[index + 1] == "\\" and index + 3 < len(text) and text[index + 3] == "'"
                )
                if closes_char:
                    out[index] = " "
                    state = "char"
        elif state == "line":
            if char in "\r\n":
                state = "code"
            else:
                out[index] = " "
        elif state == "block":
            out[index] = " "
            if pair == "/*":
                out[index:index + 2] = "  "
                block_depth += 1
                index += 2
                continue
            if pair == "*/":
                out[index:index + 2] = "  "
                block_depth -= 1
                if block_depth == 0:
                    state = "code"
                index += 2
                continue
        elif state in {"string", "char"}:
            out[index] = " "
            if char == "\\":
                if index + 1 < len(out):
                    out[index + 1] = " "
                    index += 2
                    continue
            if (state == "string" and char == '"') or (state == "char" and char == "'"):
                state = "code"
        index += 1
    return "".join(out)


def _position(text: str, offset: int) -> dict[str, int]:
    before = text[:offset]
    return {"line": before.count("\n"), "character": len(before.rsplit("\n", 1)[-1].encode("utf-16-le")) // 2}


def _span(text: str, start: int, end: int) -> dict[str, Any]:
    return {"start": _position(text, start), "end": _position(text, end)}


def _tracked_rust(repo: Path) -> list[Path]:
    result = subprocess.run(["git", "-c", f"safe.directory={repo}", "ls-files", "*.rs"], cwd=repo, text=True, encoding="utf-8", errors="replace", capture_output=True)
    if result.returncode == 0 and result.stdout.strip():
        return [repo / row.strip() for row in result.stdout.splitlines() if row.strip()]
    return sorted(repo.rglob("*.rs"))


def _aliases(masked: str, target_suffix: str, terminal: str) -> set[str]:
    aliases: set[str] = set()
    target_parts = target_suffix.split("::")
    for match in USE.finditer(masked):
        body = re.sub(r"\s+", "", match.group("body"))
        if target_suffix in body or "::".join(target_parts[-2:]) in body:
            alias = re.search(r"\b" + re.escape(terminal) + r"\bas([A-Za-z_][A-Za-z0-9_]*)", body)
            aliases.add(alias.group(1) if alias else terminal)
    return aliases


def _crate_bindings(masked: str) -> dict[str, str]:
    """Return only import bindings that positively identify a crate path.

    This intentionally understands a small, conservative subset.  Anything it
    cannot prove remains UNKNOWN rather than becoming DO_NOT_TOUCH.
    """
    bindings: dict[str, str] = {}
    for match in USE.finditer(masked):
        body = re.sub(r"\s+", "", match.group("body"))
        simple = re.fullmatch(r"(?P<path>(?:crate|self|super)(?:::[A-Za-z_][A-Za-z0-9_]*)+)(?:as(?P<alias>[A-Za-z_][A-Za-z0-9_]*))?", body)
        if simple:
            path = simple.group("path")
            bindings[simple.group("alias") or path.split("::")[-1]] = path
            continue
        grouped = re.fullmatch(r"(?P<prefix>(?:crate|self|super)(?:::[A-Za-z_][A-Za-z0-9_]*)+)::\{(?P<items>[^}]*)\}", body)
        if not grouped:
            continue
        prefix = grouped.group("prefix")
        for item in grouped.group("items").split(","):
            if item == "self":
                bindings[prefix.split("::")[-1]] = prefix
                continue
            item_match = re.fullmatch(r"(?P<name>[A-Za-z_][A-Za-z0-9_]*)(?:as(?P<alias>[A-Za-z_][A-Za-z0-9_]*))?", item)
            if item_match:
                name = item_match.group("name")
                bindings[item_match.group("alias") or name] = prefix + "::" + name
    return bindings


def _positive_alternate_binding(expression: str, target_suffix: str, bindings: dict[str, str]) -> dict[str, str] | None:
    """Prove that a qualified call names a different path, or return no proof."""
    if "::" not in expression:
        return None
    target = target_suffix.removeprefix("crate::")
    if expression.startswith("crate::"):
        resolved = expression.removeprefix("crate::")
        return None if resolved.endswith(target) else {"binding": "crate", "resolvedPath": resolved}
    head, *tail = expression.split("::")
    bound = bindings.get(head)
    if not bound:
        return None
    resolved = "::".join([bound.removeprefix("crate::"), *tail])
    return None if resolved.endswith(target) else {"binding": head, "resolvedPath": resolved}


def _provider_key(path: str, line: int, character: int) -> tuple[str, int, int]:
    return path.replace("\\", "/"), line, character


def build_rust_call_candidate_universe(
    repo: Path,
    target_semantic_id: str,
    *,
    provider_positives: list[dict[str, Any]] | None = None,
    scip_positives: list[dict[str, Any]] | None = None,
    provider_query_succeeded: bool = True,
) -> dict[str, Any]:
    repo = repo.resolve()
    target_parts = target_semantic_id.split("::")
    terminal = target_parts[-1]
    target_suffix = "::".join(target_parts[-3:]) if len(target_parts) >= 3 else target_semantic_id
    provider_keys = {
        _provider_key(str(row.get("path")), int(row.get("line", -1)), int(row.get("character", -1)))
        for row in (provider_positives or [])
    }
    scip_keys = {
        _provider_key(str(row.get("path")), int(row.get("line", -1)), int(row.get("character", -1)))
        for row in (scip_positives or [])
    }
    candidates: list[dict[str, Any]] = []
    tracked = _tracked_rust(repo)
    for path in tracked:
        relative = path.relative_to(repo).as_posix()
        text = path.read_text(encoding="utf-8", errors="replace")
        masked = mask_rust_non_code(text)
        aliases = _aliases(masked, target_suffix, terminal)
        bindings = _crate_bindings(masked)
        match_map: dict[tuple[int, int], tuple[re.Match[str], str]] = {
            (match.start("expr"), match.end("expr")): (match, "call_expression") for match in CALL.finditer(masked)
        }
        for match in METHOD_CALL.finditer(masked):
            match_map[(match.start("expr"), match.end("expr"))] = (match, "method_call")
        for match, kind in sorted(match_map.values(), key=lambda row: row[0].start("expr")):
            expression = match.group("expr")
            call_terminal = expression.split("::")[-1]
            if call_terminal != terminal and call_terminal not in aliases:
                continue
            prefix = masked[max(0, match.start("expr") - 12):match.start("expr")]
            if re.search(r"\bfn\s*$", prefix):
                continue
            start = match.start("expr")
            end = match.end("expr")
            pos = _position(text, start)
            key = _provider_key(relative, pos["line"], pos["character"])
            provider_member = key in provider_keys
            scip_member = key in scip_keys
            qualified = expression.replace("crate::", "")
            exact_qualified = qualified.endswith(target_suffix.replace("crate::", "")) or qualified.endswith("::".join(target_parts[-2:]))
            alternate_binding = (
                _positive_alternate_binding(expression, target_suffix, bindings)
                if not exact_qualified and call_terminal == terminal else None
            )
            alternate_qualified = alternate_binding is not None
            line_start = text.rfind("\n", 0, start) + 1
            prior_window = text[max(0, line_start - 240):line_start]
            cfg_ambiguous = bool(re.search(r"#\s*\[\s*cfg", prior_window))
            macro_owned = "macro_rules!" in text[max(0, start - 1000):start] and "}" not in text[max(0, start - 300):start]
            semantic_evidence: list[dict[str, Any]] = [{"authority": "rust_syntax", "kind": kind, "expression": expression, "path": relative, "line": pos["line"] + 1}]
            if provider_member:
                semantic_evidence.append({"authority": "rust_analyzer", "kind": "positive_identity", "targetSemanticId": target_semantic_id})
            if scip_member:
                semantic_evidence.append({"authority": "scip", "kind": "positive_call_edge", "targetSemanticId": target_semantic_id})
            negative: list[dict[str, Any]] = []
            if alternate_qualified:
                negative.append({"authority": "qualified_path_binding", "kind": "positive_alternate_identity", "expression": expression, "targetSuffix": target_suffix, **alternate_binding})
            if alternate_qualified:
                status = "DO_NOT_TOUCH"
                reason = "qualified path positively names another create family"
            else:
                status = "UNKNOWN"
                reason = "plausible target call retained pending family-specific semantic adjudication"
            disagreement = provider_query_succeeded and not provider_member and not alternate_qualified
            if disagreement:
                semantic_evidence.append({"authority": "rust_analyzer", "kind": "provider_silence", "incomingCallsReturned": 0 if not provider_positives else len(provider_positives)})
            candidate_id = "RCALL-" + hashlib.sha256(f"{relative}:{start}:{expression}".encode("utf-8")).hexdigest()[:16].upper()
            candidates.append({
                "candidateId": candidate_id,
                "consumerOfSemanticId": target_semantic_id,
                "path": relative,
                "span": _span(text, start, end),
                "syntacticKind": "macro_owned_call" if macro_owned else "cfg_call" if cfg_ambiguous else "imported_alias_call" if call_terminal in aliases and call_terminal != terminal else kind,
                "syntaxExpression": expression,
                "semanticEvidence": semantic_evidence,
                "negativeEvidence": negative,
                "ownershipEvidence": [{"authority": "git_tracked_source", "ownership": "SOURCE_OWNED_STATIC", "path": relative}],
                "status": status,
                "reason": reason,
                "providerDisagreement": disagreement,
                "macroOwned": macro_owned,
                "cfgAmbiguous": cfg_ambiguous,
                "membershipVerdict": "NON_MEMBER" if alternate_qualified else "MEMBER" if provider_member or scip_member else "UNRESOLVED",
            })
    return make_universe(
        universe_id="rust-call-" + hashlib.sha256((str(repo) + "\0" + target_semantic_id).encode("utf-8")).hexdigest()[:20].upper(),
        operation_family="rust_semantic_call",
        target_semantic_id=target_semantic_id,
        builder="rust_call_candidate_universe_v0",
        candidates=candidates,
        candidate_sources=["rust_syntax_call_expressions", "rust_use_bindings", "scip_call_edges", "rust_analyzer_identity"],
        boundary=reconcile_program_boundary(
            repo=repo, language="rust", provider="rust_call_candidate_universe_v0",
            loaded_files=[path.relative_to(repo).as_posix() for path in tracked], needles=[terminal],
        ),
    )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", required=True)
    parser.add_argument("--target", required=True)
    parser.add_argument("--provider-positives")
    parser.add_argument("--scip-positives")
    parser.add_argument("--provider-query-failed", action="store_true")
    parser.add_argument("--out")
    args = parser.parse_args()
    load = lambda value: json.loads(Path(value).read_text(encoding="utf-8")) if value else []
    universe = build_rust_call_candidate_universe(
        Path(args.repo), args.target,
        provider_positives=load(args.provider_positives),
        scip_positives=load(args.scip_positives),
        provider_query_succeeded=not args.provider_query_failed,
    )
    payload = json.dumps(universe, indent=2, ensure_ascii=False) + "\n"
    if args.out:
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(payload, encoding="utf-8")
    else:
        print(payload, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
