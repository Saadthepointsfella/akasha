"""File discovery, checked completion for reorder."""
from pathlib import Path
import ast
import datetime
import hashlib
import tempfile
import uuid
import json
import os
import shlex
import subprocess
import sys

import akasha_reorder_v1 as engine

def typescript(request):
    script = Path(__file__).with_name("akasha_reorder_ts_v1.cjs")
    data = subprocess.check_output(["node", str(script)], input=json.dumps(request).encode())
    reply = json.loads(data)
    if isinstance(reply, dict) and "error" in reply:
        raise ValueError(reply["error"])
    return reply



def discover(selector):
    owner, sep, name = selector.rpartition("::")
    if not name or (sep and (not owner or ":" in owner)):
        raise ValueError("expected function or Owner::function")
    files = [p for p in engine.git("ls-files", "-z", "--", "*.py", "*.rs", "*.ts", "*.tsx").split("\0")
             if p and Path(p).resolve() == Path.cwd() / p]
    ts_files = []
    parser = None
    for path in files:
        if sep and not path.endswith(".rs"):
            continue
        data = Path(path).read_bytes()
        if name.encode() not in data:
            continue
        if path.endswith(".py"):
            try:
                tree = ast.parse(data)
            except SyntaxError as e:
                raise ValueError(f"{path}:{e.lineno} cannot parse") from e
            for node in ast.walk(tree):
                if isinstance(node,(ast.FunctionDef,ast.AsyncFunctionDef)) and node.name == name:
                    yield path,node.lineno,name
        elif path.endswith(".rs"):
            if parser is None:
                import tree_sitter as ts
                import tree_sitter_rust
                parser = ts.Parser(ts.Language(tree_sitter_rust.language()))
            nodes = [parser.parse(data).root_node]
            while nodes:
                item = nodes.pop()
                nodes.extend(item.named_children)
                if item.type not in ("function_item","function_signature_item"):
                    continue
                ident = item.child_by_field_name("name")
                if ident and ident.text == name.encode():
                    actual = engine.rust_owner(item)
                    if not sep or actual == owner:
                        yield path,ident.start_point.row+1,selector
        else:
            ts_files.append(path)
    if ts_files:
        yield from typescript([ts_files, None, name])


def select(args):
    selector, names = args[-2:]
    if len(args)==3:
        file = args[0]
        path, _, number = file.rpartition(":")
        if number.isdecimal() and path:
            return path,selector,names,int(number)
        return file,selector,names,None
    matches = sorted(discover(selector))
    if not matches:
        raise ValueError(f"no tracked declaration for {selector}")
    if len(matches)>1:
        commands = []
        for f,n,s in matches:
            argv = ["akasha","change","reorder",f"{f}:{n}",s,names]
            commands.append(subprocess.list2cmdline(argv) if os.name=="nt" else shlex.join(argv))
        raise ValueError("multiple declarations\n"+"\n".join(commands))
    path,line,_ = matches[0]
    return path,selector,names,line


CHECK_TIMEOUT = 600


def _command(target, paths):
    ext = Path(target).suffix
    if ext == ".py":
        return [sys.executable, "-I", "-c",
                "import pathlib,sys\nfor f in sys.argv[1:]: compile(pathlib.Path(f).read_bytes(), f, 'exec')",
                *paths]
    if ext == ".rs":
        return ["cargo", "check", "--workspace", "--tests", "--offline", "--message-format=short"]
    return ["node", os.environ["AKASHA_TSC"], "--noEmit", "--strict", "--moduleResolution", "nodenext", "--module", "nodenext",
            "--target", "es2022", "--allowImportingTsExtensions", "--skipLibCheck",
            *["./"+f for f in paths]]


def _save_proof(record):
    target = os.getenv("CARGO_TARGET_DIR")
    base = Path.home()
    if target and Path(target).is_absolute():
        candidate = Path(target).resolve()
        if candidate.is_dir() and candidate != Path.cwd() and Path.cwd() not in candidate.parents:
            base = candidate
    folder = base / ".akasha" / "checks"
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = folder / (uuid.uuid4().hex + ".json")
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=folder, delete=False) as stream:
        temp = Path(stream.name)
        json.dump(record, stream, indent=2)
        stream.flush()
        os.fsync(stream.fileno())
    temp.replace(path)
    return path


def _hashes(paths):
    return {f: hashlib.sha256(Path(f).read_bytes()).hexdigest() for f in paths}


def _now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def check(target, paths):
    files = list(paths) or [target]
    cmd = _command(target, files)
    record = dict(command=cmd, cwd=str(Path.cwd()), sha256=_hashes(files),
                  started=_now(), exitCode=None, timeoutSeconds=CHECK_TIMEOUT)
    try:
        result = subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, timeout=CHECK_TIMEOUT)
        record.update(status="passed" if result.returncode == 0 else "failed", exitCode=result.returncode)
        stdout, stderr = result.stdout, result.stderr
    except subprocess.TimeoutExpired as exc:
        record.update(status="timeout")
        stdout, stderr = exc.stdout or b"", exc.stderr or b""
    except OSError as exc:
        record.update(status="unavailable")
        stdout, stderr = b"", str(exc).encode()
    record.update(ended=_now(), stdout=stdout.decode(errors="replace"), stderr=stderr.decode(errors="replace"))
    try:
        if record["sha256"] != _hashes(files):
            record.update(status="files_changed")
    except OSError as exc:
        record.update(status="files_changed", fileError=str(exc))
    proof = _save_proof(record)
    if record["status"] != "passed":
        # Never relay compiler text as a CLI status line.
        raise ValueError(f"check {record['status']}, inspect {proof}")
    label = "Python compile" if Path(target).suffix == ".py" else ("tsc" if cmd[0] == "node" else cmd[0])
    return label, proof


def change(args):
    if len(args) not in (2,3):
        raise ValueError("expected [file] function and comma-separated order")
    # Project load and compiler time cannot be known before starting.
    print("still running, wait once with yield_time_ms 300000",flush=True)
    expected = engine.snapshot()
    target,name,names,line = select(args)
    places = None

    def resolve(files,path,selector,order):
        nonlocal places
        if path.endswith(".rs"):
            return engine.rust(files, path, selector, order, None, line)
        if path.endswith(".py"):
            return engine.python_plan(files, path, selector, order, None, line)
        result = typescript([files, path, selector, order, line])
        places = result["places"]
        return [(f, a, b, text.encode()) for f, a, b, text in result["edits"]]

    paths, count = engine.main(target, name, names, resolve, expected)
    engine.unchanged(expected)
    compiler, proof = check(target, paths)
    engine.unchanged(expected)
    summary = f"{places} places" if places is not None else f"{count} argument replacements"
    print(f"DONE {summary} in {len(paths)} files, {compiler} passed. Proof {proof}")


if __name__ == "__main__":
    try:
        change(sys.argv[1:])
    except Exception as error:
        print("NEEDS_YOU", str(error))
        sys.exit(2)
