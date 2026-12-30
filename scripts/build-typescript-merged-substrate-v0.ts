// TypeScript Merged Substrate Builder v0 — Pass 4.
//
// Brings TypeScript to the frozen Pass 1 merged-substrate contract, mirroring Rust Pass 2 and
// Python Pass 3:
//
//   base/v1        : ts_morph syntactic observation (always)            [input, pristine]
//   scip-overlay/v1: scip_typescript semantic projection (scip mode)    [input, optional]
//   merged/v1      : canonical TypeScript consumer contract             [output, THIS builder]
//
// PROMOTION IS PRECEDENCE-ONLY, NEVER SURVIVAL. When ts_morph and scip_typescript observe the same
// code entity, scip semantic identity is primary for agent-facing context while the ts_morph syntax
// observation is retained as the existence layer (both syntax and semantic blocks stay populated).
// Unmatched rows survive: unmatched_syntax (ts_morph only) and unmatched_scip (scip only).
//
// TS-specific consumer-compat note: semantic SCIP symbols remain primary. Proven base callable
// scopes missing from SCIP are retained additively so downstream containment can select nested and
// anonymous callables; unrelated syntax rows remain confined to merged_substrate_rows.ndjson.
//
// CLAIM SAFETY: static evidence only; missing SCIP is not absence; scip_typescript proves semantic/
// code-context identity only (NOT Supabase/DATA table targets, NOT runtime, NOT safe-edit, NOT
// security, NOT a complete graph). canPresentAsCompleteGraph is always false.

import fs from "node:fs";
import path from "node:path";
import { writeNdjsonStreamed, readNdjsonStreamed, forEachNdjsonStreamed } from "./lib/ndjson-stream-writer-v0";
import { assertSemanticMergeNonZeroOrThrow } from "./lib/semantic-merge-zero-rows-guard-v0";
import { assessSemanticIndexDirs, SEMANTIC_INDEX_SHELL_ONLY_REASON } from "./lib/degenerate-semantic-index-guard-v0";
import {
  mergeSubstrateRows,
  type BaseSyntaxRow,
  type ScipSemanticRow,
  type MergeOptions,
  type SemanticEvidenceTier,
} from "./merged-substrate-contract-v0";
import { layerBodyRanges } from "./lib/ts-callable-body-range-layer-v0";

type Json = Record<string, any>;
const ROOT = process.cwd();

const REQUIRED_SUBSTRATE_CAVEAT =
  "Language substrate is static evidence only. It is not runtime lineage, safe-edit proof, or a complete dependency graph.";

const TS_MERGED_CAVEATS = [
  REQUIRED_SUBSTRATE_CAVEAT,
  "TypeScript base is ts-morph syntactic observation only (the existence layer).",
  "scip_typescript proves semantic / code-context (enclosing-symbol) identity only.",
  "Promotion is precedence-only: SCIP identity is primary for agent context; ts-morph observation is retained, never overwritten or dropped.",
  "scip_typescript does NOT prove Supabase/PostgREST DATA table targets; DATA target evidence stays structural.",
  "Missing scip_typescript does not imply absence. Unmatched ts-morph rows survive as unmatched_syntax; unmatched SCIP rows survive as unmatched_scip.",
  "Unknown means not determined from available accepted artifacts.",
  "canPresentAsCompleteGraph is false. No complete-graph, all-references, runtime-lineage, safe-edit, security, or unused-code claim.",
];

const LANGUAGE_FILES = [
  "language_files.ndjson", "language_imports.ndjson", "language_symbols.ndjson",
  "language_relationships.ndjson", "language_references.ndjson", "language_calls.ndjson", "language_assignments.ndjson", "language_unknowns.ndjson",
];

interface Args { base: string; overlay: string; out: string; repo: string; generatedAt: string; }
function parseArgs(): Args {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const out: Args = { base: "", overlay: "", out: "", repo: "", generatedAt: new Date().toISOString() };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--base") out.base = argv[++i] || "";
    else if (a === "--overlay") out.overlay = argv[++i] || "";
    else if (a === "--out") out.out = argv[++i] || "";
    else if (a === "--repo") out.repo = argv[++i] || "";
    else if (a === "--generated-at") out.generatedAt = argv[++i] || out.generatedAt;
  }
  if (!out.base) throw new Error("Missing --base");
  if (!out.out) throw new Error("Missing --out");
  out.base = path.isAbsolute(out.base) ? out.base : path.join(ROOT, out.base);
  out.out = path.isAbsolute(out.out) ? out.out : path.join(ROOT, out.out);
  if (out.overlay) out.overlay = path.isAbsolute(out.overlay) ? out.overlay : path.join(ROOT, out.overlay);
  return out;
}

