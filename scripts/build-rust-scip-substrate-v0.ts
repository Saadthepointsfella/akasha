// Projects a rust-analyzer SCIP index into Akasha's canonical language substrate for Rust.
// Mirrors the proven TypeScript SCIP substrate projection: definition occurrences become
// symbols (with full body ranges via deterministic brace matching), reference occurrences
// become references, and a reference is "resolved" only when its SCIP symbol is locally
// defined. Static SCIP evidence only — no call graph, no runtime, no completeness claim.

import fs from "node:fs";
import path from "node:path";
import { forEachScipRelationship } from "./lib/scip-relationship-reader-v0";
import { relationshipResolutionState, scipRelationshipKind, SCIP_IMPLEMENTATION_CAVEAT } from "./lib/scip-implementation-relationship-v0";
import { rustImplEdgesForDocument, RUST_IMPL_DESCRIPTOR_CAVEAT } from "./lib/rust-impl-descriptor-relationships-v0";
import { writeNdjsonStreamed } from "./lib/ndjson-stream-writer-v0";

type Json = Record<string, any>;
type EvidenceTier = "scip_rust" | "blocked";

const ROOT = process.cwd();
const CAVEATS = [
  "Language substrate is static evidence only. It is not runtime lineage, safe-edit proof, or a complete dependency graph.",
  "Static Rust SCIP evidence only.",
  "Not runtime proof.",
  "Not safe-edit proof.",
  "Not a complete dependency graph.",
  "Not a call graph.",
  "Unknown means not determined from available accepted artifacts.",
  "Symbol ranges are SCIP definition evidence expanded by deterministic source brace matching; not call graph evidence.",
];

type Args = { repo: string; out: string; index: string; allowNetwork: boolean; trustedBuild: boolean };

function parseArgs(): Args {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const out: Args = { repo: "", out: "", index: "", allowNetwork: false, trustedBuild: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--repo") out.repo = argv[++i] || "";
    else if (a === "--out") out.out = argv[++i] || "";
    else if (a === "--index") out.index = argv[++i] || "";
    else if (a === "--allow-network") out.allowNetwork = String(argv[++i] || "false") === "true";
    else if (a === "--trusted-build") out.trustedBuild = String(argv[++i] || "false") === "true";
  }
  if (!out.repo) throw new Error("Missing --repo");
  if (!out.out) throw new Error("Missing --out");
  out.repo = path.isAbsolute(out.repo) ? out.repo : path.join(ROOT, out.repo);
  out.out = path.isAbsolute(out.out) ? out.out : path.join(ROOT, out.out);
  out.index = out.index ? (path.isAbsolute(out.index) ? out.index : path.join(ROOT, out.index)) : path.join(out.out, "index.scip");
  return out;
}

