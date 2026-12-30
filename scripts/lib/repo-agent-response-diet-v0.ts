import path from "node:path";
import {normalizeChainResponse} from './chain-response-contract-v3';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type DictKind = "paths" | "symbols" | "tiers" | "confidence" | "callKinds" | "roles";
type Dictionaries = Record<DictKind, string[]>;

export const REPO_AGENT_RESPONSE_DIET_VERSION = "akasha.repo_agent.response_diet.v2" as const;
export const PROVEN_CHAIN_ESTIMATED_TOKEN_CEILING = 24_000;
export const PROVEN_CHAIN_NODE_CEILING = 200;

const PATH_KEYS = new Set(["file", "filePath", "path", "callerDefFile", "implementorDefFile", "fromFile", "sourceFilePath", "section", "artifact"]);
const SYMBOL_KEYS = new Set(["symbolId", "callerSymbolId", "calleeSymbolId", "fromSymbolId", "enclosingSymbolId", "enclosingTopLevelSymbolId"]);
const ENUM_KEYS: Record<string, { dictionary: DictKind; output: string }> = {
  tier: { dictionary: "tiers", output: "tierCode" },
  evidenceTier: { dictionary: "tiers", output: "evidenceTierCode" },
  confidence: { dictionary: "confidence", output: "confidenceCode" },
  callKind: { dictionary: "callKinds", output: "callKindCode" },
  role: { dictionary: "roles", output: "roleCode" },
};
const SCHEMA_BUMPS: Record<string, string> = {
  "akasha.context_pack.v0": "akasha.context_pack.v1",
  "akasha.repo_agent.abstentions.v0": "akasha.repo_agent.abstentions.v1",
  "akasha.repo_agent.file_summary.v1": "akasha.repo_agent.file_summary.v2",
  "akasha.repo_agent.repo_overview.v1": "akasha.repo_agent.repo_overview.v2",
};

const OPERATION_TOOLS = new Set([
  "akasha_capabilities", "akasha_preview", "akasha_execute", "akasha_verify",
  "akasha_preview_patch", "akasha_execute_patch", "akasha_verify_patch",
  "akasha_preview_custom_operation", "akasha_execute_custom_operation", "akasha_verify_custom_operation",
]);

function operationCount(raw: any, names: string[], arrayNames: string[] = []): number | null {
  for (const name of names) if (typeof raw?.[name] === "number" && Number.isFinite(raw[name])) return raw[name];
  for (const name of arrayNames) if (Array.isArray(raw?.[name])) return raw[name].length;
  return null;
}

function operationAffectedFileCount(raw: any): number | null {
  if (typeof raw?.affectedFileCount === "number" && Number.isFinite(raw.affectedFileCount)) return raw.affectedFileCount;
  if (!["filesModified", "filesCreated", "filesDeleted", "filesRelocated", "actualChangedFiles", "affectedFiles"].some(name => Array.isArray(raw?.[name]))) return null;
  const values = ["filesModified", "filesCreated", "filesDeleted", "filesRelocated", "actualChangedFiles", "affectedFiles"]
    .flatMap((name) => Array.isArray(raw?.[name]) ? raw[name].flatMap((row: any) => typeof row === "string" ? [row] : [row.sourcePath, row.destinationPath].filter((p: unknown) => typeof p === "string")) : []);
  return new Set(values).size;
}

function hasOperationExecutionCounts(raw: any): boolean {
  return ["executedObligations", "executedCount", "textualEdits", "actualChangeCount", "affectedFileCount"]
    .some((name) => raw?.[name] !== undefined)
    || ["actualChangedFiles", "filesModified", "filesCreated", "filesDeleted", "filesRelocated", "affectedFiles"]
      .some((name) => Array.isArray(raw?.[name]));
}

