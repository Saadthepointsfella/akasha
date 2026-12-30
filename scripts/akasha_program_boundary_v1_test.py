from __future__ import annotations

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "dist" / "akasha-cli-v0.cjs"
OUTSIDE = "OUTSIDE_PROVIDER_PROGRAM"


def _git(repo: Path, *args: str) -> None:
    subprocess.run(["git", "-c", f"safe.directory={repo.as_posix()}", "-C", str(repo), *args], check=True, capture_output=True)


def _link(source: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.symlink(source, target, target_is_directory=True)
    except OSError:
        subprocess.run(["cmd", "/c", "mklink", "/J", str(target), str(source)], check=True, capture_output=True)


def _unlink(link: Path) -> None:
    if link.is_symlink() or link.is_junction():
        link.unlink() if link.is_symlink() else os.rmdir(link)


class Fixture:
    def __init__(self, files: dict[str, str], *, typescript: bool = False, links: dict[str, str] | None = None) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="akasha-boundary-", ignore_cleanup_errors=True)
        base = Path(self.temp.name)
        self.repo = base / "repo"
        self.state = base / "state"
        self.repo.mkdir()
        for relative, text in files.items():
            path = self.repo / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8", newline="\n")
        _git(self.repo, "init")
        _git(self.repo, "config", "user.name", "Boundary fixture")
        _git(self.repo, "config", "user.email", "fixture@akasha.invalid")
        _git(self.repo, "add", "-A")
        _git(self.repo, "commit", "-m", "fixture")
        self.links = {"node_modules/typescript": Path(os.path.realpath(ROOT / "node_modules" / "typescript"))} if typescript else {}
        self.links.update({link: self.repo / source for link, source in (links or {}).items()})
        for link, source in self.links.items():
            _link(source, self.repo / link)

    def cli(self, *args: str, payload: dict | None = None) -> tuple[int, dict]:
        argv = ["node", str(CLI), *args]
        if payload is not None:
            request = Path(self.temp.name) / "request.json"
            request.write_text(json.dumps(payload), encoding="utf-8")
            argv += ["--input", str(request)]
        # Boundary, lifecycle and independent verification exercise the opt-in operations.
        env = {**os.environ, "AKASHA_LEGACY_EDITS": "1", "AKASHA_STATE_ROOT": str(self.state)}
        process = subprocess.run([*argv, "--json"], cwd=self.repo, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=900)
        try:
            return process.returncode, json.loads(process.stdout)
        except json.JSONDecodeError:
            return process.returncode, {"stdout": process.stdout[-2000:], "stderr": process.stderr[-2000:]}

    def cleanup(self) -> None:
        for link in self.links:
            _unlink(self.repo / link)
        self.temp.cleanup()


