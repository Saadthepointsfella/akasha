// Scan expectations v1: after every scan, cheap evidence of what should exist is compared with what the scan
// produced, and each unexplained gap is a typed diagnostic that keeps the scan below a clean READY.
// Reproduces cal.com (a Prisma schema and 128 SQL DDL migrations, 0 data objects, 1,000 of 4,988 TS files indexed)
// and saleor (Django models.py under manage.py, 0 data) whose maps reported a finished scan with a silent zero.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkScanExpectations, expectationsAttribute, type EvidenceCensus, type ProducedEvidence } from "./lib/scan-expectations-v1";
import { takeEvidenceCensus } from "./lib/scan-evidence-census-v1";
import { chooseRepositoryTerminalState, classifyScanLanes } from "./lib/real-repo-scan-policy-v1";
import { compileRenderPackV1 } from "./akasha-render-pack-v1";
import { publicStatus, publicStatusLine } from "./akasha-public-runtime-v0";

const zero = { typescript: 0, python: 0, rust: 0 };
const census = (over: Partial<EvidenceCensus> = {}): EvidenceCensus => ({
  schemaVersion: "akasha.evidence_census.v1", source: "git-ls-files", trackedFiles: 10, trackedBytes: 100,
  sourceFiles: { ...zero }, sourcePaths: { typescript: [], python: [], rust: [] }, markers: [], ...over,
});
const produced = (over: Partial<ProducedEvidence> = {}): ProducedEvidence => ({
  indexedFiles: { ...zero }, indexedPaths: { typescript: [], python: [], rust: [] }, provenCallEdges: { ...zero },
  dataObjectFiles: [], dataRaysByFamily: {}, lanes: [], requestedLanes: [], ...over,
});

// 1. A data marker with no data from it is a typed gap naming the markers and the counts.
{
  const result = checkScanExpectations(
    census({ markers: [{ family: "prisma", path: "packages/prisma/schema.prisma", root: "packages/prisma", detail: null }] }),
    produced(),
  );
  assert.equal(result.status, "gap");
  assert.equal(result.attribute, "gap:EXPECT_DATA_MARKER_WITHOUT_DATA");
  const gap = result.diagnostics[0]!;
  assert.equal(gap.code, "EXPECT_DATA_MARKER_WITHOUT_DATA");
  assert.equal(gap.check, "data_markers");
  assert.deepEqual(gap.evidence, { family: "prisma", markerPaths: ["packages/prisma/schema.prisma"], markerCount: 1, familyDataObjects: 0, familyDataRays: 0, dataObjects: 0, dataRays: 0 });
  assert.match(gap.message, /Prisma schema/);
  assert.ok("nextStep" in gap);
}

// 2. Data that comes from under the marker's root covers it (documenso: Prisma migrations parsed as SQL DDL).
{
  const result = checkScanExpectations(
    census({ markers: [{ family: "prisma", path: "packages/prisma/schema.prisma", root: "packages/prisma", detail: null }, { family: "sql", path: "packages/prisma/migrations/1/migration.sql", root: "packages/prisma/migrations/1/migration.sql", detail: "ddl" }] }),
    produced({ dataObjectFiles: ["packages/prisma/migrations/1/migration.sql"], dataRaysByFamily: { sql: 3 } }),
  );
  assert.equal(result.status, "ok", JSON.stringify(result.diagnostics));
  assert.equal(result.attribute, "ok");
}

// 3. Source files not on the map: per-language counts, the ratio, and the folders they sit in.
{
  const paths = [...Array.from({ length: 20 }, (_, i) => `apps/web/f${i}.ts`), ...Array.from({ length: 80 }, (_, i) => `packages/lib/f${i}.ts`)];
  const result = checkScanExpectations(
    census({ sourceFiles: { ...zero, typescript: 100 }, sourcePaths: { typescript: paths, python: [], rust: [] } }),
    produced({ indexedFiles: { ...zero, typescript: 20 }, indexedPaths: { typescript: paths.slice(0, 20), python: [], rust: [] }, provenCallEdges: { ...zero, typescript: 9 } }),
  );
  const gap: any = result.diagnostics.find((row) => row.code === "EXPECT_SOURCES_NOT_INDEXED");
  assert.ok(gap, JSON.stringify(result.diagnostics));
  assert.equal(gap.evidence.language, "typescript");
  assert.equal(gap.evidence.sourceFiles, 100);
  assert.equal(gap.evidence.indexedFiles, 20);
  assert.equal(gap.evidence.ratio, 0.2);
  assert.deepEqual(gap.evidence.missingTopFolders, [{ folder: "packages/lib", files: 80 }]);
  // A few skipped config files are not a gap.
  const near = checkScanExpectations(census({ sourceFiles: { ...zero, typescript: 100 } }), produced({ indexedFiles: { ...zero, typescript: 97 }, provenCallEdges: { ...zero, typescript: 9 } }));
  assert.equal(near.status, "ok", JSON.stringify(near.diagnostics));
}

