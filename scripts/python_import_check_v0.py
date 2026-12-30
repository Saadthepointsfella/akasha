from __future__ import annotations

import ast
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from akasha_repository_path_v1 import python_module_name  # noqa: E402

repo = Path(sys.argv[sys.argv.index("--repo") + 1]).resolve() if "--repo" in sys.argv else Path.cwd()
listed = subprocess.run(["git", "-c", f"safe.directory={repo}", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*.py"],
                        cwd=repo, capture_output=True, check=True).stdout.decode("utf-8", errors="surrogateescape")
paths = sorted({name for name in listed.split("\0") if name and (repo / name).is_file()})

trees: dict[str, ast.Module] = {}
for name in paths:
    try:
        trees[name] = ast.parse((repo / name).read_bytes(), filename=name)
    except (SyntaxError, ValueError):
        pass

module_of = {name: python_module_name(repo, name) for name in paths}
claims: dict[str, set[str]] = {}
for name, module in module_of.items():
    claims.setdefault(module, set()).add(name)
module_files = {module: next(iter(files)) for module, files in claims.items() if len(files) == 1 and module}
packages = {".".join(module.split(".")[:end]) for module in claims for end in range(1, module.count(".") + 1)}


def bound_names(tree: ast.Module) -> set[str] | None:
    """None: a star import or a module __getattr__ (PEP 562) lets any name resolve."""
    names: set[str] = {name for node in ast.walk(tree) if isinstance(node, ast.Global) for name in node.names}
    def visit(node: ast.AST) -> None:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            names.update((alias.asname or alias.name).split(".")[0] for alias in node.names)
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            names.add(node.id)
        elif not isinstance(node, (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            for child in ast.iter_child_nodes(node):
                visit(child)
    visit(tree)
    star = any(isinstance(node, ast.ImportFrom) and any(alias.name == "*" for alias in node.names) for node in ast.walk(tree))
    return None if star or "__getattr__" in names else names


def from_module(importer: str, node: ast.ImportFrom) -> str | None:
    if not node.level:
        return node.module or ""
    if importer not in module_of:
        return None
    package = module_of[importer].split(".") if importer.endswith("__init__.py") else module_of[importer].split(".")[:-1]
    if node.level > len(package) + 1:
        return None
    return ".".join([*package[:len(package) - node.level + 1], *([node.module] if node.module else [])])


exports: dict[str, set[str] | None] = {}


def defines(module: str, name: str) -> bool:
    target = module_files[module]
    if target not in exports:
        exports[target] = bound_names(trees[target]) if target in trees else None
    return exports[target] is None or name in exports[target]


def module_aliases(importer: str, tree: ast.Module) -> dict[str, str]:
    aliases: dict[str, str] = {}
    rebound: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                module = alias.name if alias.asname else alias.name.split(".")[0]
                if module in module_files or module in packages:
                    aliases[alias.asname or module] = module
        elif isinstance(node, ast.ImportFrom):
            base = from_module(importer, node)
            for alias in node.names:
                module = f"{base}.{alias.name}" if base else alias.name
                if base is not None and (module in module_files or module in packages):
                    aliases[alias.asname or alias.name] = module
        elif isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load):
            rebound.add(node.id)
        elif isinstance(node, ast.arg):
            rebound.add(node.arg)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            rebound.add(node.name)
        elif isinstance(node, (ast.Global, ast.Nonlocal)):
            rebound.update(node.names)
    return {name: module for name, module in aliases.items() if name not in rebound}


broken: dict[str, int] = {}
for importer, tree in trees.items():
    rows: list[tuple[str, str]] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                segments = alias.name.split(".")
                known = [index for index in range(1, len(segments) + 1) if ".".join(segments[:index]) in module_files]
                if known and known[-1] < len(segments) and alias.name not in packages:
                    rows.append((".".join(segments[:known[-1]]), ".".join(segments[known[-1]:])))
        elif isinstance(node, ast.ImportFrom):
            module = from_module(importer, node)
            if module is None or module not in module_files:
                continue
            for alias in node.names:
                submodule = f"{module}.{alias.name}"
                if alias.name != "*" and submodule not in claims and submodule not in packages and not defines(module, alias.name):
                    rows.append((module, alias.name))
    aliases = module_aliases(importer, tree)
    inner = {id(node.value) for node in ast.walk(tree) if isinstance(node, ast.Attribute)}
    for node in ast.walk(tree):
        if not isinstance(node, ast.Attribute) or id(node) in inner or not isinstance(node.ctx, ast.Load):
            continue
        chain: list[str] = []
        value: ast.AST = node
        while isinstance(value, ast.Attribute):
            chain.insert(0, value.attr)
            value = value.value
        if not isinstance(value, ast.Name) or value.id not in aliases:
            continue
        module = aliases[value.id]
        for attribute in chain:
            if f"{module}.{attribute}" in module_files or f"{module}.{attribute}" in packages:
                module = f"{module}.{attribute}"
                continue
            if module in module_files and not defines(module, attribute):
                rows.append((module, attribute))
            break
    for module, name in rows:
        key = f"{importer}|{module}|{name}"
        broken[key] = broken.get(key, 0) + 1

print(json.dumps(broken, sort_keys=True))
