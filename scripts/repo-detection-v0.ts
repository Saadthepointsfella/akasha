import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { RepoDetection, RepoDetectionSignal, RepoScanUnknown, UnsupportedSurface } from "./repo-scan-artifacts-v0";
import { BASE_REPO_SCAN_CAVEATS } from "./repo-scan-artifacts-v0";
import type { ResolvedRepoInput } from "./repo-source-resolver-v0";
import type { DetectionScope, EnumerationCap } from "./lib/front-half-coverage-v0";
import { walkRepoFiles } from "./lib/repo-file-walk-v0";
import { isPrismaSchemaAnchor } from "./lib/prisma-schema-files-v0";

type Manifest = { rel: string; text: string };

type RepoSnapshot = {
  files: string[];
  packageJson: any | null;
  manifests: {
    packageJson: Array<{ rel: string; pkg: any }>;
    python: Manifest[];
    cargo: Manifest[];
  };
};

function repoRel(repoRoot: string, fullPath: string): string {
  return path.relative(repoRoot, fullPath).replace(/\\/g, "/");
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function existsFile(repoRoot: string, rel: string): boolean {
  return fs.existsSync(path.join(repoRoot, rel));
}

function readPackageJson(repoRoot: string): any | null {
  const p = path.join(repoRoot, "package.json");
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

// Path enumeration is uncapped and shared with DATA inventory and dispatch (lib/repo-file-walk-v0): a
// capped list in readdir order hid whole workspaces (cal.com's packages/prisma/schema.prisma). Only content
// reads are capped, and those are ordered so likely model/schema files are read first.
function walkFiles(repoRoot: string): string[] {
  return walkRepoFiles(repoRoot).map((full) => repoRel(repoRoot, full)).sort();
}

const CONTENT_READ_CAP = 1500;
const MANIFEST_READ_CAP = 10000;

const PACKAGE_JSON_RE = /(^|\/)package\.json$/;
const PYTHON_MANIFEST_RE = /(^|\/)(pyproject\.toml|requirements[^/]*\.(txt|in)|requirements\/[^/]+\.(txt|in)|setup\.cfg|Pipfile)$/;
const CARGO_MANIFEST_RE = /(^|\/)Cargo\.toml$/;

function readManifests(repoRoot: string, files: string[]): { manifests: RepoSnapshot["manifests"]; capHit: boolean } {
  const manifests: RepoSnapshot["manifests"] = { packageJson: [], python: [], cargo: [] };
  let reads = 0;
  let capHit = false;
  const read = (rel: string): string | null => {
    if (reads >= MANIFEST_READ_CAP) { capHit = true; return null; }
    reads += 1;
    try {
      return fs.readFileSync(path.join(repoRoot, rel), "utf8");
    } catch {
      return null;
    }
  };
  // Shallow manifests first, so a cap (if ever hit) drops the deepest workspaces, never the root.
  const byDepth = [...files].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  for (const rel of byDepth) {
    if (PACKAGE_JSON_RE.test(rel)) {
      const text = read(rel);
      if (text === null) continue;
      try {
        manifests.packageJson.push({ rel, pkg: JSON.parse(text) });
      } catch {
        // non-JSON package.json: skip, never throw during detection
      }
    } else if (PYTHON_MANIFEST_RE.test(rel)) {
      const text = read(rel);
      if (text !== null) manifests.python.push({ rel, text });
    } else if (CARGO_MANIFEST_RE.test(rel)) {
      const text = read(rel);
      if (text !== null) manifests.cargo.push({ rel, text });
    }
  }
  return { manifests, capHit };
}

function deps(pkg: any | null): Record<string, string> {
  if (!pkg) return {};
  return { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}), ...(pkg.peerDependencies || {}) };
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// One helper for every manifest-based detector: returns the enumerated manifests (root and every
// workspace/package) that declare the dependency, so no detector is root-only.
function packageManifestsWithDependency(snapshot: RepoSnapshot, name: string): string[] {
  return snapshot.manifests.packageJson
    .filter((row) => Object.prototype.hasOwnProperty.call(deps(row.pkg), name))
    .map((row) => row.rel);
}

function pythonManifestsWithDependency(snapshot: RepoSnapshot, name: string): string[] {
  const re = new RegExp(`(^|[^A-Za-z0-9_.-])${escapeRe(name)}([^A-Za-z0-9_.-]|$)`, "i");
  return snapshot.manifests.python.filter((row) => re.test(row.text)).map((row) => row.rel);
}

function cargoManifestsWithDependency(snapshot: RepoSnapshot, name: string): string[] {
  const n = escapeRe(name);
  const re = new RegExp(`(^|\\n)\\s*(?:${n}(?:\\.[A-Za-z_-]+)?\\s*=|\\[(?:[A-Za-z_.-]*\\.)?dependencies\\.${n}\\])`, "i");
  return snapshot.manifests.cargo.filter((row) => re.test(row.text)).map((row) => row.rel);
}

// Content reads are capped; order candidates so files likely to declare models/schemas are read first.
function orderForContentReads(files: string[], priority: (rel: string) => number): string[] {
  return files
    .map((rel) => ({ rel, rank: priority(rel) }))
    .sort((a, b) => a.rank - b.rank || a.rel.localeCompare(b.rel))
    .map((row) => row.rel);
}

function pythonReadPriority(rel: string): number {
  const base = rel.split("/").pop() || rel;
  if (/(^|\/)(tests?|testing)\//i.test(rel) || /^test_|_test\.py$/i.test(base)) return 4;
  if (/(^|\/)migrations\//i.test(rel)) return 3;
  if (/^models?\.py$/i.test(base) || /(^|\/)models\//i.test(rel)) return 0;
  if (/^(db|database|tables|schema|schemas|orm|entities|entity|base|manage|settings)\.py$/i.test(base)) return 1;
  return 2;
}

function rustReadPriority(rel: string): number {
  const base = rel.split("/").pop() || rel;
  if (/(^|\/)(tests?|benches|examples)\//i.test(rel)) return 3;
  if (/^(schema|models?|entities|entity|tables|db|database)\.rs$/i.test(base) || /(^|\/)(entities|entity|models|schema)\//i.test(rel)) return 0;
  return 1;
}

function matchingFiles(snapshot: RepoSnapshot, pattern: RegExp, limit = 8): string[] {
  return snapshot.files.filter((file) => pattern.test(file)).slice(0, limit);
}

// Bounded scan of first-party Python source for framework import/usage evidence. Used to
// detect Django/SQLAlchemy from actual imports and model declarations rather than from
// generic filenames (e.g. a bare settings.py, which Flask apps also have). Vendored
// dependencies are already excluded by walkFiles' SKIP_DIRS (.venv/venv/node_modules).
// Bounded scan of first-party Python source for framework import/usage evidence. Used to
// detect Django/SQLAlchemy from actual imports and model declarations rather than from
// generic filenames (e.g. a bare settings.py, which Flask apps also have). Vendored
// dependencies are already excluded by walkFiles' SKIP_DIRS (.venv/venv/node_modules).
function scanPythonSourceEvidence(repoRoot: string, files: string[]): {
  django: string[];
  sqlalchemy: string[];
  readCapHit: boolean;
} {
  const django: string[] = [];
  const sqlalchemy: string[] = [];
  const djangoRe = /\bfrom\s+django\b|\bimport\s+django\b|\bmodels\.Model\b/;
  const sqlalchemyRe = /\bfrom\s+sqlalchemy\b|\bimport\s+sqlalchemy\b|\bflask_sqlalchemy\b|\bdeclarative_base\b|\bDeclarativeBase\b|\bmapped_column\b|\bMapped\[|__tablename__|\bdb\.Model\b/;
  const candidates = orderForContentReads(files.filter((rel) => rel.endsWith(".py")), pythonReadPriority);
  for (const rel of candidates.slice(0, CONTENT_READ_CAP)) {
    if (django.length >= 8 && sqlalchemy.length >= 8) break;
    let text = "";
    try {
      text = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    } catch {
      continue;
    }
    if (django.length < 8 && djangoRe.test(text)) django.push(rel);
    if (sqlalchemy.length < 8 && sqlalchemyRe.test(text)) sqlalchemy.push(rel);
  }
  return { django, sqlalchemy, readCapHit: candidates.length > CONTENT_READ_CAP && (django.length === 0 || sqlalchemy.length === 0) };
}

function signal(input: {
  surfaceKind: RepoDetectionSignal["surfaceKind"];
  name: string;
  detector: string;
  matchedFiles: string[];
  matchedDependency?: string;
  confidence: RepoDetectionSignal["confidence"];
  supportStatus: RepoDetectionSignal["supportStatus"];
  consequence: string;
}): RepoDetectionSignal {
  const seed = [input.surfaceKind, input.name, input.detector, input.matchedFiles.join(","), input.matchedDependency || ""].join("|");
  return {
    id: `repo-detect:${hash(seed)}`,
    surfaceKind: input.surfaceKind,
    name: input.name,
    detector: input.detector,
    matchedFiles: input.matchedFiles,
    ...(input.matchedDependency ? { matchedDependency: input.matchedDependency } : {}),
    confidence: input.confidence,
    supportStatus: input.supportStatus,
    evidenceRefs: input.matchedFiles.length ? input.matchedFiles.map((file) => `repo-file:${file}`) : [`repo-detect:${input.detector}`],
    consequence: input.consequence,
  };
}

export function detectRepoSurfaces(resolved: ResolvedRepoInput): RepoDetection {
  const repoRoot = resolved.workingTreePath;
  const files = fs.existsSync(repoRoot) ? walkFiles(repoRoot) : [];
  const manifestRead = readManifests(repoRoot, files);
  const snapshot: RepoSnapshot = {
    files,
    packageJson: readPackageJson(repoRoot),
    manifests: manifestRead.manifests,
  };
  const signals: RepoDetectionSignal[] = [];
  const capDetails: EnumerationCap[] = [];
  if (manifestRead.capHit) capDetails.push({ walker: "readManifests", cap: MANIFEST_READ_CAP, kind: "read_count", hit: true, estimatedSkippedUnknown: true, reason: "manifest read cap hit; the deepest package/pyproject/requirements/Cargo manifests were not read" });

  const cargoManifests = matchingFiles(snapshot, CARGO_MANIFEST_RE, Number.MAX_SAFE_INTEGER);
  if (cargoManifests.length > 0) {
    signals.push(signal({ surfaceKind: "language", name: "Rust", detector: "Cargo.toml", matchedFiles: cargoManifests.slice(0, 8), confidence: "high", supportStatus: "supported", consequence: "Rust lexical language substrate is repo-ready; DATA bridge support depends on specific adapters." }));
  }
  const tsFiles = matchingFiles(snapshot, /\.(tsx?|jsx?|mjs|cjs)$/i);
  if (existsFile(repoRoot, "package.json") || existsFile(repoRoot, "tsconfig.json") || tsFiles.length > 0) {
    signals.push(signal({ surfaceKind: "language", name: "TypeScript/JavaScript", detector: "package.json/tsconfig/source files", matchedFiles: [...matchingFiles(snapshot, /^package\.json$/), ...matchingFiles(snapshot, /^tsconfig\.json$/), ...tsFiles].slice(0, 8), confidence: existsFile(repoRoot, "package.json") ? "high" : "medium", supportStatus: "supported", consequence: "TS/JS surfaces can be detected; full repo render dispatch remains skeleton-only in this pass." }));
  }
  const pyFiles = matchingFiles(snapshot, /\.py$/i);
  const pyManifests = snapshot.manifests.python.map((row) => row.rel);
  const setupPys = matchingFiles(snapshot, /(^|\/)setup\.py$/);
  if (pyManifests.length > 0 || setupPys.length > 0 || pyFiles.length > 0) {
    signals.push(signal({ surfaceKind: "language", name: "Python", detector: "python config/source files", matchedFiles: [...pyManifests, ...setupPys, ...pyFiles].slice(0, 8), confidence: pyFiles.length > 0 ? "high" : "medium", supportStatus: "supported", consequence: "Python AST substrate exists; adapter dispatch is not automatic in repo-scan v0." }));
  }
  const sqlFiles = matchingFiles(snapshot, /(^|\/)(migrations|db|supabase\/migrations)\/.*\.sql$|\.sql$/i);
  if (sqlFiles.length > 0) {
    signals.push(signal({ surfaceKind: "schema_source", name: "Raw SQL files", detector: "sql file paths", matchedFiles: sqlFiles, confidence: "medium", supportStatus: "unknown", consequence: "SQL files detected, but generic DATA inventory discovery from arbitrary migrations is not implemented in v0." }));
  }

  const sqlxManifests = cargoManifestsWithDependency(snapshot, "sqlx");
  if (sqlxManifests.length > 0) {
    signals.push(signal({ surfaceKind: "data_bridge", name: "Rust SQLx", detector: "Cargo.toml dependency", matchedFiles: sqlxManifests.slice(0, 8), matchedDependency: "sqlx", confidence: "high", supportStatus: "supported", consequence: "Rust SQLx lexical bridge can accept static SQL literals/query files when they match discovered DATA inventory." }));
  }
  // Bounded Rust ORM source scan: Diesel `table!` macros, SeaORM `DeriveEntityModel`. Reads are capped,
  // so likely schema/entity files are read first.
  const rustOrmDieselFiles: string[] = [];
  const rustOrmSeaormFiles: string[] = [];
  const rustCandidates = orderForContentReads(snapshot.files.filter((rel) => rel.endsWith(".rs")), rustReadPriority);
  for (const rel of rustCandidates.slice(0, CONTENT_READ_CAP)) {
    if (rustOrmDieselFiles.length >= 8 && rustOrmSeaormFiles.length >= 8) break;
    let t = "";
    try { t = fs.readFileSync(path.join(repoRoot, rel), "utf8"); } catch { continue; }
    if (rustOrmDieselFiles.length < 8 && /(?:diesel\s*::\s*)?table!\s*\{/.test(t)) rustOrmDieselFiles.push(rel);
    if (rustOrmSeaormFiles.length < 8 && /DeriveEntityModel/.test(t)) rustOrmSeaormFiles.push(rel);
  }
  if (rustCandidates.length > CONTENT_READ_CAP && (rustOrmDieselFiles.length === 0 || rustOrmSeaormFiles.length === 0)) {
    capDetails.push({ walker: "rustOrmSourceScan", cap: CONTENT_READ_CAP, kind: "read_count", hit: true, estimatedSkippedUnknown: true, reason: "Rust ORM source scan read the highest-priority .rs files only" });
  }
  const dieselManifests = cargoManifestsWithDependency(snapshot, "diesel");
  if (dieselManifests.length > 0 || rustOrmDieselFiles.length > 0) {
    signals.push(signal({ surfaceKind: "data_bridge", name: "Rust Diesel", detector: "diesel dependency or table! macro source", matchedFiles: [...dieselManifests, ...rustOrmDieselFiles].slice(0, 8), matchedDependency: dieselManifests.length > 0 ? "diesel" : undefined, confidence: dieselManifests.length > 0 ? "high" : "medium", supportStatus: "supported", consequence: "Diesel DATA bridge: lexical table! inventory plus static query call-site rays matched to discovered DATA inventory." }));
  }
  const seaormManifests = [...new Set([...cargoManifestsWithDependency(snapshot, "sea-orm"), ...cargoManifestsWithDependency(snapshot, "sea_orm")])];
  if (seaormManifests.length > 0 || rustOrmSeaormFiles.length > 0) {
    signals.push(signal({ surfaceKind: "data_bridge", name: "Rust SeaORM", detector: "sea-orm dependency or DeriveEntityModel source", matchedFiles: [...seaormManifests, ...rustOrmSeaormFiles].slice(0, 8), matchedDependency: seaormManifests.length > 0 ? "sea-orm" : undefined, confidence: seaormManifests.length > 0 ? "high" : "medium", supportStatus: "supported", consequence: "SeaORM DATA bridge: structural entity inventory plus static query call-site rays matched to discovered DATA inventory." }));
  }
  const prismaSchemaFiles = snapshot.files.filter(isPrismaSchemaAnchor).slice(0, 8);
  if (prismaSchemaFiles.length > 0) {
    signals.push(signal({ surfaceKind: "schema_source", name: "Prisma schema", detector: "schema.prisma or prisma/schema/*.prisma", matchedFiles: prismaSchemaFiles, confidence: prismaSchemaFiles.some((file) => file === "prisma/schema.prisma" || file.startsWith("prisma/schema/")) ? "high" : "medium", supportStatus: "supported", consequence: "Prisma schema produces repo DATA inventory (models -> tables, @@map/@@schema honored)." }));
    signals.push(signal({ surfaceKind: "data_bridge", name: "Prisma", detector: "schema.prisma or prisma/schema/*.prisma", matchedFiles: prismaSchemaFiles, confidence: "high", supportStatus: "supported", consequence: "Prisma call-site dispatch extracts literal prisma.<model>.<op>() and transaction-client tx.<model>.<op>() into DATA rays against the schema inventory; dynamic/computed accessors abstain." }));
  }
  const drizzleManifests = packageManifestsWithDependency(snapshot, "drizzle-orm");
  const drizzleConfigs = matchingFiles(snapshot, /(^|\/)drizzle\.config\.[^/]+$/);
  if (drizzleManifests.length > 0 || drizzleConfigs.length > 0) {
    signals.push(signal({ surfaceKind: "data_bridge", name: "Drizzle", detector: "drizzle dependency/config", matchedFiles: [...drizzleManifests, ...drizzleConfigs].slice(0, 8), matchedDependency: drizzleManifests.length > 0 ? "drizzle-orm" : undefined, confidence: "high", supportStatus: "supported", consequence: "Drizzle adapter exists, but repo-scan v0 does not dispatch adapters automatically." }));
  }
  const supabaseManifests = packageManifestsWithDependency(snapshot, "@supabase/supabase-js");
  if (supabaseManifests.length > 0) {
    const root = supabaseManifests.includes("package.json");
    signals.push(signal({ surfaceKind: "data_bridge", name: "Supabase JS", detector: root ? "package.json dependency" : "workspace package.json dependency", matchedFiles: supabaseManifests.slice(0, 8), matchedDependency: "@supabase/supabase-js", confidence: "high", supportStatus: "supported", consequence: "Supabase JS adapter exists, but it requires DATA inventory and is not auto-dispatched in repo-scan v0." }));
  }
  const pyEvidence = scanPythonSourceEvidence(repoRoot, snapshot.files);
  if (pyEvidence.readCapHit) capDetails.push({ walker: "scanPythonSourceEvidence", cap: CONTENT_READ_CAP, kind: "read_count", hit: true, estimatedSkippedUnknown: true, reason: "Python framework source scan read the highest-priority .py files only" });

  // Django requires real evidence: a django dependency, a manage.py that actually uses
  // Django, or first-party `from django` / `models.Model` source. A bare settings.py is
  // NOT sufficient (Flask apps also ship a settings.py).
  const djangoManifests = pythonManifestsWithDependency(snapshot, "django");
  const djangoManagePys = matchingFiles(snapshot, /(^|\/)manage\.py$/, Number.MAX_SAFE_INTEGER)
    .filter((rel) => { try { return /django/i.test(fs.readFileSync(path.join(repoRoot, rel), "utf8")); } catch { return false; } });
  if (djangoManifests.length > 0 || djangoManagePys.length > 0 || pyEvidence.django.length > 0) {
    signals.push(signal({
      surfaceKind: "framework",
      name: "Django",
      detector: "django dependency / manage.py django usage / django import or models.Model source",
      matchedFiles: [...new Set([...djangoManagePys, ...pyEvidence.django, ...djangoManifests])].slice(0, 8),
      matchedDependency: djangoManifests.length > 0 ? "django" : undefined,
      confidence: djangoManifests.length > 0 || djangoManagePys.length > 0 ? "high" : "medium",
      supportStatus: "supported",
      consequence: "Django adapter exists, but repo-scan v0 does not dispatch adapters automatically.",
    }));
  }

  // SQLAlchemy detection includes Flask-SQLAlchemy (depends on SQLAlchemy) and first-party
  // SQLAlchemy import/declaration evidence scanned across the repo (not just the first few
  // files). Both Django and SQLAlchemy may be detected for multi-framework repos.
  const sqlalchemyManifests = pythonManifestsWithDependency(snapshot, "sqlalchemy");
  const flaskSqlalchemyManifests = [...new Set([...pythonManifestsWithDependency(snapshot, "flask-sqlalchemy"), ...pythonManifestsWithDependency(snapshot, "flask_sqlalchemy")])];
  const sqlalchemyDepManifests = [...new Set([...sqlalchemyManifests, ...flaskSqlalchemyManifests])];
  if (sqlalchemyDepManifests.length > 0 || pyEvidence.sqlalchemy.length > 0) {
    signals.push(signal({
      surfaceKind: "data_bridge",
      name: "SQLAlchemy",
      detector: "sqlalchemy/flask-sqlalchemy dependency or sqlalchemy import/declaration source",
      matchedFiles: [...sqlalchemyDepManifests, ...pyEvidence.sqlalchemy].slice(0, 8),
      matchedDependency: sqlalchemyManifests.length > 0 ? "sqlalchemy" : flaskSqlalchemyManifests.length > 0 ? "flask-sqlalchemy" : undefined,
      confidence: sqlalchemyDepManifests.length > 0 ? "high" : "medium",
      supportStatus: "supported",
      consequence: "SQLAlchemy adapter exists, but repo-scan v0 does not dispatch adapters automatically.",
    }));
  }

  const counts = {
    supported: signals.filter((row) => row.supportStatus === "supported").length,
    unsupported: signals.filter((row) => row.supportStatus === "unsupported").length,
    blocked: signals.filter((row) => row.supportStatus === "blocked").length,
    unknown: signals.filter((row) => row.supportStatus === "unknown").length,
  };

  // ---- Front-half detection-scope ledger: record WHERE each data-surface detector looked, so a
  // non-detection is phrased as scoped ("not detected in scanned locations"), never proven absence. ----
  // Path enumeration is complete; only the manifest read cap can hide a manifest-based detection.
  const capHit = manifestRead.capHit;
  const detected = (n: string): boolean => signals.some((s) => s.name === n);
  const workspacePkgRoots = snapshot.files
    .filter((f) => PACKAGE_JSON_RE.test(f) && f !== "package.json")
    .map((f) => f.replace(/\/?package\.json$/, "") || ".");
  const makeScope = (adapter: string, surfaceKind: string, isDetected: boolean, locations: string[], workspaceRoots: string[]): DetectionScope => {
    const scopeLimited = !isDetected && capHit;
    const scopeCompleteness: DetectionScope["scopeCompleteness"] = isDetected || !scopeLimited ? "complete" : "partial";
    return {
      adapter, surfaceKind,
      locationsChecked: locations,
      packageRootsDiscovered: workspaceRoots.slice(0, 16),
      workspaceRootsChecked: workspaceRoots.slice(0, 16),
      scopeCompleteness,
      missIsScoped: scopeLimited,
      absenceClaimAllowed: isDetected || scopeCompleteness === "complete",
      notes: scopeLimited ? ["manifest read cap hit before every workspace manifest was read"] : [],
    };
  };
  const workspaceLocation = workspacePkgRoots.length ? [`workspace package.json roots (${snapshot.manifests.packageJson.length} manifests read)`] : [];
  const detectionScopes: DetectionScope[] = [
    makeScope("supabase", "data_bridge", detected("Supabase JS"), ["root package.json", ...workspaceLocation], workspacePkgRoots),
    makeScope("drizzle", "data_bridge", detected("Drizzle"), ["root package.json", ...workspaceLocation, "drizzle.config.* (recursive glob over enumerated files)"], workspacePkgRoots),
    makeScope("prisma", "schema_source", detected("Prisma schema") || detected("Prisma"), ["schema.prisma and prisma/schema/*.prisma (recursive glob over enumerated files)"], []),
  ];

  return {
    schemaVersion: "akasha.repo_detection.v0",
    generatedFromSourceReadOnly: true,
    repo: { safeRepoSlug: resolved.safeRepoSlug, workingTreePath: resolved.workingTreePath },
    detections: signals,
    counts,
    enumeration: { filesEnumerated: snapshot.files.length, fileCapHit: false, depthCapHit: false, capDetails },
    detectionScopes,
    caveats: BASE_REPO_SCAN_CAVEATS,
  };
}

export function unsupportedSurfacesFromDetection(detection: RepoDetection): UnsupportedSurface[] {
  return detection.detections
    .filter((row) => row.supportStatus === "unsupported")
    .map((row) => ({
      id: `unsupported:${hash(row.id)}`,
      surfaceKind: row.surfaceKind,
      name: row.name,
      detector: row.detector,
      evidenceRefs: row.evidenceRefs,
      reason: "Detected surface has no repo-ready adapter in Akasha v0.",
      consequence: row.consequence,
      acceptedRayCount: 0,
      doesNotImplyAbsence: true,
    }));
}

export function unknownsFromDetection(detection: RepoDetection): RepoScanUnknown[] {
  return detection.detections
    .filter((row) => row.supportStatus === "unknown" || row.supportStatus === "blocked")
    .map((row) => ({
      id: `unknown:${hash(row.id)}`,
      kind: row.name,
      source: row.detector,
      reason: row.supportStatus === "blocked" ? "Detected surface is blocked by missing prerequisites." : "Detected surface cannot be resolved to accepted evidence in repo-scan v0.",
      evidenceRefs: row.evidenceRefs,
      status: "unknown",
      consequence: row.consequence,
    }));
}
