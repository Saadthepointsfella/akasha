#!/usr/bin/env python3
"""Build Akasha neutral language substrate rows from Python ast.

This producer is intentionally language-only. It does not infer framework,
ORM, DATA, runtime, or edit-safety semantics.
"""

from __future__ import annotations

import argparse
import ast
import json
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


ADAPTER_ID = "python-ast"
CAVEAT = "Static Python AST evidence only. Not runtime proof, safe-edit proof, or a complete dependency graph."
UNKNOWN_CAVEAT = "Unknown means not determined from available accepted artifacts."
SKIP_DIRS = {
    ".git",
    ".hg",
    ".svn",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".tox",
    ".venv",
    "venv",
    "env",
    "__pycache__",
    "node_modules",
    "build",
    "dist",
    "cache",
}


def norm_path(path: Path | str) -> str:
    return str(path).replace("\\", "/")


def stable_fragment(value: str) -> str:
    out = []
    for ch in value:
        if ch.isalnum() or ch in ":./-":
            out.append(ch)
        else:
            out.append("-")
    compact = "".join(out).strip("-")
    return compact or "unknown"


def loc(node: ast.AST | None) -> dict[str, int] | None:
    if node is None or not hasattr(node, "lineno") or not hasattr(node, "col_offset"):
        return None
    result: dict[str, int] = {
        "startLine": int(getattr(node, "lineno")),
        "startColumn": int(getattr(node, "col_offset")) + 1,
    }
    if hasattr(node, "end_lineno") and getattr(node, "end_lineno") is not None:
        result["endLine"] = int(getattr(node, "end_lineno"))
    if hasattr(node, "end_col_offset") and getattr(node, "end_col_offset") is not None:
        result["endColumn"] = int(getattr(node, "end_col_offset")) + 1
    return result


def unparse(node: ast.AST | None) -> str:
    if node is None:
        return "unknown"
    try:
        return ast.unparse(node)
    except Exception:
        return node.__class__.__name__


def provenance(path: str, node: ast.AST | None = None) -> dict[str, Any]:
    row: dict[str, Any] = {
        "adapterId": ADAPTER_ID,
        "sourceArtifact": path,
        "caveat": CAVEAT,
    }
    source_location = loc(node)
    if source_location:
        row["sourceLocation"] = source_location
    return row


def unknown_provenance(path: str) -> dict[str, str]:
    return {"adapterId": ADAPTER_ID, "sourceArtifact": path}


def file_id(rel_path: str) -> str:
    return f"py-file:{stable_fragment(rel_path)}"


def source_kind(rel_path: str) -> str:
    lowered = rel_path.lower()
    if "/test" in lowered or lowered.startswith("test") or "_test.py" in lowered:
        return "test"
    return "source"


def walk_python_files(repo: Path) -> list[Path]:
    files: list[Path] = []
    for path in repo.rglob("*.py"):
        parts = set(path.relative_to(repo).parts)
        if parts.intersection(SKIP_DIRS):
            continue
        files.append(path)
    return sorted(files, key=lambda p: norm_path(p.relative_to(repo)))


@dataclass
class BuildState:
    repo: Path
    out: Path
    files: list[dict[str, Any]] = field(default_factory=list)
    imports: list[dict[str, Any]] = field(default_factory=list)
    symbols: list[dict[str, Any]] = field(default_factory=list)
    references: list[dict[str, Any]] = field(default_factory=list)
    calls: list[dict[str, Any]] = field(default_factory=list)
    assignments: list[dict[str, Any]] = field(default_factory=list)
    unknowns: list[dict[str, Any]] = field(default_factory=list)
    unknown_ids: set[str] = field(default_factory=set)
    parsed_trees: dict[str, ast.Module] = field(default_factory=dict)
    local_symbols_by_file: dict[str, dict[str, list[str]]] = field(default_factory=dict)
    imported_names_by_file: dict[str, set[str]] = field(default_factory=dict)
    references_by_key: dict[tuple[str, str, int, int], str] = field(default_factory=dict)

    def add_unknown(
        self,
        *,
        rel_path: str,
        kind: str,
        impact: str,
        caveat: str,
        node: ast.AST | None = None,
        snippet: str | None = None,
    ) -> None:
        location = loc(node)
        line = location["startLine"] if location else 0
        col = location["startColumn"] if location else 0
        unknown_id = f"py-unknown:{stable_fragment(rel_path)}:{stable_fragment(kind)}:{line}:{col}"
        if unknown_id in self.unknown_ids:
            return
        self.unknown_ids.add(unknown_id)
        row: dict[str, Any] = {
            "schemaVersion": "akasha.language_unknown.v0",
            "unknownId": unknown_id,
            "fileId": file_id(rel_path),
            "path": rel_path,
            "unknownKind": kind,
            "impact": impact,
            "caveat": caveat,
            "provenance": unknown_provenance(rel_path),
        }
        if location:
            row["sourceLocation"] = location
        if snippet:
            row["snippet"] = snippet[:180]
        self.unknowns.append(row)


