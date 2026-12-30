// Python SCIP Substrate Enrichment v0-1.
//
// Maps SCIP Occurrences (from the per-fixture index.scip) onto Python substrate rows
// produced by the python-ast scanner. For each substrate reference / call row that
// matches a SCIP Reference occurrence by (path, startLine, startColumn), the row is
// upgraded to resolutionState="resolved" and a provenance.scip block is recorded
// carrying the SCIP symbol string, document path, and symbol roles bitfield.
//
// This is a deterministic, position-keyed match. There is no heuristic, no AI fill,
// no fuzzy name guess. Rows that do not align exactly with a SCIP Reference
// occurrence are not touched.
//
// Outputs:
//   <substrate>/language_references.ndjson         (mutated in place)
//   <substrate>/language_calls.ndjson              (mutated in place)
//   <substrate>/*.pre-scip-enrichment.bak          (verbatim backups, before mutation)
//   <substrate>/akasha-language-substrate-provenance.v0.json (real sidecar with counts)
//
// Per-row enrichment shape on substrate rows:
//   resolutionState: "resolved"
//   resolvedSymbolId: "<local language_symbols.ndjson symbolId>"
//   provenance.scip: {
//     symbol: "<scip symbol string>",
//     documentPath: "<scip document relative_path>",
//     symbolRoles: <int>,
//     occurrenceLine: <1-indexed line>,
//     occurrenceColumn: <1-indexed column>,
//     enrichmentSchemaVersion: "akasha.scip_python_enrichment.v0_1"
//   }
//
// CLAIM SAFETY:
//   - Static evidence only. SCIP symbol presence is not a runtime call.
//   - Resolution upgrade means "scip-python pyright resolved this name to a local
//     symbol that also exists in language_symbols.ndjson". SCIP symbols that cannot
//     be mapped to a local substrate symbol are kept at their original resolution
//     state with SCIP provenance only. It is NOT safe-edit proof, NOT runtime
//     lineage, NOT a complete dependency graph.
//   - Rows whose substrate (path, startLine, startColumn) does not exactly match a
//     SCIP Reference occurrence stay unresolved. Missing match is honest absence.

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { inspectScipIndex } from "./inspect-scip-index-v0";
import { writeNdjsonStreamed, readNdjsonStreamed } from "./lib/ndjson-stream-writer-v0";
import { forEachScipRelationship } from "./lib/scip-relationship-reader-v0";
import { relationshipResolutionState, scipRelationshipKind, SCIP_IMPLEMENTATION_CAVEAT } from "./lib/scip-implementation-relationship-v0";

type Json = Record<string, any>;

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, "agent-context-readiness/python-scip-substrate-enrichment-v0-1");
const SIDECAR_NAME = "akasha-language-substrate-provenance.v0.json";

function repoPath(fullPath: string): string {
  return path.relative(ROOT, fullPath).replace(/\\/g, "/");
}

function resolveInputPath(input: string): string {
  return path.isAbsolute(input) ? input : path.join(ROOT, input);
}

function readJson(fullPath: string, fallback: Json | null = null): Json {
  if (!fs.existsSync(fullPath)) {
    if (fallback === null) throw new Error(`Missing JSON: ${fullPath}`);
    return fallback;
  }
  return JSON.parse(fs.readFileSync(fullPath, "utf8"));
}

// Streamed read+write avoids V8 max-string overflow on large Python SCIP overlays.
function readNdjson(fullPath: string): Json[] {
  return readNdjsonStreamed(fullPath);
}

function writeNdjson(fullPath: string, rows: Json[]): void {
  writeNdjsonStreamed(fullPath, rows);
}

function writeJson(fullPath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function countResolutionStates(rows: Json[]): Record<string, number> {
  const counts: Record<string, number> = { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 0 };
  for (const row of rows) {
    const state = typeof row.resolutionState === "string" ? row.resolutionState : "unknown";
    if (state in counts) counts[state] += 1;
  }
  return counts;
}

function recomputeSubstrateSummary(substrateRoot: string): Json {
  const summaryPath = path.join(substrateRoot, "language_substrate_summary.json");
  const summary = readJson(summaryPath);
  const indexReportPath = path.join(substrateRoot, "python-scip-index-report.v0.json");
  const indexReport = fs.existsSync(indexReportPath) ? readJson(indexReportPath) : {};
  const imports = readNdjson(path.join(substrateRoot, "language_imports.ndjson"));
  const references = readNdjson(path.join(substrateRoot, "language_references.ndjson"));
  const calls = readNdjson(path.join(substrateRoot, "language_calls.ndjson"));
  const assignments = readNdjson(path.join(substrateRoot, "language_assignments.ndjson"));
  const relationshipsPath = path.join(substrateRoot, "language_relationships.ndjson");
  const relationships = fs.existsSync(relationshipsPath) ? readNdjson(relationshipsPath) : [];
  const priorAdapterIds = Array.isArray(summary.adapterIds) ? summary.adapterIds : [];
  const next = {
    ...summary,
    substrateEvidenceTier: "scip_python",
    indexGenerated: true,
    scipIndexGenerated: true,
    scipIndexPath: repoPath(path.join(substrateRoot, "index.scip")),
    pythonScanMode: "build-scip",
    installRan: Boolean(indexReport.installRan ?? summary.installRan),
    buildExecutionAllowed: true,
    dependencyInstallMode: "explicit_trusted_build_mode",
    sandboxMode: indexReport.sandboxMode || summary.sandboxMode || "docker_linux",
    dockerImage: indexReport.dockerImage,
    dockerImageDigest: indexReport.dockerImageDigest,
    sourceMountMode: indexReport.sourceMountMode,
    outputMountMode: indexReport.outputMountMode,
    installMayExecuteBuildHooks: Boolean(indexReport.installMayExecuteBuildHooks),
    scipPythonCommand: indexReport.scipPythonCommand,
    scipPythonVersion: indexReport.scipPythonVersion,
    scipIndexGeneratedFresh: Boolean(indexReport.scipIndexGenerated),
    scipIndexGenerationMode: indexReport.indexGenerationMode || "unknown",
    adapterIds: Array.from(new Set([...priorAdapterIds, "scip-python"])),
    counts: {
      ...(summary.counts || {}),
      files: readNdjson(path.join(substrateRoot, "language_files.ndjson")).length,
      imports: imports.length,
      symbols: readNdjson(path.join(substrateRoot, "language_symbols.ndjson")).length,
      relationships: relationships.length,
      references: references.length,
      calls: calls.length,
      assignments: assignments.length,
      unknowns: readNdjson(path.join(substrateRoot, "language_unknowns.ndjson")).length,
    },
    resolutionCounts: countResolutionStates([...imports, ...references, ...calls, ...assignments]),
    semanticRelationshipBoundary: relationships.length === 0 ? "semantic_relationships_absent" : null,
  };
  writeJson(summaryPath, next);
  return next;
}

interface Args {
  repo: string;
  target: string;
  index: string;
}

function parseArgs(): Args {
  const args = process.argv.slice(2);
  let repo = "";
  let target = "";
  let index = "";
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--repo") repo = resolveInputPath(args[++i] || "");
    else if (args[i] === "--target") target = resolveInputPath(args[++i] || "");
    else if (args[i] === "--index") index = resolveInputPath(args[++i] || "");
  }
  if (!repo) throw new Error("Missing --repo");
  if (!target) throw new Error("Missing --target");
  if (!index) throw new Error("Missing --index");
  return { repo, target, index };
}

