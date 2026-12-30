"""Print the declarations of a Python repository and how often each name is referenced, as JSON.

References are counted with the ast module: every Name, Attribute and imported alias in tracked .py files.
"""
import ast
import json
import re
import subprocess
import sys
from collections import Counter

NON_SOURCE = re.compile(r"(^|/)(tests?|testing|docs?|examples?|benchmarks?|scripts?)/|(^|/)(test_[^/]*|[^/]*_test|conftest|setup|noxfile)\.py$")


def plain_positional(fn):
    a = fn.args
    return not (a.vararg or a.kwarg or a.kwonlyargs or a.defaults or a.posonlyargs or fn.decorator_list)


def main(root):
    files = [f for f in subprocess.check_output(["git", "ls-files", "*.py"], cwd=root, text=True).splitlines() if f]
    counts = Counter()
    decls = []
    for path in files:
        try:
            tree = ast.parse(open(f"{root}/{path}", encoding="utf8").read())
        except (SyntaxError, UnicodeDecodeError, ValueError):
            continue
        for node in ast.walk(tree):
            if isinstance(node, ast.Name):
                counts[node.id] += 1
            elif isinstance(node, ast.Attribute):
                counts[node.attr] += 1
            elif isinstance(node, ast.alias):
                counts[node.name.split(".")[-1]] += 1
        if NON_SOURCE.search(path):
            continue
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                decls.append({"path": path, "name": node.name, "line": node.lineno, "kind": "function", "topLevel": True,
                              "params": len(node.args.args), "plainParams": plain_positional(node)})
            elif isinstance(node, ast.ClassDef):
                decls.append({"path": path, "name": node.name, "line": node.lineno, "kind": "class", "topLevel": True})
                for item in node.body:
                    if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and not item.name.startswith("__"):
                        decls.append({"path": path, "name": item.name, "line": item.lineno, "kind": "method", "topLevel": False})
    for d in decls:
        d["refs"] = counts[d["name"]]
    print(json.dumps({"declarations": decls, "names": sorted(counts)}))


if __name__ == "__main__":
    main(sys.argv[1])
