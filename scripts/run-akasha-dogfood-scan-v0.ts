// Akasha Dogfood SaaS scan command v0.
//
//   pnpm akasha:dogfood:scan:v0 -- --repo <path-to-saas-repo> --ref <branch-or-sha>
//
// Resolves <ref> to an immutable commit SHA, materializes a CLEAN git-worktree snapshot at that SHA
// (never scans the dirty working tree), runs the EXISTING scan spine on the snapshot inside a
// KILLABLE child process with a parent timeout, validates, builds the unknownRole sidecar, runs a
// serve-ready + verified-only moat check, and promotes current.json ONLY on full success.
//
// Failed / timed_out / partial runs never update current.json (previous success is preserved).
// The source commit is the only source of verified topology. canPresentAsCompleteGraph=false always.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promoteCurrent, currentPathFor, readCurrent, dogfoodRepoRoot, type DogfoodRunStatus } from "./dogfood-current-contract-v0";
import { buildUnknownRoles } from "./build-universal-unknown-roles-v0";
import { detectPackageManager } from "./lib/package-manager-detect-v0";
import { readVerifiedTopology, listUnknowns, autocomplete, writeInferred, canonicalJson } from "./mcp-topology-reader-v0";
import { ensureUiForCompletedScan } from "./akasha-ui-backend-v0";

type Json = Record<string, any>;
const ROOT = process.cwd();
const ISO = () => new Date().toISOString();

interface Args {
  repo: string; ref: string; allowNetwork: boolean; rustScanMode: string; pythonScanMode: string;
  scanTimeoutMs: number; wedgeFixture: boolean; wedgeTimeoutMs: number;
}
function parseArgs(): Args {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const get = (n: string): string | undefined => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const has = (n: string): boolean => argv.includes(n);
  return {
    repo: get("--repo") || "", ref: get("--ref") || "HEAD",
    allowNetwork: String(get("--allow-network") || "false").toLowerCase() === "true",
    rustScanMode: get("--rust-scan-mode") || "no-install", pythonScanMode: get("--python-scan-mode") || "ast",
    scanTimeoutMs: Number(get("--scan-timeout-ms") || 600_000),
    wedgeFixture: has("--wedge-fixture"), wedgeTimeoutMs: Number(get("--wedge-timeout-ms") || 4_000),
  };
}

function git(repo: string, gitArgs: string[]): { ok: boolean; out: string; err: string } {
  const r = spawnSync("git", ["-c", `safe.directory=${repo}`, "-C", repo, ...gitArgs], { encoding: "utf8", timeout: 60_000 });
  return { ok: r.status === 0, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}
function sanitize(s: string): string { return s.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "repo"; }
function toRepoPath(p: string): string { return path.relative(ROOT, p).replace(/\\/g, "/"); }
function readJson(fp: string): Json | null { if (!fs.existsSync(fp)) return null; try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; } }
function readNdjson(fp: string): Json[] { if (!fs.existsSync(fp)) return []; const t = fs.readFileSync(fp, "utf8").trim(); return t ? t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []; }
function writeJson(fp: string, v: unknown): void { fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, `${JSON.stringify(v, null, 2)}\n`, "utf8"); }

function nodeChild(script: string, scriptArgs: string[], timeoutMs: number): { status: number | null; timedOut: boolean; stdout: string; stderr: string } {
  // Spawn node directly (not cmd/pnpm) so the parent timeout reliably kills THIS process.
  const r = spawnSync(process.execPath, ["--import", "tsx", path.join(ROOT, script), "--", ...scriptArgs], { cwd: ROOT, encoding: "utf8", timeout: timeoutMs });
  return { status: r.status, timedOut: Boolean(r.error && (r.error as any).code === "ETIMEDOUT") || r.signal === "SIGTERM", stdout: r.stdout || "", stderr: r.stderr || "" };
}

