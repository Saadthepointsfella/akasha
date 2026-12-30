"""Python call-site binding by lexical scope resolution (LEGB) over the stdlib ast.

A call is bound to a definition only when Python's own name resolution, applied
to the parsed source, reaches that definition: function locals and parameters,
enclosing functions, module globals (def, class, assignment, import), then
builtins. Cross-module bindings follow `from M import x [as y]` and
`import M [as y]` through the repository's module names. Every step that the
source does not decide (parameters, assignments from expressions, star imports,
`global` rebinding, decorators that may replace a callable, ambiguous modules)
yields UNKNOWN, never a guess.
"""

from __future__ import annotations

import ast
import builtins
import doctest
import io
import re
import tokenize
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Iterable

from akasha_repository_path_v1 import python_module_name

MUST_CHANGE, DO_NOT_TOUCH, UNKNOWN = "MUST_CHANGE", "DO_NOT_TOUCH", "UNKNOWN"
_FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
_COMPREHENSIONS = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
_SCOPES = (ast.Module, ast.ClassDef, ast.Lambda, *_FUNCTIONS, *_COMPREHENSIONS)
# Decorators that leave the decorated function object's call signature in place.
_TRANSPARENT_DECORATORS = {"staticmethod", "classmethod", "abstractmethod", "overload", "override", "final"}
_MAX_DEPTH = 12


@dataclass(eq=False)
class PyModule:
    path: str
    module: str
    text: str
    tree: ast.Module
    parents: dict[ast.AST, ast.AST]
    line_starts: list[int]
    lines: list[str]

    def offset(self, line: int, byte_col: int) -> int:
        physical = self.lines[line - 1] if 0 < line <= len(self.lines) else ""
        return self.line_starts[line - 1] + len(physical.encode("utf-8")[:byte_col].decode("utf-8", "ignore"))


@dataclass(frozen=True)
class Bound:
    """What a name or attribute is bound to."""
    kind: str  # def | class | module | external | builtin | unknown
    detail: str
    node: ast.AST | None = field(default=None, compare=False)
    module: PyModule | None = field(default=None, compare=False)


def _unknown(reason: str) -> Bound:
    return Bound("unknown", reason)


def _parse(path: str, text: str, module: str) -> PyModule | None:
    try: tree = ast.parse(text)
    except (SyntaxError, ValueError): return None
    parents: dict[ast.AST, ast.AST] = {}
    for parent in ast.walk(tree):
        for child in ast.iter_child_nodes(parent): parents[child] = parent
    lines = text.split("\n")
    starts, cursor = [], 0
    for line in lines:
        starts.append(cursor); cursor += len(line) + 1
    return PyModule(path, module, text, tree, parents, starts, lines)


def _direct_nodes(scope: ast.AST) -> Iterable[ast.AST]:
    """Nodes evaluated in `scope` itself; nested scopes are yielded but not entered."""
    if isinstance(scope, ast.Lambda): roots: list[ast.AST] = [scope.body]
    elif isinstance(scope, ast.DictComp): roots = [scope.key, scope.value, *scope.generators]
    elif isinstance(scope, _COMPREHENSIONS): roots = [scope.elt, *scope.generators]
    else: roots = list(scope.body)
    stack = list(reversed(roots))
    while stack:
        node = stack.pop()
        yield node
        if isinstance(node, _SCOPES): continue
        stack.extend(reversed(list(ast.iter_child_nodes(node))))


def _alias_local(alias: ast.alias, statement: ast.AST) -> str:
    if alias.asname: return alias.asname
    return alias.name.split(".")[0] if isinstance(statement, ast.Import) else alias.name