function substrateRootFromTarget(targetDir: string): string {
  const manifestPath = path.join(targetDir, "akasha-build-manifest.v0.json");
  const manifest = readJson(manifestPath);
  const rootRef = manifest.languageSubstrate?.root;
  if (!rootRef) throw new Error(`Target manifest does not declare languageSubstrate.root: ${repoPath(manifestPath)}`);
  const candidates = [
    path.resolve(path.dirname(manifestPath), rootRef),
    path.resolve(path.dirname(path.dirname(manifestPath)), rootRef),
  ];
  const withSummary = candidates.find((candidate) => fs.existsSync(path.join(candidate, "language_substrate_summary.json")));
  return withSummary || candidates[0]!;
}

interface ScipOccurrence {
  path: string;
  startLine: number;    // 1-indexed (substrate convention)
  startColumn: number;  // 1-indexed
  endLine: number;
  endColumn: number;
  symbol: string;
  roles: number;
}

function buildOccurrenceIndex(indexPath: string): {
  byPath: Map<string, ScipOccurrence[]>;
  byKey: Map<string, ScipOccurrence>;
  rawDocuments: number;
  rawOccurrences: number;
  rawSymbols: number;
  rawReferenceOccurrences: number;
} {
  const inspection = inspectScipIndex(indexPath);
  const byPath = new Map<string, ScipOccurrence[]>();
  const byKey = new Map<string, ScipOccurrence>();
  let referenceOccurrences = 0;
  // The inspector already counts roles and groups by document. Re-read raw via a
  // local parser: but to avoid duplicating ~150 lines of protobuf code, we walk
  // the inspector's per-document view (relative paths) and treat each Document's
  // occurrence pos via re-parse. The inspector exposes perDocument.relativePath
  // and per-document Occurrence counts only; for keyed lookup we need ranges.
  // So we re-parse here directly with a streamlined inline reader.
  const raw = fs.readFileSync(indexPath);
  const buf = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);

  function decodeVarint(at: number): { value: number; next: number } {
    let result = 0; let shift = 0; let i = at;
    while (i < buf.length) {
      const b = buf[i]!;
      result |= (b & 0x7f) << shift;
      i += 1;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    return { value: result, next: i };
  }
  function parseRange(at: number, end: number): { startLine: number; startColumn: number; endLine: number; endColumn: number } {
    let pos = at;
    const ints: number[] = [];
    while (pos < end) {
      const v = decodeVarint(pos);
      ints.push(v.value);
      pos = v.next;
    }
    if (ints.length === 0) return { startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 };
    const startLine = ints[0]!;
    const startColumn = ints[1] ?? 0;
    // SCIP range: [startLine, startCol, endCol] when same-line, [startLine, startCol, endLine, endCol] when multi-line.
    if (ints.length === 3) {
      return { startLine, startColumn, endLine: startLine, endColumn: ints[2]! };
    }
    if (ints.length >= 4) {
      return { startLine, startColumn, endLine: ints[2]!, endColumn: ints[3]! };
    }
    return { startLine, startColumn, endLine: startLine, endColumn: startColumn };
  }
  function parseOccurrence(at: number, end: number): ScipOccurrence | null {
    let pos = at;
    let symbol = "";
    let roles = 0;
    let range = { startLine: 0, startColumn: 0 };
    while (pos < end) {
      const key = decodeVarint(pos); pos = key.next;
      const fieldNumber = key.value >>> 3;
      const wireType = key.value & 0x7;
      if (wireType === 0) {
        const v = decodeVarint(pos); pos = v.next;
        if (fieldNumber === 3) roles = v.value;
      } else if (wireType === 2) {
        const len = decodeVarint(pos); pos = len.next;
        const subEnd = pos + len.value;
        if (fieldNumber === 1) range = parseRange(pos, subEnd);
        else if (fieldNumber === 2) symbol = Buffer.from(buf.subarray(pos, subEnd)).toString("utf8");
        pos = subEnd;
      } else if (wireType === 5) pos += 4;
      else if (wireType === 1) pos += 8;
      else throw new Error(`Unhandled wire type ${wireType} at ${pos}`);
    }
    if (!symbol) return null;
    return {
      path: "",
      startLine: range.startLine + 1,   // SCIP 0-indexed -> 1-indexed
      startColumn: range.startColumn + 1,
      endLine: range.endLine + 1,
      endColumn: range.endColumn + 1,
      symbol,
      roles,
    };
  }
  function parseDocument(at: number, end: number): void {
    let pos = at;
    let relativePath = "";
    const occs: ScipOccurrence[] = [];
    while (pos < end) {
      const key = decodeVarint(pos); pos = key.next;
      const fieldNumber = key.value >>> 3;
      const wireType = key.value & 0x7;
      if (wireType === 0) { pos = decodeVarint(pos).next; }
      else if (wireType === 2) {
        const len = decodeVarint(pos); pos = len.next;
        const subEnd = pos + len.value;
        if (fieldNumber === 1) relativePath = Buffer.from(buf.subarray(pos, subEnd)).toString("utf8");
        else if (fieldNumber === 2) {
          const occ = parseOccurrence(pos, subEnd);
          if (occ) occs.push(occ);
        }
        pos = subEnd;
      } else if (wireType === 5) pos += 4;
      else if (wireType === 1) pos += 8;
      else throw new Error(`Unhandled wire type ${wireType} in Document at ${pos}`);
    }
    if (!relativePath) return;
    const docOccs = occs.map((o) => ({ ...o, path: relativePath }));
    const existing = byPath.get(relativePath) || [];
    byPath.set(relativePath, [...existing, ...docOccs]);
    for (const occ of docOccs) {
      const isReference = (occ.roles & 1) === 0;
      if (isReference) {
        referenceOccurrences += 1;
        const key = `${occ.path}:${occ.startLine}:${occ.startColumn}:${occ.endLine}:${occ.endColumn}`;
        if (!byKey.has(key)) byKey.set(key, occ);
      }
    }
  }
  let pos = 0;
  while (pos < buf.length) {
    const key = decodeVarint(pos); pos = key.next;
    const fieldNumber = key.value >>> 3;
    const wireType = key.value & 0x7;
    if (wireType === 0) { pos = decodeVarint(pos).next; }
    else if (wireType === 2) {
      const len = decodeVarint(pos); pos = len.next;
      const subEnd = pos + len.value;
      if (fieldNumber === 2) parseDocument(pos, subEnd);
      pos = subEnd;
    } else if (wireType === 5) pos += 4;
    else if (wireType === 1) pos += 8;
    else throw new Error(`Unhandled wire type ${wireType} at top-level offset ${pos}`);
  }

  return {
    byPath,
    byKey,
    rawDocuments: inspection.documents,
    rawOccurrences: inspection.occurrences,
    rawSymbols: inspection.symbols,
    rawReferenceOccurrences: referenceOccurrences,
  };
}

