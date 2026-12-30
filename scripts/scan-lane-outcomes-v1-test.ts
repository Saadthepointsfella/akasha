// Every lane outcome carries a stable typed code and, where the user can act, a one-line next step.
// Reproduces the vaultwarden losses: trust hidden behind the provider check, "did not complete" for a lane that
// was never attempted, explicit LEXICAL with no diagnostic, the real SCIP blocker replaced by a generic code,
// TypeScript without a tsconfig reported as OPTIONAL_LANE_FAILED with no detail, Python's 0 edges never
// diagnosed, and a CALLS builder failure that never reached the lanes.
import assert from "node:assert/strict";
import { classifyScanLanes, laneDiagnostics, resolvePackagedRustProfile, type ScanLane } from "./lib/real-repo-scan-policy-v1";

const IDENT = /^[A-Z][A-Z0-9_]*$/;
const ready = (name: string) => ({ status: "READY", path: `/tools/${name}`, version: `${name} 1.0`, provenance: "test" });
const missing = { status: "BLOCKED", path: null, version: null, provenance: "PATH", reason: "RUST_ANALYZER_BINARY_MISSING" };
const base = {
  rustPresent: true, typescriptPresent: true, pythonPresent: true,
  rootHasCargoProject: true, rootHasTypeScriptProject: false, rootHasPythonProject: false,
  rustSemanticRequested: true, rustSemanticCompleted: false,
  typescriptSemanticCompleted: false, pythonLaneCompleted: true,
};
const lane = (lanes: ScanLane[], id: string) => { const found = lanes.find((row) => row.id === id); assert.ok(found, `lane ${id} missing`); return found; };
const diag = (lanes: ScanLane[], code: string) => { const found = laneDiagnostics(lanes).find((row) => row.code === code); assert.ok(found, `diagnostic ${code} missing: ${JSON.stringify(laneDiagnostics(lanes))}`); return found; };

// 1. Analyzer missing AND trust missing: both blockers survive, trust is not hidden behind the provider.
{
  const profile = resolvePackagedRustProfile({ rustPresent: true, trustState: "TRUST_REQUIRED", rustAnalyzer: missing, cargo: ready("cargo"), rustc: ready("rustc") });
  assert.deepEqual(profile.fallbackReasons, ["RUST_SEMANTIC_TRUST_REQUIRED", "RUST_SEMANTIC_PROVIDER_UNAVAILABLE"]);
  assert.equal(profile.fallbackReason, "RUST_SEMANTIC_TRUST_REQUIRED");
}

// 2. Rust semantic not attempted because trust is required: typed code, "not attempted", trust next step.
{
  const lanes = classifyScanLanes({ ...base, rustSemanticAttempted: false, rustBlockers: ["RUST_SEMANTIC_TRUST_REQUIRED"], rustFailureReason: "RUST_SEMANTIC_TRUST_REQUIRED", rustToolchain: "1.100.0" });
  const rust = lane(lanes, "rust-semantic");
  assert.equal(rust.code, "RUST_SEMANTIC_TRUST_REQUIRED");
  assert.equal(rust.attempted, false);
  assert.equal(rust.nextStep, "akasha init . --trust-rust-project-load");
  const d = diag(lanes, "RUST_SEMANTIC_TRUST_REQUIRED");
  assert.doesNotMatch(d.message, /did not complete/, "a lane that was never attempted must not say it did not complete");
  assert.match(d.message, /not attempted/);
  assert.equal(d.nextStep, "akasha init . --trust-rust-project-load");
}

// 3. Both blockers: one diagnostic whose next step names both actions, with the pinned toolchain.
{
  const lanes = classifyScanLanes({ ...base, rustSemanticAttempted: false, rustBlockers: ["RUST_SEMANTIC_TRUST_REQUIRED", "RUST_SEMANTIC_PROVIDER_UNAVAILABLE"], rustFailureReason: "RUST_SEMANTIC_TRUST_REQUIRED", rustToolchain: "1.100.0" });
  const d = diag(lanes, "RUST_SEMANTIC_TRUST_REQUIRED");
  assert.match(String(d.nextStep), /akasha init \. --trust-rust-project-load/);
  assert.match(String(d.nextStep), /rustup component add rust-analyzer --toolchain 1\.100\.0/);
  assert.match(d.message, /RUST_SEMANTIC_PROVIDER_UNAVAILABLE/, "the second blocker is named in the message");
}

// 4. Explicit LEXICAL is still a typed outcome with a way back, even though it is not a failure.
{
  const lanes = classifyScanLanes({ ...base, rustSemanticRequested: false, rustSemanticAttempted: false, rustBlockers: ["RUST_LEXICAL_EXPLICIT"], rustFailureReason: "RUST_LEXICAL_EXPLICIT" });
  const d = diag(lanes, "RUST_LEXICAL_EXPLICIT");
  assert.equal(d.nextStep, "akasha rescan . --analyzer-mode AUTO");
}

