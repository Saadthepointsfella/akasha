// A detected language that ends with 0 proven call edges never yields a clean READY, the zero is always
// explained by a typed diagnostic, and the public JSON keeps the real terminal state.
// Reproduces vaultwarden: 0 call edges with a failed optional lane returned PARTIAL_READY (the zero hidden),
// TOPOLOGY_ONLY_READY carried no diagnostic, publicScan collapsed both into status READY / INDEX_READY_PINNED,
// init exited 0 whatever the index state, and the setup proposal never mentioned trust when the analyzer was missing.
import assert from "node:assert/strict";
import { chooseRepositoryTerminalState, classifyScanLanes, zeroEdgeDiagnostic } from "./lib/real-repo-scan-policy-v1";
import { indexUsable, publicIndexState, publicInitExitCode, rustSetupProposal } from "./akasha-public-runtime-v0";

const base = {
  rustPresent: true, typescriptPresent: true, pythonPresent: false,
  rootHasCargoProject: true, rootHasTypeScriptProject: false, rootHasPythonProject: false,
  rustSemanticRequested: true, rustSemanticCompleted: false, rustSemanticAttempted: false, rustBlockers: ["RUST_SEMANTIC_TRUST_REQUIRED"],
  typescriptSemanticCompleted: false, typescriptBlockedReason: "blocked_no_indexable_ts_config", pythonLaneCompleted: true,
};

// 1. Zero edges outranks a failed optional lane: the map has no calls, so it is topology only.
{
  const lanes = classifyScanLanes({ ...base, calls: { state: "succeeded", byLanguage: { rust: { provenEdges: 0, callRows: 20180 }, typescript: { provenEdges: 0, callRows: 6891 } } } });
  assert.equal(chooseRepositoryTerminalState({ lanes, usableSubstrate: true, renderPackProduced: true, provenCallEdges: 0 }), "TOPOLOGY_ONLY_READY");
  assert.equal(zeroEdgeDiagnostic(lanes, 0), null, "per-language diagnostics already explain the zero");
}

// 2. One language with edges, another with none: never a clean READY.
{
  const lanes = classifyScanLanes({ ...base, rustSemanticCompleted: true, typescriptSemanticCompleted: true, typescriptBlockedReason: null, calls: { state: "succeeded", byLanguage: { rust: { provenEdges: 1158, callRows: 20180 }, typescript: { provenEdges: 0, callRows: 6891 } } } });
  assert.equal(chooseRepositoryTerminalState({ lanes, usableSubstrate: true, renderPackProduced: true, provenCallEdges: 1158 }), "PARTIAL_READY");
}

// 3. TOPOLOGY_ONLY_READY with no language lanes still carries a typed diagnostic.
{
  const lanes = classifyScanLanes({ ...base, rustPresent: false, typescriptPresent: false, rustBlockers: [], typescriptBlockedReason: null, calls: { state: "skipped", skipReason: "no_detected_stack" } });
  assert.equal(chooseRepositoryTerminalState({ lanes, usableSubstrate: true, renderPackProduced: true, provenCallEdges: 0 }), "TOPOLOGY_ONLY_READY");
  const diagnostic = zeroEdgeDiagnostic(lanes, 0);
  assert.equal(diagnostic?.code, "CALLS_GRAPH_EMPTY");
  assert.ok(diagnostic && "nextStep" in diagnostic);
  assert.equal(zeroEdgeDiagnostic(lanes, 5), null);
}

// 4. The public index keeps the real terminal state.
{
  assert.deepEqual(publicIndexState({ repositoryStatus: "PARTIAL_READY", usableSubstrate: true, usableWorktree: false, dirty: false }), { status: "PARTIAL_READY", readinessState: "INDEX_PARTIAL_PINNED" });
  assert.deepEqual(publicIndexState({ repositoryStatus: "TOPOLOGY_ONLY_READY", usableSubstrate: true, usableWorktree: false, dirty: true }), { status: "TOPOLOGY_ONLY_READY", readinessState: "INDEX_TOPOLOGY_ONLY_WORKTREE" });
  assert.deepEqual(publicIndexState({ repositoryStatus: "READY", usableSubstrate: true, usableWorktree: false, dirty: false }), { status: "READY", readinessState: "INDEX_READY_PINNED" });
  assert.deepEqual(publicIndexState({ repositoryStatus: "INCOMPLETE", usableSubstrate: true, usableWorktree: false, dirty: false }), { status: "INCOMPLETE", readinessState: "INDEX_INCOMPLETE" });
  assert.deepEqual(publicIndexState({ repositoryStatus: "FAILED", usableSubstrate: false, usableWorktree: false, dirty: false }), { status: "FAILED", readinessState: "INDEX_FAILED" });
  for (const status of ["READY", "PARTIAL_READY", "TOPOLOGY_ONLY_READY"] as const) assert.equal(indexUsable(status), true, status);
  for (const status of ["INCOMPLETE", "FAILED", "STALE"] as const) assert.equal(indexUsable(status), false, status);
}

// 5. init exits with the terminal state's documented code, and never exits 0 without a status.
{
  assert.equal(publicInitExitCode({ status: "INDEX_TOPOLOGY_ONLY_PINNED", index: { repositoryStatus: "TOPOLOGY_ONLY_READY" } }), 0);
  assert.equal(publicInitExitCode({ status: "INDEX_INCOMPLETE", index: { repositoryStatus: "INCOMPLETE" } }), 2);
  assert.equal(publicInitExitCode({ status: "INDEX_FAILED", index: { repositoryStatus: "FAILED" } }), 3);
  assert.equal(publicInitExitCode({ status: "INDEX_FAILED", index: {} }), 3, "a missing terminal state is a failure, not 0");
  assert.equal(publicInitExitCode({ status: "INSPECTED", index: null }), 0);
}

// 6. The setup proposal names trust whenever it is missing, and the exact toolchain for the analyzer.
{
  const missingAnalyzer = rustSetupProposal({ trustCurrent: false, rustupReady: true, analyzer: { status: "BLOCKED", reason: "RUST_ANALYZER_BINARY_MISSING", fallback: { code: "RUST_ANALYZER_PINNED_TOOLCHAIN_COMPONENT_MISSING", pinnedToolchain: "1.100.0", usedToolchain: null, nextStep: "rustup component add rust-analyzer --toolchain 1.100.0" } } });
  const trust = missingAnalyzer.find((row) => row.id === "rust-project-load");
  assert.ok(trust, "trust is proposed even while the analyzer is missing");
  assert.equal(trust.command, "akasha init . --trust-rust-project-load");
  assert.equal(missingAnalyzer.find((row) => row.id === "rust-analyzer")?.command, "rustup component add rust-analyzer --toolchain 1.100.0");

  const fellBack = rustSetupProposal({ trustCurrent: true, rustupReady: true, analyzer: { status: "READY", reason: null, fallback: { code: "RUST_ANALYZER_PINNED_TOOLCHAIN_COMPONENT_MISSING", pinnedToolchain: "1.100.0", usedToolchain: "default", nextStep: "rustup component add rust-analyzer --toolchain 1.100.0" } } });
  const pinned = fellBack.find((row) => row.reason === "RUST_ANALYZER_PINNED_TOOLCHAIN_COMPONENT_MISSING");
  assert.ok(pinned, "a default-toolchain fallback is disclosed");
  assert.equal(pinned.status, "OPTIONAL");
  assert.equal(pinned.command, "rustup component add rust-analyzer --toolchain 1.100.0");
  assert.equal(fellBack.some((row) => row.id === "rust-project-load"), false);
}
console.log("SCAN_TERMINAL_STATE_V1_PASS");
