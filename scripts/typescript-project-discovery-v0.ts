// Akasha Monorepo-Aware scip-typescript Discovery v0 — TypeScript project-config discovery.
//
// scip-typescript indexes a TypeScript *program*, and a program is defined by a tsconfig. The old path
// assumed a single root `tsconfig.json`; monorepos without one (per-package configs, project
// references, nested packages, flat package roots) produced 0 semantic symbols. This module finds the
// project configs that ACTUALLY EXIST by walking source roots, resolves their `extends` chains,
// classifies indexable project configs vs base/shared/lint/test/build configs, and reads the indexing
// topology FROM the configs — never from assumed directory names. Every decision keys on a found artifact.
//
// Generality rule: discovery never gates on assumed monorepo directory conventions or a monorepo-tool
// manifest. A repo works because Akasha found its configs, not because it guessed the layout.

import fs from "node:fs";
import path from "node:path";

// Reuse the front-half explained-exclusion vocabulary: never walk vendor/generated/build outputs.
const SKIP_DIR_RE = /^(node_modules|\.git|\.next|dist|build|out|coverage|\.venv|venv|__pycache__|target|generated|__generated__|vendor|\.turbo|\.cache|tmp|temp)$/i;
const CONFIG_NAME_RE = /^(tsconfig(\.[A-Za-z0-9_-]+)?\.json|jsconfig\.json)$/;
const WALK_DEPTH_CAP = 12;
const WALK_DIR_CAP = 8000;
const TRUNCATION_COUNT_ENTRY_CAP = 10_000;

export type TsDiscoveryTruncationReason = "depth_cap" | "dir_cap";

export interface TsDiscoveryTruncation {
  path: string;
  depth: number;
  reason: TsDiscoveryTruncationReason;
  dirsSkipped: number;
  filesSkipped: number;
  countsComplete: boolean;
}

export interface TsDiscoveryLimits {
  maxDepth: number;
  maxDirs: number;
}

export type TsTopologyMode = "SINGLE_ROOT" | "REFERENCE_GRAPH" | "INDEPENDENT_PROJECTS" | "NO_INDEXABLE_TS_CONFIG";
export type TsConfigClassification =
  | "project" | "reference_root" | "base" | "lint" | "test_spec" | "secondary_variant" | "build_generated" | "parse_error";

export interface ExtendsResolution {
  chain: string[];                 // repo-relative paths (local) or package specifiers, root-last
  effectiveCompilerOptions: Record<string, any>;
  failed: boolean;
  failReason: "ts_config_extends_unresolved" | "ts_config_extends_cycle" | null;
  unresolvedExtends: string[];
  /** Package-style specs found only as a workspace package of this repository (the compiler needs node_modules for these). */
  workspaceResolved: string[];
}

export interface DiscoveredTsConfig {
  path: string;                    // repo-relative config path
  dir: string;                     // repo-relative dir
  fileName: string;
  isRoot: boolean;                 // config dir IS the repo root
  parseError: string | null;
  extends: string[];               // raw extends entries (string or string[])
  references: string[];            // raw reference paths (as written)
  include: string[];
  files: string[];
  hasCompilerOptions: boolean;
  extendsResolution: ExtendsResolution;
  classification: TsConfigClassification;
  indexable: boolean;
  classificationReason: string;
}

export interface TsDiscoveryResult {
  repoRoot: string;
  scannedRoots: string[];
  workspacePackages: WorkspacePackages;
  discoveryLimits: TsDiscoveryLimits;
  discoveryTruncations: TsDiscoveryTruncation[];
  hasNodeModules: boolean;
  configs: DiscoveredTsConfig[];
  indexableConfigs: DiscoveredTsConfig[];
  baseConfigs: DiscoveredTsConfig[];
  failedConfigs: DiscoveredTsConfig[];
  topology: TsTopologyMode;
}

function readLimit(name: string, fallback: number, minimum: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= minimum ? parsed : fallback;
}

function discoveryLimits(): TsDiscoveryLimits {
  return {
    maxDepth: readLimit("AKASHA_TS_DISCOVERY_MAX_DEPTH", WALK_DEPTH_CAP, 0),
    maxDirs: readLimit("AKASHA_TS_DISCOVERY_MAX_DIRS", WALK_DIR_CAP, 1),
  };
}

