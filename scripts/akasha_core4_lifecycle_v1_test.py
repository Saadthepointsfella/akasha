from __future__ import annotations

import json
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from akasha_program_boundary_v1_test import Fixture  # noqa: E402
from akasha_candidate_universe_v0 import _loaded_digest  # noqa: E402
from akasha_patch_plan_v0 import stable_digest  # noqa: E402
from rust_analyzer_not_ready_v1_test import NonSourceDirectoriesTest, RustAnalyzerNotReadyTest  # noqa: E402,F401  (runs in the release gate's lifecycle step)

PKG = {
    "pkg/__init__.py": "",
    "pkg/a.py": "def old_fn():\n    return 1\n",
    "pkg/b.py": "from pkg.a import old_fn\nprint(old_fn())\n",
    "pkg/c.py": "x = 1\n",
}
RENAME_OLD_FN = {
    "operation": "RENAME_SYMBOL",
    "target": {"kind": "SYMBOL_QUERY", "path": "pkg/a.py", "symbolName": "old_fn"},
    "newName": "new_fn",
}
RENAME_COMPUTE = {
    "operation": "RENAME_SYMBOL",
    "target": {"kind": "SYMBOL_QUERY", "path": "pkg/core.py", "symbolName": "compute"},
    "newName": "calc",
}


