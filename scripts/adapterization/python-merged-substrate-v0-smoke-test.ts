// Integration test for the Python merged substrate migration (Pass 3).
//
// Builds synthetic Python AST base/v1 + scip_python enriched scip-overlay/v1 fixtures (the overlay
// mimics exactly what the in-place enrichment binary produces), runs build-python-merged-substrate-v0.ts
// in both ast and build-scip shapes, and asserts the frozen merged behavior + the Python-specific
// exact-5-tuple resolution-preservation, anchor, and SCIP-symbol-survival gates. Deterministic; no scan.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveActiveSubstratePath, type StackCutoverState } from "../merged-substrate-contract-v0";

const ROOT = process.cwd();
const TMP = path.join(ROOT, ".tmp", "python-merged-test");

function assert(c: boolean, m: string): void { if (!c) throw new Error(`ASSERT FAILED: ${m}`); }
function writeJson(fp: string, v: unknown): void { fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, `${JSON.stringify(v, null, 2)}\n`, "utf8"); }
function writeNdjson(fp: string, rows: any[]): void { fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, rows.length ? `${rows.map((r) => JSON.stringify(r)).join("\n")}\n` : "", "utf8"); }
function readJson(fp: string): any { return JSON.parse(fs.readFileSync(fp, "utf8")); }
function readNdjson(fp: string): any[] { if (!fs.existsSync(fp)) return []; const t = fs.readFileSync(fp, "utf8").trim(); return t ? t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []; }

const REQUIRED_CAVEAT = "Language substrate is static evidence only. It is not runtime lineage, safe-edit proof, or a complete dependency graph.";

const SYMBOLS = [
  { schemaVersion: "akasha.language_symbol.v0", symbolId: "py-symbol:app.py:function:foo:1:1", path: "app.py", symbolName: "foo", symbolKind: "function", sourceLocation: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 8 } },
  { schemaVersion: "akasha.language_symbol.v0", symbolId: "py-symbol:app.py:function:bar:2:1", path: "app.py", symbolName: "bar", symbolKind: "function", sourceLocation: { startLine: 2, startColumn: 1, endLine: 2, endColumn: 8 } },
];

// base/v1 references: R1 unresolved (will be scip-resolved), R2 AST-resolved (no scip), R3 unresolved (scip-matched but unmapped).
const BASE_REFS = [
  { schemaVersion: "akasha.language_reference.v0", referenceId: "py-ref:app.py:foo:3:5", path: "app.py", referenceText: "foo", referenceKind: "identifier", resolutionState: "unresolved", sourceLocation: { startLine: 3, startColumn: 5, endLine: 3, endColumn: 8 }, provenance: { adapterId: "python-ast" } },
  { schemaVersion: "akasha.language_reference.v0", referenceId: "py-ref:app.py:bar:4:5", path: "app.py", referenceText: "bar", referenceKind: "identifier", resolutionState: "resolved", resolvedSymbolId: "py-symbol:app.py:function:bar:2:1", sourceLocation: { startLine: 4, startColumn: 5, endLine: 4, endColumn: 8 }, provenance: { adapterId: "python-ast" } },
  { schemaVersion: "akasha.language_reference.v0", referenceId: "py-ref:app.py:baz:5:5", path: "app.py", referenceText: "baz", referenceKind: "identifier", resolutionState: "unresolved", sourceLocation: { startLine: 5, startColumn: 5, endLine: 5, endColumn: 8 }, provenance: { adapterId: "python-ast" } },
];

// overlay/v1 ENRICHED references = exactly what the in-place enrichment produces on base:
//   R1 upgraded to resolved + provenance.scip; R2 unchanged (no scip 5-tuple match);
//   R3 matched-but-unmapped -> provenance.scip only, stays unresolved;
//   R_extra: a scip occurrence with no base row -> demonstrates unmatched_scip survival.
const OVERLAY_REFS = [
  { ...BASE_REFS[0], resolutionState: "resolved", resolvedSymbolId: "py-symbol:app.py:function:foo:1:1", provenance: { adapterId: "python-ast", scip: { symbol: "scip python . . app/foo().", documentPath: "app.py", symbolRoles: 0, occurrenceStartLine: 3, occurrenceStartColumn: 5, occurrenceEndLine: 3, occurrenceEndColumn: 8, enrichmentSchemaVersion: "akasha.scip_python_enrichment.v0_1" } } },
  { ...BASE_REFS[1] },
  { ...BASE_REFS[2], provenance: { adapterId: "python-ast", scip: { symbol: "scip python . . external/baz().", documentPath: "app.py", symbolRoles: 0, occurrenceStartLine: 5, occurrenceStartColumn: 5, occurrenceEndLine: 5, occurrenceEndColumn: 8, enrichmentSchemaVersion: "akasha.scip_python_enrichment.v0_1" } } },
  { schemaVersion: "akasha.language_reference.v0", referenceId: "py-ref:app.py:qux:9:1", path: "app.py", referenceText: "qux", referenceKind: "identifier", resolutionState: "external", sourceLocation: { startLine: 9, startColumn: 1, endLine: 9, endColumn: 4 }, provenance: { adapterId: "python-ast", scip: { symbol: "scip python . . pkg/qux().", documentPath: "app.py", symbolRoles: 0, occurrenceStartLine: 9, occurrenceStartColumn: 1, occurrenceEndLine: 9, occurrenceEndColumn: 4, enrichmentSchemaVersion: "akasha.scip_python_enrichment.v0_1" } } },
];

