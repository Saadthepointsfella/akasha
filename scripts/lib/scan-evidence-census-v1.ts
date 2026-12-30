// Evidence census and produced-evidence reader for scan expectations v1 (impure halves of
// scan-expectations-v1.ts). The census is its own complete pass over the repository's tracked files
// (git ls-files), never the capped detection walk, so a detection miss is caught by a second path.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  CENSUS_LANGUAGES, EVIDENCE_CENSUS_SCHEMA, rayFamilyForAdapterDir,
  type CensusLanguage, type DataMarker, type DataMarkerFamily, type EvidenceCensus, type LaneRun, type ProducedEvidence,
} from "./scan-expectations-v1";
import { prismaSchemaFiles, prismaSchemaRoot } from "./prisma-schema-files-v0";

/** The product's vendored/build skip rules (repo-detection-v0 SKIP_DIRS), applied to every path segment. */
export const CENSUS_SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", "coverage", ".venv", "venv", "__pycache__",
  "topology", "agent-context-readiness", "fixtures", "test-fixtures", "__fixtures__", "testdata",
]);
const LANGUAGE_OF_EXTENSION: Record<string, CensusLanguage> = {
  ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript", ".cts": "typescript", ".js": "typescript", ".jsx": "typescript", ".mjs": "typescript", ".cjs": "typescript",
  ".py": "python", ".rs": "rust",
};
// Every source path up to 200,000 per language, so the missing-folder counts cover the whole language.
const PATH_SAMPLE = 200_000;
const SQL_READ_LIMIT = 4_000;
const SQL_READ_BYTES = 256 * 1024;
const PRISMA_READ_BYTES = 2 * 1024 * 1024;
// Counted here with its own pattern, not the inventory's parser, so a parser miss shows as a gap.
const PRISMA_MODEL = /^\s*model\s+[A-Za-z_]\w*\s*\{/gm;
const DDL = /\bcreate\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(?:table|view|materialized\s+view|type)\b/i;
const CARGO_DB_DEP = /^\s*(?:\[[\w.-]*dependencies\.)?(sqlx|diesel|sea-orm)\b\s*(?:[=.\]])/m;

export function languageOfPath(file: string): CensusLanguage | null {
  if (file.endsWith(".d.ts")) return null;
  return LANGUAGE_OF_EXTENSION[path.extname(file).toLowerCase()] ?? null;
}

function skipped(file: string): boolean {
  return file.split("/").slice(0, -1).some((segment) => CENSUS_SKIP_DIRS.has(segment));
}

function trackedFiles(repoRoot: string): { files: string[]; source: EvidenceCensus["source"] } {
  const listed = spawnSync("git", ["-c", `safe.directory=${repoRoot.replaceAll("\\", "/")}`, "-C", repoRoot, "ls-files", "-z", "--cached"], { encoding: "utf8", windowsHide: true, maxBuffer: 512 * 1024 * 1024, timeout: 120_000 });
  if (listed.status === 0) return { files: String(listed.stdout).split("\0").filter(Boolean), source: "git-ls-files" };
  // Not a Git checkout: an uncapped walk with the same skip rules.
  const files: string[] = [];
  const stack = [""];
  while (stack.length) {
    const relative = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(path.join(repoRoot, relative), { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (!CENSUS_SKIP_DIRS.has(entry.name)) stack.push(next); }
      else if (entry.isFile()) files.push(next);
    }
  }
  return { files: files.sort(), source: "filesystem-walk" };
}

const dirOf = (file: string): string => { const index = file.lastIndexOf("/"); return index < 0 ? "" : file.slice(0, index); };

function readHead(repoRoot: string, file: string, bytes: number): string {
  let fd: number | null = null;
  try {
    fd = fs.openSync(path.join(repoRoot, file), "r");
    const buffer = Buffer.alloc(bytes);
    const read = fs.readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch { return ""; } finally { if (fd !== null) fs.closeSync(fd); }
}

/** Data markers anywhere in the tree. Each marker names the root its data lives under. */
export function dataMarkersFor(repoRoot: string, files: string[]): DataMarker[] {
  const markers: DataMarker[] = [];
  const add = (family: DataMarkerFamily, file: string, root: string, detail: string | null = null, models?: number): void => {
    markers.push({ family, path: file, root, detail, ...(models === undefined ? {} : { models }) });
  };
  const managePy = files.filter((file) => /(^|\/)manage\.py$/.test(file));
  const prismaText = (file: string): string => readHead(repoRoot, file, PRISMA_READ_BYTES);
  const prismaFiles = new Set(prismaSchemaFiles(files, prismaText));
  let sqlReads = 0;
  for (const file of files) {
    const base = file.slice(file.lastIndexOf("/") + 1);
    if (prismaFiles.has(file)) {
      // A prisma/schema/ folder's data (migrations) sits beside it, under the prisma/ folder.
      const schemaRoot = prismaSchemaRoot(file);
      const models = prismaText(file).replace(/\/\/.*$/gm, "").match(PRISMA_MODEL)?.length ?? 0;
      add("prisma", file, schemaRoot.endsWith("prisma/schema") ? dirOf(schemaRoot) : schemaRoot, null, models);
    } else if (/^drizzle\.config\.[cm]?[jt]s$/.test(base)) add("drizzle", file, dirOf(file));
    else if (/(^|\/)supabase\/(config\.toml|migrations\/[^/]+\.sql)$/.test(file)) add("supabase", file, file.slice(0, file.indexOf("supabase/") + "supabase".length));
    else if (base === "Cargo.toml") {
      const match = CARGO_DB_DEP.exec(readHead(repoRoot, file, 128 * 1024));
      if (match) add("cargo", file, dirOf(file), match[1]!);
    }
    if (managePy.length && (base === "models.py" || /(^|\/)models\/[^/]+\.py$/.test(file))) add("django", file, base === "models.py" ? file : dirOf(file));
    if (base.toLowerCase().endsWith(".sql") && !/(^|\/)supabase\//.test(file)) {
      if (sqlReads < SQL_READ_LIMIT) { sqlReads += 1; if (DDL.test(readHead(repoRoot, file, SQL_READ_BYTES))) add("sql", file, file, "ddl"); }
      else add("sql", file, file, "unread");
    }
  }
  return markers;
}

export function takeEvidenceCensus(repoRoot: string): EvidenceCensus {
  const root = path.resolve(repoRoot);
  const listed = trackedFiles(root);
  const files = listed.files.map((file) => file.replaceAll("\\", "/")).filter((file) => !skipped(file));
  const sourceFiles = { typescript: 0, python: 0, rust: 0 } as Record<CensusLanguage, number>;
  const sourcePaths = { typescript: [], python: [], rust: [] } as Record<CensusLanguage, string[]>;
  let trackedBytes = 0, sourceBytes = 0;
  const sourceBytesByLanguage = { typescript: 0, python: 0, rust: 0 } as Record<CensusLanguage, number>;
  for (const file of files) {
    let size = 0;
    try { size = fs.statSync(path.join(root, file)).size; } catch { /* a tracked file deleted in the worktree has no size */ }
    trackedBytes += size;
    const language = languageOfPath(file);
    if (!language) continue;
    sourceBytes += size;
    sourceBytesByLanguage[language] += size;
    sourceFiles[language] += 1;
    if (sourcePaths[language].length < PATH_SAMPLE) sourcePaths[language].push(file);
  }
  return { schemaVersion: EVIDENCE_CENSUS_SCHEMA, source: listed.source, trackedFiles: files.length, trackedBytes, sourceBytes, sourceBytesByLanguage, sourceFiles, sourcePaths, markers: dataMarkersFor(root, files) };
}

function readJson(file: string): any | null { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } }
function ndjsonRows(file: string): any[] {
  try { return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean); } catch { return []; }
}
function lineCount(file: string): number {
  try { return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).length; } catch { return 0; }
}