class PythonCallBindings:
    def __init__(self, repo: Path, sources: dict[str, str]) -> None:
        self.repo = Path(repo)
        self.modules: dict[str, PyModule] = {}
        self.by_name: dict[str, list[PyModule]] = {}
        for path, text in sorted(sources.items()):
            parsed = _parse(path, text, python_module_name(self.repo, path))
            if parsed is None: continue
            self.modules[path] = parsed
            self.by_name.setdefault(parsed.module, []).append(parsed)
        self.top_levels = {name.split(".")[0] for name in self.by_name}
        self._subclasses: dict[ast.ClassDef, list[tuple[PyModule, ast.ClassDef]]] | None = None
        self._levels: dict[tuple[str, str, bool], list[Bound]] = {}

    # ----- scope structure -------------------------------------------------
    def _scope_chain(self, mod: PyModule, node: ast.AST) -> list[ast.AST]:
        chain: list[ast.AST] = []
        child, cursor = node, mod.parents.get(node)
        outer_iterator = False
        while cursor is not None:
            if isinstance(cursor, _FUNCTIONS + (ast.ClassDef,)):
                if any(child is row for row in cursor.body): chain.append(cursor)
            elif isinstance(cursor, ast.Lambda):
                if child is cursor.body: chain.append(cursor)
            elif isinstance(cursor, ast.comprehension):
                outer_iterator = child is cursor.iter
            elif isinstance(cursor, _COMPREHENSIONS):
                first = cursor.generators[0] if cursor.generators else None
                if not (outer_iterator and child is first): chain.append(cursor)
                outer_iterator = False
            elif isinstance(cursor, ast.Module):
                chain.append(cursor)
            child, cursor = cursor, mod.parents.get(cursor)
        return chain

    @staticmethod
    def _declared(scope: ast.AST, name: str) -> str | None:
        for node in _direct_nodes(scope):
            if isinstance(node, ast.Global) and name in node.names: return "global"
            if isinstance(node, ast.Nonlocal) and name in node.names: return "nonlocal"
        return None

    def _bindings(self, mod: PyModule, scope: ast.AST, name: str) -> list[ast.AST]:
        rows: list[ast.AST] = []
        if isinstance(scope, (*_FUNCTIONS, ast.Lambda)):
            spec = scope.args
            for arg in [*spec.posonlyargs, *spec.args, *spec.kwonlyargs, spec.vararg, spec.kwarg]:
                if arg is not None and arg.arg == name: rows.append(arg)
        for node in _direct_nodes(scope):
            if isinstance(node, ast.Name) and node.id == name and isinstance(node.ctx, (ast.Store, ast.Del)): rows.append(node)
            elif isinstance(node, (*_FUNCTIONS, ast.ClassDef)) and node.name == name: rows.append(node)
            elif isinstance(node, (ast.Import, ast.ImportFrom)):
                rows.extend(alias for alias in node.names if alias.name == "*" or _alias_local(alias, node) == name)
            elif isinstance(node, ast.ExceptHandler) and node.name == name: rows.append(node)
            elif isinstance(node, (ast.MatchAs, ast.MatchStar)) and node.name == name: rows.append(node)
            elif isinstance(node, ast.MatchMapping) and node.rest == name: rows.append(node)
        return rows

    def _global_rebinding(self, mod: PyModule, name: str) -> bool:
        for node in ast.walk(mod.tree):
            if isinstance(node, (*_FUNCTIONS, ast.Lambda)) and self._declared(node, name) == "global" and self._bindings(mod, node, name):
                return True
            if isinstance(node, ast.NamedExpr) and isinstance(node.target, ast.Name) and node.target.id == name:
                # PEP 572: a walrus in a comprehension binds in the enclosing scope.
                return True
        return False

    # ----- binding interpretation -----------------------------------------
    def _from_module(self, mod: PyModule, node: ast.ImportFrom) -> str:
        if not node.level: return node.module or ""
        package = mod.module.split(".") if mod.path.endswith("__init__.py") else mod.module.split(".")[:-1]
        base = package[:max(0, len(package) - node.level + 1)]
        return ".".join([*base, *([node.module] if node.module else [])])

    def _module_object(self, name: str) -> Bound:
        if name in self.by_name: return Bound("module", name) if len(self.by_name[name]) == 1 else _unknown(f"module {name} maps to several repository files")
        if name.split(".")[0] in self.top_levels: return _unknown(f"module {name} is not resolvable inside the repository package")
        return Bound("external", name)

    def _interpret(self, mod: PyModule, node: ast.AST, depth: int) -> Bound:
        where = f"{mod.path}:{getattr(node, 'lineno', 0)}"
        if isinstance(node, _FUNCTIONS):
            names = [self._decorator_name(row) for row in node.decorator_list]
            if any(name not in _TRANSPARENT_DECORATORS for name in names):
                return _unknown(f"decorator may replace the callable defined at {where}")
            return Bound("def", where, node, mod)
        if isinstance(node, ast.ClassDef): return Bound("class", where, node, mod)
        if isinstance(node, ast.alias):
            statement = mod.parents.get(node)
            if node.name == "*": return _unknown(f"star import at {where}")
            if isinstance(statement, ast.Import):
                return self._module_object(node.name if node.asname else node.name.split(".")[0])
            if isinstance(statement, ast.ImportFrom):
                return self._module_attribute(self._from_module(mod, statement), node.name, depth + 1)
        if isinstance(node, ast.arg): return _unknown(f"parameter value at {where}")
        return _unknown(f"name assigned from an expression at {where}")

    @staticmethod
    def _decorator_name(node: ast.AST) -> str:
        target = node.func if isinstance(node, ast.Call) else node
        if isinstance(target, ast.Name): return target.id
        if isinstance(target, ast.Attribute): return target.attr
        return "<expression>"

    def _module_level(self, mod: PyModule, name: str, depth: int, *, allow_builtin: bool) -> list[Bound]:
        if depth > _MAX_DEPTH: return [_unknown("import chain too deep")]
        key = (mod.path, name, allow_builtin)
        if key not in self._levels:
            self._levels[key] = [_unknown("import cycle")]
            self._levels[key] = self._module_level_uncached(mod, name, depth, allow_builtin=allow_builtin)
        return self._levels[key]

    def _module_level_uncached(self, mod: PyModule, name: str, depth: int, *, allow_builtin: bool) -> list[Bound]:
        rows = [self._interpret(mod, node, depth) for node in self._bindings(mod, mod.tree, name)]
        if self._global_rebinding(mod, name): rows.append(_unknown(f"{name} is rebound through global/walrus in {mod.path}"))
        if rows: return rows
        if allow_builtin and hasattr(builtins, name): return [Bound("builtin", name)]
        return [_unknown(f"{name} is not bound in {mod.path}")]

    def _module_attribute(self, module: str, name: str, depth: int) -> Bound:
        if depth > _MAX_DEPTH: return _unknown("import chain too deep")
        owner = self._module_object(module)
        if owner.kind != "module":
            return Bound("external", f"{module}.{name}") if owner.kind == "external" else owner
        mod = self.by_name[module][0]
        if not self._bindings(mod, mod.tree, name) and f"{module}.{name}" in self.by_name:
            return self._module_object(f"{module}.{name}")
        rows = self._module_level(mod, name, depth, allow_builtin=False)
        return rows[0] if len(set(rows)) == 1 else _unknown(f"{module}.{name} has several bindings")

    def resolve_name(self, mod: PyModule, node: ast.AST, name: str) -> list[Bound]:
        chain = self._scope_chain(mod, node)
        for index, scope in enumerate(chain):
            if isinstance(scope, ast.Module): break
            if index and isinstance(scope, ast.ClassDef): continue
            declared = self._declared(scope, name)
            if declared == "global": break
            if declared == "nonlocal": continue
            bound = self._bindings(mod, scope, name)
            if bound: return [self._interpret(mod, row, 0) for row in bound]
        return self._module_level(mod, name, 0, allow_builtin=True)

    # ----- classes ---------------------------------------------------------
    def _resolve_expression(self, mod: PyModule, node: ast.AST, at: ast.AST) -> list[Bound]:
        if isinstance(node, ast.Name): return self.resolve_name(mod, at, node.id)
        if isinstance(node, ast.Attribute):
            rows: list[Bound] = []
            for base in self._resolve_expression(mod, node.value, at):
                if base.kind == "module": rows.append(self._module_attribute(base.detail, node.attr, 1))
                elif base.kind == "external": rows.append(Bound("external", f"{base.detail}.{node.attr}"))
                elif base.kind == "class" and base.module is not None: rows.extend(self._class_attribute(base.module, base.node, node.attr, 0))
                else: rows.append(_unknown(f"attribute {node.attr} of an unresolved receiver"))
            return rows
        return [_unknown("call target is an expression")]

    def _class_attribute(self, mod: PyModule, cls: ast.ClassDef, name: str, depth: int) -> list[Bound]:
        if depth > _MAX_DEPTH: return [_unknown("class hierarchy too deep")]
        own = self._bindings(mod, cls, name)
        if own: return [self._interpret(mod, row, depth) for row in own]
        found: list[Bound] = []
        for base in cls.bases:
            resolved = self._resolve_expression(mod, base, cls)
            if len(resolved) != 1: return [_unknown(f"base class of {cls.name} has several bindings")]
            row = resolved[0]
            if row.kind == "builtin" and row.detail == "object": continue
            if row.kind != "class" or row.module is None: return [_unknown(f"base class of {cls.name} is outside the resolved repository")]
            inherited = self._class_attribute(row.module, row.node, name, depth + 1)
            if inherited and inherited[0].detail.startswith("not found"): continue
            found.extend(inherited)
            if found and len(cls.bases) > 1: return [_unknown(f"{cls.name} has several bases; method resolution order not modeled")]
        return found or [_unknown(f"not found: {name} on {cls.name}")]

    def _all_subclasses(self, mod: PyModule, cls: ast.ClassDef) -> list[tuple[PyModule, ast.ClassDef]]:
        if self._subclasses is None:
            direct: dict[ast.ClassDef, list[tuple[PyModule, ast.ClassDef]]] = {}
            for other in self.modules.values():
                for node in ast.walk(other.tree):
                    if not isinstance(node, ast.ClassDef): continue
                    for base in node.bases:
                        for row in self._resolve_expression(other, base, node):
                            if row.kind == "class" and row.node is not None: direct.setdefault(row.node, []).append((other, node))
            self._subclasses = direct
        rows, stack, seen = [], [cls], {id(cls)}
        while stack:
            for pair in self._subclasses.get(stack.pop(), []):
                if id(pair[1]) in seen: continue
                seen.add(id(pair[1])); rows.append(pair); stack.append(pair[1])
        return rows

    def _receiver_class(self, mod: PyModule, func: ast.Attribute) -> tuple[ast.ClassDef, str] | None:
        """Class of `self`/`cls` when the receiver is the enclosing method's first parameter."""
        if not isinstance(func.value, ast.Name): return None
        chain = self._scope_chain(mod, func)
        method = chain[0] if chain else None
        if not isinstance(method, _FUNCTIONS): return None
        owner = mod.parents.get(method)
        positional = [*method.args.posonlyargs, *method.args.args]
        if not isinstance(owner, ast.ClassDef) or not positional or positional[0].arg != func.value.id: return None
        if "staticmethod" in {self._decorator_name(row) for row in method.decorator_list}: return None
        return owner, positional[0].arg

    # ----- public ----------------------------------------------------------
    def resolve_call(self, mod: PyModule, call: ast.Call) -> list[Bound]:
        func = call.func
        if isinstance(func, ast.Name): return self.resolve_name(mod, call, func.id)
        if isinstance(func, ast.Attribute):
            receiver = self._receiver_class(mod, func)
            if receiver is not None:
                owner, _ = receiver
                rows = list(self._class_attribute(mod, owner, func.attr, 0))
                for sub_mod, sub in self._all_subclasses(mod, owner):
                    rows.extend(self._class_attribute(sub_mod, sub, func.attr, 0))
                return rows
            return self._resolve_expression(mod, func, call)
        return [_unknown("call target is an expression")]


