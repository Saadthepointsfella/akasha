"""Canonical contained source membership, independent of storage ancestors."""
from __future__ import annotations

import ast
import configparser
import os
from functools import lru_cache
from pathlib import Path, PurePosixPath
from typing import Any, Collection, TypedDict


class RepositoryMembership(TypedDict):
    insideRepository: bool
    relativePath: str | None
    ignored: bool
    reason: str | None


class RepositoryPathRefusal(RuntimeError):
    code = "REPOSITORY_PATH_OUTSIDE_ROOT"


def repository_membership(root: Path, candidate: Path, ignored: Collection[str] = ()) -> RepositoryMembership:
    lexical_root = Path(os.path.abspath(root))
    lexical_path = Path(os.path.abspath(candidate if candidate.is_absolute() else lexical_root / candidate))
    try:
        lexical_relative = lexical_path.relative_to(lexical_root)
        canonical_root = lexical_root.resolve(strict=True)
        canonical_relative = lexical_path.resolve(strict=True).relative_to(canonical_root)
    except (ValueError, OSError, RuntimeError):
        return {"insideRepository": False, "relativePath": None, "ignored": False,
                "reason": "REPOSITORY_PATH_OUTSIDE_ROOT"}
    # normcase is case-folding on Windows and preserves POSIX case semantics.
    ignored_names = {os.path.normcase(name) for name in ignored}
    excluded = any(os.path.normcase(part) in ignored_names
                   for part in (*lexical_relative.parts, *canonical_relative.parts))
    return {"insideRepository": True, "relativePath": lexical_relative.as_posix(),
            "ignored": excluded, "reason": "IGNORED_REPOSITORY_DESCENDANT" if excluded else None}


def included_source(root: Path, candidate: Path, ignored: Collection[str]) -> bool:
    # Dependencies commonly use junctions to an external package store. A lexical
    # ignored subtree is not enumerated as source, so its resolved target is never
    # admitted (nor does an ignored dependency turn a valid scan into a refusal).
    try:
        relative = Path(os.path.abspath(candidate)).relative_to(Path(os.path.abspath(root)))
    except ValueError:
        raise RepositoryPathRefusal("REPOSITORY_PATH_OUTSIDE_ROOT") from None
    if any(os.path.normcase(part) in {os.path.normcase(name) for name in ignored} for part in relative.parts):
        return False
    membership = repository_membership(root, candidate, ignored)
    if not membership["insideRepository"]:
        raise RepositoryPathRefusal("REPOSITORY_PATH_OUTSIDE_ROOT")
    return not membership["ignored"]


def _toml(path: Path) -> dict[str, Any]:
    try:
        import tomllib
        return tomllib.loads(path.read_text(encoding="utf-8"))
    except (ImportError, OSError, ValueError):
        return {}


def _ini(path: Path) -> configparser.ConfigParser:
    parser = configparser.ConfigParser(interpolation=None)
    try:
        parser.read_string(path.read_text(encoding="utf-8"))
    except (OSError, configparser.Error):
        pass
    return parser


