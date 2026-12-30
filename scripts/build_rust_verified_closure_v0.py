from __future__ import annotations

"""Build a read-only verified Rust change closure from native semantics."""

import argparse
import json
import re
from pathlib import Path

from akasha_candidate_universe_v0 import make_universe, reconcile_program_boundary
from rust_call_candidate_universe_v0 import mask_rust_non_code
from rust_doctest_binding_v1 import resolve_doctests

from rust_native_semantic_provider_v0 import (
    MUST_CHANGE_OWNERSHIP,
    Position,
    RustSemanticProvider,
    canonical_json,
    digest,
    slash,
)


SCHEMA_VERSION = "akasha.verified_change_closure.rust.v0"
DOC_LINE = re.compile(r'^[ \t]*(?://[/!](?!/)|#!?\[doc\s*=\s*")(?P<body>.*)$', re.M)


def doc_code_offsets(source: str, token: re.Pattern[str]):
    """rustdoc compiles fenced code blocks in ///, //! and #[doc] comments."""
    fenced, previous_end = False, -1
    for line in DOC_LINE.finditer(source):
        if line.start() != previous_end + 1:
            fenced = False  # a fence never spans two separate doc comments; an unclosed one ends with its docs
        previous_end = line.end()
        body = line.group("body")
        if body.lstrip().startswith(("```", "~~~")):
            fenced = not fenced
        elif fenced:
            yield from (line.start("body") + match.start() for match in token.finditer(body))


def offset_to_position(text: str, offset: int) -> tuple[int, int]:
    line = text.count("\n", 0, offset)
    previous = text.rfind("\n", 0, offset)
    return line, offset if previous < 0 else offset - previous - 1


def text_at(source: str, lsp_range: dict) -> str | None:
    """Source text under a single-line LSP range (UTF-16 columns), or None."""
    start, end = lsp_range["start"], lsp_range["end"]
    lines = source.split("\n")
    if start["line"] != end["line"] or not 0 <= start["line"] < len(lines):
        return None
    line, units, index, bounds = lines[start["line"]], 0, 0, {}
    while True:
        bounds[units] = index
        if index >= len(line):
            break
        units += 2 if ord(line[index]) > 0xFFFF else 1
        index += 1
    if start["character"] not in bounds or end["character"] not in bounds:
        return None
    return line[bounds[start["character"]]:bounds[end["character"]]]


def package_by_path(rows: list[dict]) -> dict[str, str | None]:
    return {str(row["path"]): row.get("package") for row in rows}


