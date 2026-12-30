from __future__ import annotations

"""Deterministic TypeScript/Python RENAME_SYMBOL compiler v0.

Native semantic providers contribute evidence.  A separate syntax census owns
the candidate universe, and every textual change compiles through raw-recipe.v1.
"""

import ast
import codecs
import hashlib
import io
import json
import keyword
import re
import subprocess
import tokenize
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from akasha_candidate_universe_v0 import make_universe, reconcile_program_boundary
from akasha_repository_path_v1 import included_source, python_module_name
from akasha_patch_plan_v0 import repository_identity
from akasha_raw_recipe_v0 import RawRecipeRefusal, compile_raw_recipe, preflight_raw_recipes
from akasha_independent_verify_v1 import _git_files
from akasha_residue_plan_v1 import _document
from python_call_binding_v1 import classify_doctest_names


SCHEMA_VERSION = "akasha.rename_execution_pack.v0"
OPERATION = "RENAME_SYMBOL"
RENAME_STATES = {"NEEDS_RENAME", "ALREADY_RENAMED", "SEMANTIC_NO_TEXT", "UNKNOWN_RENAME_STATE", "NOT_TARGET_SYMBOL"}
RENAME_ROLES = {
    "ROOT_DECLARATION", "REFERENCE", "IMPORT_OR_EXPORT", "CONTRACT_DECLARATION",
    "IMPLEMENTATION", "OVERRIDE", "TYPE_REFERENCE", "STATIC_STRING", "SEMANTIC_NO_TEXT",
    "POSITIVE_DNT", "DYNAMIC_RISK", "UNKNOWN",
}


class RenameRefusal(RuntimeError):
    def __init__(self, code: str, detail: str) -> None:
        super().__init__(f"{code}: {detail}")
        self.code = code
        self.detail = detail


def _digest(value: Any) -> str:
    raw = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest().upper()


def _rel(path: Path, root: Path) -> str:
    return path.relative_to(root).as_posix()


def _source_files(root: Path, language: str) -> list[Path]:
    extensions = {"typescript": {".ts", ".tsx"}, "python": {".py"}}[language]
    ignored = {".git", ".akasha", "node_modules", "dist", "build", "__pycache__", ".venv", "venv"}
    return sorted(
        (path for path in root.rglob("*") if path.is_file() and path.suffix in extensions and included_source(root, path, ignored)),
        key=lambda path: _rel(path, root),
    )


def _target_descriptor(intent: dict[str, Any]) -> tuple[dict[str, Any], str, str]:
    target = intent.get("target")
    if not isinstance(target, dict):
        raise RenameRefusal("RENAME_TARGET_DESCRIPTOR_REQUIRED", "target must carry canonicalSymbol and path")
    details = intent.get("operationDetails") or {}
    canonical = str(target.get("canonicalSymbol") or "")
    old_name = str(details.get("oldName") or canonical.split("::")[-1].split(".")[-1])
    new_name = str(intent.get("newName") or "")
    if not target.get("path") or not canonical or not old_name or not new_name:
        raise RenameRefusal("RENAME_TARGET_DESCRIPTOR_REQUIRED", "path/canonicalSymbol/oldName/newName")
    if old_name == new_name:
        raise RenameRefusal("RENAME_NAME_UNCHANGED", old_name)
    language = str(intent.get("language") or "")
    if language == "typescript" and not re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]*", new_name):
        raise RenameRefusal("RENAME_NEW_NAME_INVALID", new_name)
    if language == "python" and (not new_name.isidentifier() or keyword.iskeyword(new_name)):
        raise RenameRefusal("RENAME_NEW_NAME_INVALID", new_name)
    return target, old_name, new_name


def _candidate_id(language: str, path: str, start: int, end: int, role: str) -> str:
    return "REN-" + hashlib.sha256(f"{language}:{path}:{start}:{end}:{role}".encode()).hexdigest()[:24].upper()


def _row(
    *, language: str, path: str, start: int, end: int, spelling: str, role: str,
    status: str, state: str, semantic: list[Any], negative: list[Any], ownership: list[Any],
    textual: bool = False, replacement: str | None = None, syntax_kind: str | None = None,
) -> dict[str, Any]:
    result = {
        "candidateId": _candidate_id(language, path, start, end, role),
        "path": path,
        "span": {"kind": "RAW_BYTE_RANGE", "byteStart": start, "byteEnd": end, "start": start, "end": end},
        "spelling": spelling,
        "role": role,
        "status": status,
        "operationState": state,
        "textualEditRequired": textual,
        "semanticEvidence": semantic,
        "negativeEvidence": negative,
        "ownershipEvidence": ownership,
    }
    if replacement is not None:
        result["replacement"] = replacement
    if syntax_kind:
        result["syntaxKind"] = syntax_kind
    return result


