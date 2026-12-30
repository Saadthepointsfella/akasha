// Akasha Generalized Dogfood MCP Serve resolver v0.
//
// Picks WHICH promoted current.json the dogfood MCP server serves, and validates it BEFORE serving.
// This is a CONSUMER-BINDING fix only: it changes neither scanning, promoted artifacts, MCP tool
// semantics, DATA rays, nor the traversal API. An agent serves a promoted repo named by --repo-id /
// --current / env var. There is no default repo: a request that names none, or names one that is not
// promoted, fails loud with a structured error and never falls back to another repo.

import fs from "node:fs";
import path from "node:path";
import { readCurrent, resolveCurrentRunRoot, DOGFOOD_REPOS_ROOT } from "./dogfood-current-contract-v0";

const ROOT = process.cwd();

const REPO_ID_RE = /^[A-Za-z0-9_.-]+$/;
const HINT = "Run dogfood scan first (pnpm akasha:dogfood:scan:v0 -- --repo <path>) or pass --repo-id <repoId> for an existing promoted repo.";

export type DogfoodSelectionSource = "flag_current" | "flag_repo_id" | "env_current" | "env_repo_id" | "none";
export interface DogfoodSelection {
  mode: "dogfood" | "generic";
  currentPath?: string;
  source?: DogfoodSelectionSource;
  repoId?: string;
}

function currentPathForRepoId(repoId: string): string {
  return `${DOGFOOD_REPOS_ROOT}/${repoId}/current.json`;
}

/**
 * Resolve which current.json to serve, by priority:
 *   --current  >  --repo-id  >  AKASHA_DOGFOOD_CURRENT  >  AKASHA_DOGFOOD_REPO_ID. None of them: no selection.
 * Dogfood mode is entered when any of those is present OR the --dogfood marker is passed; otherwise the
 * script stays in its existing generic per-target mode (unchanged). Pure (no fs).
 */
export function resolveDogfoodCurrentSelection(argv: string[], env: Record<string, string | undefined>): DogfoodSelection {
  const get = (n: string): string | undefined => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const flagCurrent = get("--current");
  const flagRepoId = get("--repo-id");
  const envCurrent = env.AKASHA_DOGFOOD_CURRENT;
  const envRepoId = env.AKASHA_DOGFOOD_REPO_ID;
  const marker = argv.includes("--dogfood");
  const isDogfood = Boolean(marker || flagCurrent || flagRepoId || envCurrent || envRepoId);
  if (!isDogfood) return { mode: "generic" };
  if (flagCurrent) return { mode: "dogfood", currentPath: flagCurrent, source: "flag_current" };
  if (flagRepoId) return { mode: "dogfood", currentPath: currentPathForRepoId(flagRepoId), source: "flag_repo_id", repoId: flagRepoId };
  if (envCurrent) return { mode: "dogfood", currentPath: envCurrent, source: "env_current" };
  if (envRepoId) return { mode: "dogfood", currentPath: currentPathForRepoId(envRepoId), source: "env_repo_id", repoId: envRepoId };
  // --dogfood alone names no repo: there is no default to fall back to.
  return { mode: "dogfood", source: "none" };
}

export interface ValidationError { error: string; requestedCurrent: string; detail?: string; hint: string; }
export interface ValidationOk { ok: true; currentPath: string; absPath: string; repoId: string; scanRunId: string; commitSha: string; runRoot: string; }
export type ValidationResult = ValidationOk | { ok: false; error: ValidationError };

/**
 * Validate the requested current.json BEFORE serving. On ANY failure returns a structured error and
 * NEVER falls back to another repo (the caller exits non-zero). Checks: inside the dogfood repos root
 * (unless allowExternal), file exists, parses, has repoId + run pointer, succeeded, does not claim a
 * complete graph, and the promoted run artifacts referenced exist on disk.
 */
export function validateDogfoodCurrent(currentPath: string, opts: { allowExternal?: boolean; repoId?: string } = {}): ValidationResult {
  const err = (error: string, detail?: string): ValidationResult => ({ ok: false, error: { error, requestedCurrent: currentPath, ...(detail ? { detail } : {}), hint: HINT } });
  if (opts.repoId !== undefined && !REPO_ID_RE.test(opts.repoId)) return err("AKASHA_MCP_INVALID_REPO_ID", `repo-id must match ${String(REPO_ID_RE)}`);
  const absPath = path.isAbsolute(currentPath) ? currentPath : path.join(ROOT, currentPath);
  if (!opts.allowExternal) {
    const reposRootAbs = path.join(ROOT, DOGFOOD_REPOS_ROOT);
    const rel = path.relative(reposRootAbs, absPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return err("AKASHA_MCP_CURRENT_OUTSIDE_DOGFOOD_ROOT", `current must be inside ${DOGFOOD_REPOS_ROOT} (pass --allow-external-current to override)`);
  }
  if (!fs.existsSync(absPath)) return err("AKASHA_MCP_CURRENT_NOT_FOUND");
  const current = readCurrent(absPath);
  if (!current) return err("AKASHA_MCP_CURRENT_INVALID_JSON");
  if (!current.repoId) return err("AKASHA_MCP_CURRENT_MISSING_REPO_ID");
  if (!current.paths?.runRoot) return err("AKASHA_MCP_CURRENT_MISSING_RUN_POINTER");
  if ((current as any).canPresentAsCompleteGraph === true) return err("AKASHA_MCP_CURRENT_CLAIMS_COMPLETE_GRAPH");
  if (current.status !== "succeeded") return err("AKASHA_MCP_CURRENT_NOT_SUCCEEDED", `status=${String((current as any).status)}`);
  const runRootAbs = resolveCurrentRunRoot(current);
  if (!fs.existsSync(runRootAbs)) return err("AKASHA_MCP_RUN_ARTIFACTS_NOT_FOUND", `runRoot missing on disk: ${current.paths.runRoot}`);
  return { ok: true, currentPath, absPath, repoId: current.repoId, scanRunId: current.scanRunId, commitSha: current.source.commitSha, runRoot: current.paths.runRoot };
}

/** Compact structured startup line (stderr only; never stdout — MCP protocol stays clean). */
export function dogfoodStartupEvent(v: ValidationOk): Record<string, any> {
  return { event: "akasha_mcp_dogfood_start", repoId: v.repoId, currentPath: v.currentPath, scanRunId: v.scanRunId, commitSha: v.commitSha, canPresentAsCompleteGraph: false };
}
