from __future__ import annotations

import ast
import hashlib
import json
import os
import posixpath
import re
import shutil
import subprocess
import sys
from collections import Counter
from pathlib import Path
from typing import Any, Iterable

from akasha_repository_path_v1 import python_module_name

RESIDUE_FOUND = "VERIFY_RESIDUE_FOUND"
NEW_DIAGNOSTICS = "VERIFY_NEW_DIAGNOSTICS"
SOURCE_DRIFT = "SOURCE_DRIFT_AFTER_PREVIEW"
SCRIPTS = Path(__file__).resolve().parent
TS_SOURCE = (".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs")
IDENTIFIER_EDGE = r"A-Za-z0-9_$"


class VerifyFailure(RuntimeError):
    LEAD = {RESIDUE_FOUND: "The old spelling remains at ", NEW_DIAGNOSTICS: "New errors in ", SOURCE_DRIFT: "Changed since preview: "}

    def __init__(self, code: str, locations: Iterable[str]) -> None:
        self.code = code
        self.locations = sorted(set(locations))
        self.detail = self.LEAD.get(code, "") + ", ".join(self.locations[:12]) + (f" and {len(self.locations) - 12} more" if len(self.locations) > 12 else "")
        super().__init__(f"{code}: {self.detail}")


def _git_files(repo: Path) -> list[str]:
    listed = subprocess.run(["git", "-c", f"safe.directory={repo.as_posix()}", "ls-files", "-z", "-co", "--exclude-standard"],
                            cwd=repo, capture_output=True, check=True).stdout
    return sorted({name for name in listed.decode("utf-8", errors="surrogateescape").split("\0") if name})


def _text(raw: bytes | None) -> str | None:
    if raw is None or b"\0" in raw[:8192]:
        return None
    return raw.decode("utf-8", errors="replace")


def sha256_or_none(path: Path) -> str | None:
    return hashlib.sha256(path.read_bytes()).hexdigest().upper() if path.is_file() else None


def _name(symbol: str) -> str:
    return re.split(r"::|\.|#", symbol)[-1]


def _call_arguments(text: str, open_paren: int) -> list[str] | None:
    depth, quote, start, rows, index = 0, None, open_paren + 1, [], open_paren
    while index < len(text):
        char = text[index]
        if quote:
            if char == "\\":
                index += 1
            elif char == quote:
                quote = None
        elif char in "\"'`":
            quote = char
        elif char in "([{":
            depth += 1
        elif char in ")]}":
            depth -= 1
            if depth == 0:
                rows.append(text[start:index])
                return [row.strip() for row in rows if row.strip()] if any(row.strip() for row in rows) else []
        elif char == "," and depth == 1:
            rows.append(text[start:index])
            start = index + 1
        index += 1
    return None


def _declared_arity(repo: Path, path: str, name: str, line: int | None, language: str) -> int | None:
    try:
        text = (repo / path).read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None
    offset = sum(len(row) for row in text.splitlines(keepends=True)[:line]) if line else 0
    match = re.compile(rf"(?<![{IDENTIFIER_EDGE}]){re.escape(name)}\s*(?:<[^()]*>)?\s*\(").search(text, offset)
    parameters = _call_arguments(text, match.end() - 1) if match else None
    if parameters is None:
        return None
    if parameters and re.fullmatch(r"(?:&\s*(?:'\w+\s+)?(?:mut\s+)?|mut\s+)?self|cls|this\s*:.*", parameters[0], re.S):
        parameters = parameters[1:]
    parameters = [row for row in parameters if row not in {"*", "/"}]
    variable = any(row.startswith(("*", "...")) or re.search(r"(?<![=<>!])=(?![=>])", row) or re.match(r"[\w$]+\s*\?", row) for row in parameters)
    return None if variable else len(parameters)


