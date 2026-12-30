from __future__ import annotations

import ast
import base64
import doctest
import hashlib
import io
import re
import subprocess
import tokenize
from pathlib import Path, PurePosixPath
from typing import Any

from akasha_independent_verify_v1 import IDENTIFIER_EDGE, _git_files, residue_hits, residue_terms, sha256_or_none
from akasha_path_lifecycle_v0 import PathLifecycleRefusal, preflight_patch_inputs

SCHEMA = "akasha.residue_plan.v1"
NON_CODE_MENTION = "NON_CODE_MENTION"
DISTINCT_BINDING = "DISTINCT_BINDING"
RESIDUE_UNCLASSIFIED = "RESIDUE_UNCLASSIFIED"
HUMAN_CONFIRMED = "HUMAN_CONFIRMED"
RENAME_NEW_NAME_IN_USE = "RENAME_NEW_NAME_IN_USE"
DOCUMENT_SUFFIXES = {".md", ".markdown", ".rst", ".txt", ".adoc", ".asciidoc", ".org"}
DOCUMENT_NAMES = re.compile(r"(?i)(readme|changelog|changes|history|news|license|licence|notice|authors|contributors|contributing)(\.[\w.-]+)?")
SLASH_COMMENT_SUFFIXES = (".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".rs")
HASH_COMMENT_SUFFIXES = (".toml", ".cfg", ".ini", ".yaml", ".yml")
SOURCE_LANGUAGES = {".py": "python", ".pyi": "python", ".rs": "rust",
                    **{suffix: "typescript" for suffix in (".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs")}}
DATA_SUFFIXES = {".json", ".jsonc", ".json5", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".csv", ".tsv", ".xml", ".lock"}
TOOLCHAIN_FILES = re.compile(r"package\.json|pyproject\.toml|setup\.cfg|pytest\.ini|tox\.ini|Cargo\.toml|(?:ts|js)config.*\.json|deno\.jsonc?")


def _document(path: str) -> bool:
    name = PurePosixPath(path)
    return name.suffix.lower() in DOCUMENT_SUFFIXES or bool(DOCUMENT_NAMES.fullmatch(name.name))


def _plain_data(path: str) -> bool:
    name = PurePosixPath(path)
    return name.suffix.lower() in DATA_SUFFIXES and not TOOLCHAIN_FILES.fullmatch(name.name)


def _python_comments(text: str) -> list[tuple[int, int]]:
    starts = [0]
    for line in text.splitlines(keepends=True):
        starts.append(starts[-1] + len(line))
    lines = text.splitlines(keepends=True)

    def offset(row: int, column: int, byte_column: bool = False) -> int:
        line = lines[row - 1] if row - 1 < len(lines) else ""
        return starts[row - 1] + (len(line.encode("utf-8")[:column].decode("utf-8", errors="replace")) if byte_column else column)

    ranges = []
    try:
        for token in tokenize.generate_tokens(io.StringIO(text).readline):
            if token.type == tokenize.COMMENT:
                ranges.append((offset(*token.start), offset(*token.end)))
        tree = ast.parse(text)
    except (tokenize.TokenError, SyntaxError, ValueError, IndentationError):
        return ranges
    for node in ast.walk(tree):
        body = getattr(node, "body", None)
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and body:
            first = body[0]
            if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str):
                ranges.append((offset(first.lineno, first.col_offset, True), offset(first.end_lineno, first.end_col_offset, True)))
    return ranges


_RUST_DOC_LINE = re.compile(r"[ \t]*(//(?:/(?!/)|!))")