interface RowEnrichmentSummary {
  family: string;
  rowsConsidered: number;
  rowsScipResolved: number;
  rowsScipProvenanceOnly: number;
  rowsAlreadyResolved: number;
  rowsLeftUnresolved: number;
}

// NOTE (python-scip-exact-name-resolution-v0): identity matching is EXACT source name — no underscore/hyphen
// stripping or lowercasing. The prior `normalizeName` (strip [_-]+, lowercase) collapsed `_x` aliases and
// external `str` onto same-suffix first-party symbols (`_bytes_to_int`->`bytes_to_int`, `str`->`__str__`),
// producing wrong resolved references (spurious self-loops + external->local method edges). Removed.

export function modulePathFromScipSymbol(symbol: string): string | null {
  const moduleMatch = symbol.match(/`([^`]+)`/);
  if (!moduleMatch) return null;
  return `${moduleMatch[1]!.replace(/\./g, "/")}.py`;
}

// A SCIP occurrence that binds to a document-local variable (`local N`) OR to a PARAMETER of an enclosing
// function (a trailing parameter descriptor `.(<name>)`) is a function-scoped binding, NOT a module/class
// callable definition. A shadow-blind AST resolution of such an occurrence to a same-name module/method symbol
// is a false positive and must be downgraded. Nested-FUNCTION descriptors end in `<name>().` (not `.(<name>)`),
// so genuine nested recursion (`get_future_imports().get_imports_from_children().`) is NOT matched and is retained.
export function isScipLocalOrParamBinding(symbol: string): boolean {
  return /^local\s+\d+$/.test(symbol) || /\.\([^)]+\)$/.test(symbol);
}

export function terminalNameFromScipSymbol(symbol: string): string | null {
  const tail = symbol.split("`").pop() || "";
  const segments = tail.split("/").filter(Boolean);
  const terminal = segments[segments.length - 1] || "";
  const cleaned = terminal.replace(/[.#()]+$/g, "").replace(/\([^)]*\)$/g, "");
  return cleaned || null;
}

export function buildScipSymbolResolver(substrateRoot: string): (scipSymbol: string) => string | null {
  const symbols = readNdjson(path.join(substrateRoot, "language_symbols.ndjson"));
  const byPathAndName = new Map<string, Json[]>();
  const byName = new Map<string, Json[]>();
  for (const symbol of symbols) {
    const name = String(symbol.symbolName || "");
    const symbolPath = String(symbol.path || "");
    if (!name || !symbolPath || !symbol.symbolId) continue;
    // EXACT source-name keys (leading/internal underscores + case preserved).
    const pathKey = `${symbolPath}:${name}`;
    byPathAndName.set(pathKey, [...(byPathAndName.get(pathKey) || []), symbol]);
    byName.set(name, [...(byName.get(name) || []), symbol]);
  }

  return (scipSymbol: string): string | null => {
    const pathFromSymbol = modulePathFromScipSymbol(scipSymbol);
    const terminalName = terminalNameFromScipSymbol(scipSymbol);
    if (!terminalName) return null;
    // Scope/import disambiguation FIRST: the scip symbol carries its defining module, so a same-EXACT-name
    // definition in the correct module is picked by path even when the bare name is ambiguous across modules.
    const pathMatches = pathFromSymbol ? byPathAndName.get(`${pathFromSymbol}:${terminalName}`) || [] : [];
    if (pathMatches.length === 1) return String(pathMatches[0]!.symbolId);
    // Exact-name global match, uniqueness-gated. Ambiguous same-exact-name across modules with no path pin, or
    // a name with no exact first-party symbol (e.g. `_bytes_to_int` alias, builtin `str`), stays unresolved
    // (the CALLS builder then abstains) — never a normalized-uniqueness guess.
    const nameMatches = byName.get(terminalName) || [];
    if (nameMatches.length === 1) return String(nameMatches[0]!.symbolId);
    return null;
  };
}

export function enrichRowsInPlace(
  substrateRoot: string,
  family: string,
  fileName: string,
  rowIdKey: string,
  occurrenceByKey: Map<string, ScipOccurrence>,
  resolveScipSymbolId: (scipSymbol: string) => string | null,
): { summary: RowEnrichmentSummary; provenanceRows: Json[] } {
  const fullPath = path.join(substrateRoot, fileName);
  const backupPath = `${fullPath}.pre-scip-enrichment.bak`;
  const rows = readNdjson(fullPath);
  if (!fs.existsSync(backupPath) && rows.length > 0) {
    fs.copyFileSync(fullPath, backupPath);
  }
  let rowsScipResolved = 0;
  let rowsScipProvenanceOnly = 0;
  let rowsAlreadyResolved = 0;
  let rowsLeftUnresolved = 0;
  const provenanceRows: Json[] = [];
  const updated = rows.map((row) => {
    const loc = row.sourceLocation || {};
    const filePath = row.path;
    if (!filePath
      || typeof loc.startLine !== "number"
      || typeof loc.startColumn !== "number"
      || typeof loc.endLine !== "number"
      || typeof loc.endColumn !== "number"
    ) {
      rowsLeftUnresolved += 1;
      provenanceRows.push({
        substrateRowId: row[rowIdKey] || `${family}:unknown`,
        rowFamily: family,
        path: filePath,
        oldResolutionState: row.resolutionState || "not_applicable",
        newResolutionState: row.resolutionState || "not_applicable",
        scipStatus: "scip_missing",
        scip: null,
        matchStrategy: "no_source_location",
        confidence: "unknown",
      });
      return row;
    }
    const key = `${filePath}:${loc.startLine}:${loc.startColumn}:${loc.endLine}:${loc.endColumn}`;
    const occ = occurrenceByKey.get(key);
    if (!occ) {
      if (row.resolutionState === "resolved") rowsAlreadyResolved += 1;
      else rowsLeftUnresolved += 1;
      provenanceRows.push({
        substrateRowId: row[rowIdKey],
        rowFamily: family,
        path: filePath,
        oldResolutionState: row.resolutionState || "not_applicable",
        newResolutionState: row.resolutionState || "not_applicable",
        scipStatus: row.resolutionState === "resolved" ? "scip_not_applicable" : "scip_missing",
        scip: null,
        matchStrategy: "position_keyed_exact_match",
        confidence: row.resolutionState === "resolved" ? "high" : "unknown",
      });
      return row;
    }
    const resolvedSymbolId = resolveScipSymbolId(occ.symbol);
    const scipProvenance = {
      symbol: occ.symbol,
      documentPath: occ.path,
      symbolRoles: occ.roles,
      occurrenceStartLine: occ.startLine,
      occurrenceStartColumn: occ.startColumn,
      occurrenceEndLine: occ.endLine,
      occurrenceEndColumn: occ.endColumn,
      enrichmentSchemaVersion: "akasha.scip_python_enrichment.v0_1",
    };
    if (!resolvedSymbolId) {
      // SECONDARY FIX (python-method-ref-join-v0, generalized by python-scip-authoritative-precedence-v0): SCIP
      // tags this occurrence as a function-scoped binding — a DOCUMENT-LOCAL variable (`local N`) or a PARAMETER
      // (`.(<name>)`) of an enclosing function — NOT a module/class/property/function definition. If the
      // shadow-blind AST scanner pre-resolved it to a module-level symbol, that is a false positive; downgrade to
      // unresolved so the CALLS builder cannot join through it. (Akasha does not emit local/parameter callable
      // bindings as symbols, so there is no legitimate resolution to preserve. Nested FUNCTION descriptors end in
      // `<name>().` and are NOT matched, preserving genuine nested recursion.)
      if (isScipLocalOrParamBinding(String(occ.symbol || "")) && row.resolutionState === "resolved" && row.resolvedSymbolId) {
        const cls = /^local\s+\d+$/.test(String(occ.symbol || "")) ? "local" : "parameter";
        // Preserve the original `local` provenance strings (locked by python-method-ref-join-v0 tests); use a
        // distinct pair for the newly-handled `parameter` case.
        const downgradedBecause = cls === "local" ? "scip_local_symbol_shadowed_module_resolution" : "scip_parameter_binding_shadowed_module_resolution";
        const scipStatus = cls === "local" ? "scip_local_downgraded_module_resolution" : "scip_parameter_downgraded_module_resolution";
        rowsLeftUnresolved += 1;
        const downgraded = {
          ...row,
          resolutionState: "unresolved",
          resolvedSymbolId: null,
          provenance: {
            ...(row.provenance || {}),
            scip: scipProvenance,
            downgradedBecause,
          },
        };
        provenanceRows.push({
          substrateRowId: row[rowIdKey],
          rowFamily: family,
          path: filePath,
          oldResolutionState: "resolved",
          newResolutionState: "unresolved",
          scipStatus,
          scip: scipProvenance,
          matchStrategy: "position_keyed_exact_match",
          confidence: "high",
          caveat: `SCIP tagged this occurrence as a function-scoped ${cls} binding; a module-level resolution here is a shadow-blind false positive and was downgraded to unresolved.`,
        });
        return downgraded;
      }
      rowsScipProvenanceOnly += 1;
      if (row.resolutionState === "resolved") rowsAlreadyResolved += 1;
      else rowsLeftUnresolved += 1;
      const next = {
        ...row,
        provenance: {
          ...(row.provenance || {}),
          scip: scipProvenance,
        },
      };
      provenanceRows.push({
        substrateRowId: row[rowIdKey],
        rowFamily: family,
        path: filePath,
        oldResolutionState: row.resolutionState || "not_applicable",
        newResolutionState: row.resolutionState || "not_applicable",
        scipStatus: "scip_symbol_unmapped_to_local_substrate_symbol",
        scip: scipProvenance,
        matchStrategy: "position_keyed_exact_match",
        confidence: "unknown",
        caveat: "SCIP found a symbol at this position, but it did not map to a local language_symbols.ndjson symbolId. The row was not promoted to resolved.",
      });
      return next;
    }
    rowsScipResolved += 1;
    const next = {
      ...row,
      resolutionState: "resolved",
      resolvedSymbolId,
      provenance: {
        ...(row.provenance || {}),
        scip: scipProvenance,
      },
    };
    provenanceRows.push({
      substrateRowId: row[rowIdKey],
      rowFamily: family,
      path: filePath,
      oldResolutionState: row.resolutionState || "not_applicable",
      newResolutionState: "resolved",
      scipStatus: "scip_resolved",
      resolvedSymbolId,
      scip: next.provenance.scip,
      matchStrategy: "position_keyed_exact_match",
      confidence: "high",
    });
    return next;
  });
  writeNdjson(fullPath, updated);
  return {
    summary: {
      family,
      rowsConsidered: rows.length,
      rowsScipResolved,
      rowsScipProvenanceOnly,
      rowsAlreadyResolved,
      rowsLeftUnresolved,
    },
    provenanceRows,
  };
}

interface CallReconcileSummary {
  callsConsidered: number;
  skippedMethodCall: number;      // method_call rows: callee resolution is owned by the CALLS builder (method-ref-join)
  noScipOccurrence: number;       // callee reference has no SCIP occurrence -> AST fallback left untouched (recall safety)
  agree: number;                  // SCIP first-party target == existing resolvedCalleeSymbolId
  d1LocalOrParamDowngraded: number; // SCIP `local N` OR parameter descriptor `.(name)` shadow, call row was RESOLVED -> downgraded to unresolved
  d2Overridden: number;           // call row RESOLVED to A, SCIP maps to a DIFFERENT mappable first-party symbol B -> overridden to B
  d3ExternalDowngraded: number;   // SCIP resolves to a stdlib/dependency symbol, call row was RESOLVED first-party -> downgraded to unresolved
  firstPartyUnmappableRetained: number; // SCIP repo-first-party but not addressable by the name resolver (nested/method scope) -> AST retained
  unresolvedLeftToBuilder: number; // call row UNRESOLVED + SCIP first-party: left untouched; the CALLS builder resolves it via the callee reference (proven path). No call-row disagreement to correct.
}

// PRIMARY FIX (python-scip-authoritative-precedence-v0): make SCIP authoritative for a Python `function_call`
// row's CALLEE resolution, closing the "function_call same-name property/imported-function conflation" class
// (black `Line.is_docstring`/`is_import`/`is_with_or_async_with_stmt`, `BracketTracker.out` self-loops).
//
// WHY here and not in the CALLS builder: the builder short-circuits on a call row's pre-resolved
// `resolvedCalleeSymbolId` (Python calls carry it) BEFORE any reference join, so a shadow-blind AST pre-pick
// (a same-file same-name property/method) is trusted verbatim. The SCIP enrichment already resolves the callee
// REFERENCE correctly (imported module function), but never reconciled the call row's `resolvedCalleeSymbolId`
// with it — a precedence asymmetry. This pass reconciles the call row's callee against the SCIP occurrence on
// its callee reference (identified by `calleeReferenceId`), so SCIP is authoritative wherever it gives a usable
// answer. Position-keyed occurrence matching is NOT usable for call rows (the call span end covers the whole
// `name(args)` expression, not the callee-name occurrence), and the receiver-start position would mis-key a
// method_call — so we join through the exact callee reference id instead.
//
// SCOPE / SAFETY:
//   - method_call rows are EXCLUDED: their callee resolution is owned by the builder's method-side join
//     (python-method-ref-join-v0); their calleeReferenceId points at the full member expression, which carries
//     no SCIP occurrence anyway. Never re-introduce a receiver-join into the pre-resolved call row.
//   - NO SCIP occurrence on the callee reference => AST fallback is left byte-identical (recall safety).
//   - SCIP `local N` (document-local variable / local closure) => downgrade to unresolved. Akasha does not emit
//     local callable definitions as symbols, so a module/method resolution here is a shadow-blind false positive
//     (e.g. black `is_valid_index = is_valid_index_factory(...)` local var cross-resolved to an unrelated nested def).
//   - SCIP maps to a mappable first-party symbol B that DIFFERS from the AST pre-pick A => override to B
//     (the imported module function beats the same-name same-file property/method).
//   - SCIP is UNMAPPABLE by the name resolver but is a repo-first-party symbol (nested/method-scoped, e.g. genuine
//     nested recursion `get_imports_from_children`, `is_simple`, `stringify_node`) => RETAIN the AST resolution.
//     Downgrading these would destroy true recursion (a HARD invariant); SCIP and AST agree it is first-party and
//     same-name, so this is NOT an AST-over-SCIP disagreement — it is a name-resolver addressing limitation, and
//     it is recorded (not silent) via a provenance row.
//   - SCIP resolves to a stdlib/dependency (external) symbol while the AST resolved first-party => downgrade
//     (§6.3). External is detected data-drivenly from the set of SCIP packages whose symbols resolve first-party.
export function reconcileCallCalleesWithScip(
  substrateRoot: string,
  resolveScipSymbolId: (scipSymbol: string) => string | null,
): { summary: CallReconcileSummary; provenanceRows: Json[] } {
  const callsPath = path.join(substrateRoot, "language_calls.ndjson");
  const refsPath = path.join(substrateRoot, "language_references.ndjson");
  const provenanceRows: Json[] = [];
  const summary: CallReconcileSummary = {
    callsConsidered: 0, skippedMethodCall: 0, noScipOccurrence: 0, agree: 0,
    d1LocalOrParamDowngraded: 0, d2Overridden: 0, d3ExternalDowngraded: 0, firstPartyUnmappableRetained: 0,
    unresolvedLeftToBuilder: 0,
  };
  if (!fs.existsSync(callsPath) || !fs.existsSync(refsPath)) return { summary, provenanceRows };

  // Index the (already SCIP-enriched) references by referenceId, keeping only the SCIP occurrence symbol.
  const scipSymbolByRefId = new Map<string, string>();
  const firstPartyPackages = new Set<string>();
  const pkgOf = (sym: string): string | null => {
    const m = sym.match(/^scip-python\s+python\s+(\S+)\s+\S+\s+/);
    return m ? m[1]! : null;
  };
  for (const r of readNdjson(refsPath)) {
    const sym = r.provenance && r.provenance.scip && r.provenance.scip.symbol;
    if (!r.referenceId || !sym) continue;
    scipSymbolByRefId.set(String(r.referenceId), String(sym));
    // A scip symbol that maps to a first-party substrate symbol proves its package is the repo's own package.
    if (!/^local\s+\d+$/.test(String(sym)) && resolveScipSymbolId(String(sym))) {
      const p = pkgOf(String(sym));
      if (p) firstPartyPackages.add(p);
    }
  }

  const calls = readNdjson(callsPath);
  const updated = calls.map((row) => {
    summary.callsConsidered += 1;
    if (String(row.callKind || "") === "method_call") { summary.skippedMethodCall += 1; return row; }
    const refId = row.calleeReferenceId ? String(row.calleeReferenceId) : "";
    const scipSym = refId ? scipSymbolByRefId.get(refId) : undefined;
    if (!scipSym) { summary.noScipOccurrence += 1; return row; }
    const prev = row.resolvedCalleeSymbolId ?? null;
    const resolved = String(row.resolutionState || "").toLowerCase() === "resolved" && prev != null;
    const pushProv = (extra: Json) => provenanceRows.push({
      substrateRowId: row.callId, rowFamily: "calls", path: row.path,
      calleeReferenceId: refId, scipSymbol: scipSym,
      matchStrategy: "callee_reference_id_join", ...extra,
    });

    if (isScipLocalOrParamBinding(scipSym)) {
      if (!resolved) { summary.agree += 1; return row; }
      const cls = /^local\s+\d+$/.test(scipSym) ? "local" : "parameter";
      summary.d1LocalOrParamDowngraded += 1;
      pushProv({
        oldResolutionState: "resolved", newResolutionState: "unresolved",
        scipStatus: `scip_${cls}_call_callee_downgraded`, previousResolvedCalleeSymbolId: prev,
        overriddenBy: "scip_authoritative_precedence", scipResolutionClass: cls,
        downgradedBecause: `scip_${cls}_binding_not_module_call_target`, confidence: "high",
      });
      return {
        ...row, resolutionState: "unresolved", resolvedCalleeSymbolId: null,
        provenance: { ...(row.provenance || {}), scip: { symbol: scipSym }, overriddenBy: "scip_authoritative_precedence", downgradedBecause: `scip_${cls}_binding_not_module_call_target` },
      };
    }

    const mapped = resolveScipSymbolId(scipSym);
    if (mapped) {
      if (mapped === prev) { summary.agree += 1; return row; }
      if (!resolved) {
        // Call row is unresolved and SCIP maps first-party: there is no AST pre-pick to contradict. The CALLS
        // builder already recovers this callee from the (SCIP-resolved) callee reference — the proven path
        // (python-method-ref-join-v0). Leave the call row untouched to avoid needless churn / behavior change.
        summary.unresolvedLeftToBuilder += 1;
        return row;
      }
      summary.d2Overridden += 1;
      pushProv({
        oldResolutionState: row.resolutionState || "not_applicable", newResolutionState: "resolved",
        scipStatus: "scip_call_callee_overridden_first_party", previousResolvedCalleeSymbolId: prev,
        scipResolvedCalleeSymbolId: mapped, overriddenBy: "scip_authoritative_precedence",
        scipResolutionClass: "first_party", confidence: "high",
        caveat: "AST pre-resolved this bare-name call to a same-name symbol; SCIP resolves the occurrence to a different first-party symbol (e.g. an imported module function shadowed by a same-name method/property). SCIP wins.",
      });
      return {
        ...row, resolutionState: "resolved", resolvedCalleeSymbolId: mapped,
        provenance: { ...(row.provenance || {}), scip: { symbol: scipSym }, overriddenBy: "scip_authoritative_precedence", scipResolvedCalleeSymbolId: mapped },
      };
    }

    // Unmappable by the name resolver.
    if (!resolved) { summary.agree += 1; return row; }
    const pkg = pkgOf(scipSym);
    const isExternal = pkg != null && firstPartyPackages.size > 0 && !firstPartyPackages.has(pkg);
    if (isExternal) {
      summary.d3ExternalDowngraded += 1;
      pushProv({
        oldResolutionState: "resolved", newResolutionState: "unresolved",
        scipStatus: "scip_external_call_callee_downgraded", previousResolvedCalleeSymbolId: prev,
        overriddenBy: "scip_authoritative_precedence", scipResolutionClass: "external",
        scipPackage: pkg, downgradedBecause: "scip_resolves_callee_to_stdlib_or_dependency_not_first_party", confidence: "high",
      });
      return {
        ...row, resolutionState: "unresolved", resolvedCalleeSymbolId: null,
        provenance: { ...(row.provenance || {}), scip: { symbol: scipSym }, overriddenBy: "scip_authoritative_precedence", downgradedBecause: "scip_resolves_callee_to_stdlib_or_dependency_not_first_party" },
      };
    }
    // Repo-first-party but name-resolver cannot address the nested/method scope. RETAIN AST (recursion safety).
    // Recorded (not silent): SCIP and AST agree first-party + same name; no symbol-id-level contradiction exists.
    summary.firstPartyUnmappableRetained += 1;
    pushProv({
      oldResolutionState: row.resolutionState || "not_applicable", newResolutionState: row.resolutionState || "not_applicable",
      scipStatus: "scip_repo_first_party_unmappable_ast_retained", previousResolvedCalleeSymbolId: prev,
      scipPackage: pkg, scipResolutionClass: "first_party_unmappable_by_name_resolver", confidence: "unknown",
      caveat: "SCIP resolves this occurrence to a repo-first-party but nested/locally-scoped symbol the name+module-path resolver cannot address (e.g. nested-function recursion). SCIP agrees it is first-party and same-name, so the AST resolution is retained rather than downgraded — downgrading would destroy true recursion.",
    });
    return row;
  });
  writeNdjson(callsPath, updated);
  return { summary, provenanceRows };
}

function targetName(targetDir: string): "django" | "sqlalchemy" | "unknown" {
  const normalized = repoPath(targetDir);
  if (normalized.includes("__django_orm_fixture__")) return "django";
  if (normalized.includes("__sqlalchemy_fixture__")) return "sqlalchemy";
  return "unknown";
}

function emitPythonRelationships(substrateRoot: string, index: string, resolveScipSymbolId: (symbol: string) => string | null): Json[] {
  const symbols = readNdjson(path.join(substrateRoot, "language_symbols.ndjson"));
  const byId = new Map(symbols.map((s) => [String(s.symbolId || ""), s]));
  const rows: Json[] = []; const seen = new Set<string>();
  forEachScipRelationship(index, (r) => {
    if (!r.isImplementation) return;
    const sourceSymbolId = resolveScipSymbolId(r.sourceSymbol); if (!sourceSymbolId) return;
    const targetSymbolId = resolveScipSymbolId(r.targetSymbol);
    const relationshipKind = scipRelationshipKind(r.sourceSymbol, r.targetSymbol);
    const key = `${r.sourceSymbol}\u0000${r.targetSymbol}\u0000${relationshipKind}`; if (seen.has(key)) return; seen.add(key);
    const relationshipId = `py-relationship:${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
    rows.push({ schemaVersion: "akasha.language_relationship.v0", relationshipId, language: "python", relationshipKind,
      sourceSymbolId, ...(targetSymbolId ? { targetSymbolId } : {}), sourceScipSymbol: r.sourceSymbol, targetScipSymbol: r.targetSymbol,
      sourcePath: String(byId.get(sourceSymbolId)?.path || r.sourceDocument), isReference: r.isReference,
      resolutionState: relationshipResolutionState(r.sourceSymbol, r.targetSymbol, [sourceSymbolId], targetSymbolId ? [targetSymbolId] : []),
      provenance: { adapterId: "scip-python", sourceArtifact: repoPath(index), caveat: SCIP_IMPLEMENTATION_CAVEAT },
    });
  });
  writeNdjson(path.join(substrateRoot, "language_relationships.ndjson"), rows);
  return rows;
}

function main(): void {
  const { repo, target, index } = parseArgs();
  const substrateRoot = substrateRootFromTarget(target);
  const indexData = buildOccurrenceIndex(index);
  const resolveScipSymbolId = buildScipSymbolResolver(substrateRoot);

  const refResult = enrichRowsInPlace(substrateRoot, "references", "language_references.ndjson", "referenceId", indexData.byKey, resolveScipSymbolId);
  const callResult = enrichRowsInPlace(substrateRoot, "calls", "language_calls.ndjson", "callId", indexData.byKey, resolveScipSymbolId);
  // SCIP-authoritative precedence for call CALLEE resolution (runs AFTER references are enriched, so the callee
  // reference carries its final SCIP occurrence). Fixes the function_call same-name property/imported-function
  // conflation class the position-keyed enrichment cannot reach (call span end != callee-name occurrence end).
  const callReconcile = reconcileCallCalleesWithScip(substrateRoot, resolveScipSymbolId);
  const relationshipRows = emitPythonRelationships(substrateRoot, index, resolveScipSymbolId);
  const summaryAfter = recomputeSubstrateSummary(substrateRoot);

  const totalResolved = refResult.summary.rowsScipResolved + callResult.summary.rowsScipResolved;
  const totalConsidered = refResult.summary.rowsConsidered + callResult.summary.rowsConsidered;

  const sidecar = {
    schemaVersion: "akasha.language_substrate_provenance.v0",
    enrichmentVersion: "v0_1",
    target: repoPath(target),
    repo: repoPath(repo),
    source: "scip-python",
    generatedFromExistingArtifactsOnly: true,
    scipIndexGenerated: true,
    scipIndexPath: repoPath(index),
    tooling: {
      verdict: "SCIP_PYTHON_TOOLING_AVAILABLE",
      available: true,
      selectedCommand: "docker exec scip-python (run-python-scip-index-generation-fix-v0)",
      caveat: "scip-python was executed inside the Linux Docker runner. Local Windows host scip-python probe is not consulted by this enrichment.",
    },
    claimSemantics: {
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notCompleteGraph: true,
      notSecurityVerdict: true,
    },
    counts: {
      scipIndexGenerated: true,
      scipIndexPath: repoPath(index),
      scipIndexExists: true,
      scipDocuments: indexData.rawDocuments,
      scipOccurrences: indexData.rawOccurrences,
      scipSymbols: indexData.rawSymbols,
      scipReferenceOccurrences: indexData.rawReferenceOccurrences,
      substrateRowsConsidered: totalConsidered,
      substrateRowsScipResolved: totalResolved,
      substrateRowsScipProvenanceOnly: refResult.summary.rowsScipProvenanceOnly + callResult.summary.rowsScipProvenanceOnly,
      substrateRowsScipAmbiguous: 0,
      substrateRowsScipMissing: refResult.summary.rowsLeftUnresolved + callResult.summary.rowsLeftUnresolved,
      substrateRowsScipNotApplicable: refResult.summary.rowsAlreadyResolved + callResult.summary.rowsAlreadyResolved,
      referencesResolvedByScip: refResult.summary.rowsScipResolved,
      callsResolvedByScip: callResult.summary.rowsScipResolved,
      implementationRelationships: relationshipRows.length,
      importsResolvedByScip: 0,
    },
    perFamily: {
      references: refResult.summary,
      calls: callResult.summary,
    },
    callCalleeScipReconciliation: callReconcile.summary,
    // provenanceRows are ALWAYS written to a streamed ndjson sidecar (handles millions of rows). They are
    // kept INLINE here only for small substrates (backward compat); on a behemoth (Sentry: millions of rows)
    // embedding them inline made writeJson's single JSON.stringify exceed V8's ~536MB string ceiling
    // (RangeError: Invalid string length) — the third distinct behemoth ceiling, after the AST timeout and
    // the scip-python index OOM. Externalizing keeps the sidecar JSON small.
    provenanceRows: [] as Json[],
    provenanceRowsCount: 0,
    provenanceRowsPath: "",
    provenanceRowsExternalized: false,
    caveat: "Substrate rows whose (path, startLine, startColumn) matched a SCIP Reference occurrence were upgraded to resolutionState=resolved only when the SCIP symbol mapped to an existing local language_symbols.ndjson symbolId. Other SCIP position matches kept their original resolutionState with provenance.scip only. No fuzzy match, no name guessing. Match strategy: position_keyed_exact_match.",
  };

  // Stream all provenance rows to a separate ndjson file (never one giant string). Keep them inline in the
  // JSON sidecar only when the set is small enough to stringify safely — preserving small-repo behavior.
  const PROVENANCE_INLINE_MAX_ROWS = 100_000;
  const allProvenanceRows: Json[] = [...refResult.provenanceRows, ...callResult.provenanceRows, ...callReconcile.provenanceRows];
  const provenanceRowsPath = path.join(substrateRoot, "akasha-language-substrate-provenance-rows.ndjson");
  writeNdjson(provenanceRowsPath, allProvenanceRows);
  sidecar.provenanceRowsCount = allProvenanceRows.length;
  sidecar.provenanceRowsPath = repoPath(provenanceRowsPath);
  sidecar.provenanceRowsExternalized = allProvenanceRows.length > PROVENANCE_INLINE_MAX_ROWS;
  sidecar.provenanceRows = sidecar.provenanceRowsExternalized ? [] : allProvenanceRows;

  const sidecarPath = path.join(substrateRoot, SIDECAR_NAME);
  writeJson(sidecarPath, sidecar);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const reportName = `${targetName(target)}-scip-enrichment-v0-1-report.json`;
  writeJson(path.join(OUT_DIR, reportName), {
    verdict: totalResolved > 0 ? "SCIP_ENRICHMENT_MAPPED" : "SCIP_ENRICHMENT_NO_MATCHES",
    target: repoPath(target),
    repo: repoPath(repo),
    substrateRoot: repoPath(substrateRoot),
    sidecar: repoPath(sidecarPath),
    scipIndexPath: repoPath(index),
    counts: sidecar.counts,
    perFamily: sidecar.perFamily,
    summaryAfter: summaryAfter.resolutionCounts,
    caveat: sidecar.caveat,
  });

  console.log(JSON.stringify({
    verdict: totalResolved > 0 ? "SCIP_ENRICHMENT_MAPPED" : "SCIP_ENRICHMENT_NO_MATCHES",
    target: repoPath(target),
    counts: sidecar.counts,
    summaryAfter: summaryAfter.resolutionCounts,
    sidecar: repoPath(sidecarPath),
  }, null, 2));
}

// Run the CLI only when invoked directly (not when imported by tests).
// The packaged CLI runs the .cjs bundle; matching only .ts made it exit 0 without enriching anything.
if (process.argv[1] && /build-python-scip-substrate-enrichment-v0-1\.(ts|js|cjs|mjs)$/.test(process.argv[1].replace(/\\/g, "/"))) main();