def _typescript_evidence(repo: Path, target: dict[str, Any], old_name: str, new_name: str) -> dict[str, Any]:
    script = Path(__file__).with_name("typescript_rename_semantic_provider_v0.mjs")
    argv = [
        "node", str(script), "--repo", str(repo), "--file", str(target["path"]),
        "--old-name", old_name, "--new-name", new_name,
    ]
    if target.get("container") is not None: argv.extend(["--container", str(target["container"])])
    if target.get("line") is not None: argv.extend(["--line", str(target["line"])])
    if target.get("character") is not None: argv.extend(["--character", str(target["character"])])
    process = subprocess.run(argv, cwd=repo, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=240)
    if process.returncode:
        raise RenameRefusal("TYPESCRIPT_RENAME_PROVIDER_FAILED", process.stderr[-2000:])
    try: payload = json.loads(process.stdout)
    except json.JSONDecodeError as error: raise RenameRefusal("TYPESCRIPT_RENAME_PROVIDER_INVALID", process.stdout[-1000:]) from error
    if payload.get("status") != "OK": raise RenameRefusal(str(payload.get("reason") or "TYPESCRIPT_RENAME_PROVIDER_FAILED"), str(payload.get("detail") or ""))
    return payload


def _typescript_pack(repo: Path, intent: dict[str, Any], validation: dict[str, Any]) -> dict[str, Any]:
    target, old_name, new_name = _target_descriptor(intent)
    evidence = _typescript_evidence(repo, target, old_name, new_name)
    omissions = {str(value) for value in (intent.get("operationDetails") or {}).get("providerOmissions") or []}
    candidates: list[dict[str, Any]] = []
    for item in evidence["census"]:
        path, start, end = str(item["path"]), int(item["start"]), int(item["end"])
        key = f"{path}:{start}:{end}"
        spelling = str(item["spelling"])
        provider_member = bool(item.get("providerMember")) and key not in omissions
        same_symbol = bool(item.get("sameSymbol"))
        dynamic = bool(item.get("dynamic"))
        is_root = path == str(target["path"]) and bool(item.get("isDefinition")) and (
            target.get("container") is None or item.get("container") == target.get("container")
        )
        if evidence["target"]["alreadyRenamed"] and is_root and spelling == new_name:
            candidates.append(_row(
                language="typescript", path=path, start=start, end=end, spelling=spelling, role="ROOT_DECLARATION",
                status="MUST_CHANGE", state="ALREADY_RENAMED", textual=False,
                semantic=[{"kind": "native_symbol_identity", "provider": evidence["provider"], "alreadyRenamed": True}],
                negative=[], ownership=[{"kind": "target_descriptor", "path": path, "container": item.get("container")}], syntax_kind=item.get("syntaxKind"),
            ))
        elif provider_member and spelling == old_name:
            role = "ROOT_DECLARATION" if is_root else ("IMPORT_OR_EXPORT" if item.get("declarationKind") in {"ImportSpecifier", "ExportSpecifier"} else "REFERENCE")
            candidates.append(_row(
                language="typescript", path=path, start=start, end=end, spelling=spelling, role=role,
                status="MUST_CHANGE", state="NEEDS_RENAME", textual=True, replacement=new_name,
                semantic=[{"kind": "typescript_findRenameLocations", "path": path, "span": [start, end]}], negative=[],
                ownership=[{"kind": "checker_symbol_equal_target", "value": same_symbol}], syntax_kind=item.get("syntaxKind"),
            ))
        elif spelling == old_name and (same_symbol or key in omissions):
            candidates.append(_row(
                language="typescript", path=path, start=start, end=end, spelling=spelling, role="DYNAMIC_RISK" if dynamic else "REFERENCE",
                status="UNKNOWN", state="UNKNOWN_RENAME_STATE", semantic=[], negative=[],
                ownership=[{"kind": "provider_omission" if key in omissions else "same_symbol_without_rename_location", "key": key}], syntax_kind=item.get("syntaxKind"),
            ))
        elif spelling == old_name and dynamic:
            candidates.append(_row(
                language="typescript", path=path, start=start, end=end, spelling=spelling, role="DYNAMIC_RISK",
                status="UNKNOWN", state="UNKNOWN_RENAME_STATE", semantic=[], negative=[],
                ownership=[{"kind": "computed_or_string_reference", "syntaxKind": item.get("syntaxKind")}], syntax_kind=item.get("syntaxKind"),
            ))
        elif spelling == old_name:
            candidates.append(_row(
                language="typescript", path=path, start=start, end=end, spelling=spelling, role="POSITIVE_DNT",
                status="DO_NOT_TOUCH", state="NOT_TARGET_SYMBOL", semantic=[],
                negative=[{"kind": "typescript_checker_distinct_symbol", "sameSymbol": False}],
                ownership=[{"kind": "syntax_census", "syntaxKind": item.get("syntaxKind")}], syntax_kind=item.get("syntaxKind"),
            ))
    universe = make_universe(
        universe_id="RENAME-TS-" + _digest({"target": target, "old": old_name, "new": new_name})[:24],
        operation_family=OPERATION,
        target_semantic_id=str(target["canonicalSymbol"]),
        builder="typescript-ast-census+repo-pinned-language-service-rename-reconciliation",
        candidates=candidates,
        candidate_sources=["typescript AST identifier/string census", "TypeScript LanguageService.findRenameLocations", "TypeChecker symbol identity"],
        boundary=reconcile_program_boundary(
            repo=repo, language="typescript", provider=evidence["provider"], loaded_files=evidence["loadedFiles"], needles=[old_name],
        ),
    )
    return _finish_pack(repo, intent, validation, universe, evidence)


