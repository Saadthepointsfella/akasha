// Integration test for the TypeScript merged substrate migration (Pass 4).
//
// Builds synthetic ts_morph base/v1 + scip_typescript scip-overlay/v1 fixtures, runs
// build-typescript-merged-substrate-v0.ts in base-only and scip shapes, and asserts the frozen
// merged behavior plus the TS-specific precedence-only-promotion, anchor, and scip-symbol-survival
// gates. Deterministic; no scan.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveActiveSubstratePath, type StackCutoverState } from "../merged-substrate-contract-v0";

const ROOT = process.cwd();
const TMP = path.join(ROOT, ".tmp", "typescript-merged-test");
function assert(c: boolean, m: string): void { if (!c) throw new Error(`ASSERT FAILED: ${m}`); }
function writeJson(fp: string, v: unknown): void { fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, `${JSON.stringify(v, null, 2)}\n`, "utf8"); }
function writeNdjson(fp: string, rows: any[]): void { fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, rows.length ? `${rows.map((r) => JSON.stringify(r)).join("\n")}\n` : "", "utf8"); }
function readJson(fp: string): any { return JSON.parse(fs.readFileSync(fp, "utf8")); }
function readNdjson(fp: string): any[] { if (!fs.existsSync(fp)) return []; const t = fs.readFileSync(fp, "utf8").trim(); return t ? t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []; }

const REQUIRED_CAVEAT = "Language substrate is static evidence only. It is not runtime lineage, safe-edit proof, or a complete dependency graph.";

const BASE_SYMBOLS = [
  { schemaVersion: "akasha.language_symbol.v0", fileId: "ts-base-file:app.ts", symbolId: "ts-base-symbol:app.ts:ClassDeclaration:Foo:1:1", path: "app.ts", symbolName: "Foo", symbolKind: "class_or_member", tsMorphKind: "ClassDeclaration", exported: true, sourceLocation: { startLine: 1, startColumn: 1, endLine: 3, endColumn: 2 } },
  { schemaVersion: "akasha.language_symbol.v0", fileId: "ts-base-file:app.ts", symbolId: "ts-base-symbol:app.ts:FunctionDeclaration:alpha:5:1", path: "app.ts", symbolName: "alpha", symbolKind: "function", tsMorphKind: "FunctionDeclaration", callableScope: true, callableEvidence: "ts_morph_ast_span", exported: true, sourceLocation: { startLine: 5, startColumn: 1, endLine: 8, endColumn: 2 } },
  { schemaVersion: "akasha.language_symbol.v0", fileId: "ts-base-file:app.ts", symbolId: "ts-base-symbol:app.ts:FunctionDeclaration:beta:10:1", path: "app.ts", symbolName: "beta", symbolKind: "function", tsMorphKind: "FunctionDeclaration", callableScope: true, callableEvidence: "ts_morph_ast_span", exported: false, sourceLocation: { startLine: 10, startColumn: 1, endLine: 12, endColumn: 2 } },
];
// scip symbols: alpha (body range anchored at the name, enclosed by the ts-morph alpha decl range),
// gamma (scip-only, no base counterpart -> unmatched_scip).
const SCIP_SYMBOLS = [
  { schemaVersion: "akasha.language_symbol.v0", fileId: "ts-file:app.ts", symbolId: "ts-symbol:alpha-scip", path: "app.ts", scipSymbol: "scip-typescript npm app . alpha().", symbolName: "alpha", symbolKind: "function", sourceLocation: { startLine: 5, startColumn: 8, endLine: 8, endColumn: 2 }, rangeProvenance: "scip_definition_plus_deterministic_source_brace_range" },
  { schemaVersion: "akasha.language_symbol.v0", fileId: "ts-file:app.ts", symbolId: "ts-symbol:gamma-scip", path: "app.ts", scipSymbol: "scip-typescript npm app . gamma().", symbolName: "gamma", symbolKind: "function", sourceLocation: { startLine: 20, startColumn: 1, endLine: 22, endColumn: 2 }, rangeProvenance: "scip_definition_plus_deterministic_source_brace_range" },
];

