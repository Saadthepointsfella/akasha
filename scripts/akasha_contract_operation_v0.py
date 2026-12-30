from __future__ import annotations

"""Deterministic CHANGE_CONTRACT_OR_SIGNATURE engine v0.

This is deliberately a bounded contract compiler, not a general codemod DSL.
Language providers contribute evidence; repository syntax creates the independent
contract-family and call candidate universes.  Every executable consequence is
compiled through raw-recipe.v1.
"""

import ast
import hashlib
import json
import os
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

from akasha_candidate_universe_v0 import make_universe, reconcile_program_boundary
from akasha_repository_path_v1 import included_source
from akasha_patch_plan_v0 import repository_identity
from akasha_raw_recipe_v0 import RawRecipeRefusal, compile_raw_recipe, preflight_raw_recipes
from contract_type_annotation_v1 import compare_annotations, render_annotation
from python_call_binding_v1 import classify_python_calls


SCHEMA_VERSION = "akasha.contract_execution_pack.v0"
OPERATION = "CHANGE_CONTRACT_OR_SIGNATURE"
DELTA_KINDS = {
    "INSERT_PARAMETER", "REMOVE_PARAMETER", "REORDER_PARAMETERS",
    "CHANGE_PARAMETER_TYPE", "CHANGE_RETURN_TYPE",
}
ROLES = {
    "ROOT_DECLARATION", "CONTRACT_DECLARATION", "IMPLEMENTATION", "OVERRIDE",
    "CALL_SITE", "SEMANTIC_NO_TEXT", "POSITIVE_DNT", "UNKNOWN",
}
STATES = {
    "NEEDS_CONTRACT_CHANGE", "NEEDS_CALL_ADAPTATION", "ALREADY_COMPLIANT",
    "SEMANTIC_NO_TEXT", "UNKNOWN_CONTRACT_STATE", "NOT_TARGET_CONTRACT",
}
EXTENSIONS = {"rust": {".rs"}, "typescript": {".ts", ".tsx"}, "python": {".py"}}


class ContractRefusal(RuntimeError):
    def __init__(self, code: str, detail: str) -> None:
        super().__init__(f"{code}: {detail}")
        self.code = code
        self.detail = detail