def _name_offset(text: str, name: str, open_paren: int) -> int | None:
    cursor = open_paren
    while cursor > 0 and text[cursor - 1].isspace(): cursor -= 1
    start = cursor - len(name)
    return start if start >= 0 and text[start:cursor] == name else None


def _calls_by_name_token(mod: PyModule) -> dict[int, ast.Call]:
    rows: dict[int, ast.Call] = {}
    for node in ast.walk(mod.tree):
        if not isinstance(node, ast.Call): continue
        func = node.func
        if isinstance(func, ast.Name): rows[mod.offset(func.lineno, func.col_offset)] = node
        elif isinstance(func, ast.Attribute) and func.end_lineno is not None and func.end_col_offset is not None:
            rows[mod.offset(func.end_lineno, func.end_col_offset) - len(func.attr)] = node
    return rows


def _expression_strings(mod: PyModule) -> list[tuple[int, int, ast.Constant]]:
    """Bare string statements (docstrings and the like): values never used at runtime."""
    rows = []
    for node in ast.walk(mod.tree):
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
            value = node.value
            rows.append((mod.offset(value.lineno, value.col_offset), mod.offset(value.end_lineno, value.end_col_offset), value))
    return rows


def _lexical_spans(text: str) -> list[tuple[int, int, str]]:
    starts, cursor = [], 0
    for line in text.split("\n"):
        starts.append(cursor); cursor += len(line) + 1
    rows = []
    try:
        for token in tokenize.generate_tokens(io.StringIO(text).readline):
            if token.type in (tokenize.COMMENT, tokenize.STRING):
                (sl, sc), (el, ec) = token.start, token.end
                rows.append((starts[sl - 1] + sc, starts[el - 1] + ec, tokenize.tok_name[token.type]))
    except (tokenize.TokenError, IndentationError, SyntaxError):
        return []
    return rows