// 4. Indexed files with 0 call edges reuse the lane code; a requested lane that never ran reuses its lane code
//    when it has one and is EXPECT_LANE_REQUESTED_NOT_RUN when it has none.
{
  const lanes = classifyScanLanes({
    rustPresent: true, typescriptPresent: false, pythonPresent: false, rootHasCargoProject: true, rootHasTypeScriptProject: false, rootHasPythonProject: false,
    rustSemanticRequested: true, rustSemanticCompleted: false, rustSemanticAttempted: false, rustBlockers: ["RUST_SEMANTIC_TRUST_REQUIRED"],
    typescriptSemanticCompleted: true, pythonLaneCompleted: true, calls: { state: "succeeded", byLanguage: { rust: { provenEdges: 0, callRows: 10 } } },
  });
  const result = checkScanExpectations(
    census({ sourceFiles: { ...zero, rust: 68 } }),
    produced({ indexedFiles: { ...zero, rust: 68 }, lanes, requestedLanes: ["rust:semantic", "python:semantic"] }),
  );
  assert.deepEqual(result.codes, ["RUST_ZERO_PROVEN_CALL_EDGES", "RUST_SEMANTIC_TRUST_REQUIRED", "EXPECT_LANE_REQUESTED_NOT_RUN"]);
  const edges: any = result.diagnostics[0];
  assert.equal(edges.evidence.reportedByLane, true, "the calls:rust lane already carries this code");
  const trust: any = result.diagnostics[1];
  assert.equal(trust.check, "lanes_ran");
  assert.equal(trust.nextStep, "akasha init . --trust-rust-project-load");
  const missing: any = result.diagnostics[2];
  assert.deepEqual(missing.evidence, { lane: "python-substrate", requestedAs: "python:semantic", laneCode: null, laneApplicable: false });
  assert.match(missing.message, /not detected/);
  assert.equal(expectationsAttribute(result), "gap:RUST_ZERO_PROVEN_CALL_EDGES,RUST_SEMANTIC_TRUST_REQUIRED,EXPECT_LANE_REQUESTED_NOT_RUN");
  assert.equal(expectationsAttribute(null), "unknown");
}

