// Package-manager detection (pure core + fs wrapper). Used by the agent CLI's TS scip remedy and by
// the dogfood snapshot degrade reason. Keys on the repo-declared `packageManager` field and lockfiles;
// never assumes pnpm. Pure core is unit-testable without fs.

import fs from "node:fs";
import path from "node:path";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export function packageManagerFromSignals(input: { packageManagerField?: string | null; lockfiles?: string[] }): { pm: PackageManager; install: string; evidence: string } {
  const out = (pm: PackageManager, evidence: string) => ({ pm, install: `${pm} install`, evidence });
  const field = String(input.packageManagerField || "");
  if (/^pnpm@/.test(field)) return out("pnpm", "packageManager field");
  if (/^yarn@/.test(field)) return out("yarn", "packageManager field");
  if (/^bun@/.test(field)) return out("bun", "packageManager field");
  if (/^npm@/.test(field)) return out("npm", "packageManager field");
  const locks = new Set(input.lockfiles || []);
  if (locks.has("pnpm-lock.yaml")) return out("pnpm", "pnpm-lock.yaml");
  if (locks.has("yarn.lock")) return out("yarn", "yarn.lock");
  if (locks.has("bun.lockb") || locks.has("bun.lock")) return out("bun", "bun lockfile");
  if (locks.has("package-lock.json")) return out("npm", "package-lock.json");
  return out("npm", "default (no packageManager field or lockfile)");
}

export function detectPackageManager(repoRoot: string): { pm: PackageManager; install: string; evidence: string } {
  let packageManagerField: string | null = null;
  try { packageManagerField = String((JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")).packageManager) || ""); } catch { /* none */ }
  const lockfiles = ["pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock", "package-lock.json"].filter((f) => fs.existsSync(path.join(repoRoot, f)));
  return packageManagerFromSignals({ packageManagerField, lockfiles });
}