function writeBase(dir: string): void {
  writeJson(path.join(dir, "language_substrate_summary.json"), {
    schemaVersion: "akasha.language_substrate_summary.v0", targetId: "python-fixture", adapterIds: ["python-ast"], languages: ["python"],
    counts: { files: 1, imports: 0, symbols: 2, references: 3, calls: 0, assignments: 0, unknowns: 0 },
    resolutionCounts: { resolved: 1, unresolved: 2, ambiguous: 0, external: 0, unknown: 0 },
    caveats: [REQUIRED_CAVEAT], canPresentAsCompleteGraph: false,
  });
  writeNdjson(path.join(dir, "language_files.ndjson"), [{ schemaVersion: "akasha.language_file.v0", fileId: "py-file:app.py", path: "app.py", language: "python", parserKind: "python_ast", parseStatus: "parsed", sourceKind: "source" }]);
  writeNdjson(path.join(dir, "language_symbols.ndjson"), SYMBOLS);
  writeNdjson(path.join(dir, "language_references.ndjson"), BASE_REFS);
  for (const f of ["language_calls", "language_imports", "language_assignments", "language_unknowns"]) writeNdjson(path.join(dir, `${f}.ndjson`), []);
}
function writeOverlay(dir: string): void {
  writeJson(path.join(dir, "language_substrate_summary.json"), {
    schemaVersion: "akasha.language_substrate_summary.v0", targetId: "python-fixture", adapterIds: ["python-ast", "scip-python"], languages: ["python"],
    counts: { files: 1, imports: 0, symbols: 2, references: 4, calls: 0, assignments: 0, unknowns: 0 },
    resolutionCounts: { resolved: 2, unresolved: 1, ambiguous: 0, external: 1, unknown: 0 },
    substrateEvidenceTier: "scip_python", pythonScanMode: "build-scip", indexGenerated: true,
    caveats: [REQUIRED_CAVEAT], canPresentAsCompleteGraph: false,
  });
  writeNdjson(path.join(dir, "language_files.ndjson"), [{ schemaVersion: "akasha.language_file.v0", fileId: "py-file:app.py", path: "app.py", language: "python", parserKind: "python_ast", parseStatus: "parsed", sourceKind: "source" }]);
  writeNdjson(path.join(dir, "language_symbols.ndjson"), SYMBOLS);
  writeNdjson(path.join(dir, "language_references.ndjson"), OVERLAY_REFS);
  for (const f of ["language_calls", "language_imports", "language_assignments", "language_unknowns"]) writeNdjson(path.join(dir, `${f}.ndjson`), []);
  fs.writeFileSync(path.join(dir, "index.scip"), Buffer.from([0x08, 0x01, 0x10, 0x02]));
  writeJson(path.join(dir, "akasha-language-substrate-provenance.v0.json"), { schemaVersion: "akasha.language_substrate_provenance.v0", source: "scip-python", counts: { substrateRowsScipResolved: 1 } });
}
function runMerge(base: string, overlay: string, out: string, mode: string): void {
  const res = spawnSync("node", ["--import", "tsx", path.join(ROOT, "scripts/build-python-merged-substrate-v0.ts"), "--", "--base", base, "--overlay", overlay, "--out", out, "--repo", base, "--python-scan-mode", mode, "--generated-at", "2026-01-01T00:00:00.000Z"], { cwd: ROOT, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`merge builder failed (${mode}): ${res.stderr || res.stdout}`);
}

fs.rmSync(TMP, { recursive: true, force: true });
const astBase = path.join(TMP, "ast", "base", "v1");
const astMerged = path.join(TMP, "ast", "merged", "v1");
const bsBase = path.join(TMP, "bs", "base", "v1");
const bsOverlay = path.join(TMP, "bs", "scip-overlay", "v1");
const bsMerged = path.join(TMP, "bs", "merged", "v1");

writeBase(astBase);
writeBase(bsBase);
writeOverlay(bsOverlay);

runMerge(astBase, "", astMerged, "ast");
runMerge(bsBase, bsOverlay, bsMerged, "build-scip");

const astMergedSummary = readJson(path.join(astMerged, "merged_substrate_summary.json"));
const astCompat = readJson(path.join(astMerged, "language_substrate_summary.json"));
const astRows = readNdjson(path.join(astMerged, "merged_substrate_rows.ndjson"));
const bsMergedSummary = readJson(path.join(bsMerged, "merged_substrate_summary.json"));
const bsCompat = readJson(path.join(bsMerged, "language_substrate_summary.json"));
const bsRows = readNdjson(path.join(bsMerged, "merged_substrate_rows.ndjson"));
const byMatch = (rows: any[], k: string) => rows.filter((r) => r.matchKind === k);

// 1. AST/default emits base/v1 + merged/v1.
assert(fs.existsSync(path.join(astBase, "language_symbols.ndjson")) && fs.existsSync(path.join(astMerged, "merged_substrate_rows.ndjson")), "1: ast base/v1 + merged/v1 exist");
// 2. AST/default merged rows syntax observed + semantic absent.
assert(astMergedSummary.semanticEvidenceTier === "absent" && astMergedSummary.syntaxEvidenceTier === "python_ast", "2: ast tiers");
assert(astRows.length === 3 && astRows.every((r) => r.syntax.observed === true && r.semantic.source === "absent"), "2: ast rows observed + semantic absent");
assert(astCompat.substrateEvidenceTier === "python_ast", "2: ast compat tier python_ast");
// 3. build-scip emits base/v1 + scip-overlay/v1 + merged/v1.
assert(fs.existsSync(path.join(bsOverlay, "index.scip")) && fs.existsSync(path.join(bsMerged, "merged_substrate_summary.json")), "3: build-scip dirs present");
assert(bsCompat.substrateEvidenceTier === "scip_python" && bsMergedSummary.semanticEvidenceTier === "scip_python", "3: build-scip tiers scip_python");
// 4. build-scip no longer mutates base in place (base R1 still unresolved).
const baseRefsAfter = readNdjson(path.join(bsBase, "language_references.ndjson"));
assert(baseRefsAfter.find((r) => r.referenceId === "py-ref:app.py:foo:3:5").resolutionState === "unresolved", "4: base R1 still unresolved (base not mutated)");
// 5. unmatched AST rows survive as unmatched_syntax (R2: AST-resolved, no scip).
const unmatchedSyntax = byMatch(bsRows, "unmatched_syntax");
assert(unmatchedSyntax.length === 1 && unmatchedSyntax[0].syntax.observedName === "bar", "5: R2 survives as unmatched_syntax");
assert(unmatchedSyntax[0].semantic.source === "absent", "5: unmatched_syntax semantic absent");
// 6. unmatched scip rows survive as unmatched_scip (R_extra qux).
const unmatchedScip = byMatch(bsRows, "unmatched_scip");
assert(unmatchedScip.length === 1 && unmatchedScip[0].semantic.source === "scip_python" && unmatchedScip[0].syntax.observed === false, "6: R_extra survives as unmatched_scip");
// 7/8/9. active path resolver + no fallback.
const migratedPy: StackCutoverState = { stack: "python", migratedToMerged: true, activeLanguageSubstratePath: "language-substrate/python/merged/v1", activeSubstrateKind: "merged_v1" };
assert(resolveActiveSubstratePath(migratedPy, true) === "language-substrate/python/merged/v1", "7: migrated Python resolves to merged/v1");
let threw = false; try { resolveActiveSubstratePath(migratedPy, false); } catch { threw = true; }
assert(threw, "8/9: migrated Python missing merged/v1 throws (no silent legacy fallback)");
// 10. dataEvidenceSubstrateBacked never true.
assert(bsRows.every((r) => r.dataEvidenceSubstrateBacked === false) && astRows.every((r) => r.dataEvidenceSubstrateBacked === false), "10: dataEvidenceSubstrateBacked false everywhere");
// 11. codeContextSubstrateBacked true only with proven enclosing symbol (Python asserts none -> all false).
assert(bsRows.every((r) => r.codeContextSubstrateBacked === false), "11: no Python merged row claims code-context backing without enclosing symbol");
// 12. canPresentAsCompleteGraph false everywhere.
assert(astMergedSummary.canPresentAsCompleteGraph === false && astCompat.canPresentAsCompleteGraph === false && bsMergedSummary.canPresentAsCompleteGraph === false && bsCompat.canPresentAsCompleteGraph === false, "12: complete-graph false everywhere");

// --- Python-specific: exact-5-tuple resolution preservation ---
// "old in-place enriched" == overlay enriched refs; "new" == merged consumer-compat refs.
const oldInPlace = OVERLAY_REFS;
const newConsumer = readNdjson(path.join(bsMerged, "language_references.ndjson"));
// 13/14. oldResolvedRows ⊆ newResolvedRows.
const oldResolved = oldInPlace.filter((r) => r.resolutionState === "resolved").map((r) => r.referenceId);
const newResolvedSet = new Set(newConsumer.filter((r) => r.resolutionState === "resolved").map((r) => r.referenceId));
assert(oldResolved.length === 2, "13: two legacy-resolved rows (R1 scip, R2 ast)");
assert(oldResolved.every((id) => newResolvedSet.has(id)), "14: oldResolvedRows ⊆ newResolvedRows");
// 15. resolvedSymbolId preserved for legacy-resolved rows.
for (const id of oldResolved) {
  const oldRow = oldInPlace.find((r) => r.referenceId === id);
  const newRow = newConsumer.find((r) => r.referenceId === id);
  assert(newRow && newRow.resolvedSymbolId === oldRow.resolvedSymbolId, `15: resolvedSymbolId preserved for ${id}`);
}
// 16. exact legacy match key (5-tuple) + provenance.scip preserved for the scip-resolved row R1.
const r1New = newConsumer.find((r) => r.referenceId === "py-ref:app.py:foo:3:5");
assert(JSON.stringify(r1New.sourceLocation) === JSON.stringify(OVERLAY_REFS[0].sourceLocation), "16: R1 5-tuple match key preserved");
assert(r1New.provenance?.scip?.symbol === OVERLAY_REFS[0].provenance.scip.symbol, "16: R1 SCIP provenance preserved");
assert(JSON.stringify(newConsumer) === JSON.stringify(oldInPlace), "16b: merged consumer references byte-identical to in-place enrichment output");
// 17. anchor gate: the row resolved BY SCIP (R1) is an exact_range_match in the merged contract.
const r1Contract = bsRows.find((r) => r.mergedId.includes("py-ref:app.py:foo:3:5"));
assert(r1Contract && r1Contract.matchKind === "exact_range_match" && r1Contract.semantic.resolutionState === "resolved", "17: scip-resolved R1 is exact_range_match + resolved");
// R3 (matched-but-unmapped) stays unresolved through merged contract.
const r3Contract = bsRows.find((r) => r.mergedId.includes("py-ref:app.py:baz:5:5"));
assert(r3Contract && r3Contract.matchKind === "exact_range_match" && r3Contract.semantic.resolutionState === "unresolved", "17b: matched-but-unmapped R3 stays unresolved (not promoted)");

// 18/19. SCIP symbol survival: overlay symbols == merged symbols, byte-identical.
const overlaySymbols = readNdjson(path.join(bsOverlay, "language_symbols.ndjson"));
const mergedSymbols = readNdjson(path.join(bsMerged, "language_symbols.ndjson"));
assert(overlaySymbols.length === mergedSymbols.length, "18: scip-overlay symbol count == merged symbol count");
assert(JSON.stringify(overlaySymbols) === JSON.stringify(mergedSymbols), "19: SCIP symbol set byte-identical between overlay and merged");
// 20. scip_python does not become DATA-table-target proof (no dataEvidence true + caveat present).
assert(bsCompat.caveats.some((c: string) => c.includes("does NOT prove Django/SQLAlchemy table targets")), "20: scip-not-table-target caveat present");
assert(bsRows.every((r) => r.dataEvidenceSubstrateBacked === false), "20: no DATA-table-target proof from merger");

fs.rmSync(TMP, { recursive: true, force: true });
console.log(JSON.stringify({
  verdict: "PYTHON_MERGED_SUBSTRATE_TESTS_PASSED",
  standardTests: 12,
  pythonSpecificTests: 8,
  buildScipMergedCounts: bsMergedSummary.counts,
  oldResolvedSubsetOfNew: true,
  scipSymbolSurvival: overlaySymbols.length === mergedSymbols.length,
}, null, 2));