// 5. An expectation gap keeps an otherwise clean scan below READY.
{
  const lanes = classifyScanLanes({
    rustPresent: false, typescriptPresent: true, pythonPresent: false, rootHasCargoProject: false, rootHasTypeScriptProject: true, rootHasPythonProject: false,
    rustSemanticRequested: true, rustSemanticCompleted: false, typescriptSemanticCompleted: true, pythonLaneCompleted: true,
    calls: { state: "succeeded", byLanguage: { typescript: { provenEdges: 12, callRows: 40 } } },
  });
  assert.equal(chooseRepositoryTerminalState({ lanes, usableSubstrate: true, renderPackProduced: true, provenCallEdges: 12 }), "READY");
  assert.equal(chooseRepositoryTerminalState({ lanes, usableSubstrate: true, renderPackProduced: true, provenCallEdges: 12, expectationGaps: 1 }), "PARTIAL_READY");
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-expect-"));
const git = (cwd: string, ...args: string[]): void => { const run = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" }); assert.equal(run.status, 0, run.stderr); };
const put = (root: string, relative: string, text: string): void => { const file = path.join(root, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
try {
  // 6. The census reads tracked files with the product's skip rules, finds every marker family, and is
  //    independent of the capped detection walk: a schema beyond the walk's 4,000-file cap is still found.
  const repo = path.join(scratch, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q");
  put(repo, "src/a.ts", "export const a = () => 1;\n");
  put(repo, "node_modules/x/index.ts", "export {};\n");
  put(repo, "tools/run.py", "print(1)\n");
  put(repo, "migrations/001.sql", "-- init\nCREATE TABLE users (id int);\n");
  put(repo, "seed/data.sql", "INSERT INTO users VALUES (1);\n");
  put(repo, "crates/db/Cargo.toml", "[package]\nname='db'\n[dependencies]\nsqlx = { version = \"0.7\" }\n");
  put(repo, "manage.py", "import django\n");
  put(repo, "shop/models.py", "class Order: pass\n");
  put(repo, "drizzle.config.ts", "export default {};\n");
  for (let i = 0; i < 4_100; i++) put(repo, `aaa/bulk/f${String(i).padStart(4, "0")}.txt`, "x");
  put(repo, "zzz/prisma/schema.prisma", "model User { id Int @id }\n");
  put(repo, "untracked.ts", "export {};\n");
  git(repo, "add", "--", ":!untracked.ts");
  const taken = takeEvidenceCensus(repo);
  assert.equal(taken.source, "git-ls-files");
  assert.deepEqual(taken.sourceFiles, { typescript: 2, python: 3, rust: 0 }, "node_modules and untracked files are not counted");
  const families = Object.fromEntries(["prisma", "sql", "cargo", "django", "drizzle"].map((family) => [family, taken.markers.filter((row) => row.family === family).map((row) => row.path)]));
  assert.deepEqual(families, { prisma: ["zzz/prisma/schema.prisma"], sql: ["migrations/001.sql"], cargo: ["crates/db/Cargo.toml"], django: ["shop/models.py"], drizzle: ["drizzle.config.ts"] });

  // 7. The render pack summary carries the run's expectations, so the UI reads them where it reads the counts.
  const runRoot = path.join(scratch, "run");
  const write = (relative: string, value: unknown): void => put(runRoot, relative, Array.isArray(value) ? value.map((row) => JSON.stringify(row)).join("\n") + "\n" : JSON.stringify(value, null, 2));
  write("akasha-repo-source.v0.json", { sourceCommit: "0123456789abcdef0123456789abcdef01234567", sourceDirty: false, capturedAt: "2026-12-01T00:00:00.000Z" });
  write("repo-scan-manifest.v0.json", { schemaVersion: "akasha.repo_scan_manifest.v1", sourceCommit: "0123456789abcdef0123456789abcdef01234567", sourceDirty: false, capturedAt: "2026-12-01T00:00:00.000Z", repo: { safeRepoSlug: "expect-fixture" }, terminalState: "PARTIAL_READY" });
  write("calls/v1/calls_edges.ndjson", [{ caller: { file: "src/a.ts", symbolId: "a#f", name: "f" }, callee: { file: "src/b.ts", symbolId: "b#g", name: "g" }, callCount: 1, tier: "scip_typescript" }]);
  write("calls/v1/calls_abstains.ndjson", []);
  write("calls/v1/calls_summary.json", { provenCallEdges: 1, provenCallSites: 1, uniqueCallers: 1, uniqueCallees: 1, dynamicAbstainSites: 0, externalCalleeSites: 0, unresolvedReferenceSites: 0, coverageExcludedSites: 0, callerContextGaps: 0, nonCallableTargetSites: 0, dispatchAbstainSites: 0 });
  const expectations = checkScanExpectations(census({ markers: [{ family: "prisma", path: "prisma/schema.prisma", root: "prisma", detail: null }] }), produced());
  write("scan-expectations.v1.json", expectations);
  compileRenderPackV1({ runRoot });
  const summary = JSON.parse(fs.readFileSync(path.join(runRoot, "render-pack", "v1", "render_pack_summary.json"), "utf8"));
  assert.equal(summary.expectations?.attribute, "gap:EXPECT_DATA_MARKER_WITHOUT_DATA", "render_pack_summary.json carries the expectations attribute");
  assert.equal(summary.expectations?.diagnostics?.[0]?.code, "EXPECT_DATA_MARKER_WITHOUT_DATA");
  const renderManifest = JSON.parse(fs.readFileSync(path.join(runRoot, "render-pack", "v1", "render_pack_manifest.v1.json"), "utf8"));
  assert.ok(renderManifest.sourceArtifacts.some((row: any) => row.path === "scan-expectations.v1.json"), "the expectations file is a hashed render-pack source");

  // 8. akasha status reports the expectations of the current index, in JSON and in its one human line.
  const stateRoot = path.join(scratch, "state");
  const env = { ...process.env, AKASHA_STATE_ROOT: stateRoot };
  const before: any = publicStatus(repo, env);
  put(path.join(stateRoot, "repos", String(before.repoId), "index"), "current.json", JSON.stringify({ schemaVersion: "akasha.public_index.v0", indexId: "IDX-FIXTURE", repoId: before.repoId, repositoryIdentity: before.repositoryIdentity, runRoot: runRoot.replaceAll("\\", "/"), status: "PARTIAL_READY", readinessState: "INDEX_PARTIAL_PINNED", repositoryStatus: "PARTIAL_READY", diagnostics: [] }));
  const status: any = publicStatus(repo, env);
  assert.equal(status.expectations?.attribute, "gap:EXPECT_DATA_MARKER_WITHOUT_DATA");
  const line = publicStatusLine(status);
  assert.ok(!line.includes("\n"), "one line");
  assert.match(line, /PARTIAL_READY/);
  assert.match(line, /expectations gap: EXPECT_DATA_MARKER_WITHOUT_DATA/);

  // 9. akasha doctor --json shows the same expectations for the repository's current index.
  const cli = spawnSync(process.execPath, ["--import", "tsx", path.join(__dirname, "akasha-cli-entry-v0.ts"), "doctor", "--repo", repo, "--json"], { encoding: "utf8", env, cwd: path.resolve(__dirname, ".."), timeout: 180_000 });
  const doctor = JSON.parse(cli.stdout.slice(cli.stdout.indexOf("{"), cli.stdout.lastIndexOf("}") + 1));
  assert.equal(doctor.map?.expectations?.attribute, "gap:EXPECT_DATA_MARKER_WITHOUT_DATA", cli.stderr);
  assert.equal(doctor.map?.indexId, "IDX-FIXTURE");
  console.log(JSON.stringify({ verdict: "SCAN_EXPECTATIONS_V1_PASS", codes: expectations.codes }, null, 2));
} finally { fs.rmSync(scratch, { recursive: true, force: true }); }
