// Akasha Function-Grain Data Access Join v0 — regenerate the data_ray_code_contexts sidecar by
// joining accepted DATA rays to their PROVEN enclosing callable symbol (span-within-resolved-symbol
// containment). Deterministic post-pass over EXISTING artifacts; no new extraction, no scan, no CALLS.
//
//   pnpm akasha:fn-grain:join:v0 -- --target <runRoot>
//   pnpm akasha:fn-grain:join:v0 -- --repo-id <repoId>
//
// Reads render_data_rays.ndjson + the current data_ray_code_contexts.ndjson (for ray spans) + the
// resolved language symbols, upgrades file_span_only rows to enclosing_symbol where a substrate-backed
// callable symbol's range contains the ray span, and rewrites the sidecar. Already-joined rows
// (e.g. the existing TS/Rust render-pack join) are preserved, never downgraded. Emits a report.

import fs from "node:fs";
import path from "node:path";
import {
  joinRayToEnclosingSymbol, normalizeSymbolCategory, type NeutralSymbol,
} from "./lib/data-ray-enclosing-symbol-join-v0";
import { buildUnknownRoles } from "./build-universal-unknown-roles-v0";

type Json = Record<string, any>;
const ROOT = process.cwd();

function readNd(fp: string): Json[] { if (!fs.existsSync(fp)) return []; const t = fs.readFileSync(fp, "utf8").trim(); return t ? t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []; }
function readJson(fp: string): Json | null { if (!fs.existsSync(fp)) return null; try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; } }
function writeNd(fp: string, rows: Json[]): void { fs.writeFileSync(fp, rows.length ? `${rows.map((r) => JSON.stringify(r)).join("\n")}\n` : "", "utf8"); }
function normPath(p: string): string { return String(p || "").replace(/\\/g, "/").replace(/^\.\//, ""); }

function resolveRunRoot(argv: string[]): { runRoot: string; repoId: string } {
  const get = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const target = get("--target");
  if (target) return { runRoot: path.isAbsolute(target) ? target : path.join(ROOT, target), repoId: path.basename(path.dirname(path.dirname(target))) || "repo" };
  const repoId = get("--repo-id");
  const currentArg = get("--current");
  const currentPath = currentArg
    ? (path.isAbsolute(currentArg) ? currentArg : path.join(ROOT, currentArg))
    : repoId ? path.join(ROOT, "topology/dogfood/repos", repoId, "current.json") : "";
  if (!currentPath) throw new Error("Provide --target <runRoot>, --repo-id <id>, or --current <path>");
  const current = readJson(currentPath);
  if (!current?.paths?.runRoot) throw new Error(`Could not resolve runRoot from ${currentPath}`);
  return { runRoot: path.isAbsolute(current.paths.runRoot) ? current.paths.runRoot : path.join(ROOT, current.paths.runRoot), repoId: String(current.repoId || repoId || "repo") };
}

// External/unresolved markers (neutral; only used to refuse attaching non-local symbols). Externality
// is decided by DEFINITION PATH, not the SCIP moniker: scip-typescript names WORKSPACE-LOCAL symbols
// with `npm <workspacePkg>` monikers (e.g. `scip-typescript npm @example/web ...`), so a moniker
// heuristic falsely flags local definitions. A symbol DEFINED in a repo file (the only rows we load,
// since loadSymbols requires a path + range) is local; only node_modules / vendored defs are external.
function isExternalSymbol(row: Json): boolean {
  const defPath = String(row.path || row.filePath || row.fileId || (row.definitionLocation && row.definitionLocation.filePath) || "");
  if (/(^|\/)(node_modules|\.venv|venv|vendor)\//.test(defPath)) return true; // defined outside first-party source
  if (row.external === true || row.visibility === "external") return true;
  return false;
}

// Load resolved symbols from every language's merged substrate; index by normalized file path.
function loadSymbols(runRoot: string): { byFile: Map<string, NeutralSymbol[]>; tierByFile: Map<string, string>; symbolFiles: Set<string>; loadedLanguages: string[] } {
  const byFile = new Map<string, NeutralSymbol[]>();
  const tierByFile = new Map<string, string>();
  const symbolFiles = new Set<string>();
  const loadedLanguages: string[] = [];
  const langRoot = path.join(runRoot, "language-substrate");
  if (!fs.existsSync(langRoot)) return { byFile, tierByFile, symbolFiles, loadedLanguages };
  for (const lang of fs.readdirSync(langRoot)) {
    const mergedDir = path.join(langRoot, lang, "merged", "v1");
    const symFile = path.join(mergedDir, "language_symbols.ndjson");
    if (!fs.existsSync(symFile)) continue;
    const tier = String(readJson(path.join(mergedDir, "merged_substrate_summary.json"))?.semanticEvidenceTier || readJson(path.join(mergedDir, "language_substrate_summary.json"))?.substrateEvidenceTier || "unknown");
    let count = 0;
    for (const row of readNd(symFile)) {
      const file = normPath(row.path || row.filePath || row.fileId);
      const range = row.sourceLocation || row.range;
      if (!file || !range || !Number.isFinite(Number(range.startLine))) continue;
      const sym: NeutralSymbol = {
        symbolId: String(row.symbolId || row.id || ""),
        file,
        range: { startLine: Number(range.startLine), startColumn: range.startColumn ?? null, endLine: range.endLine ?? null, endColumn: range.endColumn ?? null },
        category: normalizeSymbolCategory(row.symbolKind || row.kind),
        kind: String(row.symbolKind || row.kind || "unknown"),
        name: String(row.symbolName || row.name || ""),
        external: isExternalSymbol(row),
      };
      if (!sym.symbolId) continue;
      (byFile.get(file) || byFile.set(file, []).get(file)!).push(sym);
      symbolFiles.add(file);
      if (!tierByFile.has(file)) tierByFile.set(file, tier);
      count += 1;
    }
    if (count > 0) loadedLanguages.push(lang);
  }
  return { byFile, tierByFile, symbolFiles, loadedLanguages };
}

function main(): void {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const { runRoot, repoId } = resolveRunRoot(argv);
  const rp = path.join(runRoot, "render-pack/v1");
  const ccPath = path.join(rp, "data_ray_code_contexts.ndjson");
  const contexts = readNd(ccPath);
  if (contexts.length === 0) { console.log(JSON.stringify({ verdict: "FN_GRAIN_JOIN_NO_CODE_CONTEXTS", runRoot, repoId, note: "no data_ray_code_contexts.ndjson rows" }, null, 2)); return; }

  const { byFile, symbolFiles, tierByFile, loadedLanguages } = loadSymbols(runRoot);

  let joinedNow = 0, preExistingJoined = 0, stillGap = 0;
  const gapReasons: Record<string, number> = {};
  const joinedFunctions = new Set<string>();
  const filesWithJoinedFunctions = new Set<string>();
  const spanPrecisionCounts: Record<string, number> = {};

  const out = contexts.map((cc) => {
    // Preserve any already-proven enclosing-symbol join (e.g. existing TS/Rust render-pack join).
    if (cc.codeContextLevel === "enclosing_symbol" && cc.codeContextSubstrateBacked === true && cc.enclosingSymbolId) {
      preExistingJoined += 1; joinedFunctions.add(String(cc.enclosingSymbolId)); if (cc.enclosingSymbolFilePath) filesWithJoinedFunctions.add(normPath(cc.enclosingSymbolFilePath));
      return cc;
    }
    const file = normPath(cc.sourceFilePath || cc.sourceLocation?.filePath || "");
    const raySpan = cc.sourceLocation && Number.isFinite(Number(cc.sourceLocation.startLine)) ? cc.sourceLocation : null;
    const symbolsInFile = byFile.get(file) || [];
    // File-path mismatch: the ray's file is not present in the resolved symbol substrate at all.
    if (raySpan && symbolsInFile.length === 0 && !symbolFiles.has(file)) {
      stillGap += 1; gapReasons.file_unmatched = (gapReasons.file_unmatched || 0) + 1;
      return { ...cc, joinDiagnostics: ["file_unmatched_to_symbol_substrate"], joinAbstainReason: "file_unmatched" };
    }
    const res = joinRayToEnclosingSymbol(raySpan, symbolsInFile);
    if (!res.joined) {
      stillGap += 1; const reason = res.reason || "scip_symbol_range_no_container"; gapReasons[reason] = (gapReasons[reason] || 0) + 1;
      return { ...cc, joinDiagnostics: res.diagnostics, joinAbstainReason: reason };
    }
    joinedNow += 1; joinedFunctions.add(res.symbol!.symbolId); filesWithJoinedFunctions.add(res.symbol!.file);
    spanPrecisionCounts[res.spanPrecision] = (spanPrecisionCounts[res.spanPrecision] || 0) + 1;
    return {
      ...cc,
      joinStrategy: "file_span_enclosing_symbol",
      codeContextLevel: "enclosing_symbol",
      codeContextSubstrateBacked: true,
      codeContextEvidenceTier: tierByFile.get(file) || cc.substrateEvidenceTier || "unknown",
      enclosingSymbolId: res.symbol!.symbolId,
      enclosingSymbolKind: res.symbol!.kind,
      enclosingSymbolName: res.symbol!.name,
      enclosingSymbolRange: res.symbol!.range,
      enclosingSymbolFilePath: res.symbol!.file,
      enclosingSymbolCategory: res.symbol!.category,
      parentSymbolId: res.parentSymbol?.symbolId ?? null,
      parentSymbolName: res.parentSymbol?.name ?? null,
      spanPrecision: res.spanPrecision,
      joinEvidence: "symbol_range_contains_ray_span",
      joinDiagnostics: res.diagnostics,
      joinAbstainReason: null,
    };
  });

  writeNd(ccPath, out);

  // Rebuild the unknownRole sidecar from the upgraded code-contexts so code_context_gap reflects the
  // join (joined rays are no longer code_context_gap). Additive; never mutates accepted DATA rays.
  let roleDistribution: Record<string, number> | null = null;
  try { roleDistribution = buildUnknownRoles(runRoot).distribution; } catch { /* sidecar rebuild best-effort */ }

  const total = contexts.length;
  const joinedTotal = joinedNow + preExistingJoined;
  console.log(JSON.stringify({
    verdict: "FN_GRAIN_JOIN_COMPLETE",
    repoId, runRoot: path.relative(ROOT, runRoot).replace(/\\/g, "/"),
    loadedLanguages, symbolFileCount: symbolFiles.size,
    totalRays: total,
    joinedNow, preExistingJoined, joinedTotal,
    remainingCodeContextGap: stillGap,
    joinRate: total > 0 ? Number((joinedTotal / total).toFixed(4)) : 0,
    distinctJoinedFunctions: joinedFunctions.size,
    filesWithJoinedFunctions: filesWithJoinedFunctions.size,
    spanPrecisionCounts,
    gapReasons,
    rebuiltRoleDistribution: roleDistribution,
    canPresentAsCompleteGraph: false,
    caveats: ["Deterministic span-within-resolved-symbol join only.", "Unjoined rays remain code_context_gap with precise reasons.", "Function list is not complete while residual gaps remain."],
  }, null, 2));
}

const invokedDirect = (() => { try { return Boolean(process.argv[1] && /build-data-ray-enclosing-symbol-join-v0.(ts|cjs|mjs)$/.test(process.argv[1])); } catch { return false; } })();
if (invokedDirect) main();