function compactOperationProjection(raw: any, toolName: string): any {
  if (toolName === "akasha_capabilities") return {
    schemaVersion: "akasha.agent_operation_capabilities.v2",
    repositoryId: raw?.repoId ?? raw?.repositoryId ?? null,
    operationStatuses: raw?.matrix ?? raw?.capabilities ?? null,
    ...(raw?.rustTrust?{rustTrust:raw.rustTrust}:{}),
    ...(raw?.status ? {status:raw.status,target:raw.target??null,targetRef:raw.targetRef??null,language:raw.language??null,targetCapabilities:raw.targetCapabilities??null,...(raw.reason?{reason:raw.reason}:{})} : {}),
    setupProposal: Array.isArray(raw?.setupProposal) ? bounds(raw.setupProposal.map((row:any)=>({id:row.id,status:row.status,reason:row.reason,risk:row.risk,enables:row.enables,mutatesTarget:row.mutatesTarget})),raw.setupProposal.length) : raw?.setupProposal ?? null,
  };
  const candidates = Array.isArray(raw?.candidates) ? raw.candidates : [];
  const unknownRows = candidates.filter((row: any) => row?.state === "UNKNOWN").slice(0, 5).map((row: any) => ({ candidateId: row.candidateId ?? row.id ?? null, reason: row.reason ?? row.reasonCode ?? row.unknownReason ?? "unknown" }));
  const isPreview = toolName.includes("preview");
  const summary = raw?.summary ?? null;
  const count = (key: string, names: string[], arrays: string[] = []): number | null => summary ? summary[key] ?? null : operationCount(raw, names, arrays);
  const unknownTotal = count("unknown", ["unknown"]);
  if (isPreview) return {
    schemaVersion: "akasha.agent_operation_preview.v2",
    planId: raw?.planId ?? null,
    patchPlanId: raw?.patchPlanId ?? null,
    planSha: raw?.patchPlanSha256 ?? raw?.patchPlanSha ?? raw?.planSha256 ?? raw?.planSha ?? null,
    operation: raw?.operation ?? raw?.operationFamily ?? raw?.customOperation?.name ?? null,
    target: raw?.target ?? raw?.intent?.target ?? raw?.operationIntent?.target ?? null,
    summary,
    // Agent projection carries accounting, not the full Mosaic candidate payload.
    projectionReconciliation: raw?.mosaicProjection?.reconciliation ?? null,
    counts: {
      candidates: count("candidateCount", ["candidateCount"], ["candidates"]),
      mustChange: count("mustChange", ["mustChange", "must_change"]),
      protected: count("doNotTouch", ["doNotTouch", "dnt", "protected"]),
      unknown: unknownTotal,
      alreadyCompliant: count("alreadyCompliant", ["alreadyCompliant", "compliant"]),
      affectedFiles: count("affectedFiles", ["affectedFileCount"], ["affectedFiles"]),
      recipes: count("rawRecipes", ["rawRecipeCount", "recipeCount"]),
      pathActions: count("pathActions", ["pathActionCount", "pathActions"], ["pathActions"]),
    },
    semanticClosure: closureAccounting(raw?.semanticClosure ?? raw?.candidateUniverseSummary),
    executionReadiness: raw?.executionReadiness ?? raw?.readiness ?? null,
    validationSummary: raw?.validationSummary ?? (raw?.validationPlan ? { stepCount: operationCount(raw.validationPlan, ["stepCount"], ["steps"]) } : null),
    unknowns: { rows: unknownRows, shown: unknownRows.length, total: unknownTotal, truncated: unknownTotal === null ? null : unknownTotal > unknownRows.length },
  };
  const hasExecutionCounts = hasOperationExecutionCounts(raw);
  return {
    schemaVersion: "akasha.agent_operation_receipt.v2",
    receiptId: raw?.receiptId ?? raw?.id ?? null,
    planId: raw?.patchPlanId ?? raw?.planId ?? null,
    status: raw?.status ?? raw?.validationResult?.status ?? null,
    receiptShaValid: typeof raw?.receiptShaValid==='boolean' ? raw.receiptShaValid : null,
    // Verification-only responses do not repeat execution counts. Null is honest;
    // zero would overwrite the preceding execution receipt with a false claim.
    executed: hasExecutionCounts ? operationCount(raw, ["executedObligations", "executedCount", "textualEdits", "actualChangeCount"], ["actualChangedFiles"]) : null,
    affectedFiles: hasExecutionCounts ? operationAffectedFileCount(raw) : null,
    protectedMutations: operationCount(raw, ["protectedMutations"]),
    outOfScopeMutations: operationCount(raw, ["outOfScopeMutations"]),
    validation: raw?.validationResult ? { status: raw.validationResult.status ?? null, passed: raw.validationResult.passed ?? null, failedStep: raw.validationResult.failedStep ?? null } : raw?.validation ?? null,
    failure: raw?.failure ? { code: raw.failure.code ?? null, message: String(raw.failure.message ?? "").slice(0, 500) } : null,
  };
}

