"""A silent rust-analyzer is a typed refusal with a next step, never a traceback.

Before: ensure_position_ready raised a bare TimeoutError, the operation service died
with a traceback, and the CLI reported the untyped OPERATION_SERVICE_INVALID_RESPONSE.
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import akasha_operation_service_v0 as service_module
from rust_native_semantic_provider_v0 import Position, RustAnalyzerNotReady, RustSemanticProvider, non_source_directories

POSITION = Position("rust/rename/mod.rs", 0, 32)


class SilentLsp:
    """Answers every probe with nothing and reports no indexing, as on the failing runner."""

    executable = Path("/toolchain/bin/rust-analyzer")
    version = "rust-analyzer 1.0.0 (fake)"
    active_progress: set[str] = set()
    notifications = [{"method": "window/logMessage", "params": {"type": 1, "message": "FetchWorkspaceError: fake"}}]
    stderr = ["ERROR failed to load workspace"]
    server_status = {"health": "error", "quiescent": True, "message": "Failed to load workspaces."}
    files_exclude = ["node_modules"]

    class process:
        @staticmethod
        def poll():
            return None

    def open_document(self, relative_path: str) -> dict[str, str]:
        return {"uri": f"file:///repo/{relative_path}"}

    def request(self, method: str, params: dict, timeout: float = 0) -> object:
        if method == "rust-analyzer/analyzerStatus":
            return "Workspaces:\nLoaded 0 packages across 0 workspaces."
        return None


def silent_provider(timeout: float = 0.2) -> RustSemanticProvider:
    provider = RustSemanticProvider.__new__(RustSemanticProvider)
    provider.repo = Path("/repo")
    provider.lsp = SilentLsp()
    provider.readiness_timeout = timeout
    provider._ready_positions = {}
    return provider


class RustAnalyzerNotReadyTest(unittest.TestCase):
    def test_readiness_timeout_is_typed_with_next_step_and_native_evidence(self):
        with self.assertRaises(RustAnalyzerNotReady) as raised:
            silent_provider().ensure_position_ready(POSITION)
        error = raised.exception
        self.assertIsInstance(error, TimeoutError)  # existing TimeoutError handlers still catch it
        self.assertEqual(error.code, "RUST_ANALYZER_NOT_READY")
        self.assertIn("Next:", error.detail)
        self.assertLessEqual(len(error.detail), 320)  # the public message keeps the next step
        self.assertNotIn("/repo", error.detail)
        evidence = error.diagnostic["rustAnalyzer"]
        self.assertEqual(evidence["lastProbe"]["definitionCount"], 0)
        self.assertEqual(evidence["serverStatus"]["health"], "error")
        self.assertIn("Loaded 0 packages", evidence["analyzerStatus"])
        self.assertEqual(evidence["stderrTail"], ["ERROR failed to load workspace"])
        self.assertEqual(evidence["serverMessages"][0]["message"], "FetchWorkspaceError: fake")
        self.assertEqual(evidence["filesExclude"], ["node_modules"])

    def test_operation_service_prints_a_refusal_not_a_traceback(self):
        try:
            silent_provider().ensure_position_ready(POSITION)
        except RustAnalyzerNotReady as error:
            refusal = error
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory, "intent.json")
            source.write_text("{}", encoding="utf-8")
            argv = ["svc", "preview-public", "--repo", directory, "--state-dir", directory, "--input", str(source)]
            stdout = io.StringIO()
            with patch.object(sys, "argv", argv), \
                    patch.object(service_module.OperationService, "__init__", lambda self, *a: None), \
                    patch.object(service_module.OperationService, "preview_public", side_effect=refusal), \
                    contextlib.redirect_stdout(stdout):
                code = service_module.main()
        self.assertEqual(code, 8)
        printed = json.loads(stdout.getvalue())
        self.assertEqual(printed["status"], "REFUSED")
        self.assertEqual(printed["reason"], "RUST_ANALYZER_NOT_READY")
        self.assertIn("Next:", printed["detail"])
        self.assertNotIn("evidence", printed)
        self.assertEqual(printed["diagnostic"]["rustAnalyzer"]["lastProbe"]["definitionCount"], 0)


class NonSourceDirectoriesTest(unittest.TestCase):
    """rust-analyzer must not walk a linked dependency tree (the demo's macOS hang)."""

    def test_excludes_dependency_trees_but_keeps_tracked_rust(self):
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory, "repo")
            outside = Path(directory, "packages")
            for relative in ("src/lib.rs", "web/node_modules/pkg/index.js", "vendor/node_modules/napi/lib.rs"):
                (repo / relative).parent.mkdir(parents=True, exist_ok=True)
                (repo / relative).write_text("", encoding="utf-8")
            (outside / "typescript").mkdir(parents=True)
            (repo / ".akasha").mkdir()
            try:
                os.symlink(outside, repo / "node_modules", target_is_directory=True)
                linked = True
            except OSError:  # Windows without symlink rights
                linked = False
            subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
            subprocess.run(["git", "add", "src/lib.rs"], cwd=repo, check=True)
            subprocess.run(["git", "add", "-f", "vendor/node_modules/napi/lib.rs"], cwd=repo, check=True)
            expected = [".akasha", *(["node_modules"] if linked else []), "web/node_modules"]
            self.assertEqual(non_source_directories(repo), expected)


if __name__ == "__main__":
    unittest.main()