function toRepoPath(p: string): string { return path.relative(ROOT, p).replace(/\\/g, "/"); }
function normalizeRepoPath(p: string): string { return p.replace(/\\/g, "/").replace(/^\.\//, ""); }
// Streamed + atomic: large Rust SCIP reference sets (~1.47M rows on Hyperswitch) overflow V8's
// max string length if materialized as one string. Byte-identical to the legacy writer.
function writeNdjson(fp: string, rows: Json[]): void {
  writeNdjsonStreamed(fp, rows);
}
function writeJson(fp: string, v: unknown): void {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, `${JSON.stringify(v, null, 2)}\n`, "utf8");
}
function stableId(prefix: string, value: string): string {
  return `${prefix}:${value.replace(/[^A-Za-z0-9_.:/-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 200)}`;
}

// ---- SCIP wire decode (subset; same layout handling as inspect-scip-index-v0) ----
function decodeVarint(buf: Uint8Array, pos: number): { value: number; next: number } {
  let result = 0, shift = 0, i = pos;
  while (i < buf.length) {
    const b = buf[i]!;
    result |= (b & 0x7f) << shift;
    i += 1;
    if ((b & 0x80) === 0) break;
    shift += 7;
    if (shift > 63) throw new Error(`Varint too long at ${pos}`);
  }
  return { value: result, next: i };
}
function skipField(buf: Uint8Array, pos: number, wt: number): number {
  if (wt === 0) return decodeVarint(buf, pos).next;
  if (wt === 2) { const len = decodeVarint(buf, pos); return len.next + len.value; }
  if (wt === 5) return pos + 4;
  if (wt === 1) return pos + 8;
  throw new Error(`Unhandled wire type ${wt} at ${pos}`);
}
type Occurrence = { range: number[]; symbol: string; roles: number };
type DocumentView = { language: string; relativePath: string; occurrences: Occurrence[]; definedSymbols: Set<string> };

function parseOccurrence(buf: Uint8Array, start: number, end: number): Occurrence {
  let pos = start, symbol = "", roles = 0;
  const range: number[] = [];
  while (pos < end) {
    const key = decodeVarint(buf, pos); pos = key.next;
    const f = key.value >>> 3, wt = key.value & 0x7;
    if (wt === 0) { const v = decodeVarint(buf, pos); pos = v.next; if (f === 1) range.push(v.value); else if (f === 3) roles = v.value; }
    else if (wt === 2) {
      const len = decodeVarint(buf, pos); pos = len.next; const subEnd = pos + len.value;
      if (f === 1) { let p = pos; while (p < subEnd) { const v = decodeVarint(buf, p); range.push(v.value); p = v.next; } }
      else if (f === 2) symbol = Buffer.from(buf.subarray(pos, subEnd)).toString("utf8");
      pos = subEnd;
    } else pos = skipField(buf, pos, wt);
  }
  return { range, symbol, roles };
}
function parseSymbolInformation(buf: Uint8Array, start: number, end: number): string {
  let pos = start, symbol = "";
  while (pos < end) {
    const key = decodeVarint(buf, pos); pos = key.next;
    const f = key.value >>> 3, wt = key.value & 0x7;
    if (wt === 2) { const len = decodeVarint(buf, pos); pos = len.next; const subEnd = pos + len.value; if (f === 1) symbol = Buffer.from(buf.subarray(pos, subEnd)).toString("utf8"); pos = subEnd; }
    else pos = skipField(buf, pos, wt);
  }
  return symbol;
}
const LANG_TOKENS = new Set(["rust", "typescript", "javascript", "python", "go", "java"]);
function looksLikeLanguageToken(s: string): boolean {
  if (!s || s.length > 24) return false;
  if (!/^[a-z][a-z0-9+_-]*$/.test(s)) return false;
  return LANG_TOKENS.has(s.toLowerCase()) || (!s.includes("/") && !s.includes(".") && !s.includes("\\"));
}
function peekField1(buf: Uint8Array, start: number, end: number): string | null {
  let pos = start;
  while (pos < end) {
    const key = decodeVarint(buf, pos); pos = key.next;
    const f = key.value >>> 3, wt = key.value & 0x7;
    if (wt === 2) { const len = decodeVarint(buf, pos); pos = len.next; if (f === 1) return Buffer.from(buf.subarray(pos, pos + len.value)).toString("utf8"); pos += len.value; }
    else pos = skipField(buf, pos, wt);
  }
  return null;
}
function parseDocument(buf: Uint8Array, start: number, end: number): DocumentView {
  const field1 = peekField1(buf, start, end);
  const current = field1 !== null && looksLikeLanguageToken(field1);
  const langF = current ? 1 : 0, pathF = current ? 2 : 1, occF = current ? 3 : 2, symF = current ? 4 : 3;
  let pos = start, language = "", relativePath = "";
  const occurrences: Occurrence[] = [];
  const definedSymbols = new Set<string>();
  while (pos < end) {
    const key = decodeVarint(buf, pos); pos = key.next;
    const f = key.value >>> 3, wt = key.value & 0x7;
    if (wt === 2) {
      const len = decodeVarint(buf, pos); pos = len.next; const subEnd = pos + len.value;
      if (f === langF) language = Buffer.from(buf.subarray(pos, subEnd)).toString("utf8");
      else if (f === pathF) relativePath = Buffer.from(buf.subarray(pos, subEnd)).toString("utf8");
      else if (f === occF) occurrences.push(parseOccurrence(buf, pos, subEnd));
      else if (f === symF) { const sym = parseSymbolInformation(buf, pos, subEnd); if (sym) definedSymbols.add(sym); }
      pos = subEnd;
    } else pos = skipField(buf, pos, wt);
  }
  return { language, relativePath: normalizeRepoPath(relativePath), occurrences, definedSymbols };
}
function decodeScipIndex(indexPath: string): { documents: DocumentView[]; externalSymbols: number; byteLength: number } {
  const raw = fs.readFileSync(indexPath);
  const buf = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  let pos = 0; const documents: DocumentView[] = []; let externalSymbols = 0;
  while (pos < buf.length) {
    const key = decodeVarint(buf, pos); pos = key.next;
    const f = key.value >>> 3, wt = key.value & 0x7;
    if (wt === 2) { const len = decodeVarint(buf, pos); pos = len.next; const subEnd = pos + len.value; if (f === 2) documents.push(parseDocument(buf, pos, subEnd)); else if (f === 3) externalSymbols += 1; pos = subEnd; }
    else pos = skipField(buf, pos, wt);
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
  const parts = trimmed.split(/[\/#.: ]+/).filter(Boolean), last = parts[parts.length - 1] || "";
  // rust-analyzer writes a method as `impl#[Type]name().` or `impl#[Type][Trait]name().`: the name follows the brackets.
  return last.slice(last.lastIndexOf("]") + 1).replace(/^`|`$/g, "") || last || symbol || "unknown";
}

function lineOffsets(text: string): number[] {
  const offsets = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === "\n") offsets.push(i + 1);
  return offsets;
}
function offsetToLocation(offsets: number[], offset: number): { line: number; column: number } {
  let lo = 0, hi = offsets.length - 1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (offsets[mid]! <= offset) lo = mid + 1; else hi = mid - 1; }
  const lineIndex = Math.max(0, hi);
  return { line: lineIndex + 1, column: offset - offsets[lineIndex]! + 1 };
}
function lineText(text: string, line: number): string { return text.split(/\r?\n/)[line - 1] || ""; }

// Rust-aware brace matcher: skips line/block comments (block comments nest in Rust), normal
// and raw strings (r"..."/r#"..."#/b-prefixed), and char literals; treats a lone `'` as a
// lifetime/label (advance one) so lifetimes never trigger spurious string scanning that could
// hide a real brace.
function findMatchingBraceRust(text: string, openOffset: number): number | null {
  let depth = 0;
  let i = openOffset;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    const ch2 = text[i + 1];
    if (ch === "/" && ch2 === "/") { const nl = text.indexOf("\n", i); if (nl < 0) return null; i = nl + 1; continue; }
    if (ch === "/" && ch2 === "*") {
      let bdepth = 1; i += 2;
      while (i < n && bdepth > 0) {
        if (text[i] === "/" && text[i + 1] === "*") { bdepth += 1; i += 2; }
        else if (text[i] === "*" && text[i + 1] === "/") { bdepth -= 1; i += 2; }
        else i += 1;
      }
      continue;
    }
    if (ch === "r" || (ch === "b" && ch2 === "r")) {
      let j = ch === "r" ? i + 1 : i + 2;
      let hashes = 0;
      while (text[j] === "#") { hashes += 1; j += 1; }
      if (text[j] === "\"") {
        const closing = "\"" + "#".repeat(hashes);
        const end = text.indexOf(closing, j + 1);
        if (end < 0) return null;
        i = end + closing.length;
        continue;
      }
      // not a raw string; fall through treating chars normally
    }
    if (ch === "\"") {
      i += 1;
      while (i < n) { if (text[i] === "\\") i += 2; else if (text[i] === "\"") { i += 1; break; } else i += 1; }
      continue;
    }
    if (ch === "'") {
      const window = text.slice(i, i + 12);
      const m = /^'(\\.|[^'\\\n])'/.exec(window);
      if (m) { i += m[0].length; continue; }
      i += 1; // lifetime / label
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") { depth -= 1; if (depth === 0) return i; }
    i += 1;
  }
  return null;
}