const clone = (value: unknown): any => JSON.parse(JSON.stringify(value));
const ref = (values: string[], value: string): number => {
  const existing = values.indexOf(value);
  if (existing >= 0) return existing;
  values.push(value);
  return values.length - 1;
};
const bounds = (rows: any[], total: number, truncated = total > rows.length): Record<string, unknown> => ({ rows, shown: rows.length, total, truncated });
function closureAccounting(raw:any):any {
  if(raw==null)return null;
  // Preserve authoritative scalar accounting, not nested provider universes.
  return Object.fromEntries(Object.entries(raw).filter(([,value])=>value===null||['string','number','boolean'].includes(typeof value)));
}

/** Agent transport only. Internal paths remain in local receipts, never in context. */
function agentText(value:string):string {
  if(/^(?:[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|tmp|var|private|mnt)\/)/.test(value))return '[internal path omitted]';
  return value.replace(/(?:[A-Za-z]:[\\/]|\/(?:Users|home|tmp|var|private|mnt)\/)[^\s"'<>]*/g,'[internal path omitted]');
}

function collapseLimitContainers(value: any): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) { value.forEach(collapseLimitContainers); return; }
  if (Array.isArray(value.rows) && value.limit && typeof value.limit === "object") {
    value.shown = value.rows.length;
    value.total = Number(value.limit.total ?? value.rows.length);
    value.truncated = Boolean(value.limit.truncated ?? value.total > value.shown);
    if (Number(value.limit.beyond ?? 0) > 0) value.beyond = Number(value.limit.beyond);
    delete value.limit;
  }
  for (const child of Object.values(value)) collapseLimitContainers(child);
}

function edgeIdentity(edge: any): string {
  return String(edge?.edge_id ?? edge?.edgeId ?? `${edge?.evidenceRef?.artifact ?? ""}:${edge?.evidenceRef?.row ?? ""}`);
}

function nodeIdentities(edges: any[]): Set<string> {
  const out = new Set<string>();
  for (const edge of edges) {
    for (const node of [edge?.caller, edge?.callee]) {
      const id = String(node?.symbolId ?? node?.name ?? "");
      if (id) out.add(id);
    }
  }
  return out;
}