def classify_python_calls(
    repo: Path,
    sources: dict[str, str],
    sites: list[tuple[str, str, str, int, int]],
    changed_definitions: set[tuple[str, int]],
    unknown_definitions: set[tuple[str, int]],
) -> dict[str, tuple[str, str]]:
    """Decide each call site's membership from Python's own name resolution.

    `sites` rows are (candidateId, path, name, start, open_paren) with character
    offsets into `sources[path]`. `changed_definitions` are (path, start) of the
    definitions whose signature this plan changes; `unknown_definitions` are
    family definitions whose own state is unresolved.
    """
    index = PythonCallBindings(repo, sources)
    calls = {path: _calls_by_name_token(mod) for path, mod in index.modules.items()}
    strings = {path: _expression_strings(mod) for path, mod in index.modules.items()}
    lexical: dict[str, list[tuple[int, int, str]]] = {}
    out: dict[str, tuple[str, str]] = {}

    def verdict(rows: list[Bound]) -> tuple[str, str]:
        details = "; ".join(sorted({row.detail for row in rows}))
        keys = []
        for row in rows:
            if row.kind == "def" and row.module is not None:
                key = (row.module.path, row.module.offset(row.node.lineno, row.node.col_offset))
                keys.append("target" if key in changed_definitions else "unknown" if key in unknown_definitions else "other")
            elif row.kind in {"class", "module", "external", "builtin"}: keys.append("other")
            else: keys.append("unknown")
        if keys and all(key == "target" for key in keys):
            return MUST_CHANGE, f"python scope resolution binds call to the changed definition ({details})"
        if keys and all(key == "other" for key in keys):
            return DO_NOT_TOUCH, f"python scope resolution binds call elsewhere ({details})"
        return UNKNOWN, f"python scope resolution is not conclusive ({details})"

    for candidate_id, path, name, start, open_paren in sites:
        mod = index.modules.get(path)
        if mod is None: out[candidate_id] = (UNKNOWN, f"{path} does not parse"); continue
        name_at = _name_offset(mod.text, name, open_paren)
        call = calls[path].get(name_at) if name_at is not None else None
        if call is not None:
            out[candidate_id] = verdict(index.resolve_call(mod, call))
            continue
        if path not in lexical: lexical[path] = _lexical_spans(mod.text)
        token = next((row for row in lexical[path] if name_at is not None and row[0] <= name_at < row[1]), None)
        if token is None:
            out[candidate_id] = (UNKNOWN, "no parsed call at this name token")
        elif token[2] == "COMMENT":
            out[candidate_id] = (DO_NOT_TOUCH, "tokenize: comment text, not code")
        else:
            owner = next((row for row in strings[path] if row[0] <= name_at < row[1]), None)
            if owner is None:
                out[candidate_id] = (UNKNOWN, "string literal text may be evaluated dynamically")
            else:
                out[candidate_id] = _doctest_verdict(index, mod, owner[2], name, name_at, verdict)
    return out


def _doctest_verdict(index: PythonCallBindings, mod: PyModule, value: ast.Constant, name: str, name_at: int, verdict) -> tuple[str, str]:
    line_start = mod.text.rfind("\n", 0, name_at) + 1
    line_end = mod.text.find("\n", name_at)
    physical = mod.text[line_start:len(mod.text) if line_end < 0 else line_end].rstrip("\r")
    stripped = physical.lstrip()
    prompt = next((p for p in (">>> ", "... ") if stripped.startswith(p)), None)
    if prompt is None: return DO_NOT_TOUCH, "docstring prose, not a doctest example"
    code_start = line_start + (len(physical) - len(stripped)) + len(prompt)
    try:
        examples = doctest.DocTestParser().get_examples(value.value)
        trees = [ast.parse(example.source) for example in examples]
        line_tree = ast.parse(mod.text[code_start:line_start + len(physical)])
    except (SyntaxError, ValueError):
        return UNKNOWN, "doctest example does not parse as one line"
    for tree in trees:
        for node in ast.walk(tree):
            bound = (isinstance(node, ast.Name) and node.id == name and isinstance(node.ctx, (ast.Store, ast.Del))) \
                or (isinstance(node, (*_FUNCTIONS, ast.ClassDef)) and node.name == name) \
                or (isinstance(node, ast.alias) and (node.name == "*" or node.asname == name or node.name.split(".")[0] == name)) \
                or (isinstance(node, ast.arg) and node.arg == name)
            if bound: return UNKNOWN, "doctest examples rebind the called name"
    column = name_at - code_start
    for node in ast.walk(line_tree):
        if not isinstance(node, ast.Call): continue
        func = node.func
        if isinstance(func, ast.Name) and func.lineno == 1 and func.col_offset == len(mod.text[code_start:code_start + column].encode("utf-8")):
            # doctest runs examples with the module's globals.
            return verdict(index._module_level(mod, name, 0, allow_builtin=True))
    return UNKNOWN, "doctest call target is not a plain module-global name"


# ----- doctest name binding ---------------------------------------------------
# doctest runs each docstring's examples in order, in one namespace: a copy of
# the module's globals for a docstring that DocTestFinder collects, an empty
# namespace for a text file. pytest's `doctest_namespace` fixture adds names to
# both. A name in an example binds through the example's own scopes, then the
# top-level bindings of this and earlier examples, then (only when no earlier
# example binds it) that starting namespace.