class Core4Lifecycle(unittest.TestCase):
    def open(self, files: dict[str, str]) -> Fixture:
        fixture = Fixture(files)
        self.addCleanup(fixture.cleanup)
        code, init = fixture.cli("init", ".")
        self.assertEqual(code, 0, init)
        return fixture

    def snapshot(self, fixture: Fixture) -> dict[str, bytes]:
        return {path.relative_to(fixture.repo).as_posix(): path.read_bytes()
                for path in fixture.repo.rglob("*") if path.is_file() and not {".git", "target"} & set(path.parts)}

    def ready(self, fixture: Fixture, payload: dict) -> dict:
        _code, preview = fixture.cli("preview", ".", payload=payload)
        self.assertEqual(preview.get("status"), "READY", {key: preview.get(key) for key in ("status", "code", "unknownCandidates")})
        return preview

    def test_execute_refuses_uncommitted_drift_after_preview(self):
        fixture = self.open(PKG)
        for drift in ("pkg/d.py", "pkg/c.py"):
            preview = self.ready(fixture, RENAME_OLD_FN)
            (fixture.repo / drift).write_text("from pkg.a import old_fn\n", encoding="utf-8", newline="\n")
            before = self.snapshot(fixture)
            _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
            self.assertEqual(executed.get("code"), "SOURCE_DRIFT_AFTER_PREVIEW", executed)
            self.assertEqual(self.snapshot(fixture), before, drift)

    def test_verify_compares_receipt_with_current_bytes(self):
        fixture = self.open(PKG)
        preview = self.ready(fixture, RENAME_OLD_FN)
        _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
        self.assertEqual(executed.get("status"), "VERIFIED", executed)
        (fixture.repo / "pkg/a.py").write_text(PKG["pkg/a.py"], encoding="utf-8", newline="\n")
        _code, verified = fixture.cli("verify", ".", "--id", executed["receiptId"])
        self.assertNotEqual(verified.get("status"), "VERIFIED", verified)
        self.assertIn("pkg/a.py", json.dumps(verified), verified)
        self.assertNotIn("pkg/b.py", json.dumps(verified), verified)

    def test_execute_refuses_forged_plan(self):
        fixture = self.open({**PKG, "pkg/a.pyi": "def old_fn() -> int: ...\n"})
        _code, preview = fixture.cli("preview", ".", payload=RENAME_OLD_FN)
        self.assertEqual(preview.get("code"), "EXECUTION_REFUSED_UNKNOWN_CANDIDATES", preview)
        [path] = list(fixture.state.rglob(preview["planId"] + ".json"))
        plan = json.loads(path.read_text(encoding="utf-8"))
        boundary = plan["candidateUniverse"]["programBoundary"]
        boundary["loadedFiles"] = sorted(set(boundary["loadedFiles"]) | {hit["path"] for hit in boundary["outsideHits"]})
        boundary["loadedFileCount"] = len(boundary["loadedFiles"])
        boundary["loadedFilesSha256"] = _loaded_digest(boundary["loadedFiles"])
        boundary["outsideHits"] = []
        plan["executionReadiness"].update(state="READY", reason=None)
        plan["semanticClosure"]["unknown"] = 0
        plan.pop("planSha"); plan_id = plan.pop("planId")
        plan["planSha"] = stable_digest(plan); plan["planId"] = plan_id
        path.write_text(json.dumps(plan), encoding="utf-8")
        before = self.snapshot(fixture)
        _code, executed = fixture.cli("execute", ".", "--id", plan_id)
        self.assertNotEqual(executed.get("status"), "VERIFIED", executed)
        self.assertEqual(self.snapshot(fixture), before)

    def test_python_rename_follows_relative_imports(self):
        fixture = self.open({
            "pkg/__init__.py": "",
            "pkg/core.py": "def compute(x):\n    return x * 2\n",
            "pkg/rel.py": "from .core import compute\n\n\ndef use_rel():\n    return compute(5)\n",
            "pkg/alias.py": "from .core import compute as c\n\n\ndef use_alias():\n    return c(5)\n",
            "pkg/stale.py": "from pkg.core import missing_before_edit\n",
        })
        preview = self.ready(fixture, RENAME_COMPUTE)
        _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
        self.assertEqual(executed.get("status"), "VERIFIED", executed)
        self.assertIn("from .core import calc\n", (fixture.repo / "pkg/rel.py").read_text(encoding="utf-8"))
        self.assertIn("return calc(5)", (fixture.repo / "pkg/rel.py").read_text(encoding="utf-8"))
        self.assertIn("from .core import calc as c\n", (fixture.repo / "pkg/alias.py").read_text(encoding="utf-8"))

    def test_python_rename_refuses_a_new_name_a_scope_already_binds(self):
        # Renamed, the call in use() would reach the local calc, not pkg.core.compute.
        fixture = self.open({
            "pkg/__init__.py": "",
            "pkg/core.py": "def compute(x):\n    return x * 2\n",
            "pkg/user.py": "from pkg.core import compute\n\n\ndef use():\n    calc = 3\n    return compute(calc)\n",
        })
        before = self.snapshot(fixture)
        _code, preview = fixture.cli("preview", ".", payload=RENAME_COMPUTE)
        self.assertEqual(preview.get("code"), "EXECUTION_REFUSED_UNKNOWN_CANDIDATES", preview)
        self.assertEqual({(row["path"], row["line1Based"], row["reason"]) for row in preview.get("unknownCandidates") or []},
                         {("pkg/user.py", 5, "RENAME_NEW_NAME_IN_USE"), ("pkg/user.py", 6, "RENAME_NEW_NAME_IN_USE")}, preview)
        self.assertEqual(self.snapshot(fixture), before)

    def test_python_move_does_not_strand_submodule_import(self):
        fixture = self.open({
            "pkg/__init__.py": "",
            "pkg/core.py": "def compute(x):\n    return x * 2\n",
            "pkg/dyn2.py": "from . import core\n\n\ndef use_dyn():\n    return core.compute(2)\n",
        })
        before = self.snapshot(fixture)
        _code, preview = fixture.cli("preview", ".", payload={
            "operation": "MOVE_SYMBOL_OR_FILE",
            "target": {"kind": "SYMBOL_QUERY", "path": "pkg/core.py", "symbolName": "compute"},
            "destination": "pkg/newcore.py",
        })
        self.assertEqual(preview.get("code"), "EXECUTION_REFUSED_UNKNOWN_CANDIDATES", preview)
        self.assertIn("pkg/dyn2.py", {row["path"] for row in preview.get("unknownCandidates") or []}, preview)
        self.assertEqual(self.snapshot(fixture), before)

    def test_python_validation_rejects_new_broken_import(self):
        fixture = self.open({
            "pkg/__init__.py": "from .core import compute\n",
            "pkg/core.py": "def compute(x):\n    return x * 2\n",
            "pkg/use.py": "from pkg import compute\n\nVALUE = compute(1)\n",
            "pkg/stale.py": "from pkg.core import missing_before_edit\n",
        })
        preview = self.ready(fixture, RENAME_COMPUTE)
        before = self.snapshot(fixture)
        _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
        self.assertEqual(executed.get("code"), "VERIFY_NEW_DIAGNOSTICS", executed)
        self.assertIn("pkg/use.py", executed.get("message", ""), executed)
        self.assertEqual(self.snapshot(fixture), before)

    SRC_RENAME = {**RENAME_COMPUTE, "target": {"kind": "SYMBOL_QUERY", "path": "src/pkg/core.py", "symbolName": "compute"}}

    def test_python_rename_resolves_src_layout_imports(self):
        fixture = self.open({
            "pyproject.toml": "[tool.setuptools.packages.find]\nwhere = [\"src\"]\n",
            "src/pkg/__init__.py": "",
            "src/pkg/core.py": "def compute(x):\n    return x * 2\n",
            "src/pkg/rel.py": "from .core import compute\n\nVALUE = compute(1)\n",
            "tests/test_core.py": "from pkg.core import compute\n\n\ndef test_compute():\n    assert compute(2) == 4\n",
        })
        preview = self.ready(fixture, self.SRC_RENAME)
        _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
        self.assertEqual(executed.get("status"), "VERIFIED", executed)
        self.assertIn("from .core import calc\n", (fixture.repo / "src/pkg/rel.py").read_text(encoding="utf-8"))
        self.assertIn("from pkg.core import calc\n", (fixture.repo / "tests/test_core.py").read_text(encoding="utf-8"))
        self.assertIn("assert calc(2) == 4", (fixture.repo / "tests/test_core.py").read_text(encoding="utf-8"))

    def test_python_validation_rejects_src_layout_reexport(self):
        fixture = self.open({
            "src/pkg/__init__.py": "from .core import compute\n",
            "src/pkg/core.py": "def compute(x):\n    return x * 2\n",
            "tests/test_use.py": "from pkg import compute\n\nVALUE = compute(1)\n",
        })
        preview = self.ready(fixture, self.SRC_RENAME)
        before = self.snapshot(fixture)
        _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
        self.assertEqual(executed.get("code"), "VERIFY_NEW_DIAGNOSTICS", executed)
        self.assertIn("tests/test_use.py", executed.get("message", ""), executed)
        self.assertEqual(self.snapshot(fixture), before)

    def rust_fixture(self, lib: str) -> Fixture:
        fixture = Fixture({
            "Cargo.toml": '[package]\nname = "rs1"\nversion = "0.1.0"\nedition = "2021"\n',
            "Cargo.lock": "version = 4\n\n[[package]]\nname = \"rs1\"\nversion = \"0.1.0\"\n",
            ".gitignore": "/target\n",
            "src/core.rs": "pub fn compute(x: i32) -> i32 {\n    x * 2\n}\n",
            "src/lib.rs": lib,
        })
        self.addCleanup(fixture.cleanup)
        self.assertEqual(fixture.cli("init", ".")[0], 0)
        identity = fixture.cli("capabilities", ".")[1]["rustTrust"]["authorizationState"]["currentRepositoryIdentity"]
        fixture.cli("authorize-rust-project-load", ".", payload={"expectedRepositoryIdentity": identity, "consent": True})
        rename = fixture.cli("capabilities", ".")[1]["matrix"]["rust"]["rename"]["state"]
        if rename != "AVAILABLE":
            self.fail(f"Rust rename capability is {rename!r}, so this Rust safety check cannot run. "
                      "It needs cargo, rustc and rust-analyzer on PATH: rustup component add rust-analyzer")
        return fixture

    RUST_COMPUTE = {"operation": "RENAME_SYMBOL", "target": {"kind": "SYMBOL_QUERY", "path": "src/core.rs", "symbolName": "compute"}, "newName": "calc"}

    def test_rust_rename_resolves_doctest_names_as_rustdoc_builds_them(self):
        fixture = self.rust_fixture(
            "pub mod core;\n\n/// Doubles with compute.\n///\n/// ```\n/// # use rs1::core::compute;\n/// assert_eq!(compute(2), rs1::core::compute(2));\n"
            "/// // compute again\n/// ```\n///\n/// ```text\n/// compute is not compiled here\n/// ```\npub fn wrapper(x: i32) -> i32 {\n    core::compute(x)\n}\n")
        preview = self.ready(fixture, self.RUST_COMPUTE)
        _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
        self.assertEqual(executed.get("status"), "VERIFIED", executed)
        _code, verified = fixture.cli("verify", ".", "--id", executed["receiptId"])
        self.assertEqual(verified.get("status"), "VERIFIED", verified)
        lib = (fixture.repo / "src/lib.rs").read_text(encoding="utf-8")
        self.assertIn("/// # use rs1::core::calc;\n/// assert_eq!(calc(2), rs1::core::calc(2));\n/// // compute again\n", lib)
        self.assertIn("/// Doubles with compute.\n", lib)
        self.assertIn("/// compute is not compiled here\n", lib)
        doctests = subprocess.run(["cargo", "test", "--offline", "--doc"], cwd=fixture.repo, capture_output=True, text=True, encoding="utf-8", errors="replace")
        self.assertEqual(doctests.returncode, 0, doctests.stdout + doctests.stderr)
        self.assertIn("1 passed", doctests.stdout)

    def test_rust_rename_leaves_compile_fail_doctest_unknown(self):
        fixture = self.rust_fixture(
            "pub mod core;\n\n/// Doubles.\n///\n/// ```compile_fail\n/// rs1::core::compute(\"two\");\n/// ```\npub fn wrapper(x: i32) -> i32 {\n    core::compute(x)\n}\n")
        before = self.snapshot(fixture)
        _code, preview = fixture.cli("preview", ".", payload=self.RUST_COMPUTE)
        self.assertEqual(preview.get("code"), "EXECUTION_REFUSED_UNKNOWN_CANDIDATES", preview)
        self.assertEqual([(row["path"], row["line1Based"]) for row in preview.get("unknownCandidates") or []], [("src/lib.rs", 6)], preview)
        self.assertEqual(self.snapshot(fixture), before)

    def test_rust_rename_refuses_a_new_name_a_glob_import_would_shadow(self):
        # The kept call compute() in other::b reaches core::compute through the glob; renamed, it binds other's own calc.
        fixture = self.rust_fixture(
            "pub mod core;\n\npub mod other {\n    #[allow(unused_imports)]\n    use crate::core::*;\n\n    fn calc() -> i32 {\n        2\n    }\n\n"
            "    pub fn b() -> i32 {\n        compute(1)\n    }\n\n    pub fn unused() -> i32 {\n        calc()\n    }\n}\n")
        before = self.snapshot(fixture)
        _code, preview = fixture.cli("preview", ".", payload=self.RUST_COMPUTE)
        self.assertEqual(preview.get("code"), "EXECUTION_REFUSED_UNKNOWN_CANDIDATES", preview)
        self.assertEqual({(row["path"], row["line1Based"], row["reason"]) for row in preview.get("unknownCandidates") or []},
                         {("src/lib.rs", 7, "RENAME_NEW_NAME_IN_USE"), ("src/lib.rs", 16, "RENAME_NEW_NAME_IN_USE")}, preview)
        self.assertEqual(self.snapshot(fixture), before)

    def test_rust_contract_change_refuses_doctest_that_stops_compiling(self):
        # The doctest reaches compute only through a re-export alias; cargo check --all-targets never compiles it.
        fixture = self.rust_fixture(
            "pub mod core;\npub use crate::core::compute as calc;\n\n/// ```\n/// assert_eq!(rs1::calc(1), 2);\n/// ```\n"
            "pub fn wrapper(x: i32) -> i32 {\n    core::compute(x)\n}\n")
        before = self.snapshot(fixture)
        preview = self.ready(fixture, {
            "operation": "CHANGE_CONTRACT_OR_SIGNATURE",
            "target": {"kind": "SYMBOL_QUERY", "path": "src/core.rs", "symbolName": "compute", "line1Based": 1},
            "delta": {"kind": "INSERT_PARAMETER", "position": 1, "parameter": {"name": "extra", "declaration": "extra: u8"},
                      "callerAdaptation": {"kind": "INSERT_ARGUMENT", "position": 1, "expression": "0"}},
        })
        _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
        self.assertEqual(executed.get("code"), "VERIFY_NEW_DIAGNOSTICS", executed)
        self.assertIn("src/lib.rs", executed.get("message", ""), executed)
        self.assertEqual(self.snapshot(fixture), before)


if __name__ == "__main__":
    unittest.main(verbosity=2)