function prepareCollections(rawInput: unknown, toolName: string): any {
  const raw = OPERATION_TOOLS.has(toolName) ? compactOperationProjection(clone(rawInput), toolName) : toolName==='akasha_proven_chain' ? normalizeChainResponse(clone(rawInput)) : clone(rawInput);
  if (toolName === "akasha_proven_chain" && Array.isArray((rawInput as any)?.__allEdges)) raw.edges = clone((rawInput as any).__allEdges);
  if (typeof raw?.schemaVersion === "string") raw.schemaVersion = SCHEMA_BUMPS[raw.schemaVersion] ?? raw.schemaVersion;
  if(toolName==='akasha_resolve_target'&&Array.isArray(raw.choices)){
    raw.choices=raw.choices.slice(0,3).map((row:any)=>({targetRef:row.targetRef,displayName:row.displayName,language:row.language,kind:row.kind,location:row.location}));
    raw.shown=raw.choices.length;raw.truncated=Number.isInteger(raw.total)?raw.total>raw.shown:null;
  }

  if (raw?.sameNameOtherDefs && Array.isArray(raw.sameNameOtherDefs)) {
    const meta = raw.sameNameOtherDefsLimit ?? {};
    raw.sameNameOtherDefs = bounds(raw.sameNameOtherDefs, Number(raw.sameNameOtherDefsCount ?? meta.total ?? raw.sameNameOtherDefs.length), Boolean(meta.truncated));
    delete raw.sameNameOtherDefsCount;
    delete raw.sameNameOtherDefsLimit;
  }

  if (toolName === "akasha_who_calls" || toolName === "akasha_context_card") {
    for (const key of ["hop1", "hop2"]) {
      const rows = Array.isArray(raw[key]) ? raw[key] : [];
      const meta = raw?.limits?.[key] ?? {};
      raw[key] = bounds(rows, Number(meta.total ?? rows.length), Boolean(meta.truncated));
    }
    if (raw?.dispatch && Array.isArray(raw.dispatch.rows)) {
      const meta = raw?.limits?.dispatch ?? {};
      Object.assign(raw.dispatch, { shown: raw.dispatch.rows.length, total: Number(meta.total ?? raw.dispatch.rows.length), truncated: Boolean(meta.truncated) });
    }
    if (raw?.abstains && Array.isArray(raw.abstains.coordinateRows)) {
      const rows = raw.abstains.coordinateRows;
      const meta = raw?.limits?.abstains ?? {};
      raw.abstains.coordinateRows = bounds(rows, Number(meta.coordinateEligible ?? meta.total ?? rows.length), Boolean(meta.truncated));
    }
    delete raw.limits;
    delete raw.size;
  }

  if (toolName === "akasha_abstentions" && Array.isArray(raw?.rows)) {
    raw.rows = bounds(raw.rows, Number(raw.total ?? raw.rows.length), Boolean(raw.truncated));
    delete raw.total;
    delete raw.truncated;
    raw.contract = { typedUnknown: true, canPresentAsCompleteGraph: false, notClaimed: "unresolved evidence is not a concrete CALLS edge" };
    for (const row of raw.rows.rows) { delete row.not_claimed; delete row.canPresentAsCompleteGraph; }
    delete raw.typedUnknown;
  }

  if (Array.isArray(raw?.candidates)) {
    const meta = raw.candidateLimit ?? {};
    const total = Number(raw.candidateTotal ?? meta.total ?? raw.candidates.length);
    raw.candidates = bounds(raw.candidates, total, Boolean(meta.truncated ?? total > raw.candidates.length));
    delete raw.candidateLimit;
    delete raw.candidateTotal;
  }

  if (toolName === "akasha_file_summary") {
    if (raw?.abstentions && Array.isArray(raw.abstentions.examples)) {
      raw.abstentions.examples = bounds(raw.abstentions.examples, Number(raw.abstentions.total ?? raw.abstentions.examples.length), Boolean(raw.abstentions.examplesTruncated));
      delete raw.abstentions.examplesTruncated;
    }
  }

  if (toolName === "akasha_repo_overview" && Array.isArray(raw?.topHubs)) {
    raw.topHubs = bounds(raw.topHubs, Number(raw.topHubsTotal ?? raw.topHubs.length), Number(raw.topHubsTotal ?? raw.topHubs.length) > raw.topHubs.length);
    delete raw.topHubsTotal;
  }

  if (toolName === "akasha_proven_chain") {
    if (raw.status !== 'RESOLVED') return raw; // No traversal occurred; missing is not zero edges.
    const allEdges = Array.isArray(raw?.edges) ? raw.edges : [];
    allEdges.sort((a: any, b: any) => Number(b?.callCount ?? 0) - Number(a?.callCount ?? 0) || edgeIdentity(a).localeCompare(edgeIdentity(b)));
    const totalEdges = Number(raw?.limits?.edges?.total ?? allEdges.length);
    raw.edges = bounds(allEdges.slice(0, PROVEN_CHAIN_NODE_CEILING), totalEdges, totalEdges > Math.min(allEdges.length, PROVEN_CHAIN_NODE_CEILING));
    raw.chainCeiling = { estimatedTokens: PROVEN_CHAIN_ESTIMATED_TOKEN_CEILING, nodes: PROVEN_CHAIN_NODE_CEILING, deterministicOrder: "callCount_desc_then_evidence_edge_identity" };
    delete raw.limits?.edges;
    if (raw?.limits && !Object.keys(raw.limits).length) delete raw.limits;
  }

  collapseLimitContainers(raw);
  return raw;
}

function compactValue(value: any, dictionaries: Dictionaries, parent?: any): any {
  if(typeof value==='string')return agentText(value);
  if (Array.isArray(value)) return value.map((row) => compactValue(row, dictionaries));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, original] of Object.entries(value)) {
    if (key === "runRoot") {
      if (typeof original === "string") out.rootId = path.posix.basename(original.replaceAll('\\','/'));
      continue;
    }
    if (key === "sourcePath") continue;
    if (key === "zeroHit" && typeof (value as any).hitCount === "number") continue;
    if (key === "excludedReason" && original == null) continue;
    if ((key === "file") && value.definition?.file === original) continue;
    if (PATH_KEYS.has(key) && typeof original === "string") {
      out[`${key}Ref`] = ref(dictionaries.paths, agentText(original.replaceAll("\\", "/")));
      continue;
    }
    if (SYMBOL_KEYS.has(key) && typeof original === "string") {
      out[`${key}Ref`] = ref(dictionaries.symbols, original);
      continue;
    }
    const enumSpec = Object.hasOwn(ENUM_KEYS, key) ? ENUM_KEYS[key] : undefined;
    if (enumSpec && typeof original === "string") {
      out[enumSpec.output] = ref(dictionaries[enumSpec.dictionary], original);
      continue;
    }
    if ((key === "artifacts" || key === "provenance") && Array.isArray(original) && original.every((row) => typeof row === "string")) {
      out[`${key}PathRefs`] = original.map((row) => ref(dictionaries.paths, agentText(String(row).replaceAll("\\", "/"))));
      continue;
    }
    out[key] = compactValue(original, dictionaries, value);
  }
  return out;
}