class SymbolCollector(ast.NodeVisitor):
    def __init__(self, state: BuildState, rel_path: str) -> None:
        self.state = state
        self.rel_path = rel_path
        self.file_id = file_id(rel_path)
        self.parent_stack: list[tuple[str, str, str]] = []

    def symbol_id(self, kind: str, name: str, node: ast.AST) -> str:
        location = loc(node) or {"startLine": 0, "startColumn": 0}
        return (
            f"py-symbol:{stable_fragment(self.rel_path)}:"
            f"{stable_fragment(kind)}:{stable_fragment(name)}:"
            f"{location['startLine']}:{location['startColumn']}"
        )

    def add_symbol(self, node: ast.AST, kind: str, name: str, is_async: bool = False) -> str:
        sid = self.symbol_id(kind, name, node)
        row: dict[str, Any] = {
            "schemaVersion": "akasha.language_symbol.v0",
            "symbolId": sid,
            "fileId": self.file_id,
            "path": self.rel_path,
            "symbolName": name,
            "symbolKind": kind,
            "visibility": "private" if name.startswith("_") else "public",
            "exported": not name.startswith("_"),
            "sourceLocation": loc(node),
            "languageSpecific": {
                "decoratorCount": len(getattr(node, "decorator_list", [])),
                "isAsync": is_async,
            },
            "provenance": provenance(self.rel_path, node),
        }
        if kind in {"function", "method", "constructor", "lambda"}:
            row["callableScope"] = True
            row["callableEvidence"] = "python_ast_callable_scope"
        if self.parent_stack:
            row["parentSymbolId"] = self.parent_stack[-1][1]
        self.state.symbols.append(row)
        self.state.local_symbols_by_file.setdefault(self.file_id, {}).setdefault(name, []).append(sid)
        return sid

    def visit_ClassDef(self, node: ast.ClassDef) -> Any:
        sid = self.add_symbol(node, "class", node.name)
        self.parent_stack.append((node.name, sid, "class"))
        self.generic_visit(node)
        self.parent_stack.pop()

    def visit_FunctionDef(self, node: ast.FunctionDef) -> Any:
        direct_class_member = bool(self.parent_stack and self.parent_stack[-1][2] == "class")
        kind = "constructor" if direct_class_member and node.name == "__init__" else ("method" if direct_class_member else "function")
        sid = self.add_symbol(node, kind, node.name)
        self.parent_stack.append((node.name, sid, "callable"))
        self.generic_visit(node)
        self.parent_stack.pop()

    def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> Any:
        direct_class_member = bool(self.parent_stack and self.parent_stack[-1][2] == "class")
        kind = "constructor" if direct_class_member and node.name == "__init__" else ("method" if direct_class_member else "function")
        sid = self.add_symbol(node, kind, node.name, is_async=True)
        self.parent_stack.append((node.name, sid, "callable"))
        self.generic_visit(node)
        self.parent_stack.pop()

    def visit_Lambda(self, node: ast.Lambda) -> Any:
        # Python Anonymous Callable Scope Extraction v0 — a lambda is a real, source-backed, expression-
        # delimited callable scope. scip-python and the named-def collector emit no symbol for it, so a call
        # inside a lambda has no enclosing callable container and abstains as caller_context_gap. Emit the
        # lambda as a body-ranged callable container with its EXACT AST node range. Identity is the assigned
        # binding name (lambda_assigned) or a synthesized <lambda> + the enclosing call/return context; never
        # a fabricated user symbol, never a non-function value. These rows are consumed ONLY as the CALLS
        # caller-containment fallback tier (the Python merged builder filters them out of the shared consumer
        # symbol file, so the DATA-ray function-grain join stays byte-identical).
        self.add_lambda_symbol(node)
        self.generic_visit(node)

    def add_lambda_symbol(self, node: ast.Lambda) -> None:
        parent = getattr(node, "_akasha_parent", None)
        name = ""
        anonymous = True
        context: str | None = None
        synthetic = True
        if isinstance(parent, ast.Assign) and len(parent.targets) == 1 and isinstance(parent.targets[0], ast.Name):
            name, anonymous, synthetic = parent.targets[0].id, False, False
            shape, evidence = "lambda_assigned", "source_lambda_assigned"
        elif isinstance(parent, ast.AnnAssign) and isinstance(parent.target, ast.Name):
            name, anonymous, synthetic = parent.target.id, False, False
            shape, evidence = "lambda_assigned", "source_lambda_assigned"
        elif isinstance(parent, ast.Return):
            shape, evidence, context = "lambda_returned", "source_lambda_returned", "return"
        else:
            call = None
            if isinstance(parent, ast.Call):
                call = parent
            elif isinstance(parent, ast.keyword):
                gp = getattr(parent, "_akasha_parent", None)
                if isinstance(gp, ast.Call):
                    call = gp
            if call is not None:
                shape, evidence, context = "lambda_callback", "source_lambda_callback", callee_label(call.func)
            else:
                shape, evidence = "anonymous_function", "source_lambda_callback"
        if synthetic:
            location = loc(node) or {"startLine": 0, "startColumn": 0}
            enclosing = self.parent_stack[-1][0] if self.parent_stack else "module"
            enclosing = re.sub(r"[^A-Za-z0-9_.:$-]+", "-", enclosing)[:60] or "module"
            name = f"<anonymous:{enclosing}@{location['startLine']}:{location['startColumn']}>"
        sid = self.symbol_id("lambda", name, node)
        row: dict[str, Any] = {
            "schemaVersion": "akasha.language_symbol.v0",
            "symbolId": sid,
            "fileId": self.file_id,
            "path": self.rel_path,
            "symbolName": name,
            "symbolKind": "lambda",
            "callableScope": True,
            "visibility": "private",
            "exported": False,
            "sourceLocation": loc(node),
            "anonymous": anonymous,
            "callableShape": shape,
            "callableEvidence": evidence,
            "syntheticIdentity": synthetic,
            "languageSpecific": {"isAsync": False, "isLambda": True},
            "provenance": provenance(self.rel_path, node),
        }
        if context:
            row["anonymousContext"] = context
        if self.parent_stack:
            row["parentSymbolId"] = self.parent_stack[-1][1]
        self.state.symbols.append(row)


