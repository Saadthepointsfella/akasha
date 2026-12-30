"""Reorder trusted, clean Git workspaces. Refuse the whole batch on uncertainty."""
import ast
import hashlib
from urllib.parse import unquote
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

root = Path.cwd()


def git(*args):
    return subprocess.check_output(["git", *args]).decode("utf8")


def require(test, reason):
    if not test:
        raise ValueError(reason)


def position(data, offset):
    return data[:offset].count(b"\n"), len(data[:offset].split(b"\n")[-1].decode().encode("utf-16-le")) // 2


def rust_owner(function):
    """Return the immediate declared owner, never a receiver guessed from a call."""
    body = function.parent
    if body.type != "declaration_list":
        return None
    owner = body.parent
    if owner.type in ("trait_item", "mod_item"):
        ident = owner.child_by_field_name("name")
    elif owner.type == "impl_item":
        ident = owner.child_by_field_name("type")
        if ident and ident.type == "generic_type":
            ident = ident.child_by_field_name("type")
        if ident and ident.type == "scoped_type_identifier":
            ident = ident.child_by_field_name("name")
    else:
        return None
    return ident.text.decode() if ident else None


def rust(files, target, selector, order, provider=None, line_filter=None):
    import tree_sitter as ts
    import tree_sitter_rust
    from rust_native_semantic_provider_v0 import RustSemanticProvider, Position
    owner, sep, name = selector.rpartition("::")
    require(name and (not sep or (owner and ":" not in owner)),
            f"{target} expected function or Owner::function")
    parser = ts.Parser(ts.Language(tree_sitter_rust.language()))
    sites = {}
    declarations = []
    candidates = []
    for f in files:
        data = Path(f).read_bytes()
        if name.encode() not in data:
            continue
        tree = parser.parse(data)
        stack = [tree.root_node]
        while stack:
            node = stack.pop()
            stack.extend(node.named_children)
            if node.type not in ("identifier", "field_identifier") or node.text != name.encode():
                continue
            key = (f, *position(data, node.start_byte))
            context = node.parent
            decl = context.type in ("function_item", "function_signature_item") and context.child_by_field_name("name") == node
            if decl:
                args = context.child_by_field_name("parameters")
                if f == target:
                    candidates.append(key)
                    if (line_filter is None or key[1]+1 == line_filter) and (not sep or rust_owner(context) == owner):
                        declarations.append(key)
            else:
                while context.type in ("scoped_identifier", "field_expression", "generic_function"):
                    context = context.parent
                if context.type != "call_expression" or context.child_by_field_name("function").end_byte < node.end_byte:
                    # A macro, import alias or stored function may have no rename location.
                    raise ValueError(f"{f}:{key[1]+1} indirect reference")
                args = context.child_by_field_name("arguments")
            require(args and not args.has_error, f"{f}:{key[1]+1} syntax")
            sites[key] = (decl, args)
    lines = ", ".join(f"{target}:{line + 1}" for _, line, _ in candidates)
    require(len(declarations) == 1, f"{lines or target} expected one declaration for {selector}")
    anchor = declarations[0]
    params = sites[anchor][1].named_children
    require(all(p.type == "parameter" and p.child_by_field_name("pattern").type == "identifier" for p in params),
            f"{target}:{anchor[1]+1} unsupported parameters")
    names = [p.child_by_field_name("pattern").text.decode() for p in params]
    require(sorted(order) == sorted(names), f"{target}:{anchor[1]+1} expected {names}")
    os.environ.setdefault("AKASHA_RUST_ANALYZER", shutil.which("rust-analyzer") or "")
    os.environ["AKASHA_RS_ON_DEMAND"] = "1"
    borrowed = provider is not None
    provider = provider or RustSemanticProvider(root)
    edits = []
    try:
        rows = provider.rename_locations(Position(*anchor), "__akasha_resolve_only")["result"]
        members = {(r["path"], *[r["range"]["start"][x] for x in ("line", "character")]) for r in rows}
        require(anchor in members, f"{target}:{anchor[1]+1} incomplete index")
        for f, line, col in sorted(members - sites.keys()):
            raise ValueError(f"{f}:{line+1} unsupported reference")
        for key, (decl, args) in sites.items():
            f, line, col = key
            why = f"{f}:{line+1} unresolved {name}"
            if key not in members:
                if not decl:
                    defs = provider.definition(Position(*key))["result"]
                    require(len(defs) == 1 and defs[0]["range"], why)
                    start = defs[0]["range"]["start"]
                    require((defs[0]["path"], start["line"], start["character"]) not in members, why)
                continue
            values = args.named_children
            require(len(values) == len(names), why)
            for old, dest in zip(values, order):
                new = values[names.index(dest)]
                if old.text != new.text:
                    edits.append((f, old.start_byte, old.end_byte, new.text))
    finally:
        if not borrowed:
            provider.lsp.close()
    return edits