_PROMPTS = (">>>", "...")
_NAME_EDGE = "A-Za-z0-9_$"  # the independent residue search's identifier boundary


@dataclass(frozen=True)
class DoctestSite:
    """One identifier-boundary occurrence of a name on a doctest source or expected-output line."""
    path: str
    offset: int  # character offset into the text the caller supplied
    status: str
    role: str
    detail: str


def _identifier_hits(line: str, name: str, start: int = 0) -> list[int]:
    pattern = re.compile(rf"(?<![{_NAME_EDGE}]){re.escape(name)}(?![{_NAME_EDGE}])")
    return [start + match.start() for match in pattern.finditer(line, start)]


def _collected_docstrings(tree: ast.Module) -> set[int]:
    """Docstring nodes DocTestFinder reads: the module's, its functions' and classes', recursively through classes."""
    rows: set[int] = set()

    def docstring(node: ast.AST) -> None:
        body = getattr(node, "body", None)
        if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) and isinstance(body[0].value.value, str):
            rows.add(id(body[0].value))

    def visit(container: ast.AST) -> None:
        docstring(container)
        for node in getattr(container, "body", []):
            if isinstance(node, _FUNCTIONS): docstring(node)
            elif isinstance(node, ast.ClassDef): visit(node)
    visit(tree)
    return rows


def _namespace_injection(sources: dict[str, str], name: str) -> str | None:
    """Why pytest's doctest_namespace may hold `name`, or None when every injected key is another string constant."""
    for path, text in sorted(sources.items()):
        if PurePosixPath(path).name != "conftest.py" or "doctest_namespace" not in text: continue
        try: tree = ast.parse(text)
        except (SyntaxError, ValueError): return f"{path} does not parse"
        parents = {child: parent for parent in ast.walk(tree) for child in ast.iter_child_nodes(parent)}
        for node in ast.walk(tree):
            if not (isinstance(node, ast.Name) and node.id == "doctest_namespace"): continue
            parent = parents.get(node)
            key = parent.slice if isinstance(parent, ast.Subscript) and parent.value is node else None
            if not (isinstance(key, ast.Constant) and isinstance(key.value, str)):
                return f"{path}:{node.lineno} fills doctest_namespace other than by constant keys"
            if key.value == name: return f"{path}:{node.lineno} injects {name} into doctest_namespace"
    return None


