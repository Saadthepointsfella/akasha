import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configNeedsFlattening, discoverTsProjects, flattenTsConfigForIndexing, type DiscoveredTsConfig, type TsDiscoveryResult } from "./typescript-project-discovery-v0";
import { writeNdjsonStreamedAsync } from "./lib/ndjson-stream-writer-v0";
import { forEachScipRelationship } from "./lib/scip-relationship-reader-v0";
import { relationshipResolutionState, scipRelationshipKind, SCIP_IMPLEMENTATION_CAVEAT } from "./lib/scip-implementation-relationship-v0";

type Json = Record<string, any>;
type EvidenceTier = "scip_typescript" | "blocked";

const ROOT = process.cwd();
const CAVEATS = [
  "Language substrate is static evidence only. It is not runtime lineage, safe-edit proof, or a complete dependency graph.",
  "Static TypeScript/JavaScript SCIP evidence only.",
  "Not runtime proof.",
  "Not safe-edit proof.",
  "Not a complete dependency graph.",
  "Unknown means not determined from available accepted artifacts.",
  "SCIP references are static code evidence and do not create DATA rays.",
];

type Args = {
  repo: string;
  out: string;
  allowNetwork: boolean;
  noInstall: boolean;
  reuseExistingIndexes: boolean;
};

type Occurrence = {
  range: number[];
  symbol: string;
  roles: number;
};

type DocumentView = {
  language: string;
  relativePath: string;
  occurrences: Occurrence[];
  definedSymbols: Set<string>;
};

function parseArgs(): Args {
  const out: Args = {
    repo: ROOT,
    out: path.join(ROOT, "language-substrate/typescript/v1"),
    allowNetwork: false,
    noInstall: true,
    reuseExistingIndexes: false,
  };
  const args = process.argv.slice(2).filter((arg) => arg !== "--");
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--repo") out.repo = args[++i] || out.repo;
    else if (arg === "--out") out.out = args[++i] || out.out;
    else if (arg === "--allow-network") out.allowNetwork = String(args[++i] || "false").toLowerCase() === "true";
    else if (arg === "--no-install") out.noInstall = true;
    else if (arg === "--reuse-existing-indexes") out.reuseExistingIndexes = true;
  }
  out.repo = path.isAbsolute(out.repo) ? out.repo : path.join(ROOT, out.repo);
  out.out = path.isAbsolute(out.out) ? out.out : path.join(ROOT, out.out);
  return out;
}

function toRepoPath(fullPath: string): string {
  return path.relative(ROOT, fullPath).replace(/\\/g, "/");
}

function normalizeRepoPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

async function writeNdjson(filePath: string, rows: Json[]): Promise<void> {
  await writeNdjsonStreamedAsync(filePath, rows);
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function stableId(prefix: string, value: string): string {
  return `${prefix}:${value.replace(/[^A-Za-z0-9_.:/-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 220)}`;
}

function decodeVarint(buf: Uint8Array, pos: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let i = pos;
  while (i < buf.length) {
    const b = buf[i]!;
    result |= (b & 0x7f) << shift;
    i += 1;
    if ((b & 0x80) === 0) break;
    shift += 7;
    if (shift > 63) throw new Error(`Varint too long at offset ${pos}`);
  }
  return { value: result, next: i };
}

function skipField(buf: Uint8Array, pos: number, wireType: number): number {
  if (wireType === 0) return decodeVarint(buf, pos).next;
  if (wireType === 2) {
    const len = decodeVarint(buf, pos);
    return len.next + len.value;
  }
  if (wireType === 5) return pos + 4;
  if (wireType === 1) return pos + 8;
  throw new Error(`Unhandled wire type ${wireType} at offset ${pos}`);
}

function parseOccurrence(buf: Uint8Array, start: number, end: number): Occurrence {
  let pos = start;
  let symbol = "";
  let roles = 0;
  const range: number[] = [];
  while (pos < end) {
    const key = decodeVarint(buf, pos);
    pos = key.next;
    const fieldNumber = key.value >>> 3;
    const wireType = key.value & 0x7;
    if (wireType === 0) {
      const v = decodeVarint(buf, pos);
      pos = v.next;
      if (fieldNumber === 1) range.push(v.value);
      else if (fieldNumber === 3) roles = v.value;
    } else if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.next;
      const subEnd = pos + len.value;
      if (fieldNumber === 1) {
        let packed = pos;
        while (packed < subEnd) {
          const v = decodeVarint(buf, packed);
          range.push(v.value);
          packed = v.next;
        }
      } else if (fieldNumber === 2) {
        symbol = Buffer.from(buf.subarray(pos, subEnd)).toString("utf8");
      }
      pos = subEnd;
    } else {
      pos = skipField(buf, pos, wireType);
    }
  }
  return { range, symbol, roles };
}

function parseSymbolInformation(buf: Uint8Array, start: number, end: number): string {
  let pos = start;
  let symbol = "";
  while (pos < end) {
    const key = decodeVarint(buf, pos);
    pos = key.next;
    const fieldNumber = key.value >>> 3;
    const wireType = key.value & 0x7;
    if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.next;
      const subEnd = pos + len.value;
      if (fieldNumber === 1) symbol = Buffer.from(buf.subarray(pos, subEnd)).toString("utf8");
      pos = subEnd;
    } else {
      pos = skipField(buf, pos, wireType);
    }
  }
  return symbol;
}

const KNOWN_LANGUAGE_TOKENS = new Set(["typescript", "javascript", "tsx", "jsx", "python", "rust", "go", "java"]);

function looksLikeLanguageToken(value: string): boolean {
  if (!value || value.length > 24) return false;
  if (!/^[a-z][a-z0-9+_-]*$/.test(value)) return false;
  return KNOWN_LANGUAGE_TOKENS.has(value.toLowerCase()) || (!value.includes("/") && !value.includes(".") && !value.includes("\\"));
}

function peekField1String(buf: Uint8Array, start: number, end: number): string | null {
  let pos = start;
  while (pos < end) {
    const key = decodeVarint(buf, pos);
    pos = key.next;
    const fieldNumber = key.value >>> 3;
    const wireType = key.value & 0x7;
    if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.next;
      if (fieldNumber === 1) return Buffer.from(buf.subarray(pos, pos + len.value)).toString("utf8");
      pos += len.value;
    } else {
      pos = skipField(buf, pos, wireType);
    }
  }
  return null;
}