def _rust_doc_code_starts(text: str) -> set[int]:
    """Offsets of `///`/`//!` comments whose text rustdoc may compile as a doctest.

    rustdoc strips the comment markers and the docs' common indentation, then
    compiles fenced code blocks and indented code blocks. A line counts when
    it is inside a fence or indented four or more columns past that common
    indentation; the second test also catches list continuations, which only
    keeps more lines as code.
    """
    code: set[int] = set()
    group: list[tuple[int, str]] = []

    def width(body: str) -> int:
        return len(body.expandtabs(4)) - len(body.expandtabs(4).lstrip(" "))

    def flush() -> None:
        indent = min((width(body) for _start, body in group if body.strip()), default=0)
        fenced = False
        for start, body in group:
            if not body.strip(): continue
            relative = width(body) - indent
            if relative <= 3 and body.strip().startswith(("```", "~~~")):
                fenced = not fenced
            elif fenced or relative >= 4:
                code.add(start)
        group.clear()

    kind, offset = None, 0
    for line in text.split("\n"):
        match = _RUST_DOC_LINE.match(line)
        if not match or match.group(1) != kind:
            flush()
        kind = match.group(1) if match else None
        if match:
            group.append((offset + match.start(1), line[match.end(1):].rstrip("\r")))
        offset += len(line) + 1
    flush()
    return code


def _slash_comments(text: str, rust: bool) -> list[tuple[int, int]]:
    """Comments are not code, except Rust doc-comment lines rustdoc compiles as doctests."""
    ranges, index, length = [], 0, len(text)
    doc_code = _rust_doc_code_starts(text) if rust else set()
    while index < length:
        char, pair = text[index], text[index:index + 2]
        if pair == "//":
            end = text.find("\n", index)
            end = length if end < 0 else end
            if index not in doc_code:
                ranges.append((index, end))
            index = end
        elif pair == "/*":
            depth, cursor = 1, index + 2
            while cursor < length and depth:
                if text.startswith("/*", cursor) and rust:
                    depth, cursor = depth + 1, cursor + 2
                elif text.startswith("*/", cursor):
                    depth, cursor = depth - 1, cursor + 2
                else:
                    cursor += 1
            if not (rust and text[index:index + 3] in {"/**", "/*!"}):
                ranges.append((index, cursor))
            index = cursor
        elif rust and re.match(r"r#*\"", text[index:index + 8]) and (index == 0 or not re.match(r"\w", text[index - 1])):
            hashes = len(re.match(r"r(#*)\"", text[index:]).group(1))
            end = text.find("\"" + "#" * hashes, index + 2 + hashes)
            index = length if end < 0 else end + 1 + hashes
        elif char == "'" and rust and not re.match(r"'(?:\\.[^']*|[^\\'])'", text[index:index + 12]):
            index += 1
        elif char in "\"'`":
            cursor = index + 1
            while cursor < length and text[cursor] != char:
                cursor += 2 if text[cursor] == "\\" else 1
            index = cursor + 1
        else:
            index += 1
    return ranges


def _hash_comments(text: str) -> list[tuple[int, int]]:
    ranges, start = [], 0
    for line in text.splitlines(keepends=True):
        match = re.match(r"""(?:[^#;'"]|'[^']*'|"[^"]*")*([#;])""", line)
        if match and (match.group(1) == "#" or not line[:match.start(1)].strip()):
            ranges.append((start + match.start(1), start + len(line)))
        start += len(line)
    return ranges


def _doctest_lines(path: str, text: str) -> set[int]:
    """Lines doctest executes or compares: example source and expected output, in Python docstrings and in text documents."""
    def example_lines(block: str, first_line: int) -> set[int]:
        try:
            parts = doctest.DocTestParser().parse(block)
        except ValueError:
            return {first_line + index for index, line in enumerate(block.split("\n")) if line.lstrip().startswith((">>>", "..."))}
        # Expected output is compared at run time: a rename can change what it prints.
        return {first_line + part.lineno + index for part in parts if isinstance(part, doctest.Example)
                for index in range((part.source.count("\n") or 1) + part.want.count("\n"))}
    if _document(path):
        # doctest reads text files with universal newlines; a CR left on a blank line would extend expected output.
        return example_lines(text.replace("\r\n", "\n"), 1)
    if not path.endswith((".py", ".pyi")):
        return set()
    try:
        tree = ast.parse(text)
    except (SyntaxError, ValueError):
        return set()
    lines: set[int] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Constant) and isinstance(node.value, str) and ">>>" in node.value:
            lines |= example_lines(node.value, node.lineno)
    return lines


DOC_INCLUDE = re.compile(r"\bdoc\s*=\s*include_str!\s*\(\s*([^)]*)\)")