class RowCollector(ast.NodeVisitor):
    def __init__(self, state: BuildState, rel_path: str, tree: ast.Module) -> None:
        self.state = state
        self.rel_path = rel_path
        self.tree = tree
        self.file_id = file_id(rel_path)

    def resolve_name(self, name: str) -> tuple[str, str | None, list[str] | None]:
        local = self.state.local_symbols_by_file.get(self.file_id, {}).get(name, [])
        if len(local) == 1:
            return "resolved", local[0], None
        if len(local) > 1:
            return "ambiguous", None, local
        if name in self.state.imported_names_by_file.get(self.file_id, set()):
            return "external", None, None
        return "unresolved", None, None

    def reference_id(self, text: str, node: ast.AST) -> str:
        location = loc(node) or {"startLine": 0, "startColumn": 0}
        return (
            f"py-ref:{stable_fragment(self.rel_path)}:{stable_fragment(text)}:"
            f"{location['startLine']}:{location['startColumn']}"
        )

    def add_reference(self, text: str, kind: str, node: ast.AST) -> str:
        resolution_state = "unresolved"
        resolved_symbol_id = None
        candidate_symbol_ids = None
        if kind in {"identifier", "call_target", "decorator_reference"}:
            resolution_state, resolved_symbol_id, candidate_symbol_ids = self.resolve_name(text)
        ref_id = self.reference_id(text, node)
        row: dict[str, Any] = {
            "schemaVersion": "akasha.language_reference.v0",
            "referenceId": ref_id,
            "fileId": self.file_id,
            "path": self.rel_path,
            "referenceText": text,
            "referenceKind": kind,
            "resolutionState": resolution_state,
            "sourceLocation": loc(node),
            "provenance": provenance(self.rel_path, node),
        }
        if resolved_symbol_id:
            row["resolvedSymbolId"] = resolved_symbol_id
        if candidate_symbol_ids:
            row["candidateSymbolIds"] = candidate_symbol_ids
            self.state.add_unknown(
                rel_path=self.rel_path,
                kind="ambiguous_reference",
                impact="medium",
                caveat=f"Reference {text} has multiple local declaration candidates. {UNKNOWN_CAVEAT}",
                node=node,
                snippet=text,
            )
        self.state.references.append(row)
        location = loc(node) or {"startLine": 0, "startColumn": 0}
        self.state.references_by_key[(self.file_id, text, location["startLine"], location["startColumn"])] = ref_id
        return ref_id

    def visit_Import(self, node: ast.Import) -> Any:
        for alias in node.names:
            self.add_import(node, "module_import", alias.name, alias.asname, 0, None)
            imported_name = alias.asname or alias.name.split(".")[0]
            self.state.imported_names_by_file.setdefault(self.file_id, set()).add(imported_name)
        self.generic_visit(node)

    def visit_ImportFrom(self, node: ast.ImportFrom) -> Any:
        module = node.module or ""
        for alias in node.names:
            if alias.name == "*":
                self.state.add_unknown(
                    rel_path=self.rel_path,
                    kind="unsupported_syntax",
                    impact="medium",
                    caveat=f"Star import from {module or 'relative module'} cannot be represented precisely. {UNKNOWN_CAVEAT}",
                    node=node,
                    snippet=unparse(node),
                )
            self.add_import(node, "from_import", module, alias.asname, int(node.level or 0), alias.name)
            imported_name = alias.asname or alias.name
            self.state.imported_names_by_file.setdefault(self.file_id, set()).add(imported_name)
        self.generic_visit(node)

    def add_import(
        self,
        node: ast.AST,
        import_kind: str,
        module: str,
        alias: str | None,
        level: int,
        imported_symbol: str | None,
    ) -> None:
        text = unparse(node)
        import_id = (
            f"py-import:{stable_fragment(self.rel_path)}:"
            f"{stable_fragment(module or 'relative')}:{stable_fragment(imported_symbol or alias or 'module')}:"
            f"{(loc(node) or {'startLine': 0})['startLine']}:{(loc(node) or {'startColumn': 0})['startColumn']}"
        )
        resolution_state, resolved_file = resolve_import(self.state.repo, self.rel_path, module, level)
        row: dict[str, Any] = {
            "schemaVersion": "akasha.language_import.v0",
            "importId": import_id,
            "fileId": self.file_id,
            "sourcePath": self.rel_path,
            "importText": text,
            "importKind": "relative_import" if level else import_kind,
            "importedModule": "." * level + module if level else module,
            "resolutionState": resolution_state,
            "provenance": provenance(self.rel_path, node),
        }
        if imported_symbol:
            row["importedSymbol"] = imported_symbol
        if resolved_file:
            row["resolvedFileId"] = file_id(resolved_file)
        self.state.imports.append(row)
        if resolution_state == "unresolved" and level:
            self.state.add_unknown(
                rel_path=self.rel_path,
                kind="unresolved_import",
                impact="medium",
                caveat=f"Relative import {text} could not be resolved to a repository Python file. {UNKNOWN_CAVEAT}",
                node=node,
                snippet=text,
            )

    def visit_Name(self, node: ast.Name) -> Any:
        if isinstance(node.ctx, ast.Load):
            self.add_reference(node.id, "identifier", node)
        self.generic_visit(node)

    def visit_Attribute(self, node: ast.Attribute) -> Any:
        self.add_reference(unparse(node), "attribute", node)
        if isinstance(node.value, ast.Call) and getattr(node.value.func, "id", "") == "getattr":
            self.state.add_unknown(
                rel_path=self.rel_path,
                kind="dynamic_attribute",
                impact="medium",
                caveat=f"Dynamic attribute access {unparse(node)} cannot be resolved statically. {UNKNOWN_CAVEAT}",
                node=node,
                snippet=unparse(node),
            )
        self.generic_visit(node)

    def visit_Call(self, node: ast.Call) -> Any:
        callee_text = unparse(node.func)
        receiver_text = None
        call_kind = "unknown"
        resolution_state = "unknown"
        resolved_symbol = None
        callee_reference_id = None
        receiver_reference_id = None
        if isinstance(node.func, ast.Name):
            callee_reference_id = self.add_reference(node.func.id, "call_target", node.func)
            resolution_state, resolved_symbol, _ = self.resolve_name(node.func.id)
            kind = symbol_kind(self.state, resolved_symbol)
            if kind == "class":
                call_kind = "constructor_call"
            elif kind == "function":
                call_kind = "function_call"
            else:
                call_kind = "function_call" if resolution_state in {"resolved", "external", "unresolved"} else "unknown"
        elif isinstance(node.func, ast.Attribute):
            call_kind = "method_call"
            receiver_text = unparse(node.func.value)
            callee_reference_id = self.add_reference(callee_text, "call_target", node.func)
            receiver_reference_id = self.add_reference(receiver_text, "attribute" if "." in receiver_text else "identifier", node.func.value)
            resolution_state = "unresolved"
        elif isinstance(node.func, ast.Call):
            call_kind = "unknown"
            resolution_state = "unknown"
        if dynamic_call_reason(node):
            call_kind = "unknown"
            resolution_state = "unknown"
            self.state.add_unknown(
                rel_path=self.rel_path,
                kind="dynamic_call",
                impact="high",
                caveat=f"Dynamic call {unparse(node)} cannot be resolved statically. {UNKNOWN_CAVEAT}",
                node=node,
                snippet=unparse(node),
            )
        if dynamic_import_reason(node):
            self.state.add_unknown(
                rel_path=self.rel_path,
                kind="dynamic_import",
                impact="high",
                caveat=f"Dynamic import {unparse(node)} cannot be resolved statically. {UNKNOWN_CAVEAT}",
                node=node,
                snippet=unparse(node),
            )
        call_id = (
            f"py-call:{stable_fragment(self.rel_path)}:{stable_fragment(callee_text)}:"
            f"{(loc(node) or {'startLine': 0})['startLine']}:{(loc(node) or {'startColumn': 0})['startColumn']}"
        )
        row: dict[str, Any] = {
            "schemaVersion": "akasha.language_call.v0",
            "callId": call_id,
            "fileId": self.file_id,
            "path": self.rel_path,
            "calleeText": callee_text,
            "callKind": call_kind,
            "resolutionState": resolution_state,
            "argumentTexts": [unparse(arg) for arg in node.args],
            "sourceLocation": loc(node),
            "provenance": provenance(self.rel_path, node),
        }
        if callee_reference_id:
            row["calleeReferenceId"] = callee_reference_id
        if resolved_symbol and resolution_state == "resolved":
            row["resolvedCalleeSymbolId"] = resolved_symbol
        if receiver_text:
            row["receiverText"] = receiver_text
        if receiver_reference_id:
            row["receiverReferenceId"] = receiver_reference_id
        self.state.calls.append(row)
        self.generic_visit(node)

    def visit_FunctionDef(self, node: ast.FunctionDef) -> Any:
        self.visit_decorators(node)
        self.generic_visit(node)

    def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> Any:
        self.visit_decorators(node)
        self.generic_visit(node)

    def visit_ClassDef(self, node: ast.ClassDef) -> Any:
        self.visit_decorators(node)
        self.generic_visit(node)

    def visit_decorators(self, node: ast.AST) -> None:
        for decorator in getattr(node, "decorator_list", []):
            self.add_reference(unparse(decorator), "decorator_reference", decorator)

    def visit_Assign(self, node: ast.Assign) -> Any:
        kind = "destructuring" if any(isinstance(t, (ast.Tuple, ast.List)) for t in node.targets) else "assignment"
        for target in node.targets:
            if isinstance(target, ast.Attribute):
                kind = "field_assignment"
            self.add_assignment(node, target, node.value, kind)
        self.generic_visit(node)

    def visit_AnnAssign(self, node: ast.AnnAssign) -> Any:
        kind = "field_assignment" if isinstance(node.target, ast.Attribute) else "annotated_assignment"
        self.add_assignment(node, node.target, node.value, kind)
        self.generic_visit(node)

    def visit_AugAssign(self, node: ast.AugAssign) -> Any:
        kind = "field_assignment" if isinstance(node.target, ast.Attribute) else "assignment"
        self.add_assignment(node, node.target, node.value, kind)
        self.generic_visit(node)

    def add_assignment(self, node: ast.AST, target: ast.AST, value: ast.AST | None, kind: str) -> None:
        target_text = unparse(target)
        assignment_id = (
            f"py-assignment:{stable_fragment(self.rel_path)}:{stable_fragment(target_text)}:"
            f"{(loc(node) or {'startLine': 0})['startLine']}:{(loc(node) or {'startColumn': 0})['startColumn']}"
        )
        row: dict[str, Any] = {
            "schemaVersion": "akasha.language_assignment.v0",
            "assignmentId": assignment_id,
            "fileId": self.file_id,
            "path": self.rel_path,
            "targetText": target_text,
            "assignmentKind": kind,
            "resolutionState": "unresolved",
            "sourceLocation": loc(node),
            "provenance": provenance(self.rel_path, node),
        }
        if value is not None:
            row["valueText"] = unparse(value)
        self.state.assignments.append(row)


