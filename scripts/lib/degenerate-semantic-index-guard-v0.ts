// Degenerate semantic-index (shell-only) honesty guard — structural, NOT ratio-based.
//
// Class (TanStack/query): a scip overlay indexed only the repo's root shell/config layer (e.g. eslint.config.js,
// prettier.config.js) while the base tier proved hundreds of first-party source files under real workspace package
// subtrees (packages/*, integrations/*, examples/*/*). The stack was nonetheless served effectiveTier=scip_typescript
// / precisionClass=precise / blockedReason=none with 0 verified edges. That is an HONESTY violation (mislabeled
// boundary) even though 0 edges means 0 misleading edges.
//
// Distinct from the merge-zero contradiction (nonempty index + 0 merged rows). Here the index ITSELF is shell-only.
//
// STRUCTURAL rule (no magnitude ratio, no calibration knob):
//   shellOnly  ==  packageSubtreeFiles is non-empty
//               AND (scipFiles ∩ packageSubtreeFiles) is empty
//               AND scip indexed no base-proven source file below the repo root (only root-level shell files)
// i.e. the base proves package/workspace source subtrees with first-party definitions, and the semantic index
// touched NONE of those subtree files (it saw only the root shell). Partial coverage (scip touches ≥1 subtree file)
// does NOT fire. Empty base, genuine index absence, and the merge-zero case do NOT fire (owned elsewhere).
import fs from "node:fs";
import path from "node:path";
import { forEachNdjsonStreamed } from "./ndjson-stream-writer-v0";

export const SEMANTIC_INDEX_SHELL_ONLY_REASON = "SEMANTIC_INDEX_SHELL_ONLY_FOR_MULTI_PACKAGE_SURFACE";

// Non-source / vendor / generated / lock / output paths that must not count as first-party source in ANY set.
const EXCLUDE_RE = /(^|\/)(node_modules|vendor|third[_-]?party|\.git|dist|build|out|output|lib|coverage|target|\.next|\.turbo|__pycache__)(\/|$)/i;
const EXCLUDE_FILE_RE = /(\.d\.ts|\.min\.js|\.map)$|(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock)$/i;
export function isNonSourcePath(p: string): boolean {
  const f = String(p || "").replace(/\\/g, "/");
  return EXCLUDE_RE.test(f) || EXCLUDE_FILE_RE.test(f);
}

