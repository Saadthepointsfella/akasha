// The installed CLI runs the scan child in the state workspace, where no adapters/ directory exists.
// The orchestration plan must still resolve every adapter whose dispatcher is compiled into the scan;
// otherwise Prisma/Supabase/Django/SQLAlchemy become candidateAdapterId "none" and never dispatch.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RepoDetection, RepoDetectionSignal, ToolchainReport } from "./repo-scan-artifacts-v0";
import type { ResolvedRepoInput } from "./repo-source-resolver-v0";

const scriptsDir = __dirname;
const packagedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-packaged-cwd-"));
const repo = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-packaged-repo-"));
const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-packaged-out-"));
fs.mkdirSync(path.join(outRoot, "data-inventory"), { recursive: true });
fs.writeFileSync(path.join(outRoot, "data-inventory/akasha-data-objects.json"), "[{\"data_object_id\":\"repo-data:table:x\"}]\n");

// Simulate the packaged scan child: cwd has no adapters/ directory. The module is loaded after chdir
// because the packaged child loads it with that cwd.
process.chdir(packagedCwd);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { buildAdapterPlanForResolvedRepo } = require(path.join(scriptsDir, "repo-orchestrator-plan-v0")) as typeof import("./repo-orchestrator-plan-v0");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { REPO_CAPABILITIES } = require(path.join(scriptsDir, "repo-capability-registry-v0")) as typeof import("./repo-capability-registry-v0");

const resolved = {
  sourceKind: "local", workingTreePath: repo, originalInput: repo, safeRepoSlug: "packaged-registry", checkoutMode: "existing_local",
  allowNetwork: false, installMode: "none", resolvedAt: "2026-12-03T00:00:00.000Z", sourceCommit: null, sourceDirty: false,
  capturedAt: "2026-12-03T00:00:00.000Z", warnings: [],
} as unknown as ResolvedRepoInput;
const surface = (name: string, surfaceKind: RepoDetectionSignal["surfaceKind"]): RepoDetectionSignal => ({
  id: `surface:${name}`, surfaceKind, name, detector: "fixture", matchedFiles: [], confidence: "high", supportStatus: "supported", evidenceRefs: [`fixture:${name}`], consequence: "fixture",
});
const expected: Array<[string, RepoDetectionSignal["surfaceKind"], string]> = [
  ["Prisma schema", "schema_source", "prisma"],
  ["Prisma", "data_bridge", "prisma"],
  ["Supabase JS", "data_bridge", "supabase-postgres"],
  ["Django", "framework", "django-orm"],
  ["SQLAlchemy", "data_bridge", "sqlalchemy"],
  ["Drizzle", "data_bridge", "drizzle"],
  ["Raw SQL files", "schema_source", "raw-sql"],
  ["Rust SQLx", "data_bridge", "rust-sqlx"],
  ["Python", "language", "python-language-ast"],
  ["TypeScript/JavaScript", "language", "typescript-language"],
  ["Rust", "language", "rust-language"],
];
const detection: RepoDetection = {
  schemaVersion: "akasha.repo_detection.v0", generatedFromSourceReadOnly: true,
  repo: { safeRepoSlug: "packaged-registry", workingTreePath: repo },
  detections: expected.map(([name, kind]) => surface(name, kind)),
  counts: { supported: expected.length, unsupported: 0, blocked: 0, unknown: 0 }, caveats: [],
};
const toolchain: ToolchainReport = { schemaVersion: "akasha.toolchain_report.v0", installMode: "none", noInstallDefault: true, checks: [], counts: { available: 0, missing: 0, blocked: 0, notChecked: 0 }, caveats: [] };

const plan = buildAdapterPlanForResolvedRepo({ resolved, detection, toolchain, outRoot });
for (const [name, , adapterId] of expected) {
  const entry = plan.entries.find((row) => row.surfaceName === name);
  assert.ok(entry, `plan entry for ${name}`);
  assert.equal(entry.candidateAdapterId, adapterId, `${name} resolves to ${adapterId} without an adapters/ directory`);
  assert.notEqual(entry.supportStatus, "unsupported", `${name} is not reported unsupported in the packaged plan`);
}
const prisma = plan.entries.find((row) => row.surfaceName === "Prisma")!;
assert.equal(prisma.adapterSlot, "data_bridge", "Prisma call-site dispatch is a data_bridge entry (the scan dispatch filters on it)");
assert.equal(prisma.dispatchDecision, "run", "Prisma call-site dispatch runs when DATA inventory exists");
const supabase = plan.entries.find((row) => row.surfaceName === "Supabase JS")!;
assert.equal(supabase.dispatchDecision, "run", "Supabase dispatch runs when DATA inventory exists");

const prismaCapability = REPO_CAPABILITIES.find((row) => row.id === "prisma-data-bridge");
assert.ok(prismaCapability, "REPO_CAPABILITIES declares prisma-data-bridge (the scan emits events for it)");
assert.deepEqual(prismaCapability.supportedSignals, ["Prisma"]);
assert.equal(prismaCapability.canEmitAcceptedDataRays, true);
assert.equal(prismaCapability.fixtureBound, false);

process.chdir(scriptsDir);
for (const dir of [packagedCwd, repo, outRoot]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
console.log("REPO_ORCHESTRATOR_PACKAGED_REGISTRY_V1_PASS");