def _rust_doc_includes(root: Path) -> tuple[set[str], bool]:
    """Files rustdoc compiles as crate docs through `doc = include_str!(...)`, and whether any path is not a literal."""
    listed = subprocess.run(["git", "-c", f"safe.directory={root.as_posix()}", "ls-files", "-z", "--", "*.rs"], cwd=root, capture_output=True)
    included, opaque = set(), False
    for relative in listed.stdout.decode("utf-8", errors="replace").split("\0"):
        if not relative:
            continue
        text = (root / relative).read_bytes().decode("utf-8", errors="replace")
        for match in DOC_INCLUDE.finditer(text):
            literal = re.fullmatch(r'\s*"([^"\\]+)"\s*,?\s*', match.group(1))
            if literal is None:
                opaque = True
                continue
            target = (root / relative).parent / literal.group(1)
            try:
                included.add(target.resolve().relative_to(root).as_posix())
            except ValueError:
                opaque = True
    return included, opaque


def _markdown_code_lines(text: str) -> set[int]:
    """Lines inside fenced or indented code blocks of a markdown file; rustdoc compiles them as doctests."""
    lines, fence, previous_blank = set(), None, True
    for number, line in enumerate(text.replace("\r\n", "\n").split("\n"), 1):
        marker = re.match(r"\s{0,3}(`{3,}|~{3,})", line)
        if fence is None and marker:
            fence = marker.group(1)[0] * len(marker.group(1))
        elif fence is not None and marker and marker.group(1).startswith(fence):
            fence = None
        elif fence is not None or (previous_blank and re.match(r"( {4}|\t)\S", line)):
            lines.add(number)
        previous_blank = not line.strip() or (number in lines and fence is None)
    return lines


def _comment(path: str, text: str, offset: int, cache: dict[str, list[tuple[int, int]]]) -> bool:
    if path not in cache:
        cache[path] = (_python_comments(text) if path.endswith((".py", ".pyi")) else
                       _slash_comments(text, path.endswith(".rs")) if path.endswith(SLASH_COMMENT_SUFFIXES) else
                       _hash_comments(text) if path.endswith(HASH_COMMENT_SUFFIXES) else [])
    return any(start <= offset < end for start, end in cache[path])


def _source_offset(path: str, text: str, offset: int, recipes: dict[str, list[dict[str, Any]]],
                   relocated: dict[str, str], created: set[str]) -> tuple[str, int | None]:
    if path in created:
        return path, None
    source = relocated.get(path, path)
    rows = recipes.get(source)
    if not rows:
        return source, offset
    byte = len(text[:offset].encode("utf-8"))
    delta = 0
    for row in sorted(rows, key=lambda item: int(item["byteStart"])):
        replacement = len(base64.b64decode(row["replacementBytesBase64"]))
        start = int(row["byteStart"]) + delta
        if byte < start:
            break
        if byte < start + replacement:
            return source, None
        delta += replacement - (int(row["byteEnd"]) - int(row["byteStart"]))
    return source, byte - delta