// Is file `f` under a workspace package subtree described by `glob`?
//   "packages/*"        -> f is packages/<member>/...            (member dir + at least one more segment)
//   "examples/react/*"  -> f is examples/react/<member>/...
//   "crates/foo"        -> f is crates/foo/...                   (explicit member root)
export function fileUnderGlob(f: string, glob: string): boolean {
  const file = String(f).replace(/\\/g, "/").replace(/^\.?\//, "");
  const g = String(glob).replace(/\\/g, "/").replace(/^\.?\//, "").replace(/\/+$/, "");
  if (g.endsWith("/*")) {
    const prefix = g.slice(0, -2);
    if (!file.startsWith(prefix + "/")) return false;
    return file.slice(prefix.length + 1).includes("/"); // member dir + a file below it
  }
  if (g.endsWith("/**")) {
    const prefix = g.slice(0, -3);
    return file.startsWith(prefix + "/");
  }
  return file === g || file.startsWith(g + "/");
}

export interface ShellOnlyAssessment {
  shellOnly: boolean;
  reason: string | null;
  baseSourceFiles: number;
  scipSourceFiles: number;
  packageSubtreeFiles: number;
  intersectionFiles: number;
  hasWorkspaceGlobs: boolean;
  note: string;
}

// Pure core. baseFiles/scipFiles = file paths (repo-relative) with a first-party base def / a semantic occurrence.
// workspaceGlobs = discovered package/member globs ([] => single-package: the whole source tree is "the package").
export function assessShellOnly(input: { baseFiles: string[]; scipFiles: string[]; workspaceGlobs: string[] }): ShellOnlyAssessment {
  const baseSource = [...new Set(input.baseFiles.map((f) => String(f).replace(/\\/g, "/")))].filter((f) => !isNonSourcePath(f));
  const scipSource = new Set([...new Set(input.scipFiles.map((f) => String(f).replace(/\\/g, "/")))].filter((f) => !isNonSourcePath(f)));
  const globs = input.workspaceGlobs || [];
  const hasWorkspaceGlobs = globs.length > 0;

  // packageSubtreeFiles: base source files under a real package subtree.
  //  - multi-package (globs present): files under any workspace glob member.
  //  - single-package (no globs): the whole first-party source tree is the package surface.
  const packageSubtree = hasWorkspaceGlobs
    ? baseSource.filter((f) => globs.some((g) => fileUnderGlob(f, g)))
    : baseSource;

  const intersection = packageSubtree.filter((f) => scipSource.has(f));

  // First-party source below the repo root that scip DID index (outside package subtrees). A root package that is the
  // app itself (src/ layout with a small workspace member, e.g. SveltyCMS) is real coverage, not a root shell.
  const baseSet = new Set(baseSource);
  const nestedRootCoverage = [...scipSource].filter((f) => f.includes("/") && baseSet.has(f)).length;

  // Fire only when the base PROVES package subtrees with first-party defs, and scip touched NONE of them and no
  // first-party source below the root either (it saw only the root shell).
  const shellOnly = packageSubtree.length > 0 && intersection.length === 0 && nestedRootCoverage === 0;
  return {
    shellOnly,
    reason: shellOnly ? SEMANTIC_INDEX_SHELL_ONLY_REASON : null,
    baseSourceFiles: baseSource.length,
    scipSourceFiles: scipSource.size,
    packageSubtreeFiles: packageSubtree.length,
    intersectionFiles: intersection.length,
    hasWorkspaceGlobs,
    note: shellOnly
      ? `semantic index covered 0 of ${packageSubtree.length} first-party package-subtree source files (scip touched ${scipSource.size} source files, all outside package subtrees / root shell only)`
      : (packageSubtree.length === 0 ? "no first-party package-subtree source files in base (empty/absent base) — not shell-only"
        : intersection.length === 0 ? `semantic index covers ${nestedRootCoverage} first-party source files outside package subtrees — the root package is indexed, not shell-only`
        : `semantic index intersects ${intersection.length} package-subtree source files — real coverage, not shell-only`),
  };
}

// ---- Discovery helpers ----

// Discover workspace package globs structurally: manifests first, else source-layout evidence.
export function discoverWorkspaceGlobs(repoRoot: string, baseFiles: string[] = []): { globs: string[]; source: string } {
  const globs = new Set<string>();
  let source = "none";
  // Only read manifests when a real repoRoot is given; an empty repoRoot must NOT resolve to the cwd (which would
  // read Akasha's own workspace manifest). Empty repoRoot => rely on source-layout evidence from baseFiles.
  const read = (rel: string): string | null => { if (!repoRoot) return null; try { const p = path.join(repoRoot, rel); return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null; } catch { return null; } };

  // pnpm-workspace.yaml: `packages:` list of quoted globs
  const pnpm = read("pnpm-workspace.yaml");
  if (pnpm) {
    const m = pnpm.match(/packages:\s*([\s\S]*?)(\n\S|\n*$)/);
    if (m) { for (const line of m[1]!.split("\n")) { const g = line.match(/-\s*['"]?([^'"\n]+?)['"]?\s*$/); if (g && g[1] && !g[1].startsWith("!")) globs.add(g[1].trim()); } }
    if (globs.size) source = "pnpm-workspace.yaml";
  }
  // package.json workspaces (array or {packages:[]})
  const pkg = read("package.json");
  if (pkg) { try { const j = JSON.parse(pkg); const ws = Array.isArray(j.workspaces) ? j.workspaces : (j.workspaces && j.workspaces.packages) || []; for (const g of ws) if (typeof g === "string" && !g.startsWith("!")) globs.add(g); if (ws.length && source === "none") source = "package.json#workspaces"; } catch { /* ignore */ } }
  // Cargo.toml [workspace] members
  const cargo = read("Cargo.toml");
  if (cargo) { const m = cargo.match(/\[workspace\][\s\S]*?members\s*=\s*\[([\s\S]*?)\]/); if (m) { for (const g of m[1]!.split(",")) { const s = g.match(/['"]([^'"]+)['"]/); if (s && s[1] && !s[1].startsWith("!")) globs.add(s[1]); } if (globs.size && source === "none") source = "Cargo.toml#workspace.members"; } }

  if (globs.size > 0) return { globs: [...globs], source };

  // Source-layout evidence: a container dir with >=2 member subdirs each holding first-party source => "<container>/*"
  const containerMembers = new Map<string, Set<string>>();
  for (const f of baseFiles) {
    const parts = String(f).replace(/\\/g, "/").split("/");
    if (parts.length >= 3) { const container = parts[0]!; const member = parts[1]!; if (!containerMembers.has(container)) containerMembers.set(container, new Set()); containerMembers.get(container)!.add(member); }
  }
  for (const [container, members] of containerMembers) { if (members.size >= 2 && !isNonSourcePath(container + "/x")) globs.add(`${container}/*`); }
  return { globs: [...globs], source: globs.size ? "source_layout_evidence" : "single_package_or_flat" };
}

function filePathsFromNdjson(p: string): string[] {
  if (!fs.existsSync(p)) return [];
  const out: string[] = [];
  forEachNdjsonStreamed(p, (r) => { if (r.path) out.push(String(r.path)); });
  return out;
}

// Merge-friendly entry: assess from explicit base/overlay substrate dirs (the merge has these as args.base/args.overlay).
// Only call when the overlay is a candidate semantic tier (overlayActive) — an absent overlay is the absence path's job.
export function assessSemanticIndexDirs(baseDir: string, overlayDir: string, repoRoot?: string): ShellOnlyAssessment {
  const baseFiles = filePathsFromNdjson(path.join(baseDir, "language_symbols.ndjson"));
  const scipFiles = [
    ...filePathsFromNdjson(path.join(overlayDir, "language_symbols.ndjson")),
    ...filePathsFromNdjson(path.join(overlayDir, "language_references.ndjson")),
  ];
  const { globs } = discoverWorkspaceGlobs(repoRoot || "", baseFiles);
  return assessShellOnly({ baseFiles, scipFiles, workspaceGlobs: globs });
}

// Extract file sets + assess directly from a run root's stack substrate dirs (used by replay).
export function assessRunRootStack(runRoot: string, stack: string, repoRoot?: string): ShellOnlyAssessment & { overlayPresent: boolean } {
  const stackDir = path.join(runRoot, "language-substrate", stack);
  const ovSymPath = path.join(stackDir, "scip-overlay/v1/language_symbols.ndjson");
  const ovRefPath = path.join(stackDir, "scip-overlay/v1/language_references.ndjson");
  const overlayPresent = fs.existsSync(ovSymPath) || fs.existsSync(ovRefPath);
  const a = assessSemanticIndexDirs(path.join(stackDir, "base/v1"), path.join(stackDir, "scip-overlay/v1"), repoRoot);
  return { ...a, overlayPresent };
}
