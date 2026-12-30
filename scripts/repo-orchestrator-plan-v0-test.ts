import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildAdapterPlanForResolvedRepo } from "./repo-orchestrator-plan-v0";
import type { RepoDetection, ToolchainReport } from "./repo-scan-artifacts-v0";
import type { ResolvedRepoInput } from "./repo-source-resolver-v0";

const root = path.resolve(".tmp/repo-orchestrator-plan-v0-test");
const repo = path.join(root, "repo");
const outRoot = path.join(root, "out");
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(path.join(outRoot, "data-inventory"), { recursive: true });
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(outRoot, "data-inventory/akasha-data-objects.json"), "[{\"id\":\"table:users\"}]\n");

const resolved: ResolvedRepoInput = {
  sourceKind: "local",
  workingTreePath: repo,
  originalInput: repo,
  safeRepoSlug: "raw-sql-fixture",
  checkoutMode: "existing_local",
  allowNetwork: false,
  installMode: "none",
  resolvedAt: "2026-08-31T00:00:00.000Z",
  sourceCommit: null,
  sourceDirty: false,
  capturedAt: "2026-08-31T00:00:00.000Z",
  warnings: [],
};
const detection: RepoDetection = {
  schemaVersion: "akasha.repo_detection.v0",
  generatedFromSourceReadOnly: true,
  repo: { safeRepoSlug: resolved.safeRepoSlug, workingTreePath: repo },
  detections: [{
    id: "surface:raw-sql",
    surfaceKind: "data_bridge",
    name: "Raw SQL files",
    detector: "fixture",
    matchedFiles: ["schema.sql"],
    confidence: "high",
    supportStatus: "supported",
    evidenceRefs: ["schema.sql:1"],
    consequence: "Static SQL relationships may be dispatched.",
  }],
  counts: { supported: 1, unsupported: 0, blocked: 0, unknown: 0 },
  caveats: [],
};
const toolchain: ToolchainReport = {
  schemaVersion: "akasha.toolchain_report.v0",
  installMode: "none",
  noInstallDefault: true,
  checks: [],
  counts: { available: 0, missing: 0, blocked: 0, notChecked: 0 },
  caveats: [],
};

const plan = buildAdapterPlanForResolvedRepo({ resolved, detection, toolchain, outRoot });
const rawSql = plan.entries.find((row) => row.candidateAdapterId === "raw-sql");
assert.ok(rawSql, "packaged intrinsic raw-SQL adapter must be discoverable without adapters/");
assert.equal(rawSql.supportStatus, "dispatch_ready");
assert.equal(rawSql.dispatchDecision, "run");
console.log("PACKAGED_RAW_SQL_PLAN_PASS");