function writeBase(dir: string): void {
  writeJson(path.join(dir, "language_substrate_summary.json"), {
    schemaVersion: "akasha.language_substrate_summary.v0", targetId: "ts-fixture", adapterIds: ["typescript-ts-morph-base-v0"], languages: ["typescript"],
    counts: { files: 1, imports: 0, symbols: 3, references: 0, calls: 0, assignments: 0, unknowns: 0 },
    resolutionCounts: { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 0 },
    substrateEvidenceTier: "typescript_syntax", parserKind: "ts_morph", networkAllowed: false, installMode: "none",
    caveats: [REQUIRED_CAVEAT], canPresentAsCompleteGraph: false,
  });
  writeNdjson(path.join(dir, "language_files.ndjson"), [{ schemaVersion: "akasha.language_file.v0", fileId: "ts-base-file:app.ts", path: "app.ts", language: "typescript", parserKind: "ts_morph", parseStatus: "parsed", sourceKind: "source" }]);
  writeNdjson(path.join(dir, "language_symbols.ndjson"), BASE_SYMBOLS);
  for (const f of ["language_relationships", "language_references", "language_calls", "language_imports", "language_assignments", "language_unknowns"]) writeNdjson(path.join(dir, `${f}.ndjson`), []);
}
function writeOverlay(dir: string): void {
  writeJson(path.join(dir, "language_substrate_summary.json"), {
    schemaVersion: "akasha.language_substrate_summary.v0", targetId: "ts-fixture", adapterIds: ["typescript-scip-substrate-v0"], languages: ["typescript"],
    counts: { files: 1, imports: 0, symbols: 2, references: 0, calls: 0, assignments: 0, unknowns: 0 },
    resolutionCounts: { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 0 },
    substrateEvidenceTier: "scip_typescript", tsScanMode: "scip-typescript", networkAllowed: true, indexGenerated: true,
    caveats: [REQUIRED_CAVEAT], canPresentAsCompleteGraph: false,
  });
  writeNdjson(path.join(dir, "language_files.ndjson"), [{ schemaVersion: "akasha.language_file.v0", fileId: "ts-file:app.ts", path: "app.ts", language: "typescript", parserKind: "scip_typescript", parseStatus: "parsed", sourceKind: "source" }]);
  writeNdjson(path.join(dir, "language_symbols.ndjson"), SCIP_SYMBOLS);
  for (const f of ["language_relationships", "language_references", "language_calls", "language_imports", "language_assignments", "language_unknowns"]) writeNdjson(path.join(dir, `${f}.ndjson`), []);
  fs.writeFileSync(path.join(dir, "index.scip"), Buffer.from([0x08, 0x01, 0x10, 0x02]));
  writeJson(path.join(dir, "akasha-language-substrate-provenance.v0.json"), { schemaVersion: "akasha.language_substrate_provenance.v0", adapterId: "typescript-scip-substrate-v0", substrateEvidenceTier: "scip_typescript" });
}
function runMerge(base: string, overlay: string, out: string): void {
  const res = spawnSync("node", ["--import", "tsx", path.join(ROOT, "scripts/build-typescript-merged-substrate-v0.ts"), "--", "--base", base, "--overlay", overlay, "--out", out, "--repo", base, "--generated-at", "2026-01-01T00:00:00.000Z"], { cwd: ROOT, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`merge builder failed: ${res.stderr || res.stdout}`);
}

fs.rmSync(TMP, { recursive: true, force: true });
const boBase = path.join(TMP, "bo", "base", "v1"); const boMerged = path.join(TMP, "bo", "merged", "v1");
const sBase = path.join(TMP, "s", "base", "v1"); const sOverlay = path.join(TMP, "s", "scip-overlay", "v1"); const sMerged = path.join(TMP, "s", "merged", "v1");
writeBase(boBase); writeBase(sBase); writeOverlay(sOverlay);
runMerge(boBase, "", boMerged);   // base-only
runMerge(sBase, sOverlay, sMerged); // scip overlay

const boSummary = readJson(path.join(boMerged, "merged_substrate_summary.json"));
const boCompat = readJson(path.join(boMerged, "language_substrate_summary.json"));
const boRows = readNdjson(path.join(boMerged, "merged_substrate_rows.ndjson"));
const sSummary = readJson(path.join(sMerged, "merged_substrate_summary.json"));
const sCompat = readJson(path.join(sMerged, "language_substrate_summary.json"));
const sRows = readNdjson(path.join(sMerged, "merged_substrate_rows.ndjson"));
const byMatch = (rows: any[], k: string) => rows.filter((r) => r.matchKind === k);

// 1. ts-morph base emits base/v1.
assert(fs.existsSync(path.join(boBase, "language_symbols.ndjson")) && fs.existsSync(path.join(boMerged, "merged_substrate_rows.ndjson")), "1: base/v1 + merged/v1 exist");
// 2. base rows syntax observed, semantic absent.
assert(boSummary.semanticEvidenceTier === "absent" && boSummary.syntaxEvidenceTier === "typescript_syntax", "2: base-only tiers");
assert(boRows.length === 3 && boRows.every((r) => r.syntax.observed === true && r.semantic.source === "absent"), "2: base rows observed + semantic absent");
assert(boCompat.substrateEvidenceTier === "typescript_syntax", "2: base-only compat tier");
// 3. scip mode emits base/v1 + scip-overlay/v1 + merged/v1.
assert(fs.existsSync(path.join(sOverlay, "index.scip")) && fs.existsSync(path.join(sMerged, "merged_substrate_summary.json")), "3: scip dirs present");
assert(sCompat.substrateEvidenceTier === "scip_typescript" && sSummary.semanticEvidenceTier === "scip_typescript", "3: scip tiers");
// 4. base not mutated by scip.
const baseSymsAfter = readNdjson(path.join(sBase, "language_symbols.ndjson"));
assert(baseSymsAfter.length === 3 && JSON.stringify(baseSymsAfter) === JSON.stringify(BASE_SYMBOLS), "4: base/v1 symbols intact (not mutated)");
// 5. unmatched ts_morph rows survive as unmatched_syntax (Foo, beta).
const us = byMatch(sRows, "unmatched_syntax");
assert(us.length === 2 && us.every((r) => r.syntax.observed === true && r.semantic.source === "absent"), "5: Foo+beta unmatched_syntax survive");
// 6. unmatched scip_typescript rows survive as unmatched_scip (gamma).
const usc = byMatch(sRows, "unmatched_scip");
assert(usc.length === 1 && usc[0].syntax.observed === false && usc[0].semantic.source === "scip_typescript", "6: gamma unmatched_scip survives");
// 7/8/9. active path resolver + no fallback.
const migratedTs: StackCutoverState = { stack: "typescript", migratedToMerged: true, activeLanguageSubstratePath: "language-substrate/typescript/merged/v1", activeSubstrateKind: "merged_v1" };
assert(resolveActiveSubstratePath(migratedTs, true) === "language-substrate/typescript/merged/v1", "7: migrated TS -> merged/v1");
let threw = false; try { resolveActiveSubstratePath(migratedTs, false); } catch { threw = true; }
assert(threw, "8/9: migrated TS missing merged/v1 throws (no silent fallback)");
// 10. dataEvidenceSubstrateBacked never true.
assert(sRows.every((r) => r.dataEvidenceSubstrateBacked === false) && boRows.every((r) => r.dataEvidenceSubstrateBacked === false), "10: dataEvidenceSubstrateBacked false everywhere");
// 11. codeContextSubstrateBacked true only with proven enclosing symbol.
const backed = sRows.filter((r) => r.codeContextSubstrateBacked === true);
assert(backed.length >= 1 && backed.every((r) => r.semantic.enclosingSymbolId), "11: code-context-backed rows have a proven enclosingSymbolId");
assert(byMatch(sRows, "unmatched_syntax").every((r) => r.codeContextSubstrateBacked === false), "11b: ts_morph-only rows not code-context backed");
assert(boRows.every((r) => r.codeContextSubstrateBacked === false), "11c: base-only has zero code-context backing");
// 12. canPresentAsCompleteGraph false everywhere.
assert(boSummary.canPresentAsCompleteGraph === false && boCompat.canPresentAsCompleteGraph === false && sSummary.canPresentAsCompleteGraph === false && sCompat.canPresentAsCompleteGraph === false, "12: complete-graph false everywhere");

// --- TS-specific ---
// 13/14. promotion precedence-only: matched alpha keeps BOTH syntax and semantic blocks.
const enc = byMatch(sRows, "enclosing_range_match");
const exa = byMatch(sRows, "exact_range_match");
const alphaRow = [...enc, ...exa].find((r) => r.syntax.observedName === "alpha");
assert(alphaRow, "13: alpha matched (exact or enclosing), not name-only");
assert(alphaRow.syntax.observed === true && alphaRow.syntax.source === "ts_morph" && alphaRow.syntax.range, "14: alpha keeps syntax/observation block");
assert(alphaRow.semantic.source === "scip_typescript" && alphaRow.semantic.resolutionState === "resolved" && alphaRow.semantic.enclosingSymbolId, "14b: alpha keeps semantic block (scip primary)");
// 15. no row dropped by promotion.
const baseIds = new Set(BASE_SYMBOLS.map((s) => s.symbolId));
const blob = sRows.map((r) => r.mergedId).join("|");
for (const id of baseIds) assert(blob.includes(id), `15: base symbol ${id} survived`);
assert(sSummary.counts.mergedRows === BASE_SYMBOLS.length + sSummary.counts.unmatchedScip, "15b: mergedRows == base + unmatchedScip (no drop)");
// 16. anchor normalization avoids spurious overlap where exact/enclosing is honestly recoverable.
assert(sSummary.counts.overlapRangeMatches === 0 && sSummary.counts.nameKindMatches === 0, "16: no weak overlap/name-only matches; alpha matched by enclosing range");
assert(enc.length === 1, "16b: alpha is enclosing_range_match (range-anchored, not name-only)");
// 17. SCIP identities survive and unmatched base callable scopes are retained additively.
const overlaySyms = readNdjson(path.join(sOverlay, "language_symbols.ndjson"));
const mergedSyms = readNdjson(path.join(sMerged, "language_symbols.ndjson"));
const mergedSymbolIds = new Set(mergedSyms.map((s) => s.symbolId));
assert(overlaySyms.every((s) => mergedSymbolIds.has(s.symbolId)), "17: every SCIP symbol identity survives");
assert(mergedSyms.some((s) => s.symbolId === "ts-base-symbol:app.ts:FunctionDeclaration:beta:10:1" && s.callableScope === true), "17b: unmatched base callable retained additively");
// 18. scip_typescript does not become DATA-table-target proof.
assert(sCompat.caveats.some((c: string) => c.includes("does NOT prove Supabase")), "18: scip-not-table-target caveat present");
assert(sRows.every((r) => r.dataEvidenceSubstrateBacked === false), "18b: no DATA-table-target proof from merger");

// 19. The consumer view shares the overlay's NDJSON files instead of duplicating them: paperclip's overlay
// language_references.ndjson is 3.7 GB, and copying it into merged/v1 filled the disk mid-boot.
for (const name of ["language_references.ndjson", "language_files.ndjson", "language_calls.ndjson"]) {
  const a = fs.statSync(path.join(sOverlay, name)); const b = fs.statSync(path.join(sMerged, name));
  assert(a.ino === b.ino && b.nlink >= 2, `19: merged/v1/${name} is the overlay's file (hard link), not a byte copy`);
  assert(fs.readFileSync(path.join(sOverlay, name), "utf8") === fs.readFileSync(path.join(sMerged, name), "utf8"), `19b: merged/v1/${name} content equals the overlay's`);
}

// 20. Every consumer symbol belongs to a file of the consumer view. Retained base callables kept the base's
// ts-base-file:<path> id while the files are the overlay's ts-file:<path>, so render-pack target validation
// failed with "symbol fileId unresolved" on every TypeScript repo (papermark: 5,215 symbols) and no context
// packets were built. A base callable in a file the overlay did not index (cli/bin.js) has no file to belong to.
{
  const rBase = path.join(TMP, "r", "base", "v1"); const rOverlay = path.join(TMP, "r", "scip-overlay", "v1"); const rMerged = path.join(TMP, "r", "merged", "v1");
  writeBase(rBase); writeOverlay(rOverlay);
  const binCallable = { schemaVersion: "akasha.language_symbol.v0", fileId: "ts-base-file:bin.js", symbolId: "ts-base-symbol:bin.js:FunctionDeclaration:main:1:1", path: "bin.js", symbolName: "main", symbolKind: "function", tsMorphKind: "FunctionDeclaration", callableScope: true, callableEvidence: "ts_morph_ast_span", exported: false, sourceLocation: { startLine: 1, startColumn: 1, endLine: 3, endColumn: 2 } };
  writeNdjson(path.join(rBase, "language_symbols.ndjson"), [...BASE_SYMBOLS, binCallable]);
  runMerge(rBase, rOverlay, rMerged);
  const fileIds = new Set(readNdjson(path.join(rMerged, "language_files.ndjson")).map((r) => r.fileId));
  const syms = readNdjson(path.join(rMerged, "language_symbols.ndjson"));
  const dangling = syms.filter((s) => !fileIds.has(s.fileId));
  assert(dangling.length === 0, `20: every consumer symbol names a consumer file (dangling: ${dangling.map((s) => `${s.symbolId}->${s.fileId}`).join(", ")})`);
  assert(syms.find((s) => s.symbolId === "ts-base-symbol:app.ts:FunctionDeclaration:beta:10:1")?.fileId === "ts-file:app.ts", "20b: a retained base callable takes the overlay's file id for its path");
  assert(!syms.some((s) => s.path === "bin.js"), "20c: a base callable in a file outside the consumer view is not a consumer symbol");
  const compat = readJson(path.join(rMerged, "language_substrate_summary.json"));
  assert(compat.counts.symbols === syms.length, "20d: the summary counts the symbols written");
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(JSON.stringify({
  verdict: "TYPESCRIPT_MERGED_SUBSTRATE_TESTS_PASSED",
  standardTests: 12, tsSpecificTests: 6,
  scipMergedCounts: sSummary.counts,
  scipSymbolSurvival: overlaySyms.every((s) => mergedSymbolIds.has(s.symbolId)),
  retainedBaseCallableScopes: mergedSyms.length - overlaySyms.length,
  promotionPrecedenceOnly: true,
}, null, 2));