@dataclass
class PyToken:
    path: str
    start: int
    end: int
    text: str
    line: int
    column: int
    token_type: int


@dataclass
class PyFile:
    path: str
    module: str
    text: str
    raw: bytes
    tree: ast.AST
    tokens: list[PyToken]
    parents: dict[ast.AST, ast.AST]


def _from_module(file: PyFile, node: ast.ImportFrom) -> str:
    if not node.level:
        return node.module or ""
    package = file.module.split(".") if file.path.endswith("__init__.py") else file.module.split(".")[:-1]
    return ".".join([*package[:max(0, len(package) - node.level + 1)], *([node.module] if node.module else [])])


def _python_file(repo: Path, path: Path) -> PyFile | None:
    raw = path.read_bytes()
    try:
        text = raw.decode("utf-8-sig")
        tree = ast.parse(text)
    except (UnicodeDecodeError, SyntaxError):
        return None
    relative = _rel(path, repo)
    line_chars = text.splitlines(keepends=True)
    bom = 3 if raw.startswith(b"\xef\xbb\xbf") else 0
    raw_lines = raw[bom:].splitlines(keepends=True)
    raw_starts, cursor = [], bom
    for line in raw_lines:
        raw_starts.append(cursor); cursor += len(line)
    tokens: list[PyToken] = []
    try:
        for token in tokenize.generate_tokens(io.StringIO(text).readline):
            if token.type not in {tokenize.NAME, tokenize.STRING, tokenize.OP}: continue
            row, col = token.start
            erow, ecol = token.end
            if row != erow: continue
            prefix = line_chars[row - 1][:col].encode("utf-8")
            body = line_chars[row - 1][col:ecol].encode("utf-8")
            start = raw_starts[row - 1] + len(prefix)
            tokens.append(PyToken(relative, start, start + len(body), token.string, row - 1, col, token.type))
    except (tokenize.TokenError, IndexError): return None
    parents: dict[ast.AST, ast.AST] = {}
    for parent in ast.walk(tree):
        for child in ast.iter_child_nodes(parent): parents[child] = parent
    return PyFile(relative, python_module_name(repo, relative), text, raw, tree, tokens, parents)


def _node_span(node: ast.AST) -> tuple[int, int, int, int]:
    return (int(getattr(node, "lineno", 1)) - 1, int(getattr(node, "col_offset", 0)), int(getattr(node, "end_lineno", 1)) - 1, int(getattr(node, "end_col_offset", 0)))


def _token_for_name(file: PyFile, line: int, byte_col: int, name: str) -> PyToken | None:
    # AST columns are UTF-8 byte columns; tokenize columns are code points.
    source_line = file.text.splitlines()[line] if line < len(file.text.splitlines()) else ""
    prefix_bytes = 0
    char_col = 0
    for char_col, char in enumerate(source_line):
        if prefix_bytes >= byte_col: break
        prefix_bytes += len(char.encode("utf-8"))
    else: char_col = len(source_line)
    return next((row for row in file.tokens if row.line == line and row.column >= char_col and row.text == name), None)


def _scope_chain(file: PyFile, node: ast.AST) -> list[ast.AST]:
    rows: list[ast.AST] = []
    cursor: ast.AST | None = node
    while cursor:
        if isinstance(cursor, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)): rows.append(cursor)
        cursor = file.parents.get(cursor)
    return rows


