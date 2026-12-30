// Integration test for the Rust merged substrate migration (Pass 2).
//
// Builds synthetic lexical base/v1 + scip_rust scip-overlay/v1 fixtures, runs
// build-rust-merged-substrate-v0.ts in both no-install and build-scip shapes, and asserts the
// frozen merged behavior + active-path / anti-shadow rules. No real scan; fully deterministic.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  resolveActiveSubstratePath,
  type StackCutoverState,
} from "../merged-substrate-contract-v0";

const ROOT = process.cwd();
const TMP = path.join(ROOT, ".tmp", "rust-merged-test");

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

function writeJson(fp: string, value: unknown): void {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}
function writeNdjson(fp: string, rows: any[]): void {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, rows.length ? `${rows.map((r) => JSON.stringify(r)).join("\n")}\n` : "", "utf8");
}
function readJson(fp: string): any {
  return JSON.parse(fs.readFileSync(fp, "utf8"));
}
function readNdjson(fp: string): any[] {
  if (!fs.existsSync(fp)) return [];
  const t = fs.readFileSync(fp, "utf8").trim();
  return t ? t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [];
}

const REQUIRED_CAVEAT = "Language substrate is static evidence only. It is not runtime lineage, safe-edit proof, or a complete dependency graph.";

// ---- Fixtures -------------------------------------------------------------

function writeBase(baseDir: string): void {
  writeJson(path.join(baseDir, "language_substrate_summary.json"), {
    schemaVersion: "akasha.language_substrate_summary.v0",
    targetId: "rust-fixture",
    adapterIds: ["rust-lexical-substrate-v0"],
    languages: ["rust"],
    counts: { files: 1, imports: 0, symbols: 3, references: 0, calls: 0, assignments: 0, unknowns: 0 },
    resolutionCounts: { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 0 },
    rustScanMode: "no-install",
    networkAllowed: false,
    installMode: "none",
    buildExecutionAllowed: false,
    cargoFetchRan: false,
    cargoCheckRan: false,
    substrateEvidenceTier: "lexical_only",
    caveats: [REQUIRED_CAVEAT],
    canPresentAsCompleteGraph: false,
  });
  writeNdjson(path.join(baseDir, "language_files.ndjson"), [
    { schemaVersion: "akasha.language_file.v0", fileId: "rust-file:src/lib.rs", path: "src/lib.rs", language: "rust", parserKind: "rust_lexical", parseStatus: "parsed", sourceKind: "source" },
  ]);
  writeNdjson(path.join(baseDir, "language_symbols.ndjson"), [
    { schemaVersion: "akasha.language_symbol.v0", symbolId: "rust-symbol:src/lib.rs:struct:Foo:1:1", path: "src/lib.rs", symbolName: "Foo", symbolKind: "struct", sourceLocation: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 15 } },
    { schemaVersion: "akasha.language_symbol.v0", symbolId: "rust-symbol:src/lib.rs:fn:alpha:3:1", path: "src/lib.rs", symbolName: "alpha", symbolKind: "function", callableScope: true, callableEvidence: "rust_lexical_balanced_span", sourceLocation: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 12 } },
    { schemaVersion: "akasha.language_symbol.v0", symbolId: "rust-symbol:src/lib.rs:fn:beta:10:1", path: "src/lib.rs", symbolName: "beta", symbolKind: "function", callableScope: true, callableEvidence: "rust_lexical_balanced_span", sourceLocation: { startLine: 10, startColumn: 1, endLine: 10, endColumn: 11 } },
  ]);
  for (const f of ["language_relationships", "language_references", "language_calls", "language_imports", "language_assignments", "language_unknowns"]) {
    writeNdjson(path.join(baseDir, `${f}.ndjson`), []);
  }
}

