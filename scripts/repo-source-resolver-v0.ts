import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const ROOT = process.cwd();

export type RepoSource =
  | { kind: "local"; path: string }
  | { kind: "git_url"; url: string; ref?: string; commitSha?: string }
  | { kind: "github"; owner: string; repo: string; ref?: string; commitSha?: string; installationId?: string };

export type ResolvedRepoInput = {
  sourceKind: "local" | "git_url" | "github";
  workingTreePath: string;
  originalInput: string;
  remoteUrl?: string;
  owner?: string;
  repo?: string;
  ref?: string;
  commitSha?: string;
  safeRepoSlug: string;
  checkoutMode: "existing_local" | "git_clone" | "git_fetch" | "not_performed";
  allowNetwork: boolean;
  installMode: "none" | "guarded" | "explicit";
  resolvedAt: string;
  sourceCommit: string | null;
  sourceDirty: boolean;
  capturedAt: string;
  warnings: string[];
};

export type ResolveRepoOptions = {
  allowNetwork?: boolean;
  installMode?: "none" | "guarded" | "explicit";
  cacheRoot?: string;
};

export function toRepoPath(fullPath: string): string {
  return path.resolve(fullPath).replace(/\\/g, "/");
}

export function stableHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 10);
}

export function safeRepoSlug(input: string): string {
  // UX-FIX-WAVE-V0 / FIX 4 (F11): slug from the CANONICAL path, never the argument string. Pre-fix,
  // `--repo .` and `--repo C:/path/to/repo` produced two different run roots for one repo — and the `.`
  // form slugged to `.-<hash>`, a dot-prefixed directory invisible to `ls`, which silently orphaned a
  // successful scan. One repo now maps to one slug however the user spells it.
  input = canonicalizeLocalPath(input);
  const noProtocol = input.replace(/^https?:\/\//i, "").replace(/^git@/i, "");
  const compact = noProtocol
    .replace(/[:@]/g, "/")
    .replace(/\.git$/i, "")
    .replace(/[^A-Za-z0-9._/-]+/g, "-")
    .split("/")
    .filter(Boolean)
    .slice(-3)
    .join("-");
  // Strip leading dots too: a slug like ".-abc" becomes a hidden directory on posix and in `ls`.
  const slug = compact.replace(/^[-.]+|-+$/g, "").toLowerCase();
  return `${slug || "repo"}-${stableHash(input)}`;
}

/** Local existing paths -> realpath (stable across `.`, relative, and symlinked spellings). Remotes pass through. */
function canonicalizeLocalPath(input: string): string {
  if (/^(https?:\/\/|git@|ssh:\/\/)/i.test(input)) return input;
  try {
    const abs = path.resolve(input);
    if (!fs.existsSync(abs)) return input;
    return fs.realpathSync.native(abs).replace(/\\/g, "/");
  } catch { return input; }
}

export function assertSafeOutputRoot(outRoot: string): string {
  const resolved = path.resolve(ROOT, outRoot);
  const allowedRoots = [path.resolve(ROOT)];
  if (process.env.AKASHA_EXTERNAL_STATE_ROOT) allowedRoots.push(path.resolve(process.env.AKASHA_EXTERNAL_STATE_ROOT));
  const allowed = allowedRoots.some((rootResolved) => resolved === rootResolved || resolved.startsWith(`${rootResolved}${path.sep}`));
  if (!allowed) {
    throw new Error(`Output root must stay inside an Akasha state authority: ${outRoot}`);
  }
  return resolved;
}

function isLikelyGithubUrl(input: string): boolean {
  return /^https?:\/\/github\.com\/[^/\s]+\/[^/\s]+/i.test(input) || /^git@github\.com:[^/\s]+\/[^/\s]+/i.test(input);
}

function parseGithubUrl(input: string): { owner: string; repo: string; ref?: string } | undefined {
  const https = input.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:\/tree\/([^#?\s]+))?(?:[#?].*)?$/i);
  if (https) {
    const owner = https[1];
    const repo = https[2]?.replace(/\.git$/i, "");
    if (owner && repo) return { owner, repo, ...(https[3] ? { ref: https[3] } : {}) };
  }
  const ssh = input.match(/^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i);
  if (ssh) {
    const owner = ssh[1];
    const repo = ssh[2]?.replace(/\.git$/i, "");
    if (owner && repo) return { owner, repo };
  }
  return undefined;
}

export function parseRepoSource(input: string): RepoSource {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Repo input is required.");
  const github = parseGithubUrl(trimmed);
  if (github) return { kind: "github", owner: github.owner, repo: github.repo, ...(github.ref ? { ref: github.ref } : {}) };
  if (/^(https?:\/\/|git@|ssh:\/\/)/i.test(trimmed)) return { kind: "git_url", url: trimmed };
  return { kind: "local", path: trimmed };
}

// HYGIENE LAW: no internal project name may appear in a published artifact. This guard used to hardcode
// two of them, so every installer of the public package received them. The BEHAVIOUR is kept and the
// literals are not: the blocked list is supplied by the operator's environment, so a dev checkout keeps
// full protection while the shipped bundle carries no name at all.
//
// Sources, in order: AKASHA_BLOCKED_SOURCE_NAMES (comma-separated basenames or path suffixes), then
// <repo>/.akasha-blocked-sources.json ({"names":[...],"pathSuffixes":[...]}). Absent both, the guard is
// inert — which is correct for a stranger, who has no private codebase of ours to protect.
function loadBlockedSources(): { names: string[]; pathSuffixes: string[] } {
  const names: string[] = [];
  const pathSuffixes: string[] = [];
  for (const raw of String(process.env.AKASHA_BLOCKED_SOURCE_NAMES ?? "").split(",")) {
    const v = raw.trim().toLowerCase();
    if (!v) continue;
    (v.includes("/") ? pathSuffixes : names).push(v);
  }
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, ".akasha-blocked-sources.json"), "utf8"));
    for (const n of cfg?.names ?? []) if (typeof n === "string" && n.trim()) names.push(n.trim().toLowerCase());
    for (const s of cfg?.pathSuffixes ?? []) if (typeof s === "string" && s.trim()) pathSuffixes.push(s.trim().toLowerCase());
  } catch { /* absent or unreadable — the guard stays inert rather than guessing */ }
  return { names, pathSuffixes };
}