function parseDocument(buf: Uint8Array, start: number, end: number): DocumentView {
  const field1 = peekField1String(buf, start, end);
  const isCurrentSchema = field1 !== null && looksLikeLanguageToken(field1);
  const languageField = isCurrentSchema ? 1 : 0;
  const pathField = isCurrentSchema ? 2 : 1;
  const occField = isCurrentSchema ? 3 : 2;
  const symField = isCurrentSchema ? 4 : 3;
  let pos = start;
  let language = "";
  let relativePath = "";
  const occurrences: Occurrence[] = [];
  const definedSymbols = new Set<string>();
  while (pos < end) {
    const key = decodeVarint(buf, pos);
    pos = key.next;
    const fieldNumber = key.value >>> 3;
    const wireType = key.value & 0x7;
    if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.next;
      const subEnd = pos + len.value;
      if (fieldNumber === languageField) language = Buffer.from(buf.subarray(pos, subEnd)).toString("utf8");
      else if (fieldNumber === pathField) relativePath = Buffer.from(buf.subarray(pos, subEnd)).toString("utf8");
      else if (fieldNumber === occField) occurrences.push(parseOccurrence(buf, pos, subEnd));
      else if (fieldNumber === symField) {
        const sym = parseSymbolInformation(buf, pos, subEnd);
        if (sym) definedSymbols.add(sym);
      }
      pos = subEnd;
    } else {
      pos = skipField(buf, pos, wireType);
    }
  }
  return { language, relativePath: normalizeRepoPath(relativePath), occurrences, definedSymbols };
}

function decodeScipIndex(indexPath: string): { documents: DocumentView[]; externalSymbols: number; byteLength: number } {
  const raw = fs.readFileSync(indexPath);
  const buf = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  let pos = 0;
  const documents: DocumentView[] = [];
  let externalSymbols = 0;
  while (pos < buf.length) {
    const key = decodeVarint(buf, pos);
    pos = key.next;
    const fieldNumber = key.value >>> 3;
    const wireType = key.value & 0x7;
    if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.next;
      const subEnd = pos + len.value;
      if (fieldNumber === 2) documents.push(parseDocument(buf, pos, subEnd));
      else if (fieldNumber === 3) externalSymbols += 1;
      pos = subEnd;
    } else {
      pos = skipField(buf, pos, wireType);
    }
  }
  return { documents, externalSymbols, byteLength: buf.byteLength };
}

function rangeFromScip(range: number[]): { startLine: number; startColumn: number; endLine: number; endColumn: number } | null {
  if (range.length < 3) return null;
  const startLine = (range[0] || 0) + 1;
  const startColumn = (range[1] || 0) + 1;
  if (range.length === 3) return { startLine, startColumn, endLine: startLine, endColumn: (range[2] || 0) + 1 };
  return { startLine, startColumn, endLine: (range[2] || 0) + 1, endColumn: (range[3] || 0) + 1 };
}