class _DoctestResolver:
    """Binding-site resolution: which definition statement a doctest name reaches."""

    def __init__(self, index: PythonCallBindings, renamed: set[tuple[str, int, int]], injected: str | None) -> None:
        self.index, self.renamed, self.injected = index, renamed, injected

    def interpret(self, mod: PyModule, node: ast.AST, name: str, depth: int, example: bool) -> list[Bound]:
        """What one binding statement binds `name` to; [] when it provably binds nothing under that name."""
        where = f"{mod.path}:{getattr(node, 'lineno', 0)}"
        if not example and (mod.path, int(getattr(node, "lineno", 0)), int(getattr(node, "col_offset", 0))) in self.renamed:
            return [Bound("target", where, node, mod)]
        if isinstance(node, (*_FUNCTIONS, ast.ClassDef)): return [Bound("def", where, node, mod)]
        if isinstance(node, ast.Name):
            return [Bound("name", where, node, mod)] if isinstance(node.ctx, ast.Store) else [_unknown(f"del at {where}")]
        if isinstance(node, ast.alias):
            statement = mod.parents.get(node)
            if isinstance(statement, ast.Import): return [Bound("module", node.name if node.asname else node.name.split(".")[0])]
            if isinstance(statement, ast.ImportFrom):
                if example and statement.level: return [_unknown(f"relative import inside a doctest at {where}")]
                module = (statement.module or "") if example else self.index._from_module(mod, statement)
                if node.name == "*": return self.star(module, name, depth + 1)
                return self.module_attribute(module, node.name, depth + 1)
        if isinstance(node, (ast.arg, ast.ExceptHandler, ast.MatchAs, ast.MatchStar, ast.MatchMapping)):
            return [Bound("name", where, node, mod)]
        return [_unknown(f"binding at {where}")]

    @staticmethod
    def _exports(mod: PyModule) -> set[str] | None | bool:
        """The names `__all__` lists; None without `__all__`; False when it is not one literal list of strings."""
        mentions = [node for node in ast.walk(mod.tree) if isinstance(node, ast.Name) and node.id == "__all__"]
        if not mentions: return None
        statement = mod.parents.get(mentions[0])
        if len(mentions) != 1 or not isinstance(statement, (ast.Assign, ast.AnnAssign)) or mod.parents.get(statement) is not mod.tree: return False
        value = statement.value
        if not isinstance(value, (ast.List, ast.Tuple)) or not all(isinstance(row, ast.Constant) and isinstance(row.value, str) for row in value.elts): return False
        return {row.value for row in value.elts}

    def star(self, module: str, name: str, depth: int) -> list[Bound]:
        """`from module import *` binds `name` only when the module exports it."""
        if depth > _MAX_DEPTH: return [_unknown("import chain too deep")]
        owner = self.index._module_object(module)
        if owner.kind == "external": return [_unknown(f"star import of external module {module}")]
        if owner.kind != "module": return [owner]
        mod = self.index.by_name[module][0]
        exported = self._exports(mod)
        if exported is False: return [_unknown(f"{module}.__all__ is not one literal list of names")]
        if exported is None:
            if name.startswith("_") or not self.index._bindings(mod, mod.tree, name): return []
            return self.module_level(mod, name, depth, allow_builtin=False)
        return self.module_attribute(module, name, depth) if name in exported else []

    def module_level(self, mod: PyModule, name: str, depth: int, *, allow_builtin: bool) -> list[Bound]:
        if depth > _MAX_DEPTH: return [_unknown("import chain too deep")]
        rows = [row for node in self.index._bindings(mod, mod.tree, name) for row in self.interpret(mod, node, name, depth, False)]
        if self.index._global_rebinding(mod, name): rows.append(_unknown(f"{name} is rebound through global/walrus in {mod.path}"))
        if rows: return rows
        if allow_builtin and hasattr(builtins, name): return [Bound("builtin", name)]
        return [_unknown(f"{name} is not bound in {mod.path}")]

    def module_attribute(self, module: str, name: str, depth: int) -> list[Bound]:
        owner = self.index._module_object(module)
        if owner.kind == "external": return [Bound("external", f"{module}.{name}")]
        if owner.kind != "module": return [owner]
        mod = self.index.by_name[module][0]
        if not self.index._bindings(mod, mod.tree, name) and f"{module}.{name}" in self.index.by_name:
            return [Bound("module", f"{module}.{name}")]
        return self.module_level(mod, name, depth, allow_builtin=False)

    def class_attribute(self, mod: PyModule, cls: ast.ClassDef, name: str, depth: int) -> list[Bound]:
        if depth > _MAX_DEPTH: return [_unknown("class hierarchy too deep")]
        own = self.index._bindings(mod, cls, name)
        if own: return [row for node in own for row in self.interpret(mod, node, name, depth, False)]
        if len(cls.bases) > 1: return [_unknown(f"{cls.name} has several bases; method resolution order not modeled")]
        for base in cls.bases:
            resolved = self.index._resolve_expression(mod, base, cls)
            if len(resolved) != 1 or resolved[0].kind != "class" or resolved[0].module is None:
                if len(resolved) == 1 and resolved[0].kind == "builtin" and resolved[0].detail == "object": continue
                return [_unknown(f"base class of {cls.name} is outside the resolved repository")]
            return self.class_attribute(resolved[0].module, resolved[0].node, name, depth + 1)
        return [_unknown(f"{name} is not defined on {cls.name}")]

    def group_name(self, group: list[PyModule | None], k: int, name: str, host: PyModule | None) -> list[Bound]:
        rows: list[Bound] = []
        earlier = False
        for j in range(k + 1):
            example = group[j]
            if example is None:
                rows.append(_unknown(f"doctest example {j + 1} does not parse")); continue
            bound = [row for node in self.index._bindings(example, example.tree, name) for row in self.interpret(example, node, name, 0, True)]
            if self.index._global_rebinding(example, name): bound.append(_unknown(f"{name} is rebound through global/walrus in a doctest"))
            rows.extend(bound)
            earlier = earlier or (bool(bound) and j < k)
        if not earlier:
            if self.injected: rows.append(_unknown(self.injected))
            if host is not None: rows.extend(self.module_level(host, name, 0, allow_builtin=True))
            else: rows.append(Bound("builtin", name) if hasattr(builtins, name) else _unknown(f"{name} is not bound before this doctest example"))
        return rows

    def name(self, group: list[PyModule | None], k: int, node: ast.Name, host: PyModule | None) -> list[Bound]:
        example = group[k]
        assert example is not None
        for position, scope in enumerate(self.index._scope_chain(example, node)):
            if isinstance(scope, ast.Module): break
            if position and isinstance(scope, ast.ClassDef): continue
            declared = self.index._declared(scope, node.id)
            if declared == "global": break
            if declared == "nonlocal": continue
            bound = self.index._bindings(example, scope, node.id)
            if bound: return [row for item in bound for row in self.interpret(example, item, node.id, 0, True)] or [_unknown("local star import")]
        return self.group_name(group, k, node.id, host)

    def expression(self, group: list[PyModule | None], k: int, node: ast.AST, host: PyModule | None) -> list[Bound]:
        if isinstance(node, ast.Name): return self.name(group, k, node, host)
        if isinstance(node, ast.Attribute):
            rows: list[Bound] = []
            for base in self.expression(group, k, node.value, host):
                if base.kind == "module": rows.extend(self.module_attribute(base.detail, node.attr, 1))
                elif base.kind == "external": rows.append(Bound("external", f"{base.detail}.{node.attr}"))
                elif base.kind in {"def", "target"} and isinstance(base.node, ast.ClassDef) and base.module is not None and "#" not in base.module.path:
                    rows.extend(self.class_attribute(base.module, base.node, node.attr, 0))
                else: rows.append(_unknown(f"attribute {node.attr} of a receiver whose type the source does not decide"))
            return rows
        return [_unknown("attribute of an expression")]

    @staticmethod
    def verdict(rows: list[Bound]) -> tuple[str, str]:
        details = "; ".join(sorted({f"{row.kind} {row.detail}" for row in rows}))
        if rows and all(row.kind == "target" for row in rows):
            return MUST_CHANGE, f"doctest scope resolution binds the name to the renamed definition ({details})"
        if rows and all(row.kind in {"def", "name", "module", "external", "builtin"} for row in rows):
            return DO_NOT_TOUCH, f"doctest scope resolution binds the name elsewhere ({details})"
        return UNKNOWN, f"doctest scope resolution is not conclusive ({details})"


def _definition_name_column(source: str, node: ast.AST, name: str) -> tuple[int, int] | None:
    """(line, character column) of the name a def/class statement inside an example binds."""
    try: tokens = list(tokenize.generate_tokens(io.StringIO(source).readline))
    except (tokenize.TokenError, IndentationError, SyntaxError): return None
    for position, token in enumerate(tokens[:-1]):
        if token.type == tokenize.NAME and token.string in {"def", "class"} and token.start[0] >= node.lineno:
            follow = tokens[position + 1]
            return follow.start if follow.string == name else None
    return None