def plan_residue(repo: Path, intents: list[dict[str, Any]], recipes: list[dict[str, Any]], actions: list[dict[str, Any]],
                 evidence: list[dict[str, Any]], operation_family: str) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    root = Path(repo).resolve()
    terms = list({term["id"]: term for intent in intents for term in residue_terms(root, intent)}.values())
    languages: dict[str, set[str]] = {}
    for intent in intents:
        for term in residue_terms(root, intent):
            languages.setdefault(term["id"], set()).add(str(intent.get("language")))
    before = residue_hits(root, terms)
    try:
        checked = preflight_patch_inputs(root, recipes, actions)
        overlay, touched = {path: state.content for path, state in checked.outputs.items()}, set(checked.affected_paths)
    except PathLifecycleRefusal:
        overlay, touched = {}, {str(row.get("path")) for row in recipes}
    after = residue_hits(root, terms, overlay)
    by_path: dict[str, list[dict[str, Any]]] = {}
    for row in recipes:
        by_path.setdefault(str(row["path"]), []).append(row)
    relocated = {str(row["destinationPath"]): str(row["sourcePath"]) for row in actions if row.get("actionType") == "RELOCATE_FILE"}
    created = {str(row["path"]) for row in actions if row.get("actionType") == "CREATE_FILE"}
    roles: dict[tuple[str, int], list[dict[str, Any]]] = {}
    for row in evidence:
        line = (row.get("sourceLocation") or {}).get("line1Based")
        if row.get("path") and line:
            roles.setdefault((str(row["path"]), int(line)), []).append(row)
    texts: dict[str, str] = {}
    comments: dict[str, list[tuple[int, int]]] = {}
    doctests: dict[str, set[int]] = {}
    rust_docs, rust_docs_opaque = _rust_doc_includes(root) if "rust" in {lang for langs in languages.values() for lang in langs} else (set(), False)
    kept, unknown = [], []
    for hit in after:
        # Decode bytes exactly as residue_hits does: newline translation would shift every offset in a CRLF file.
        post = (overlay[hit["path"]] if hit["path"] in overlay else (root / hit["path"]).read_bytes()).decode("utf-8", errors="replace")
        entry = {key: hit[key] for key in ("path", "line1Based", "text", "term")}
        if hit["path"] not in doctests:
            doctests[hit["path"]] = _doctest_lines(hit["path"], post)
            if hit["path"] in rust_docs or (rust_docs_opaque and PurePosixPath(hit["path"]).suffix.lower() in {".md", ".markdown"}):
                doctests[hit["path"]] |= _markdown_code_lines(post)
        executed = int(hit["line1Based"]) in doctests[hit["path"]]
        if not executed and (_document(hit["path"]) or _comment(hit["path"], post, hit["offset"], comments)):
            kept.append({**entry, "reason": NON_CODE_MENTION, "evidence": "documentation file" if _document(hit["path"]) else "comment or docstring"})
            continue
        if _plain_data(hit["path"]):
            kept.append({**entry, "reason": NON_CODE_MENTION, "evidence": "data file no language toolchain reads"})
            continue
        language = SOURCE_LANGUAGES.get(PurePosixPath(hit["path"]).suffix.lower())
        if language and language not in languages[hit["term"]]:
            kept.append({**entry, "reason": DISTINCT_BINDING, "evidence": f"{language} source cannot bind a {'/'.join(sorted(languages[hit['term']]))} symbol"})
            continue
        source, offset = _source_offset(hit["path"], post, hit["offset"], by_path, relocated, created)
        if offset is not None and source not in texts:
            texts[source] = (root / source).read_bytes().decode("utf-8", errors="replace")
        pre = texts.get(source, "")
        if offset is not None:
            offset = len(pre.encode("utf-8")[:offset].decode("utf-8", errors="replace")) if source in by_path else offset
        line = pre.count("\n", 0, offset) + 1 if offset is not None else 1
        rows = roles.get((source, line), []) if offset is not None else []
        if any(row.get("role") == "UNKNOWN" for row in rows):
            continue
        keep = next((row for row in rows if row.get("role") == "DO_NOT_TOUCH"), None)
        if keep is not None and keep.get("confirmedBy") == "human":
            kept.append({**entry, "reason": HUMAN_CONFIRMED, "confirmedBy": "human", "evidence": f"{keep['candidateId']}: a person confirmed this site is left alone"})
            continue
        if keep is not None:
            proof = keep.get("reason") or next((item.get("detail") or item.get("proof") for item in keep.get("positiveDntEvidence") or [] if isinstance(item, dict)), None)
            kept.append({**entry, "reason": DISTINCT_BINDING, "evidence": f"{keep['candidateId']}: {proof or 'positive DO_NOT_TOUCH evidence'}"})
            continue
        column = (offset - pre.rfind("\n", 0, offset) - 1) if offset is not None else 0
        width = len(next(term["spelling"] for term in terms if term["id"] == hit["term"]))
        unknown.append({
            "candidateId": "RESIDUE-" + hashlib.sha256(f"{source}:{line}:{column}:{hit['term']}".encode()).hexdigest()[:24].upper(),
            "path": source, "spelling": hit["term"].split(":", 1)[1],
            "span": {"kind": "LINE_CODEPOINT_COLUMN", "start": {"line": line - 1, "character": column}, "end": {"line": line - 1, "character": column + width}},
            "status": "UNKNOWN", "role": "UNKNOWN", "operationRole": "UNKNOWN",
            "operationState": {"RENAME_SYMBOL": "UNKNOWN_RENAME_STATE", "CHANGE_CONTRACT_OR_SIGNATURE": "UNKNOWN_CONTRACT_STATE"}.get(operation_family, "UNKNOWN_STATE"),
            "reason": RESIDUE_UNCLASSIFIED, "textualEditRequired": False,
            "semanticEvidence": [], "negativeEvidence": [],
            "ownershipEvidence": [{"authority": "independent_residue_search", "term": hit["term"], "text": hit["text"]}],
        })
    pinned = sorted(touched | {hit["path"] for hit in before})
    record = {"schemaVersion": SCHEMA, "terms": terms, "doNotTouch": kept,
              "fileSha256": {path: sha256_or_none(root / path) for path in pinned}}
    return record, list({row["candidateId"]: row for row in unknown}.values())


