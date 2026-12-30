from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from akasha_program_boundary_v1_test import Fixture  # noqa: E402
from akasha_candidate_universe_v0 import accounting_for, derive_state, digest  # noqa: E402
from akasha_patch_plan_v0 import stable_digest  # noqa: E402
from akasha_independent_verify_v1 import NEW_DIAGNOSTICS, VerifyFailure, capture_diagnostics, check_diagnostics  # noqa: E402

PKG = {
    "pkg/__init__.py": "",
    "pkg/a.py": "def old_fn():\n    # old_fn returns one\n    return 1\n",
    "pkg/b.py": "from pkg.a import old_fn\n\nVALUE = old_fn()\n",
    "README.md": "# Demo\n\nCall `old_fn` to get one.\n",
}
RENAME = {
    "operation": "RENAME_SYMBOL",
    "target": {"kind": "SYMBOL_QUERY", "path": "pkg/a.py", "symbolName": "old_fn"},
    "newName": "new_fn",
}


class IndependentVerify(unittest.TestCase):
    def open(self, files: dict[str, str]) -> Fixture:
        fixture = Fixture(files)
        self.addCleanup(fixture.cleanup)
        self.assertEqual(fixture.cli("init", ".")[0], 0)
        return fixture

    def snapshot(self, fixture: Fixture) -> dict[str, bytes]:
        return {path.relative_to(fixture.repo).as_posix(): path.read_bytes()
                for path in fixture.repo.rglob("*") if path.is_file() and ".git" not in path.parts}

    def preview(self, fixture: Fixture, payload: dict = RENAME) -> dict:
        _code, preview = fixture.cli("preview", ".", payload=payload)
        return preview

    def rewrite_plan(self, fixture: Fixture, plan_id: str, change) -> None:
        [path] = list(fixture.state.rglob(plan_id + ".json"))
        plan = json.loads(path.read_text(encoding="utf-8"))
        change(plan)
        plan.pop("planSha"); plan.pop("planId")
        plan["planSha"] = stable_digest(plan); plan["planId"] = plan_id
        path.write_text(json.dumps(plan), encoding="utf-8")

    def test_residue_preview_classifies_doc_and_comment_mentions(self):
        fixture = self.open(PKG)
        preview = self.preview(fixture)
        self.assertEqual(preview.get("status"), "READY", preview)
        kept = {(row["path"], row["line1Based"], row["reason"]) for row in preview["residue"]["doNotTouch"]}
        self.assertEqual(kept, {("README.md", 3, "NON_CODE_MENTION"), ("pkg/a.py", 2, "NON_CODE_MENTION")}, preview["residue"])
        _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
        self.assertEqual(executed.get("status"), "VERIFIED", executed)

    def test_doctest_examples_are_code_not_mentions(self):
        # Neither site binds provably: the output prints the name, and the README never imports it.
        fixture = self.open({**PKG,
            "pkg/a.py": 'def old_fn():\n    """Return one; old_fn is cheap.\n\n    >>> old_fn\n    <function old_fn at ...>\n    """\n    return 1\n',
            "README.md": "# Demo\n\nCall `old_fn` to get one.\n\n>>> old_fn()\n1\n"})
        before = self.snapshot(fixture)
        preview = self.preview(fixture)
        self.assertEqual(preview.get("code"), "EXECUTION_REFUSED_UNKNOWN_CANDIDATES", preview)
        unknown = {(row["path"], row["line1Based"]) for row in preview.get("unknownCandidates") or []}
        self.assertTrue({("pkg/a.py", 5), ("README.md", 5)} <= unknown, preview)
        self.assertFalse({("pkg/a.py", 2), ("pkg/a.py", 4), ("README.md", 3)} & unknown, preview)
        self.assertEqual(self.snapshot(fixture), before)

    def test_doctest_examples_bound_to_the_target_are_renamed(self):
        fixture = self.open({**PKG,
            "pkg/a.py": 'def old_fn():\n    """Return one; old_fn is cheap.\n\n    >>> old_fn()\n    1\n    """\n    return 1\n',
            "README.md": "# Demo\n\nCall `old_fn` to get one.\n\n>>> from pkg.a import old_fn\n>>> old_fn()\n1\n"})
        preview = self.preview(fixture)
        self.assertEqual(preview.get("status"), "READY", preview)
        _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
        self.assertEqual(executed.get("status"), "VERIFIED", executed)
        module = (fixture.repo / "pkg/a.py").read_text(encoding="utf-8")
        readme = (fixture.repo / "README.md").read_text(encoding="utf-8")
        self.assertIn("    >>> new_fn()\n", module)
        self.assertIn("one; old_fn is cheap", module)
        self.assertIn(">>> from pkg.a import new_fn\n>>> new_fn()\n", readme)
        self.assertIn("Call `old_fn`", readme)
        if importlib.util.find_spec("pytest") is None:
            self.fail(f"pytest is not installed for {sys.executable}, so the renamed doctests cannot be run. "
                      f"Install it with: {sys.executable} -m pip install pytest")
        doctests = subprocess.run([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", "--doctest-modules", "--doctest-glob=README.md"],
                                  cwd=fixture.repo, capture_output=True, text=True, env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})
        self.assertEqual(doctests.returncode, 0, doctests.stdout + doctests.stderr)
        self.assertIn("2 passed", doctests.stdout)

    def test_residue_in_file_outside_the_plan_refuses_preview(self):
        fixture = self.open({**PKG, "pyproject.toml": "[project]\nname = 'demo'\n\n[project.scripts]\ndemo = 'pkg.a:old_fn'\n"})
        before = self.snapshot(fixture)
        preview = self.preview(fixture)
        self.assertEqual(preview.get("code"), "EXECUTION_REFUSED_UNKNOWN_CANDIDATES", preview)
        self.assertIn(("pyproject.toml", 5), {(row["path"], row["line1Based"]) for row in preview.get("unknownCandidates") or []}, preview)
        self.assertEqual(self.snapshot(fixture), before)

    def test_verifier_rejects_residue_the_plan_did_not_classify(self):
        fixture = self.open(PKG)
        preview = self.preview(fixture)
        self.assertEqual(preview.get("status"), "READY", preview)
        self.rewrite_plan(fixture, preview["planId"], lambda plan: plan["residue"].update(doNotTouch=[
            row for row in plan["residue"]["doNotTouch"] if row["path"] != "README.md"]))
        before = self.snapshot(fixture)
        _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
        self.assertEqual(executed.get("code"), "VERIFY_RESIDUE_FOUND", executed)
        self.assertIn("README.md:3", executed.get("message", ""), executed)
        self.assertEqual(self.snapshot(fixture), before)

    def test_verify_reruns_residue_on_current_tree(self):
        fixture = self.open(PKG)
        preview = self.preview(fixture)
        _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
        self.assertEqual(executed.get("status"), "VERIFIED", executed)
        (fixture.repo / "pkg/late.py").write_text("from pkg.a import old_fn\n", encoding="utf-8", newline="\n")
        _code, verified = fixture.cli("verify", ".", "--id", executed["receiptId"])
        self.assertEqual(verified.get("code"), "VERIFY_RESIDUE_FOUND", verified)
        self.assertIn("pkg/late.py:1", verified.get("message", ""), verified)

    def test_diagnostics_catch_import_broken_in_wrongly_kept_file(self):
        fixture = self.open({**PKG, "pkg/c.py": "from pkg import a\n\nOTHER = a.old_fn()\n"})
        preview = self.preview(fixture)
        self.assertEqual(preview.get("code"), "EXECUTION_REFUSED_UNKNOWN_CANDIDATES", preview)

        def keep_with_wrong_reason(plan: dict) -> None:
            universe = plan["candidateUniverse"]
            for row in universe["candidates"]:
                if row["status"] == "UNKNOWN" and row["path"] == "pkg/c.py":
                    row.update(status="DO_NOT_TOUCH", role="POSITIVE_DNT", operationState="NOT_TARGET_SYMBOL", reason="DISTINCT_BINDING",
                               negativeEvidence=[{"authority": "forged", "detail": "lexical binding proven unrelated"}])
            universe["accounting"] = accounting_for(universe["candidates"])
            universe["state"] = derive_state(built=True, complete=True, reconciled=True, accounting_valid=True, unknown=0)
            universe.pop("universeSha256"); universe["universeSha256"] = digest(universe)
            plan["semanticClosure"].update(unknown=0, doNotTouch=universe["accounting"]["doNotTouch"], state=universe["state"])
            plan["executionReadiness"].update(state="READY", reason=None)
            term = plan["residue"]["terms"][0]["id"]
            plan["residue"]["doNotTouch"].append({"path": "pkg/c.py", "line1Based": 3, "text": "OTHER = a.old_fn()", "term": term,
                                                  "reason": "DISTINCT_BINDING", "evidence": "lexical binding proven unrelated"})

        self.rewrite_plan(fixture, preview["planId"], keep_with_wrong_reason)
        before = self.snapshot(fixture)
        _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
        self.assertEqual(executed.get("code"), "VERIFY_NEW_DIAGNOSTICS", executed)
        self.assertIn("pkg/c.py", executed.get("message", ""), executed)
        self.assertEqual(self.snapshot(fixture), before)

    def test_drift_refuses_untracked_file_added_after_preview(self):
        fixture = self.open(PKG)
        preview = self.preview(fixture)
        self.assertEqual(preview.get("status"), "READY", preview)
        (fixture.repo / "setup.cfg").write_text("[options.entry_points]\nconsole_scripts =\n    demo = pkg.a:old_fn\n", encoding="utf-8", newline="\n")
        before = self.snapshot(fixture)
        _code, executed = fixture.cli("execute", ".", "--id", preview["planId"])
        self.assertEqual(executed.get("code"), "SOURCE_DRIFT_AFTER_PREVIEW", executed)
        self.assertIn("setup.cfg", executed.get("message", ""), executed)
        self.assertEqual(self.snapshot(fixture), before)

    @unittest.skipUnless(shutil.which("cargo"), "cargo is not on PATH")
    def test_diagnostics_compile_readme_doctests_rustdoc_includes(self):
        # Only the README doctest invokes the macro, so only compiling it shows the broken function pointer.
        lib = ('#![doc = include_str!("../README.md")]\n\npub fn compute(x: i32) -> i32 {\n    x\n}\n\n#[macro_export]\n'
               "macro_rules! twice {\n    () => {{\n        let g: fn(i32) -> i32 = compute;\n        g(1) * 2\n    }};\n}\n")
        fixture = Fixture({
            "Cargo.toml": '[package]\nname = "rd1"\nversion = "0.1.0"\nedition = "2021"\n',
            "Cargo.lock": 'version = 4\n\n[[package]]\nname = "rd1"\nversion = "0.1.0"\n',
            ".gitignore": "/target\n",
            "README.md": "# rd1\n\n```rust\nuse rd1::*;\nassert_eq!(twice!(), 2);\n```\n",
            "src/lib.rs": lib,
        })
        self.addCleanup(fixture.cleanup)
        baseline = capture_diagnostics(fixture.repo, ["src/lib.rs"])
        self.assertEqual(baseline["languages"]["rust-doctests"], {})
        check_diagnostics(fixture.repo, baseline)
        (fixture.repo / "src/lib.rs").write_text(lib.replace("compute(x: i32)", "compute(x: i32, extra: u8)"), encoding="utf-8", newline="\n")
        with self.assertRaises(VerifyFailure) as raised:
            check_diagnostics(fixture.repo, json.loads(json.dumps(baseline)))  # as `verify --id` reads it back
        self.assertEqual((raised.exception.code, raised.exception.locations), (NEW_DIAGNOSTICS, ["README.md"]))


if __name__ == "__main__":
    unittest.main(verbosity=2)
