// Rust Merged Substrate Builder v0 — Pass 2.
//
// Migrates Rust to the frozen Pass 1 merged-substrate contract. STOPS the previous
// lexical-overwrite behavior: lexical base and scip_rust overlay are produced into SEPARATE
// directories, then deterministically merged into language-substrate/rust/merged/v1 via the
// pure mergeSubstrateRows function. No lexical row disappears because SCIP missed it.
//
//   base/v1        : rust_lexical observation (always)            [input]
//   scip-overlay/v1: scip_rust semantic projection (build-scip)   [input, optional]
//   merged/v1      : canonical Rust consumer contract             [output, THIS builder]
//
// PRODUCT PRINCIPLE: Rust lexical owns OBSERVATION. scip_rust owns code-context PROOF.
// merged/v1 owns the Rust CONSUMER CONTRACT. SCIP enriches lexical; it never replaces it.
//
// merged/v1 contains BOTH:
//   - the Pass 1 contract artifacts: merged_substrate_summary.json + merged_substrate_rows.ndjson
//   - a consumer-compat view (language_*.ndjson + language_substrate_summary.json + index.scip)
//     that is a SUPERSET of the legacy flat Rust summary fields, so existing Rust consumers
//     (render-pack code-context join, repo-scan validator) work by pointing at the single
//     active merged path — never by reading the legacy raw path, never with silent fallback.
//
// CLAIM SAFETY: static evidence only; missing SCIP is not absence; scip_rust proves only
// code-context/enclosing-symbol identity (NOT SQL table targets, NOT runtime, NOT safe-edit,
// NOT security, NOT a complete graph). canPresentAsCompleteGraph is always false.

import fs from "node:fs";
import path from "node:path";
import { writeNdjsonStreamed, readNdjsonStreamed } from "./lib/ndjson-stream-writer-v0";
import { assertSemanticMergeNonZeroOrThrow } from "./lib/semantic-merge-zero-rows-guard-v0";
import { assessSemanticIndexDirs, SEMANTIC_INDEX_SHELL_ONLY_REASON } from "./lib/degenerate-semantic-index-guard-v0";
import {
  mergeSubstrateRows,
  type BaseSyntaxRow,
  type ScipSemanticRow,
  type MergeOptions,
  type SemanticEvidenceTier,
} from "./merged-substrate-contract-v0";
import { rustBodyRangeAuthority } from "./lib/rust-callable-body-range-v0";

type Json = Record<string, any>;

const ROOT = process.cwd();

const REQUIRED_SUBSTRATE_CAVEAT =
  "Language substrate is static evidence only. It is not runtime lineage, safe-edit proof, or a complete dependency graph.";

const RUST_MERGED_CAVEATS = [
  REQUIRED_SUBSTRATE_CAVEAT,
  "Rust no-install mode is lexical/static observation only.",
  "Rust build-scip mode is an explicit trusted mode and may require dependency download, build script execution, and proc-macro expansion inside the sandbox.",
  "scip_rust proves code-context / enclosing-symbol (function/method/module) identity only.",
  "scip_rust does NOT prove SQL table targets; SQLx/Diesel/SeaORM table evidence stays lexical/structural.",
  "Missing SCIP does not imply absence. Unmatched lexical rows survive as unmatched_syntax; unmatched SCIP rows survive as unmatched_scip.",
  "Unknown means not determined from available accepted artifacts.",
  "canPresentAsCompleteGraph is false. No complete-graph, all-references, runtime-lineage, safe-edit, security, or unused-code claim.",
];

interface Args {
  base: string;
  overlay: string;
  out: string;
  repo: string;
  rustScanMode: string;
  generatedAt: string;
}