def callee_label(func: ast.AST) -> str:
    """Clean trailing-identifier label for the call a lambda is passed to (map / sorted / on_click).
    Human-readable context only; never a semantic claim about what the callee does."""
    if isinstance(func, ast.Name):
        return func.id[:40]
    if isinstance(func, ast.Attribute):
        return func.attr[:40]
    try:
        return unparse(func).split(".")[-1][:40]
    except Exception:
        return ""


def symbol_kind(state: BuildState, symbol_id: str | None) -> str | None:
    if not symbol_id:
        return None
    for row in state.symbols:
        if row["symbolId"] == symbol_id:
            return row["symbolKind"]
    return None


def dynamic_call_reason(node: ast.Call) -> bool:
    if isinstance(node.func, ast.Call):
        return True
    if isinstance(node.func, ast.Subscript):
        return True
    if isinstance(node.func, ast.Lambda):
        return True
    if isinstance(node.func, ast.Name) and node.func.id in {"eval", "exec", "__import__"}:
        return True
    if isinstance(node.func, ast.Attribute) and unparse(node.func) == "importlib.import_module":
        return True
    return False


def dynamic_import_reason(node: ast.Call) -> bool:
    if isinstance(node.func, ast.Name) and node.func.id == "__import__":
        return True
    if isinstance(node.func, ast.Attribute) and unparse(node.func) == "importlib.import_module":
        return True
    return False


