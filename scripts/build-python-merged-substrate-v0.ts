// Python Merged Substrate Builder v0 — Pass 3.
//
// Migrates Python to the frozen Pass 1 merged-substrate contract, mirroring Rust Pass 2 and
// splitting the previous IN-PLACE scip_python enrichment into separate directories:
//
//   base/v1        : python_ast observation (always)                     [input, pristine]
//   scip-overlay/v1: scip_python enriched substrate (build-scip)         [input, optional]
//   merged/v1      : canonical Python consumer contract                  [output, THIS builder]
//
// The overlay is produced UPSTREAM by running the UNCHANGED enrichment binary
// (build-python-scip-substrate-enrichment-v0-1.ts) on a COPY of base/v1, so base/v1 is never
// mutated and the exact-5-tuple + local-symbol-map resolution semantics are reproduced bit-for-bit.
//
// PRODUCT PRINCIPLE: Python AST owns OBSERVATION. scip_python owns semantic PROOF (reference/
// call identity). merged/v1 owns the Python CONSUMER CONTRACT. Enrichment is additive: SCIP
// overlays proof onto surviving AST rows and never erases them; missing SCIP is never absence.
//
// merged/v1 contains BOTH:
//   - Pass 1 contract artifacts: merged_substrate_summary.json + merged_substrate_rows.ndjson
//   - consumer-compat view (language_*.ndjson + language_substrate_summary.json + index.scip):
//     the enriched substrate (build-scip) or pristine AST (default), so existing Python consumers
//     (render-pack, repo-scan/target validators, and the Django/SQLAlchemy ORM dispatch, which
//     reads scip_python provenance row ids) see byte-identical resolution at the single active path.
//
// CLAIM SAFETY: static evidence only; missing SCIP is not absence; scip_python proves semantic/
// code-context identity only (NOT Django/SQLAlchemy table targets, NOT runtime, NOT safe-edit,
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
  type ResolutionState,
} from "./merged-substrate-contract-v0";

type Json = Record<string, any>;

const ROOT = process.cwd();

const REQUIRED_SUBSTRATE_CAVEAT =
  "Language substrate is static evidence only. It is not runtime lineage, safe-edit proof, or a complete dependency graph.";

const PYTHON_MERGED_CAVEATS = [
  REQUIRED_SUBSTRATE_CAVEAT,
  "Python AST is syntactic observation only.",
  "Python AST is not complete-graph proof.",
  "Python build-scip mode is an explicit trusted mode (scip-python runs inside the Linux sandbox).",
  "scip_python proves semantic / code-context identity only (reference and call resolution to a local symbol).",
  "scip_python does NOT prove Django/SQLAlchemy table targets; ORM table evidence stays structural.",
  "Missing scip_python does not imply absence. Unmatched AST rows survive as unmatched_syntax; unmatched SCIP rows survive as unmatched_scip.",
  "Unknown means not determined from available accepted artifacts.",
  "canPresentAsCompleteGraph is false. No complete-graph, all-references, runtime-lineage, safe-edit, security, or unused-code claim.",
];

const LANGUAGE_FILES = [
  "language_files.ndjson",
  "language_imports.ndjson",
  "language_symbols.ndjson",
  "language_relationships.ndjson",
  "language_references.ndjson",
  "language_calls.ndjson",
  "language_assignments.ndjson",
  "language_unknowns.ndjson",
];

interface Args {
  base: string;
  overlay: string;
  out: string;
  repo: string;
  pythonScanMode: string;
  generatedAt: string;
}

function parseArgs(): Args {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const out: Args = { base: "", overlay: "", out: "", repo: "", pythonScanMode: "ast", generatedAt: new Date().toISOString() };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--base") out.base = argv[++i] || "";
    else if (a === "--overlay") out.overlay = argv[++i] || "";
    else if (a === "--out") out.out = argv[++i] || "";
    else if (a === "--repo") out.repo = argv[++i] || "";
    else if (a === "--python-scan-mode") out.pythonScanMode = argv[++i] || "ast";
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
  try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return fallback; }
}
// Streamed read+write avoids V8 max-string overflow on large Python merged substrates.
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
function copyFileInto(srcDir: string, dstDir: string, name: string): void {
  const src = path.join(srcDir, name);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dstDir, name));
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