// ---- JSONC parsing (tsconfig allows // and /* */ comments and trailing commas) ----
export function parseJsonc(text: string): any {
  let out = "";
  let i = 0;
  const n = text.length;
  let str: string | null = null;
  while (i < n) {
    const ch = text[i]!;
    if (str) {
      out += ch;
      if (ch === "\\") { if (i + 1 < n) { out += text[i + 1]; i += 2; continue; } }
      else if (ch === str) str = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") { str = ch; out += ch; i += 1; continue; }
    if (ch === "/" && text[i + 1] === "/") { while (i < n && text[i] !== "\n") i += 1; continue; }
    if (ch === "/" && text[i + 1] === "*") { i += 2; while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i += 1; i += 2; continue; }
    out += ch;
    i += 1;
  }
  // strip trailing commas
  out = out.replace(/,(\s*[}\]])/g, "$1");
  return JSON.parse(out);
}

function toArr(v: any): string[] {
  if (Array.isArray(v)) return v.filter((x) => typeof x === "string");
  if (typeof v === "string") return [v];
  return [];
}

function rel(repoRoot: string, abs: string): string {
  return path.relative(repoRoot, abs).replace(/\\/g, "/");
}

// ---- walk for candidate configs ----
export function discoverTsConfigPaths(repoRoot: string): {
  paths: string[];
  packageJsonPaths: string[];
  scannedRoots: string[];
  discoveryLimits: TsDiscoveryLimits;
  discoveryTruncations: TsDiscoveryTruncation[];
} {
  const found: string[] = [];
  const packageJsonPaths: string[] = [];
  const roots = new Set<string>();
  const limits = discoveryLimits();
  const truncations: TsDiscoveryTruncation[] = [];
  let dirCount = 0;

  function countSkipped(root: string): { dirsSkipped: number; filesSkipped: number; countsComplete: boolean } {
    let dirsSkipped = 0;
    let filesSkipped = 0;
    let entriesCounted = 0;
    let countsComplete = true;
    function count(dir: string): void {
      if (entriesCounted >= TRUNCATION_COUNT_ENTRY_CAP) { countsComplete = false; return; }
      dirsSkipped += 1;
      entriesCounted += 1;
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { countsComplete = false; return; }
      for (const entry of entries) {
        if (entriesCounted >= TRUNCATION_COUNT_ENTRY_CAP) { countsComplete = false; return; }
        if (entry.isDirectory()) {
          if (SKIP_DIR_RE.test(entry.name)) continue;
          count(path.join(dir, entry.name));
        } else {
          filesSkipped += 1;
          entriesCounted += 1;
        }
      }
    }
    count(root);
    return { dirsSkipped, filesSkipped, countsComplete };
  }

  function recordTruncation(dir: string, depth: number, reason: TsDiscoveryTruncationReason): void {
    truncations.push({
      path: rel(repoRoot, dir) || ".",
      depth,
      reason,
      ...countSkipped(dir),
    });
  }

  function walk(dir: string, depth: number): void {
    if (depth > limits.maxDepth) { recordTruncation(dir, depth, "depth_cap"); return; }
    if (dirCount >= limits.maxDirs) { recordTruncation(dir, depth, "dir_cap"); return; }
    dirCount += 1;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIR_RE.test(entry.name)) continue;
        walk(path.join(dir, entry.name), depth + 1);
      } else if (CONFIG_NAME_RE.test(entry.name)) {
        found.push(path.join(dir, entry.name));
        roots.add(rel(repoRoot, dir) || ".");
      } else if (entry.name === "package.json") {
        packageJsonPaths.push(path.join(dir, entry.name));
      }
    }
  }
  if (fs.existsSync(repoRoot)) walk(repoRoot, 0);
  return {
    paths: found.sort(),
    packageJsonPaths: packageJsonPaths.sort(),
    scannedRoots: Array.from(roots).sort(),
    discoveryLimits: limits,
    discoveryTruncations: truncations,
  };
}