function toRepoPath(p: string): string { return path.relative(ROOT, p).replace(/\\/g, "/"); }
function readJson(fp: string, fb: Json | null = null): Json | null { if (!fs.existsSync(fp)) return fb; try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return fb; } }
function readNdjson(fp: string): Json[] { return readNdjsonStreamed(fp); }
function writeNdjson(fp: string, rows: Json[]): void { writeNdjsonStreamed(fp, rows); }
function writeJson(fp: string, v: unknown): void { fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, `${JSON.stringify(v, null, 2)}\n`, "utf8"); }
// NDJSON inputs are hard-linked, not copied: the overlay's language_references.ndjson alone is 3.7 GB on paperclip, and
// a byte copy doubled the TypeScript lane's disk use until the boot ran the disk out. Every NDJSON writer replaces its
// file by tmp + rename (ndjson-stream-writer-v0), so a later rewrite of either side never changes the other. Files
// written in place (index.scip, JSON) are still copied. A link that cannot be made (another volume) falls back to a copy.
function copyInto(srcDir: string, dstDir: string, name: string): void {
  const s = path.join(srcDir, name); const d = path.join(dstDir, name);
  if (!fs.existsSync(s)) return;
  if (name.endsWith(".ndjson")) {
    try { fs.rmSync(d, { force: true }); fs.linkSync(s, d); return; } catch { /* fall back to a copy */ }
  }
  fs.copyFileSync(s, d);
}
function asRange(loc: any): { startLine: number; startColumn: number; endLine: number; endColumn: number } | null {
  if (!loc || typeof loc !== "object") return null;
  const sl = Number(loc.startLine), sc = Number(loc.startColumn);
  if (!Number.isFinite(sl) || !Number.isFinite(sc)) return null;
  return { startLine: sl, startColumn: sc, endLine: Number.isFinite(Number(loc.endLine)) ? Number(loc.endLine) : sl, endColumn: Number.isFinite(Number(loc.endColumn)) ? Number(loc.endColumn) : sc };
}
function countResolutionStates(rows: Json[]): Record<string, number> {
  const c: Record<string, number> = { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 0 };
  for (const r of rows) { const s = typeof r.resolutionState === "string" ? r.resolutionState : "unknown"; if (s in c) c[s] += 1; }
  return c;
}

function streamedStats(fp: string): { count: number; resolutionCounts: Record<string, number> } {
  const resolutionCounts: Record<string, number> = { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 0 };
  const count = forEachNdjsonStreamed(fp, (row) => {
    const state = typeof row.resolutionState === "string" ? row.resolutionState : "unknown";
    if (state in resolutionCounts) resolutionCounts[state] += 1;
  });
  return { count, resolutionCounts };
}

function addResolutionCounts(parts: Array<Record<string, number>>): Record<string, number> {
  const total: Record<string, number> = { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 0 };
  for (const part of parts) for (const key of Object.keys(total)) total[key] += part[key] ?? 0;
  return total;
}