// Map an AST reference/call row to a base syntax row.
function toBaseRow(row: Json, idKey: string, nameKey: string, kindKey: string): BaseSyntaxRow {
  const rs = typeof row.resolutionState === "string" ? row.resolutionState as ResolutionState : undefined;
  return {
    rowId: String(row[idKey]),
    file: String(row.path || ""),
    range: asRange(row.sourceLocation),
    kind: row[kindKey] != null ? String(row[kindKey]) : null,
    observedName: row[nameKey] != null ? String(row[nameKey]) : null,
    source: "ast",
    resolutionState: rs,
    evidenceRefs: [String(row[idKey])],
  };
}

// Map an ENRICHED overlay reference/call row that carries provenance.scip to a scip semantic row.
// Only rows where SCIP matched the exact 5-tuple carry provenance.scip; those reproduce the
// in-place enrichment's semantic overlay. resolvedSymbolId is the LOCAL symbol id the enrichment
// recorded (never fabricated here).
function toScipRow(row: Json, idKey: string, nameKey: string, kindKey: string): ScipSemanticRow | null {
  const scip = row.provenance && row.provenance.scip;
  if (!scip) return null;
  const rs = typeof row.resolutionState === "string" ? row.resolutionState as ResolutionState : "external";
  return {
    rowId: String(row[idKey]),
    file: String(row.path || ""),
    range: asRange(row.sourceLocation),
    kind: row[kindKey] != null ? String(row[kindKey]) : null,
    observedName: row[nameKey] != null ? String(row[nameKey]) : null,
    source: "scip_python",
    // resolutionState mirrors the enriched row exactly: "resolved" iff exact-5-tuple match AND the
    // SCIP symbol mapped to a local substrate symbol; otherwise the enriched row kept its prior state.
    resolutionState: rs,
    resolvedSymbolId: row.resolvedSymbolId != null ? String(row.resolvedSymbolId) : null,
    // scip_python in this model proves reference/call identity, not enclosing-symbol containment,
    // so no enclosingSymbolId is asserted (codeContextSubstrateBacked stays false — honest).
    enclosingSymbolId: null,
    evidenceRefs: [String(scip.symbol || row[idKey])],
  };
}