// ---- extends resolution (local relative + installed package + workspace package; never network) ----
/** Workspace packages of this repository by package.json name -> absolute package dir. */
export type WorkspacePackages = Map<string, string>;

export function workspacePackagesFrom(packageJsonPaths: string[]): WorkspacePackages {
  const out: WorkspacePackages = new Map();
  for (const file of packageJsonPaths) {
    let name: unknown;
    try { name = JSON.parse(fs.readFileSync(file, "utf8"))?.name; } catch { continue; }
    if (typeof name === "string" && name && !out.has(name)) out.set(name, path.dirname(file));
  }
  return out;
}

type ExtendsTarget = { target: string; via: "path" | "node_modules" | "workspace" };

function configFileAt(candidate: string): string | null {
  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  if (!/\.json$/i.test(candidate) && fs.existsSync(`${candidate}.json`)) return `${candidate}.json`;
  const inDir = path.join(candidate, "tsconfig.json");
  return fs.existsSync(inDir) ? inDir : null;
}

function resolveExtendsTarget(spec: string, fromAbsDir: string, repoRoot: string, workspace: () => WorkspacePackages): ExtendsTarget | null {
  if (spec.startsWith(".") || spec.startsWith("/") || path.isAbsolute(spec)) {
    let target = path.resolve(fromAbsDir, spec);
    if (!/\.json$/i.test(target)) target += ".json";
    return fs.existsSync(target) ? { target, via: "path" } : null;
  }
  // package-style extends: resolve from node_modules only if already installed (no network).
  const parts = spec.split("/");
  const pkg = spec.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0]!;
  const sub = spec.slice(pkg.length).replace(/^\//, "");
  let dir = fromAbsDir;
  for (let depth = 0; depth < 30; depth += 1) {
    const candidate = path.join(dir, "node_modules", pkg, sub || "tsconfig.json");
    const withJson = /\.json$/i.test(candidate) ? candidate : `${candidate}.json`;
    if (fs.existsSync(candidate)) return { target: candidate, via: "node_modules" };
    if (fs.existsSync(withJson)) return { target: withJson, via: "node_modules" };
    const parent = path.dirname(dir);
    if (parent === dir || !parent.startsWith(repoRoot)) break;
    dir = parent;
  }
  // Not installed: a workspace package of this repository with that name (a turbo/pnpm shared config such as
  // @repo/typescript-config) is the same file the package manager would link into node_modules.
  const packageDir = workspace().get(pkg);
  if (!packageDir) return null;
  const target = configFileAt(sub ? path.join(packageDir, sub) : path.join(packageDir, "tsconfig.json"));
  return target ? { target, via: "workspace" } : null;
}

function lazyWorkspacePackages(repoRoot: string, given?: WorkspacePackages): () => WorkspacePackages {
  let workspace = given;
  return () => (workspace ??= workspacePackagesFrom(discoverTsConfigPaths(repoRoot).packageJsonPaths));
}

export function resolveExtendsChain(absConfigPath: string, repoRoot: string, workspacePackages?: WorkspacePackages): ExtendsResolution {
  const chain: string[] = [];
  const unresolvedExtends: string[] = [];
  const workspaceResolved: string[] = [];
  let effective: Record<string, any> = {};
  const seen = new Set<string>();
  let failReason: ExtendsResolution["failReason"] = null;
  const workspace = lazyWorkspacePackages(repoRoot, workspacePackages);

  function load(absPath: string): void {
    const key = path.resolve(absPath);
    if (seen.has(key)) { failReason = "ts_config_extends_cycle"; return; }
    seen.add(key);
    let parsed: any;
    try { parsed = parseJsonc(fs.readFileSync(absPath, "utf8")); } catch { unresolvedExtends.push(rel(repoRoot, absPath)); failReason = failReason || "ts_config_extends_unresolved"; return; }
    for (const spec of toArr(parsed.extends)) {
      const resolved = resolveExtendsTarget(spec, path.dirname(absPath), repoRoot, workspace);
      if (!resolved) { unresolvedExtends.push(spec); failReason = failReason || "ts_config_extends_unresolved"; continue; }
      if (resolved.via === "workspace") workspaceResolved.push(spec);
      chain.push(rel(repoRoot, resolved.target));
      load(resolved.target); // base first
    }
    effective = { ...effective, ...(parsed.compilerOptions || {}) };
  }
  load(absConfigPath);
  return { chain, effectiveCompilerOptions: effective, failed: failReason !== null, failReason, unresolvedExtends, workspaceResolved };
}