def residue_terms(repo: Path, intent: dict[str, Any]) -> list[dict[str, Any]]:
    operation, language = intent.get("operation"), intent.get("language")
    details = intent.get("operationDetails") or {}
    if operation == "RENAME_SYMBOL":
        old, new = details.get("oldName"), intent.get("newName")
        return [{"id": f"NAME:{old}", "kind": "NAME", "spelling": old}] if old and old != new else []
    if operation == "MOVE_SYMBOL_OR_FILE":
        old, source = details.get("oldModule"), details.get("sourcePath")
        if not old or old == details.get("newModule"):
            return []
        if language == "python":
            return [{"id": f"PYTHON_MODULE:{old}", "kind": "PYTHON_MODULE", "spelling": old}]
        if language == "typescript" and source:
            stem = posixpath.splitext(source)[0]
            return [{"id": f"TS_MODULE:{stem}", "kind": "TS_MODULE", "spelling": stem}]
        return [{"id": f"NAME:{old}", "kind": "NAME", "spelling": old}]
    if operation == "CHANGE_CONTRACT_OR_SIGNATURE":
        target = intent.get("target") or {}
        name = _name(str(target.get("canonicalSymbol") or ""))
        delta, adaptation = intent.get("delta") or {}, intent.get("callerAdaptation") or {}
        if delta.get("kind") == "REORDER_PARAMETERS" and adaptation.get("beforeExpressions"):
            before = [str(row).strip() for row in adaptation["beforeExpressions"]]
            if before != [str(row).strip() for row in adaptation.get("afterExpressions") or []]:
                return [{"id": f"CALL:{name}({','.join(before)})", "kind": "CALL", "spelling": name, "arguments": before}]
        if delta.get("kind") in {"INSERT_PARAMETER", "REMOVE_PARAMETER"}:
            arity = _declared_arity(repo, str(target.get("path") or ""), name, target.get("line"), str(language))
            if arity is not None:
                return [{"id": f"CALL:{name}/{arity}", "kind": "CALL", "spelling": name, "arity": arity}]
        return []
    if operation == "API_CALL_PATTERN_MIGRATION":
        context = details.get("engineContext") or {}
        old, new = context.get("old_role_order"), context.get("new_role_order")
        if context.get("terminal") and old and old != new:
            return [{"id": f"CALL:{context['terminal']}({','.join(old)})", "kind": "CALL", "spelling": context["terminal"], "arguments": list(old)}]
    return []


def _line_hit(path: str, text: str, offset: int, term: dict[str, Any]) -> dict[str, Any]:
    start = text.rfind("\n", 0, offset) + 1
    end = text.find("\n", offset)
    return {"path": path, "line1Based": text.count("\n", 0, offset) + 1, "column1Based": offset - start + 1, "offset": offset,
            "text": text[start:end if end >= 0 else len(text)].rstrip("\r"), "term": term["id"]}


def _python_import_offsets(repo: Path, path: str, text: str, module: str) -> list[int]:
    try:
        tree = ast.parse(text)
    except (SyntaxError, ValueError):
        return []
    lines = text.splitlines(keepends=True)
    own = python_module_name(repo, path)
    package = own.split(".") if path.endswith("__init__.py") else own.split(".")[:-1]
    offsets = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.ImportFrom):
            continue
        if node.level:
            if node.level > len(package) + 1:
                continue
            base = ".".join([*package[:len(package) - node.level + 1], *([node.module] if node.module else [])])
        else:
            base = node.module or ""
        names = [base, *(f"{base}.{alias.name}" if base else alias.name for alias in node.names)]
        if any(name == module or name.startswith(module + ".") for name in names):
            offsets.append(sum(len(row) for row in lines[:node.lineno - 1]) + len(lines[node.lineno - 1].encode("utf-8")[:node.col_offset].decode("utf-8", errors="replace")))
    return offsets


def _term_offsets(repo: Path, path: str, text: str, term: dict[str, Any]) -> list[int]:
    spelling = term["spelling"]
    if term["kind"] == "NAME":
        return [match.start() for match in re.finditer(rf"(?<![{IDENTIFIER_EDGE}]){re.escape(spelling)}(?![{IDENTIFIER_EDGE}])", text)]
    if term["kind"] == "PYTHON_MODULE":
        offsets = [match.start() for match in re.finditer(rf"(?<![\w.]){re.escape(spelling)}(?!\w)", text)]
        return offsets + (_python_import_offsets(repo, path, text, spelling) if path.endswith((".py", ".pyi")) else [])
    if term["kind"] == "TS_MODULE":
        offsets = []
        for match in re.finditer(r"""(['"`])(\.{1,2}/[^'"`\n]*)\1""", text):
            resolved = posixpath.normpath(posixpath.join(posixpath.dirname(path), match.group(2)))
            base, extension = posixpath.splitext(resolved)
            if (base if extension in TS_SOURCE else resolved) == spelling:
                offsets.append(match.start(2))
        return offsets
    offsets = []
    for match in re.finditer(rf"(?<![{IDENTIFIER_EDGE}]){re.escape(spelling)}\s*\(", text):
        arguments = _call_arguments(text, match.end() - 1)
        if arguments is None:
            continue
        expected = term.get("arguments")
        if (expected is not None and [re.sub(r"\s+", "", row) for row in arguments] == [re.sub(r"\s+", "", row) for row in expected]) or \
                (expected is None and len(arguments) == term.get("arity")):
            offsets.append(match.start())
    return offsets