async function main(): Promise<void> {
  const args = parseArgs();
  if (!args.repo) throw new Error("Missing --repo");
  const repoAbs = path.isAbsolute(args.repo) ? args.repo : path.join(ROOT, args.repo);
  if (!fs.existsSync(path.join(repoAbs, ".git"))) throw new Error(`Not a git repo (no .git): ${args.repo}`);

  // ---- Resolve ref -> immutable SHA + record dirty state (ignored, never scanned) ----
  const sha = git(repoAbs, ["rev-parse", args.ref]).out;
  if (!/^[0-9a-f]{7,40}$/.test(sha)) throw new Error(`Could not resolve --ref ${args.ref} to a commit SHA`);
  const dirty = git(repoAbs, ["status", "--porcelain"]).out.length > 0;
  const repoId = sanitize(path.basename(repoAbs.replace(/[\\/]+$/, "")));
  const startedAt = ISO();
  const scanRunId = `${sha.slice(0, 10)}-${Date.parse(startedAt)}`;
  const runRoot = path.join(dogfoodRepoRoot(repoId), "runs", scanRunId);
  const diagDir = path.join(runRoot, "scan-diagnostics");
  const progressPath = path.join(diagDir, "phase-progress.v0.ndjson");
  fs.mkdirSync(runRoot, { recursive: true });

  let status: DogfoodRunStatus = "failed";
  let blockerCode: string | null = null;
  let validationVerdict: string | null = null;
  let serveReady = false;
  let moatHeld: boolean | "n/a" = "n/a";
  let lastPhase: string | null = null;
  let dataCoverage: Json | null = null;
  let frontHalf: Json | null = null;
  let snapshotSemanticDegrade: Json | null = null;
  const snapshotDir = path.join(ROOT, ".tmp", "dogfood-snapshots", `${repoId}-${sha.slice(0, 10)}-${Date.parse(startedAt)}`);

  try {
    if (args.wedgeFixture) {
      // ---- Hang-guard proof: killable child wedge ----
      fs.mkdirSync(diagDir, { recursive: true });
      const wedge = nodeChild("scripts/dogfood-wedge-fixture-v0.ts", ["--breadcrumb", progressPath], args.wedgeTimeoutMs);
      const crumbs = readNdjson(progressPath);
      lastPhase = crumbs.length ? String(crumbs[crumbs.length - 1].phase) : "dogfood_wedge_fixture";
      status = wedge.timedOut ? "timed_out" : "failed";
      blockerCode = wedge.timedOut ? `BLOCKED_PHASE_TIMEOUT:${lastPhase}` : "WEDGE_DID_NOT_TIMEOUT";
    } else {
      // ---- Clean snapshot: git worktree at the immutable SHA (never the dirty working tree) ----
      fs.rmSync(snapshotDir, { recursive: true, force: true });
      const wt = git(repoAbs, ["worktree", "add", "--detach", snapshotDir, sha]);
      if (!wt.ok) throw new Error(`git worktree add failed for ${sha}: ${wt.out || wt.err}`);

      // ---- Run the EXISTING scan spine on the snapshot, in a killable child with a parent timeout ----
      const scan = nodeChild("scripts/run-akasha-repo-scan-v0.ts", [
        "--repo", snapshotDir, "--out", toRepoPath(runRoot), "--profile", "auto",
        "--allow-network", String(args.allowNetwork), "--rust-scan-mode", args.rustScanMode,
        "--python-scan-mode", args.pythonScanMode, "--no-install", "--force", "--no-ui-autoboot",
      ], args.scanTimeoutMs);

      const crumbs = readNdjson(progressPath);
      const entered = new Set<string>(); const exited = new Set<string>(); let le: string | null = null;
      for (const c of crumbs) { if (c.event === "enter") { entered.add(c.phase); le = c.phase; } if (c.event === "exit") { exited.add(c.phase); if (c.phase === le) le = null; } }
      lastPhase = le;
      const manifest = readJson(path.join(runRoot, "repo-scan-manifest.v0.json"));

      if (scan.timedOut) {
        status = "timed_out";
        blockerCode = `BLOCKED_PHASE_TIMEOUT:${le || (crumbs.length ? "post_breadcrumb" : "source_resolve")}`;
      } else if (scan.status !== 0 || !manifest) {
        status = "failed";
        blockerCode = `SCAN_FAILED:status=${scan.status}`;
      } else {
        // ---- Validate (reuse) ----
        const val = nodeChild("scripts/validate-akasha-repo-scan-v0.ts", ["--target", toRepoPath(runRoot)], 180_000);
        const vm = (val.stdout || "").match(/"verdict":\s*"([A-Z_]+)"/);
        validationVerdict = vm ? vm[1] : `STATUS_${val.status}`;

        // ---- unknownRole sidecar (reuse) ----
        try { buildUnknownRoles(runRoot); } catch { /* non-fatal; serve-ready falls back */ }

        // ---- Serve-ready + verified-only moat (reuse topology reader) ----
        const rel = toRepoPath(runRoot);
        const verifiedBefore = canonicalJson(readVerifiedTopology(rel));
        const verified = readVerifiedTopology(rel);
        const unk = listUnknowns(rel);
        let autocompleteDeterministic = true;
        if (unk.ranked.length > 0) {
          const top = unk.ranked[0].unknownId;
          autocompleteDeterministic = autocomplete(rel, { kind: "unknownId", value: top }).packetHash === autocomplete(rel, { kind: "unknownId", value: top }).packetHash;
        }
        // Verified-only moat: byte-identical before/after a simulated ai_inferred write-back; cleaned up.
        const inferredPre = fs.existsSync(path.join(runRoot, "inferred"));
        if (unk.ranked.length > 0) {
          writeInferred(rel, { unknownId: unk.ranked[0].unknownId, inferredValue: "dogfood-serve-ready-probe", timestamp: "2026-01-01T00:00:00.000Z" });
          moatHeld = canonicalJson(readVerifiedTopology(rel)) === verifiedBefore;
          if (!inferredPre) fs.rmSync(path.join(runRoot, "inferred"), { recursive: true, force: true });
        } else moatHeld = "n/a";

        serveReady = verified.canPresentAsCompleteGraph === false && verified.stacks.length > 0 && autocompleteDeterministic && (moatHeld === true || moatHeld === "n/a");
        // Empty-success honesty: a DETECTED-but-unmapped data layer (0 rays because the adapter was
        // skipped / fixture-bound / blocked / empty-after-attempt) is NOT a clean success. This gate
        // closes BOTH green paths — zeroRayAbsentDeclaredOk and REPO_CAPABILITY_VALIDATION_READY — for
        // detected-but-unmapped, while leaving TRUE absence (no data surface) and rays>0 as success.
        dataCoverage = manifest.dataCoverage ?? null;
        frontHalf = manifest.frontHalfCoverage ?? null;
        // ---- Dogfood snapshot dependency strategy (honest degrade with a VISIBLE reason) ----
        // The snapshot is a CLEAN git worktree at the immutable SHA; gitignored node_modules are NOT
        // present, so scip-typescript cannot index and the snapshot legitimately reaches only file-grain
        // TS context. Rather than silently serve file-grain, surface a visible reason + the
        // package-manager-aware remedy. (Strategy A — install-in-snapshot — is deferred as it would run
        // an external repo's install inside a temp worktree; not done in this pass.)
        const tsTier = manifest.typescriptSubstrateEvidenceTier ?? null;
        const tsDetected = Array.isArray(manifest?.detectedSurfaceCounts) ? false : (readJson(path.join(runRoot, "akasha-repo-detection.v0.json"))?.detections ?? []).some((d: any) => /typescript|javascript/i.test(String(d.name)));
        const overlaySummary = readJson(path.join(runRoot, "language-substrate/typescript/scip-overlay/v1/language_substrate_summary.json"));
        if (tsDetected && tsTier && tsTier !== "scip_typescript" && overlaySummary && overlaySummary.hasNodeModules === false) {
          const pm = detectPackageManager(snapshotDir);
          snapshotSemanticDegrade = {
            reason: "dogfood_snapshot_dependencies_missing",
            explanation: "The dogfood snapshot is a clean git worktree at the immutable commit; the repo's TypeScript dependencies (node_modules) are not present, so scip-typescript could not index and TS context is file-grain only in this snapshot. This is NOT TS-semantic absence — the live working tree (with deps installed) reaches scip_typescript.",
            monorepoTopology: overlaySummary.monorepoTopology ?? null,
            configsIndexable: overlaySummary.configsIndexable ?? null,
            remediation: { description: `Install dependencies in the snapshot before scip indexing (package manager: ${pm.pm}).`, commands: [pm.install] },
          };
        }
        const dataCoverageClean = !dataCoverage || dataCoverage.isCleanSuccessEligible !== false;
        // PARTIAL-SURFACE: rays WERE extracted but a detected surface is unmapped. The useful rays serve,
        // so it PROMOTES — but it is NOT clean (cleanPromoted:false). Distinct from the 0-ray
        // detected-but-unmapped case, which must NOT promote.
        const partialSurfaceServeable = Boolean(dataCoverage && dataCoverage.dataLayerExtracted === true && dataCoverage.cleanDataSurfaceCoverage === false);
        // zeroRayAbsentDeclaredOk may only fire for TRUE absence: 0 rays AND no detected data surface.
        const zeroRayAbsentDeclaredOk =
          validationVerdict === "REPO_DATA_INVENTORY_VALIDATION_READY" &&
          manifest.acceptedRayCountTotal === 0 &&
          manifest.renderPackProduced === false &&
          manifest.renderPackValidationVerdict === "NO_ACCEPTED_REPO_DATA_RAYS" &&
          dataCoverageClean;
        const validationVerdictOk =
          validationVerdict === "REPO_RENDER_PACK_VALIDATION_READY" ||
          validationVerdict === "REPO_CAPABILITY_VALIDATION_READY" ||
          validationVerdict === "REPO_CONTEXT_PACKET_VALIDATION_READY" ||
          zeroRayAbsentDeclaredOk;
        // A 0-ray detected-but-unmapped layer cannot be greened; a partial-surface (rays exist) may serve.
        const validationOk = validationVerdictOk && (dataCoverageClean || partialSurfaceServeable);
        status = serveReady && validationOk ? "succeeded" : "partial";
        if (status !== "succeeded") {
          blockerCode = !dataCoverageClean
            ? `DATA_SURFACE_DETECTED_BUT_UNMAPPED:${dataCoverage?.status}`
            : `NOT_SUCCEEDED:validation=${validationVerdict},serveReady=${serveReady}`;
        }
      }
    }
  } finally {
    // Always clean up the worktree snapshot.
    if (!args.wedgeFixture) { git(repoAbs, ["worktree", "remove", "--force", snapshotDir]); fs.rmSync(snapshotDir, { recursive: true, force: true }); }
  }

  // ---- Run record (always written) ----
  const generatedAt = ISO();
  const runRecord = {
    schemaVersion: "akasha.dogfood_run_record.v0",
    repoId, scanRunId, status, startedAt, generatedAt,
    source: { kind: "local_git" as const, originalPath: toRepoPath(repoAbs), ref: args.ref, commitSha: sha, dirtyWorkingTreeIgnored: dirty, snapshotKind: "git_worktree" as const },
    scanModeFlags: { allowNetwork: args.allowNetwork, rustScanMode: args.rustScanMode, pythonScanMode: args.pythonScanMode, noInstall: true },
    blockerCode, lastPhase, validationVerdict, serveReady, moatHeld,
    dataCoverageStatus: dataCoverage?.status ?? null,
    detectedDataFrameworks: dataCoverage?.detectedDataFrameworks ?? [],
    detectedDataSurfaceEvidenceSummary: dataCoverage?.detectedDataSurfaceEvidenceSummary ?? null,
    acceptedDataRayCount: dataCoverage?.acceptedDataRayCount ?? null,
    dataInventoryObjectCount: dataCoverage?.dataInventoryObjectCount ?? null,
    dataCoverageBlockerCodes: dataCoverage?.dataCoverageBlockerCodes ?? [],
    dataLayerExtracted: dataCoverage?.dataLayerExtracted ?? null,
    snapshotSemanticDegrade,
    canPresentAsCompleteGraph: false,
    caveats: ["Static evidence only. The source commit is the only source of verified topology.", "AI/hypothesis sidecars are never verified or accepted. canPresentAsCompleteGraph is false."],
  };
  writeJson(path.join(runRoot, "dogfood-run-record.v0.json"), runRecord);

  // ---- Promote current.json ONLY on success ----
  const currentPath = currentPathFor(repoId);
  const before = readCurrent(currentPath);
  const promoted = promoteCurrent(currentPath, {
    repoId, scanRunId,
    source: runRecord.source,
    paths: {
      runRoot: toRepoPath(runRoot),
      renderPack: toRepoPath(path.join(runRoot, "render-pack/v1")),
      contextPackets: toRepoPath(path.join(runRoot, "context-packets")),
      mergedSubstrate: toRepoPath(path.join(runRoot, "language-substrate")),
      sidecars: toRepoPath(path.join(runRoot, "unknown-roles")),
    },
    generatedAt,
    runStatus: status,
    promotedAt: generatedAt,
  });

  // Partial-surface: rays extracted but a detected surface unmapped — PROMOTES (serveable) but NOT clean.
  const partialSurface = dataCoverage ? (dataCoverage.dataLayerExtracted === true && dataCoverage.cleanDataSurfaceCoverage === false) : false;
  // 0-ray detected-but-unmapped (no rays at all) must NOT promote.
  const dataSurfaceUnmapped = dataCoverage ? (dataCoverage.isCleanSuccessEligible === false && dataCoverage.dataLayerExtracted !== true) : false;
  const frontHalfPartial = frontHalf ? frontHalf.cleanFrontHalfCoverage === false : false;
  const verdict = promoted
    ? (partialSurface ? "DOGFOOD_SCAN_PROMOTED_WITH_PARTIAL_DATA_SURFACE_COVERAGE" : frontHalfPartial ? "DOGFOOD_SCAN_PROMOTED_WITH_PARTIAL_COVERAGE" : "DOGFOOD_SCAN_PROMOTED")
    : dataSurfaceUnmapped
    ? "DOGFOOD_SCAN_PARTIAL_DETECTED_BUT_UNMAPPED"
    : `DOGFOOD_SCAN_NOT_PROMOTED:${status}`;
  const uiAutoboot = await ensureUiForCompletedScan({ repoPath: repoAbs, runRoot, agentMode: !process.stdout.isTTY, ttyEligible: Boolean(process.stdout.isTTY) });
  console.log(JSON.stringify({
    verdict,
    repoId, scanRunId, commitSha: sha, dirtyWorkingTreeIgnored: dirty,
    status, blockerCode, lastPhase, validationVerdict, serveReady, moatHeld,
    dataCoverageStatus: dataCoverage?.status ?? null,
    dataLayerExtracted: dataCoverage?.dataLayerExtracted ?? null,
    detectedDataFrameworks: dataCoverage?.detectedDataFrameworks ?? [],
    acceptedDataRayCount: dataCoverage?.acceptedDataRayCount ?? null,
    dataInventoryObjectCount: dataCoverage?.dataInventoryObjectCount ?? null,
    dataCoverageBlockerCodes: dataCoverage?.dataCoverageBlockerCodes ?? [],
    cleanDataSurfaceCoverage: dataCoverage ? (dataCoverage.cleanDataSurfaceCoverage ?? null) : null,
    dominantUnmappedSurfaces: dataCoverage?.dominantUnmappedSurfaces ?? [],
    frontHalfCoverageStatus: frontHalf?.frontHalfCoverageStatus ?? null,
    cleanFrontHalfCoverage: frontHalf ? frontHalf.cleanFrontHalfCoverage : null,
    coverageWarnings: frontHalf?.coverageWarnings ?? [],
    surfaceWarnings: dataCoverage?.dataCoverageWarnings ?? [],
    recommendedNextAction: dataCoverage?.recommendedNextAction ?? null,
    promoted: Boolean(promoted),
    cleanPromoted: Boolean(promoted) && !partialSurface && !dataSurfaceUnmapped && !frontHalfPartial,
    currentPath: toRepoPath(currentPath),
    currentPointsAt: (promoted || before)?.scanRunId ?? null,
    previousPreserved: !promoted && Boolean(before),
    ui: { status: uiAutoboot.status, ui_url: uiAutoboot.ui_url, ui_root_id: uiAutoboot.ui_root_id, reason: uiAutoboot.reason },
    canPresentAsCompleteGraph: false,
  }, null, 2));
}

void main().catch((cause) => { console.error(cause instanceof Error ? cause.message : String(cause)); process.exitCode = 1; });
