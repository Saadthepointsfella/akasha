import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { diagnoseRepoScanManifest, terminalContract, writeTerminalRepoScanManifest } from "./lib/repo-scan-manifest-v1";
import { emitScanCompletion, readScanCompletion } from "./lib/scan-completion-v0";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-terminal-manifest-"));
const makeManifest = (complete: boolean) => ({
  schemaVersion: "akasha.repo_scan_manifest.v1",
  verdict: complete ? "REPO_RENDER_PACK_READY_WITH_SCOPED_GAPS" : "INCOMPLETE_WITH_DIAGNOSTICS",
  scanVerdict: complete ? "REPO_RENDER_PACK_READY_WITH_SCOPED_GAPS" : "INCOMPLETE_WITH_DIAGNOSTICS",
  ...terminalContract({
    complete,
    usableSubstrate: true,
    diagnostics: complete ? [] : [{ code: "RENDER_PACK_PROVENANCE_INCOMPLETE", message: "source commit missing", phase: "render_pack" }],
  }),
  pipelineVersion: { gitDescribe: "fixture", bundleSha256: "A".repeat(64), bundlePath: "fixture.cjs", artifactKind: "cjs_bundle" },
  sourceCommit: complete ? "abc123" : null,
  sourceDirty: !complete,
  capturedAt: "2026-08-17T00:00:00.000Z",
  renderPackProduced: complete,
  machineReadable: complete
    ? { citable: true, flags: [], citationStatus: "CITABLE" }
    : { citable: false, flags: ["SCAN_INCOMPLETE"], citationStatus: "INCOMPLETE_SCAN" },
});

try {
  const incomplete = makeManifest(false);
  const manifestPath = writeTerminalRepoScanManifest(root, incomplete);
  assert.equal(fs.existsSync(manifestPath), true, "incomplete terminal state writes a manifest");
  const incompleteCompletion = emitScanCompletion({ runRoot: root, manifest: incomplete, substrateDegraded: false, diagnostics: incomplete.diagnostics });
  assert.equal(incompleteCompletion.status, "INCOMPLETE");
  assert.equal(incompleteCompletion.terminalExitCode, 2);
  assert.equal(readScanCompletion(root)?.terminalState, "INCOMPLETE");
  const diagnosis = diagnoseRepoScanManifest(root);
  assert.equal(diagnosis.citable, false);
  assert.deepEqual(diagnosis.flags, ["SCAN_INCOMPLETE"]);
  assert.match(diagnosis.message, /RENDER_PACK_PROVENANCE_INCOMPLETE.*render_pack/);

  fs.mkdirSync(path.join(root, "render-pack", "v1"), { recursive: true });
  fs.writeFileSync(path.join(root, "render-pack", "v1", "render_pack_manifest.v1.json"), "{}\n", "utf8");
  const complete = makeManifest(true);
  writeTerminalRepoScanManifest(root, complete);
  const completeCompletion = emitScanCompletion({ runRoot: root, manifest: complete, substrateDegraded: false });
  assert.equal(completeCompletion.status, "COMPLETE");
  assert.equal(completeCompletion.terminalExitCode, 0);
  assert.equal(diagnoseRepoScanManifest(root).citable, true);

  assert.throws(() => writeTerminalRepoScanManifest(root, { schemaVersion: "akasha.repo_scan_manifest.v1" }), /SCAN_TERMINAL_MANIFEST_CONTRACT_INVALID/);
  console.log("INCOMPLETE_SCAN_MANIFEST_CONTRACT_V0_PASS terminalStates=2 completeExit=0 incompleteExit=2 manifestWritten=2 statusAgreement=true");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