def _scope_binds(scope: ast.AST, name: str, exclude: ast.AST | None = None) -> bool:
    if isinstance(scope, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
        args = [*scope.args.posonlyargs, *scope.args.args, *scope.args.kwonlyargs]
        if scope.args.vararg: args.append(scope.args.vararg)
        if scope.args.kwarg: args.append(scope.args.kwarg)
        if any(row.arg == name for row in args): return True
    for node in ast.walk(scope):
        if node is exclude: continue
        # Do not count bindings belonging to a nested lexical scope.
        cursor = node
        while cursor is not scope and cursor in getattr(scope, "_ak_parents", {}): cursor = scope._ak_parents[cursor]  # pragma: no cover
        if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Param)) and node.id == name: return True
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name == name: return True
        if isinstance(node, ast.alias) and (node.asname or node.name.split(".")[-1]) == name: return True
    return False


def _python_doctest_rows(repo: Path, files: list[PyFile], old_name: str, new_name: str, renamed: set[tuple[str, int, int]],
                         method_target: bool, omissions: set[str]) -> list[dict[str, Any]]:
    """Doctest example sites in docstrings and in the text files doctest may run, classified by scope resolution."""
    raws: dict[str, tuple[bytes, str]] = {file.path: (file.raw, file.text) for file in files}
    documents: dict[str, str] = {}
    for path in _git_files(repo):
        if not _document(path) or not (repo / path).is_file(): continue
        raw = (repo / path).read_bytes()
        if b">>>" not in raw or old_name.encode() not in raw: continue
        try: documents[path] = raw.decode("utf-8-sig")
        except UnicodeDecodeError: continue
        raws[path] = (raw, documents[path])
    rows = []
    for site in classify_doctest_names(repo, {file.path: file.text for file in files}, documents, old_name, renamed, method_target=method_target):
        raw, text = raws[site.path]
        start = (3 if raw.startswith(codecs.BOM_UTF8) else 0) + len(text[:site.offset].encode("utf-8"))
        end = start + len(old_name.encode("utf-8"))
        status, detail = site.status, site.detail
        if status == "MUST_CHANGE" and f"{site.path}:{start}:{end}" in omissions:
            status, detail = "UNKNOWN", f"provider omission: {detail}"
        common = {"language": "python", "path": site.path, "start": start, "end": end, "spelling": old_name, "role": site.role, "syntax_kind": "DOCTEST"}
        if status == "MUST_CHANGE":
            row = _row(**common, status=status, state="NEEDS_RENAME", textual=True, replacement=new_name,
                       semantic=[{"kind": "python_doctest_scope_resolution", "detail": detail}], negative=[],
                       ownership=[{"kind": "python_doctest_scope_resolution", "detail": detail}])
        elif status == "DO_NOT_TOUCH":
            row = _row(**common, status=status, state="NOT_TARGET_SYMBOL", semantic=[],
                       negative=[{"kind": "positive_non_membership", "proof": detail, "detail": detail}],
                       ownership=[{"kind": "python_doctest_scope_resolution"}])
        else:
            row = _row(**common, status="UNKNOWN", state="UNKNOWN_RENAME_STATE", semantic=[], negative=[],
                       ownership=[{"kind": "python_doctest_scope_resolution", "detail": detail}])
            row["unknownReason"] = detail
        rows.append(row)
    return rows