/** What the scan produced, read from its run root. `callsUsable` false means calls/v1 must not be trusted. */
export function readProducedEvidence(input: { runRoot: string; lanes: LaneRun[]; requestedLanes: string[]; callsUsable: boolean }): ProducedEvidence {
  const runRoot = path.resolve(input.runRoot);
  const indexedFiles = { typescript: 0, python: 0, rust: 0 } as Record<CensusLanguage, number>;
  const indexedPaths = { typescript: [], python: [], rust: [] } as Record<CensusLanguage, string[]>;
  for (const language of CENSUS_LANGUAGES) {
    const rows = ndjsonRows(path.join(runRoot, "language-substrate", language, "merged", "v1", "language_files.ndjson"));
    indexedPaths[language] = rows.map((row) => String(row?.path ?? "")).filter(Boolean);
    indexedFiles[language] = indexedPaths[language].length;
  }
  const calls = input.callsUsable ? readJson(path.join(runRoot, "calls", "v1", "calls_summary.json")) : null;
  const provenCallEdges = calls
    ? Object.fromEntries(CENSUS_LANGUAGES.map((language) => [language, Number(calls?.byLanguage?.[language]?.provenEdges ?? 0)])) as Record<CensusLanguage, number>
    : null;
  const objects = readJson(path.join(runRoot, "data-inventory", "akasha-data-objects.json"));
  const objectRows: any[] = Array.isArray(objects) ? objects : Array.isArray(objects?.objects) ? objects.objects : [];
  const dataObjectFiles = objectRows.map((row) => {
    const file = row?.provenance?.[0]?.source_file_ref ?? row?.source_file_ref ?? null;
    return typeof file === "string" ? file.replaceAll("\\", "/") : null;
  });
  // Each Prisma model adds one provenance row naming its schema file, also when two sources share a table.
  const schemaModelsByFile: Record<string, number> = {};
  for (const row of objectRows) {
    for (const provenance of Array.isArray(row?.provenance) ? row.provenance : []) {
      if (provenance?.discoveryMethod !== "prisma_schema_model" || typeof provenance.source_file_ref !== "string") continue;
      const file = provenance.source_file_ref.replaceAll("\\", "/");
      schemaModelsByFile[file] = (schemaModelsByFile[file] ?? 0) + 1;
    }
  }
  const dataRaysByFamily: ProducedEvidence["dataRaysByFamily"] = {};
  const adapterRoot = path.join(runRoot, "adapter-outputs");
  for (const dir of fs.existsSync(adapterRoot) ? fs.readdirSync(adapterRoot) : []) {
    let rays = 0;
    try { for (const file of fs.readdirSync(path.join(adapterRoot, dir))) if (file.endsWith("_data_rays.ndjson")) rays += lineCount(path.join(adapterRoot, dir, file)); } catch { continue; }
    const family = rayFamilyForAdapterDir(dir);
    dataRaysByFamily[family] = Number(dataRaysByFamily[family] ?? 0) + rays;
  }
  return { indexedFiles, indexedPaths, provenCallEdges, dataObjectFiles, schemaModelsByFile, dataRaysByFamily, lanes: input.lanes, requestedLanes: input.requestedLanes };
}
