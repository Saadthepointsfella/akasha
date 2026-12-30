import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export type ToolFallback = {
  /** Typed reason the resolver did not use the first-choice binary. */
  code: "RUST_ANALYZER_PINNED_TOOLCHAIN_COMPONENT_MISSING";
  pinnedToolchain: string | null;
  usedToolchain: string | null;
  nextStep: string | null;
};

export type ResolvedTool = {
  status: "READY" | "BLOCKED";
  path: string | null;
  argsPrefix: string[];
  version: string | null;
  provenance: string;
  reason: string | null;
  fallback?: ToolFallback | null;
};

/** Process boundary of the resolver; injectable so the cwd/auto-install contract is testable without real toolchains. */
export type ResolverDeps = {
  spawn: (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout?: number }) => { status: number | null; stdout: string; stderr: string };
  exists: (file: string) => boolean;
  /** Directory every probe runs in. Never the target repository: a rustup proxy resolves the toolchain from its cwd. */
  probeCwd: string;
};

const defaultDeps: ResolverDeps = {
  spawn: (command, args, options) => {
    const result = spawnSync(command, args, { cwd: options.cwd, env: options.env, encoding: "utf8", windowsHide: true, timeout: options.timeout });
    return { status: result.status, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
  },
  exists: (file) => fs.existsSync(file),
  probeCwd: os.homedir(),
};

/** Probes never install: rustup would otherwise download a repository's pinned toolchain just to print a version. */
function probeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv { return { ...env, RUSTUP_AUTO_INSTALL: "0" }; }

function executableOnPath(name: string, env: NodeJS.ProcessEnv, deps: ResolverDeps): string | null {
  const finder = process.platform === "win32" ? "where.exe" : "which";
  const result = deps.spawn(finder, [name], { cwd: deps.probeCwd, env: probeEnv(env) });
  if (result.status !== 0) return null;
  const first = String(result.stdout ?? "").split(/\r?\n/).find(Boolean)?.trim();
  return first ? path.resolve(first) : null;
}

function versionOf(command: string, args: string[], env: NodeJS.ProcessEnv, deps: ResolverDeps): string | null {
  const result = deps.spawn(command, args, { cwd: deps.probeCwd, env: probeEnv(env), timeout: 5_000 });
  if (result.status !== 0) return null;
  return String(result.stdout || result.stderr || "").trim().split(/\r?\n/)[0] || null;
}

function ready(candidate: string, provenance: string, args: string[], env: NodeJS.ProcessEnv, deps: ResolverDeps = defaultDeps): ResolvedTool | null {
  if (!path.isAbsolute(candidate) || !deps.exists(candidate)) return null;
  const version = versionOf(candidate, args, env, deps);
  return version ? { status: "READY", path: path.resolve(candidate), argsPrefix: [], version, provenance, reason: null } : null;
}

/** One Python authority for scan, operation service, and validation. No project imports are executed. */
export function resolvePython(env: NodeJS.ProcessEnv = process.env, deps: ResolverDeps = defaultDeps): ResolvedTool {
  const explicit = env.AKASHA_PYTHON_PATH || env.AKASHA_PYTHON;
  if (explicit) {
    const found = ready(path.resolve(explicit), "explicit", ["--version"], env, deps);
    if (found) return { ...found, argsPrefix: path.basename(found.path ?? "").toLowerCase() === "py.exe" ? ["-3"] : [] };
    return { status: "BLOCKED", path: null, argsPrefix: [], version: null, provenance: "explicit", reason: "PYTHON_EXPLICIT_PATH_INVALID" };
  }
  const names = process.platform === "win32" ? ["python.exe", "python3.exe", "py.exe"] : ["python3", "python"];
  for (const name of names) {
    const candidate = executableOnPath(name, env, deps);
    if (!candidate) continue;
    const args = path.basename(candidate).toLowerCase() === "py.exe" ? ["-3", "--version"] : ["--version"];
    const found = ready(candidate, `PATH:${name}`, args, env, deps);
    if (!found) continue;
    const match = found.version?.match(/Python\s+(\d+)\.(\d+)/i);
    if (!match || Number(match[1]) < 3 || (Number(match[1]) === 3 && Number(match[2]) < 10)) {
      return { ...found, status: "BLOCKED", reason: "PYTHON_VERSION_UNSUPPORTED" };
    }
    return { ...found, argsPrefix: path.basename(candidate).toLowerCase() === "py.exe" ? ["-3"] : [] };
  }
  return { status: "BLOCKED", path: null, argsPrefix: [], version: null, provenance: "PATH", reason: "PYTHON_RUNTIME_MISSING" };
}

/** The toolchain channel a repository pins through rust-toolchain(.toml), or null. */
export function pinnedRustToolchain(repo: string): string | null {
  for (const name of ["rust-toolchain.toml", "rust-toolchain"]) {
    const file = path.join(repo, name);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    if (name.endsWith(".toml")) return text.match(/channel\s*=\s*["']([^"']+)["']/)?.[1] ?? null;
    return text.trim().split(/\s+/)[0] || null;
  }
  return null;
}

export function rustAnalyzerInstallStep(toolchain: string | null): string {
  return toolchain ? `rustup component add rust-analyzer --toolchain ${toolchain}` : "rustup component add rust-analyzer";
}

/**
 * Canonical rust-analyzer discovery shared by init, scan, and the operation subprocess.
 *
 * Independent of the process cwd: every probe runs in `deps.probeCwd` with RUSTUP_AUTO_INSTALL=0, and the
 * returned path is the toolchain's real binary (from `rustup which`), never the cwd-sensitive rustup proxy.
 * Order: the repository's pinned toolchain, then the default toolchain (recorded as a fallback when the
 * repository pins a toolchain), then a rust-analyzer on PATH.
 */
export function resolveRustAnalyzer(repo: string, env: NodeJS.ProcessEnv = process.env, deps: ResolverDeps = defaultDeps): ResolvedTool {
  const explicit = env.AKASHA_RUST_ANALYZER_PATH || env.AKASHA_RUST_ANALYZER;
  if (explicit) {
    const found = ready(path.resolve(explicit), "explicit", ["--version"], env, deps);
    if (found) return found;
    return { status: "BLOCKED", path: null, argsPrefix: [], version: null, provenance: "explicit", reason: "RUST_ANALYZER_EXPLICIT_PATH_INVALID" };
  }
  const pinned = pinnedRustToolchain(repo);
  const pinnedFallback = (usedToolchain: string | null): ToolFallback | null => pinned
    ? { code: "RUST_ANALYZER_PINNED_TOOLCHAIN_COMPONENT_MISSING", pinnedToolchain: pinned, usedToolchain, nextStep: rustAnalyzerInstallStep(pinned) }
    : null;
  const rustup = executableOnPath(process.platform === "win32" ? "rustup.exe" : "rustup", env, deps) ?? executableOnPath("rustup", env, deps);
  const rustupWhich = (toolchain: string | null): string | null => {
    if (!rustup) return null;
    const result = deps.spawn(rustup, toolchain ? ["which", "--toolchain", toolchain, "rust-analyzer"] : ["which", "rust-analyzer"], { cwd: deps.probeCwd, env: probeEnv(env), timeout: 5_000 });
    if (result.status !== 0) return null;
    return String(result.stdout).trim().split(/\r?\n/)[0] || null;
  };
  if (pinned) {
    const candidate = rustupWhich(pinned);
    const found = candidate ? ready(path.resolve(candidate), `rustup:${pinned}`, ["--version"], env, deps) : null;
    if (found) return found;
  }
  const defaultCandidate = rustupWhich(null);
  const fromDefault = defaultCandidate ? ready(path.resolve(defaultCandidate), "rustup:default", ["--version"], env, deps) : null;
  if (fromDefault) return pinned ? { ...fromDefault, fallback: pinnedFallback("default") } : fromDefault;
  const candidate = executableOnPath(process.platform === "win32" ? "rust-analyzer.exe" : "rust-analyzer", env, deps) ?? executableOnPath("rust-analyzer", env, deps);
  if (candidate) {
    const found = ready(candidate, "PATH", ["--version"], env, deps);
    if (found) return pinned ? { ...found, fallback: pinnedFallback(null) } : found;
  }
  return { status: "BLOCKED", path: null, argsPrefix: [], version: null, provenance: rustup ? "rustup+PATH" : "PATH", reason: "RUST_ANALYZER_BINARY_MISSING", fallback: pinned ? pinnedFallback(null) : null };
}

export function resolveExecutable(name: string, env: NodeJS.ProcessEnv = process.env, deps: ResolverDeps = defaultDeps): ResolvedTool {
  const explicitKey = `AKASHA_${name.toUpperCase().replaceAll("-", "_")}_PATH`;
  const explicit = env[explicitKey];
  if (explicit) {
    const candidate = path.resolve(explicit);
    if (!deps.exists(candidate)) return { status: "BLOCKED", path: null, argsPrefix: [], version: null, provenance: "explicit", reason: `${name.toUpperCase().replaceAll("-", "_")}_EXPLICIT_PATH_INVALID` };
    return { status: "READY", path: candidate, argsPrefix: [], version: versionOf(candidate, ["--version"], env, deps), provenance: "explicit", reason: null };
  }
  const windowsCandidates = [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name];
  const candidate = process.platform === "win32"
    ? windowsCandidates.map((candidateName) => executableOnPath(candidateName, env, deps)).find((value): value is string => Boolean(value)) ?? null
    : executableOnPath(name, env, deps);
  if (!candidate) return { status: "BLOCKED", path: null, argsPrefix: [], version: null, provenance: "PATH", reason: `${name.toUpperCase().replaceAll("-", "_")}_MISSING` };
  return { status: "READY", path: candidate, argsPrefix: [], version: versionOf(candidate, ["--version"], env, deps), provenance: "PATH", reason: null };
}