function assertSourceNotBlocked(source: RepoSource, workingTreePath: string): void {
  const { names, pathSuffixes } = loadBlockedSources();
  if (!names.length && !pathSuffixes.length) return;
  const normalized = toRepoPath(workingTreePath).toLowerCase();
  const base = path.basename(workingTreePath).toLowerCase();
  const repoName = source.kind === "github" ? source.repo.toLowerCase() : "";
  const hit = names.includes(base) || (repoName && names.includes(repoName)) || pathSuffixes.some((s) => normalized.endsWith(s));
  if (hit) {
    throw new Error("Direct scanning of a source on the operator's blocked list is refused. Use the explicit extractor path when authorized (see AKASHA_BLOCKED_SOURCE_NAMES).");
  }
}

function gitVersionAvailable(): boolean {
  const result = spawnSync("git", ["--version"], { cwd: ROOT, encoding: "utf8", timeout: 10000 });
  return result.status === 0;
}

function runGit(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string; status: number | null } {
  // UI rescans may run under a sandbox service identity while the checkout is owned by the
  // interactive user. Trust only this exact checkout for this invocation; never mutate global
  // safe.directory configuration and never weaken provenance capture on failure.
  const safe = toRepoPath(cwd);
  const result = spawnSync("git", ["-c", `safe.directory=${safe}`, ...args], { cwd, encoding: "utf8", timeout: 120000 });
  return { ok: result.status === 0, stdout: result.stdout || "", stderr: result.stderr || "", status: result.status };
}

function captureSourceProvenance(workingTreePath: string): Pick<ResolvedRepoInput, "sourceCommit" | "sourceDirty" | "capturedAt"> {
  const capturedAt = new Date().toISOString();
  if (!fs.existsSync(workingTreePath)) return { sourceCommit: null, sourceDirty: false, capturedAt };
  const rev = runGit(["rev-parse", "HEAD"], workingTreePath);
  if (!rev.ok) return { sourceCommit: null, sourceDirty: false, capturedAt };
  const status = runGit(["status", "--porcelain"], workingTreePath);
  return {
    sourceCommit: rev.stdout.trim() || null,
    sourceDirty: !status.ok || status.stdout.trim().length > 0,
    capturedAt,
  };
}