function parseArgs(): Args {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const out: Args = { base: "", overlay: "", out: "", repo: "", rustScanMode: "no-install", generatedAt: new Date().toISOString() };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--base") out.base = argv[++i] || "";
    else if (a === "--overlay") out.overlay = argv[++i] || "";
    else if (a === "--out") out.out = argv[++i] || "";
    else if (a === "--repo") out.repo = argv[++i] || "";
    else if (a === "--rust-scan-mode") out.rustScanMode = argv[++i] || "no-install";
    else if (a === "--generated-at") out.generatedAt = argv[++i] || out.generatedAt;
  }
  if (!out.base) throw new Error("Missing --base");
  if (!out.out) throw new Error("Missing --out");
  out.base = path.isAbsolute(out.base) ? out.base : path.join(ROOT, out.base);
  out.out = path.isAbsolute(out.out) ? out.out : path.join(ROOT, out.out);
  if (out.overlay) out.overlay = path.isAbsolute(out.overlay) ? out.overlay : path.join(ROOT, out.overlay);
  return out;
}

function toRepoPath(p: string): string {
  return path.relative(ROOT, p).replace(/\\/g, "/");
}

function readJson(fp: string, fallback: Json | null = null): Json | null {
  if (!fs.existsSync(fp)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(fp, "utf8"));
  } catch {
    return fallback;
  }
}

// Streamed read+write: the consumer-compat references union on large repos (~1.47M Rust SCIP
// rows ≈ 700 MB) overflows V8's max string length on BOTH the legacy single-string read and write.
// Buffer-based read + chunked atomic write. Byte-identical to the legacy helpers.
function readNdjson(fp: string): Json[] {
  return readNdjsonStreamed(fp);
}

function writeNdjson(fp: string, rows: Json[]): void {
  writeNdjsonStreamed(fp, rows);
}