class ProgramBoundary(unittest.TestCase):
    def open(self, files: dict[str, str], *, typescript: bool = False, links: dict[str, str] | None = None) -> Fixture:
        fixture = Fixture(files, typescript=typescript, links=links)
        self.addCleanup(fixture.cleanup)
        code, init = fixture.cli("init", ".")
        self.assertEqual(code, 0, init)
        return fixture

    def assert_outside_refused(self, fixture: Fixture, payload: dict, outside_paths: set[str], reason: str | None = OUTSIDE) -> None:
        before = {path: (fixture.repo / path).read_bytes() for path in outside_paths}
        _code, preview = fixture.cli("preview", ".", payload=payload)
        self.assertEqual(preview.get("status"), "REFUSED", {key: preview.get(key) for key in ("status", "executionReadiness", "semanticClosure")})
        self.assertEqual(preview.get("code"), "EXECUTION_REFUSED_UNKNOWN_CANDIDATES", preview)
        unknown = preview.get("unknownCandidates") or []
        self.assertEqual({row["path"] for row in unknown if reason in {None, row["reason"]}}, outside_paths, preview)
        _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
        self.assertNotEqual(executed.get("status"), "VERIFIED", executed)
        for path, raw in before.items():
            self.assertEqual((fixture.repo / path).read_bytes(), raw)

    def assert_diagnostics_fail(self, fixture: Fixture, payload: dict, paths: set[str]) -> None:
        before = {path: (fixture.repo / path).read_bytes() for path in paths}
        _code, preview = fixture.cli("preview", ".", payload=payload)
        self.assertEqual(preview.get("status"), "READY", preview)
        _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
        self.assertEqual(executed.get("code"), "VERIFY_NEW_DIAGNOSTICS", executed)
        for path, raw in before.items():
            self.assertEqual((fixture.repo / path).read_bytes(), raw, path)

    def assert_verified(self, fixture: Fixture, payload: dict, renamed: dict[str, str], untouched: set[str]) -> None:
        before = {path: (fixture.repo / path).read_bytes() for path in untouched}
        _code, preview = fixture.cli("preview", ".", payload=payload)
        self.assertEqual(preview.get("status"), "READY", {key: preview.get(key) for key in ("status", "code", "unknownCandidates", "executionReadiness")})
        self.assertTrue(set(renamed) <= set(preview.get("affectedFiles") or []), preview.get("affectedFiles"))
        _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
        self.assertEqual(executed.get("status"), "VERIFIED", executed)
        _code, verified = fixture.cli("verify", ".", "--id", executed["receiptId"])
        self.assertEqual(verified.get("status"), "VERIFIED", verified)
        for path, text in renamed.items():
            self.assertIn(text, (fixture.repo / path).read_text(encoding="utf-8"), path)
        for path, raw in before.items():
            self.assertEqual((fixture.repo / path).read_bytes(), raw, path)

    TS_FILES = {
        ".gitignore": "node_modules\n",
        "package.json": '{"name":"boundary-fixture","private":true}\n',
        "tsconfig.json": '{"compilerOptions":{"strict":true,"target":"es2022","module":"esnext","moduleResolution":"bundler","noEmit":true},"include":["src"]}\n',
        "src/lib.ts": "export function computeTotal(value: number): number {\n  return value + 1;\n}\n",
        "src/main.ts": "import { computeTotal } from './lib';\nexport const total = computeTotal(1);\n",
        "test/lib.test.ts": "import { computeTotal } from '../src/lib';\nexport const checked = computeTotal(2);\n",
    }
    RENAME_TOTAL = {
        "operation": "RENAME_SYMBOL",
        "target": {"kind": "SYMBOL_QUERY", "path": "src/lib.ts", "symbolName": "computeTotal"},
        "newName": "computeSum",
    }

    def test_typescript_rename_reaches_file_no_tsconfig_includes(self):
        fixture = self.open(self.TS_FILES, typescript=True)
        self.assert_verified(fixture, self.RENAME_TOTAL, {
            "src/lib.ts": "export function computeSum(", "test/lib.test.ts": "computeSum(2)",
        }, set())

    def test_typescript_rename_reaches_file_in_second_tsconfig(self):
        fixture = self.open({
            **self.TS_FILES,
            "test/tsconfig.json": '{"extends":"../tsconfig.json","include":["."]}\n',
        }, typescript=True)
        self.assert_verified(fixture, self.RENAME_TOTAL, {
            "src/main.ts": "computeSum(1)", "test/lib.test.ts": "import { computeSum } from '../src/lib';",
        }, {"test/tsconfig.json"})

    def test_typescript_rename_leaves_same_name_in_other_program(self):
        fixture = self.open({
            **self.TS_FILES,
            "tools/tsconfig.json": '{"extends":"../tsconfig.json","include":["."]}\n',
            "tools/own.ts": "export function computeTotal(value: string): string {\n  return value;\n}\n",
            "tools/use.ts": "import { computeTotal } from './own';\nexport const label = computeTotal('x');\n",
        }, typescript=True)
        self.assert_verified(fixture, self.RENAME_TOTAL, {"test/lib.test.ts": "computeSum(2)"}, {"tools/own.ts", "tools/use.ts"})

    def test_typescript_rename_type_error_in_inferred_program_rolls_back(self):
        fixture = self.open({
            **self.TS_FILES,
            # The computed key reaches computeTotal without spelling either name, so only the type checker sees it break.
            "test/lib.test.ts": ("import { computeTotal } from '../src/lib';\nimport * as lib from '../src/lib';\n"
                                 "type Key = `compute${'Total'}`;\nconst key = ('compute' + 'Total') as Key;\n"
                                 "export const checked = [computeTotal(2), lib[key](2)];\n"),
        }, typescript=True)
        before = {path: (fixture.repo / path).read_bytes() for path in ("src/lib.ts", "src/main.ts", "test/lib.test.ts")}
        _code, preview = fixture.cli("preview", ".", payload=self.RENAME_TOTAL)
        self.assertEqual(preview.get("status"), "READY", preview)
        _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
        self.assertEqual(executed.get("code"), "VERIFY_NEW_DIAGNOSTICS", executed)
        for path, raw in before.items():
            self.assertEqual((fixture.repo / path).read_bytes(), raw, path)

    def test_typescript_move_names_tracked_script_outside_census(self):
        fixture = self.open({
            ".gitignore": "node_modules\n",
            "package.json": '{"name":"boundary-fixture","private":true}\n',
            "tsconfig.json": '{"compilerOptions":{"strict":true,"target":"es2022","module":"esnext","moduleResolution":"bundler","noEmit":true},"include":["src"]}\n',
            "src/helpers.ts": "export function helper(value: number): number {\n  return value * 2;\n}\n",
            "src/main.ts": "import { helper } from './helpers';\nexport const doubled = helper(2);\n",
            "scripts/run.mjs": "import { helper } from '../src/helpers.js';\nconsole.log(helper(3));\n",
        }, typescript=True)
        self.assert_outside_refused(fixture, {
            "operation": "MOVE_SYMBOL_OR_FILE",
            "target": {"kind": "FILE", "path": "src/helpers.ts"},
            "destination": "src/math.ts",
        }, {"scripts/run.mjs"})

    TS_API = {
        ".gitignore": "node_modules\n",
        "package.json": '{"name":"boundary-fixture","private":true}\n',
        "src/api.ts": "export interface Api { oldName(): number }\nexport const api: Api = { oldName() { return 1; } };\n",
        "src/use.ts": 'import { api } from "./api";\ntype Key = `old${"Name"}`;\nconst key = ("old" + "Name") as Key;\nexport const a = api[key]();\n',
    }
    STRICT = '{"compilerOptions":{"strict":true,"target":"es2022","module":"esnext","moduleResolution":"bundler","noEmit":true},"include":["src"]}\n'
    RENAME_API = {
        "operation": "RENAME_SYMBOL",
        "target": {"kind": "SYMBOL_QUERY", "path": "src/api.ts", "symbolName": "Api.oldName"},
        "newName": "newName",
    }

    def test_typescript_new_diagnostic_is_not_masked_by_a_removed_one(self):
        fixture = self.open({
            **self.TS_API,
            "tsconfig.json": self.STRICT,
            # Renamed, this lookup becomes valid (a removed error) while api[key] above breaks (a new one).
            "src/use.ts": self.TS_API["src/use.ts"] + 'type NewKey = `new${"Name"}`;\nexport const b = api[("new" + "Name") as NewKey]();\n',
        }, typescript=True)
        self.assert_diagnostics_fail(fixture, self.RENAME_API, {"src/api.ts", "src/use.ts"})

    def test_typescript_named_config_variant_is_typechecked(self):
        fixture = self.open({
            **self.TS_API,
            "tsconfig.json": '{"compilerOptions":{"target":"es2022","module":"esnext","moduleResolution":"bundler","noEmit":true},"include":["src"]}\n',
            "tsconfig.build.json": self.STRICT,
        }, typescript=True)
        self.assert_diagnostics_fail(fixture, self.RENAME_API, {"src/api.ts", "src/use.ts"})

    def test_typescript_rename_names_framework_files_embedding_scripts(self):
        fixture = self.open({
            ".gitignore": "node_modules\n",
            "package.json": '{"name":"boundary-fixture","private":true}\n',
            "tsconfig.json": self.STRICT,
            "src/api.ts": "export function oldName(): number { return 1; }\n",
            "src/main.ts": 'import { oldName } from "./api";\nexport const n = oldName();\n',
            "src/Widget.vue": '<script setup lang="ts">\nimport { oldName } from "./api";\nconst n = oldName();\n</script>\n<template><p>{{ n }}</p></template>\n',
            "src/Card.svelte": '<script lang="ts">\n  import { oldName } from "./api";\n  const n = oldName();\n</script>\n<p>{n}</p>\n',
        }, typescript=True)
        self.assert_outside_refused(fixture, {
            "operation": "RENAME_SYMBOL",
            "target": {"kind": "SYMBOL_QUERY", "path": "src/api.ts", "symbolName": "oldName"},
            "newName": "newName",
        }, {"src/Widget.vue", "src/Card.svelte"})

    def test_typescript_rename_reaches_linked_workspace_package(self):
        package = '{"compilerOptions":{"strict":true,"target":"es2020","module":"commonjs","moduleResolution":"node","noEmit":true},"include":["src"]}\n'
        fixture = self.open({
            ".gitignore": "node_modules\n",
            "package.json": '{"name":"ws","private":true,"workspaces":["packages/*"]}\n',
            "packages/lib/package.json": '{"name":"@w/lib","version":"1.0.0","types":"src/index.ts","main":"src/index.ts"}\n',
            "packages/lib/tsconfig.json": package,
            "packages/lib/src/index.ts": "export function oldName(): number { return 1; }\n",
            "packages/app/package.json": '{"name":"@w/app","version":"1.0.0"}\n',
            "packages/app/tsconfig.json": package,
            "packages/app/src/main.ts": 'import { oldName } from "@w/lib";\nexport const n: number = oldName();\n',
        }, typescript=True, links={"node_modules/@w/lib": "packages/lib"})
        self.assert_verified(fixture, {
            "operation": "RENAME_SYMBOL",
            "target": {"kind": "SYMBOL_QUERY", "path": "packages/lib/src/index.ts", "symbolName": "oldName"},
            "newName": "newName",
        }, {"packages/lib/src/index.ts": "export function newName(", "packages/app/src/main.ts": 'import { newName } from "@w/lib";'}, set())

    def test_python_rename_names_stub_and_unparseable_file(self):
        fixture = self.open({
            "pkg/__init__.py": "",
            "pkg/lib.py": "def compute_total(value):\n    return value + 1\n",
            "pkg/main.py": "from pkg.lib import compute_total\n\nTOTAL = compute_total(1)\n",
            "pkg/lib.pyi": "def compute_total(value: int) -> int: ...\n",
            "pkg/legacy.py": "from pkg.lib import compute_total\nprint compute_total(2)\n",
        })
        self.assert_outside_refused(fixture, {
            "operation": "RENAME_SYMBOL",
            "target": {"kind": "SYMBOL_QUERY", "path": "pkg/lib.py", "symbolName": "compute_total"},
            "newName": "compute_sum",
        }, {"pkg/lib.pyi", "pkg/legacy.py"})

    def test_rust_rename_inspects_every_tracked_rust_file(self):
        fixture = Fixture({
            "Cargo.toml": '[package]\nname = "boundary_fixture"\nversion = "0.1.0"\nedition = "2021"\n\n[lib]\npath = "src/lib.rs"\n',
            "Cargo.lock": "version = 3\n\n[[package]]\nname = \"boundary_fixture\"\nversion = \"0.1.0\"\n",
            ".gitignore": "target\n",
            "src/lib.rs": "pub fn compute_total(value: i32) -> i32 {\n    value + 1\n}\n\npub fn twice() -> i32 {\n    compute_total(compute_total(1))\n}\n",
            "tools/orphan.rs": "fn main() {\n    println!(\"{}\", boundary_fixture::compute_total(2));\n}\n",
        })
        self.addCleanup(fixture.cleanup)
        self.assertEqual(fixture.cli("init", ".")[0], 0)
        identity = fixture.cli("capabilities", ".")[1]["rustTrust"]["authorizationState"]["currentRepositoryIdentity"]
        fixture.cli("authorize-rust-project-load", ".", payload={"expectedRepositoryIdentity": identity, "consent": True})
        rename = fixture.cli("capabilities", ".")[1]["matrix"]["rust"]["rename"]["state"]
        if rename != "AVAILABLE":
            self.fail(f"Rust rename capability is {rename!r}, so this Rust safety check cannot run. "
                      "It needs cargo, rustc and rust-analyzer on PATH: rustup component add rust-analyzer")
        self.assert_outside_refused(fixture, {
            "operation": "RENAME_SYMBOL",
            "target": {"kind": "SYMBOL_QUERY", "path": "src/lib.rs", "symbolName": "compute_total"},
            "newName": "compute_sum",
        }, {"tools/orphan.rs"}, reason=None)


if __name__ == "__main__":
    unittest.main(verbosity=2)
