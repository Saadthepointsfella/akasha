// Akasha Dogfood "current" pointer contract v0.
//
// A promoted pointer at topology/dogfood/repos/<repo_id>/current.json that names the LATEST
// SUCCEEDED dogfood scan run. MCP serves whatever current.json points at. The source commit is the
// only source of verified topology; AI/hypothesis sidecars never become verified.
//
// Promotion invariants (enforced by promoteCurrent):
//   - current.json updates ONLY for a run whose status === "succeeded".
//   - failed / timed_out / partial runs NEVER update it.
//   - after a failed/timed_out run, MCP keeps serving the PREVIOUS succeeded current.

import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
export const DOGFOOD_CURRENT_SCHEMA = "akasha.dogfood_current.v0" as const;
export const DOGFOOD_REPOS_ROOT = "topology/dogfood/repos";

export type DogfoodRunStatus = "succeeded" | "failed" | "timed_out" | "partial";

export interface DogfoodSource {
  kind: "local_git";
  originalPath: string;
  ref: string;
  commitSha: string;
  dirtyWorkingTreeIgnored: boolean;
  snapshotKind: "git_worktree" | "git_archive";
}

// A promoted run is render-pack-bearing only when accepted DATA rays existed at scan time
// (run-akasha-repo-scan-v0 builds render-pack solely when acceptedRayCountTotal > 0). Merged-
// substrate-only runs are a LEGITIMATE, DECLARED state — not a half-written failure. `renderState`
// makes "empty because render-pack is absent" distinguishable from "empty because no rays yet".
export type RenderState = "present" | "absent_declared";

export interface DogfoodCurrent {
  schemaVersion: typeof DOGFOOD_CURRENT_SCHEMA;
  repoId: string;
  scanRunId: string;
  status: "succeeded";
  source: DogfoodSource;
  paths: {
    runRoot: string;
    // null when the run produced no render-pack (merged-substrate-only). current.json never names
    // a path that is not on disk.
    renderPack: string | null;
    contextPackets: string | null;
    mergedSubstrate: string;
    sidecars: string;
  };
  renderState: RenderState;
  generatedAt: string;
  promotedAt: string;
  canPresentAsCompleteGraph: false;
}

export function dogfoodRepoRoot(repoId: string): string {
  return path.join(ROOT, DOGFOOD_REPOS_ROOT, repoId);
}
export function currentPathFor(repoId: string): string {
  return path.join(dogfoodRepoRoot(repoId), "current.json");
}

export function readCurrent(currentPath: string): DogfoodCurrent | null {
  if (!fs.existsSync(currentPath)) return null;
  try { return JSON.parse(fs.readFileSync(currentPath, "utf8")); } catch { return null; }
}

/**
 * Ground-truth render-pack presence for a run, read from disk (not from what current.json claims).
 * Robust even for already-promoted current.json written before renderState existed.
 */
export function resolveRenderState(runRootAbs: string): RenderState {
  return fs.existsSync(path.join(runRootAbs, "render-pack/v1")) ? "present" : "absent_declared";
}

/**
 * Promote ONLY if the run succeeded. Returns the written current (or null if not promoted).
 * A non-succeeded run leaves any existing current.json untouched (previous-success preservation).
 */
export function promoteCurrent(currentPath: string, candidate: Omit<DogfoodCurrent, "schemaVersion" | "status" | "canPresentAsCompleteGraph" | "promotedAt"> & { runStatus: DogfoodRunStatus; promotedAt: string; tierDegraded?: boolean }): DogfoodCurrent | null {
  if (candidate.runStatus !== "succeeded") return null; // failed/timed_out/partial never promote
  // FIX A.3: a run that requested a trusted semantic tier (build-scip) but did NOT achieve it is a
  // tier-degraded false-green. It must never advance the promoted pointer, even if otherwise
  // "succeeded" and readable. The previous succeeded current keeps serving.
  if (candidate.tierDegraded === true) return null;
  // Declare render-pack presence from disk truth and never name an absent path in current.json.
  const runRootAbs = path.isAbsolute(candidate.paths.runRoot) ? candidate.paths.runRoot : path.join(ROOT, candidate.paths.runRoot);
  const renderState = resolveRenderState(runRootAbs);
  const paths = renderState === "present"
    ? candidate.paths
    : { ...candidate.paths, renderPack: null, contextPackets: null };
  const current: DogfoodCurrent = {
    schemaVersion: DOGFOOD_CURRENT_SCHEMA,
    repoId: candidate.repoId,
    scanRunId: candidate.scanRunId,
    status: "succeeded",
    source: candidate.source,
    paths,
    renderState,
    generatedAt: candidate.generatedAt,
    promotedAt: candidate.promotedAt,
    canPresentAsCompleteGraph: false,
  };
  fs.mkdirSync(path.dirname(currentPath), { recursive: true });
  // Atomic-ish write: temp + rename, so a crash never leaves a half-written current.json.
  const tmp = `${currentPath}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, currentPath);
  return current;
}

/** The dogfood envelope stamped on every MCP response in dogfood mode. */
export function dogfoodEnvelope(current: DogfoodCurrent): Record<string, any> {
  // render_state is read from disk truth so an absent render-pack is DECLARED on every response,
  // never surfaced as silently-empty rays that read like success.
  const renderState = resolveRenderState(resolveCurrentRunRoot(current));
  return {
    repo_id: current.repoId,
    scan_run_id: current.scanRunId,
    commit_sha: current.source.commitSha,
    generated_at: current.generatedAt,
    render_state: renderState,
    canPresentAsCompleteGraph: false,
  };
}

/** Resolve the absolute verified-topology target root that current.json points at. */
export function resolveCurrentRunRoot(current: DogfoodCurrent): string {
  const rr = current.paths.runRoot;
  return path.isAbsolute(rr) ? rr : path.join(ROOT, rr);
}