/** True when the compiler cannot load this config by itself: a base it cannot find, a cycle, or a base only a workspace package has. */
export function configNeedsFlattening(resolution: ExtendsResolution): boolean {
  return resolution.failed || resolution.workspaceResolved.length > 0;
}

// Compiler options whose values are paths relative to the config file that sets them.
const PATH_OPTIONS = ["baseUrl", "rootDir", "outDir", "declarationDir", "tsBuildInfoFile", "outFile", "out"] as const;
const PATH_LIST_OPTIONS = ["rootDirs", "typeRoots"] as const;
const absPosix = (dir: string, value: string): string => path.resolve(dir, value).replace(/\\/g, "/");
const strings = (value: unknown): string[] | undefined => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : undefined;

type ConfigLayer = { compilerOptions: Record<string, any>; pathsBaseDir: string | null; files?: string[]; include?: string[]; exclude?: string[] };

/**
 * The program the compiler would build from this config, written as one self-contained config: every base that
 * resolves (relative path, installed package or workspace package) merged in compiler order, every base that does not
 * resolve left out and reported, and every path made absolute so the config can live outside the repository. It adds
 * no file or option the repository's own configs do not name; a missing base only loses that base's options.
 */
export function flattenTsConfigForIndexing(absConfigPath: string, repoRoot: string, workspacePackages?: WorkspacePackages): { config: Record<string, any>; unresolvedExtends: string[]; workspaceResolved: string[] } {
  const unresolvedExtends: string[] = [];
  const workspaceResolved: string[] = [];
  const seen = new Set<string>();
  const workspace = lazyWorkspacePackages(repoRoot, workspacePackages);

  function load(absPath: string): ConfigLayer {
    const empty: ConfigLayer = { compilerOptions: {}, pathsBaseDir: null };
    const key = path.resolve(absPath);
    if (seen.has(key)) { unresolvedExtends.push(rel(repoRoot, absPath)); return empty; }
    seen.add(key);
    let parsed: any;
    try { parsed = parseJsonc(fs.readFileSync(absPath, "utf8")); } catch { unresolvedExtends.push(rel(repoRoot, absPath)); return empty; }
    const dir = path.dirname(absPath);
    let merged = empty;
    for (const spec of toArr(parsed.extends)) {
      const resolved = resolveExtendsTarget(spec, dir, repoRoot, workspace);
      if (!resolved) { unresolvedExtends.push(spec); continue; }
      if (resolved.via === "workspace") workspaceResolved.push(spec);
      const base = load(resolved.target);
      merged = {
        compilerOptions: { ...merged.compilerOptions, ...base.compilerOptions },
        pathsBaseDir: base.compilerOptions.paths !== undefined ? base.pathsBaseDir : merged.pathsBaseDir,
        files: base.files ?? merged.files, include: base.include ?? merged.include, exclude: base.exclude ?? merged.exclude,
      };
    }
    const own: Record<string, any> = { ...(parsed.compilerOptions && typeof parsed.compilerOptions === "object" ? parsed.compilerOptions : {}) };
    for (const name of PATH_OPTIONS) if (typeof own[name] === "string") own[name] = absPosix(dir, own[name]);
    for (const name of PATH_LIST_OPTIONS) { const list = strings(own[name]); if (list) own[name] = list.map((v) => absPosix(dir, v)); }
    return {
      compilerOptions: { ...merged.compilerOptions, ...own },
      pathsBaseDir: own.paths !== undefined ? dir : merged.pathsBaseDir,
      files: strings(parsed.files)?.map((v) => absPosix(dir, v)) ?? merged.files,
      include: strings(parsed.include)?.map((v) => absPosix(dir, v)) ?? merged.include,
      exclude: strings(parsed.exclude)?.map((v) => absPosix(dir, v)) ?? merged.exclude,
    };
  }

  const top = load(absConfigPath);
  const configDir = path.dirname(absConfigPath);
  const compilerOptions = { ...top.compilerOptions };
  // `paths` substitutions are relative to baseUrl when one is set (already absolute here), else to the config that set them.
  if (compilerOptions.paths && typeof compilerOptions.paths === "object" && !compilerOptions.baseUrl && top.pathsBaseDir) {
    const base = top.pathsBaseDir;
    compilerOptions.paths = Object.fromEntries(Object.entries(compilerOptions.paths as Record<string, unknown>).map(([pattern, subs]) => [pattern, strings(subs)?.map((v) => absPosix(base, v)) ?? subs]));
  }
  const config: Record<string, any> = { compilerOptions };
  if (top.files) config.files = top.files;
  // Neither files nor include: the compiler takes everything under the config's own folder.
  if (top.include || !top.files) config.include = top.include ?? [absPosix(configDir, "**/*")];
  config.exclude = top.exclude ?? ["node_modules", "bower_components", "jspm_packages", ...(typeof compilerOptions.outDir === "string" ? [compilerOptions.outDir] : [])].map((v) => absPosix(configDir, v));
  let references: unknown;
  try { references = parseJsonc(fs.readFileSync(absConfigPath, "utf8"))?.references; } catch { /* reported by load */ }
  if (Array.isArray(references)) config.references = references.filter((r: any) => typeof r?.path === "string").map((r: any) => ({ ...r, path: absPosix(configDir, r.path) }));
  return { config, unresolvedExtends, workspaceResolved };
}