function main(): void {
  const args = parseArgs();

  const baseSummary = readJson(path.join(args.base, "language_substrate_summary.json"));
  const baseSymbols = readNdjson(path.join(args.base, "language_symbols.ndjson"));

  const overlaySummaryPath = args.overlay ? path.join(args.overlay, "language_substrate_summary.json") : "";
  const overlaySummary = overlaySummaryPath ? readJson(overlaySummaryPath) : null;
  let overlayActive = Boolean(overlaySummary && overlaySummary.substrateEvidenceTier === "scip_typescript" && !overlaySummary.blockedReason);
  // ---- DEGENERATE-INDEX (SHELL-ONLY) HONESTY GUARD (degenerate-index-guard-v0) ----
  let shellOnlyDegraded = false;
  let shellOnlyAssessment: ReturnType<typeof assessSemanticIndexDirs> | null = null;
  if (overlayActive) {
    shellOnlyAssessment = assessSemanticIndexDirs(args.base, args.overlay, args.repo);
    if (shellOnlyAssessment.shellOnly) { overlayActive = false; shellOnlyDegraded = true; }
  }
  const overlaySymbols = overlayActive ? readNdjson(path.join(args.overlay, "language_symbols.ndjson")) : [];

  // ---- Pass 1 contract inputs (symbol tier = TS code-context unit, like Rust) ----
  const baseRows: BaseSyntaxRow[] = baseSymbols.map((s) => ({
    rowId: String(s.symbolId),
    file: String(s.path || ""),
    range: asRange(s.sourceLocation),
    kind: s.symbolKind != null ? String(s.symbolKind) : null, // already coarse-normalized by the base builder
    observedName: s.symbolName != null ? String(s.symbolName) : null,
    source: "ts_morph",
    evidenceRefs: [String(s.symbolId)],
  }));
  const scipRows: ScipSemanticRow[] = overlaySymbols.map((s) => ({
    rowId: String(s.symbolId),
    file: String(s.path || ""),
    range: asRange(s.sourceLocation),
    kind: s.symbolKind != null ? String(s.symbolKind) : null,
    observedName: s.symbolName != null ? String(s.symbolName) : null,
    source: "scip_typescript",
    // A scip_typescript definition symbol is proven enclosing-symbol code-context evidence; its own
    // id is its proven identity (never fabricated). This is what the render-pack join consumes.
    resolutionState: "resolved",
    resolvedSymbolId: String(s.symbolId),
    enclosingSymbolId: String(s.symbolId),
    evidenceRefs: [String(s.scipSymbol || s.symbolId)],
  }));

  const semanticEvidenceTier: SemanticEvidenceTier = overlayActive ? "scip_typescript" : "absent";
  const sourceMode = overlayActive ? "scip-typescript" : "ts-morph";
  const inputPaths = [toRepoPath(args.base)];
  if (overlayActive) inputPaths.push(toRepoPath(args.overlay));

  // ---- MERGE-ZERO HARD GUARD (semantic-merge-zero-rows-guard-v0) ----
  // A nonempty scip_typescript index yielding 0 merged semantic rows is a contradiction, not honest degradation.
  // SKIP when shell-only degradation already owns the zero-rows outcome.
  if (!shellOnlyDegraded) {
    assertSemanticMergeNonZeroOrThrow({
      overlayDir: args.overlay,
      stack: "typescript",
      mergedSemanticRows: overlayActive ? scipRows.length : 0,
    });
  }

  const mergeOptions: MergeOptions = {
    language: "typescript", stack: "typescript",
    syntaxEvidenceTier: "typescript_syntax", semanticEvidenceTier,
    sourceMode, trustedBuildModeUsed: false,
    inputPaths, evidenceRefs: [], generatedAt: args.generatedAt,
  };

  const merged = mergeSubstrateRows(baseRows, scipRows, mergeOptions);
  merged.summary.caveats = Array.from(new Set([...TS_MERGED_CAVEATS, ...merged.summary.caveats]));

  fs.mkdirSync(args.out, { recursive: true });
  writeJson(path.join(args.out, "merged_substrate_summary.json"), merged.summary);
  writeNdjson(path.join(args.out, "merged_substrate_rows.ndjson"), merged.rows);

  // ---- Consumer-compat view ----
  // overlayActive: copy scip_typescript output, then layer proven body spans and retain only missing
  // callable scopes from the syntax base. Semantic identity stays primary.
  // base-only: copy the ts_morph base (capability is marked blocked upstream, so the strict scip
  // validators are skipped); base survives as the consumer view.
  const consumerSrc = overlayActive ? args.overlay : args.base;
  // Body-range layering: the scip overlay records a callable's DEFINITION (identifier) range only, so
  // multi-line signatures strand the body outside the recorded range and the function-grain join abstains.
  // The ts-morph base records the real AST node range (declaration start -> body close), correct for all
  // signature shapes. Layer base body ranges onto the overlay's named-callable symbols for the consumer
  // language_symbols.ndjson (the file the join reads). scip identity/tier preserved; ranges only grow.
  // The base-only (syntax) consumer view already carries AST body ranges, so it is copied verbatim.
  for (const name of LANGUAGE_FILES) { if (overlayActive && name === "language_symbols.ndjson") continue; copyInto(consumerSrc, args.out, name); }
  let bodyExpansionStats: any = null;
  if (overlayActive) {
    const layered = layerBodyRanges(overlaySymbols, baseSymbols);
    const containsDefinition = (base: Json, semantic: Json): boolean => {
      if (String(base.path || "") !== String(semantic.path || "")) return false;
      if (String(base.symbolName || "") !== String(semantic.symbolName || "")) return false;
      const b = base.sourceLocation; const s = semantic.originalRange || semantic.sourceLocation;
      if (!b || !s) return false;
      const line = Number(s.startLine); const col = Number(s.startColumn);
      return Number(b.startLine) <= line && Number(b.endLine) >= line
        && (line !== Number(b.startLine) || !Number.isFinite(col) || col >= Number(b.startColumn || 1))
        && (line !== Number(b.endLine) || !Number.isFinite(col) || col <= Number(b.endColumn || 1));
    };
    const semanticByPathName = new Map<string, Json[]>();
    for (const s of layered.symbols) {
      const key = `${String(s.path || "")}\u0000${String(s.symbolName || "")}`;
      (semanticByPathName.get(key) || semanticByPathName.set(key, []).get(key)!).push(s);
    }
    const missingCallables = baseSymbols.filter((b) => {
      if (b.callableScope !== true) return false;
      if (b.anonymous === true) return true;
      const key = `${String(b.path || "")}\u0000${String(b.symbolName || "")}`;
      return !(semanticByPathName.get(key) || []).some((s) => containsDefinition(b, s));
    });
    // The consumer view's files are the overlay's: a retained callable takes the overlay file id for its path,
    // and a callable in a file the overlay did not index has no file in this view and is not retained.
    const consumerFileIdByPath = new Map(readNdjson(path.join(args.overlay, "language_files.ndjson")).map((f) => [String(f.path || ""), f.fileId]));
    const retainedBaseCallables = missingCallables.filter((b) => consumerFileIdByPath.has(String(b.path || ""))).map((b) => ({ ...b, fileId: consumerFileIdByPath.get(String(b.path || "")) }));
    bodyExpansionStats = { ...layered.stats, baseCallableScopesRetained: retainedBaseCallables.length, baseCallableScopesOutsideConsumerFiles: missingCallables.length - retainedBaseCallables.length };
    writeNdjson(path.join(args.out, "language_symbols.ndjson"), [...layered.symbols, ...retainedBaseCallables] as Json[]);
    copyInto(args.overlay, args.out, "index.scip");
    copyInto(args.overlay, args.out, "akasha-language-substrate-provenance.v0.json");
  }

  const mergedCompatSymbols = readNdjson(path.join(args.out, "language_symbols.ndjson"));
  const mergedCompatSymbolIds = new Set(mergedCompatSymbols.map((s) => String(s.symbolId || "")));
  const scipSymbolsSurvive = overlaySymbols.every((s) => mergedCompatSymbolIds.has(String(s.symbolId || "")));
  const compatRelationshipsPath = path.join(args.out, "language_relationships.ndjson");
  const compatRelationships = fs.existsSync(compatRelationshipsPath) ? streamedStats(compatRelationshipsPath) : { count: 0, resolutionCounts: {} as Record<string, number> };
  const compatFiles = streamedStats(path.join(args.out, "language_files.ndjson"));
  const compatImports = streamedStats(path.join(args.out, "language_imports.ndjson"));
  const compatReferences = streamedStats(path.join(args.out, "language_references.ndjson"));
  const compatCalls = streamedStats(path.join(args.out, "language_calls.ndjson"));
  const compatAssignments = streamedStats(path.join(args.out, "language_assignments.ndjson"));
  const compatUnknowns = streamedStats(path.join(args.out, "language_unknowns.ndjson"));

  const sourceSummary = overlayActive ? overlaySummary! : (baseSummary || {});
  const compatTier = overlayActive ? "scip_typescript" : "typescript_syntax";
  const compatSummary: Json = {
    ...(sourceSummary || {}),
    schemaVersion: "akasha.language_substrate_summary.v0",
    languages: ["typescript", "javascript"],
    counts: {
      files: compatFiles.count, imports: compatImports.count, symbols: mergedCompatSymbols.length,
      relationships: compatRelationships.count,
      references: compatReferences.count, calls: compatCalls.count, assignments: compatAssignments.count, unknowns: compatUnknowns.count,
    },
    resolutionCounts: addResolutionCounts([
      compatImports.resolutionCounts,
      compatReferences.resolutionCounts,
      compatCalls.resolutionCounts,
      compatAssignments.resolutionCounts,
    ]),
    substrateEvidenceTier: compatTier,
    semanticRelationshipBoundary: compatRelationships.count === 0 ? "semantic_relationships_absent" : null,
    ...(overlayActive ? { indexGenerated: Boolean(overlaySummary?.indexGenerated ?? true) } : {}),
    activeLanguageSubstratePath: toRepoPath(args.out),
    activeSubstrateKind: "merged_v1",
    mergedContract: {
      schemaVersion: merged.summary.schemaVersion,
      syntaxEvidenceTier: merged.summary.syntaxEvidenceTier,
      semanticEvidenceTier: merged.summary.semanticEvidenceTier,
      summary: "merged_substrate_summary.json",
      rows: "merged_substrate_rows.ndjson",
      counts: merged.summary.counts,
    },
    baseInputPath: toRepoPath(args.base),
    ...(overlayActive ? { scipOverlayInputPath: toRepoPath(args.overlay) } : {}),
    ...(bodyExpansionStats ? { callableBodyRangeExpansion: bodyExpansionStats } : {}),
    // Carry the scip blockedReason when the overlay was attempted but blocked, so downstream
    // `typescriptSubstrateProduced` stays honest (base-only merged is not a scip success).
    // A shell-only degradation (degenerate-index-guard-v0) takes precedence and is loud + typed.
    ...(shellOnlyDegraded
      ? {
          blockedReason: SEMANTIC_INDEX_SHELL_ONLY_REASON,
          semanticDegradation: {
            code: SEMANTIC_INDEX_SHELL_ONLY_REASON, note: shellOnlyAssessment?.note,
            baseSourceFiles: shellOnlyAssessment?.baseSourceFiles, scipSourceFiles: shellOnlyAssessment?.scipSourceFiles,
            packageSubtreeFiles: shellOnlyAssessment?.packageSubtreeFiles, intersectionFiles: shellOnlyAssessment?.intersectionFiles,
          },
        }
      : ((!overlayActive && overlaySummary?.blockedReason)
        ? { blockedReason: overlaySummary.blockedReason }
        : (sourceSummary?.blockedReason ? { blockedReason: sourceSummary.blockedReason } : {}))),
    diagnostics: [
      `mergedRows=${merged.summary.counts.mergedRows}`,
      `exactRangeMatches=${merged.summary.counts.exactRangeMatches}`,
      `enclosingRangeMatches=${merged.summary.counts.enclosingRangeMatches}`,
      `overlapRangeMatches=${merged.summary.counts.overlapRangeMatches}`,
      `unmatchedSyntax=${merged.summary.counts.unmatchedSyntax}`,
      `unmatchedScip=${merged.summary.counts.unmatchedScip}`,
      ...merged.diagnostics,
    ],
    caveats: TS_MERGED_CAVEATS,
    canPresentAsCompleteGraph: false,
  };
  writeJson(path.join(args.out, "language_substrate_summary.json"), compatSummary);

  writeJson(path.join(args.out, "akasha-typescript-merged-provenance.v0.json"), {
    schemaVersion: "akasha.language_substrate_provenance.v0",
    adapterId: "typescript-merged-substrate-v0",
    sourceRepo: toRepoPath(args.repo || ""),
    syntaxEvidenceTier: "typescript_syntax",
    semanticEvidenceTier,
    substrateEvidenceTier: compatTier,
    baseInputPath: toRepoPath(args.base),
    ...(overlayActive ? { scipOverlayInputPath: toRepoPath(args.overlay) } : {}),
    activeLanguageSubstratePath: toRepoPath(args.out),
    promotionPrecedenceOnly: true,
    scipOverwroteSyntax: false,
    scipSymbolSurvival: { overlaySymbolCount: overlaySymbols.length, allOverlaySymbolIdsPresent: scipSymbolsSurvive,
      mergedConsumerSymbolCount: overlayActive ? mergedCompatSymbols.length : baseSymbols.length,
      additiveBaseCallableScopes: overlayActive ? Math.max(0, mergedCompatSymbols.length - overlaySymbols.length) : 0 },
    caveats: TS_MERGED_CAVEATS,
  });

  console.log(JSON.stringify({
    verdict: overlayActive ? "TYPESCRIPT_MERGED_SUBSTRATE_EMITTED_WITH_SCIP_OVERLAY" : "TYPESCRIPT_MERGED_SUBSTRATE_EMITTED_BASE_ONLY",
    out: toRepoPath(args.out),
    substrateEvidenceTier: compatTier,
    semanticEvidenceTier,
    counts: merged.summary.counts,
    scipSymbolSurvival: overlayActive ? scipSymbolsSurvive : "n/a",
    callableBodyRangeExpansion: bodyExpansionStats,
    promotionPrecedenceOnly: true,
  }, null, 2));
}

main();