function symbolName(symbol: string): string {
  const trimmed = symbol.replace(/[()#:.]+$/g, "");
  const parts = trimmed.split(/[\/#.: ]+/).filter(Boolean);
  return parts[parts.length - 1] || symbol || "unknown";
}

function symbolKind(symbol: string): string {
  if (symbol.includes("#")) return "class_or_member";
  if (symbol.includes("().") || symbol.endsWith("().")) return "function";
  if (symbol.includes("`")) return "local";
  return "unknown";
}

function lineOffsets(text: string): number[] {
  const offsets = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") offsets.push(i + 1);
  }
  return offsets;
}

function offsetToLocation(offsets: number[], offset: number): { line: number; column: number } {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (offsets[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const lineIndex = Math.max(0, hi);
  return { line: lineIndex + 1, column: offset - offsets[lineIndex]! + 1 };
}

function findMatchingBrace(text: string, openOffset: number): number | null {
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let i = openOffset; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return null;
}

// One read of each source file, with its lines and line offsets, reused across that file's definitions:
// expandedFunctionRange runs for every SCIP definition, and re-reading and re-splitting the file each time made a
// file cost (definitions x size). Documents are emitted one file at a time, so one cached file is enough.
type SourceText = { text: string; lines: string[]; offsets: number[] } | null;
let sourceTextCache: { full: string; source: SourceText } | null = null;
function sourceText(full: string): SourceText {
  if (sourceTextCache?.full === full) return sourceTextCache.source;
  const text = fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
  const source = text === null ? null : { text, lines: text.split(/\r?\n/), offsets: lineOffsets(text) };
  sourceTextCache = { full, source };
  return source;
}

function inferKindFromSource(lines: string[], name: string, line: number): string {
  const current = lines[line - 1] || "";
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`\\bfunction\\s+${escaped}\\b`).test(current)) return "function";
  if (new RegExp(`\\b(const|let|var)\\s+${escaped}\\b.*=>`).test(current)) return "arrow_function";
  if (new RegExp(`\\b${escaped}\\s*\\(`).test(current)) return "method";
  return "local";
}

function expandedFunctionRange(repoRoot: string, rel: string, name: string, loc: { startLine: number; startColumn: number; endLine: number; endColumn: number }): { range: typeof loc; kind: string; expanded: boolean } {
  const source = name && name !== "unknown" ? sourceText(path.join(repoRoot, rel)) : null;
  if (!source) return { range: loc, kind: "local", expanded: false };
  const { text, offsets } = source;
  const kind = inferKindFromSource(source.lines, name, loc.startLine);
  if (!["function", "method", "arrow_function"].includes(kind)) return { range: loc, kind, expanded: false };
  const lineStart = offsets[Math.max(0, loc.startLine - 1)] || 0;
  const searchStart = Math.max(0, lineStart + loc.startColumn - 1);
  const open = text.indexOf("{", searchStart);
  if (open < 0) return { range: loc, kind, expanded: false };
  const close = findMatchingBrace(text, open);
  if (close === null) return { range: loc, kind, expanded: false };
  const end = offsetToLocation(offsets, close + 1);
  return {
    range: { startLine: loc.startLine, startColumn: loc.startColumn, endLine: end.line, endColumn: end.column },
    kind,
    expanded: true,
  };
}

function languageForPath(rel: string, scipLanguage: string): string {
  if (scipLanguage) return scipLanguage;
  if (/\.[cm]?tsx?$/.test(rel)) return "typescript";
  if (/\.[cm]?jsx?$/.test(rel)) return "javascript";
  return "unknown";
}

async function emitBlocked(args: Args, blockedReason: string, diagnostics: string[], discovery?: any): Promise<void> {
  const summary = {
    schemaVersion: "akasha.language_substrate_summary.v0",
    targetId: path.basename(args.repo),
    adapterIds: ["typescript-scip-substrate-v0"],
    languages: ["typescript", "javascript"],
    counts: { files: 0, imports: 0, symbols: 0, references: 0, calls: 0, assignments: 0, unknowns: 1 },
    resolutionCounts: { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 1 },
    tsScanMode: "scip-typescript",
    networkAllowed: args.allowNetwork,
    installMode: args.noInstall ? "none" : "explicit",
    indexGenerated: false,
    substrateEvidenceTier: "blocked" satisfies EvidenceTier,
    blockedReason,
    // Monorepo discovery accounting so the agent remedy can distinguish "no indexable config" from
    // "configs exist but all failed" from "deps missing", and surface scanned roots / base configs.
    ...(discovery ? {
      monorepoTopology: discovery.topology,
      configsDiscovered: discovery.configs?.length ?? 0,
      configsIndexable: discovery.indexableConfigs?.length ?? 0,
      hasNodeModules: discovery.hasNodeModules,
      scannedRoots: (discovery.scannedRoots ?? []).slice(0, 40),
      discoveryLimits: discovery.discoveryLimits,
      discoveryTruncations: discovery.discoveryTruncations?.length ?? 0,
      discoveryTruncationDetails: discovery.discoveryTruncations ?? [],
      discoveredConfigs: (discovery.configs ?? []).map((c: any) => ({ path: c.path, classification: c.classification, indexable: c.indexable })),
    } : {}),
    diagnostics,
    caveats: CAVEATS,
    canPresentAsCompleteGraph: false,
  };
  await writeNdjson(path.join(args.out, "language_files.ndjson"), []);
  await writeNdjson(path.join(args.out, "language_symbols.ndjson"), []);
  await writeNdjson(path.join(args.out, "language_relationships.ndjson"), []);
  await writeNdjson(path.join(args.out, "language_references.ndjson"), []);
  await writeNdjson(path.join(args.out, "language_calls.ndjson"), []);
  await writeNdjson(path.join(args.out, "language_imports.ndjson"), []);
  await writeNdjson(path.join(args.out, "language_assignments.ndjson"), []);
  await writeNdjson(path.join(args.out, "language_unknowns.ndjson"), [{
    schemaVersion: "akasha.language_unknown.v0",
    unknownId: stableId("ts-unknown", blockedReason),
    kind: "typescript_substrate_blocked",
    path: "",
    reason: blockedReason,
    provenance: { adapterId: "typescript-scip-substrate-v0", sourceArtifact: toRepoPath(args.repo), caveat: CAVEATS[0] },
  }]);
  writeJson(path.join(args.out, "language_substrate_summary.json"), summary);
  writeJson(path.join(args.out, "akasha-language-substrate-provenance.v0.json"), {
    schemaVersion: "akasha.language_substrate_provenance.v0",
    adapterId: "typescript-scip-substrate-v0",
    sourceRepo: toRepoPath(args.repo),
    networkAllowed: args.allowNetwork,
    installMode: args.noInstall ? "none" : "explicit",
    substrateEvidenceTier: "blocked",
    blockedReason,
    ...(discovery ? {
      monorepoTopology: discovery.topology,
      configsDiscovered: discovery.configs?.length ?? 0,
      configsIndexable: discovery.indexableConfigs?.length ?? 0,
      hasNodeModules: discovery.hasNodeModules,
      discoveryLimits: discovery.discoveryLimits,
      discoveryTruncations: discovery.discoveryTruncations?.length ?? 0,
      discoveryTruncationDetails: discovery.discoveryTruncations ?? [],
    } : {}),
    caveats: CAVEATS,
  });
  console.log(JSON.stringify({ verdict: "TYPESCRIPT_SUBSTRATE_BLOCKED_WITH_DIAGNOSTICS", blockedReason, substrate: toRepoPath(args.out) }, null, 2));
}

type PerConfigStatus = {
  configPath: string;
  cwd: string;
  status: "indexed" | "failed";
  indexPath?: string;
  documents?: number;
  reason?: string;
  diagnostics?: string;
  sourceFileEstimate?: number;
  heapMb?: number;
  heapBasis?: "scale_aware" | "env_override";
  timeoutMs?: number;
  indexAction?: "indexed" | "reused_existing_scip";
};

// Emit the merged TypeScript SCIP substrate from one OR MANY decoded index documents. dedupBy controls
// definition-symbol dedup: "symbol" reproduces the legacy single-index global dedup byte-for-byte (used
// for the single-root / reference-graph-root path so SINGLE_ROOT repos are unchanged); "path_symbol"
// scopes dedup per file so per-config indexing never drops a file's symbols (e.g. SCIP `local N` ids
// repeat across files). `extra` carries the monorepo discovery accounting + scoped gaps into the summary.
async function emitSubstrate(
  args: Args,
  documents: DocumentView[],
  externalSymbols: number,
  indexPathRepoRel: string,
  opts: { dedupBy: "symbol" | "path_symbol"; topology?: string; perConfig?: PerConfigStatus[]; discovery?: any; scopedGaps?: Json[]; overlapFiles?: number; relationshipIndexes?: Array<{ indexPath: string; prefix: string }>; extendsGaps?: ExtendsGap[] },
): Promise<void> {
  const decoded = { documents, externalSymbols };
  const symbolOwner = new Map<string, { fileId: string; path: string }>();
  const fileRows: Json[] = [];
  const symbolRows: Json[] = [];
  const referenceRows: Json[] = [];
  const callRows: Json[] = [];
  const importRows: Json[] = [];
  const assignmentRows: Json[] = [];
  const unknownRows: Json[] = [];
  const relationshipRows: Json[] = [];
  const languages = new Set<string>();

  for (const doc of decoded.documents) {
    if (!doc.relativePath) continue;
    const fileId = stableId("ts-file", doc.relativePath);
    const language = languageForPath(doc.relativePath, doc.language);
    languages.add(language);
    fileRows.push({
      schemaVersion: "akasha.language_file.v0",
      fileId,
      path: doc.relativePath,
      language,
      parserKind: "scip_typescript",
      parseStatus: "parsed",
      sourceKind: "source",
      provenance: {
        adapterId: "typescript-scip-substrate-v0",
        sourceArtifact: doc.relativePath,
        caveat: "SCIP TypeScript static indexing evidence only.",
      },
    });
    for (const sym of doc.definedSymbols) symbolOwner.set(sym, { fileId, path: doc.relativePath });
  }

  const emittedSymbols = new Set<string>();
  for (const doc of decoded.documents) {
    const fileId = stableId("ts-file", doc.relativePath);
    for (const occ of doc.occurrences) {
      const isDefinition = (occ.roles & 1) === 1;
      const dedupKey = opts.dedupBy === "path_symbol" ? `${doc.relativePath}::${occ.symbol}` : occ.symbol;
      if (!isDefinition || !occ.symbol || emittedSymbols.has(dedupKey)) continue;
      const loc = rangeFromScip(occ.range);
      if (!loc) {
        unknownRows.push({
          schemaVersion: "akasha.language_unknown.v0",
          unknownId: stableId("ts-unknown", `${doc.relativePath}:missing-definition-range:${occ.symbol}`),
          kind: "missing_symbol_range",
          path: doc.relativePath,
          reason: "SCIP definition occurrence did not include a usable range.",
          provenance: { adapterId: "typescript-scip-substrate-v0", sourceArtifact: doc.relativePath, caveat: CAVEATS[0] },
        });
        continue;
      }
      emittedSymbols.add(dedupKey);
      const name = symbolName(occ.symbol);
      const expanded = expandedFunctionRange(args.repo, doc.relativePath, name, loc);
      symbolRows.push({
        schemaVersion: "akasha.language_symbol.v0",
        symbolId: stableId("ts-symbol", occ.symbol),
        fileId,
        path: doc.relativePath,
        scipSymbol: occ.symbol,
        identityGrainUsed: "full_symbol_identity",
        symbolName: name,
        symbolKind: expanded.expanded ? expanded.kind : symbolKind(occ.symbol),
        exported: "unknown",
        visibility: "unknown",
        sourceLocation: expanded.range,
        definitionLocation: loc,
        rangeProvenance: expanded.expanded ? "scip_definition_plus_deterministic_source_brace_range" : "scip_definition_range",
        provenance: {
          adapterId: "typescript-scip-substrate-v0",
          semanticIdentity: {
            identityGrainUsed: "full_symbol_identity",
            definitionSemanticSymbol: occ.symbol,
          },
          sourceArtifact: doc.relativePath,
          caveat: expanded.expanded
            ? "Symbol range is SCIP definition evidence expanded by deterministic source brace matching; not call graph evidence."
            : "Symbol definition is from SCIP static occurrence evidence.",
        },
      });
    }
  }

  const localByScip = new Map(symbolRows.filter((s) => s.scipSymbol).map((s) => [String(s.scipSymbol), s]));
  const relationshipKeys = new Set<string>();
  for (const input of opts.relationshipIndexes ?? []) {
    forEachScipRelationship(input.indexPath, (r) => {
      if (!r.isImplementation) return;
      const source = localByScip.get(r.sourceSymbol); if (!source) return;
      const target = localByScip.get(r.targetSymbol);
      const relationshipKind = scipRelationshipKind(r.sourceSymbol, r.targetSymbol);
      const key = `${r.sourceSymbol}\u0000${r.targetSymbol}\u0000${relationshipKind}`; if (relationshipKeys.has(key)) return; relationshipKeys.add(key);
      relationshipRows.push({
        schemaVersion: "akasha.language_relationship.v0", relationshipId: stableId("ts-relationship", key), language: "typescript", relationshipKind,
        sourceSymbolId: String(source.symbolId), ...(target ? { targetSymbolId: String(target.symbolId) } : {}),
        sourceScipSymbol: r.sourceSymbol, targetScipSymbol: r.targetSymbol,
        sourcePath: String(source.path || joinPrefix(input.prefix, r.sourceDocument)), isReference: r.isReference,
        resolutionState: relationshipResolutionState(r.sourceSymbol, r.targetSymbol, [String(source.symbolId)], target ? [String(target.symbolId)] : []),
        provenance: { adapterId: "typescript-scip-substrate-v0", sourceArtifact: toRepoPath(input.indexPath), caveat: SCIP_IMPLEMENTATION_CAVEAT },
      });
    });
  }

  for (const doc of decoded.documents) {
    const fileId = stableId("ts-file", doc.relativePath);
    for (const occ of doc.occurrences) {
      const isDefinition = (occ.roles & 1) === 1;
      if (isDefinition) continue;
      const loc = rangeFromScip(occ.range);
      if (!loc) {
        unknownRows.push({
          schemaVersion: "akasha.language_unknown.v0",
          unknownId: stableId("ts-unknown", `${doc.relativePath}:missing-reference-range:${occ.symbol || "empty"}`),
          kind: "missing_reference_range",
          path: doc.relativePath,
          reason: "SCIP reference occurrence did not include a usable range.",
          provenance: { adapterId: "typescript-scip-substrate-v0", sourceArtifact: doc.relativePath, caveat: CAVEATS[0] },
        });
        continue;
      }
      const owner = occ.symbol ? symbolOwner.get(occ.symbol) : undefined;
      const resolutionState = owner ? "resolved" : occ.symbol ? "external" : "unresolved";
      referenceRows.push({
        schemaVersion: "akasha.language_reference.v0",
        referenceId: stableId("ts-reference", `${doc.relativePath}:${loc.startLine}:${loc.startColumn}:${occ.symbol || "empty"}`),
        fileId,
        path: doc.relativePath,
        referenceText: occ.symbol ? symbolName(occ.symbol) : "unknown",
        scipSymbol: occ.symbol || undefined,
        identityGrainUsed: occ.symbol ? "full_symbol_identity" : "unknown",
        resolutionState,
        ...(owner ? { targetSymbolId: stableId("ts-symbol", occ.symbol), resolvedSymbolId: stableId("ts-symbol", occ.symbol), targetFileId: owner.fileId, targetPath: owner.path } : {}),
        sourceLocation: loc,
        provenance: {
          adapterId: "typescript-scip-substrate-v0",
          semanticIdentity: {
            identityGrainUsed: occ.symbol ? "full_symbol_identity" : "unknown",
            rawReferenceSymbol: occ.symbol || null,
            targetDefinitionSymbol: owner ? occ.symbol : null,
          },
          sourceArtifact: doc.relativePath,
          caveat: "Reference resolution is from SCIP static occurrence evidence.",
        },
      });
    }
  }

  const resolutionCounts = { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 0 };
  for (const row of [...referenceRows, ...callRows, ...importRows, ...assignmentRows]) {
    const state = String(row.resolutionState || "unknown");
    if (state in resolutionCounts) (resolutionCounts as any)[state] += 1;
  }

  const summary = {
    schemaVersion: "akasha.language_substrate_summary.v0",
    targetId: path.basename(args.repo),
    adapterIds: ["typescript-scip-substrate-v0"],
    symbolIdentityGrain: "full_symbol_identity",
    languages: Array.from(languages).filter(Boolean).sort(),
    counts: {
      files: fileRows.length,
      imports: importRows.length,
      symbols: symbolRows.length,
      relationships: relationshipRows.length,
      references: referenceRows.length,
      calls: callRows.length,
      assignments: assignmentRows.length,
      unknowns: unknownRows.length,
    },
    resolutionCounts,
    tsScanMode: "scip-typescript",
    networkAllowed: args.allowNetwork,
    installMode: args.noInstall ? "none" : "explicit",
    indexGenerated: true,
    indexPath: indexPathRepoRel,
    scipDocuments: decoded.documents.length,
    scipOccurrences: decoded.documents.reduce((sum, doc) => sum + doc.occurrences.length, 0),
    scipExternalSymbols: decoded.externalSymbols,
    substrateEvidenceTier: "scip_typescript" satisfies EvidenceTier,
    // Monorepo discovery accounting (STEP 6). Present for every topology; trivial for single-root.
    monorepoTopology: opts.topology ?? "SINGLE_ROOT",
    configsDiscovered: opts.discovery?.configs?.length ?? null,
    configsIndexable: opts.discovery?.indexableConfigs?.length ?? null,
    configsIndexed: opts.perConfig ? opts.perConfig.filter((c) => c.status === "indexed").length : 1,
    configsFailed: opts.perConfig ? opts.perConfig.filter((c) => c.status === "failed").length : 0,
    filesWithSemanticSymbols: new Set(symbolRows.map((r) => r.path)).size,
    filesCoveredByConfigs: fileRows.length,
    overlapFilesDeduped: opts.overlapFiles ?? 0,
    perConfig: opts.perConfig ?? null,
    discoveryLimits: opts.discovery?.discoveryLimits ?? null,
    discoveryTruncations: opts.discovery?.discoveryTruncations?.length ?? 0,
    discoveryTruncationDetails: opts.discovery?.discoveryTruncations ?? [],
    semanticRelationshipBoundary: relationshipRows.length === 0 ? "semantic_relationships_absent" : null,
    // Configs indexed without a base their `extends` names (typed partial: TYPESCRIPT_TSCONFIG_EXTENDS_UNRESOLVED).
    tsconfigExtendsUnresolved: opts.extendsGaps ?? [],
    diagnostics: ["language_calls.ndjson is empty in v0 because callsite classification is not safely derived from raw SCIP occurrence roles.", ...(relationshipRows.length === 0 ? ["scip_typescript emitted no local is_implementation relationship rows; absence does not imply no implementations."] : [])],
    caveats: CAVEATS,
    canPresentAsCompleteGraph: false,
  };

  await writeNdjson(path.join(args.out, "language_files.ndjson"), fileRows);
  await writeNdjson(path.join(args.out, "language_symbols.ndjson"), symbolRows);
  await writeNdjson(path.join(args.out, "language_relationships.ndjson"), relationshipRows);
  await writeNdjson(path.join(args.out, "language_references.ndjson"), referenceRows);
  await writeNdjson(path.join(args.out, "language_calls.ndjson"), callRows);
  await writeNdjson(path.join(args.out, "language_imports.ndjson"), importRows);
  await writeNdjson(path.join(args.out, "language_assignments.ndjson"), assignmentRows);
  await writeNdjson(path.join(args.out, "language_unknowns.ndjson"), [...unknownRows, ...(opts.scopedGaps ?? [])]);
  writeJson(path.join(args.out, "language_substrate_summary.json"), summary);
  writeJson(path.join(args.out, "akasha-language-substrate-provenance.v0.json"), {
    schemaVersion: "akasha.language_substrate_provenance.v0",
    adapterId: "typescript-scip-substrate-v0",
    sourceRepo: toRepoPath(args.repo),
    indexPath: indexPathRepoRel,
    networkAllowed: args.allowNetwork,
    installMode: args.noInstall ? "none" : "explicit",
    substrateEvidenceTier: "scip_typescript",
    monorepoTopology: opts.topology ?? "SINGLE_ROOT",
    perConfig: opts.perConfig ?? null,
    discoveryLimits: opts.discovery?.discoveryLimits ?? null,
    discoveryTruncations: opts.discovery?.discoveryTruncations?.length ?? 0,
    discoveryTruncationDetails: opts.discovery?.discoveryTruncations ?? [],
    secretValuesCaptured: false,
    caveats: CAVEATS,
  });
  console.log(JSON.stringify({ verdict: "TYPESCRIPT_SUBSTRATE_EMITTED", substrate: toRepoPath(args.out), topology: opts.topology ?? "SINGLE_ROOT", configsIndexed: summary.configsIndexed, counts: summary.counts, resolutionCounts }, null, 2));
}

// Join a per-config repo-relative prefix with a SCIP document path (which is relative to the config's
// cwd), resolving `..` (path-mapped imports into sibling packages) back to a repo-relative path.
function joinPrefix(prefix: string, rel: string): string {
  const joined = prefix ? `${prefix}/${rel}` : rel;
  return path.posix.normalize(joined.replace(/\\/g, "/")).replace(/^\.\//, "");
}

function safeName(value: string): string {
  const readable = value.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 120) || "config";
  const digest = createHash("sha256").update(value).digest("hex").slice(0, 12);
  return `${readable}-${digest}`;
}

const SCIP_SOURCE_EXT_RE = /\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/i;
const SCIP_SKIP_DIR_RE = /^(?:node_modules|\.git|dist|build|out|coverage|\.next|target|vendor|generated|__generated__|\.cache|tmp|temp)$/i;

function estimateSourceFileCount(root: string): number {
  let count = 0;
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SCIP_SKIP_DIR_RE.test(entry.name)) pending.push(path.join(dir, entry.name));
      } else if (entry.isFile() && SCIP_SOURCE_EXT_RE.test(entry.name)) count += 1;
    }
  }
  return count;
}

