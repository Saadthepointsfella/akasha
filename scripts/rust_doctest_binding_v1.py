"""Resolve names inside rustdoc doctests with rust-analyzer.

rustdoc compiles each Rust code block of a library's doc comments as its own
crate that depends on the library (and on the package's dependencies and
dev-dependencies): hidden `# ` lines included, the code wrapped in `fn main`
unless it has one. Names there resolve through the block's own `use` paths
and the library's public paths, never through the item the comment documents.

This module materializes every block that way as an example target of a
scratch package outside the repository, whose path dependency is the
repository's library, and asks rust-analyzer where each occurrence of a name
resolves. Loading that package runs the same build scripts and proc macros as
loading the repository (the existing `--trust-rust-project-load` consent); no
doctest code is compiled or run. Anything the materialization or the provider
does not decide stays UNKNOWN.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from rust_call_candidate_universe_v0 import mask_rust_non_code
from rust_native_semantic_provider_v0 import Position, RustSemanticProvider, _is_indexing_token, slash, uri_path

MUST_CHANGE, DO_NOT_TOUCH, UNKNOWN = "MUST_CHANGE", "DO_NOT_TOUCH", "UNKNOWN"
_DOC_LINE = re.compile(r"[ \t]*(//(?:/(?!/)|!))")
_RUSTDOC_TAGS = {"rust", "ignore", "should_panic", "no_run", "compile_fail", "test_harness", "standalone_crate", "allow_fail"}


@dataclass
class DocBlock:
    path: str
    tags: list[str]
    lines: list[tuple[int, int, str]] = field(default_factory=list)  # (file line, column of code start, code text)
    unsupported: str | None = None

    @property
    def rust(self) -> bool:
        tags = [tag for tag in self.tags if not tag.startswith(("{", "."))]
        known = all(tag in _RUSTDOC_TAGS or re.fullmatch(r"edition\d{4}|E\d{4}|ignore-[\w-]+", tag) for tag in tags)
        return "rust" in tags or known

    @property
    def compiled(self) -> bool:
        return self.rust and "ignore" not in self.tags


@dataclass(frozen=True)
class DoctestVerdict:
    status: str
    line: int
    character: int  # code point column
    utf16: int
    detail: str
    definitions: tuple = ()


def _fenced_blocks(path: str, group: list[tuple[int, int, str]], *, indented: bool = False, expand_tabs: bool = False) -> list[DocBlock]:
    """Code blocks of one doc string, given as (file line, column where the line's text starts, text) rows.

    rustdoc compiles fenced blocks and, with `indented`, indented code blocks
    (four spaces after the common indentation, opened after a blank line and not
    inside a list item). Leading tabs refuse the group unless `expand_tabs`
    widens them to four columns, which keeps the code but not its columns.
    """
    blocks: list[DocBlock] = []
    if expand_tabs:
        group = [(line, column, body[:len(body) - len(body.lstrip())].expandtabs(4) + body.lstrip()) for line, column, body in group]
    bodies = [body for _line, _column, body in group if body.strip()]
    if any("\t" in body[:len(body) - len(body.lstrip())] for body in bodies):
        return blocks
    indent = min((len(body) - len(body.lstrip(" ")) for body in bodies), default=0)
    block: DocBlock | None = None
    fence = ""
    loose: DocBlock | None = None  # an open indented code block
    previous_blank, in_list = True, False
    for line, column, body in group:
        text = body[indent:] if body.strip() else ""
        stripped = text.lstrip(" ")
        if block is not None:
            if stripped.startswith(fence[0] * len(fence)) and not stripped.strip(fence[0]):
                blocks.append(block); block = None; previous_blank = False
                continue
            block.lines.append((line, column + indent, text))
            continue
        if loose is not None:
            if not text or text.startswith("    "):
                loose.lines.append((line, column + indent + 4, text[4:]))
                continue
            while loose.lines and not loose.lines[-1][2].strip(): loose.lines.pop()
            blocks.append(loose); loose = None
        opener = re.match(r"(`{3,}|~{3,})(.*)$", stripped)
        if opener and len(text) - len(stripped) <= 3:
            fence = opener.group(1)
            block = DocBlock(path, [tag for tag in re.split(r"[\s,]+", opener.group(2).strip()) if tag])
            if text != stripped: block.unsupported = "indented fence"
            continue
        if indented and text.startswith("    ") and stripped and previous_blank and not in_list:
            loose = DocBlock(path, [])
            loose.lines.append((line, column + indent + 4, text[4:]))
            continue
        if stripped and len(text) == len(stripped):
            in_list = re.match(r"(?:[-*+]|\d{1,9}[.)])(?:\s|$)", stripped) is not None
        previous_blank = not stripped
    if block is not None:  # CommonMark: an unclosed fence runs to the end of the docs, and rustdoc compiles it
        blocks.append(block)
    if loose is not None:
        while loose.lines and not loose.lines[-1][2].strip(): loose.lines.pop()
        blocks.append(loose)
    return blocks


def doc_blocks(path: str, source: str, *, indented: bool = False, expand_tabs: bool = False) -> list[DocBlock]:
    """Code blocks of `///` and `//!` comments, with each code line's file position."""
    blocks: list[DocBlock] = []
    group: list[tuple[int, int, str]] = []  # (file line, column after the marker, body)
    kind = None
    for number, line in enumerate(source.split("\n")):
        match = _DOC_LINE.match(line)
        if not match or match.group(1) != kind:
            blocks += _fenced_blocks(path, group, indented=indented, expand_tabs=expand_tabs); group = []
        kind = match.group(1) if match else None
        if match: group.append((number, match.end(1), line[match.end(1):].rstrip("\r")))
    blocks += _fenced_blocks(path, group, indented=indented, expand_tabs=expand_tabs)
    return blocks


def _snippet(block: DocBlock, crate: str, edition: str) -> tuple[str, dict[int, tuple[int, int]]] | None:
    """rustdoc's test program for one block, and snippet line -> (file line, column where its text starts)."""
    code: list[tuple[str, tuple[int, int] | None]] = []
    for line, column, text in block.lines:
        stripped = text.lstrip(" ")
        lead = len(text) - len(stripped)
        if stripped == "#" or stripped.startswith("# "):
            code.append((stripped[2:], (line, column + lead + 2)))  # a hidden line is still compiled
        elif stripped.startswith("##"):
            code.append((stripped[1:], (line, column + lead + 1)))
        else:
            code.append((text, (line, column)))
    body = "\n".join(text for text, _origin in code)
    edition_tag = next((tag for tag in block.tags if tag.startswith("edition")), None)
    if edition_tag and edition_tag != "edition" + edition:
        return None
    attributes = [row for row in code if row[0].lstrip().startswith("#![")]
    rest = [row for row in code if row not in attributes]
    lines: list[tuple[str, tuple[int, int] | None]] = [("#![allow(unused)]", None), *attributes]
    if edition == "2015" and f"extern crate {crate}" not in body:
        lines.append((f"extern crate {crate};", None))
    if "fn main" in body:
        lines.extend(rest)
    elif body.rstrip().endswith("(())"):  # rustdoc runs a block ending in `Ok::<(), E>(())` as a fallible function
        lines.extend([("fn main() { fn _inner() -> core::result::Result<(), impl core::fmt::Debug> {", None), *rest, ("} _inner().unwrap() }", None)])
    else:
        lines.extend([("fn main() {", None), *rest, ("}", None)])
    return "\n".join(text for text, _origin in lines) + "\n", {index: origin for index, (_text, origin) in enumerate(lines) if origin}


def _toml(value: Any) -> str:
    if isinstance(value, bool): return "true" if value else "false"
    if isinstance(value, (list, tuple)): return "[" + ", ".join(_toml(item) for item in value) + "]"
    if isinstance(value, dict): return "{ " + ", ".join(f"{json.dumps(key)} = {_toml(item)}" for key, item in value.items()) + " }"
    return json.dumps(str(value))


def _manifest(package: dict[str, Any]) -> str:
    """A scratch package whose dependencies are what rustdoc links a doctest against."""
    root = Path(package["manifest_path"]).resolve().parent
    tables: dict[str, list[str]] = {"[dependencies]": [f"{json.dumps(package['name'])} = {_toml({'path': slash(str(root))})}"]}
    for dependency in package.get("dependencies") or []:
        if dependency.get("kind") not in {None, "dev"}: continue
        spec: dict[str, Any] = {"package": dependency["name"]}
        if dependency.get("path"): spec["path"] = slash(dependency["path"])
        else: spec["version"] = dependency.get("req") or "*"
        if dependency.get("source") and not str(dependency["source"]).startswith("registry+"): return ""
        if dependency.get("features"): spec["features"] = dependency["features"]
        if dependency.get("uses_default_features") is False: spec["default-features"] = False
        header = f"[target.{json.dumps(dependency['target'])}.dependencies]" if dependency.get("target") else "[dependencies]"
        local = dependency.get("rename") or dependency["name"]
        if local == package["name"]: continue
        tables.setdefault(header, []).append(f"{json.dumps(local)} = {_toml(spec)}")
    edition = str(package.get("edition") or "2015")
    head = f'[package]\nname = "akasha_doctest_probe"\nversion = "0.0.0"\nedition = "{edition}"\npublish = false\n\n[workspace]\n\n'
    return head + "\n".join(header + "\n" + "\n".join(dict.fromkeys(rows)) + "\n" for header, rows in tables.items())


def _wait_quiet(provider: RustSemanticProvider, position: Position, timeout: float) -> list[dict[str, Any]] | None:
    """Two identical definition answers with no indexing in flight, or None."""
    started, previous, stable = time.monotonic(), None, 0
    while time.monotonic() - started < timeout:
        try: result = provider.definition(position)["result"]
        except Exception:  # noqa: BLE001 - a provider error is not an answer
            result = None
        busy = any(_is_indexing_token(token) for token in provider.lsp.active_progress)
        current = json.dumps(result, sort_keys=True)
        stable = stable + 1 if result and not busy and current == previous else (1 if result and not busy else 0)
        previous = current
        if stable >= 2: return result
        time.sleep(1.0)
    return None


def resolve_doctests(
    repo: Path, metadata: dict[str, Any], sources: dict[str, str], old_name: str,
    renamed: set[tuple[str, int, int]], root: set[tuple[str, int, int]], *, timeout: float = 180.0,
) -> tuple[dict[tuple[str, int, int], DoctestVerdict], str | None]:
    """Verdicts for occurrences of `old_name` in compiled doctest blocks, keyed by (path, line, code point column).

    `renamed` holds (path, line, UTF-16 column) of every location the plan
    renames; `root` the target's definitions. An occurrence is MUST_CHANGE when
    every definition rust-analyzer gives for it is renamed, DO_NOT_TOUCH when
    none is, UNKNOWN otherwise. Returns the verdicts and, when nothing could be
    resolved, why.
    """
    repo = repo.resolve()
    token = re.compile(rf"\b{re.escape(old_name)}\b")
    verdicts: dict[tuple[str, int, int], DoctestVerdict] = {}
    packages = []
    for package in metadata.get("packages") or []:
        if package.get("id") not in set(metadata.get("workspace_members") or []): continue
        if not any("lib" in target.get("kind", []) or "proc-macro" in target.get("kind", []) for target in package.get("targets") or []): continue
        base = Path(package["manifest_path"]).resolve().parent
        try: packages.append((len(base.relative_to(repo).parts), slash(str(base.relative_to(repo))), package))
        except ValueError: continue
    packages.sort(key=lambda row: -row[0])

    pending: dict[str, list[tuple[DocBlock, dict[str, Any]]]] = {}
    for path, source in sorted(sources.items()):
        if old_name not in source: continue
        owner = next((row[2] for row in packages if row[1] in {"", "."} or path == row[1] or path.startswith(row[1] + "/")), None)
        for block in doc_blocks(path, source):
            if not any(token.search(text) for _line, _column, text in block.lines): continue
            if not block.compiled:
                for line, column, text in block.lines:
                    for match in token.finditer(text):
                        character = column + match.start()
                        verdicts[(path, line, character)] = DoctestVerdict(DO_NOT_TOUCH, line, character, character,
                                                                           f"rustdoc does not compile a ```{','.join(block.tags)} block")
                continue
            if block.unsupported or owner is None or "compile_fail" in block.tags: continue
            pending.setdefault(owner["id"], []).append((block, owner))
    if not pending: return verdicts, None

    reasons = []
    for package_id, blocks in sorted(pending.items()):
        package = blocks[0][1]
        crate = next(target["name"] for target in package["targets"] if {"lib", "proc-macro"} & set(target.get("kind", []))).replace("-", "_")
        manifest = _manifest(package)
        if not manifest:
            reasons.append(f"{package['name']} has a git or alternate-registry dependency"); continue
        with tempfile.TemporaryDirectory(prefix="akasha-rust-doctest-", ignore_cleanup_errors=True) as scratch_name:
            scratch = Path(scratch_name)
            (scratch / "examples").mkdir()
            (scratch / "Cargo.toml").write_text(manifest, encoding="utf-8")
            lock = Path(metadata["workspace_root"]) / "Cargo.lock"
            if lock.is_file(): shutil.copyfile(lock, scratch / "Cargo.lock")
            (scratch / "src").mkdir()
            (scratch / "src" / "lib.rs").write_text("", encoding="utf-8")
            origins: dict[str, dict[int, tuple[int, int]]] = {}
            texts: dict[str, str] = {}
            owners: dict[str, str] = {}
            for index, (block, _package) in enumerate(blocks):
                built = _snippet(block, crate, str(package.get("edition") or "2015"))
                if built is None: continue
                name = f"examples/dt_{index:04d}.rs"
                (scratch / name).write_text(built[0], encoding="utf-8")
                texts[name], origins[name], owners[name] = built[0], built[1], block.path
            if not texts: continue
            subprocess.run(["git", "init", "-q"], cwd=scratch, capture_output=True, check=True)
            subprocess.run(["git", "add", "-A"], cwd=scratch, capture_output=True, check=True)
            provider = None
            try:
                provider = RustSemanticProvider(scratch, scratch / "target", timeout)
                occurrences = []
                for name, text in sorted(texts.items()):
                    masked = mask_rust_non_code(text)
                    lines, masked_lines = text.split("\n"), masked.split("\n")
                    for snippet_line, (file_line, column) in origins[name].items():
                        for match in token.finditer(lines[snippet_line]):
                            occurrences.append((name, snippet_line, match.start(), file_line, column,
                                                token.match(masked_lines[snippet_line], match.start()) is not None,
                                                lines[snippet_line].lstrip().startswith("//")))
                code = [row for row in occurrences if row[5]]
                ready = _wait_quiet(provider, Position(code[0][0], code[0][1], _utf16(texts[code[0][0]].split("\n")[code[0][1]], code[0][2])), timeout) if code else []
                if ready is None:
                    reasons.append("rust-analyzer did not settle on the materialized doctests"); continue
                for name, snippet_line, start, file_line, column, is_code, is_comment in occurrences:
                    path = owners[name]
                    character = column + start
                    physical = sources[path].split("\n")[file_line]
                    utf16 = _utf16(physical, character)
                    if not is_code:
                        status, detail = (DO_NOT_TOUCH, "comment inside the doctest") if is_comment else (UNKNOWN, "string or comment text inside the doctest")
                        verdicts[(path, file_line, character)] = DoctestVerdict(status, file_line, character, utf16, detail)
                        continue
                    snippet_text = texts[name].split("\n")[snippet_line]
                    try: rows = provider.definition(Position(name, snippet_line, _utf16(snippet_text, start)))["result"]
                    except Exception as error:  # noqa: BLE001
                        verdicts[(path, file_line, character)] = DoctestVerdict(UNKNOWN, file_line, character, utf16, f"definition failed: {error}")
                        continue
                    keys = set()
                    for row in rows:
                        location = uri_path(str(row.get("uri") or "")) if row.get("uri") else None
                        start_at = (row.get("range") or {}).get("start") or {}
                        try: relative = slash(str(location.resolve().relative_to(repo))) if location else None
                        except ValueError: relative = slash(str(location.resolve()))
                        keys.add((relative, start_at.get("line"), start_at.get("character")))
                    if keys and keys <= renamed:
                        status, detail = MUST_CHANGE, "rust-analyzer resolves the doctest name to a renamed definition"
                    elif keys and not keys & (renamed | root):
                        status, detail = DO_NOT_TOUCH, "rust-analyzer resolves the doctest name to another definition"
                    else:
                        status, detail = UNKNOWN, "rust-analyzer gives no definition, or a mixed one, for the doctest name"
                    verdicts[(path, file_line, character)] = DoctestVerdict(status, file_line, character, utf16, detail, tuple(json.dumps(row, sort_keys=True) for row in rows))
            except Exception as error:  # noqa: BLE001 - the provider failing leaves the sites UNKNOWN
                reasons.append(f"materialized doctests could not be analyzed: {error}")
            finally:
                if provider is not None: provider.close()
    return verdicts, "; ".join(reasons) or None


def _utf16(text: str, character: int) -> int:
    return len(text[:character].encode("utf-16-le")) // 2


_RAW_STRING = re.compile(r'[bc]?r(#*)"')
_PREFIXED_STRING = re.compile(r'[bc]"')
_CHAR = re.compile(r"b?'(?:[^'\\\n]|\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]{1,6}\}|.))'")
_ESCAPES = {"n": "\n", "r": "\r", "t": "\t", "\\": "\\", "0": "\0", "'": "'", '"': '"'}
_LIBRARY_KINDS = {"lib", "rlib", "dylib", "proc-macro"}


def _lex(text: str) -> list[tuple[str, int, int, int, int]]:
    """Comments and string literals of Rust source as (kind, start, end, content start, content end)."""
    tokens: list[tuple[str, int, int, int, int]] = []
    index, size = 0, len(text)
    while index < size:
        char = text[index]
        if text.startswith("//", index):
            end = text.find("\n", index)
            end = size if end < 0 else end
            tokens.append(("line", index, end, index + 2, end)); index = end; continue
        if text.startswith("/*", index):
            depth, cursor = 1, index + 2
            while cursor < size and depth:
                if text.startswith("/*", cursor): depth += 1; cursor += 2
                elif text.startswith("*/", cursor): depth -= 1; cursor += 2
                else: cursor += 1
            tokens.append(("block", index, cursor, index + 2, max(index + 2, cursor - 2))); index = cursor; continue
        prefix_ok = index == 0 or not (text[index - 1].isalnum() or text[index - 1] == "_")
        raw = _RAW_STRING.match(text, index) if prefix_ok else None
        if raw:
            close = '"' + raw.group(1)
            end = text.find(close, raw.end())
            end = size if end < 0 else end + len(close)
            tokens.append(("raw", index, end, raw.end(), max(raw.end(), end - len(close)))); index = end; continue
        opener = 1 if char == '"' else (2 if prefix_ok and _PREFIXED_STRING.match(text, index) else 0)
        if opener:
            cursor = index + opener
            while cursor < size and text[cursor] != '"':
                cursor += 2 if text[cursor] == "\\" else 1
            tokens.append(("str", index, min(cursor + 1, size), index + opener, min(cursor, size))); index = cursor + 1; continue
        literal = _CHAR.match(text, index) if char == "'" or (char == "b" and prefix_ok) else None
        index = literal.end() if literal else index + 1
    return tokens


def _unescape(text: str) -> str:
    out, index = [], 0
    while index < len(text):
        char = text[index]
        follow = text[index + 1] if index + 1 < len(text) else ""
        if char != "\\" or not follow:
            out.append(char); index += 1
        elif follow in _ESCAPES:
            out.append(_ESCAPES[follow]); index += 2
        elif follow == "x" and re.fullmatch(r"[0-9a-fA-F]{2}", text[index + 2:index + 4]):
            out.append(chr(int(text[index + 2:index + 4], 16))); index += 4
        elif follow == "u" and (code := re.match(r"\{([0-9a-fA-F]{1,6})\}", text[index + 2:])):
            out.append(chr(int(code.group(1), 16))); index += 2 + code.end()
        elif follow in "\r\n":  # a line continuation skips the newline and the next line's leading whitespace
            index += 1
            while index < len(text) and text[index] in " \t\r\n": index += 1
        else:
            out.append(char); index += 1
    return "".join(out)


def _block_doc_lines(body: str) -> list[str]:
    """A `/** */` or `/*! */` body as rustc beautifies it: star-only edge lines dropped, a leading `*` column removed."""
    lines = body.replace("\r\n", "\n").split("\n")
    head, lines = ([], lines[1:]) if len(lines) > 1 and not lines[0].strip("*") else (lines[:1], lines[1:])
    if lines and lines[-1] and not lines[-1].strip("*"):
        lines = lines[:-1]
    if lines and all(re.match(r"[ \t]*\*", line) for line in lines if line.strip()):
        lines = [re.sub(r"^[ \t]*\*", "", line) for line in lines]
    return head + lines


def rust_doc_blocks(repo: Path, package_root: Path, path: str, text: str) -> tuple[list[DocBlock], list[str]]:
    """Code blocks rustdoc reads from one source file in every doc form, and the doc forms whose text cannot be named.

    Covers `///`, `//!`, `/** */`, `/*! */`, `#[doc = "..."]` and `#![doc = ...]`
    (also inside `cfg_attr`), and `doc = include_str!(...)` files, with fenced and
    indented code blocks. Block line numbers locate the block; columns are not exact.
    """
    blocks = doc_blocks(path, text, indented=True, expand_tabs=True)
    gaps: list[str] = []
    tokens = _lex(text)
    masked = list(text)
    for _kind, start, end, _content_start, _content_end in tokens:
        masked[start:end] = " " * (end - start)
    skeleton = "".join(masked)
    strings = {start: (kind, content_start, content_end) for kind, start, _end, content_start, content_end in tokens if kind in {"str", "raw"}}

    def fragment(origin: str, first_line: int, lines: list[str]) -> None:
        rows = [(first_line + offset, 0, line.rstrip("\r")) for offset, line in enumerate(lines)]
        blocks.extend(_fenced_blocks(origin, rows, indented=True, expand_tabs=True))

    def literal(at: int) -> str | None:
        kind, start, end = strings.get(at, ("", 0, 0))
        return None if not kind else text[start:end] if kind == "raw" else _unescape(text[start:end])

    def closing(start: int, opener: str, closer: str) -> int:
        depth = 0
        for cursor in range(start, len(skeleton)):
            depth += (skeleton[cursor] == opener) - (skeleton[cursor] == closer)
            if depth == 0: return cursor
        return len(skeleton)

    for kind, start, end, _content_start, _content_end in tokens:
        if kind == "block" and text.startswith(("/**", "/*!"), start) and not text.startswith(("/**/", "/***"), start):
            fragment(path, text.count("\n", 0, start), _block_doc_lines(text[start + 3:max(start + 3, end - 2)]))
    pending: list[str] = []  # consecutive `doc = "..."` attributes form one doc string
    pending_line, pending_end = 0, -1
    for attribute in re.finditer(r"#\s*!?\s*\[", skeleton):
        close = closing(attribute.end() - 1, "[", "]")
        if pending and skeleton[pending_end:attribute.start()].strip():
            fragment(path, pending_line, "\n".join(pending).split("\n")); pending = []
        for doc in re.finditer(r"\bdoc\s*=(?!=)", skeleton[attribute.end():close]):
            at = attribute.end() + doc.end()
            while at < close and text[at].isspace(): at += 1  # the skeleton blanks the string that follows
            value = literal(at)
            if value is not None:
                if not pending: pending_line = text.count("\n", 0, attribute.start())
                pending.append(value); pending_end = close + 1
                continue
            include = re.compile(r"include_str\s*!\s*\(").match(skeleton, at)
            if include is None:
                gaps.append(f"{path}:{text.count(chr(10), 0, at) + 1}: a doc attribute built by a macro")
                continue
            end = closing(include.end() - 1, "(", ")")
            parts = [literal(offset) for offset in sorted(strings) if include.end() <= offset < end]
            shape = re.sub(r"\s+", "", skeleton[include.end():end])
            if shape == "" and len(parts) == 1:
                target = (repo / path).parent / str(parts[0])
            elif shape in {"concat!(env!(),)", "concat!(env!(),,)"} and parts and parts[0] == "CARGO_MANIFEST_DIR":
                target = package_root / "".join(str(part) for part in parts[1:]).lstrip("/\\")
            else:
                gaps.append(f"{path}:{text.count(chr(10), 0, at) + 1}: doc = include_str! with a computed path"); continue
            try:
                origin = slash(str(target.resolve().relative_to(repo)))
                fragment(origin, 0, target.read_text(encoding="utf-8", errors="replace").split("\n"))
            except (OSError, ValueError):
                gaps.append(f"{path}: doc = include_str! names {slash(str(target))}, which is not a readable repository file")
    if pending:
        fragment(path, pending_line, "\n".join(pending).split("\n"))
    return blocks, gaps


def _example_outcome(codes: list[str], built: bool) -> str:
    return ",".join(sorted(set(codes))) if codes else ("COMPILES" if built else "NOT_BUILT")


def compile_doctests(repo: Path, files: list[str], *, timeout: int = 7200) -> tuple[dict[str, int], list[str]]:
    """Compile every doctest block of the workspace's libraries without running any; error counts keyed for diffing.

    Each compiled block becomes an example of a scratch package outside the
    repository that depends on the library by path (as `resolve_doctests`
    builds it), and `cargo check --examples --keep-going --offline` compiles
    them. An ordinary block contributes `<doc path>|<code>|<message>` per error.
    A `compile_fail` block contributes one `<doc path>|compile_fail#<n>|<outcome>`
    key, the outcome being its error codes, COMPILES or NOT_BUILT, so a block
    that starts compiling or fails for another reason is a new key. Returns the
    counts and what could not be checked.
    """
    repo = repo.resolve()
    environment = {**os.environ, "CARGO_NET_OFFLINE": "true"}
    try:
        process = subprocess.run(["cargo", "metadata", "--format-version", "1", "--no-deps", "--offline"], cwd=repo, capture_output=True,
                                 text=True, encoding="utf-8", errors="replace", timeout=600, env=environment)
        metadata = json.loads(process.stdout)
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
        return {}, ["cargo metadata failed; the cargo check covers the manifest"]
    members = set(metadata.get("workspace_members") or [])
    roots = []
    for package in metadata.get("packages") or []:
        if package.get("id") not in members: continue
        base = Path(package["manifest_path"]).resolve().parent
        try: roots.append((slash(str(base.relative_to(repo))).strip("."), package))
        except ValueError: continue
    counts: dict[str, int] = {}
    gaps: list[str] = []
    state = Path(tempfile.gettempdir()) / "akasha-doctest-check" / hashlib.sha256(str(repo).lower().encode()).hexdigest()[:16]
    rust_files = sorted(name for name in files if name.endswith(".rs"))
    for root, package in sorted(roots, key=lambda row: row[0]):
        library = next((target for target in package.get("targets") or [] if _LIBRARY_KINDS & set(target.get("kind") or [])), None)
        if library is None or library.get("doctest") is False: continue
        package_root = Path(package["manifest_path"]).resolve().parent
        try: library_dir = slash(str(Path(library["src_path"]).resolve().parent.relative_to(repo)))
        except ValueError: continue
        prefix = "" if library_dir in {"", "."} else library_dir + "/"
        excluded = {slash(str(Path(target["src_path"]).resolve().relative_to(repo))) for target in package.get("targets") or []
                    if target is not library and Path(target["src_path"]).resolve().is_relative_to(repo)}
        fenced = [(other + "/" if other else "") for other, _ in roots if len(other) > len(root) and (not root or other.startswith(root + "/"))]
        fenced += [(root + "/" if root else "") + folder + "/" for folder in ("src/bin", "tests", "examples", "benches")]
        blocks: list[DocBlock] = []
        for path in rust_files:
            if not path.startswith(prefix) or path in excluded or any(path.startswith(folder) for folder in fenced): continue
            try: text = (repo / path).read_text(encoding="utf-8", errors="replace")
            except OSError: continue
            found, missing = rust_doc_blocks(repo, package_root, path, text)
            blocks += found; gaps += missing
        blocks = sorted((block for block in blocks if block.compiled and block.lines),
                        key=lambda block: (block.path, block.lines[0][0], block.lines[0][1]))
        if not blocks: continue
        manifest = _manifest(package)
        if not manifest:
            gaps.append(f"{package['name']} has a git or alternate-registry dependency; its doctests are not compiled"); continue
        crate = library["name"].replace("-", "_")
        default_edition = str(package.get("edition") or "2015")
        scratch = state / re.sub(r"[^A-Za-z0-9_.-]", "_", f"{package['name']}-{hashlib.sha256(package['id'].encode()).hexdigest()[:8]}")
        shutil.rmtree(scratch / "examples", ignore_errors=True)
        (scratch / "examples").mkdir(parents=True, exist_ok=True)
        (scratch / "src").mkdir(exist_ok=True)
        (scratch / "src" / "lib.rs").write_text("", encoding="utf-8")
        lock = Path(metadata.get("workspace_root") or repo) / "Cargo.lock"
        if lock.is_file(): shutil.copyfile(lock, scratch / "Cargo.lock")
        examples: dict[str, tuple[DocBlock, int | None]] = {}
        ordinals: dict[str, int] = {}
        tables = []
        for index, block in enumerate(blocks):
            edition = next((tag[len("edition"):] for tag in block.tags if re.fullmatch(r"edition\d{4}", tag)), default_edition)
            built = _snippet(block, crate, edition)
            if built is None: continue
            name = f"dt_{index:04d}"
            (scratch / "examples" / f"{name}.rs").write_text(built[0], encoding="utf-8")
            ordinal = None
            if "compile_fail" in block.tags:
                ordinal = ordinals[block.path] = ordinals.get(block.path, -1) + 1
            examples[name] = (block, ordinal)
            if edition != default_edition:
                tables.append(f'[[example]]\nname = "{name}"\npath = "examples/{name}.rs"\nedition = "{edition}"\n')
        (scratch / "Cargo.toml").write_text(manifest + "\n" + "\n".join(tables), encoding="utf-8")
        process = subprocess.run(["cargo", "check", "--examples", "--keep-going", "--offline", "--message-format=json"], cwd=scratch,
                                 capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout,
                                 env={**environment, "CARGO_TARGET_DIR": str(state / "target")})
        errors: dict[str, list[str]] = {}
        built_examples: set[str] = set()
        found_any = False
        for line in process.stdout.splitlines():
            try: row = json.loads(line)
            except json.JSONDecodeError: continue
            source = Path(str((row.get("target") or {}).get("src_path") or ""))
            example = source.stem if source.parent.name == "examples" and source.parent.parent.resolve() == scratch.resolve() else None
            if row.get("reason") == "compiler-artifact" and example:
                built_examples.add(example)
            message = row.get("message") or {}
            if row.get("reason") != "compiler-message" or message.get("level") != "error" or str(message.get("message", "")).startswith("aborting due to"):
                continue
            found_any = True
            code = (message.get("code") or {}).get("code") or ""
            if example in examples:
                block, ordinal = examples[example]
                errors.setdefault(example, []).append(code or str(message.get("message", "")))
                if ordinal is None:
                    key = f"{block.path}|{code}|{message.get('message', '')}"
                    counts[key] = counts.get(key, 0) + 1
                continue
            span = next((item for item in message.get("spans") or [] if item.get("is_primary")), {})
            file = Path(str(span.get("file_name") or source))
            try: file = Path(slash(str(file.resolve().relative_to(repo))))
            except (ValueError, OSError): pass
            key = f"{slash(str(file))}|{code}|{message.get('message', '')}"
            counts[key] = counts.get(key, 0) + 1
        for name, (block, ordinal) in examples.items():
            if ordinal is not None:
                key = f"{block.path}|compile_fail#{ordinal}|{_example_outcome(errors.get(name, []), name in built_examples)}"
                counts[key] = counts.get(key, 0) + 1
        if process.returncode and not found_any:
            reported = [line.strip() for line in process.stderr.splitlines() if line.strip().startswith("error")]
            key = f"{root + '/' if root else ''}Cargo.toml||doctest build failed: {' / '.join(reported)[-300:]}"
            counts[key] = counts.get(key, 0) + 1
    return counts, sorted(set(gaps))


__all__ = ["DocBlock", "DoctestVerdict", "compile_doctests", "doc_blocks", "resolve_doctests", "rust_doc_blocks"]