function isRustFunctionDef(text: string, name: string, line: number): boolean {
  const current = lineText(text, line);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // free function or method definition (possibly async/const/unsafe/pub)
  return new RegExp(`\\bfn\\s+${escaped}\\b`).test(current);
}

function expandedRustFunctionRange(repoRoot: string, rel: string, name: string, loc: { startLine: number; startColumn: number; endLine: number; endColumn: number }): { range: typeof loc; kind: string; expanded: boolean } {
  const full = path.join(repoRoot, rel);
  if (!fs.existsSync(full) || !name || name === "unknown") return { range: loc, kind: "symbol", expanded: false };
  const text = fs.readFileSync(full, "utf8");
  if (!isRustFunctionDef(text, name, loc.startLine)) return { range: loc, kind: "symbol", expanded: false };
  const offsets = lineOffsets(text);
  const lineStart = offsets[Math.max(0, loc.startLine - 1)] || 0;
  const searchStart = Math.max(0, lineStart + loc.startColumn - 1);
  const open = text.indexOf("{", searchStart);
  if (open < 0) return { range: loc, kind: "function", expanded: false };
  const close = findMatchingBraceRust(text, open);
  if (close === null) return { range: loc, kind: "function", expanded: false };
  const end = offsetToLocation(offsets, close + 1);
  return { range: { startLine: loc.startLine, startColumn: loc.startColumn, endLine: end.line, endColumn: end.column }, kind: "function", expanded: true };
}