class Pyright:
    """Synchronous LSP client for static definition and inferred type queries."""
    def __init__(self):
        self.proc = subprocess.Popen([shutil.which("pyright-langserver") or "pyright-langserver", "--stdio"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.serial = 0
        self.opened = set()
        self.ask("initialize", {"rootUri": root.as_uri(), "processId": None, "capabilities": {}})
        self.send({"method": "initialized", "params": {}})

    def send(self, msg):
        data = json.dumps({"jsonrpc": "2.0", **msg}).encode()
        self.proc.stdin.write(f"Content-Length: {len(data)}\r\n\r\n".encode() + data)
        self.proc.stdin.flush()

    def ask(self, method, params):
        self.serial += 1
        self.send({"method": method, "params": params, "id": self.serial})
        while True:
            size = None
            while True:
                line = self.proc.stdout.readline()
                require(line, "Pyright closed")
                if not line.strip():
                    break
                if line.lower().startswith(b"content-length:"):
                    size = int(line.split(b":")[1])
            msg = json.loads(self.proc.stdout.read(size))
            if "method" in msg:
                if "id" in msg:
                    self.send({"id": msg["id"], "result": None})
            elif msg.get("id") == self.serial:
                require("result" in msg, str(msg.get("error")))
                return msg["result"]

    def query(self, kind, f, data, offset):
        if f not in self.opened:
            self.send({"method": "textDocument/didOpen", "params": {"textDocument": {
                "uri": (root / f).as_uri(), "version": 1, "languageId": "python", "text": data.decode()}}})
            self.opened.add(f)
        line, char = position(data, offset)
        return self.ask("textDocument/" + kind, {"textDocument": {"uri": (root / f).as_uri()},
                                               "position": {"line": line, "character": char}})


def python_plan(files, target, name, order, server=None, line_filter=None):
    functions = (ast.FunctionDef, ast.AsyncFunctionDef)
    defs = [n for n in ast.walk(ast.parse(Path(target).read_bytes())) if isinstance(n, functions) and n.name == name]
    defs = [d for d in defs if line_filter is None or d.lineno == line_filter]
    require(len(defs) == 1, f"{target} expected one definition")
    decl = defs[0]
    params = decl.args.args
    require(not decl.decorator_list and not (params and params[0].arg in ("self", "cls")),
            f"{target}:{decl.lineno} decorated or virtual call")
    count = len(order)
    names = [a.arg for a in params[:count]]
    require(sorted(order) == sorted(names) and not decl.args.posonlyargs, f"{target}:{decl.lineno} expected {names}")
    perm = [names.index(x) for x in order]
    edits = []
    borrowed = server is not None
    server = server or Pyright()
    unresolved = []
    try:
        for f in files:
            data = Path(f).read_bytes()
            if name.encode() not in data:
                continue
            offsets = [0]
            for line in data.splitlines(keepends=True):
                offsets.append(offsets[-1] + len(line))

            def span(n):
                return offsets[n.lineno-1]+n.col_offset, offsets[n.end_lineno-1]+n.end_col_offset

            def swap(nodes):
                for i, j in enumerate(perm):
                    a, b = span(nodes[i])
                    c, d = span(nodes[j])
                    if data[a:b] != data[c:d]:
                        edits.append((f, a, b, data[c:d]))

            if f == target and names != order:
                require(len(decl.args.args)-len(decl.args.defaults) >= count + len(decl.args.args)-len(params),
                        f"{target}:{decl.lineno} defaults require review")
                swap(params)
            tree = ast.parse(data)
            direct = {n.func for n in ast.walk(tree) if isinstance(n, ast.Call)}
            for node in ast.walk(tree):
                if isinstance(node, ast.alias) and (node.name == name or node.asname == name) and node.asname:
                    raise ValueError(f"{f}:{node.lineno} renamed import")
                if isinstance(node, functions) and node.name == name:
                    require(f == target and node.lineno == decl.lineno and node in tree.body,
                            f"{f}:{node.lineno} multiple or nested definitions")
                if ((isinstance(node, ast.Name) and node.id == name) or
                    (isinstance(node, ast.Attribute) and node.attr == name)):
                    require(node in direct, f"{f}:{node.lineno} indirect reference or reassignment")
                if isinstance(node, ast.Constant) and node.value == name:
                    raise ValueError(f"{f}:{node.lineno} possible dynamic reference")
            for call in ast.walk(tree):
                if not isinstance(call, ast.Call):
                    continue
                fn = call.func
                if getattr(fn, "attr", getattr(fn, "id", None)) != name:
                    continue
                why = f"{f}:{call.lineno} unresolved {name}"
                rows = server.query("definition", f, data, span(fn)[1]-len(name.encode()))
                if not rows:
                    unresolved.append(why)
                    continue
                matches = [r for r in rows if os.path.normcase(unquote(r["uri"])) == os.path.normcase(unquote((root / target).as_uri()))
                           and r["range"]["start"]["line"] == decl.lineno-1]
                require(len(matches) == len(rows) == 1, why)
                require(not any(k.arg is None for k in call.keywords), why)
                if not call.args:
                    require(set(names) <= {k.arg for k in call.keywords}, why)
                    continue
                require(len(call.args) >= count and not any(isinstance(a, ast.Starred) for a in call.args), why)
                if names == order:
                    # Already-migrated declaration. Only reverse a pair if its
                    # inferred static types distinguish the two slots.
                    require(count == 2, why)
                    def kind(node):
                        if isinstance(node, ast.Constant) and isinstance(node.value, str):
                            return "str"
                        if isinstance(node, ast.List):
                            return "list"
                        if isinstance(node, ast.Name):
                            hover = server.query("hover", f, data, span(node)[0])
                            desc = str(hover)
                            for ty in ("list", "str"):
                                if ": " + ty + "[" in desc or ": " + ty + "\\n" in desc:
                                    return ty
                        return None
                    expected = []
                    for p in params[:2]:
                        ann = ast.unparse(p.annotation) if p.annotation else ""
                        expected.append({"str": "str", "Optional[str]": "str", "list": "list",
                                         "List": "list", "Iterable": "list", "Sequence": "list"}.get(
                                             ann if ann == "Optional[str]" else ann.split("[")[0]))
                    actual = [kind(n) for n in call.args[:2]]
                    require(None not in expected + actual and len(set(expected)) == 2, why)
                    if actual == expected:
                        continue
                    require(actual == expected[::-1], why)
                    perm = [1, 0]
                swap(call.args)
    finally:
        if not borrowed:
            server.proc.kill()
            server.proc.wait()
    require(not unresolved, "\n".join(unresolved))
    return edits


def snapshot():
    # Include project configuration and new unignored sources, even if they were
    # outside the analyzer's edit set. Never follow links into another tree.
    paths = git("ls-files", "--cached", "--others", "--exclude-standard", "-z").split("\0")
    result = {}
    for f in filter(None, paths):
        p = Path(f)
        if p.is_symlink():
            result[f] = ("link", os.readlink(p))
        elif p.is_file():
            result[f] = hashlib.sha256(p.read_bytes()).hexdigest()
    return result


def unchanged(expected):
    current = snapshot()
    for f in sorted(current.keys() | expected.keys()):
        require(current.get(f) == expected.get(f), f"{f} changed during reorder")


def main(target, name, names, planner=None, expected=None):
    order = [s.strip() for s in names.split(",")]
    require(len(set(order)) == len(order) and len(order) >= 2, "expected distinct parameter names")
    require(not git("rev-parse", "--show-prefix").strip(), "run at the Git root")
    require(not git("status", "--porcelain", "--untracked-files=no"), "tracked changes present")
    target = Path(target).resolve().relative_to(root).as_posix()
    ext = Path(target).suffix
    require(ext in (".rs", ".py", ".ts", ".tsx"), "unsupported language")
    globs = ["*.ts", "*.tsx"] if ext.startswith(".t") else ["*" + ext]
    files = git("ls-files", "-z", "--", *globs).rstrip("\0").split("\0")
    require(not git("ls-files", "--others", "--exclude-standard", "--", *globs), "untracked source files")
    require(target in files and all(Path(f).resolve() == root / f for f in files), "untracked or linked source")
    if expected is not None:
        unchanged(expected)
    if planner:
        edits = planner(files, target, name, order)
    elif ext == ".rs":
        edits = rust(files, target, name, order)
    elif ext == ".py":
        edits = python_plan(files, target, name, order)
    else:
        data = subprocess.check_output(["node", str(Path(__file__).with_name("akasha_reorder_ts_v1.cjs"))],
                                       input=json.dumps([files, target, name, order]).encode())
        edits = [(f, a, b, value.encode()) for f, a, b, value in json.loads(data)]
    before, after, limits = {}, {}, {}
    for f, a, b, replacement in sorted(edits, reverse=True):
        require(f in files, "external edit")
        if f not in before:
            before[f] = after[f] = Path(f).read_bytes()
            limits[f] = len(before[f])
        require(0 <= a < b <= limits[f], f"{f}:{before[f][:a].count(bytes([10]))+1} overlapping edits")
        after[f] = after[f][:a] + replacement + after[f][b:]
        limits[f] = a
    if ext == ".py":
        for f, data in after.items():
            compile(data, f, "exec")
    require(not git("status", "--porcelain", "--untracked-files=no"), "workspace changed during resolution")
    if expected is not None:
        unchanged(expected)
        expected.update({f: hashlib.sha256(data).hexdigest() for f, data in after.items()})
    written = []
    try:
        for f, data in after.items():
            require(Path(f).read_bytes() == before[f], f"{f} changed concurrently")
            written.append(f)
            Path(f).write_bytes(data)
    except BaseException:
        for f in written:
            if Path(f).read_bytes() == after[f]:
                Path(f).write_bytes(before[f])
        raise
    return sorted(after), len(edits)


if __name__ == "__main__":
    try:
        from akasha_change_command import change
        change(sys.argv[1:])
    except Exception as error:
        print("NEEDS_YOU", str(error)[:1000])
        sys.exit(2)