CAPTURE_SUFFIXES = {**SOURCE_LANGUAGES, **{suffix: "typescript" for suffix in (".vue", ".svelte", ".astro")}}


def rename_capture_unknowns(repo: Path, intent: dict[str, Any], recipes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Every existing occurrence of a rename's new name, as UNKNOWN: a renamed or kept reference could bind to it instead.

    Renaming `compute` to a name some scope already reaches through a nearer
    binding (a glob import, a local, a shadowing item) compiles and changes
    which item a call reaches. Nothing here proves a site binds nowhere, so a
    rename that edits text refuses whenever the new name already appears as an
    identifier in that language's sources (Rust: also in markdown rustdoc
    compiles through `doc = include_str!`), comments and strings included.
    """
    language = str(intent.get("language") or "")
    new_name = str(intent.get("newName") or (intent.get("operationDetails") or {}).get("newName") or "")
    if intent.get("operation") != "RENAME_SYMBOL" or not recipes or not new_name:
        return []
    root = Path(repo).resolve()
    included = _rust_doc_includes(root)[0] if language == "rust" else set()
    token = re.compile(rf"(?<![{IDENTIFIER_EDGE}]){re.escape(new_name)}(?![{IDENTIFIER_EDGE}])")
    rows = []
    for path in _git_files(root):
        if CAPTURE_SUFFIXES.get(PurePosixPath(path).suffix.lower()) != language and path not in included:
            continue
        file = root / path
        if not file.is_file() or file.is_symlink():
            continue
        text = file.read_bytes().decode("utf-8", errors="replace")
        for match in token.finditer(text):
            line = text.count("\n", 0, match.start())
            column = match.start() - text.rfind("\n", 0, match.start()) - 1
            end = text.find("\n", match.start())
            rows.append({
                "candidateId": "CAPTURE-" + hashlib.sha256(f"{path}:{line}:{column}:{new_name}".encode()).hexdigest()[:24].upper(),
                "path": path, "spelling": new_name,
                "span": {"kind": "LINE_CODEPOINT_COLUMN", "start": {"line": line, "character": column}, "end": {"line": line, "character": column + len(new_name)}},
                "status": "UNKNOWN", "role": "UNKNOWN", "operationRole": "UNKNOWN", "operationState": "UNKNOWN_RENAME_STATE",
                "reason": RENAME_NEW_NAME_IN_USE, "textualEditRequired": False,
                "unknownReason": f"{new_name} already occurs here; the renamed or kept references could bind to it instead of the target",
                "semanticEvidence": [], "negativeEvidence": [],
                "ownershipEvidence": [{"authority": "rename_new_name_census", "newName": new_name,
                                       "text": text[text.rfind("\n", 0, match.start()) + 1:end if end >= 0 else len(text)].rstrip("\r")}],
            })
    return rows


__all__ = ["DISTINCT_BINDING", "HUMAN_CONFIRMED", "NON_CODE_MENTION", "RENAME_NEW_NAME_IN_USE", "RESIDUE_UNCLASSIFIED", "plan_residue", "rename_capture_unknowns"]