function main(): void {
  const args = parseArgs();

  const baseSummary = readJson(path.join(args.base, "language_substrate_summary.json"));

  const overlaySummaryPath = args.overlay ? path.join(args.overlay, "language_substrate_summary.json") : "";
  const overlaySummary = overlaySummaryPath ? readJson(overlaySummaryPath) : null;
  let overlayActive = Boolean(overlaySummary && overlaySummary.substrateEvidenceTier === "scip_python");
  // ---- DEGENERATE-INDEX (SHELL-ONLY) HONESTY GUARD (degenerate-index-guard-v0) ----
  // A scip overlay that indexed only the root shell/config layer while the base proves first-party source under real
  // package subtrees is structurally incomplete — it must NOT be served as precise. Structural (file-set
  // intersection), not a ratio. Only assessed when the overlay is a candidate semantic tier (overlayActive).
  let shellOnlyDegraded = false;
  let shellOnlyAssessment: ReturnType<typeof assessSemanticIndexDirs> | null = null;
  if (overlayActive) {
    shellOnlyAssessment = assessSemanticIndexDirs(args.base, args.overlay, args.repo);
    if (shellOnlyAssessment.shellOnly) {
      overlayActive = false;         // degrade loudly to base/python_ast tier; do not serve scip_python as precise
      shellOnlyDegraded = true;
    }
  }
  // The "consumer view" of references/calls is the enriched overlay when build-scip succeeded, else the
  // pristine AST. This is byte-identical to what the old in-place enrichment exposed.
  const consumerSrc = overlayActive ? args.overlay : args.base;
  const sourceSummary = overlayActive ? overlaySummary! : (baseSummary || {});
  const semanticEvidenceTier: SemanticEvidenceTier = overlayActive ? "scip_python" : "absent";
  const sourceMode = args.pythonScanMode === "build-scip" || args.pythonScanMode === "semantic" ? args.pythonScanMode : "ast";
  const trustedBuildModeUsed = args.pythonScanMode === "build-scip" && overlayActive;
  const compatTier = overlayActive ? "scip_python" : "python_ast";

  // ---- MERGE-ZERO HARD GUARD (semantic-merge-zero-rows-guard-v0) ----
  // A nonempty scip index that yields ZERO merged semantic rows is a contradiction, not honest degradation.
  // When overlayActive is false the merge contributes 0 semantic rows; if the overlay's semantic index actually
  // has reference occurrences, hard-fail (typed) rather than silently serve tier=absent. Genuine absence
  // (no/empty/blocked index) leaves indexRefCount=0 and does NOT fire. SKIP when shell-only degradation already
  // owns the zero-rows outcome (a shell index is not the "healthy index, merge dropped rows" contradiction).
  if (!shellOnlyDegraded) {
    assertSemanticMergeNonZeroOrThrow({
      overlayDir: args.overlay,
      stack: "python",
      mergedSemanticRows: overlayActive ? (Number((overlaySummary as any)?.counts?.references) || 1) : 0,
    });
  }

  // ---- SCALE GATE (Python SCIP-Overlay Direct-Consumer + Partial-Merged Delivery v0) ----
  // The Pass-1 merged CONTRACT (mergeSubstrateRows) materializes + double-sorts the FULL reference+call row
  // set; on a large repo (sympy ~3.7M rows) it OOMs/stalls. But the CONSUMER VIEW (the language_* files the
  // calls-build + change_criterion_context loaders read) is just the enriched overlay copy and is cheap.
  // So: ALWAYS write the consumer view first; build the heavy Pass-1 contract ONLY when the reference+call
  // row count is under a deterministic threshold. Above it, SKIP the contract and mark the consumer view
  // EXPLICITLY PARTIAL — never fabricated rows, never a complete-graph claim.
  const passRowCount = (Number(sourceSummary?.counts?.references) || 0) + (Number(sourceSummary?.counts?.calls) || 0);
  const envMax = Number(process.env.AKASHA_PYTHON_MERGED_CONTRACT_MAX_ROWS);
  const MAX_CONTRACT_ROWS = Number.isFinite(envMax) && envMax > 0 ? envMax : 1_000_000;
  const buildContract = passRowCount <= MAX_CONTRACT_ROWS;

  // Callable-scope contract: the consumer view retains every proven base callable, including lambdas.
  // Shared postpasses can therefore apply one nearest-enclosing-callable rule without a stack-specific
  // side channel. The rows remain explicitly anonymous/synthetic and never claim a fabricated source name.
  // ---- 1) CONSUMER VIEW FIRST (cheap raw file copies) ----
  fs.mkdirSync(args.out, { recursive: true });
  for (const name of LANGUAGE_FILES) {
    copyFileInto(consumerSrc, args.out, name);
  }
  if (overlayActive) {
    copyFileInto(args.overlay, args.out, "index.scip");
    copyFileInto(args.overlay, args.out, "akasha-language-substrate-provenance.v0.json");
  }

  // ---- 2) Pass-1 merged CONTRACT (only under the scale threshold; otherwise skipped, never fabricated) ----
  let merged: { summary: any; rows: Json[]; diagnostics: string[] } | null = null;
  if (buildContract) {
    const baseReferences = readNdjson(path.join(args.base, "language_references.ndjson"));
    const baseCalls = readNdjson(path.join(args.base, "language_calls.ndjson"));
    const enrichedReferences = readNdjson(path.join(consumerSrc, "language_references.ndjson"));
    const enrichedCalls = readNdjson(path.join(consumerSrc, "language_calls.ndjson"));
    const baseRows: BaseSyntaxRow[] = [
      ...baseReferences.map((r) => toBaseRow(r, "referenceId", "referenceText", "referenceKind")),
      ...baseCalls.map((r) => toBaseRow(r, "callId", "calleeText", "callKind")),
    ];
    const scipRows: ScipSemanticRow[] = overlayActive
      ? [
          ...enrichedReferences.map((r) => toScipRow(r, "referenceId", "referenceText", "referenceKind")),
          ...enrichedCalls.map((r) => toScipRow(r, "callId", "calleeText", "callKind")),
        ].filter((r): r is ScipSemanticRow => r !== null)
      : [];
    const mergeOptions: MergeOptions = {
      language: "python", stack: "python", syntaxEvidenceTier: "python_ast", semanticEvidenceTier,
      sourceMode, trustedBuildModeUsed,
      inputPaths: overlayActive ? [toRepoPath(args.base), toRepoPath(args.overlay)] : [toRepoPath(args.base)],
      evidenceRefs: [], generatedAt: args.generatedAt,
    };
    merged = mergeSubstrateRows(baseRows, scipRows, mergeOptions);
    merged.summary.caveats = Array.from(new Set([...PYTHON_MERGED_CAVEATS, ...merged.summary.caveats]));
    writeJson(path.join(args.out, "merged_substrate_summary.json"), merged.summary);
    writeNdjson(path.join(args.out, "merged_substrate_rows.ndjson"), merged.rows);
  }

  // ---- 3) consumer-compat summary counts ----
  // symbols are small (~tens of thousands); references/calls are the killers, so when the contract is skipped
  // we take their counts from the overlay summary (the consumer files are a copy of it) instead of
  // re-materializing millions of rows.
  const mergedSymbols = readNdjson(path.join(args.out, "language_symbols.ndjson"));
  const overlaySymbols = readNdjson(path.join(consumerSrc, "language_symbols.ndjson"));
  let counts: Json; let resolutionCounts: Json;
  if (buildContract) {
    const compatFiles = readNdjson(path.join(args.out, "language_files.ndjson"));
    const compatImports = readNdjson(path.join(args.out, "language_imports.ndjson"));
    const compatReferences = readNdjson(path.join(args.out, "language_references.ndjson"));
    const compatCalls = readNdjson(path.join(args.out, "language_calls.ndjson"));
    const compatAssignments = readNdjson(path.join(args.out, "language_assignments.ndjson"));
    const compatUnknowns = readNdjson(path.join(args.out, "language_unknowns.ndjson"));
    counts = { files: compatFiles.length, imports: compatImports.length, symbols: mergedSymbols.length, references: compatReferences.length, calls: compatCalls.length, assignments: compatAssignments.length, unknowns: compatUnknowns.length };
    resolutionCounts = countResolutionStates([...compatImports, ...compatReferences, ...compatCalls, ...compatAssignments]);
  } else {
    const sc = sourceSummary?.counts || {};
    counts = { files: Number(sc.files) || 0, imports: Number(sc.imports) || 0, symbols: mergedSymbols.length, references: Number(sc.references) || 0, calls: Number(sc.calls) || 0, assignments: Number(sc.assignments) || 0, unknowns: Number(sc.unknowns) || 0 };
    resolutionCounts = sourceSummary?.resolutionCounts || { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 0 };
  }

  const mergedContractStatus = buildContract ? "ready" : "skipped_at_scale";
  const partialNotClaimed = buildContract ? [] : [
    `Full Pass-1 merged substrate contract was SKIPPED at scale (${passRowCount} reference+call rows > ${MAX_CONTRACT_ROWS} threshold).`,
    "Consumer view (language_* files) is backed by the enriched scip-overlay/v1.",
    "Usable for bounded file/symbol context (callers/callees/importers/references) but NOT a complete-graph claim.",
  ];

  // ---- Consumer-compat summary (SUPERSET of legacy flat Python summary fields) ----
  const compatSummary: Json = {
    ...(sourceSummary || {}),
    schemaVersion: "akasha.language_substrate_summary.v0",
    languages: ["python"],
    counts, resolutionCounts,
    substrateEvidenceTier: compatTier,
    ...(shellOnlyDegraded ? {
      blockedReason: SEMANTIC_INDEX_SHELL_ONLY_REASON,
      semanticDegradation: {
        code: SEMANTIC_INDEX_SHELL_ONLY_REASON,
        note: shellOnlyAssessment?.note,
        baseSourceFiles: shellOnlyAssessment?.baseSourceFiles,
        scipSourceFiles: shellOnlyAssessment?.scipSourceFiles,
        packageSubtreeFiles: shellOnlyAssessment?.packageSubtreeFiles,
        intersectionFiles: shellOnlyAssessment?.intersectionFiles,
      },
    } : {}),
    pythonScanMode: args.pythonScanMode,
    ...(overlayActive ? { indexPath: toRepoPath(path.join(args.out, "index.scip")) } : {}),
    activeLanguageSubstratePath: toRepoPath(args.out),
    activeSubstrateKind: "merged_v1",
    // Delivery flags: the consumer view is always written; the Pass-1 contract may be skipped at scale.
    consumerViewReady: true,
    mergedContract: mergedContractStatus,
    mergedContractReady: buildContract,
    mergedContractDetail: (buildContract && merged) ? {
      schemaVersion: merged.summary.schemaVersion,
      syntaxEvidenceTier: merged.summary.syntaxEvidenceTier,
      semanticEvidenceTier: merged.summary.semanticEvidenceTier,
      summary: "merged_substrate_summary.json",
      rows: "merged_substrate_rows.ndjson",
      counts: merged.summary.counts,
    } : null,
    baseInputPath: toRepoPath(args.base),
    ...(overlayActive ? { scipOverlayInputPath: toRepoPath(args.overlay) } : {}),
    diagnostics: [
      `passRowCount=${passRowCount}`, `maxContractRows=${MAX_CONTRACT_ROWS}`, `mergedContract=${mergedContractStatus}`,
      ...(merged ? [`mergedRows=${merged.summary.counts.mergedRows}`, `unmatchedSyntax=${merged.summary.counts.unmatchedSyntax}`, `unmatchedScip=${merged.summary.counts.unmatchedScip}`, `scipSemanticResolved=${merged.summary.counts.resolved}`, ...merged.diagnostics] : []),
    ],
    notClaimed: partialNotClaimed,
    caveats: Array.from(new Set([...PYTHON_MERGED_CAVEATS, ...partialNotClaimed])),
    canPresentAsCompleteGraph: false,
  };
  writeJson(path.join(args.out, "language_substrate_summary.json"), compatSummary);

  writeJson(path.join(args.out, "akasha-python-merged-provenance.v0.json"), {
    schemaVersion: "akasha.language_substrate_provenance.v0",
    adapterId: "python-merged-substrate-v0",
    sourceRepo: toRepoPath(args.repo || ""),
    pythonScanMode: args.pythonScanMode,
    syntaxEvidenceTier: "python_ast",
    semanticEvidenceTier,
    substrateEvidenceTier: compatTier,
    baseInputPath: toRepoPath(args.base),
    ...(overlayActive ? { scipOverlayInputPath: toRepoPath(args.overlay) } : {}),
    activeLanguageSubstratePath: toRepoPath(args.out),
    enrichmentIsAdditive: true,
    scipMutatedBaseInPlace: false,
    consumerViewReady: true,
    mergedContract: mergedContractStatus,
    mergedContractReady: buildContract,
    scipSymbolSurvival: { overlaySymbolCount: overlaySymbols.length, mergedSymbolCount: mergedSymbols.length },
    caveats: Array.from(new Set([...PYTHON_MERGED_CAVEATS, ...partialNotClaimed])),
  });

  console.log(JSON.stringify({
    verdict: !buildContract ? "PYTHON_MERGED_CONSUMER_VIEW_EMITTED_CONTRACT_SKIPPED_AT_SCALE"
      : overlayActive ? "PYTHON_MERGED_SUBSTRATE_EMITTED_WITH_SCIP_OVERLAY" : "PYTHON_MERGED_SUBSTRATE_EMITTED_AST_ONLY",
    out: toRepoPath(args.out),
    substrateEvidenceTier: compatTier,
    semanticEvidenceTier,
    consumerViewReady: true,
    mergedContract: mergedContractStatus,
    mergedContractReady: buildContract,
    counts,
    consumerCompatResolved: (compatSummary.resolutionCounts as Json).resolved,
    passRowCount, maxContractRows: MAX_CONTRACT_ROWS,
    scipMutatedBaseInPlace: false,
    symbolSurvival: overlaySymbols.length === mergedSymbols.length,
  }, null, 2));
}

main();