def _python_pack(repo: Path, intent: dict[str, Any], validation: dict[str, Any]) -> dict[str, Any]:
    target, old_name, new_name = _target_descriptor(intent)
    files = [row for path in _source_files(repo, "python") if (row := _python_file(repo, path)) is not None]
    by_path = {row.path: row for row in files}
    target_file = by_path.get(str(target["path"]))
    if not target_file: raise RenameRefusal("RENAME_ROOT_NOT_FOUND", str(target["path"]))
    container = target.get("container")
    declarations: list[tuple[PyFile, ast.AST, str | None]] = []
    for file in files:
        for node in ast.walk(file.tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                parent = file.parents.get(node)
                owner = parent.name if isinstance(parent, ast.ClassDef) else None
                declarations.append((file, node, owner))
            elif isinstance(node, (ast.Assign, ast.AnnAssign)) and isinstance(getattr(node, "target", None), ast.Name):
                parent = file.parents.get(node)
                owner = parent.name if isinstance(parent, ast.ClassDef) else None
                declarations.append((file, node.target, owner))
            elif isinstance(node, ast.Assign):
                parent = file.parents.get(node)
                owner = parent.name if isinstance(parent, ast.ClassDef) else None
                for assignment in node.targets:
                    if isinstance(assignment, ast.Name): declarations.append((file, assignment, owner))
            elif isinstance(node, ast.alias) and node.asname:
                declarations.append((file, node, None))
    def declaration_name(node: ast.AST) -> str | None:
        return getattr(node, "asname", None) or getattr(node, "name", getattr(node, "id", None))
    roots_old = [(file, node, owner) for file, node, owner in declarations if file.path == target_file.path and declaration_name(node) == old_name and (container is None or owner == container)]
    roots_new = [(file, node, owner) for file, node, owner in declarations if file.path == target_file.path and declaration_name(node) == new_name and (container is None or owner == container)]
    already = not roots_old and len(roots_new) == 1
    roots = roots_old or roots_new
    if len(roots) != 1: raise RenameRefusal("RENAME_ROOT_AMBIGUOUS" if roots else "RENAME_ROOT_NOT_FOUND", f"{target_file.path}:{container}:{old_name}")
    root_file, root_node, _ = roots[0]
    root_module = root_file.module
    is_method = container is not None and isinstance(root_node, (ast.FunctionDef, ast.AsyncFunctionDef))

    class_bases: dict[str, set[str]] = {}
    for file in files:
        for node in ast.walk(file.tree):
            if isinstance(node, ast.ClassDef):
                class_bases.setdefault(node.name, set()).update(
                    base.id if isinstance(base, ast.Name) else base.attr if isinstance(base, ast.Attribute) else "" for base in node.bases
                )
    family = {str(container)} if is_method else set()
    changed = True
    while changed:
        changed = False
        for name, bases in class_bases.items():
            if name not in family and bases & family: family.add(name); changed = True
    if is_method:
        target_class = next((node for node in ast.walk(root_file.tree) if isinstance(node, ast.ClassDef) and node.name == container), None)
        if target_class and any((isinstance(base, ast.Name) and base.id == "Protocol") or (isinstance(base, ast.Attribute) and base.attr == "Protocol") for base in target_class.bases):
            protocol_methods = {node.name for node in target_class.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))}
            for file in files:
                for node in ast.walk(file.tree):
                    if isinstance(node, ast.ClassDef):
                        methods = {row.name for row in node.body if isinstance(row, (ast.FunctionDef, ast.AsyncFunctionDef))}
                        if protocol_methods and protocol_methods <= methods: family.add(node.name)

    imports: dict[str, dict[str, tuple[str, str, bool]]] = {}
    module_aliases: dict[str, dict[str, str]] = {}
    wildcard_risks: list[tuple[PyFile, ast.AST]] = []
    for file in files:
        imports[file.path], module_aliases[file.path] = {}, {}
        for node in ast.walk(file.tree):
            if isinstance(node, ast.ImportFrom):
                module = _from_module(file, node)
                for alias in node.names:
                    if alias.name == "*" and module == root_module: wildcard_risks.append((file, node))
                    local = alias.asname or alias.name
                    imports[file.path][local] = (module, alias.name, bool(alias.asname))
            elif isinstance(node, ast.Import):
                for alias in node.names: module_aliases[file.path][alias.asname or alias.name.split(".")[0]] = alias.name

    receiver_types: dict[str, dict[str, str]] = {file.path: {} for file in files}
    for file in files:
        for node in ast.walk(file.tree):
            if isinstance(node, (ast.Assign, ast.AnnAssign)):
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                value = node.value
                inferred = None
                if isinstance(value, ast.Call):
                    inferred = value.func.id if isinstance(value.func, ast.Name) else value.func.attr if isinstance(value.func, ast.Attribute) else None
                if isinstance(node, ast.AnnAssign):
                    annotation = node.annotation
                    inferred = inferred or (annotation.id if isinstance(annotation, ast.Name) else annotation.attr if isinstance(annotation, ast.Attribute) else None)
                if inferred:
                    for target_node in targets:
                        if isinstance(target_node, ast.Name): receiver_types[file.path][target_node.id] = inferred

    candidates: list[dict[str, Any]] = []
    details = intent.get("operationDetails") or {}
    omissions = {str(value) for value in details.get("providerOmissions") or []}

    def add_token(file: PyFile, token: PyToken, *, role: str, status: str, state: str, semantic: list[Any] = [], negative: list[Any] = [], ownership: list[Any] = [], textual: bool = False) -> None:
        key = f"{file.path}:{token.start}:{token.end}"
        if status == "MUST_CHANGE" and key in omissions:
            status, state, textual = "UNKNOWN", "UNKNOWN_RENAME_STATE", False
            semantic = []
            ownership = [*ownership, {"kind": "provider_omission", "key": key}]
        candidates.append(_row(
            language="python", path=file.path, start=token.start, end=token.end, spelling=token.text, role=role,
            status=status, state=state, semantic=semantic, negative=negative, ownership=ownership,
            textual=textual, replacement=new_name if textual else None, syntax_kind=tokenize.tok_name[token.token_type],
        ))

    # Index AST nodes by exact source starting token for semantic classification.
    token_claims: dict[tuple[str, int, int], dict[str, Any]] = {}
    def claim(file: PyFile, token: PyToken | None, **value: Any) -> None:
        if token: token_claims[(file.path, token.start, token.end)] = value

    root_name = declaration_name(root_node) or (new_name if already else old_name)
    root_token = _token_for_name(root_file, int(root_node.lineno) - 1, int(root_node.col_offset), str(root_name))
    claim(root_file, root_token, role="ROOT_DECLARATION", member=True, already=already, proof="canonical target descriptor + AST declaration")

    renamed_definitions: set[tuple[str, int, int]] = set() if already else {(root_file.path, int(root_node.lineno), int(root_node.col_offset))}
    for file in files:
        # Import declaration ownership.
        for node in ast.walk(file.tree):
            if isinstance(node, ast.ImportFrom) and _from_module(file, node) == root_module:
                for alias in node.names:
                    if alias.name != old_name: continue
                    token = next((row for row in file.tokens if row.line == node.lineno - 1 and row.text == old_name), None)
                    claim(file, token, role="IMPORT_OR_EXPORT", member=True, proof="ImportFrom resolves target module/name")
                    if alias.asname:
                        alias_token = next((row for row in file.tokens if row.line == node.lineno - 1 and row.text == alias.asname), None)
                        if alias_token:
                            candidates.append(_row(
                                language="python", path=file.path, start=alias_token.start, end=alias_token.end, spelling=alias.asname,
                                role="SEMANTIC_NO_TEXT", status="MUST_CHANGE", state="SEMANTIC_NO_TEXT", textual=False,
                                semantic=[{"kind": "preserved_local_import_alias", "source": old_name, "alias": alias.asname}], negative=[],
                                ownership=[{"kind": "ImportFrom", "module": root_module}], syntax_kind="NAME",
                            ))
            if isinstance(node, ast.Name) and node.id == old_name:
                token = _token_for_name(file, node.lineno - 1, node.col_offset, old_name)
                local_import = imports[file.path].get(old_name)
                member = False
                proof = ""
                if file.path == root_file.path:
                    scopes = _scope_chain(file, node)
                    shadowed = any(_scope_binds(scope, old_name, exclude=root_node) for scope in scopes if not isinstance(scope, ast.Module))
                    member, proof = (not shadowed), "defining-module binding" if not shadowed else "lexical shadowing"
                elif local_import and local_import[0] == root_module and local_import[1] == old_name and not local_import[2]:
                    member, proof = True, "direct import local binding"
                claim(file, token, role="TYPE_REFERENCE" if isinstance(file.parents.get(node), ast.arg) else "REFERENCE", member=member, proof=proof or "distinct lexical binding")
            if isinstance(node, ast.Attribute) and node.attr == old_name:
                line, _ec, _el, _ = _node_span(node)
                token = next((row for row in file.tokens if row.line == line and row.text == old_name and row.column >= int(node.col_offset)), None)
                member = False
                proof = "dynamic receiver unresolved"
                if isinstance(node.value, ast.Name):
                    receiver = node.value.id
                    receiver_type = receiver_types[file.path].get(receiver)
                    if is_method and (receiver in {"self", "cls", str(container), *family} or receiver_type in family):
                        member, proof = True, "receiver belongs to target class family"
                    elif not is_method and module_aliases[file.path].get(receiver) == root_module:
                        member, proof = True, "qualified module alias resolves target module"
                    elif is_method and receiver in class_bases and receiver not in family:
                        member, proof = False, "receiver class proven outside target family"
                claim(file, token, role="REFERENCE" if member else "DYNAMIC_RISK", member=member, unknown=not member and proof == "dynamic receiver unresolved", proof=proof)
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == old_name:
                parent = file.parents.get(node)
                owner = parent.name if isinstance(parent, ast.ClassDef) else None
                token = _token_for_name(file, node.lineno - 1, node.col_offset, old_name)
                if is_method:
                    member = owner in family
                    role = "ROOT_DECLARATION" if file.path == root_file.path and owner == container else ("OVERRIDE" if member else "POSITIVE_DNT")
                    claim(file, token, role=role, member=member, proof="class family membership" if member else "class proven outside target family")
                    if member and token and f"{file.path}:{token.start}:{token.end}" not in omissions:
                        renamed_definitions.add((file.path, node.lineno, node.col_offset))
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and node.value == old_name:
                parent = file.parents.get(node)
                token = next((row for row in file.tokens if row.line == node.lineno - 1 and row.token_type == tokenize.STRING and old_name in row.text), None)
                if not token: continue
                # Convert quoted token to the exact identifier bytes inside it.
                raw_slice = file.raw[token.start:token.end]
                inner = raw_slice.find(old_name.encode())
                if inner >= 0:
                    token = PyToken(file.path, token.start + inner, token.start + inner + len(old_name.encode()), old_name, token.line, token.column, tokenize.STRING)
                is_all = isinstance(parent, (ast.List, ast.Tuple, ast.Set)) and isinstance(file.parents.get(parent), (ast.Assign, ast.AnnAssign)) and any(
                    isinstance(target_node, ast.Name) and target_node.id == "__all__" for target_node in getattr(file.parents.get(parent), "targets", [getattr(file.parents.get(parent), "target", None)])
                )
                dynamic_call = isinstance(parent, ast.Call) and isinstance(parent.func, ast.Name) and parent.func.id in {"getattr", "setattr", "hasattr", "globals", "locals", "eval", "exec", "__import__"}
                if is_all and file.path == root_file.path:
                    add_token(file, token, role="STATIC_STRING", status="MUST_CHANGE", state="NEEDS_RENAME", semantic=[{"kind": "static___all___ownership"}], ownership=[{"kind": "module_export_list", "module": root_module}], textual=True)
                else:
                    add_token(file, token, role="DYNAMIC_RISK", status="UNKNOWN", state="UNKNOWN_RENAME_STATE", ownership=[{"kind": "dynamic string lookup risk", "call": dynamic_call}])

    # Wildcard imports are candidate-specific uncertainty even without an old-name token.
    for file, node in wildcard_risks:
        token = next((row for row in file.tokens if row.line == node.lineno - 1 and row.text == "*"), None)
        if token:
            add_token(file, token, role="DYNAMIC_RISK", status="UNKNOWN", state="UNKNOWN_RENAME_STATE", ownership=[{"kind": "wildcard_import", "module": root_module}])

    # Every old-name token is independently accounted for exactly once.
    seen: set[tuple[str, int, int]] = set()
    for file in files:
        for token in file.tokens:
            if token.text != old_name: continue
            key = (file.path, token.start, token.end)
            if key in seen: continue
            seen.add(key)
            claim_row = token_claims.get(key)
            if claim_row and claim_row.get("already"):
                add_token(file, token, role=claim_row["role"], status="MUST_CHANGE", state="ALREADY_RENAMED", semantic=[{"kind": "ast_target_identity"}], ownership=[{"kind": claim_row["proof"]}])
            elif claim_row and claim_row.get("member"):
                add_token(file, token, role=claim_row["role"], status="MUST_CHANGE", state="NEEDS_RENAME", semantic=[{"kind": "python_ast_import_resolution", "proof": claim_row["proof"]}], ownership=[{"kind": claim_row["proof"]}], textual=True)
            elif claim_row and claim_row.get("unknown"):
                add_token(file, token, role=claim_row["role"], status="UNKNOWN", state="UNKNOWN_RENAME_STATE", ownership=[{"kind": claim_row["proof"]}])
            else:
                proof = claim_row["proof"] if claim_row else "lexical binding or syntax role proven unrelated"
                add_token(file, token, role="POSITIVE_DNT", status="DO_NOT_TOUCH", state="NOT_TARGET_SYMBOL", negative=[{"kind": "positive_non_membership", "proof": proof}], ownership=[{"kind": "python_ast_census"}])

    candidates.extend(_python_doctest_rows(repo, files, old_name, new_name, renamed_definitions, is_method, omissions))

    if already and root_token:
        add_token(root_file, root_token, role="ROOT_DECLARATION", status="MUST_CHANGE", state="ALREADY_RENAMED", semantic=[{"kind": "ast_target_identity", "alreadyRenamed": True}], ownership=[{"kind": "target_descriptor"}])

    # De-duplicate AST/token overlap deterministically, preferring uncertainty then edits.
    rank = {"UNKNOWN": 3, "MUST_CHANGE": 2, "DO_NOT_TOUCH": 1}
    unique: dict[tuple[str, int, int], dict[str, Any]] = {}
    for row in candidates:
        key = (str(row["path"]), int(row["span"]["start"]), int(row["span"]["end"]))
        if key not in unique or rank[row["status"]] > rank[unique[key]["status"]]: unique[key] = row
    candidates = list(unique.values())
    universe = make_universe(
        universe_id="RENAME-PY-" + _digest({"target": target, "old": old_name, "new": new_name})[:24],
        operation_family=OPERATION,
        target_semantic_id=str(target["canonicalSymbol"]),
        builder="python-token-census+ast-import-inheritance-resolution",
        candidates=candidates,
        candidate_sources=["Python tokenize name/string census", "Python AST binding/import/inheritance resolver", "candidate-specific dynamic-risk census"],
        boundary=reconcile_program_boundary(
            repo=repo, language="python", provider="python-stdlib-ast+tokenize", loaded_files=[file.path for file in files], needles=[old_name],
        ),
    )
    evidence = {
        "schemaVersion": "akasha.python_rename_semantic_evidence.v0",
        "provider": "python-stdlib-ast+tokenize",
        "target": {"path": target["path"], "oldName": old_name, "newName": new_name, "container": container, "alreadyRenamed": already},
        "filesParsed": len(files), "classFamily": sorted(family), "wildcardRisks": len(wildcard_risks),
    }
    return _finish_pack(repo, intent, validation, universe, evidence)