function dietObject(raw: unknown, toolName: string): any {
  const prepared = prepareCollections(raw, toolName);
  const dictionaries: Dictionaries = { paths: [], symbols: [], tiers: [], confidence: [], callKinds: [], roles: [] };
  const compact = compactValue(prepared, dictionaries);
  compact.responseDiet = { version: REPO_AGENT_RESPONSE_DIET_VERSION, dictionaries: Object.fromEntries(Object.entries(dictionaries).filter(([, rows]) => rows.length)) };
  return compact;
}

function enforceChainCeiling(raw: unknown, toolName: string): any {
  let compact = dietObject(raw, toolName);
  if (toolName !== "akasha_proven_chain" || !Array.isArray(compact?.edges?.rows)) return compact;
  const sourceEdges = Array.isArray((raw as any)?.__allEdges) ? (raw as any).__allEdges : (raw as any)?.edges ?? [];
  const totalNodeCount = nodeIdentities(sourceEdges).size;
  while (compact.edges.rows.length && Math.ceil(Buffer.byteLength(JSON.stringify(compact), "utf8") / 4) > PROVEN_CHAIN_ESTIMATED_TOKEN_CEILING) {
    const shortened = clone(raw);
    const keep = compact.edges.rows.length - 1;
    shortened.edges = [...sourceEdges].sort((a: any, b: any) => Number(b?.callCount ?? b?.callSites?.length ?? 0) - Number(a?.callCount ?? a?.callSites?.length ?? 0) || edgeIdentity(a).localeCompare(edgeIdentity(b))).slice(0, keep);
    compact = dietObject(shortened, toolName);
  }
  const shownNodeCount = nodeIdentities(decodeRepoAgentResponse(compact)?.edges?.rows ?? []).size;
  if (shownNodeCount < totalNodeCount || compact.edges.truncated) {
    compact.chainDigest = `chain truncated: ${shownNodeCount} of ${totalNodeCount} nodes expanded, ceiling ${PROVEN_CHAIN_ESTIMATED_TOKEN_CEILING}`;
    compact.edges.truncated = true;
  }
  return compact;
}

export function compactRepoAgentResponse(raw: unknown, toolName: string): any {
  return enforceChainCeiling(raw, toolName);
}

export function serializeRepoAgentResponse(raw: unknown, toolName: string): string {
  return JSON.stringify(compactRepoAgentResponse(raw, toolName));
}

export function decodeRepoAgentResponse(compact: any): any {
  const dictionaries = compact?.responseDiet?.dictionaries ?? {};
  const reverseEnums: Record<string, { key: string; rows: string[] }> = {
    tierCode: { key: "tier", rows: dictionaries.tiers ?? [] },
    evidenceTierCode: { key: "evidenceTier", rows: dictionaries.tiers ?? [] },
    confidenceCode: { key: "confidence", rows: dictionaries.confidence ?? [] },
    callKindCode: { key: "callKind", rows: dictionaries.callKinds ?? [] },
    roleCode: { key: "role", rows: dictionaries.roles ?? [] },
  };
  const visit = (value: any): any => {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== "object") return value;
    const out: Record<string, unknown> = {};
    for (const [key, original] of Object.entries(value)) {
      if (key === "responseDiet") continue;
      if (reverseEnums[key] && typeof original === "number") { out[reverseEnums[key]!.key] = reverseEnums[key]!.rows[original]; continue; }
      if (key.endsWith("Ref") && typeof original === "number") {
        const base = key.slice(0, -3);
        out[base] = SYMBOL_KEYS.has(base) ? dictionaries.symbols?.[original] : dictionaries.paths?.[original];
        continue;
      }
      if (key.endsWith("PathRefs") && Array.isArray(original)) { out[key.slice(0, -8)] = original.map((row) => dictionaries.paths?.[Number(row)]); continue; }
      out[key] = visit(original);
    }
    return out;
  };
  return visit(compact);
}
