// Package-runtime resolution — the seam that lets the scan pipeline run BOTH as the dev checkout
// (spawn `pnpm tsx scripts/X.ts`) AND as a published, tsx-free npm package (spawn `node <dist>/X.cjs`).
//
// The bundled CLI sets AKASHA_DIST_DIR=<packageDir>/dist before launching any scan; that env var is the
// single signal for "packaged mode", and it propagates to every child process. In packaged mode we NEVER
// invoke pnpm/npx/tsx and NEVER resolve scripts relative to the user's cwd — everything is an absolute path
// under the package's own dist dir. In dev mode AKASHA_DIST_DIR is unset and the old pnpm/tsx path stands.
import fs from "node:fs";
import path from "node:path";

export function distDir(): string | null {
  const d = process.env.AKASHA_DIST_DIR;
  if (d && fs.existsSync(d)) return d;
  // Stdio MCP servers are commonly launched by agents as `node <dist>/...`
  // rather than through the CLI wrapper that exports AKASHA_DIST_DIR.  In a
  // bundled CJS artifact __dirname is the package dist directory; accept that
  // self-location only when the shipped Core-4 sentinel is present.
  const adjacent = path.resolve(__dirname);
  return path.basename(adjacent) === "dist"
    && fs.existsSync(path.join(adjacent, "core4", "akasha_operation_service_v0.py"))
    ? adjacent
    : null;
}
export function packaged(): boolean {
  return distDir() !== null;
}
// Map a dev-mode "scripts/build-X.ts" spawn target to its bundled "<dist>/build-X.cjs", or null if not packaged
// / no bundle exists (caller falls back to the pnpm/tsx path).
export function bundleFor(scriptRel: string): string | null {
  const d = distDir();
  if (!d) return null;
  const base = path.basename(scriptRel).replace(/\.(ts|mjs|js)$/, ".cjs");
  const p = path.join(d, base);
  return fs.existsSync(p) ? p : null;
}
// Resolve a shipped non-JS asset (e.g. the Python substrate builder .py) under the package dist dir.
export function assetFor(name: string): string | null {
  const d = distDir();
  if (!d) return null;
  const p = path.join(d, path.basename(name));
  return fs.existsSync(p) ? p : null;
}