def _finish_pack(repo: Path, intent: dict[str, Any], validation: dict[str, Any], universe: dict[str, Any], provider: dict[str, Any]) -> dict[str, Any]:
    target, old_name, new_name = _target_descriptor(intent)
    raw: list[dict[str, Any]] = []
    try:
        for index, candidate in enumerate(row for row in universe["candidates"] if row["status"] == "MUST_CHANGE" and row.get("textualEditRequired")):
            raw.append(compile_raw_recipe(
                repo, recipe_id=f"REN-{index:05d}", operation=OPERATION, candidate_id=str(candidate["candidateId"]),
                path=str(candidate["path"]), coordinate=dict(candidate["span"]), preimage=old_name, replacement=new_name,
                semantic_evidence=list(candidate["semanticEvidence"]),
                preview={"role": candidate["role"], "operationState": candidate["operationState"]},
            ))
        readiness = preflight_raw_recipes(repo, raw).readiness
    except RawRecipeRefusal as error: raise RenameRefusal(error.code, error.detail) from error
    counts = {state: sum(row["operationState"] == state for row in universe["candidates"]) for state in sorted(RENAME_STATES)}
    aggregate = "NO_OP_ALREADY_RENAMED" if counts["ALREADY_RENAMED"] and not raw and universe["accounting"]["unknown"] == 0 else "RENAME_REQUIRED"
    state = {"from": old_name, "to": new_name, "aggregate": aggregate, "counts": counts}
    pack = {
        "schemaVersion": SCHEMA_VERSION,
        "operationFamily": OPERATION,
        "language": intent["language"],
        "target": target,
        "providerEvidence": provider,
        "candidateUniverse": universe,
        "nodes": [{"candidateId": row["candidateId"], "status": row["status"]} for row in universe["candidates"]],
        "operationState": state,
        "rawRecipes": raw,
        "executionReadiness": readiness,
        "validation": {"commands": [step["argv"] for step in validation.get("steps") or []], "rollbackOnFailure": True},
        "summary": {"reconciliation": {"sumMatchesUniverse": universe["accountingValid"]}, "stateCounts": counts},
    }
    pack["packSha256"] = _digest(pack)
    return pack


def build_rename_product_pack(repo: str | Path, intent: dict[str, Any], validation: dict[str, Any]) -> dict[str, Any]:
    root = Path(repo).resolve()
    language = str(intent.get("language") or "")
    if language not in {"typescript", "python"}: raise RenameRefusal("RENAME_LANGUAGE_UNSUPPORTED", language)
    expected = intent.get("expectedRepositoryIdentity") or {}
    if expected:
        observed = repository_identity(root)
        if any(expected.get(key) is not None and expected.get(key) != observed.get(key) for key in ("commit", "tree")):
            raise RenameRefusal("RENAME_SOURCE_IDENTITY_MISMATCH", json.dumps({"expected": expected, "observed": observed}, sort_keys=True))
    return _typescript_pack(root, intent, validation) if language == "typescript" else _python_pack(root, intent, validation)


__all__ = ["RenameRefusal", "build_rename_product_pack", "RENAME_ROLES", "RENAME_STATES"]