def build_closure(
    repo: Path,
    position: Position,
    old_name: str,
    new_name: str,
    target_dir: Path | None,
    readiness_timeout: float,
) -> dict:
    provider = RustSemanticProvider(repo, target_dir, readiness_timeout)
    try:
        resolved = provider.resolve_symbol(position)
        references = provider.find_references(position, include_declaration=True)
        implementations = provider.find_implementations(position)
        prepared = provider.prepare_rename(position)
        renamed = provider.rename_locations(position, new_name)
        coverage = provider.project_coverage()
        must_change = []
        for row in renamed["result"]:
            ownership = row["ownership"]
            status = ownership["status"]
            role = "DEFINITION" if any(
                definition.get("path") == row["path"] and definition.get("range") == row["range"]
                for definition in resolved["result"]["definition"]
            ) else "REFERENCE"
            must_change.append({
                "path": row["path"],
                "range": row["range"],
                "oldText": old_name,
                "newText": row["newText"],
                "role": role,
                "ownership": status,
                "package": None,
                "evidenceRefIds": [f"ev_ra_rename_{len(must_change):04d}"],
                "membershipAuthority": "rust-analyzer textDocument/rename",
                "sourceCoordinateEvidence": {"kind": "UTF16_LSP_LINE_COLUMN"},
            })
        # `rename` and `references` are independent provider operations.  A
        # reference positively tied to the canonical target must not disappear
        # merely because `textDocument/rename` omitted it on a cold index.
        unspelled_references, sources = 0, {}
        rename_keys = {
            (row["path"], row["range"]["start"]["line"], row["range"]["start"]["character"])
            for row in must_change
        }
        for reference in references["result"]:
            start = reference["range"]["start"]
            key = (reference["path"], start["line"], start["character"])
            if key in rename_keys:
                continue
            # A reference spelled otherwise (`Self` inside an impl of a renamed
            # type) needs no text edit: rename left it out, and there is no
            # old name there to replace.
            if reference["path"] not in sources:
                sources[reference["path"]] = (repo / reference["path"]).read_text(encoding="utf-8", errors="replace")
            if text_at(sources[reference["path"]], reference["range"]) != old_name:
                unspelled_references += 1
                continue
            must_change.append({
                "path": reference["path"],
                "range": reference["range"],
                "oldText": old_name,
                "newText": new_name,
                "role": "DEFINITION" if any(
                    definition.get("path") == reference["path"] and definition.get("range") == reference["range"]
                    for definition in resolved["result"]["definition"]
                ) else "REFERENCE",
                "ownership": reference["ownership"]["status"],
                "package": None,
                "evidenceRefIds": [f"ev_ra_reference_{len(must_change):04d}"],
                "membershipAuthority": "rust-analyzer textDocument/references (rename omission reconciled)",
                "sourceCoordinateEvidence": {"kind": "UTF16_LSP_LINE_COLUMN"},
            })
            rename_keys.add(key)
        # Doctest blocks are separate crates rust-analyzer does not index with
        # the repository: resolve them as rustdoc would build them.
        doc_token = re.compile(rf"\b{re.escape(old_name)}\b")
        doc_sources = {}
        for relative_path in sorted(provider.tracked):
            text = (repo / relative_path).read_text(encoding="utf-8", errors="replace")
            if next(doc_code_offsets(text, doc_token), None) is not None:
                doc_sources[relative_path] = text
        doctests, doctest_gap = ({}, None)
        if doc_sources:
            root_keys = {
                (row.get("path"), (row.get("range") or {}).get("start", {}).get("line"), (row.get("range") or {}).get("start", {}).get("character"))
                for row in resolved["result"]["definition"]
            }
            doctests, doctest_gap = resolve_doctests(
                repo, provider._cargo_metadata(), doc_sources, old_name, set(rename_keys), root_keys, timeout=readiness_timeout,
            )
        for (doc_path, doc_line, _character), verdict in sorted(doctests.items()):
            key = (doc_path, doc_line, verdict.utf16)
            if verdict.status != "MUST_CHANGE" or key in rename_keys:
                continue
            must_change.append({
                "path": doc_path,
                "range": {"start": {"line": doc_line, "character": verdict.utf16},
                          "end": {"line": doc_line, "character": verdict.utf16 + len(old_name.encode("utf-16-le")) // 2}},
                "oldText": old_name,
                "newText": new_name,
                "role": "REFERENCE",
                "ownership": "SOURCE_OWNED_STATIC",
                "package": None,
                "evidenceRefIds": [f"ev_ra_doctest_{len(must_change):04d}"],
                "membershipAuthority": "rust-analyzer textDocument/definition on the rustdoc-materialized doctest",
                "sourceCoordinateEvidence": {"kind": "UTF16_LSP_LINE_COLUMN"},
            })
            rename_keys.add(key)
        must_change.sort(key=lambda row: (row["path"], row["range"]["start"]["line"], row["range"]["start"]["character"]))
        ownership_response = provider.crate_ownership(sorted({row["path"] for row in must_change}))
        owners = package_by_path(ownership_response["result"])
        for row in must_change:
            row["package"] = owners.get(row["path"])

        required_keys = {
            (row["path"], row["range"]["start"]["line"], row["range"]["start"]["character"])
            for row in must_change
        }
        do_not_touch = []
        unresolved_terminals = []
        root_definitions = {
            (row.get("path"), json.dumps(row.get("range"), sort_keys=True))
            for row in resolved["result"]["definition"]
        }
        token = re.compile(rf"\b{re.escape(old_name)}\b")
        for relative_path in sorted(provider.tracked):
            path = repo / relative_path
            source = path.read_text(encoding="utf-8", errors="replace")
            # Comments and literals are not rename candidates.  Preserve byte
            # offsets so the resulting LSP positions still address `source`.
            syntax = mask_rust_non_code(source)
            for offset in doc_code_offsets(source, token):
                line, character = offset_to_position(source, offset)
                verdict = doctests.get((relative_path, line, character))
                if verdict is not None and (relative_path, line, verdict.utf16) in required_keys:
                    continue
                if (relative_path, line, character) in required_keys:
                    continue
                candidate_range = {"start": {"line": line, "character": character}, "end": {"line": line, "character": character + len(old_name)}}
                if verdict is not None and verdict.status == "DO_NOT_TOUCH":
                    do_not_touch.append({
                        "candidateId": f"REN-{relative_path}:{line}:{character}",
                        "path": relative_path,
                        "range": candidate_range,
                        "text": old_name,
                        "reason": verdict.detail,
                        "identityEvidence": [json.loads(row) for row in verdict.definitions],
                        "sourceCoordinateEvidence": {"kind": "LINE_CODEPOINT_COLUMN"},
                        "evidenceRefIds": [f"ev_protected_terminal_{len(do_not_touch):04d}"],
                    })
                    continue
                unresolved_terminals.append({
                    "candidateId": f"REN-{relative_path}:{line}:{character}",
                    "kind": "UNRESOLVED_RENAME_CANDIDATE",
                    "path": relative_path,
                    "range": candidate_range,
                    "reason": verdict.detail if verdict is not None else (
                        "doc-comment code block compiles as a doctest that cargo check does not build"
                        + (f" ({doctest_gap})" if doctest_gap else "")),
                    "providerDisagreement": False,
                    "semanticEvidence": [],
                    "sourceCoordinateEvidence": {"kind": "LINE_CODEPOINT_COLUMN"},
                })
            for match in token.finditer(syntax):
                line, character = offset_to_position(source, match.start())
                if (relative_path, line, character) in required_keys:
                    continue
                candidate_range = {
                    "start": {"line": line, "character": character},
                    "end": {"line": line, "character": character + len(old_name)},
                }
                candidate_id = f"REN-{relative_path}:{line}:{character}"
                try:
                    # Root readiness was proven once above.  A definition query
                    # is the positive identity evidence required here; running
                    # the full rename-readiness probe per lexical candidate is
                    # both redundant and pathologically slow.
                    alternate = provider.definition(Position(relative_path, line, character))
                    alternate_definitions = alternate.get("result") or []
                except Exception as error:  # noqa: BLE001
                    alternate_definitions = []
                    alternate = {"error": str(error)}
                alternate_keys = {
                    (row.get("path"), json.dumps(row.get("range"), sort_keys=True))
                    for row in alternate_definitions
                }
                if alternate_keys and alternate_keys.isdisjoint(root_definitions):
                    do_not_touch.append({
                        "candidateId": candidate_id,
                        "path": relative_path,
                        "range": candidate_range,
                        "text": old_name,
                        "reason": "semantic identity positively resolves to another canonical symbol",
                        "identityEvidence": alternate_definitions,
                        "sourceCoordinateEvidence": {"kind": "LINE_CODEPOINT_COLUMN"},
                        "evidenceRefIds": [f"ev_protected_terminal_{len(do_not_touch):04d}"],
                    })
                else:
                    unresolved_terminals.append({
                        "candidateId": candidate_id,
                        "kind": "UNRESOLVED_RENAME_CANDIDATE",
                        "path": relative_path,
                        "range": candidate_range,
                        "reason": "same-terminal candidate lacks positive alternate identity; provider omission is not DNT proof",
                        "providerDisagreement": bool(alternate_keys & root_definitions),
                        "semanticEvidence": alternate_definitions,
                        "sourceCoordinateEvidence": {"kind": "LINE_CODEPOINT_COLUMN"},
                    })
        do_not_touch.sort(key=lambda row: (row["path"], row["range"]["start"]["line"], row["range"]["start"]["character"]))

        unknown = list(unresolved_terminals)
        for row in must_change:
            if row["ownership"] not in MUST_CHANGE_OWNERSHIP:
                unknown.append({
                    "candidateId": "REN-" + row["path"] + ":" + str(row["range"]["start"]["line"]) + ":" + str(row["range"]["start"]["character"]),
                    "kind": "UNOWNED_RENAME_LOCATION",
                    "path": row["path"],
                    "range": row["range"],
                    "ownership": row["ownership"],
                    "evidenceRefIds": row["evidenceRefIds"],
                })
        evidence = [
            {
                "id": row["evidenceRefIds"][0],
                "artifact": row.get("membershipAuthority", "rust-analyzer textDocument/rename"),
                "path": row["path"],
                "range": row["range"],
                "status": "observed",
            }
            for index, row in enumerate(must_change)
        ]
        evidence.extend({
            "id": f"ev_protected_terminal_{index:04d}",
            "artifact": "tracked Rust source lexical terminal census",
            "path": row["path"],
            "range": row["range"],
            "status": "observed",
        } for index, row in enumerate(do_not_touch))
        source_owned = all(row["ownership"] in MUST_CHANGE_OWNERSHIP for row in must_change)
        closure_state = "VERIFIED_COMPLETE" if must_change and not unknown and source_owned else "INCOMPLETE_WITH_UNKNOWNS"
        affected_packages = sorted({row["package"] for row in must_change if row["package"]})
        loaded_packages = set(coverage["result"].get("packagesSuccessfullyLoaded") or [])
        unknown_keys = {
            (row["path"], row["range"]["start"]["line"], row["range"]["start"]["character"])
            for row in unknown if row.get("range")
        }
        universe_candidates = []
        for row in must_change:
            start = row["range"]["start"]
            candidate_id = "REN-" + row["path"] + ":" + str(start["line"]) + ":" + str(start["character"])
            row["candidateId"] = candidate_id
            unresolved = (row["path"], start["line"], start["character"]) in unknown_keys
            universe_candidates.append({
                "candidateId": candidate_id, "path": row["path"], "span": row["range"], "syntacticKind": "same_terminal_identifier",
                "semanticEvidence": [{"authority": "rust_analyzer_rename", "kind": "positive_target_identity", "evidenceRefIds": row["evidenceRefIds"]}],
                "negativeEvidence": [], "ownershipEvidence": [{"authority": "crate_ownership", "ownership": row["ownership"]}],
                "status": "UNKNOWN" if unresolved else "MUST_CHANGE",
                "reason": "source ownership unresolved" if unresolved else "semantic rename membership and source ownership proven",
                "providerDisagreement": False,
            })
        for row in do_not_touch:
            universe_candidates.append({
                "candidateId": row["candidateId"], "path": row["path"], "span": row["range"], "syntacticKind": "same_terminal_identifier",
                "semanticEvidence": [{"authority": "rust_analyzer_resolve_symbol", "definitions": row["identityEvidence"]}],
                "negativeEvidence": [{"authority": "rust_analyzer_resolve_symbol", "kind": "positive_alternate_identity", "definitions": row["identityEvidence"]}],
                "ownershipEvidence": [{"authority": "git_tracked_rust_source", "ownership": "SOURCE_OWNED_STATIC"}],
                "status": "DO_NOT_TOUCH", "reason": row["reason"], "providerDisagreement": False,
            })
        for row in unresolved_terminals:
            universe_candidates.append({
                "candidateId": row["candidateId"], "path": row["path"], "span": row["range"], "syntacticKind": "same_terminal_identifier",
                "semanticEvidence": [{"authority": "rust_analyzer_resolve_symbol", "definitions": row["semanticEvidence"]}],
                "negativeEvidence": [], "ownershipEvidence": [{"authority": "git_tracked_rust_source", "ownership": "SOURCE_OWNED_STATIC"}],
                "status": "UNKNOWN", "reason": row["reason"], "providerDisagreement": row["providerDisagreement"],
            })
        candidate_universe = make_universe(
            universe_id="rust-rename-" + digest({"repo": slash(str(repo)), "target": position.__dict__, "from": old_name})[:20],
            operation_family="rename",
            target_semantic_id=str(resolved["result"].get("symbol") or (position.path + ":" + str(position.line) + ":" + str(position.character))),
            builder="rust_rename_candidate_universe_v1",
            candidates=universe_candidates,
            candidate_sources=["tracked_rust_same_terminal_census", "rust_analyzer_rename", "rust_analyzer_resolve_symbol", "crate_ownership"],
            boundary=reconcile_program_boundary(
                repo=repo, language="rust", provider="rust_analyzer", loaded_files=provider.tracked, needles=[old_name],
            ),
        )
        closure = {
            "schemaVersion": SCHEMA_VERSION,
            "provider": "akasha.rust_semantic_provider.v0",
            "authority": "rust-analyzer/Cargo native semantics",
            "secondaryEvidence": "SCIP_SECONDARY_INDEXED_EVIDENCE",
            "canonicalTarget": {
                "anchor": position.__dict__,
                "definition": resolved["result"]["definition"],
                "prepareRename": prepared["result"],
                "from": old_name,
                "to": new_name,
            },
            "scope": {
                "repository": slash(str(repo.resolve())),
                "mustChangeCount": len(must_change),
                "affectedFileCount": len({row["path"] for row in must_change}),
                "affectedPackageCount": len(affected_packages),
                "doNotTouchCount": len(do_not_touch),
                "referenceCount": len(references["result"]),
                "referencesWithoutTargetSpelling": unspelled_references,
                "implementationCount": len(implementations["result"]),
            },
            "closureState": closure_state,
            "candidateUniverse": candidate_universe,
            "mustChange": must_change,
            "doNotTouch": do_not_touch,
            "unknown": unknown,
            "coverage": coverage["result"],
            "targetCoverage": {
                "owningPackage": owners.get(position.path),
                "affectedPackages": affected_packages,
                "allAffectedPackagesLoaded": set(affected_packages).issubset(loaded_packages),
                "allMustChangeSourceOwned": source_owned,
                "closureScope": "VERIFIED_WITHIN_FROZEN_SCOPE" if source_owned else "INCOMPLETE_WITH_UNKNOWNS",
            },
            "evidence": evidence,
            "generation": {
                "modelCalls": 0,
                "modelTokens": 0,
                "rustAnalyzerVersion": provider.lsp.version,
                "deterministic": True,
                "readiness": {
                    key: value
                    for key, value in provider.ensure_position_ready(position).items()
                    if key not in {"polls", "elapsedMs", "activeProgressTokens"}
                },
            },
        }
        closure["worksetSha256"] = digest([
            {"path": row["path"], "start": row["range"]["start"], "end": row["range"]["end"], "newText": row["newText"]}
            for row in must_change
        ])
        closure["closureSha256"] = digest(closure)
        return closure
    finally:
        provider.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=SCHEMA_VERSION)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--path", required=True)
    parser.add_argument("--line", type=int, required=True, help="zero-based line")
    parser.add_argument("--character", type=int, required=True, help="zero-based UTF-16 character")
    parser.add_argument("--old-name", required=True)
    parser.add_argument("--new-name", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--target-dir")
    parser.add_argument("--readiness-timeout", type=float, default=180.0)
    args = parser.parse_args()
    closure = build_closure(
        Path(args.repo).resolve(),
        Position(slash(args.path), args.line, args.character),
        args.old_name,
        args.new_name,
        Path(args.target_dir) if args.target_dir else None,
        args.readiness_timeout,
    )
    output = Path(args.out)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(closure, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps({
        "closureState": closure["closureState"],
        "mustChange": closure["scope"]["mustChangeCount"],
        "doNotTouch": closure["scope"]["doNotTouchCount"],
        "worksetSha256": closure["worksetSha256"],
        "closureSha256": closure["closureSha256"],
    }, indent=2))


if __name__ == "__main__":
    main()