def _module_path_columns(source: str, statement: ast.Import | ast.ImportFrom, name: str) -> list[tuple[int, int]]:
    """(line, character column) of `name` where it spells a module path in an import statement."""
    try: tokens = list(tokenize.generate_tokens(io.StringIO(source).readline))
    except (tokenize.TokenError, IndentationError, SyntaxError): return []
    lines = source.split("\n")
    end_line = statement.end_lineno or statement.lineno
    end_text = lines[end_line - 1] if 0 < end_line <= len(lines) else ""
    end = (end_line, len(end_text.encode("utf-8")[:statement.end_col_offset or 0].decode("utf-8", "ignore")))
    rows, inside, alias = [], False, False
    for token in tokens:
        if token.start < (statement.lineno, 0) or token.start >= end: continue
        if token.type != tokenize.NAME: alias = alias and token.string not in {",", ")"}; continue
        if token.string == ("from" if isinstance(statement, ast.ImportFrom) else "import") and not inside: inside = True; continue
        if token.string == "import" and isinstance(statement, ast.ImportFrom): break
        if token.string == "as": alias = True; continue
        if inside and not alias and token.string == name: rows.append(token.start)
    return rows


def _occurrences(example: PyModule, name: str, method_target: bool) -> list[tuple[int, int, ast.AST, str]]:
    """(line, character column, node, kind) of every parsed occurrence of `name` in one example."""
    def chars(line: int, byte_col: int) -> int:
        physical = example.lines[line - 1] if 0 < line <= len(example.lines) else ""
        return len(physical.encode("utf-8")[:byte_col].decode("utf-8", "ignore"))

    rows: list[tuple[int, int, ast.AST, str]] = []
    for node in ast.walk(example.tree):
        if isinstance(node, ast.Name) and node.id == name:
            # `del x` and `x += 1` act on the binding x already has, like a load.
            reads = isinstance(node.ctx, (ast.Load, ast.Del)) or (isinstance(example.parents.get(node), ast.AugAssign) and example.parents[node].target is node)
            rows.append((node.lineno, chars(node.lineno, node.col_offset), node, "load" if reads else "bind"))
        elif isinstance(node, ast.Attribute) and node.attr == name and node.end_lineno is not None and node.end_col_offset is not None:
            rows.append((node.end_lineno, chars(node.end_lineno, node.end_col_offset) - len(name), node, "attribute"))
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            rows.extend((line, column, node, "module") for line, column in _module_path_columns(example.text, node, name))
        elif isinstance(node, ast.alias) and getattr(node, "lineno", None) is not None:
            if node.name == name and isinstance(example.parents.get(node), ast.ImportFrom):
                rows.append((node.lineno, chars(node.lineno, node.col_offset), node, "import"))
            if node.asname == name and node.end_lineno is not None and node.end_col_offset is not None:
                rows.append((node.end_lineno, chars(node.end_lineno, node.end_col_offset) - len(name), node, "bind"))
        elif isinstance(node, (*_FUNCTIONS, ast.ClassDef)) and node.name == name:
            where = _definition_name_column(example.text, node, name)
            if where is not None:
                inside_class = isinstance(example.parents.get(node), ast.ClassDef)
                rows.append((where[0], where[1], node, "override" if method_target and inside_class else "bind"))
        elif isinstance(node, ast.arg) and node.arg == name:
            rows.append((node.lineno, chars(node.lineno, node.col_offset), node, "bind"))
        elif isinstance(node, ast.keyword) and node.arg == name and getattr(node, "lineno", None) is not None:
            rows.append((node.lineno, chars(node.lineno, node.col_offset), node, "keyword"))
    return rows


def _string_geometry(mod: PyModule, value: ast.Constant) -> tuple[int, int] | None:
    """(first file line, character column where the value starts), or None when value lines are not file lines."""
    if value.end_lineno is None or value.value.count("\n") != value.end_lineno - value.lineno: return None
    first = mod.lines[value.lineno - 1] if 0 < value.lineno <= len(mod.lines) else ""
    column = len(first.encode("utf-8")[:value.col_offset].decode("utf-8", "ignore"))
    opener = re.match(r"[rRbBuU]{0,2}(\"\"\"|'''|\"|')", first[column:])
    return None if opener is None else (value.lineno, column + opener.end())