function scipResourcePlan(sourceFileEstimate: number): { heapMb: number; heapBasis: "scale_aware" | "env_override"; timeoutMs: number } {
  const override = Number.parseInt(process.env.AKASHA_SCIP_TS_HEAP_MB ?? "", 10);
  const scaleHeap = sourceFileEstimate >= 4_000
    ? Math.max(8_192, 4_096 + Math.ceil(sourceFileEstimate / 1_000) * 768)
    : sourceFileEstimate >= 1_500 ? 6_144 : 4_096;
  const heapMb = Number.isFinite(override) && override >= 1_024 ? override : Math.min(12_288, scaleHeap);
  const timeoutMs = Math.min(900_000, Math.max(300_000, 120_000 + sourceFileEstimate * 60));
  return { heapMb, heapBasis: Number.isFinite(override) && override >= 1_024 ? "env_override" : "scale_aware", timeoutMs };
}

// UX-FIX-WAVE-V0 / FIX 1 (newly found instance of the audit's #1 class).
// scip-typescript is fetched with `pnpm dlx`. Spawning that with cwd INSIDE the user's repo makes pnpm
// run its deps-status check there: it rewrites the user's npm-installed node_modules into pnpm layout
// (moving packages to node_modules/.ignored) and writes a pnpm-lock.yaml the user never asked for. In
// packaged mode the scan's cwd IS the user repo, so this fired on every network-allowed TS scan.
// scip-typescript already receives its target via --cwd, so the spawn cwd is free: use an akasha-owned
// scratch dir with no package.json, where pnpm has nothing to "repair".
// It is not enough to move out of the repo ROOT DIRECTORY: pnpm walks UP from its cwd looking for the
// nearest package.json / workspace root, so any scratch dir inside the repo (e.g. under the run root at
// .akasha/topology/...) still resolves to the user's project. The scratch dir must be outside the repo
// tree entirely — hence the system temp dir, which has no package.json above it.
function pmScratchCwd(_outDir: string): string {
  const dir = path.join(os.tmpdir(), "akasha-pm-scratch");
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* fall back below */ }
  return fs.existsSync(dir) ? dir : os.tmpdir();
}

