import fs from "node:fs";
import path from "node:path";
import { createAgentContextAssembler, loadBuildManifest, parseTargetArgs } from "./agent-context-packet-assembler";

const ROOT = process.cwd();

function parseArgs(): any {
  const targetOptions = parseTargetArgs();
  let out: string | undefined;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--out") out = args[++i];
  }
  return { targetOptions, out };
}

function writeOptional(out: string | undefined, value: any): void {
  if (!out) return;
  const full = path.isAbsolute(out) ? out : path.join(ROOT, out);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function isStableId(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && /^[A-Za-z0-9:_./-]+$/.test(value);
}

function countResolutionStates(rows: any[]): Record<string, number> {
  const counts: Record<string, number> = { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 0 };
  for (const row of rows) {
    const state = typeof row.resolutionState === "string" ? row.resolutionState : "unknown";
    if (state in counts) counts[state] += 1;
  }
  return counts;
}

function validateLanguageSubstrate(assembler: any): any {
  const declared = assembler.paths.manifest.languageSubstrate;
  if (!declared) return { present: false, verdict: "LANGUAGE_SUBSTRATE_NOT_DECLARED", errors: [] };
  const substrate = assembler.data.languageSubstrate;
  const errors: string[] = [];
  const absolute = assembler.paths.ABSOLUTE_ARTIFACTS;
  const requiredKeys = ["languageFiles", "languageImports", "languageSymbols", "languageReferences", "languageCalls", "languageAssignments", "languageUnknowns", "languageSummary"];
  for (const key of requiredKeys) {
    if (!absolute[key]) errors.push(`languageSubstrate declared file missing: ${key}`);
  }
  const files = substrate.files || [];
  const imports = substrate.imports || [];
  const symbols = substrate.symbols || [];
  const references = substrate.references || [];
  const calls = substrate.calls || [];
  const assignments = substrate.assignments || [];
  const unknowns = substrate.unknowns || [];
  const summary = substrate.summary || {};
  const fileIds = new Set(files.map((row: any) => row.fileId));
  const symbolIds = new Set(symbols.map((row: any) => row.symbolId));
  const referenceIds = new Set(references.map((row: any) => row.referenceId));

  for (const row of files) {
    if (!isStableId(row.fileId)) errors.push(`unstable language fileId: ${row.fileId}`);
  }
  for (const row of imports) {
    if (!isStableId(row.importId)) errors.push(`unstable importId: ${row.importId}`);
    if (!fileIds.has(row.fileId)) errors.push(`import fileId unresolved: ${row.importId}`);
    if (row.resolutionState === "resolved" && row.resolvedFileId && !fileIds.has(row.resolvedFileId)) errors.push(`import resolvedFileId unresolved: ${row.importId}`);
  }
  for (const row of symbols) {
    if (!isStableId(row.symbolId)) errors.push(`unstable symbolId: ${row.symbolId}`);
    if (!fileIds.has(row.fileId)) errors.push(`symbol fileId unresolved: ${row.symbolId}`);
    if (row.parentSymbolId && !symbolIds.has(row.parentSymbolId)) errors.push(`symbol parentSymbolId unresolved: ${row.symbolId}`);
  }
  for (const row of references) {
    if (!isStableId(row.referenceId)) errors.push(`unstable referenceId: ${row.referenceId}`);
    if (!fileIds.has(row.fileId)) errors.push(`reference fileId unresolved: ${row.referenceId}`);
    if (row.resolutionState === "resolved" && !symbolIds.has(row.resolvedSymbolId)) errors.push(`reference resolvedSymbolId unresolved: ${row.referenceId}`);
    for (const candidate of row.candidateSymbolIds || []) {
      if (!symbolIds.has(candidate)) errors.push(`reference candidateSymbolId unresolved: ${row.referenceId}`);
    }
  }
  for (const row of calls) {
    if (!isStableId(row.callId)) errors.push(`unstable callId: ${row.callId}`);
    if (!fileIds.has(row.fileId)) errors.push(`call fileId unresolved: ${row.callId}`);
    if (row.resolutionState === "resolved" && row.resolvedCalleeSymbolId && !symbolIds.has(row.resolvedCalleeSymbolId)) errors.push(`call resolvedCalleeSymbolId unresolved: ${row.callId}`);
    if (row.calleeReferenceId && !referenceIds.has(row.calleeReferenceId)) errors.push(`call calleeReferenceId unresolved: ${row.callId}`);
    if (row.receiverReferenceId && !referenceIds.has(row.receiverReferenceId)) errors.push(`call receiverReferenceId unresolved: ${row.callId}`);
  }
  for (const row of assignments) {
    if (!isStableId(row.assignmentId)) errors.push(`unstable assignmentId: ${row.assignmentId}`);
    if (!fileIds.has(row.fileId)) errors.push(`assignment fileId unresolved: ${row.assignmentId}`);
    if (row.targetSymbolId && !symbolIds.has(row.targetSymbolId)) errors.push(`assignment targetSymbolId unresolved: ${row.assignmentId}`);
    if (row.valueReferenceId && !referenceIds.has(row.valueReferenceId)) errors.push(`assignment valueReferenceId unresolved: ${row.assignmentId}`);
  }
  for (const row of unknowns) {
    if (!isStableId(row.unknownId)) errors.push(`unstable unknownId: ${row.unknownId}`);
    if (row.fileId && !fileIds.has(row.fileId)) errors.push(`unknown fileId unresolved: ${row.unknownId}`);
  }

  const actualCounts = { files: files.length, imports: imports.length, symbols: symbols.length, references: references.length, calls: calls.length, assignments: assignments.length, unknowns: unknowns.length };
  for (const [key, value] of Object.entries(actualCounts)) {
    if (summary.counts?.[key] !== value) errors.push(`language summary count mismatch: ${key}`);
  }
  const resolutionCounts = countResolutionStates([...imports, ...references, ...calls, ...assignments]);
  for (const [key, value] of Object.entries(resolutionCounts)) {
    if (summary.resolutionCounts?.[key] !== value) errors.push(`language resolution count mismatch: ${key}`);
  }
  if (summary.canPresentAsCompleteGraph !== false) errors.push("language substrate canPresentAsCompleteGraph must be false");
  const requiredCaveat = "Language substrate is static evidence only. It is not runtime lineage, safe-edit proof, or a complete dependency graph.";
  if (!Array.isArray(summary.caveats) || !summary.caveats.includes(requiredCaveat)) errors.push("language substrate required caveat missing");

  return {
    present: true,
    verdict: errors.length === 0 ? "LANGUAGE_SUBSTRATE_VALIDATION_READY" : "NEEDS_LANGUAGE_SUBSTRATE_VALIDATION_FIX",
    counts: actualCounts,
    resolutionCounts,
    errors,
  };
}

function validateDataRayCodeContexts(assembler: any): any {
  const rows = assembler.data.dataRayCodeContexts || [];
  const dataRays = assembler.data.dataRays || [];
  const languageSymbols = assembler.data.languageSubstrate?.symbols || [];
  const rayIds = new Set(dataRays.map((row: any) => row.ray_id));
  const referenceIds = new Set(dataRays.map((row: any) => row.from_reference_id).filter(Boolean));
  const symbolsById = new Map(languageSymbols.map((row: any) => [row.symbolId, row]));
  const errors: string[] = [];
  function contains(range: any, loc: any): boolean {
    const startLine = Number(range?.startLine);
    const endLine = Number(range?.endLine);
    const rayLine = Number(loc?.startLine);
    if (!Number.isFinite(startLine) || !Number.isFinite(endLine) || !Number.isFinite(rayLine)) return false;
    if (startLine > rayLine || endLine < rayLine) return false;
    const rayColumn = Number(loc?.startColumn);
    if (Number.isFinite(rayColumn)) {
      const startColumn = Number(range?.startColumn);
      const endColumn = Number(range?.endColumn);
      if (rayLine === startLine && Number.isFinite(startColumn) && rayColumn < startColumn) return false;
      if (rayLine === endLine && Number.isFinite(endColumn) && rayColumn > endColumn) return false;
    }
    return true;
  }
  if (dataRays.length > 0 && rows.length !== dataRays.length) {
    errors.push(`code context count mismatch rays=${dataRays.length} rows=${rows.length}`);
  }
  for (const row of rows) {
    if (row.schemaVersion !== "akasha.data_ray_code_context.v0") errors.push(`schemaVersion mismatch ${row.dataRayId}`);
    if (!rayIds.has(row.dataRayId)) errors.push(`missing dataRayId ${row.dataRayId}`);
    if (row.sourceReferenceId && !referenceIds.has(row.sourceReferenceId)) errors.push(`sourceReferenceId not on DATA ray ${row.sourceReferenceId}`);
    const filePath = String(row.sourceFilePath || row.sourceLocation?.filePath || "");
    if (filePath.includes("\\") || path.isAbsolute(filePath)) errors.push(`invalid sourceFilePath ${filePath}`);
    const hasLine = Number.isFinite(Number(row.sourceLocation?.startLine)) && Number(row.sourceLocation?.startLine) > 0;
    if (row.codeContextLevel === "file_span_only" && !hasLine) errors.push(`file_span_only missing startLine ${row.dataRayId}`);
    if (row.sourceLocationStatus === "missing" && row.codeContextLevel !== "unresolved") errors.push(`missing span labeled ${row.codeContextLevel} ${row.dataRayId}`);
    if (row.codeContextLevel !== "enclosing_symbol" && (row.enclosingSymbolId || row.enclosingSymbolName || row.enclosingSymbolRange)) {
      errors.push(`enclosing symbol fields without enclosing_symbol context ${row.dataRayId}`);
    }
    if (row.codeContextLevel === "enclosing_symbol" && row.substrateBacked !== true) errors.push(`enclosing_symbol without substrateBacked ${row.dataRayId}`);
    if (row.codeContextLevel === "enclosing_symbol" && row.codeContextSubstrateBacked === false) errors.push(`enclosing_symbol with codeContextSubstrateBacked=false ${row.dataRayId}`);
    if (row.codeContextLevel === "enclosing_symbol") {
      // Enclosing-symbol join is language-specific: rust-sqlx -> scip_rust, others -> scip_typescript.
      const expectedTier = ["rust-sqlx", "rust-diesel", "rust-seaorm"].includes(String(row.sourceAdapterId)) ? "scip_rust" : "scip_typescript";
      const symbol: any = symbolsById.get(row.enclosingSymbolId);
      if (!symbol) errors.push(`enclosing_symbol missing substrate symbol ${row.dataRayId}`);
      if (row.substrateEvidenceTier !== expectedTier) errors.push(`enclosing_symbol must use ${expectedTier} tier ${row.dataRayId}`);
      if (symbol && symbol.path !== row.sourceFilePath) errors.push(`enclosing_symbol file mismatch ${row.dataRayId}`);
      if (symbol && !contains(row.enclosingSymbolRange || symbol.sourceLocation, row.sourceLocation)) errors.push(`enclosing_symbol range does not contain DATA ray span ${row.dataRayId}`);
      if (Array.isArray(row.joinDiagnostics) && row.joinDiagnostics.some((item: string) => String(item).startsWith("ambiguous_enclosing_symbol_tie"))) {
        errors.push(`ambiguous join emitted as enclosing_symbol ${row.dataRayId}`);
      }
    }
  }
  return {
    present: rows.length > 0,
    verdict: errors.length === 0 ? "DATA_RAY_CODE_CONTEXT_VALIDATION_READY" : "NEEDS_CODE_CONTEXT_SIDECAR_FIX",
    counts: {
      rows: rows.length,
      fileSpanOnly: rows.filter((row: any) => row.codeContextLevel === "file_span_only").length,
      fileOnly: rows.filter((row: any) => row.codeContextLevel === "file_only").length,
      unresolved: rows.filter((row: any) => row.codeContextLevel === "unresolved").length,
      enclosingSymbol: rows.filter((row: any) => row.codeContextLevel === "enclosing_symbol").length,
    },
    errors,
  };
}

function main(): void {
  const parsed = parseArgs();
  const { manifestPath, manifest } = loadBuildManifest(parsed.targetOptions);
  const assembler = createAgentContextAssembler(parsed.targetOptions);
  const idResolution = assembler.validateIdResolution();
  const evidenceResolution = assembler.validateEvidenceChainResolution();
  const languageSubstrate = validateLanguageSubstrate(assembler);
  const dataRayCodeContexts = validateDataRayCodeContexts(assembler);
  const expected = manifest.countsExpected || {};
  const actual = {
    fileTiles: assembler.data.fileTiles.length,
    moduleEdges: assembler.data.moduleEdges.length,
    dataObjects: assembler.data.dataStars.length,
    dataAttributes: assembler.data.dataAttributes.length,
    acceptedDataRays: assembler.data.dataRays.length,
    dataRayCodeContexts: assembler.data.dataRayCodeContexts.length,
  };
  const countMismatches = Object.entries(expected)
    .filter(([key, value]) => key in actual && (actual as any)[key] !== value)
    .map(([key, value]) => ({ key, expected: value, actual: (actual as any)[key] }));
  const requiredCaveats = assembler.constants.BASE_CAVEATS;
  const packets = [
    assembler.getRepoSummary(),
    assembler.getUnknowns(),
    assembler.data.fileTiles[0] ? assembler.getFileContext(assembler.data.fileTiles[0].file_id) : undefined,
    assembler.data.dataStars[0] ? assembler.getDataObjectContext(assembler.data.dataStars[0].data_object_id) : undefined,
    assembler.data.dataRays[0] ? assembler.getDataRayContext(assembler.data.dataRays[0].ray_id) : undefined,
    assembler.listReviewCandidates(5),
  ].filter(Boolean);
  const missingCaveats = packets
    .map((packet, index) => ({ index, packetType: packet.packetType, ok: requiredCaveats.every((c: string) => packet.caveats?.includes(c)) }))
    .filter((row) => !row.ok);
  const passed =
    countMismatches.length === 0 &&
    idResolution.missingRaySources.length === 0 &&
    idResolution.missingRayTargets.length === 0 &&
    evidenceResolution.unresolvedRefs === 0 &&
    languageSubstrate.errors.length === 0 &&
    dataRayCodeContexts.errors.length === 0 &&
    missingCaveats.length === 0 &&
    assembler.data.summary.canPresentAsCompleteGraph === false;
  const report = {
    verdict: passed ? "TARGET_VALIDATION_READY" : "NEEDS_TARGET_VALIDATION_FIX",
    manifest: path.relative(ROOT, manifestPath).replace(/\\/g, "/"),
    targetId: assembler.paths.targetId,
    generatedFromExistingArtifactsOnly: true,
    counts: { expected, actual, countMismatches },
    idResolution,
    evidenceResolution: {
      reviewCandidateEvidenceRefs: evidenceResolution.reviewCandidateEvidenceRefs,
      resolvedRefs: evidenceResolution.resolvedRefs,
      unresolvedRefs: evidenceResolution.unresolvedRefs,
    },
    languageSubstrate,
    dataRayCodeContexts,
    caveats: { requiredCaveats, missingCaveats },
    claimSemantics: {
      requiredBanner: assembler.data.summary.requiredBanner,
      canPresentAsCompleteGraph: assembler.data.summary.canPresentAsCompleteGraph,
    },
    confirmations: {
      noSourceScan: true,
      noExtractionRerun: true,
      noScipRerun: true,
      noGraphLayoutRegeneration: true,
      noAcceptedDataRaySemanticChange: true,
      noCandidateDataRaysAdded: true,
    },
  };
  writeOptional(parsed.out, report);
  console.log(JSON.stringify(report, null, 2));
  if (!passed) process.exitCode = 1;
}

main();