def classify_doctest_names(
    repo: Path,
    sources: dict[str, str],
    documents: dict[str, str],
    name: str,
    renamed: set[tuple[str, int, int]],
    *,
    method_target: bool = False,
) -> list[DoctestSite]:
    """Classify every occurrence of `name` on a doctest example or expected-output line.

    `sources` are the repository's Python files and `documents` the text files
    doctest may run; offsets index these texts. `renamed` holds (path, line,
    col_offset) of the definitions the plan renames. An occurrence is
    MUST_CHANGE only when Python's name resolution, applied to the example in
    doctest's namespace, reaches one of them, and DO_NOT_TOUCH only when it
    reaches only other bindings. Expected output is compared at run time and the
    rename can change what it prints (a repr, a __name__), so a name there stays
    UNKNOWN.
    """
    index = PythonCallBindings(repo, sources)
    resolver = _DoctestResolver(index, renamed, _namespace_injection(sources, name))
    out: list[DoctestSite] = []

    def classify(group: list[PyModule | None], k: int, node: ast.AST, kind: str, host: PyModule | None) -> tuple[str, str, str]:
        if kind == "module":
            return DO_NOT_TOUCH, "POSITIVE_DNT", "doctest import statement spells a module path, not the renamed definition"
        if kind in {"keyword", "bind"}:
            return DO_NOT_TOUCH, "POSITIVE_DNT", f"doctest {kind} names its own binding or a parameter, not the renamed definition"
        if kind == "override":
            return UNKNOWN, "OVERRIDE", "doctest class may override the renamed method"
        if kind == "import":
            statement = group[k].parents.get(node) if group[k] is not None else None
            if not (isinstance(statement, ast.ImportFrom) and not statement.level):
                return UNKNOWN, "IMPORT_OR_EXPORT", "doctest import of a module path that spells the name"
            status, detail = resolver.verdict(resolver.module_attribute(statement.module or "", node.name, 1))
            return status, "IMPORT_OR_EXPORT", detail
        status, detail = resolver.verdict(resolver.expression(group, k, node, host) if kind == "attribute" else resolver.name(group, k, node, host))
        return status, "REFERENCE", detail

    def group_sites(path: str, text_lines: list[str], line_starts: list[int], value: str, first_line: int, first_column: int,
                    host: PyModule | None, collectable: bool, module_name: str) -> None:
        try: examples = doctest.DocTestParser().get_examples(value)
        except ValueError: examples = None
        value_lines = value.split("\n")
        claimed: dict[tuple[int, int], tuple[str, str, str]] = {}
        lines: list[tuple[int, str]] = []  # (file line, "source" | "want")
        if examples is None:
            lines = [(first_line + row, "source") for row, text in enumerate(value_lines) if text.lstrip().startswith(_PROMPTS)]
            unclaimed = "doctest's parser rejects this text"
        else:
            unclaimed = "doctest text that does not parse to a name binding"
            group: list[PyModule | None] = []
            positioned: list[bool] = []
            for k, example in enumerate(examples):
                source_count = example.source.count("\n") or 1
                lines.extend((first_line + example.lineno + j, "source") for j in range(source_count))
                lines.extend((first_line + example.lineno + source_count + j, "want") for j in range(example.want.count("\n")))
                executed = _parse(f"{path}#doctest{k}", example.source, module_name)
                # Positions come from the example's file text. It stands for the executed source only
                # when both parse to the same tree; a string escape the docstring evaluated still does.
                prefix, rows = example.indent + 4, []
                for j in range(source_count):
                    value_line, file_line = example.lineno + j, first_line + example.lineno + j
                    base = first_column if value_line == 0 else 0
                    physical = (text_lines[file_line - 1] if 0 < file_line <= len(text_lines) else "").removesuffix("\r")
                    rows.append(physical[base + prefix:] if physical[base:base + prefix].rstrip() == value_lines[value_line][:prefix].rstrip() else None)
                written = _parse(f"{path}#doctest{k}", "\n".join(rows) + "\n", module_name) if None not in rows else None
                same = executed is not None and written is not None and ast.dump(executed.tree) == ast.dump(written.tree)
                group.append(written if same else executed)
                positioned.append(same)
            for k, example in enumerate(examples):
                if not (positioned[k] and collectable): continue
                for line, column, node, kind in _occurrences(group[k], name, method_target):
                    value_line = example.lineno + line - 1
                    base = first_column if value_line == 0 else 0
                    claimed[(first_line + value_line, base + example.indent + 4 + column)] = classify(group, k, node, kind, host)
        for file_line, kind in lines:
            if not 0 < file_line <= len(text_lines): continue
            for column in _identifier_hits(text_lines[file_line - 1], name, first_column if file_line == first_line else 0):
                if kind == "want":
                    status, role, detail = UNKNOWN, "DYNAMIC_RISK", "doctest expected output prints the name; the rename may change what it prints"
                elif not collectable:
                    status, role, detail = UNKNOWN, "DYNAMIC_RISK", "doctest text in a string DocTestFinder does not collect as a docstring"
                else:
                    status, role, detail = claimed.get((file_line, column), (UNKNOWN, "DYNAMIC_RISK", unclaimed))
                out.append(DoctestSite(path, line_starts[file_line - 1] + column, status, role, detail))

    for path, mod in sorted(index.modules.items()):
        if ">>>" not in mod.text or name not in mod.text: continue
        docstrings = _collected_docstrings(mod.tree)
        for node in ast.walk(mod.tree):
            if not (isinstance(node, ast.Constant) and isinstance(node.value, str) and ">>>" in node.value and name in node.value): continue
            geometry = _string_geometry(mod, node)
            if geometry is None:
                for line in range(node.lineno, (node.end_lineno or node.lineno) + 1):
                    for column in _identifier_hits(mod.lines[line - 1], name):
                        out.append(DoctestSite(path, mod.line_starts[line - 1] + column, UNKNOWN, "DYNAMIC_RISK", "doctest string lines do not map one to one onto file lines"))
                continue
            group_sites(path, mod.lines, mod.line_starts, node.value, geometry[0], geometry[1], mod, id(node) in docstrings, mod.module)
    for path, text in sorted(documents.items()):
        if ">>>" not in text or name not in text: continue
        lines = text.split("\n")
        starts, cursor = [], 0
        for line in lines:
            starts.append(cursor); cursor += len(line) + 1
        # doctest reads a text file with universal newlines; a lone CR would renumber its lines.
        value = text.replace("\r\n", "\n")
        if "\r" in value:
            for line, physical in enumerate(lines):
                for column in _identifier_hits(physical, name):
                    out.append(DoctestSite(path, starts[line] + column, UNKNOWN, "DYNAMIC_RISK", "text file line endings renumber doctest lines"))
            continue
        group_sites(path, lines, starts, value, 1, 0, None, True, "__main__")
    return list({(row.path, row.offset): row for row in out}.values())


__all__ = ["DoctestSite", "PythonCallBindings", "classify_doctest_names", "classify_python_calls"]