function cloneOrFetch(source: RepoSource, safeSlug: string, options: Required<Pick<ResolveRepoOptions, "allowNetwork" | "installMode">> & { cacheRoot: string }): ResolvedRepoInput {
  const remoteUrl = source.kind === "github" ? `https://github.com/${source.owner}/${source.repo}.git` : source.url;
  const target = path.join(options.cacheRoot, safeSlug);
  const warnings: string[] = [];
  if (!options.allowNetwork) {
    warnings.push("blocked_network_disabled");
    return {
      sourceKind: source.kind,
      workingTreePath: toRepoPath(target),
      originalInput: source.kind === "github" ? `github:${source.owner}/${source.repo}` : source.url,
      remoteUrl,
      ...(source.kind === "github" ? { owner: source.owner, repo: source.repo } : {}),
      ...(source.ref ? { ref: source.ref } : {}),
      ...(source.commitSha ? { commitSha: source.commitSha } : {}),
      safeRepoSlug: safeSlug,
      checkoutMode: "not_performed",
      allowNetwork: options.allowNetwork,
      installMode: options.installMode,
      resolvedAt: new Date().toISOString(),
      ...captureSourceProvenance(target),
      warnings,
    };
  }
  if (!gitVersionAvailable()) {
    warnings.push("blocked_missing_toolchain:git");
    return {
      sourceKind: source.kind,
      workingTreePath: toRepoPath(target),
      originalInput: source.kind === "github" ? `github:${source.owner}/${source.repo}` : source.url,
      remoteUrl,
      ...(source.kind === "github" ? { owner: source.owner, repo: source.repo } : {}),
      ...(source.ref ? { ref: source.ref } : {}),
      ...(source.commitSha ? { commitSha: source.commitSha } : {}),
      safeRepoSlug: safeSlug,
      checkoutMode: "not_performed",
      allowNetwork: options.allowNetwork,
      installMode: options.installMode,
      resolvedAt: new Date().toISOString(),
      ...captureSourceProvenance(target),
      warnings,
    };
  }
  fs.mkdirSync(options.cacheRoot, { recursive: true });
  let checkoutMode: ResolvedRepoInput["checkoutMode"] = "git_clone";
  if (fs.existsSync(path.join(target, ".git"))) {
    checkoutMode = "git_fetch";
    const fetch = runGit(["fetch", "--all", "--prune"], target);
    if (!fetch.ok) warnings.push(`git_fetch_failed:${fetch.stderr.trim() || fetch.status}`);
  } else {
    const cloneArgs = ["clone", "--depth", "1"];
    if (source.ref) cloneArgs.push("--branch", source.ref);
    cloneArgs.push(remoteUrl, target);
    const clone = runGit(cloneArgs, ROOT);
    if (!clone.ok) warnings.push(`git_clone_failed:${clone.stderr.trim() || clone.status}`);
  }
  if (source.commitSha && fs.existsSync(path.join(target, ".git"))) {
    const checkout = runGit(["checkout", source.commitSha], target);
    if (!checkout.ok) warnings.push(`git_checkout_failed:${checkout.stderr.trim() || checkout.status}`);
  }
  const rev = fs.existsSync(path.join(target, ".git")) ? runGit(["rev-parse", "HEAD"], target) : undefined;
  const commitSha = rev?.ok ? rev.stdout.trim() : source.commitSha;
  return {
    sourceKind: source.kind,
    workingTreePath: toRepoPath(target),
    originalInput: source.kind === "github" ? `github:${source.owner}/${source.repo}` : source.url,
    remoteUrl,
    ...(source.kind === "github" ? { owner: source.owner, repo: source.repo } : {}),
    ...(source.ref ? { ref: source.ref } : {}),
    ...(commitSha ? { commitSha } : {}),
    safeRepoSlug: safeSlug,
    checkoutMode,
    allowNetwork: options.allowNetwork,
    installMode: options.installMode,
    resolvedAt: new Date().toISOString(),
    ...captureSourceProvenance(target),
    warnings,
  };
}

export function resolveRepoSource(source: RepoSource, options: ResolveRepoOptions = {}): ResolvedRepoInput {
  const allowNetwork = options.allowNetwork === true;
  const installMode = options.installMode || "none";
  const cacheRoot = options.cacheRoot ? path.resolve(ROOT, options.cacheRoot) : path.join(ROOT, ".tmp", "repo-source-cache");
  const originalInput = source.kind === "local" ? source.path : source.kind === "github" ? `github:${source.owner}/${source.repo}` : source.url;
  const slug = safeRepoSlug(originalInput);
  if (source.kind !== "local") return cloneOrFetch(source, slug, { allowNetwork, installMode, cacheRoot });

  const workingTreePath = path.resolve(ROOT, source.path);
  if (!fs.existsSync(workingTreePath)) throw new Error(`Local repo path does not exist: ${source.path}`);
  assertSourceNotBlocked(source, workingTreePath);
  return {
    sourceKind: "local",
    workingTreePath: toRepoPath(workingTreePath),
    originalInput,
    safeRepoSlug: slug,
    checkoutMode: "existing_local",
    allowNetwork,
    installMode,
    resolvedAt: new Date().toISOString(),
    ...captureSourceProvenance(workingTreePath),
    warnings: [],
  };
}