def residue_hits(repo: Path, terms: list[dict[str, Any]], overlay: dict[str, bytes | None] | None = None) -> list[dict[str, Any]]:
    root = Path(repo).resolve()
    overlay = overlay or {}
    if not terms:
        return []
    hits: list[dict[str, Any]] = []
    for path in sorted({*_git_files(root), *overlay}):
        if path in overlay:
            raw = overlay[path]
        else:
            file = root / path
            raw = file.read_bytes() if file.is_file() and not file.is_symlink() else None
        text = _text(raw)
        if text is None:
            continue
        rows = {}
        for term in terms:
            for offset in _term_offsets(root, path, text, term):
                hit = _line_hit(path, text, offset, term)
                rows.setdefault((hit["line1Based"], term["id"]), hit)
        hits += [rows[key] for key in sorted(rows)]
    return hits


def _unclaimed(hits: list[dict[str, Any]], kept: list[dict[str, Any]]) -> list[str]:
    allowance = Counter((row["path"], row["text"], row["term"]) for row in kept)
    left = []
    for hit in hits:
        key = (hit["path"], hit["text"], hit["term"])
        if allowance[key] > 0:
            allowance[key] -= 1
        else:
            left.append(f"{hit['path']}:{hit['line1Based']}")
    return left


def check_residue(repo: Path, terms: list[dict[str, Any]], kept: list[dict[str, Any]]) -> None:
    left = _unclaimed(residue_hits(repo, terms), kept)
    if left:
        raise VerifyFailure(RESIDUE_FOUND, left)