// ---- classification (pure) ----
export interface ClassifyContext {
  // another indexable primary `tsconfig.json` exists in the same dir as this config
  dirHasPrimaryProject: boolean;
}

export function classifyTsConfig(cfg: {
  fileName: string;
  parseError: string | null;
  include: string[];
  files: string[];
  references: string[];
  hasCompilerOptions: boolean;
}, ctx: ClassifyContext): { classification: TsConfigClassification; indexable: boolean; reason: string } {
  if (cfg.parseError) return { classification: "parse_error", indexable: false, reason: `config did not parse: ${cfg.parseError}` };
  const name = cfg.fileName.toLowerCase();
  // Lint configs (eslint) typically include the whole repo as one program — not a build project.
  if (/\.eslint\.json$/.test(name) || name === "tsconfig.eslint.json") {
    return { classification: "lint", indexable: false, reason: "lint config (includes repo-wide for linting, not a build program)" };
  }
  if (/\.(spec|test)\.json$/.test(name)) {
    // Only index a test/spec config if it is the sole config covering its dir.
    const indexable = !ctx.dirHasPrimaryProject;
    return { classification: "test_spec", indexable, reason: indexable ? "test/spec config is the only config in its directory; indexed" : "test/spec config; a primary project config covers this directory" };
  }
  if (cfg.references.length > 0) {
    return { classification: "reference_root", indexable: true, reason: `defines project references (${cfg.references.length})` };
  }
  if (cfg.include.length > 0 || cfg.files.length > 0) {
    if (/\.build\.json$/.test(name) && ctx.dirHasPrimaryProject) {
      return { classification: "build_generated", indexable: false, reason: "build-variant config; a primary project config covers this directory" };
    }
    return { classification: "project", indexable: true, reason: `defines a program (${cfg.include.length ? "include" : "files"})` };
  }
  // compilerOptions-only configs
  if (/(^|[.\-])(base|options)\.json$/.test(name)) {
    return { classification: "base", indexable: false, reason: "pure base/shared config (compilerOptions only, named base/options)" };
  }
  if (ctx.dirHasPrimaryProject) {
    return { classification: "secondary_variant", indexable: false, reason: "compilerOptions-only variant; a primary project config covers this directory" };
  }
  // a bare config (compilerOptions only) that is the dir's only config: TS default-includes the dir's
  // sources, so it is a real indexable program.
  if (cfg.hasCompilerOptions || true) {
    return { classification: "project", indexable: true, reason: "sole config in directory (default-includes directory sources)" };
  }
}