function scipSpawnEnv(heapMb: number): NodeJS.ProcessEnv {
  const prior = String(process.env.NODE_OPTIONS ?? "")
    .replace(/--max-old-space-size(?:=|\s+)\d+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return { ...process.env, NODE_OPTIONS: `${prior ? `${prior} ` : ""}--max-old-space-size=${heapMb}` };
}

// DEEPSCAN-FIRST. `pnpm dlx @sourcegraph/scip-typescript` needs BOTH pnpm and network at scan time, and
// an installed akasha has neither — which is exactly how the 0.2.0 exit exam and the 0.2.2 acceptance
// agent both landed on the lexical tier through no fault of their own. The indexer is a pure-JS npm
// package (bin dist/src/main.js, no os/cpu constraints), so it now ships as a real dependency and is
// resolved from akasha's OWN tree. Resolution is tried first and pnpm dlx remains only as a fallback for
// a dev checkout that has not installed it.
// Located by walking node_modules from the installed dist dir, NOT by require.resolve: esbuild rewrites
// a literal require.resolve at build time, and these builders ship as standalone bundles. A filesystem
// walk is invisible to the bundler and works for a global install, a local install and a dev checkout.
export function resolveBundledScipTypescript(): string | null {
  const rel = path.join("@sourcegraph", "scip-typescript", "dist", "src", "main.js");
  const seeds = [process.env.AKASHA_DIST_DIR, __dirname, process.cwd()].filter(Boolean) as string[];
  for (const seed of seeds) {
    let dir = path.resolve(seed);
    for (let i = 0; i < 8; i++) {
      const candidate = path.join(dir, "node_modules", rel);
      if (fs.existsSync(candidate)) return candidate;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

type ExtendsGap = { configPath: string; unresolvedExtends: string[] };

// scip-typescript drops a whole program on ANY config error, so a tsconfig whose `extends` base is not installed
// (TS6053) indexed 0 files. Such a config is handed over flattened: the bases that resolve merged in, the rest left
// out and reported. It also resolves a positional project path against its own cwd (neutral scratch, see
// pmScratchCwd), so a config that is not the folder's tsconfig.json is always passed by absolute path.
function configForIndexer(args: Args, discovery: TsDiscoveryResult, cfg: DiscoveredTsConfig): { projectArg: string | null; gap: ExtendsGap | null } {
  const abs = path.join(args.repo, cfg.path);
  if (!configNeedsFlattening(cfg.extendsResolution)) {
    return { projectArg: cfg.fileName.toLowerCase() === "tsconfig.json" ? null : abs, gap: null };
  }
  const flat = flattenTsConfigForIndexing(abs, args.repo, discovery.workspacePackages);
  const file = path.join(args.out, "tsconfig-flattened", safeName(cfg.path), cfg.fileName);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(flat.config, null, 2)}\n`, "utf8");
  console.error(`[scip-typescript] FLATTENED ${cfg.path} -> ${toRepoPath(file)} unresolved=[${flat.unresolvedExtends.join(", ")}] workspace=[${flat.workspaceResolved.join(", ")}]`);
  return { projectArg: file, gap: flat.unresolvedExtends.length ? { configPath: cfg.path, unresolvedExtends: flat.unresolvedExtends } : null };
}

function extendsGapUnknown(gap: ExtendsGap, cycle: boolean): Json {
  return {
    schemaVersion: "akasha.language_unknown.v0",
    unknownId: stableId("ts-unknown", `ts_config_extends_unresolved:${gap.configPath}`),
    kind: cycle ? "ts_config_extends_cycle" : "ts_config_extends_unresolved",
    path: gap.configPath,
    reason: `extends chain for ${gap.configPath} did not fully resolve: ${gap.unresolvedExtends.join(", ")}; indexed without those bases`,
    doesNotImplyAbsence: true,
    provenance: { adapterId: "typescript-scip-substrate-v0", sourceArtifact: gap.configPath, caveat: CAVEATS[0] },
  };
}

function scipTypescriptSpawn(indexArgs: string[]): { command: string; args: string[]; shell: boolean; bundled: boolean } {
  const bundled = resolveBundledScipTypescript();
  if (bundled) return { command: process.execPath, args: [bundled, ...indexArgs], shell: false, bundled: true };
  const pnpm = process.env.AKASHA_PNPM_PATH || (process.platform === "win32" ? "pnpm.cmd" : "pnpm");
  const args = ["dlx", "@sourcegraph/scip-typescript", ...indexArgs];
  return process.platform === "win32"
    ? { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", pnpm, ...args], shell: false, bundled: false }
    : { command: pnpm, args, shell: false, bundled: false };
}

async function main(): Promise<void> {
  const args = parseArgs();
  if (!fs.existsSync(args.repo)) throw new Error(`TypeScript repo path not found: ${args.repo}`);
  fs.mkdirSync(args.out, { recursive: true });
  // The network gate applies ONLY to the pnpm-dlx fetch path. When the indexer is resolvable from
  // akasha's own dependency tree there is nothing to fetch, so a no-network scan reaches the semantic
  // tier instead of silently degrading to lexical.
  if (!args.allowNetwork && !resolveBundledScipTypescript()) {
    await emitBlocked(args, "blocked_network_disabled_for_scip_typescript", [
      "scip-typescript is fetched with pnpm dlx only when network is explicitly allowed,",
      "and it is not resolvable from akasha's own dependency tree on this install.",
    ]);
    return;
  }

  // STEP 1-3: discover project configs, resolve extends, classify, read topology FROM the configs.
  const discovery = discoverTsProjects(args.repo);
  if (discovery.indexableConfigs.length === 0) {
    await emitBlocked(args, "blocked_no_indexable_ts_config", [
      `No indexable TypeScript project config (tsconfig*.json / jsconfig.json) was discovered in the scanned source roots.`,
      `scannedRoots=${discovery.scannedRoots.slice(0, 30).join(", ")}`,
      `discoveredButNonIndexable=${discovery.configs.map((c) => `${c.path}[${c.classification}]`).join(", ") || "none"}`,
    ], discovery);
    return;
  }

  const rootConfig = discovery.indexableConfigs.find((c) => c.isRoot && c.fileName.toLowerCase() === "tsconfig.json");
  const hasIndexableRoot = Boolean(rootConfig);

  // SINGLE_ROOT and REFERENCE_GRAPH-with-root: one invocation from the repo root (scip follows project
  // references / the root program). This is the legacy path BYTE-FOR-BYTE (dedupBy: "symbol", prefix "").
  if (hasIndexableRoot) {
    const indexPath = path.join(args.out, "index.scip");
    const sourceFileEstimate = estimateSourceFileCount(args.repo);
    const resources = scipResourcePlan(sourceFileEstimate);
    // Shell and UI scans share this exact pnpm-dlx fetcher. Its cwd is neutral system scratch,
    // never the target repo, so pnpm cannot rewrite the target's package-manager state.
    const prepared = configForIndexer(args, discovery, rootConfig!);
    const fetch = scipTypescriptSpawn(["index", "--cwd", args.repo, "--output", indexPath, ...(prepared.projectArg ? [prepared.projectArg] : [])]);
    const result = spawnSync(fetch.command, fetch.args, {
      cwd: pmScratchCwd(args.out),
      encoding: "utf8",
      timeout: resources.timeoutMs,
      shell: fetch.shell,
      env: scipSpawnEnv(resources.heapMb),
    });
    if (result.status !== 0 || !fs.existsSync(indexPath)) {
      await emitBlocked(args, "blocked_scip_typescript_index_failed", [(result.stderr || result.stdout || `status=${result.status}`).trim().slice(0, 4000)], discovery);
      return;
    }
    const decoded = decodeScipIndex(indexPath);
    await emitSubstrate(args, decoded.documents, decoded.externalSymbols, toRepoPath(indexPath), {
      dedupBy: "symbol",
      topology: discovery.topology,
      discovery,
      relationshipIndexes: [{ indexPath, prefix: "" }],
      ...(prepared.gap ? { extendsGaps: [prepared.gap], scopedGaps: [extendsGapUnknown(prepared.gap, rootConfig!.extendsResolution.failReason === "ts_config_extends_cycle")] } : {}),
      perConfig: [{
        configPath: discovery.indexableConfigs.find((c) => c.isRoot)?.path ?? "tsconfig.json",
        cwd: ".", status: "indexed", indexPath: toRepoPath(indexPath), documents: decoded.documents.length,
        sourceFileEstimate, heapMb: resources.heapMb, heapBasis: resources.heapBasis,
        timeoutMs: resources.timeoutMs, indexAction: "indexed",
        diagnostics: `indexAction=indexed; sourceFileEstimate=${sourceFileEstimate}; heapMb=${resources.heapMb}; heapBasis=${resources.heapBasis}; timeoutMs=${resources.timeoutMs}`,
      }],
    });
    return;
  }

  // INDEPENDENT_PROJECTS / REFERENCE_GRAPH-without-root: index EACH discovered indexable config from its
  // own directory and merge symbols by file. One failed config is non-fatal (scoped gap, partial tier).
  const docsByFile = new Map<string, DocumentView>();
  let externalSymbols = 0;
  let overlapFiles = 0;
  const perConfig: PerConfigStatus[] = [];
  const scopedGaps: Json[] = [];
  const relationshipIndexes: Array<{ indexPath: string; prefix: string }> = [];
  const extendsGaps: ExtendsGap[] = [];
  const priorSummaryPath = path.join(args.out, "language_substrate_summary.json");
  const priorSummary = args.reuseExistingIndexes && fs.existsSync(priorSummaryPath)
    ? JSON.parse(fs.readFileSync(priorSummaryPath, "utf8")) as { perConfig?: PerConfigStatus[] }
    : null;
  const priorByConfig = new Map((priorSummary?.perConfig ?? []).map((status) => [status.configPath, status]));
  const priorIndexPathUses = new Map<string, number>();
  for (const status of priorSummary?.perConfig ?? []) {
    if (status.status !== "indexed" || !status.indexPath) continue;
    priorIndexPathUses.set(status.indexPath, (priorIndexPathUses.get(status.indexPath) ?? 0) + 1);
  }

  for (const cfg of discovery.indexableConfigs) {
    const cfgDirAbs = path.join(args.repo, cfg.dir);
    const prior = priorByConfig.get(cfg.path);
    const priorIndexPath = prior?.indexPath
      ? (path.isAbsolute(prior.indexPath) ? prior.indexPath : path.join(ROOT, prior.indexPath))
      : null;
    const canReuse = Boolean(
      args.reuseExistingIndexes
      && prior?.status === "indexed"
      && prior.indexPath
      && priorIndexPath
      && priorIndexPathUses.get(prior.indexPath) === 1
      && fs.existsSync(priorIndexPath),
    );
    const indexPath = canReuse ? priorIndexPath! : path.join(args.out, `index-${safeName(cfg.path)}.scip`);
    let sourceFileEstimate: number | undefined;
    let resources: ReturnType<typeof scipResourcePlan> | undefined;
    const prepared = configForIndexer(args, discovery, cfg);
    if (!canReuse) {
      sourceFileEstimate = estimateSourceFileCount(cfgDirAbs);
      resources = scipResourcePlan(sourceFileEstimate);
      console.error(`[scip-typescript] INDEX ${cfg.path} files~${sourceFileEstimate} heap=${resources.heapMb}MB timeout=${resources.timeoutMs}ms (${resources.heapBasis})`);
      const baseSciplArgs = ["index", "--cwd", cfgDirAbs, "--output", indexPath];
      // A non-default or flattened config is the positional project argument (absolute; see configForIndexer). A persistent
      // `missing tsconfig.json` result remains an explicit per-config scoped gap, never silent coverage.
      if (prepared.projectArg) baseSciplArgs.push(prepared.projectArg);
      const fetch = scipTypescriptSpawn(baseSciplArgs);
      const result = spawnSync(fetch.command, fetch.args, {
        cwd: pmScratchCwd(args.out), encoding: "utf8", timeout: resources.timeoutMs, shell: fetch.shell,
        env: scipSpawnEnv(resources.heapMb),
      });
      if (result.status !== 0 || !fs.existsSync(indexPath)) {
        const raw = (result.stderr || result.stdout || `status=${result.status}`).trim().slice(0, 1200);
        const diag = `indexAction=indexed; sourceFileEstimate=${sourceFileEstimate}; heapMb=${resources.heapMb}; heapBasis=${resources.heapBasis}; timeoutMs=${resources.timeoutMs}; ${raw}`;
        perConfig.push({ configPath: cfg.path, cwd: cfg.dir, status: "failed", reason: "ts_project_semantic_index_failed", diagnostics: diag,
          sourceFileEstimate, heapMb: resources.heapMb, heapBasis: resources.heapBasis, timeoutMs: resources.timeoutMs, indexAction: "indexed",
        });
        scopedGaps.push({
          schemaVersion: "akasha.language_unknown.v0",
          unknownId: stableId("ts-unknown", `ts_project_config_failed:${cfg.path}`),
          kind: "ts_project_config_failed",
          path: cfg.path,
          reason: `scip-typescript failed to index project config ${cfg.path}: ${diag.slice(0, 300)}`,
          doesNotImplyAbsence: true,
          provenance: { adapterId: "typescript-scip-substrate-v0", sourceArtifact: cfg.path, caveat: CAVEATS[0] },
        });
        continue;
      }
      console.error(`[scip-typescript] INDEXED ${cfg.path} status=${result.status}`);
    } else {
      console.error(`[scip-typescript] REUSE ${cfg.path} -> ${toRepoPath(indexPath)}`);
    }
    const decoded = decodeScipIndex(indexPath);
    let kept = 0;
    for (const doc of decoded.documents) {
      if (!doc.relativePath) continue;
      const repoRelPath = joinPrefix(cfg.dir === "." ? "" : cfg.dir, doc.relativePath);
      if (repoRelPath.startsWith("../")) continue; // outside repo (path-mapped vendor); skip
      if (docsByFile.has(repoRelPath)) { overlapFiles += 1; continue; } // first config wins (deterministic)
      doc.relativePath = repoRelPath;
      docsByFile.set(repoRelPath, doc);
      kept += 1;
    }
    externalSymbols += decoded.externalSymbols;
    relationshipIndexes.push({ indexPath, prefix: cfg.dir === "." ? "" : cfg.dir });
    perConfig.push({
      configPath: cfg.path, cwd: cfg.dir, status: "indexed", indexPath: toRepoPath(indexPath), documents: kept,
      ...(canReuse ? {
        indexAction: "reused_existing_scip" as const,
        diagnostics: "indexAction=reused_existing_scip; preserved successful SCIP index; no child spawned",
      } : {
        sourceFileEstimate: sourceFileEstimate!, heapMb: resources!.heapMb, heapBasis: resources!.heapBasis,
        timeoutMs: resources!.timeoutMs, indexAction: "indexed" as const,
        diagnostics: `indexAction=indexed; sourceFileEstimate=${sourceFileEstimate}; heapMb=${resources!.heapMb}; heapBasis=${resources!.heapBasis}; timeoutMs=${resources!.timeoutMs}`,
      }),
    });
    // Extends that did not resolve: the config was indexed without those bases (typed partial, not fatal).
    if (prepared.gap) {
      extendsGaps.push(prepared.gap);
      scopedGaps.push(extendsGapUnknown(prepared.gap, cfg.extendsResolution.failReason === "ts_config_extends_cycle"));
    }
  }

  if (docsByFile.size === 0) {
    await emitBlocked(args, "blocked_scip_typescript_index_failed", [
      `All ${discovery.indexableConfigs.length} discovered indexable config(s) failed to produce SCIP documents (topology=${discovery.topology}).`,
      ...perConfig.filter((c) => c.status === "failed").slice(0, 10).map((c) => `${c.configPath}: ${c.diagnostics}`),
    ], discovery);
    return;
  }

  await emitSubstrate(args, Array.from(docsByFile.values()), externalSymbols, "", {
    dedupBy: "path_symbol",
    topology: discovery.topology,
    discovery,
    perConfig,
    scopedGaps,
    overlapFiles,
    relationshipIndexes,
    extendsGaps,
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exitCode = 1;
});
