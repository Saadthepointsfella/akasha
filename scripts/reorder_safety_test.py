"""Run with pyright-langserver on PATH, tree-sitter and tree-sitter-rust installed."""
import os
from pathlib import Path
import shutil
import subprocess as sp
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ENV = {**os.environ, "AKASHA_TSC": str(HERE.parent / "node_modules/typescript/bin/tsc")}
assert shutil.which("pyright-langserver") and Path(ENV["AKASHA_TSC"]).exists()
import tree_sitter_rust

cases = {
    "ts": ("export function f(a:number,b:number){return a-b}\n", {
        "list": "const fs = [f]; fs[0](1,2)",
        "callback": "[1,2].map(f)",
        "wrapper": "const g=f.bind(null); g(1,2)",
        "renamed": "import {f as other} from './lib'; other(1,2)",
        "assignment": "f = (x,y)=>x+y; f(1,2)",
        "spread": "const p:[number,number]=[1,2]; f(...p)",
        "override": "class A {f(a:number,b:number){return a-b}} class B extends A {f(a:number,b:number){return b-a}}",
        "shorthand": "const boxed={f}; boxed.f(1,2)",
        "annotation": "f(1,2)",
    }),
    "py": ("def f(a: int, b: int): return a-b\n", {
        "list": "fs=[f]; fs[0](1,2)",
        "callback": "list(map(f,[1],[2]))",
        "wrapper": "from functools import partial\ng=partial(f,1); g(2)",
        "renamed": "from lib import f as other\nother(1,2)",
        "assignment": "f(1,2)\nf=lambda x,y:x+y\nf(1,2)",
        "args": "f(*(1,2))",
        "kwargs": "f(**dict(a=1,b=2))",
        "positional": "f(1,2)",
        "keywords": "f(a=1,b=2)",
        "mixed": "f(1,b=2)",
        "override": "class A:\n def f(self,a,b):return a-b\nclass B(A):\n def f(self,a,b):return b-a",
    }),
    "rs": ("pub fn f(a:i32,b:i32)->i32{a-b}\n", {
        "list": "fn g(){let fs=[f];fs[0](1,2);}",
        "callback": "fn apply(cb:fn(i32,i32)->i32){cb(1,2);} fn g(){apply(f);}",
        "wrapper": "fn g(){let h=Box::new(f);h(1,2);}",
        "renamed": "use crate::f as other; fn g(){other(1,2);}",
        "assignment": "fn g(){let f=|x,y| x+y;f(1,2);}",
        "macro": "fn g(){assert_eq!(f(1,2),-1);}",
    }),
}


def git(*args):
    sp.run(["git", "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
            "-c", "core.autocrlf=false", *args], check=True)


def run(ext, decl, label, body):
    file = Path("lib." + ext)
    if label == "override":
        decl = ""
    if label == "annotation":
        decl = decl.replace("a:number", "a:  number")
    if label == "renamed" and ext != "rs":
        Path("use." + ext).write_bytes((body + "\n").encode())
        body = ""
    file.write_bytes((decl + body + "\n").encode())
    git("init", "-q")
    git("add", ".")
    git("commit", "-qm", "fixture")
    out = sp.run([sys.executable, HERE / "akasha_change_command.py", "f", "b,a"],
                 env={**ENV,"HOME":d,"USERPROFILE":d}, capture_output=True, text=True, timeout=90)
    print(ext, label, out.stdout.splitlines()[-1:], flush=True)
    if label in ("annotation", "keywords", "positional") or (ext == "ts" and label == "renamed"):
        assert out.returncode == 0 and "\nDONE " in out.stdout, out.stderr
        before, after = ("a: int, b: int", "b: int, a: int") if ext == "py" else (
            ("a:  number,b:number", "b:number,a:  number") if label == "annotation" else
            ("a:number,b:number", "b:number,a:number"))
        assert file.read_bytes() == (decl.replace(before, after) + body.replace("f(1,2)", "f(2,1)") + "\n").encode()
        if label == "renamed":
            assert Path("use.ts").read_bytes() == b"import {f as other} from './lib'; other(2,1)\n"
    else:
        assert out.returncode == 2 and "\nNEEDS_YOU " in out.stdout and "DONE" not in out.stdout, out.stderr
        assert "lib." in out.stdout or "use." in out.stdout, out.stdout
        assert "No module named" not in out.stdout and "not found" not in out.stdout
        git("diff", "--exit-code")


for ext, (declaration, rows) in cases.items():
    for name, source in rows.items():
        cwd = Path.cwd()
        with tempfile.TemporaryDirectory() as d:
            try:
                Path(d, "repo").mkdir()
                os.chdir(Path(d, "repo"))
                run(ext, declaration, name, source)
            finally:
                os.chdir(cwd)