// ---- topology (pure) ----
export function detectTsTopology(configs: Array<{ isRoot: boolean; fileName: string; indexable: boolean; references: string[] }>): TsTopologyMode {
  const indexable = configs.filter((c) => c.indexable);
  if (indexable.length === 0) return "NO_INDEXABLE_TS_CONFIG";
  const rootIndexable = indexable.find((c) => c.isRoot && c.fileName.toLowerCase() === "tsconfig.json");
  if (rootIndexable) {
    if (rootIndexable.references.length > 0) return "REFERENCE_GRAPH";
    // root tsconfig.json with no references => the classic single-root program.
    return "SINGLE_ROOT";
  }
  if (indexable.some((c) => c.references.length > 0)) return "REFERENCE_GRAPH";
  return "INDEPENDENT_PROJECTS";
}

// ---- top-level discovery ----
export function discoverTsProjects(repoRoot: string): TsDiscoveryResult {
  const root = path.resolve(repoRoot);
  const { paths, packageJsonPaths, scannedRoots, discoveryLimits, discoveryTruncations } = discoverTsConfigPaths(root);
  const workspacePackages = workspacePackagesFrom(packageJsonPaths);

  // First pass: parse + raw fields, and find which dirs have a primary indexable `tsconfig.json`.
  const raw = paths.map((abs) => {
    const dir = rel(root, path.dirname(abs)) || ".";
    const fileName = path.basename(abs);
    let parsed: any = {};
    let parseError: string | null = null;
    try { parsed = parseJsonc(fs.readFileSync(abs, "utf8")); } catch (e: any) { parseError = String(e?.message || e).slice(0, 200); }
    return {
      abs, path: rel(root, abs), dir, fileName,
      isRoot: dir === ".",
      parseError,
      extends: toArr(parsed.extends),
      references: Array.isArray(parsed.references) ? parsed.references.map((r: any) => String(r?.path ?? "")).filter(Boolean) : [],
      include: toArr(parsed.include),
      files: toArr(parsed.files),
      hasCompilerOptions: Boolean(parsed.compilerOptions),
    };
  });

  // A dir "has a primary project" if its tsconfig.json has include/files/references (a real program).
  const dirHasPrimary = new Set<string>();
  for (const r of raw) {
    if (r.fileName.toLowerCase() === "tsconfig.json" && !r.parseError && (r.include.length > 0 || r.files.length > 0 || r.references.length > 0)) {
      dirHasPrimary.add(r.dir);
    }
  }

  const configs: DiscoveredTsConfig[] = raw.map((r) => {
    const isThePrimary = r.fileName.toLowerCase() === "tsconfig.json";
    const dirHasPrimaryProject = dirHasPrimary.has(r.dir) && !isThePrimary;
    const c = classifyTsConfig(r, { dirHasPrimaryProject });
    const extendsResolution = r.parseError
      ? { chain: [], effectiveCompilerOptions: {}, failed: true, failReason: "ts_config_extends_unresolved" as const, unresolvedExtends: [], workspaceResolved: [] }
      : resolveExtendsChain(r.abs, root, workspacePackages);
    return {
      path: r.path, dir: r.dir, fileName: r.fileName, isRoot: r.isRoot, parseError: r.parseError,
      extends: r.extends, references: r.references, include: r.include, files: r.files, hasCompilerOptions: r.hasCompilerOptions,
      extendsResolution,
      classification: c.classification, indexable: c.indexable, classificationReason: c.reason,
    };
  });

  const topology = detectTsTopology(configs.map((c) => ({ isRoot: c.isRoot, fileName: c.fileName, indexable: c.indexable, references: c.references })));
  return {
    repoRoot: root,
    scannedRoots,
    workspacePackages,
    discoveryLimits,
    discoveryTruncations,
    hasNodeModules: fs.existsSync(path.join(root, "node_modules")),
    configs,
    indexableConfigs: configs.filter((c) => c.indexable),
    baseConfigs: configs.filter((c) => c.classification === "base" || c.classification === "lint"),
    failedConfigs: configs.filter((c) => c.parseError || c.extendsResolution.failed),
    topology,
  };
}