def _digest(value: Any) -> str:
    def stable(item: Any) -> Any:
        if isinstance(item, dict):
            return {key: stable(row) for key, row in item.items() if key not in {"wallMs", "preflightWallMs"}}
        if isinstance(item, list): return [stable(row) for row in item]
        return item
    raw = json.dumps(stable(value), ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest().upper()


def _rel(path: Path, root: Path) -> str:
    return path.relative_to(root).as_posix()


def _source_files(root: Path, language: str) -> list[Path]:
    extensions = EXTENSIONS[language]
    ignored = {".git", ".akasha", "node_modules", "target", "dist", "build", "__pycache__", ".venv", "venv"}
    return sorted(
        (path for path in root.rglob("*") if path.is_file() and path.suffix in extensions and included_source(root, path, ignored)),
        key=lambda path: _rel(path, root),
    )


def _typescript_provider(repo: Path, target: dict[str, Any]) -> dict[str, Any]:
    if not target.get("path"): return {}
    script = Path(__file__).with_name("typescript_contract_semantic_provider_v0.mjs")
    argv = [
        "node", str(script), "--repo", str(repo), "--file", str(target["path"]),
        "--name", str(target["canonicalSymbol"]).split(".")[-1].split("::")[-1],
    ]
    if target.get("container"): argv.extend(["--container", str(target["container"])])
    process = subprocess.run(argv, cwd=repo, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180)
    if process.returncode: return {}
    try: return json.loads(process.stdout)
    except json.JSONDecodeError: return {}


def _typescript_provider_members(spans: list[dict[str, Any]], sites: list[Site], source_by_path: dict[str, str]) -> set[str]:
    members: set[str] = set()
    for site in sites:
        if site.kind == "call":
            # A reference inside the arguments does not identify the callee.
            name_at = _call_name_offset(site, source_by_path[site.path])
            claimed = any(str(row.get("path")) == site.path and int(row.get("start") or -1) == name_at for row in spans)
        else:
            claimed = any(str(row.get("path")) == site.path and site.start <= int(row.get("start") or -1) < site.end for row in spans)
        if claimed: members.add(site.candidate_id)
    return members


def _call_name_offset(site: Site, text: str) -> int | None:
    """Offset of the callee name token: the identifier immediately before the call's "("."""
    if site.params_start is None: return None
    cursor = site.params_start - 1
    while cursor > site.start and text[cursor - 1].isspace(): cursor -= 1
    start = cursor - len(site.name)
    return start if start >= site.start and text[start:cursor] == site.name else None


def _rust_reference_members(repo: Path, intent: dict[str, Any], root: Site, calls: list[Site], source_by_path: dict[str, str]) -> set[str]:
    """Call sites rust-analyzer lists as references of the target definition."""
    if not calls: return set()
    text = source_by_path[root.path]
    # The root span is the declaration header the census parsed; its own `fn name` is the anchor.
    match = re.compile(r"\bfn\s+(" + re.escape(root.name) + r")\b").search(text, root.start, root.end)
    if match is None: return set()

    def lsp_position(source: str, offset: int) -> tuple[int, int]:
        line = source.count("\n", 0, offset)
        prefix = source[source.rfind("\n", 0, offset) + 1:offset]
        return line, len(prefix.encode("utf-16-le")) // 2

    details = intent.get("operationDetails") or {}
    line, character = lsp_position(text, match.start(1))
    provider = None
    try:
        from rust_native_semantic_provider_v0 import Position, RustSemanticProvider
        provider = RustSemanticProvider(repo, Path(details["targetDir"]).resolve() if details.get("targetDir") else None, float(details.get("readinessTimeoutSeconds") or 120.0))
        position = Position(root.path, line, character)
        provider.ensure_position_ready(position)
        references = provider.find_references(position, include_declaration=False)["result"]
    except Exception:
        return set()
    finally:
        if provider is not None: provider.close()
    keys = {(str(row.get("path")), int(row["range"]["start"]["line"]), int(row["range"]["start"]["character"])) for row in references if row.get("range")}
    members: set[str] = set()
    for site in calls:
        name_at = _call_name_offset(site, source_by_path[site.path])
        if name_at is not None and (site.path, *lsp_position(source_by_path[site.path], name_at)) in keys:
            members.add(site.candidate_id)
    return members


def _typescript_declaration_from_span(path: str, text: str, name_start: int, container_hint: str | None = None, kind_hint: str | None = None) -> Site | None:
    masked = _mask_c_like(text)
    open_at = masked.find("(", name_start)
    if open_at < 0 or open_at - name_start > 100: return None
    close_at = _matching(masked, open_at)
    if close_at is None: return None
    container, container_kind = _owner(_container_ranges(text, "typescript"), name_start)
    if not container and container_hint:
        container = container_hint
        container_kind = "interface" if kind_hint == "MethodSignature" else "class"
    if not container: return None
    line_start = masked.rfind("\n", 0, name_start) + 1
    tail = masked[close_at + 1:]
    if container_kind == "interface":
        newline = tail.find("\n")
        if newline < 0: newline = len(tail)
        terminal_at, has_body, site_end = close_at + 1 + newline, False, close_at + 1 + newline
    else:
        terminal = re.search(r"[;{]", tail)
        if terminal is None: return None
        terminal_at = close_at + 1 + terminal.start()
        has_body, site_end = masked[terminal_at] == "{", terminal_at + 1
    name = text[name_start:open_at].strip()
    return Site(path, line_start, site_end, text[line_start:site_end], name, "declaration", container, open_at + 1, close_at, close_at + 1, terminal_at, has_body, container_kind)


def _mask_c_like(text: str) -> str:
    """Mask comments and string contents while preserving offsets/delimiters."""
    chars = list(text)
    i = 0
    state = "code"
    quote = ""
    while i < len(chars):
        if state == "code":
            if text.startswith("//", i):
                chars[i] = chars[i + 1] = " "; i += 2; state = "line"; continue
            if text.startswith("/*", i):
                chars[i] = chars[i + 1] = " "; i += 2; state = "block"; continue
            if chars[i] in ('"', "'", "`"):
                quote = chars[i]; i += 1; state = "string"; continue
        elif state == "line":
            if chars[i] == "\n": state = "code"
            else: chars[i] = " "
        elif state == "block":
            if text.startswith("*/", i):
                chars[i] = chars[i + 1] = " "; i += 2; state = "code"; continue
            if chars[i] != "\n": chars[i] = " "
        else:
            if chars[i] == "\\" and i + 1 < len(chars):
                chars[i] = " "; chars[i + 1] = " "; i += 2; continue
            if chars[i] == quote: state = "code"
            elif chars[i] != "\n": chars[i] = " "
        i += 1
    return "".join(chars)


_RUST_RAW_STRING = re.compile(r'(?<![A-Za-z0-9_])(?:b|c)?r(#*)"')
_RUST_CHAR = re.compile(r"""'(?:[^'\\\n]|\\(?:[nrt\\0'"]|x[0-9A-Fa-f]{2}|u\{[0-9A-Fa-f_]{1,6}\}))'""")


def _mask_rust(text: str) -> str:
    """Rust lexical masking with offsets and newlines preserved.

    A quote that does not open a complete char literal is a lifetime or label
    (`'static`, `'outer:`) and stays code; block comments nest; raw strings end
    only at their own hash fence.
    """
    chars = list(text)
    def blank(start: int, end: int) -> None:
        for at in range(start, end):
            if chars[at] != "\n": chars[at] = " "
    i, size = 0, len(text)
    while i < size:
        if text.startswith("//", i):
            end = text.find("\n", i)
            end = size if end < 0 else end
            blank(i, end); i = end; continue
        if text.startswith("/*", i):
            depth, j = 1, i + 2
            while j < size and depth:
                if text.startswith("/*", j): depth += 1; j += 2
                elif text.startswith("*/", j): depth -= 1; j += 2
                else: j += 1
            blank(i, j); i = j; continue
        raw = _RUST_RAW_STRING.match(text, i)
        if raw:
            fence = '"' + raw.group(1)
            end = text.find(fence, raw.end())
            end = size if end < 0 else end + len(fence)
            blank(raw.end(), max(raw.end(), end - len(fence))); i = end; continue
        if text[i] == '"':
            j = i + 1
            while j < size and text[j] != '"':
                j += 2 if text[j] == "\\" else 1
            blank(i + 1, min(j, size)); i = j + 1; continue
        if text[i] == "'":
            literal = _RUST_CHAR.match(text, i)
            if literal:
                blank(i + 1, literal.end() - 1); i = literal.end(); continue
        i += 1
    return "".join(chars)


def _mask_source(text: str, language: str) -> str:
    return _mask_rust(text) if language == "rust" else _mask_c_like(text)


# TypeScript syntax only: `const name = (...) => ...` and `const name =
# function (...) {...}` declarations, read from the TypeScript parser's own
# nodes and tokens. No type checking, no repository code, no name heuristics.
_TS_VARIABLE_FUNCTIONS = r"""const fs=require('node:fs');
const ts=require(require.resolve('typescript',{paths:[process.argv[1]]}));
const files=JSON.parse(fs.readFileSync(0,'utf8')),out={};
for(const [rel,text] of Object.entries(files)){
  const tsx=/\.tsx$/.test(rel);
  const sf=ts.createSourceFile(tsx?'a.tsx':'a.ts',text,ts.ScriptTarget.Latest,true,tsx?ts.ScriptKind.TSX:ts.ScriptKind.TS);
  if(sf.parseDiagnostics.length){out[rel]=null;continue;}
  const wide=/[\uD800-\uDFFF]/.test(text),cp=(o)=>wide?[...text.slice(0,o)].length:o;
  const rows=[];
  const visit=(node)=>{
    const init=ts.isVariableDeclaration(node)?node.initializer:undefined;
    const statement=ts.isVariableDeclaration(node)?node.parent.parent:undefined;
    const declared=statement&&ts.canHaveModifiers(statement)&&(ts.getModifiers(statement)??[]).some(m=>m.kind===ts.SyntaxKind.DeclareKeyword);
    if(init&&ts.isIdentifier(node.name)&&!node.type&&!declared&&(node.parent.flags&ts.NodeFlags.Const)&&
       (ts.isArrowFunction(init)||ts.isFunctionExpression(init))){
      const kids=init.getChildren(sf);
      const open=kids.find(c=>c.kind===ts.SyntaxKind.OpenParenToken),close=kids.find(c=>c.kind===ts.SyntaxKind.CloseParenToken);
      const arrow=ts.isArrowFunction(init)?init.equalsGreaterThanToken:null;
      const terminal=arrow?arrow.getStart(sf):init.body.getStart(sf);
      if(open&&close)rows.push({name:node.name.text,nameStart:cp(node.name.getStart(sf)),open:cp(open.getStart(sf)),
        close:cp(close.getStart(sf)),terminal:cp(terminal),end:cp(arrow?arrow.getEnd():terminal+1),hasBody:ts.isBlock(init.body)});
    }
    ts.forEachChild(node,visit);
  };
  visit(sf);out[rel]=rows;
}
process.stdout.write(JSON.stringify(out));"""


def _typescript_variable_functions(sources: dict[str, str]) -> dict[str, list[Site]]:
    """Parser-reported const function declarations per file; empty when unavailable."""
    if not sources: return {}
    try:
        process = subprocess.run(
            [os.environ.get("AKASHA_NODE_PATH", "node"), "-e", _TS_VARIABLE_FUNCTIONS, str(Path(__file__).resolve().parent)],
            input=json.dumps(sources), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300,
            **({"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}))
        parsed = json.loads(process.stdout) if process.returncode == 0 else {}
    except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError):
        parsed = {}
    result: dict[str, list[Site]] = {}
    for path, text in sources.items():
        rows = []
        for row in parsed.get(path) or []:
            start = text.rfind("\n", 0, int(row["nameStart"])) + 1
            open_at, close_at, terminal_at, end = (int(row[key]) for key in ("open", "close", "terminal", "end"))
            rows.append(Site(path, start, end, text[start:end], str(row["name"]), "declaration", None,
                             open_at + 1, close_at, close_at + 1, terminal_at, bool(row["hasBody"]), None))
        result[path] = rows
    return result


def _matching(text: str, start: int, opener: str = "(", closer: str = ")") -> int | None:
    depth = 0
    # C-like callers pass their already-masked buffer. Re-masking the entire
    # file for every declaration/call turns repository census into O(n^2).
    masked = text
    for i in range(start, len(masked)):
        char = masked[i]
        if char == opener: depth += 1
        elif char == closer:
            depth -= 1
            if depth == 0: return i
    return None


def _split_top_level(value: str) -> list[str]:
    rows: list[str] = []
    start = 0
    stack: list[str] = []
    pairs = {")": "(", "]": "[", "}": "{", ">": "<"}
    quote: str | None = None
    escaped = False
    for i, char in enumerate(value):
        if quote:
            if escaped: escaped = False
            elif char == "\\": escaped = True
            elif char == quote: quote = None
            continue
        if char in ('"', "'", "`"): quote = char; continue
        if char in "([{<": stack.append(char)
        elif char in ")]}>" and stack and stack[-1] == pairs[char]: stack.pop()
        elif char == "," and not stack:
            rows.append(value[start:i].strip()); start = i + 1
    tail = value[start:].strip()
    if tail or value.strip(): rows.append(tail)
    return rows


def _name_of_parameter(value: str, language: str) -> str:
    item = value.strip()
    if language == "rust":
        item = re.sub(r"^(?:&\s*(?:mut\s+)?self|mut\s+self|self)\s*$", "self", item)
        return item.split(":", 1)[0].replace("mut ", "").strip()
    if language == "typescript":
        return re.sub(r"[?!]$", "", item.split(":", 1)[0].split("=", 1)[0].strip())
    return item.split(":", 1)[0].split("=", 1)[0].lstrip("*").strip()


def _explicit_parameters(items: list[str], language: str) -> tuple[list[str], list[str]]:
    if language == "rust" and items and _name_of_parameter(items[0], language) == "self": return [items[0]], items[1:]
    if language == "python" and items and _name_of_parameter(items[0], language) in {"self", "cls"}: return [items[0]], items[1:]
    return [], items


def _format_parameter(language: str, parameter: dict[str, Any]) -> str:
    name = str(parameter["name"])
    type_name = parameter.get("type")
    return name if not type_name else f"{name}: {type_name}"


def _line_col(text: str, offset: int) -> tuple[int, int]:
    line = text.count("\n", 0, offset)
    start = text.rfind("\n", 0, offset) + 1
    return line, offset - start


@dataclass(frozen=True)
class Site:
    path: str
    start: int
    end: int
    text: str
    name: str
    kind: str
    container: str | None = None
    params_start: int | None = None
    params_end: int | None = None
    return_start: int | None = None
    return_end: int | None = None
    has_body: bool = True
    qualifier: str | None = None

    @property
    def candidate_id(self) -> str:
        return "CONTRACT-" + hashlib.sha256(f"{self.kind}:{self.path}:{self.start}:{self.end}".encode()).hexdigest()[:20].upper()


def _container_ranges(text: str, language: str) -> list[tuple[int, int, str, str]]:
    masked = _mask_source(text, language)
    patterns = []
    if language == "rust": patterns = [r"\btrait\s+(\w+)[^{]*\{", r"\bimpl(?:\s*<[^>{}]*>)?\s+([^\{]+?)\s*\{"]
    elif language == "typescript": patterns = [r"\b(interface|class|abstract\s+class)\s+(\w+)[^{]*\{"]
    rows: list[tuple[int, int, str, str]] = []
    for pattern in patterns:
        for match in re.finditer(pattern, masked):
            open_at = masked.find("{", match.start(), match.end())
            close_at = _matching(masked, open_at, "{", "}")
            if close_at is None: continue
            if language == "rust":
                head = match.group(0); raw = match.group(1).strip()
                if head.lstrip().startswith("trait"): name, kind = raw, "trait"
                else:
                    family = re.search(r"\b([A-Za-z_]\w*)\s+for\s+([A-Za-z_]\w*)", raw)
                    name = family.group(1) if family else raw.split()[-1]
                    kind = "impl"
            else:
                kind, name = match.group(1), match.group(2)
            rows.append((open_at + 1, close_at, name, kind))
    return rows


def _owner(containers: list[tuple[int, int, str, str]], offset: int) -> tuple[str | None, str | None]:
    matches = [(end - start, name, kind) for start, end, name, kind in containers if start <= offset < end]
    return (None, None) if not matches else sorted(matches)[0][1:]


def _discover_c_declarations(path: str, text: str, language: str) -> list[Site]:
    masked = _mask_source(text, language)
    containers = _container_ranges(text, language)
    if language == "rust":
        pattern = re.compile(r"(?m)(?:^|(?<=[{};]))[ \t]*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)(?:\s*<[^>{};()]*>)?\s*\(")
    else:
        pattern = re.compile(r"(?m)^[ \t]*(?:(?:export|declare|default|public|private|protected|static|async|abstract|override|readonly)\s+)*(?:(?:function)\s+)?([A-Za-z_$][\w$]*)\s*(?:<[^>{};()]*>)?\s*\(")
    rows: list[Site] = []
    blocked_names = {"if", "for", "while", "switch", "catch", "return", "new", "super", "constructor"}
    for match in pattern.finditer(masked):
        name = match.group(1)
        if name in blocked_names: continue
        # The pattern ends at the parameter list's own "(". The first "(" of
        # the match can belong to a visibility such as pub(crate).
        open_at = match.end() - 1
        close_at = _matching(masked, open_at)
        if close_at is None: continue
        container, container_kind = _owner(containers, match.start())
        if language == "typescript" and "function" not in match.group(0) and container is None:
            # Top-level declarations in bounded V0 use the function keyword.
            # A bare call statement must remain in the call universe.
            continue
        if language == "typescript" and "function" not in match.group(0):
            suffix = masked[close_at + 1:close_at + 80]
            if not re.match(r"\s*(?::[^=;{]+)?\s*\{", suffix) and not (
                container_kind == "interface" and re.match(r"\s*:[^\n;{]+(?:;|\n)", suffix)
            ):
                continue
        tail = masked[close_at + 1:]
        if language == "typescript" and container_kind == "interface":
            # A newline is not a TypeScript type boundary (e.g. number\n| string).
            # Include the entire bounded member up to punctuation. If a
            # semicolonless following member is included, the complete grammar
            # refuses rather than classifying a truncated prefix as compliant.
            terminal = re.search(r"[;}]", tail)
            if terminal is None: continue
            terminal_at = close_at + 1 + terminal.start()
            return_start, return_end, has_body = close_at + 1, terminal_at, False
            site_end = terminal_at + (1 if terminal_at < len(masked) and masked[terminal_at] == ";" else 0)
        else:
            terminal = re.search(r"[;{]", tail)
            if terminal is None: continue
            terminal_at = close_at + 1 + terminal.start()
            return_start, return_end = close_at + 1, terminal_at
            has_body = masked[terminal_at] == "{"
            site_end = terminal_at + 1
        rows.append(Site(path, match.start(), site_end, text[match.start():site_end], name, "declaration", container, open_at + 1, close_at, return_start, return_end, has_body, container_kind))
    return rows


def _discover_python_declarations(path: str, text: str) -> list[Site]:
    try: tree = ast.parse(text)
    except SyntaxError: return []
    line_starts = [0]
    for match in re.finditer("\n", text): line_starts.append(match.end())
    rows: list[Site] = []
    parents: dict[ast.AST, ast.AST] = {}
    for parent in ast.walk(tree):
        for child in ast.iter_child_nodes(parent): parents[child] = parent
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)): continue
        # AST columns are UTF-8 byte offsets. The suite may start on the same
        # line as `def` (e.g. a Protocol method ending in `: ...`). Its line
        # start is not the header boundary and previously made open_at == -1.
        def source_offset(line: int, byte_column: int) -> int:
            beginning = line_starts[line - 1]
            physical = text[beginning:text.find('\n', beginning) if '\n' in text[beginning:] else len(text)]
            return beginning + len(physical.encode('utf-8')[:byte_column].decode('utf-8'))
        start = source_offset(node.lineno, node.col_offset)
        body_start = source_offset(node.body[0].lineno, node.body[0].col_offset) if node.body else len(text)
        open_at = text.find("(", start, body_start)
        close_at = _matching(text, open_at)
        if close_at is None: continue
        header_end = text.find(":", close_at + 1, body_start)
        if header_end < 0: continue
        parent = parents.get(node)
        container = parent.name if isinstance(parent, ast.ClassDef) else None
        rows.append(Site(path, start, header_end + 1, text[start:header_end + 1], node.name, "declaration", container, open_at + 1, close_at, close_at + 1, header_end, True, "class" if container else None))
    return sorted(rows, key=lambda row: row.start)


def _discover_declarations(path: str, text: str, language: str, variable_functions: list[Site] | None = None) -> list[Site]:
    if language == "python": return _discover_python_declarations(path, text)
    rows = _discover_c_declarations(path, text, language)
    if language == "typescript":
        parsed = _typescript_variable_functions({path: text}).get(path, []) if variable_functions is None else variable_functions
        opens = {row.params_start for row in rows}
        rows = sorted([*rows, *(row for row in parsed if row.params_start not in opens)], key=lambda row: row.start)
    return rows


def _aliases(text: str, target_name: str, language: str) -> set[str]:
    aliases = {target_name}
    if language == "python":
        try: tree = ast.parse(text)
        except SyntaxError: return aliases
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                for row in node.names:
                    if row.name == target_name: aliases.add(row.asname or row.name)
    elif language == "typescript":
        for match in re.finditer(r"\bimport\s*\{([^}]*)\}", _mask_c_like(text)):
            for item in match.group(1).split(","):
                bits = re.split(r"\s+as\s+", item.strip())
                if bits and bits[0] == target_name: aliases.add(bits[-1])
    else:
        for match in re.finditer(r"\buse\s+[^;]*\b" + re.escape(target_name) + r"\s+as\s+(\w+)\s*;", _mask_rust(text)):
            aliases.add(match.group(1))
    return aliases


def _discover_calls(path: str, text: str, language: str, target_name: str, declarations: list[Site]) -> list[Site]:
    masked = _mask_source(text, language) if language != "python" else text
    aliases = _aliases(text, target_name, language)
    declaration_opens = {int(row.params_start or -1) - 1 for row in declarations}
    rows: list[Site] = []
    pattern = re.compile(r"(?:(?P<qual>[A-Za-z_$][\w$]*(?:(?:::|\.)[A-Za-z_$][\w$]*)*)\s*(?:::|\.))?(?P<name>[A-Za-z_$][\w$]*)\s*\(")
    for match in pattern.finditer(masked):
        name = match.group("name")
        if name not in aliases: continue
        open_at = masked.find("(", match.start(), match.end())
        if open_at in declaration_opens: continue
        close_at = _matching(masked, open_at)
        if close_at is None: continue
        rows.append(Site(path, match.start(), close_at + 1, text[match.start():close_at + 1], name, "call", None, open_at + 1, close_at, qualifier=match.group("qual")))
    if language == "python":
        risk_patterns = [
            r"\b(?:getattr|setattr)\s*\([^\n]*?[\"']" + re.escape(target_name) + r"[\"']",
            r"\b[A-Za-z_]\w*\." + re.escape(target_name) + r"\s*=",
            r"=\s*" + re.escape(target_name) + r"\b",
            r"\b[A-Za-z_]\w*\s*\([^\n)]*\b" + re.escape(target_name) + r"\b[^)]*\)",
            r"\b(?:importlib\.)?import_module\s*\(",
            r"\bclass\s+\w+\s*\([^)]*metaclass\s*=",
        ]
        for pattern_text in risk_patterns:
          for match in re.finditer(pattern_text, text):
            end = text.find(")", match.end())
            finish = end + 1 if end >= 0 and end - match.start() < 500 else match.end()
            rows.append(Site(path, match.start(), finish, text[match.start():finish], target_name, "dynamic", qualifier="python_dynamic_identity"))
    return rows


def _target_root(declarations: list[Site], target: dict[str, Any], source_by_path: dict[str, str]) -> Site:
    path = str(target.get("path") or "")
    name = str(target["canonicalSymbol"]).split("::")[-1].split(".")[-1]
    possible = [row for row in declarations if row.name == name and (not path or row.path == path)]
    if target.get("container") is not None:
        owned = [row for row in possible if row.container == target.get("container")]
        if owned: possible = owned
    if target.get("line") is not None:
        possible = [row for row in possible if _line_col(source_by_path[row.path], row.start)[0] == target["line"]]
    if len(possible) != 1:
        raise ContractRefusal("CONTRACT_ROOT_AMBIGUOUS" if possible else "CONTRACT_ROOT_NOT_FOUND", f"{path}:{name}:{len(possible)}")
    return possible[0]


def _family_related(site: Site, root: Site, target: dict[str, Any], language: str, source_by_path: dict[str, str]) -> tuple[bool, str]:
    if site.candidate_id == root.candidate_id: return True, "canonical target path/name/container"
    target_container = str(target.get("container") or root.container or "")
    if not target_container: return False, "same terminal name at a different free-function coordinate"
    if site.container == target_container: return True, "same owned contract container"
    text = source_by_path[site.path]
    if language == "rust" and site.container and site.qualifier == "impl":
        owner_slice = text[max(0, site.start - 500):site.start]
        if re.search(r"\bimpl(?:\s*<[^>]*>)?\s+" + re.escape(target_container) + r"\s+for\s+", owner_slice):
            return True, "trait implementation relationship from repository syntax"
    if language == "typescript" and site.container:
        head = re.search(r"\b(?:class|interface|abstract\s+class)\s+" + re.escape(site.container) + r"[^\{]*", text)
        if head and re.search(r"\b(?:implements|extends)\s+[^\{]*\b" + re.escape(target_container) + r"\b", head.group(0)):
            return True, "implements/extends relationship from TypeScript syntax"
    if language == "python" and site.container:
        if re.search(r"\bclass\s+" + re.escape(site.container) + r"\s*\([^)]*\b" + re.escape(target_container) + r"\b", text):
            return True, "ABC/Protocol inheritance relationship from Python syntax"
    return False, "same terminal name owned by unrelated contract/type"


def _call_membership(site: Site, provider_member: bool, binding: tuple[str, str] | None = None) -> tuple[str, str]:
    """A call is MUST_CHANGE only when its binding is proven to be the target.

    Python bindings come from scope resolution over the parsed source; TypeScript
    and Rust bindings come from the semantic provider's references. A matching
    name or qualifier text is never proof on its own.
    """
    if site.kind == "dynamic": return "UNKNOWN", "dynamic callable identity boundary intersects target name"
    if binding is not None:
        status, evidence = binding
        if provider_member and status == "DO_NOT_TOUCH":
            return "UNKNOWN", "semantic provider claim contradicts scope resolution: " + evidence
        if provider_member and status == "UNKNOWN":
            return "MUST_CHANGE", "primary semantic provider identifies target caller"
        return status, evidence
    if provider_member: return "MUST_CHANGE", "primary semantic provider identifies target caller"
    return "UNKNOWN", "no semantic evidence binds this same-name call to the target"


def validate_contract_intent(intent: dict[str, Any], observed_identity: dict[str, Any]) -> None:
    if intent.get("operation") != OPERATION: raise ContractRefusal("CONTRACT_OPERATION_INVALID", str(intent.get("operation")))
    if intent.get("language") not in EXTENSIONS: raise ContractRefusal("CONTRACT_LANGUAGE_UNSUPPORTED", str(intent.get("language")))
    target = intent.get("target")
    if not isinstance(target, dict) or not target.get("canonicalSymbol"): raise ContractRefusal("CONTRACT_TARGET_DESCRIPTOR_REQUIRED", "target.canonicalSymbol")
    delta = intent.get("delta") or {}
    if delta.get("kind") not in DELTA_KINDS: raise ContractRefusal("UNSUPPORTED_CONTRACT_DELTA", str(delta.get("kind")))
    expected = intent.get("expectedRepositoryIdentity") or {}
    if expected.get("commit") != observed_identity.get("commit") or expected.get("tree") != observed_identity.get("tree"):
        raise ContractRefusal("CONTRACT_EXPECTED_REPOSITORY_IDENTITY_MISMATCH", str(target.get("canonicalSymbol")))
    adaptation = intent.get("callerAdaptation")
    needs = delta.get("kind") in {"INSERT_PARAMETER", "REMOVE_PARAMETER", "REORDER_PARAMETERS"}
    if needs and not isinstance(adaptation, dict): raise ContractRefusal("CALL_ADAPTATION_POLICY_REQUIRED", str(delta.get("kind")))
    expected_kind = {"INSERT_PARAMETER": "INSERT_ARGUMENT", "REMOVE_PARAMETER": "REMOVE_ARGUMENT", "REORDER_PARAMETERS": "REORDER_ARGUMENTS"}.get(delta.get("kind"))
    if needs and adaptation.get("kind") != expected_kind: raise ContractRefusal("CALL_ADAPTATION_POLICY_MISMATCH", f"{expected_kind}/{adaptation.get('kind')}")
    if delta.get("kind") == "REMOVE_PARAMETER" and not str(adaptation.get("expectedExpression") or ""):
        raise ContractRefusal("CALL_ADAPTATION_PREIMAGE_REQUIRED", "REMOVE_ARGUMENT.expectedExpression")
    if delta.get("kind") == "REORDER_PARAMETERS" and (not adaptation.get("beforeExpressions") or not adaptation.get("afterExpressions")):
        raise ContractRefusal("CALL_ADAPTATION_PREIMAGE_REQUIRED", "REORDER_ARGUMENTS.beforeExpressions/afterExpressions")


def _replace_parameter_type(value: str, language: str, new_type: str) -> str | None:
    if ":" not in value: return None
    left, right = value.split(":", 1)
    suffix = ""
    if language in {"typescript", "python"}:
        _old, suffix = _parameter_annotation(right)
        if _old is None: return None
    return f"{left.rstrip()}: {new_type}{suffix}"


def _parameter_annotation(value: str) -> tuple[str | None, str]:
    """Separate a default only outside literals, comments and type brackets."""
    quote = None
    escaped = False
    stack = []
    i = 0
    while i < len(value):
        char = value[i]
        if quote:
            if escaped: escaped = False
            elif char == '\\': escaped = True
            elif char == quote: quote = None
        elif value.startswith('/*', i):
            end = value.find('*/', i + 2)
            if end < 0: return None, ''
            i = end + 2; continue
        elif value.startswith('//', i) or char == '#':
            end = value.find('\n', i)
            if end < 0: break
            i = end + 1; continue
        elif char in ('"', "'", '`'): quote = char
        elif char in '([<{': stack.append(char)
        elif char in ')]>}':
            if stack: stack.pop()
        elif char == '=' and not stack and not value.startswith('=>', i):
            return value[:i], ' ' + value[i:]
        i += 1
    return (None, '') if quote else (value, '')


def _transform_declaration(site: Site, source: str, language: str, delta: dict[str, Any]) -> tuple[str, str, str]:
    assert site.params_start is not None and site.params_end is not None
    all_items = _split_top_level(source[site.params_start:site.params_end])
    receiver, items = _explicit_parameters(all_items, language)
    names = [_name_of_parameter(item, language) for item in items]
    kind = str(delta["kind"])
    changed = list(items)
    if kind == "INSERT_PARAMETER":
        parameter, pos = delta["parameter"], int(delta["parameter"]["position"])
        if pos > len(items): return source[site.start:site.end], "UNKNOWN_CONTRACT_STATE", "insert position exceeds supported arity"
        if str(parameter["name"]) in names: return source[site.start:site.end], "ALREADY_COMPLIANT", "inserted parameter name already present"
        changed.insert(pos, _format_parameter(language, parameter))
    elif kind == "REMOVE_PARAMETER":
        pos = int(delta["position"])
        if str(delta["expectedName"]) not in names: return source[site.start:site.end], "ALREADY_COMPLIANT", "removed parameter absent"
        if pos >= len(items) or names[pos] != delta["expectedName"]: return source[site.start:site.end], "UNKNOWN_CONTRACT_STATE", "remove precondition name/position mismatch"
        changed.pop(pos)
    elif kind == "REORDER_PARAMETERS":
        before, after, order = list(delta["beforeNames"]), list(delta["afterNames"]), list(delta["order"])
        if names == after: return source[site.start:site.end], "ALREADY_COMPLIANT", "parameter order already compliant"
        if names != before or sorted(order) != list(range(len(items))): return source[site.start:site.end], "UNKNOWN_CONTRACT_STATE", "reorder precondition does not match declaration"
        changed = [items[index] for index in order]
        if [_name_of_parameter(item, language) for item in changed] != after: return source[site.start:site.end], "UNKNOWN_CONTRACT_STATE", "reorder result does not match afterNames"
    elif kind == "CHANGE_PARAMETER_TYPE":
        pos = int(delta["position"])
        if pos >= len(items): return source[site.start:site.end], "UNKNOWN_CONTRACT_STATE", "type-change position exceeds arity"
        updated = _replace_parameter_type(items[pos], language, str(delta["newType"]))
        if updated is None: return source[site.start:site.end], "UNKNOWN_CONTRACT_STATE", "parameter lacks a bounded type annotation"
        # Whole-string whitespace deletion would conflate literal types such as
        # Literal['a b'] and Literal['ab']. Defaults are preserved separately.
        old_type = items[pos].split(":", 1)[1]
        if language in {"typescript", "python"}: old_type, _ = _parameter_annotation(old_type)
        comparison = compare_annotations(old_type, str(delta["newType"]), language)
        if comparison == 'ANNOTATION_COMPARISON_UNKNOWN': return source[site.start:site.end], "UNKNOWN_CONTRACT_STATE", "complete parameter annotation comparison unavailable"
        if comparison == 'EXACT_ANNOTATION_MATCH': return source[site.start:site.end], "ALREADY_COMPLIANT", "parameter type already compliant"
        changed[pos] = _replace_parameter_type(items[pos], language, render_annotation(str(delta["newType"]), language))
    else:
        assert site.return_start is not None and site.return_end is not None
        old = source[site.return_start:site.return_end]
        new_type = str(delta["newType"])
        prefix = ":" if language == "typescript" else "->"
        annotation = old.strip()
        if not annotation.startswith(prefix): return source[site.start:site.end], "UNKNOWN_CONTRACT_STATE", "explicit return annotation unavailable"
        comparison = compare_annotations(annotation[len(prefix):], new_type, language)
        if comparison == 'ANNOTATION_COMPARISON_UNKNOWN': return source[site.start:site.end], "UNKNOWN_CONTRACT_STATE", "complete return annotation comparison unavailable"
        if comparison == 'EXACT_ANNOTATION_MATCH': return source[site.start:site.end], "ALREADY_COMPLIANT", "return type already compliant"
        rendered = render_annotation(new_type, language)
        if language == "rust": replacement = f" -> {rendered} "
        elif language == "typescript": replacement = f": {rendered} "
        else: replacement = f" -> {rendered}"
        return source[site.start:site.return_start] + replacement + source[site.return_end:site.end], "NEEDS_CONTRACT_CHANGE", "bounded return-type replacement"
    replacement_params = ", ".join([*receiver, *changed])
    result = source[site.start:site.params_start] + replacement_params + source[site.params_end:site.end]
    return result, "NEEDS_CONTRACT_CHANGE", "bounded declaration parameter transformation"


def _transform_call(site: Site, source: str, adaptation: dict[str, Any] | None, delta: dict[str, Any]) -> tuple[str, str, str]:
    if delta["kind"] in {"CHANGE_PARAMETER_TYPE", "CHANGE_RETURN_TYPE"}:
        return source[site.start:site.end], "SEMANTIC_NO_TEXT", "contract participant requires no call text change"
    assert site.params_start is not None and site.params_end is not None and adaptation is not None
    args = _split_top_level(source[site.params_start:site.params_end])
    if any(arg.startswith("...") or arg.startswith("*") for arg in args):
        return source[site.start:site.end], "UNKNOWN_CONTRACT_STATE", "spread/*args call adaptation is not structurally bounded"
    changed = list(args)
    kind = adaptation["kind"]
    if kind == "INSERT_ARGUMENT":
        pos, expression = int(adaptation["position"]), str(adaptation["expression"])
        if pos < len(args) and re.sub(r"\s+", "", args[pos]) == re.sub(r"\s+", "", expression):
            return source[site.start:site.end], "ALREADY_COMPLIANT", "inserted argument already present"
        if pos > len(args): return source[site.start:site.end], "UNKNOWN_CONTRACT_STATE", "insert argument position exceeds arity"
        changed.insert(pos, expression)
    elif kind == "REMOVE_ARGUMENT":
        pos = int(adaptation["position"]); expected = adaptation.get("expectedExpression")
        if expected is not None and all(re.sub(r"\s+", "", arg) != re.sub(r"\s+", "", str(expected)) for arg in args):
            return source[site.start:site.end], "ALREADY_COMPLIANT", "removed argument absent"
        if pos >= len(args): return source[site.start:site.end], "ALREADY_COMPLIANT", "removed argument position absent"
        if expected is not None and re.sub(r"\s+", "", args[pos]) != re.sub(r"\s+", "", str(expected)):
            return source[site.start:site.end], "UNKNOWN_CONTRACT_STATE", "remove argument preimage mismatch"
        changed.pop(pos)
    else:
        order = list(adaptation["order"]); before = adaptation.get("beforeExpressions"); after = adaptation.get("afterExpressions")
        compact = lambda rows: [re.sub(r"\s+", "", str(row)) for row in rows]
        if after and compact(args) == compact(after): return source[site.start:site.end], "ALREADY_COMPLIANT", "argument order already compliant"
        if before and compact(args) != compact(before): return source[site.start:site.end], "UNKNOWN_CONTRACT_STATE", "reorder call precondition mismatch"
        if sorted(order) != list(range(len(args))): return source[site.start:site.end], "UNKNOWN_CONTRACT_STATE", "reorder argument arity mismatch"
        changed = [args[index] for index in order]
    replacement_args = ", ".join(changed)
    return source[site.start:site.params_start] + replacement_args + source[site.params_end:site.end], "NEEDS_CALL_ADAPTATION", "bounded caller-adaptation policy"


def _role_for_declaration(site: Site, root: Site, language: str) -> str:
    if site.candidate_id == root.candidate_id: return "ROOT_DECLARATION"
    if site.qualifier in {"trait", "interface", "abstract class"}: return "CONTRACT_DECLARATION"
    if site.qualifier in {"impl", "class"}: return "IMPLEMENTATION"
    return "OVERRIDE"


def _candidate(site: Site, *, status: str, role: str, state: str, evidence: str, provider_disagreement: bool = False) -> dict[str, Any]:
    line, character = 0, 0
    row = {
        "candidateId": site.candidate_id,
        "path": site.path,
        "span": {"kind": "NORMALIZED_TEXT_OFFSET", "start": site.start, "end": site.end},
        "status": status,
        "role": role,
        "operationState": state,
        "semanticEvidence": [{"kind": "repository_syntax", "detail": evidence}] if status != "DO_NOT_TOUCH" else [],
        "negativeEvidence": [{"kind": "positive_non_membership", "detail": evidence}] if status == "DO_NOT_TOUCH" else [],
        "ownershipEvidence": [{"kind": "source_coordinate", "path": site.path, "line": line, "character": character}],
        "providerDisagreement": provider_disagreement,
        "textualEditRequired": state in {"NEEDS_CONTRACT_CHANGE", "NEEDS_CALL_ADAPTATION"},
        "recipeId": None,
    }
    if status == "UNKNOWN": row["unknownReason"] = evidence
    return row


def _universe_rows(
    root_path: Path,
    intent: dict[str, Any],
    *,
    provider_positives: set[str],
    provider_omissions: set[str],
) -> tuple[Site, dict[str, str], list[tuple[Site, dict[str, Any], str]], list[tuple[Site, dict[str, Any], str]], dict[str, Any]]:
    language = str(intent["language"])
    target = dict(intent["target"])
    target_name = str(target["canonicalSymbol"]).split("::")[-1].split(".")[-1]
    source_by_path: dict[str, str] = {}
    declarations: list[Site] = []
    calls: list[Site] = []
    for path in _source_files(root_path, language):
        source_by_path[_rel(path, root_path)] = path.read_text(encoding="utf-8-sig")
    # One parser pass. A file without the target's spelling cannot declare it.
    variable_functions = _typescript_variable_functions(
        {rel: text for rel, text in source_by_path.items() if target_name in text}) if language == "typescript" else {}
    for rel, text in source_by_path.items():
        found = _discover_declarations(rel, text, language, variable_functions.get(rel, []))
        declarations.extend(found)
        calls.extend(_discover_calls(rel, text, language, target_name, found))
    named = [row for row in declarations if row.name == target_name]
    root = _target_root(named, target, source_by_path)
    provider, loaded = "akasha_contract_syntax_census", list(source_by_path)
    if language == "typescript":
        payload = _typescript_provider(root_path, target)
        provider, loaded = "typescript-language-service", list(payload.get("loadedFiles") or [])
        provider_spans = list(payload.get("spans") or [])
        for span in provider_spans:
            if span.get("kind") not in {"DEFINITION", "IMPLEMENTATION"}: continue
            path = str(span.get("path"))
            start = int(span.get("start") or -1)
            if path not in source_by_path or any(row.path == path and row.start <= start < row.end for row in named): continue
            recovered = _typescript_declaration_from_span(path, source_by_path[path], start, span.get("container"), span.get("declarationKind"))
            if recovered and recovered.name == target_name:
                declarations.append(recovered); named.append(recovered)
        declaration_ranges = {(row.path, int(row.params_start or -1) - 1) for row in named}
        calls = [row for row in calls if (row.path, int(row.params_start or -1) - 1) not in declaration_ranges]
        provider_positives.update(_typescript_provider_members(provider_spans, [*named, *calls], source_by_path))
    family_rows: list[tuple[Site, dict[str, Any], str]] = []
    for site in named:
        related, evidence = _family_related(site, root, target, language, source_by_path)
        if site.candidate_id in provider_positives and site.candidate_id not in provider_omissions:
            related, evidence = True, "TypeScript Language Service definition/implementation identity"
        if related:
            source = source_by_path[site.path]
            unsafe_decorator = False
            if language == "python":
                line_start = source.rfind("\n", 0, site.start) + 1
                cursor = line_start
                decorator_names: list[str] = []
                while cursor > 0:
                    prior_end = cursor - 1
                    prior_start = source.rfind("\n", 0, prior_end) + 1
                    line = source[prior_start:prior_end].strip()
                    if not line.startswith("@"): break
                    decorator_names.append(line[1:].split("(", 1)[0].split(".")[-1])
                    cursor = prior_start
                unsafe_decorator = any(name not in {"staticmethod", "classmethod", "abstractmethod", "overload"} for name in decorator_names)
            if unsafe_decorator:
                replacement, state, state_evidence = source[site.start:site.end], "UNKNOWN_CONTRACT_STATE", "decorator may replace callable identity"
            else:
                replacement, state, state_evidence = _transform_declaration(site, source, language, dict(intent["delta"]))
            status = "UNKNOWN" if state == "UNKNOWN_CONTRACT_STATE" else "MUST_CHANGE"
            role = "UNKNOWN" if status == "UNKNOWN" else _role_for_declaration(site, root, language)
            candidate = _candidate(site, status=status, role=role, state=state, evidence=state_evidence)
            candidate["_replacement"] = replacement
        else:
            candidate = _candidate(site, status="DO_NOT_TOUCH", role="POSITIVE_DNT", state="NOT_TARGET_CONTRACT", evidence=evidence)
        family_rows.append((site, candidate, evidence))
    bindings: dict[str, tuple[str, str]] = {}
    if language == "python":
        def coordinate(site: Site) -> tuple[str, int]: return site.path, site.start
        changed = {coordinate(site) for site, candidate, _e in family_rows if candidate["status"] == "MUST_CHANGE"}
        unresolved = {coordinate(site) for site, candidate, _e in family_rows if candidate["status"] == "UNKNOWN"}
        bindings = classify_python_calls(
            root_path, source_by_path,
            [(site.candidate_id, site.path, site.name, site.start, int(site.params_start) - 1) for site in calls if site.kind == "call" and site.params_start is not None],
            changed, unresolved,
        )
    elif language == "rust":
        provider_positives.update(_rust_reference_members(root_path, intent, root, [site for site in calls if site.kind == "call"], source_by_path))
    call_rows: list[tuple[Site, dict[str, Any], str]] = []
    for site in calls:
        provider_claim = site.candidate_id in provider_positives and site.candidate_id not in provider_omissions
        status, evidence = _call_membership(site, provider_claim, bindings.get(site.candidate_id) if language == "python" and site.kind == "call" else None)
        if site.candidate_id in provider_omissions and status != "MUST_CHANGE":
            status, evidence = "UNKNOWN", "primary provider omitted a repository-census candidate whose identity is not independently provable"
        disagreement = site.candidate_id in provider_omissions and status == "MUST_CHANGE"
        if status == "MUST_CHANGE":
            replacement, state, state_evidence = _transform_call(site, source_by_path[site.path], intent.get("callerAdaptation"), dict(intent["delta"]))
            if state == "UNKNOWN_CONTRACT_STATE": status = "UNKNOWN"
            candidate = _candidate(site, status=status, role="CALL_SITE" if status == "MUST_CHANGE" else "UNKNOWN", state=state, evidence=state_evidence, provider_disagreement=disagreement)
            candidate["_replacement"] = replacement
        elif status == "DO_NOT_TOUCH":
            candidate = _candidate(site, status=status, role="POSITIVE_DNT", state="NOT_TARGET_CONTRACT", evidence=evidence)
        else:
            candidate = _candidate(site, status=status, role="UNKNOWN", state="UNKNOWN_CONTRACT_STATE", evidence=evidence)
        call_rows.append((site, candidate, evidence))
    boundary = reconcile_program_boundary(repo=root_path, language=language, provider=provider, loaded_files=loaded, needles=[target_name])
    return root, source_by_path, family_rows, call_rows, boundary


def _public_rows(rows: Iterable[tuple[Site, dict[str, Any], str]]) -> list[dict[str, Any]]:
    return [{key: value for key, value in candidate.items() if not key.startswith("_")} for _site, candidate, _evidence in rows]


def build_contract_product_pack(
    repo: str | Path,
    intent: dict[str, Any],
    validation_plan: dict[str, Any],
    *,
    provider_positives: Iterable[str] = (),
    provider_omissions: Iterable[str] = (),
) -> dict[str, Any]:
    root_path = Path(repo).resolve()
    identity = repository_identity(root_path)
    validate_contract_intent(intent, identity)
    target = dict(intent["target"])
    target_id = str(target["canonicalSymbol"])
    root, sources, family_tuples, call_tuples, boundary = _universe_rows(
        root_path, intent,
        provider_positives=set(provider_positives),
        provider_omissions=set(provider_omissions),
    )
    family = make_universe(
        universe_id="CONTRACT-FAMILY-" + _digest({"target": target, "identity": identity})[:20],
        operation_family=OPERATION,
        target_semantic_id=target_id,
        builder="akasha_contract_family_universe_v0",
        candidates=_public_rows(family_tuples),
        candidate_sources=["repository declaration census", "container inheritance/trait relationships", "semantic provider evidence"],
        boundary=boundary,
    )
    calls = make_universe(
        universe_id="CONTRACT-CALLS-" + _digest({"target": target, "identity": identity})[:20],
        operation_family=OPERATION,
        target_semantic_id=target_id,
        builder="akasha_contract_call_universe_v0",
        candidates=_public_rows(call_tuples) or [_candidate(root, status="MUST_CHANGE", role="SEMANTIC_NO_TEXT", state="SEMANTIC_NO_TEXT", evidence="empty caller universe represented explicitly")],
        candidate_sources=["repository same-terminal call census", "import/alias census", "primary provider reconciliation"],
        boundary=boundary,
    )
    all_tuples = [*family_tuples, *call_tuples]
    combined = make_universe(
        universe_id="CONTRACT-COMBINED-" + _digest({"family": family["universeSha256"], "calls": calls["universeSha256"]})[:20],
        operation_family=OPERATION,
        target_semantic_id=target_id,
        builder="akasha_contract_operation_v0",
        candidates=_public_rows(all_tuples),
        candidate_sources=["contractFamilyUniverse", "callUniverse"],
        boundary=boundary,
    )
    raw: list[dict[str, Any]] = []
    for index, (site, candidate, _evidence) in enumerate(all_tuples):
        if candidate["status"] != "MUST_CHANGE" or not candidate.get("textualEditRequired"): continue
        replacement = str(candidate["_replacement"])
        preimage = sources[site.path][site.start:site.end]
        try:
            recipe = compile_raw_recipe(
                root_path,
                recipe_id=f"CONTRACT-{index:04d}",
                operation=OPERATION,
                candidate_id=site.candidate_id,
                path=site.path,
                coordinate={"kind": "NORMALIZED_TEXT_OFFSET", "start": site.start, "end": site.end},
                preimage=preimage,
                replacement=replacement,
                semantic_evidence=[{"kind": "source_coordinate", "path": site.path, "span": [site.start, site.end]}, {"kind": "contract_state", "state": candidate["operationState"]}],
                preview={"role": candidate["role"], "operationState": candidate["operationState"]},
            )
        except RawRecipeRefusal as error:
            raise ContractRefusal(error.code, error.detail) from error
        raw.append(recipe)
        candidate["recipeId"] = recipe["recipeId"]
    # Rebuild combined after recipe identities are known.
    combined = make_universe(
        universe_id=combined["universeId"],
        operation_family=OPERATION,
        target_semantic_id=target_id,
        builder="akasha_contract_operation_v0",
        candidates=_public_rows(all_tuples),
        candidate_sources=["contractFamilyUniverse", "callUniverse"],
        boundary=boundary,
    )
    # Zero edits still traverse the same preflight contract. A hand-written READY
    # stub lacks the checked/ready counters required by the execution gate.
    readiness = preflight_raw_recipes(root_path, raw).readiness
    states = {state: 0 for state in STATES}
    for row in combined["candidates"]: states[str(row["operationState"])] += 1
    operation_state = {
        "state": "NO_OP_ALREADY_COMPLIANT" if not raw and combined["accounting"]["unknown"] == 0 else "CONTRACT_CHANGES_REQUIRED",
        "counts": states,
        "contractParticipants": len(family_tuples),
        "callCandidates": len(call_tuples),
        "rawRecipes": len(raw),
    }
    pack: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "operationFamily": OPERATION,
        "language": intent["language"],
        "target": target,
        "delta": intent["delta"],
        "callerAdaptation": intent.get("callerAdaptation"),
        "repositoryIdentity": identity,
        "contractFamilyUniverse": family,
        "callUniverse": calls,
        "candidateUniverse": combined,
        "nodes": [{"candidateId": row["candidateId"], "status": row["status"]} for row in combined["candidates"]],
        "summary": {"reconciliation": {"sumMatchesUniverse": True}, "operationState": operation_state},
        "operationState": operation_state,
        "rawRecipes": raw,
        "validation": {"commands": [row["argv"] for row in validation_plan.get("steps") or []], "rollbackOnFailure": True},
        "validationPlan": validation_plan,
        "executionReadiness": readiness,
    }
    pack["packSha256"] = _digest(pack)
    return pack


__all__ = [
    "ContractRefusal", "DELTA_KINDS", "ROLES", "SCHEMA_VERSION", "STATES",
    "build_contract_product_pack", "validate_contract_intent",
]