def _setup_py_package_dir(path: Path) -> dict[str, str]:
    try:
        tree = ast.parse(path.read_text(encoding="utf-8"))
    except (OSError, SyntaxError, ValueError):
        return {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            for keyword in node.keywords:
                if keyword.arg == "package_dir":
                    try:
                        value = ast.literal_eval(keyword.value)
                    except ValueError:
                        return {}
                    return {str(k): str(v) for k, v in value.items()} if isinstance(value, dict) else {}
    return {}


def _get(table: Any, *keys: str) -> Any:
    for key in keys:
        table = table.get(key) if isinstance(table, dict) else None
    return table


def _clean(directory: str) -> str:
    return "/".join(part for part in directory.replace("\\", "/").split("/") if part not in {"", "."})


@lru_cache(maxsize=64)
def _roots(root: str, signature: tuple[Any, ...]) -> tuple[tuple[str, str], ...]:
    base = Path(root)
    rows: list[tuple[str, str]] = []

    def package_dir(mapping: Any) -> None:
        for package, directory in (mapping or {}).items() if isinstance(mapping, dict) else ():
            rows.append((_clean(str(directory)), str(package).strip(".")))

    def pythonpath(value: Any) -> None:
        for directory in value.split() if isinstance(value, str) else value if isinstance(value, list) else ():
            rows.append((_clean(str(directory)), ""))

    pyproject = _toml(base / "pyproject.toml")
    tool = pyproject.get("tool") if isinstance(pyproject.get("tool"), dict) else {}
    package_dir(_get(tool, "setuptools", "package-dir"))
    where = _get(tool, "setuptools", "packages", "find", "where")
    rows += [(_clean(str(directory)), "") for directory in (where if isinstance(where, list) else [])]
    wheel = _get(tool, "hatch", "build", "targets", "wheel") or {}
    rows += [(_clean(str(PurePosixPath(_clean(str(package))).parent)), "") for package in wheel.get("packages") or []]
    sources = wheel.get("sources")
    if isinstance(sources, list):
        rows += [(_clean(str(directory)), "") for directory in sources]
    elif isinstance(sources, dict):
        rows += [(_clean(str(directory)), _clean(str(prefix)).replace("/", ".")) for directory, prefix in sources.items()]
    for package in _get(tool, "poetry", "packages") or []:
        if isinstance(package, dict) and package.get("from"):
            rows.append((_clean(str(package["from"])), ""))
    flit = _get(tool, "flit", "module", "name")
    if isinstance(flit, str):
        rows.append(("src" if (base / "src" / flit.split(".")[0]).exists() else "", ""))
    for directory in (_get(tool, "pdm", "build", "package-dir"), _get(tool, "pdm", "package-dir")):
        if isinstance(directory, str):
            rows.append((_clean(directory), ""))
    pythonpath(_get(tool, "pytest", "ini_options", "pythonpath"))
    setup_cfg = _ini(base / "setup.cfg")
    if setup_cfg.has_option("options", "package_dir"):
        for line in setup_cfg.get("options", "package_dir").splitlines():
            if "=" in line:
                package, directory = line.split("=", 1)
                rows.append((_clean(directory.strip()), package.strip().strip(".")))
    package_dir(_setup_py_package_dir(base / "setup.py"))
    for name, section in (("pytest.ini", "pytest"), ("tox.ini", "pytest"), ("setup.cfg", "tool:pytest")):
        parser = setup_cfg if name == "setup.cfg" else _ini(base / name)
        if parser.has_option(section, "pythonpath"):
            pythonpath(parser.get(section, "pythonpath"))
    rows.append(("", ""))
    if not (base / "src" / "__init__.py").is_file():
        rows.append(("src", ""))
    return tuple(dict.fromkeys(rows))


_CONFIGS = ("pyproject.toml", "setup.cfg", "setup.py", "pytest.ini", "tox.ini", "src/__init__.py")


def python_import_roots(root: Path) -> tuple[tuple[str, str], ...]:
    base = Path(root).resolve()
    signature = []
    for name in _CONFIGS:
        try:
            stat = (base / name).stat()
            signature.append((name, stat.st_mtime_ns, stat.st_size))
        except OSError:
            signature.append((name, None, None))
    return _roots(str(base), tuple(signature))


def python_module_name(root: Path, relative: str) -> str:
    parts = [part for part in relative.removesuffix(".pyi").removesuffix(".py").split("/") if part]
    best: tuple[int, list[str]] | None = None
    for directory, prefix in python_import_roots(root):
        depth = len(directory.split("/")) if directory else 0
        if parts[:depth] == (directory.split("/") if directory else []) and len(parts) > depth and (best is None or depth > best[0]):
            best = (depth, [*(prefix.split(".") if prefix else []), *parts[depth:]])
    names = best[1] if best else parts
    return ".".join(names[:-1] if names[-1] == "__init__" else names)