def resolve_import(repo: Path, rel_path: str, module: str, level: int) -> tuple[str, str | None]:
    current = Path(rel_path).parent
    if level:
        base = current
        for _ in range(max(level - 1, 0)):
            base = base.parent
        parts = [p for p in module.split(".") if p]
        target_base = base.joinpath(*parts)
        candidates = [target_base.with_suffix(".py"), target_base / "__init__.py"]
        for candidate in candidates:
            if (repo / candidate).exists():
                return "resolved", norm_path(candidate)
        return "unresolved", None
    parts = [p for p in module.split(".") if p]
    if parts:
        target_base = Path(*parts)
        candidates = [target_base.with_suffix(".py"), target_base / "__init__.py"]
        for candidate in candidates:
            if (repo / candidate).exists():
                return "resolved", norm_path(candidate)
    return "external", None


def collect(state: BuildState) -> None:
    for path in walk_python_files(state.repo):
        rel_path = norm_path(path.relative_to(state.repo))
        fid = file_id(rel_path)
        text = path.read_text(encoding="utf-8")
        file_row = {
            "schemaVersion": "akasha.language_file.v0",
            "fileId": fid,
            "path": rel_path,
            "language": "python",
            "parserKind": "python_ast",
            "parseStatus": "parsed",
            "sourceKind": source_kind(rel_path),
            "provenance": provenance(rel_path),
        }
        try:
            tree = ast.parse(text, filename=rel_path)
            state.parsed_trees[rel_path] = tree
        except SyntaxError as exc:
            file_row["parseStatus"] = "failed"
            state.add_unknown(
                rel_path=rel_path,
                kind="parse_failed",
                impact="high",
                caveat=f"Python AST parser failed for this file. {UNKNOWN_CAVEAT}",
                snippet=(exc.text or "").strip(),
            )
        state.files.append(file_row)
    for rel_path, tree in sorted(state.parsed_trees.items()):
        # Attach parent pointers so the lambda extractor can classify a lambda by its syntactic position
        # (assigned / returned / passed as a call argument). Pure read; no semantic inference.
        for node in ast.walk(tree):
            for child in ast.iter_child_nodes(node):
                child._akasha_parent = node  # type: ignore[attr-defined]
        SymbolCollector(state, rel_path).visit(tree)
    for rel_path, tree in sorted(state.parsed_trees.items()):
        RowCollector(state, rel_path, tree).visit(tree)