function writeOverlay(overlayDir: string): void {
  writeJson(path.join(overlayDir, "language_substrate_summary.json"), {
    schemaVersion: "akasha.language_substrate_summary.v0",
    targetId: "rust-fixture",
    adapterIds: ["rust-scip-substrate-v0"],
    languages: ["rust"],
    counts: { files: 1, imports: 0, symbols: 2, references: 1, calls: 0, assignments: 0, unknowns: 0 },
    resolutionCounts: { resolved: 1, unresolved: 0, ambiguous: 0, external: 0, unknown: 0 },
    rustScanMode: "build-scip",
    networkAllowed: true,
    installMode: "explicit",
    buildExecutionAllowed: true,
    rustAnalyzerScipRan: true,
    rustScipIndexGenerated: true,
    substrateEvidenceTier: "scip_rust",
    caveats: [REQUIRED_CAVEAT],
    canPresentAsCompleteGraph: false,
  });
  writeNdjson(path.join(overlayDir, "language_files.ndjson"), [
    { schemaVersion: "akasha.language_file.v0", fileId: "rust-file:src/lib.rs", path: "src/lib.rs", language: "rust", parserKind: "scip_rust_analyzer", parseStatus: "parsed", sourceKind: "source" },
  ]);
  writeNdjson(path.join(overlayDir, "language_symbols.ndjson"), [
    // alpha: full-body brace-expanded range that ENCLOSES the lexical alpha definition line.
    { schemaVersion: "akasha.language_symbol.v0", symbolId: "rust-symbol:alpha-scip", path: "src/lib.rs", scipSymbol: "scip rust crate `lib`/alpha().", symbolName: "alpha", symbolKind: "function", sourceLocation: { startLine: 3, startColumn: 1, endLine: 5, endColumn: 2 }, rangeProvenance: "scip_definition_plus_deterministic_source_brace_range" },
    // gamma: a scip symbol with no lexical counterpart -> must survive as unmatched_scip.
    { schemaVersion: "akasha.language_symbol.v0", symbolId: "rust-symbol:gamma-scip", path: "src/lib.rs", scipSymbol: "scip rust crate `lib`/gamma().", symbolName: "gamma", symbolKind: "function", sourceLocation: { startLine: 20, startColumn: 1, endLine: 25, endColumn: 2 }, rangeProvenance: "scip_definition_plus_deterministic_source_brace_range" },
  ]);
  writeNdjson(path.join(overlayDir, "language_references.ndjson"), [
    { schemaVersion: "akasha.language_reference.v0", referenceId: "rust-reference:src/lib.rs:30:5:alpha", path: "src/lib.rs", referenceText: "alpha", scipSymbol: "scip rust crate `lib`/alpha().", resolutionState: "resolved", resolvedSymbolId: "rust-symbol:alpha-scip", targetSymbolId: "rust-symbol:alpha-scip", sourceLocation: { startLine: 30, startColumn: 5, endLine: 30, endColumn: 10 } },
  ]);
  for (const f of ["language_relationships", "language_calls", "language_imports", "language_assignments", "language_unknowns"]) {
    writeNdjson(path.join(overlayDir, `${f}.ndjson`), []);
  }
  fs.writeFileSync(path.join(overlayDir, "index.scip"), Buffer.from([0x08, 0x01, 0x10, 0x02])); // non-empty stub
}