def _run(argv: list[str], repo: Path, stdin: str | None = None, timeout: int = 1800, env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(argv, cwd=repo, input=stdin, capture_output=True, text=True, encoding="utf-8", errors="replace",
                          timeout=timeout, env={**os.environ, **(env or {})})


def _typescript(repo: Path, files: list[str], baseline: Any = None) -> Any:
    request = {"files": files, **({"baseline": baseline} if baseline is not None else {})}
    process = _run(["node", str(SCRIPTS / "typescript_program_check_v0.mjs"), "--repo", "."], repo, json.dumps(request))
    if process.returncode not in {0, 1} or (process.returncode and baseline is None):
        raise RuntimeError(f"typescript diagnostics unavailable: {process.stderr[-2000:]}")
    return json.loads(process.stdout)


def _python(repo: Path) -> dict[str, int]:
    process = _run([sys.executable, "-I", "-B", str(SCRIPTS / "python_import_check_v0.py"), "--repo", "."], repo, "{}", env={"PYTHONDONTWRITEBYTECODE": "1"})
    if process.returncode:
        raise RuntimeError(f"python diagnostics unavailable: {process.stderr[-2000:]}")
    return json.loads(process.stdout)


def _cargo(repo: Path) -> dict[str, int]:
    process = _run(["cargo", "check", "--locked", "--offline", "--all-targets", "--message-format=json"], repo, timeout=7200,
                   env={"CARGO_NET_OFFLINE": "true"})
    counts: Counter = Counter()
    for line in process.stdout.splitlines():
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            continue
        message = row.get("message") or {}
        if row.get("reason") == "compiler-message" and message.get("level") == "error":
            span = next((item for item in message.get("spans") or [] if item.get("is_primary")), {})
            counts[f"{span.get('file_name', '')}|{(message.get('code') or {}).get('code', '')}|{message.get('message', '')}"] += 1
    if process.returncode and not counts:
        counts[f"Cargo.toml||{process.stderr.strip()[-300:]}"] += 1
    return dict(counts)


def _rust_doctests(repo: Path) -> tuple[dict[str, int], list[str]]:
    """Compile every doctest block as rustdoc builds it, outside the repository; none is run."""
    from rust_doctest_binding_v1 import compile_doctests

    return compile_doctests(repo, _git_files(repo))


def capture_diagnostics(repo: Path, edited: list[str]) -> dict[str, Any]:
    files = _git_files(repo)
    baseline: dict[str, Any] = {"files": edited, "languages": {}, "unavailable": {}}
    if (repo / "node_modules/typescript/package.json").is_file() and any(name.endswith(TS_SOURCE) for name in files):
        baseline["languages"]["typescript"] = _typescript(repo, edited)
    if any(name.endswith(".py") for name in files):
        baseline["languages"]["python"] = _python(repo)
    if (repo / "Cargo.toml").is_file():
        if shutil.which("cargo"):
            baseline["languages"]["rust"] = _cargo(repo)
            baseline["languages"]["rust-doctests"], gaps = _rust_doctests(repo)
            if gaps:
                baseline["unavailable"]["rust-doctests"] = "; ".join(gaps)
        else:
            baseline["unavailable"]["rust"] = "cargo is not on PATH"
    return baseline


def check_diagnostics(repo: Path, baseline: dict[str, Any]) -> None:
    grown: list[str] = []
    for language, before in baseline["languages"].items():
        if language == "typescript":
            grown += [key.split("|")[1] or key.split("|")[0] for key in _typescript(repo, baseline["files"], before)]
            continue
        after = _python(repo) if language == "python" else _rust_doctests(repo)[0] if language == "rust-doctests" else _cargo(repo)
        grown += [key.split("|")[0] for key, count in after.items() if count > int(before.get(key, 0))]
    if grown:
        raise VerifyFailure(NEW_DIAGNOSTICS, [name.replace("\\", "/") for name in grown])


def check_fresh(repo: Path, intents: list[dict[str, Any]], hashes: dict[str, str | None]) -> list[dict[str, Any]]:
    changed = [path for path, sha in hashes.items() if sha256_or_none(repo / path) != sha]
    if changed:
        raise VerifyFailure(SOURCE_DRIFT, changed)
    terms = list({term["id"]: term for intent in intents for term in residue_terms(repo, intent)}.values())
    new = [hit["path"] for hit in residue_hits(repo, terms) if hit["path"] not in hashes]
    if new:
        raise VerifyFailure(SOURCE_DRIFT, new)
    return terms


class IndependentVerifier:
    def __init__(self, repo: Path, intents: list[dict[str, Any]], residue: dict[str, Any], store: Path) -> None:
        self.repo = Path(repo).resolve()
        self.store = Path(store)
        self.intents = intents
        self.kept = list(residue.get("doNotTouch") or [])
        self.hashes = dict(residue.get("fileSha256") or {})
        self.terms: list[dict[str, Any]] = []
        self.baseline: dict[str, Any] = {"files": [], "languages": {}, "unavailable": {}}
        self.baseline_sha = ""

    def check_fresh(self) -> None:
        self.terms = check_fresh(self.repo, self.intents, self.hashes)

    def capture_before(self, edited: list[str]) -> None:
        self.baseline = capture_diagnostics(self.repo, edited)
        text = json.dumps(self.baseline, sort_keys=True)
        self.baseline_sha = hashlib.sha256(text.encode("utf-8")).hexdigest().upper()
        self.store.mkdir(parents=True, exist_ok=True)
        (self.store / f"{self.baseline_sha}.json").write_text(text, encoding="utf-8")

    def check_after(self) -> dict[str, Any]:
        check_residue(self.repo, self.terms, self.kept)
        check_diagnostics(self.repo, self.baseline)
        return {"schemaVersion": "akasha.independent_verification.v1", "residue": "PASS", "diagnostics": "PASS",
                "residueTerms": self.terms, "doNotTouch": self.kept, "diagnosticsBaselineSha256": self.baseline_sha,
                "checkedLanguages": sorted(self.baseline["languages"]), "unavailable": self.baseline["unavailable"]}


def reverify(repo: Path, record: dict[str, Any], store: Path) -> None:
    root = Path(repo).resolve()
    check_residue(root, record["residueTerms"], record["doNotTouch"])
    stored = Path(store) / f"{record['diagnosticsBaselineSha256']}.json"
    text = stored.read_text(encoding="utf-8") if stored.is_file() else ""
    if hashlib.sha256(text.encode("utf-8")).hexdigest().upper() != record["diagnosticsBaselineSha256"]:
        raise VerifyFailure("VERIFY_BASELINE_MISSING", [stored.name])
    check_diagnostics(root, json.loads(text))


__all__ = ["IndependentVerifier", "NEW_DIAGNOSTICS", "check_fresh", "RESIDUE_FOUND", "SOURCE_DRIFT", "VerifyFailure", "residue_hits",
           "residue_terms", "reverify", "sha256_or_none"]