def sort_rows(rows: list[dict[str, Any]], key: str) -> list[dict[str, Any]]:
    return sorted(rows, key=lambda row: row[key])


def write_ndjson(path: Path, rows: list[dict[str, Any]]) -> None:
    path.write_text("".join(json.dumps(row, sort_keys=True) + "\n" for row in rows), encoding="utf-8")


def resolution_counts(state: BuildState) -> dict[str, int]:
    counts = {"resolved": 0, "unresolved": 0, "ambiguous": 0, "external": 0, "unknown": 0}
    for rows in (state.imports, state.references, state.calls, state.assignments):
        for row in rows:
            value = row.get("resolutionState", "unknown")
            if value in counts:
                counts[value] += 1
    return counts


def write_output(state: BuildState) -> dict[str, Any]:
    state.out.mkdir(parents=True, exist_ok=True)
    state.files = sort_rows(state.files, "fileId")
    state.imports = sort_rows(state.imports, "importId")
    state.symbols = sort_rows(state.symbols, "symbolId")
    state.references = sort_rows(state.references, "referenceId")
    state.calls = sort_rows(state.calls, "callId")
    state.assignments = sort_rows(state.assignments, "assignmentId")
    state.unknowns = sort_rows(state.unknowns, "unknownId")
    write_ndjson(state.out / "language_files.ndjson", state.files)
    write_ndjson(state.out / "language_imports.ndjson", state.imports)
    write_ndjson(state.out / "language_symbols.ndjson", state.symbols)
    write_ndjson(state.out / "language_relationships.ndjson", [])
    write_ndjson(state.out / "language_references.ndjson", state.references)
    write_ndjson(state.out / "language_calls.ndjson", state.calls)
    write_ndjson(state.out / "language_assignments.ndjson", state.assignments)
    write_ndjson(state.out / "language_unknowns.ndjson", state.unknowns)
    summary = {
        "schemaVersion": "akasha.language_substrate_summary.v0",
        "targetId": "python-language-fixture",
        "adapterIds": [ADAPTER_ID],
        "languages": ["python"],
        "counts": {
            "files": len(state.files),
            "imports": len(state.imports),
            "symbols": len(state.symbols),
            "relationships": 0,
            "references": len(state.references),
            "calls": len(state.calls),
            "assignments": len(state.assignments),
            "unknowns": len(state.unknowns),
        },
        "resolutionCounts": resolution_counts(state),
        "caveats": [
            "Language substrate is static evidence only. It is not runtime lineage, safe-edit proof, or a complete dependency graph.",
            "Static evidence only.",
            "Not runtime proof.",
            "Not a complete dependency graph.",
            "Unknown means not determined from available accepted artifacts.",
            "Python AST substrate v0 does not infer framework, ORM, DATA, or runtime behavior.",
        ],
        "canPresentAsCompleteGraph": False,
    }
    (state.out / "language_substrate_summary.json").write_text(json.dumps(summary, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(description="Build neutral Akasha language substrate rows from Python ast.")
    parser.add_argument("--repo", required=True)
    parser.add_argument("--out", required=True)
    argv = sys.argv[1:]
    if argv and argv[0] == "--":
        argv = argv[1:]
    args = parser.parse_args(argv)
    repo = Path(args.repo).resolve()
    out = Path(args.out).resolve()
    if not repo.exists():
        raise SystemExit(f"Repo path does not exist: {repo}")
    state = BuildState(repo=repo, out=out)
    collect(state)
    summary = write_output(state)
    print(json.dumps({
        "verdict": "PYTHON_AST_SUBSTRATE_PRODUCER_READY",
        "repo": norm_path(Path(args.repo)),
        "out": norm_path(Path(args.out)),
        "counts": summary["counts"],
        "resolutionCounts": summary["resolutionCounts"],
        "canPresentAsCompleteGraph": summary["canPresentAsCompleteGraph"],
    }, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