// 5. Attempted SCIP that failed: the runner's own blocker code reaches the lane, its detail survives.
{
  const lanes = classifyScanLanes({ ...base, rustSemanticAttempted: true, rustFailureReason: "RUST_SCIP_HOST_BUILD_CONTEXT_FAILED: error: failed to run `cargo metadata`", rustToolchain: "1.100.0" });
  const rust = lane(lanes, "rust-semantic");
  assert.equal(rust.code, "RUST_SCIP_HOST_BUILD_CONTEXT_FAILED");
  assert.match(String(rust.detail), /cargo metadata/);
  assert.match(String(rust.nextStep), /cargo metadata/);
  assert.match(diag(lanes, "RUST_SCIP_HOST_BUILD_CONTEXT_FAILED").message, /did not complete/);
  const lowercase = classifyScanLanes({ ...base, rustSemanticAttempted: true, rustFailureReason: "blocked_rust_scip_projection_failed" });
  assert.equal(lane(lowercase, "rust-semantic").code, "RUST_SCIP_PROJECTION_FAILED");
}

// 6. TypeScript with no usable tsconfig: typed code + tsconfig next step, not OPTIONAL_LANE_FAILED with null detail.
{
  const lanes = classifyScanLanes({ ...base, rustSemanticCompleted: true, typescriptBlockedReason: "blocked_no_indexable_ts_config" });
  const ts = lane(lanes, "typescript-semantic");
  assert.equal(ts.code, "TYPESCRIPT_TSCONFIG_MISSING");
  assert.match(String(ts.nextStep), /tsconfig\.json/);
}

// 7. CALLS: per-language zero edges and a failed builder become lane diagnostics with typed codes.
{
  const byLanguage = { rust: { provenEdges: 0, callRows: 20180, unresolvedRef: 18483, callerGap: 1697, dynamicAbstain: 0 }, python: { provenEdges: 0, callRows: 61, unresolvedRef: 6, callerGap: 36, dynamicAbstain: 19 }, typescript: { provenEdges: 0, callRows: 6891, unresolvedRef: 1936, callerGap: 138, dynamicAbstain: 4788 } };
  const lanes = classifyScanLanes({ ...base, rustSemanticAttempted: false, rustBlockers: ["RUST_SEMANTIC_TRUST_REQUIRED"], rustFailureReason: "RUST_SEMANTIC_TRUST_REQUIRED", typescriptBlockedReason: "blocked_no_indexable_ts_config", calls: { state: "succeeded", byLanguage } });
  const py = diag(lanes, "PYTHON_ZERO_PROVEN_CALL_EDGES");
  assert.match(py.message, /61 call sites/);
  const rust = diag(lanes, "RUST_ZERO_PROVEN_CALL_EDGES");
  assert.match(rust.message, /RUST_SEMANTIC_TRUST_REQUIRED/, "zero-edge diagnostic names the upstream cause");
  assert.equal(rust.nextStep, "akasha init . --trust-rust-project-load");
  assert.equal(diag(lanes, "TYPESCRIPT_ZERO_PROVEN_CALL_EDGES").nextStep, lane(lanes, "typescript-semantic").nextStep);

  const failed = classifyScanLanes({ ...base, rustSemanticCompleted: true, typescriptPresent: false, pythonPresent: false, calls: { state: "failed", blockerCode: "CALLS_LAUNCHER_FAILED", detail: "CALLS_LAUNCHER_FAILED: exit=1; ENOSPC: no space left on device" } });
  const callsLane = lane(failed, "calls-postpass");
  assert.equal(callsLane.code, "CALLS_LAUNCHER_FAILED");
  assert.equal(callsLane.requested && callsLane.attempted && !callsLane.completed, true);
  assert.match(String(diag(failed, "CALLS_LAUNCHER_FAILED").nextStep), /disk space/);
}

// 8. Every diagnostic: identifier code, a lane, and an explicit nextStep field (string or null).
{
  const lanes = classifyScanLanes({ ...base, rustSemanticAttempted: true, rustFailureReason: "rust-analyzer exited before writing an index.", pythonLaneCompleted: false, pythonBlockedReason: "python_ast_failed", typescriptBlockedReason: "overlay_crashed_exit_3", calls: { state: "skipped", skipReason: "no_semantic_references", byLanguage: {} } });
  const diagnostics = laneDiagnostics(lanes);
  assert.ok(diagnostics.length >= 4);
  for (const d of diagnostics) {
    assert.match(d.code, IDENT, `diagnostic code must be an identifier: ${d.code}`);
    assert.ok("nextStep" in d, `diagnostic ${d.code} lacks a nextStep field`);
    assert.ok(typeof d.lane === "string" && d.lane.length > 0, `diagnostic ${d.code} lacks its lane`);
  }
  assert.equal(lane(lanes, "typescript-semantic").code, "TYPESCRIPT_SCIP_CRASHED");
  assert.equal(lane(lanes, "python-substrate").code, "PYTHON_SUBSTRATE_FAILED");
  assert.equal(lane(lanes, "calls-postpass").code, "CALLS_POSTPASS_NO_SEMANTIC_REFERENCES");
}
console.log("SCAN_LANE_OUTCOMES_V1_PASS");