function runMerge(baseDir: string, overlayDir: string, outDir: string, mode: string): void {
  const res = spawnSync("node", [
    "--import", "tsx",
    path.join(ROOT, "scripts/build-rust-merged-substrate-v0.ts"),
    "--", "--base", baseDir, "--overlay", overlayDir, "--out", outDir, "--repo", baseDir, "--rust-scan-mode", mode, "--generated-at", "2026-01-01T00:00:00.000Z",
  ], { cwd: ROOT, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`merge builder failed (${mode}): ${res.stderr || res.stdout}`);
}

// ---- Setup ----------------------------------------------------------------

fs.rmSync(TMP, { recursive: true, force: true });
const noInstallBase = path.join(TMP, "ni", "base", "v1");
const noInstallMerged = path.join(TMP, "ni", "merged", "v1");
const scipBase = path.join(TMP, "bs", "base", "v1");
const scipOverlay = path.join(TMP, "bs", "scip-overlay", "v1");
const scipMerged = path.join(TMP, "bs", "merged", "v1");

writeBase(noInstallBase);
writeBase(scipBase);
writeOverlay(scipOverlay);

// no-install: no overlay passed
runMerge(noInstallBase, "", noInstallMerged, "no-install");
// build-scip: overlay passed
runMerge(scipBase, scipOverlay, scipMerged, "build-scip");

const niMergedSummary = readJson(path.join(noInstallMerged, "merged_substrate_summary.json"));
const niCompatSummary = readJson(path.join(noInstallMerged, "language_substrate_summary.json"));
const niRows = readNdjson(path.join(noInstallMerged, "merged_substrate_rows.ndjson"));

const bsMergedSummary = readJson(path.join(scipMerged, "merged_substrate_summary.json"));
const bsCompatSummary = readJson(path.join(scipMerged, "language_substrate_summary.json"));
const bsRows = readNdjson(path.join(scipMerged, "merged_substrate_rows.ndjson"));
const byMatch = (rows: any[], k: string) => rows.filter((r) => r.matchKind === k);

// ---- Assertions -----------------------------------------------------------

// 1. Rust no-install emits merged/v1 with lexical rows and semantic absent.
assert(fs.existsSync(path.join(noInstallMerged, "merged_substrate_rows.ndjson")), "1: no-install merged/v1 exists");
assert(niMergedSummary.semanticEvidenceTier === "absent", "1: no-install semanticEvidenceTier absent");
assert(niMergedSummary.syntaxEvidenceTier === "rust_lexical", "1: no-install syntaxEvidenceTier rust_lexical");
assert(niRows.length === 3 && niRows.every((r) => r.syntax.observed === true), "1: 3 lexical rows observed");
assert(niRows.every((r) => r.semantic.source === "absent"), "1: no-install all semantic absent");
assert(niCompatSummary.substrateEvidenceTier === "lexical_only", "1: no-install compat tier lexical_only");

// 2. Rust build-scip emits base/v1 + scip-overlay/v1 + merged/v1.
assert(fs.existsSync(path.join(scipBase, "language_symbols.ndjson")), "2: base/v1 present");
assert(fs.existsSync(path.join(scipOverlay, "language_symbols.ndjson")), "2: scip-overlay/v1 present");
assert(fs.existsSync(path.join(scipMerged, "merged_substrate_summary.json")), "2: merged/v1 present");
assert(bsCompatSummary.substrateEvidenceTier === "scip_rust", "2: build-scip compat tier scip_rust");
assert(bsMergedSummary.semanticEvidenceTier === "scip_rust", "2: build-scip merged semanticEvidenceTier scip_rust");

// 3. build-scip no longer overwrites lexical/base output (base survives with all 3 lexical symbols).
const baseSymbolsAfter = readNdjson(path.join(scipBase, "language_symbols.ndjson"));
assert(baseSymbolsAfter.length === 3 && baseSymbolsAfter.every((s) => s.parserKind === undefined || s.symbolKind), "3: base lexical symbols intact post-merge");
const mergedCompatSymbols = readNdjson(path.join(scipMerged, "language_symbols.ndjson"));
assert(mergedCompatSymbols.length === 4, "3: merged compat symbols = lexical/scip union with duplicate alpha identity collapsed");
assert(mergedCompatSymbols.some((s) => s.symbolId === "rust-symbol:alpha-scip"), "3b: SCIP alpha identity owns the matched callable");
assert(mergedCompatSymbols.some((s) => s.symbolId === "rust-symbol:src/lib.rs:fn:beta:10:1"), "3: lexical 'beta' survives at merged path (scip missed it)");

// 4. unmatched lexical rows survive as unmatched_syntax (Foo struct + beta fn).
const unmatchedSyntax = byMatch(bsRows, "unmatched_syntax");
assert(unmatchedSyntax.length === 2, "4: two unmatched_syntax rows (Foo, beta)");
assert(unmatchedSyntax.every((r) => r.syntax.observed === true && r.semantic.source === "absent"), "4: unmatched_syntax keep observation, absent semantic");

// 5. unmatched scip_rust rows survive as unmatched_scip (gamma).
const unmatchedScip = byMatch(bsRows, "unmatched_scip");
assert(unmatchedScip.length === 1, "5: one unmatched_scip row (gamma)");
assert(unmatchedScip[0].syntax.observed === false && unmatchedScip[0].semantic.source === "scip_rust", "5: unmatched_scip syntax absent, semantic scip_rust");

// 6. enclosing match works on Rust-shaped rows (scip full-body range encloses lexical fn line).
const enclosing = byMatch(bsRows, "enclosing_range_match");
assert(enclosing.length === 1, "6: one enclosing_range_match (alpha)");
assert(enclosing[0].syntax.observedName === "alpha" && enclosing[0].semantic.source === "scip_rust", "6: alpha enclosing match carries scip proof");

// 7. active path resolver returns merged/v1 for migrated Rust.
const migratedRust: StackCutoverState = { stack: "rust", migratedToMerged: true, activeLanguageSubstratePath: "language-substrate/rust/merged/v1", activeSubstrateKind: "merged_v1" };
assert(resolveActiveSubstratePath(migratedRust, true) === "language-substrate/rust/merged/v1", "7: migrated Rust resolves to merged/v1");

// 8 & 9. migrated Rust missing merged/v1 fails clearly; no silent fallback to legacy.
let threw = false;
try { resolveActiveSubstratePath(migratedRust, false); } catch { threw = true; }
assert(threw, "8/9: migrated Rust with missing merged/v1 throws (no silent legacy fallback)");

// 10. dataEvidenceSubstrateBacked never flips true from the merger.
assert(bsRows.every((r) => r.dataEvidenceSubstrateBacked === false), "10: dataEvidenceSubstrateBacked false on every merged row");
assert(niRows.every((r) => r.dataEvidenceSubstrateBacked === false), "10: no-install dataEvidenceSubstrateBacked false");

// 11. codeContextSubstrateBacked true only with proven enclosing symbol.
const backed = bsRows.filter((r) => r.codeContextSubstrateBacked === true);
assert(backed.every((r) => r.semantic.enclosingSymbolId), "11: every code-context-backed row has a proven enclosingSymbolId");
assert(byMatch(bsRows, "unmatched_syntax").every((r) => r.codeContextSubstrateBacked === false), "11: lexical-only rows are not code-context backed");
assert(niRows.every((r) => r.codeContextSubstrateBacked === false), "11: no-install (no scip) has zero code-context backing");

// 12. canPresentAsCompleteGraph remains false (both merged + compat summaries, both modes).
assert(niMergedSummary.canPresentAsCompleteGraph === false, "12: no-install merged summary complete-graph false");
assert(niCompatSummary.canPresentAsCompleteGraph === false, "12: no-install compat summary complete-graph false");
assert(bsMergedSummary.canPresentAsCompleteGraph === false, "12: build-scip merged summary complete-graph false");
assert(bsCompatSummary.canPresentAsCompleteGraph === false, "12: build-scip compat summary complete-graph false");

// Extra: required caveat + scip-not-SQL caveat present; index.scip copied to active path.
assert(bsCompatSummary.caveats.includes(REQUIRED_CAVEAT), "extra: required substrate caveat present");
assert(bsCompatSummary.caveats.some((c: string) => c.includes("does NOT prove SQL table targets")), "extra: scip-not-SQL caveat present");
assert(fs.existsSync(path.join(scipMerged, "index.scip")), "extra: index.scip copied into active merged path");
assert(bsCompatSummary.activeSubstrateKind === "merged_v1", "extra: compat summary declares merged_v1 active kind");

// cleanup
fs.rmSync(TMP, { recursive: true, force: true });

console.log(JSON.stringify({
  verdict: "RUST_MERGED_SUBSTRATE_TESTS_PASSED",
  tests: 12,
  buildScipMergedCounts: bsMergedSummary.counts,
  noInstallMergedCounts: niMergedSummary.counts,
}, null, 2));