function main(): void {
  const args = parseArgs();
  if (!fs.existsSync(args.index) || fs.statSync(args.index).size === 0) {
    throw new Error(`Rust SCIP index not found or empty: ${toRepoPath(args.index)}`);
  }
  const decoded = decodeScipIndex(args.index);
  const symbolOwner = new Map<string, { fileId: string; path: string }>();
  const fileRows: Json[] = [];
  const symbolRows: Json[] = [];
  const referenceRows: Json[] = [];
  const callRows: Json[] = [];
  const importRows: Json[] = [];
  const assignmentRows: Json[] = [];
  const unknownRows: Json[] = [];
  const relationshipRows: Json[] = [];

  const rustDocs = decoded.documents.filter((d) => d.relativePath && d.relativePath.endsWith(".rs"));
  for (const doc of rustDocs) {
    const fileId = stableId("rust-file", doc.relativePath);
    fileRows.push({
      schemaVersion: "akasha.language_file.v0",
      fileId,
      path: doc.relativePath,
      language: "rust",
      parserKind: "scip_rust_analyzer",
      parseStatus: "parsed",
      sourceKind: "source",
      provenance: { adapterId: "rust-scip-substrate-v0", sourceArtifact: doc.relativePath, caveat: "SCIP rust-analyzer static indexing evidence only." },
    });
  }

  const emitted = new Set<string>();
  for (const doc of rustDocs) {
    const fileId = stableId("rust-file", doc.relativePath);
    for (const occ of doc.occurrences) {
      const isDef = (occ.roles & 1) === 1;
      if (!isDef || !occ.symbol || emitted.has(occ.symbol)) continue;
      const loc = rangeFromScip(occ.range);
      if (!loc) {
        unknownRows.push({ schemaVersion: "akasha.language_unknown.v0", unknownId: stableId("rust-unknown", `${doc.relativePath}:missing-def-range:${occ.symbol}`), kind: "missing_symbol_range", path: doc.relativePath, reason: "SCIP definition occurrence did not include a usable range.", provenance: { adapterId: "rust-scip-substrate-v0", sourceArtifact: doc.relativePath, caveat: CAVEATS[0] } });
        continue;
      }
      emitted.add(occ.symbol);
      // Owner map is built ONLY from emitted definition symbols, so a reference is "resolved"
      // strictly when it maps to a locally emitted symbol row (not merely a SymbolInformation
      // entry such as a derive/impl symbol with no source definition occurrence).
      symbolOwner.set(occ.symbol, { fileId, path: doc.relativePath });
      const name = symbolName(occ.symbol);
      const expanded = expandedRustFunctionRange(args.repo, doc.relativePath, name, loc);
      symbolRows.push({
        schemaVersion: "akasha.language_symbol.v0",
        symbolId: stableId("rust-symbol", occ.symbol),
        fileId,
        path: doc.relativePath,
        scipSymbol: occ.symbol,
        symbolName: name,
        symbolKind: expanded.kind,
        exported: "unknown",
        visibility: "unknown",
        sourceLocation: expanded.range,
        definitionLocation: loc,
        rangeProvenance: expanded.expanded ? "scip_definition_plus_deterministic_source_brace_range" : "scip_definition_range",
        provenance: {
          adapterId: "rust-scip-substrate-v0",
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
  forEachScipRelationship(args.index, (r) => {
    if (!r.isImplementation) return;
    const source = localByScip.get(r.sourceSymbol); if (!source) return;
    const target = localByScip.get(r.targetSymbol);
    const relationshipKind = scipRelationshipKind(r.sourceSymbol, r.targetSymbol);
    const key = `${r.sourceSymbol}\u0000${r.targetSymbol}\u0000${relationshipKind}`; if (relationshipKeys.has(key)) return; relationshipKeys.add(key);
    relationshipRows.push({ schemaVersion: "akasha.language_relationship.v0", relationshipId: stableId("rust-relationship", key), language: "rust", relationshipKind,
      sourceSymbolId: String(source.symbolId), ...(target ? { targetSymbolId: String(target.symbolId) } : {}), sourceScipSymbol: r.sourceSymbol, targetScipSymbol: r.targetSymbol,
      sourcePath: String(source.path || r.sourceDocument), isReference: r.isReference,
      resolutionState: relationshipResolutionState(r.sourceSymbol, r.targetSymbol, [String(source.symbolId)], target ? [String(target.symbolId)] : []),
      provenance: { adapterId: "rust-scip-substrate-v0", sourceArtifact: toRepoPath(args.index), caveat: SCIP_IMPLEMENTATION_CAVEAT },
    });
  });

  // Rust-adapter-local implements recovery. rust-analyzer emits no relationship rows at all, so the
  // loop above yields nothing on any Rust index; the trait-impl relation instead lives in the symbol
  // descriptor. Same warrant bar as the relationship path (compiler-written, proven_static), same
  // relationshipKind, distinguished by relationshipEvidence so a consumer can tell the two apart.
  // Absent evidence produces a typed unknown, never an inferred edge.
  const scipRelationshipFieldRows = relationshipRows.length;
  let descriptorImplementsRows = 0;
  for (const doc of rustDocs) {
    const definitionLineByScipSymbol = new Map<string, number>();
    for (const occ of doc.occurrences) {
      if ((occ.roles & 1) !== 1 || !occ.symbol) continue;
      const loc = rangeFromScip(occ.range);
      if (loc) definitionLineByScipSymbol.set(occ.symbol, loc.startLine);
    }
    const { edges, abstentions } = rustImplEdgesForDocument(doc.relativePath, doc.definedSymbols, definitionLineByScipSymbol);
    for (const a of abstentions) {
      unknownRows.push({ schemaVersion: "akasha.language_unknown.v0", unknownId: stableId("rust-unknown", `${a.path}:${a.kind}:${a.scipSymbol}`),
        kind: a.kind, path: a.path, reason: a.reason,
        provenance: { adapterId: "rust-scip-substrate-v0", sourceArtifact: toRepoPath(args.index), caveat: CAVEATS[0] } });
    }
    for (const e of edges) {
      const key = `${e.anchorScipSymbol}\u0000${e.implementorType}\u0000${e.traitType}\u0000implements`;
      if (relationshipKeys.has(key)) continue;
      relationshipKeys.add(key);
      const source = localByScip.get(e.anchorScipSymbol);
      relationshipRows.push({
        schemaVersion: "akasha.language_relationship.v0",
        relationshipId: stableId("rust-relationship", key),
        language: "rust",
        relationshipKind: "implements",
        relationshipEvidence: "scip_rust_symbol_descriptor",
        ...(source ? { sourceSymbolId: String(source.symbolId) } : {}),
        sourceScipSymbol: e.anchorScipSymbol,
        implementorType: e.implementorType,
        implementorName: e.implementorName,
        traitType: e.traitType,
        traitName: e.traitName,
        sourcePath: e.path,
        ...(e.line !== null ? { sourceLine: e.line, lineProvenance: e.lineSource } : {}),
        isReference: false,
        // The descriptor names the trait but does not carry the trait's own SCIP symbol, so the target
        // side is deliberately unbound rather than guessed by name.
        resolutionState: e.line !== null ? "resolved" : "unresolved",
        provenance: { adapterId: "rust-scip-substrate-v0", sourceArtifact: toRepoPath(args.index), caveat: RUST_IMPL_DESCRIPTOR_CAVEAT },
      });
      descriptorImplementsRows += 1;
    }
  }

  for (const doc of rustDocs) {
    const fileId = stableId("rust-file", doc.relativePath);
    for (const occ of doc.occurrences) {
      const isDef = (occ.roles & 1) === 1;
      if (isDef) continue;
      const loc = rangeFromScip(occ.range);
      if (!loc) {
        unknownRows.push({ schemaVersion: "akasha.language_unknown.v0", unknownId: stableId("rust-unknown", `${doc.relativePath}:missing-ref-range:${occ.symbol || "empty"}`), kind: "missing_reference_range", path: doc.relativePath, reason: "SCIP reference occurrence did not include a usable range.", provenance: { adapterId: "rust-scip-substrate-v0", sourceArtifact: doc.relativePath, caveat: CAVEATS[0] } });
        continue;
      }
      const owner = occ.symbol ? symbolOwner.get(occ.symbol) : undefined;
      const resolutionState = owner ? "resolved" : occ.symbol ? "external" : "unresolved";
      referenceRows.push({
        schemaVersion: "akasha.language_reference.v0",
        referenceId: stableId("rust-reference", `${doc.relativePath}:${loc.startLine}:${loc.startColumn}:${occ.symbol || "empty"}`),
        fileId,
        path: doc.relativePath,
        referenceText: occ.symbol ? symbolName(occ.symbol) : "unknown",
        scipSymbol: occ.symbol || undefined,
        resolutionState,
        ...(owner ? { targetSymbolId: stableId("rust-symbol", occ.symbol), resolvedSymbolId: stableId("rust-symbol", occ.symbol), targetFileId: owner.fileId, targetPath: owner.path } : {}),
        sourceLocation: loc,
        provenance: { adapterId: "rust-scip-substrate-v0", sourceArtifact: doc.relativePath, caveat: "Reference resolution is from SCIP static occurrence evidence; resolved means the SCIP symbol is locally defined." },
      });
    }
  }

  const resolutionCounts = { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 0 };
  for (const row of [...referenceRows, ...callRows, ...importRows, ...assignmentRows]) {
    const state = String(row.resolutionState || "unknown");
    if (state in resolutionCounts) (resolutionCounts as any)[state] += 1;
  }

  const expandedSymbolCount = symbolRows.filter((s) => s.rangeProvenance === "scip_definition_plus_deterministic_source_brace_range").length;
  const summary = {
    schemaVersion: "akasha.language_substrate_summary.v0",
    targetId: path.basename(args.repo),
    adapterIds: ["rust-scip-substrate-v0"],
    languages: ["rust"],
    counts: { files: fileRows.length, imports: importRows.length, symbols: symbolRows.length, relationships: relationshipRows.length, references: referenceRows.length, calls: callRows.length, assignments: assignmentRows.length, unknowns: unknownRows.length },
    resolutionCounts,
    rustScanMode: "build-scip",
    networkAllowed: args.allowNetwork,
    installMode: "explicit",
    buildExecutionAllowed: true,
    rustAnalyzerScipRan: true,
    rustScipIndexGenerated: true,
    indexPath: toRepoPath(args.index),
    scipDocuments: decoded.documents.length,
    scipRustDocuments: rustDocs.length,
    scipOccurrences: decoded.documents.reduce((sum, d) => sum + d.occurrences.length, 0),
    scipExternalSymbols: decoded.externalSymbols,
    functionRangeExpandedSymbolCount: expandedSymbolCount,
    substrateEvidenceTier: "scip_rust" satisfies EvidenceTier,
    sandboxMode: "docker_linux",
    buildScriptExecutionPossible: true,
    procMacroExpansionPossible: true,
    semanticRelationshipBoundary: relationshipRows.length === 0 ? "semantic_relationships_absent" : null,
    scipRelationshipFieldRows,
    descriptorImplementsRows,
    diagnostics: [
      "language_calls.ndjson is empty in v0 because callsite classification is not safely derived from raw SCIP occurrence roles.",
      ...(scipRelationshipFieldRows === 0
        ? ["rust-analyzer SCIP emitted no local is_implementation relationship rows; absence does not imply no implementations."]
        : []),
      ...(descriptorImplementsRows > 0
        ? [`${descriptorImplementsRows} implements rows were recovered from rust-analyzer impl#[SelfType][Trait] symbol descriptors (relationshipEvidence=scip_rust_symbol_descriptor). The trait target symbol is not bound: the descriptor names the trait but does not carry its SCIP symbol.`]
        : []),
    ],
    caveats: CAVEATS,
    canPresentAsCompleteGraph: false,
  };

  writeNdjson(path.join(args.out, "language_files.ndjson"), fileRows);
  writeNdjson(path.join(args.out, "language_symbols.ndjson"), symbolRows);
  writeNdjson(path.join(args.out, "language_relationships.ndjson"), relationshipRows);
  writeNdjson(path.join(args.out, "language_references.ndjson"), referenceRows);
  writeNdjson(path.join(args.out, "language_calls.ndjson"), callRows);
  writeNdjson(path.join(args.out, "language_imports.ndjson"), importRows);
  writeNdjson(path.join(args.out, "language_assignments.ndjson"), assignmentRows);
  writeNdjson(path.join(args.out, "language_unknowns.ndjson"), unknownRows);
  writeJson(path.join(args.out, "language_substrate_summary.json"), summary);
  writeJson(path.join(args.out, "akasha-language-substrate-provenance.v0.json"), {
    schemaVersion: "akasha.language_substrate_provenance.v0",
    adapterId: "rust-scip-substrate-v0",
    sourceRepo: toRepoPath(args.repo),
    rustScanMode: "build-scip",
    networkAllowed: args.allowNetwork,
    buildExecutionAllowed: true,
    substrateEvidenceTier: "scip_rust",
    indexPath: toRepoPath(args.index),
    caveats: CAVEATS,
  });

  const verdict = resolutionCounts.resolved > 0
    ? "RUST_SEMANTIC_SUBSTRATE_EMITTED"
    : "RUST_SEMANTIC_INDEX_READY_NO_LOCAL_RESOLUTION";
  console.log(JSON.stringify({ verdict, substrate: toRepoPath(args.out), substrateEvidenceTier: "scip_rust", counts: summary.counts, resolutionCounts, functionRangeExpandedSymbolCount: expandedSymbolCount }, null, 2));
}

const invokedDirect = (() => { try { return Boolean(process.argv[1] && /build-rust-scip-substrate-v0.(ts|cjs|mjs)$/.test(process.argv[1])); } catch { return false; } })();
if (invokedDirect) main();
