import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const slash = (value: string): string => path.resolve(value).replaceAll("\\", "/");

export type ScanExecutionProfile = {
  schemaVersion: "akasha.scan_execution_profile.v0";
  sourceRepo: string;
  workspaceRoot: string;
  topologyRoot: string;
  childCwd: string;
  fetcher: { mechanism: "pnpm_dlx"; path: string | null };
  tools: { node: string; pnpm: string | null; rustAnalyzer: string | null; docker: string | null; git: string | null };
  networkPermission: boolean;
  inheritedEnvKeys: string[];
  inheritedEnvHash: string;
  env: NodeJS.ProcessEnv;
};

function executableOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  const finder = process.platform === "win32" ? "where.exe" : "which";
  const result = spawnSync(finder, [name], { encoding: "utf8", windowsHide: true, env });
  return result.status === 0 ? String(result.stdout ?? "").split(/\r?\n/).find(Boolean)?.trim() ?? null : null;
}

/**
 * All scans write beneath Akasha-owned storage. The source checkout is input only; putting a run root
 * beneath it changes rustup/package-manager resolution and was the cause of UI rescans losing SCIP.
 */
export function scanStorage(akashaRoot: string, packaged: boolean, env: NodeJS.ProcessEnv = process.env): { workspaceRoot: string; topologyRoot: string } {
  const explicit = env.AKASHA_TOPOLOGY_ROOT ? path.resolve(env.AKASHA_TOPOLOGY_ROOT) : null;
  const topologyRoot = explicit ?? (packaged
    ? path.join(env.LOCALAPPDATA || path.join(os.homedir(), ".akasha"), "Akasha", "topology", "repos")
    : path.join(path.resolve(akashaRoot), "topology", "repos"));
  const workspaceRoot = packaged ? path.dirname(path.dirname(topologyRoot)) : path.resolve(akashaRoot);
  fs.mkdirSync(topologyRoot, { recursive: true });
  return { workspaceRoot, topologyRoot };
}

/** Freeze the exact child context used by both preflight and the scanner. Values are not serialized;
 * only an allowlisted-key hash is reported so credentials never enter artifacts. */
export function buildScanExecutionProfile(input: { akashaRoot: string; sourceRepo: string; packaged: boolean; networkPermission: boolean; env?: NodeJS.ProcessEnv }): ScanExecutionProfile {
  const sourceEnv = input.env ?? process.env;
  const inheritedEnvKeys = [
    "PATH", "Path", "PATHEXT", "SYSTEMROOT", "SystemRoot", "COMSPEC", "TEMP", "TMP", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "CODEX_HOME", "CARGO_HOME", "RUSTUP_HOME", "PNPM_HOME", "NODE_OPTIONS", "NODE_PATH", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY",
    ...Object.keys(sourceEnv).filter((key) => key.startsWith("AKASHA_") && !/(?:API|KEY|TOKEN|SECRET)/i.test(key)),
  ].filter((key, index, all) => sourceEnv[key] != null && all.indexOf(key) === index);
  const childEnv: NodeJS.ProcessEnv = {};
  for (const key of inheritedEnvKeys) childEnv[key] = sourceEnv[key];
  // Codex on Windows does not consistently derive its credential home from USERPROFILE when
  // launched headlessly. Keep the shared scan/server profile pointed at the user's canonical
  // credential directory; credential contents remain outside every serialized profile.
  childEnv.CODEX_HOME = sourceEnv.CODEX_HOME
    ?? path.join(sourceEnv.USERPROFILE || sourceEnv.HOME || os.homedir(), ".codex");
  const storage = scanStorage(input.akashaRoot, input.packaged, sourceEnv);
  const node = path.resolve(process.execPath);
  const pnpm = executableOnPath(process.platform === "win32" ? "pnpm.cmd" : "pnpm", sourceEnv) ?? executableOnPath("pnpm", sourceEnv);
  const rustAnalyzer = sourceEnv.AKASHA_RUST_ANALYZER_PATH
    ? (fs.existsSync(sourceEnv.AKASHA_RUST_ANALYZER_PATH) ? path.resolve(sourceEnv.AKASHA_RUST_ANALYZER_PATH) : null)
    : executableOnPath("rust-analyzer", sourceEnv);
  const docker = executableOnPath("docker", sourceEnv);
  const git = executableOnPath("git", sourceEnv);
  childEnv.AKASHA_PNPM_PATH = pnpm ?? undefined;
  childEnv.AKASHA_RUST_ANALYZER_PATH = rustAnalyzer ?? undefined;
  childEnv.AKASHA_SCAN_EXECUTION_CWD = storage.workspaceRoot;
  childEnv.AKASHA_TOPOLOGY_ROOT = storage.topologyRoot;
  childEnv.AKASHA_NETWORK_PERMISSION = input.networkPermission ? "true" : "false";
  const inheritedEnvHash = createHash("sha256").update(inheritedEnvKeys.map((key) => `${key}=<redacted>`).join("\n")).digest("hex").toUpperCase();
  return {
    schemaVersion: "akasha.scan_execution_profile.v0",
    sourceRepo: slash(input.sourceRepo), workspaceRoot: slash(storage.workspaceRoot), topologyRoot: slash(storage.topologyRoot), childCwd: slash(storage.workspaceRoot),
    fetcher: { mechanism: "pnpm_dlx", path: pnpm ? slash(pnpm) : null },
    tools: { node: slash(node), pnpm: pnpm ? slash(pnpm) : null, rustAnalyzer: rustAnalyzer ? slash(rustAnalyzer) : null, docker: docker ? slash(docker) : null, git: git ? slash(git) : null },
    networkPermission: input.networkPermission, inheritedEnvKeys, inheritedEnvHash,
    env: { ...childEnv },
  };
}

export function scanRunRoot(profile: ScanExecutionProfile, slug: string): string {
  const safe = slug.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "repo";
  return path.join(profile.topologyRoot, safe);
}

export function publicExecutionProfile(profile: ScanExecutionProfile): Omit<ScanExecutionProfile, "env"> {
  const { env: _env, ...publicValue } = profile;
  return publicValue;
}