function writeJson(fp: string, value: unknown): void {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function asRange(loc: any): { startLine: number; startColumn: number; endLine: number; endColumn: number } | null {
  if (!loc || typeof loc !== "object") return null;
  const startLine = Number(loc.startLine);
  const startColumn = Number(loc.startColumn);
  if (!Number.isFinite(startLine) || !Number.isFinite(startColumn)) return null;
  return {
    startLine,
    startColumn,
    endLine: Number.isFinite(Number(loc.endLine)) ? Number(loc.endLine) : startLine,
    endColumn: Number.isFinite(Number(loc.endColumn)) ? Number(loc.endColumn) : startColumn,
  };
}

function countResolutionStates(rows: Json[]): Record<string, number> {
  const counts: Record<string, number> = { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 0 };
  for (const row of rows) {
    const state = typeof row.resolutionState === "string" ? row.resolutionState : "unknown";
    if (state in counts) counts[state] += 1;
  }
  return counts;
}

function main(): void {
  const args = parseArgs();

  // ---- Inputs: lexical base (always) + scip_rust overlay (optional, build-scip only) ----
  const baseSummary = readJson(path.join(args.base, "language_substrate_summary.json"));
  const baseFiles = readNdjson(path.join(args.base, "language_files.ndjson"));
  const baseSymbols = readNdjson(path.join(args.base, "language_symbols.ndjson"));
  const baseRelationshipsPath = path.join(args.base, "language_relationships.ndjson");
  const baseRelationships = fs.existsSync(baseRelationshipsPath) ? readNdjson(baseRelationshipsPath) : [];
  const baseReferences = readNdjson(path.join(args.base, "language_references.ndjson"));
  const baseCalls = readNdjson(path.join(args.base, "language_calls.ndjson"));
  const baseImports = readNdjson(path.join(args.base, "language_imports.ndjson"));
  const baseAssignments = readNdjson(path.join(args.base, "language_assignments.ndjson"));
  const baseUnknowns = readNdjson(path.join(args.base, "language_unknowns.ndjson"));

  const overlaySummaryPath = args.overlay ? path.join(args.overlay, "language_substrate_summary.json") : "";
  const overlaySummary = overlaySummaryPath ? readJson(overlaySummaryPath) : null;
  let overlayActive = Boolean(overlaySummary && overlaySummary.substrateEvidenceTier === "scip_rust");
  // ---- DEGENERATE-INDEX (SHELL-ONLY) HONESTY GUARD (degenerate-index-guard-v0) ----
  let shellOnlyDegraded = false;
  let shellOnlyAssessment: ReturnType<typeof assessSemanticIndexDirs> | null = null;
  if (overlayActive) {
    shellOnlyAssessment = assessSemanticIndexDirs(args.base, args.overlay, args.repo);
    if (shellOnlyAssessment.shellOnly) { overlayActive = false; shellOnlyDegraded = true; }
  }

  const overlayFiles = overlayActive ? readNdjson(path.join(args.overlay, "language_files.ndjson")) : [];
  const overlaySymbols = overlayActive ? readNdjson(path.join(args.overlay, "language_symbols.ndjson")) : [];
  const overlayRelationshipsPath = overlayActive ? path.join(args.overlay, "language_relationships.ndjson") : "";
  const overlayRelationships = overlayRelationshipsPath && fs.existsSync(overlayRelationshipsPath) ? readNdjson(overlayRelationshipsPath) : [];
  const overlayReferences = overlayActive ? readNdjson(path.join(args.overlay, "language_references.ndjson")) : [];
  const overlayUnknowns = overlayActive ? readNdjson(path.join(args.overlay, "language_unknowns.ndjson")) : [];

  // ---- Map producer rows onto the frozen contract inputs (symbol tier = Rust code-context unit) ----
  const baseRows: BaseSyntaxRow[] = baseSymbols.map((s) => ({
    rowId: String(s.symbolId),
    file: String(s.path || ""),
    range: asRange(s.sourceLocation),
    kind: s.symbolKind != null ? String(s.symbolKind) : null,
    observedName: s.symbolName != null ? String(s.symbolName) : null,
    source: "lexical",
    evidenceRefs: [String(s.symbolId)],
  }));

  const scipRows: ScipSemanticRow[] = overlaySymbols.map((s) => ({
    rowId: String(s.symbolId),
    file: String(s.path || ""),
    range: asRange(s.sourceLocation),
    kind: s.symbolKind != null ? String(s.symbolKind) : null,
    observedName: s.symbolName != null ? String(s.symbolName) : null,
    source: "scip_rust",
    // A scip_rust symbol is a proven local definition; it provides enclosing-symbol code-context
    // proof. resolvedSymbolId/enclosingSymbolId are the symbol's own proven identity — never fabricated.
    resolutionState: "resolved",
    resolvedSymbolId: String(s.symbolId),
    enclosingSymbolId: String(s.symbolId),
    evidenceRefs: [String(s.scipSymbol || s.symbolId)],
  }));

  const semanticEvidenceTier: SemanticEvidenceTier = overlayActive ? "scip_rust" : "absent";
  const sourceMode = args.rustScanMode === "build-scip" ? "build-scip" : "no-install";
  const trustedBuildModeUsed = args.rustScanMode === "build-scip" && overlayActive;

  const inputPaths = [toRepoPath(args.base)];
  if (overlayActive) inputPaths.push(toRepoPath(args.overlay));

  // ---- MERGE-ZERO HARD GUARD (semantic-merge-zero-rows-guard-v0) ----
  // A nonempty scip_rust index yielding 0 merged semantic rows is a contradiction, not honest degradation.
  // SKIP when shell-only degradation already owns the zero-rows outcome.
  if (!shellOnlyDegraded) {
    assertSemanticMergeNonZeroOrThrow({
      overlayDir: args.overlay,
      stack: "rust",
      mergedSemanticRows: overlayActive ? overlaySymbols.length : 0,
    });
  }

  const mergeOptions: MergeOptions = {
    language: "rust",
    stack: "rust",
    syntaxEvidenceTier: "rust_lexical",
    semanticEvidenceTier,
    sourceMode,
    trustedBuildModeUsed,
    inputPaths,
    evidenceRefs: [],
    generatedAt: args.generatedAt,
  };

  const merged = mergeSubstrateRows(baseRows, scipRows, mergeOptions);
  // Override the frozen caveats with Rust-specific required caveats (superset; keeps contract caveats).
  merged.summary.caveats = Array.from(new Set([...RUST_MERGED_CAVEATS, ...merged.summary.caveats]));

  // ---- Write Pass 1 contract artifacts ----
  fs.mkdirSync(args.out, { recursive: true });
  writeJson(path.join(args.out, "merged_substrate_summary.json"), merged.summary);
  writeNdjson(path.join(args.out, "merged_substrate_rows.ndjson"), merged.rows);

  // ---- Build consumer-compat union view (no row dropped) ----
  // Files: union by fileId (lexical inventory + any scip-only files).
  const fileById = new Map<string, Json>();
  for (const f of baseFiles) fileById.set(String(f.fileId), f);
  for (const f of overlayFiles) if (!fileById.has(String(f.fileId))) fileById.set(String(f.fileId), f);
  const compatFiles = [...fileById.values()];

  // Symbols: full union, THEN the Rust body-range authority pass (Rust Caller Body-Range Attribution v0):
  // structural brace-matched function bodies become the containment range, deduped to ONE callable per
  // function (scip identity preferred over lexical), so call sites inside bodies attribute to their
  // enclosing function instead of stranding at caller_gap. scip owns identity; structural scan owns extent.
  const compatSymbolsRaw = [...baseSymbols, ...overlaySymbols];
  const repoRootAbs = args.repo ? (path.isAbsolute(args.repo) ? args.repo : path.join(ROOT, args.repo)) : "";
  const readRustSource = (rel: string): string | null => {
    if (!repoRootAbs) return null;
    try { return fs.readFileSync(path.join(repoRootAbs, rel), "utf8"); } catch { return null; }
  };
  const bodyAuthority = rustBodyRangeAuthority(compatSymbolsRaw, readRustSource);
  const compatSymbols = bodyAuthority.symbols;
  // References/calls/imports/assignments/unknowns: union of whatever each tier emitted.
  const compatReferences = [...baseReferences, ...overlayReferences];
  const compatRelationships = overlayActive ? overlayRelationships : baseRelationships;
  const compatCalls = [...baseCalls];
  const compatImports = [...baseImports];
  const compatAssignments = [...baseAssignments];
  const compatUnknowns = [...baseUnknowns, ...overlayUnknowns];

  writeNdjson(path.join(args.out, "language_files.ndjson"), compatFiles);
  writeNdjson(path.join(args.out, "language_symbols.ndjson"), compatSymbols);
  writeNdjson(path.join(args.out, "language_relationships.ndjson"), compatRelationships);
  writeNdjson(path.join(args.out, "language_references.ndjson"), compatReferences);
  writeNdjson(path.join(args.out, "language_calls.ndjson"), compatCalls);
  writeNdjson(path.join(args.out, "language_imports.ndjson"), compatImports);
  writeNdjson(path.join(args.out, "language_assignments.ndjson"), compatAssignments);
  writeNdjson(path.join(args.out, "language_unknowns.ndjson"), compatUnknowns);

  // Copy index.scip into the active merged path so the scip_rust validator finds it at the
  // single active path (build-scip only).
  if (overlayActive) {
    const overlayIndex = path.join(args.overlay, "index.scip");
    if (fs.existsSync(overlayIndex)) fs.copyFileSync(overlayIndex, path.join(args.out, "index.scip"));
  }

  // ---- Consumer-compat legacy-shaped summary (SUPERSET of legacy flat Rust summary fields) ----
  const compatTier = overlayActive ? "scip_rust" : (baseSummary?.substrateEvidenceTier || "lexical_only");
  const tierSource = overlayActive ? overlaySummary! : (baseSummary || {});
  const compatSummary: Json = {
    schemaVersion: "akasha.language_substrate_summary.v0",
    targetId: baseSummary?.targetId ?? path.basename(args.repo || args.out),
    adapterIds: Array.from(new Set([
      ...(Array.isArray(baseSummary?.adapterIds) ? baseSummary!.adapterIds : ["rust-lexical-substrate-v0"]),
      ...(overlayActive ? ["rust-scip-substrate-v0"] : []),
    ])),
    languages: ["rust"],
    counts: {
      files: compatFiles.length,
      imports: compatImports.length,
      symbols: compatSymbols.length,
      relationships: compatRelationships.length,
      references: compatReferences.length,
      calls: compatCalls.length,
      assignments: compatAssignments.length,
      unknowns: compatUnknowns.length,
    },
    resolutionCounts: countResolutionStates([...compatImports, ...compatReferences, ...compatCalls, ...compatAssignments]),
    rustScanMode: args.rustScanMode,
    networkAllowed: Boolean(tierSource.networkAllowed),
    installMode: tierSource.installMode ?? (overlayActive ? "explicit" : "none"),
    buildExecutionAllowed: overlayActive ? true : Boolean(baseSummary?.buildExecutionAllowed),
    cargoFetchRan: Boolean(baseSummary?.cargoFetchRan),
    cargoCheckRan: Boolean(baseSummary?.cargoCheckRan),
    rustAnalyzerScipRan: overlayActive ? Boolean(overlaySummary?.rustAnalyzerScipRan ?? true) : false,
    rustScipIndexGenerated: overlayActive ? Boolean(overlaySummary?.rustScipIndexGenerated ?? true) : false,
    substrateEvidenceTier: compatTier,
    semanticRelationshipBoundary: compatRelationships.length === 0 ? "semantic_relationships_absent" : null,
    ...(overlayActive ? { indexPath: toRepoPath(path.join(args.out, "index.scip")) } : {}),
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
    rustCallerBodyRangeAuthority: bodyAuthority.stats,
    ...(shellOnlyDegraded
      ? {
          blockedReason: SEMANTIC_INDEX_SHELL_ONLY_REASON,
          semanticDegradation: {
            code: SEMANTIC_INDEX_SHELL_ONLY_REASON, note: shellOnlyAssessment?.note,
            baseSourceFiles: shellOnlyAssessment?.baseSourceFiles, scipSourceFiles: shellOnlyAssessment?.scipSourceFiles,
            packageSubtreeFiles: shellOnlyAssessment?.packageSubtreeFiles, intersectionFiles: shellOnlyAssessment?.intersectionFiles,
          },
        }
      : (baseSummary?.blockedReason ? { blockedReason: baseSummary.blockedReason } : {})),
    diagnostics: [
      `mergedRows=${merged.summary.counts.mergedRows}`,
      `unmatchedSyntax=${merged.summary.counts.unmatchedSyntax}`,
      `unmatchedScip=${merged.summary.counts.unmatchedScip}`,
      ...merged.diagnostics,
    ],
    caveats: RUST_MERGED_CAVEATS,
    canPresentAsCompleteGraph: false,
  };
  writeJson(path.join(args.out, "language_substrate_summary.json"), compatSummary);

  writeJson(path.join(args.out, "akasha-language-substrate-provenance.v0.json"), {
    schemaVersion: "akasha.language_substrate_provenance.v0",
    adapterId: "rust-merged-substrate-v0",
    sourceRepo: toRepoPath(args.repo || ""),
    rustScanMode: args.rustScanMode,
    syntaxEvidenceTier: "rust_lexical",
    semanticEvidenceTier,
    substrateEvidenceTier: compatTier,
    baseInputPath: toRepoPath(args.base),
    ...(overlayActive ? { scipOverlayInputPath: toRepoPath(args.overlay) } : {}),
    activeLanguageSubstratePath: toRepoPath(args.out),
    enrichmentIsAdditive: true,
    scipOverwroteLexical: false,
    caveats: RUST_MERGED_CAVEATS,
  });

  console.log(JSON.stringify({
    verdict: overlayActive ? "RUST_MERGED_SUBSTRATE_EMITTED_WITH_SCIP_OVERLAY" : "RUST_MERGED_SUBSTRATE_EMITTED_LEXICAL_ONLY",
    out: toRepoPath(args.out),
    substrateEvidenceTier: compatTier,
    semanticEvidenceTier,
    counts: merged.summary.counts,
    scipOverwroteLexical: false,
  }, null, 2));
}

main();
