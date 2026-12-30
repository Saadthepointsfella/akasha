// Thin host-neutral MCP entry for the Akasha Topology Reader + deterministic /autocomplete.
//
// Wraps the PURE reader library (mcp-topology-reader-v0.ts) as MCP tools over the same stdio
// JSON-RPC transport as akasha-readonly-mcp-v0.ts. Akasha calls NO LLM and infers NOTHING; these
// tools serve deterministic static context and record clearly labeled ai_inferred annotations on a
// separate tier. Default tier is `verified` (excludes inferred).

import { Buffer } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import { stdin, stdout } from "node:process";
import {
  readVerifiedTopology,
  listUnknowns,
  autocomplete,
  writeInferred,
  readInferred,
  type AutocompleteScope,
} from "./mcp-topology-reader-v0";
import { readCurrent, resolveCurrentRunRoot, dogfoodEnvelope, type DogfoodCurrent } from "./dogfood-current-contract-v0";
import { resolveDogfoodCurrentSelection, validateDogfoodCurrent, dogfoodStartupEvent } from "./dogfood-serve-resolver-v0";
import { buildSymbolGraph, symbolDefinition, whatItCalls, whoCalls, references as graphReferences, reachability, graphSummary, type SymbolGraph } from "./akasha-call-graph-v0";
import { dataAccessFor, orientationPacket, unknownsNear, type Scope } from "./akasha-data-access-packets-v0";
import { getNeighbors, subgraphAround, fileGrainImpactSurface, gapsNear, contextForChange, presenceNeighbors, functionsTouchingTable, shortestVerifiedPath, dbFunctionTableEffects, callsTraversal, callersOf, calleesOf, functionImpactSurface } from "./file-grain-verified-neighbors-v0";
import { changeCriterionContext, type CriterionKind } from "./change-criterion-context-pack-v0";
import { proposeResolution } from "./propose-verify-resolution-v0";
import { buildProposals, fillInferred, listInferredStatus, compareAfterRescan, requestVerificationRescan, promoteVerifiedScan, keepInferredOnly, discardFill } from "./autocomplete-inference-loop-v0";
import { queryGapCapabilitySurface } from "./gap-capability-surface-v0";
import { describeProposeResolution, describeFillInferred, describeWriteInferred } from "./lib/gap-capability-registry-v0";
import { capabilitiesPayload } from "./lib/akasha-onboard-registry-v0";
import { createTransplantMcpTools } from "./transplant-mcp-tools-v0";

// Slim projections for the agent-facing MCP layer (the rich reader API stays for programmatic use).
// caveats ONCE in the envelope; per-row padding dropped; bulk → counts + drill-down IDs.
const VT_CAVEAT = "Static verified evidence only. unknown=analysis stopped, not absence. canPresentAsCompleteGraph:false.";
function slimVerifiedTopology(vt: any): any {
  const SYM_CAP = 8;
  return {
    surface: "verified_topology", targetId: vt.targetId, renderState: vt.renderState, canPresentAsCompleteGraph: false,
    stacks: vt.stacks.map((s: any) => ({ stack: s.stack, syntaxEvidenceTier: s.syntaxEvidenceTier, semanticEvidenceTier: s.semanticEvidenceTier, mergedRowCount: s.mergedRowCount, resolvedRowCount: s.resolvedRowCount })),
    acceptedDataRayCount: vt.acceptedDataRays.length,
    provenCodeContextJoinCount: vt.provenCodeContextJoins.length,
    resolvedSymbolCount: vt.resolvedSymbols.length,
    resolvedSymbolsSample: vt.resolvedSymbols.slice(0, SYM_CAP).map((r: any) => ({ symbolId: r.mergedId, name: r.name, kind: r.kind, file: r.file })),
    resolvedSymbolsTruncated: vt.resolvedSymbols.length > SYM_CAP,
    note: "Bulk symbol/ray detail via data_access_for or symbol_definition; this is a slim overview.",
    caveats: [VT_CAVEAT],
  };
}
function slimUnknowns(u: any): any {
  return {
    surface: "list_unknowns", targetId: u.targetId, tier: u.surface, canPresentAsCompleteGraph: false, totalUnknowns: u.totalUnknowns, returned: u.ranked.length, truncated: u.truncated,
    roleDistribution: u.roleDistribution, roleSidecarPresent: u.roleSidecarPresent,
    items: u.ranked.map((r: any) => {
      const o: any = { unknownId: r.unknownId, name: (r.observedEvidence || {}).observedName || undefined, file: r.file, line: (r.range || {}).startLine, role: r.unknownRole, hotnessScore: r.hotnessScore ?? undefined, hotnessKind: r.hotnessKind === "none" ? undefined : r.hotnessKind };
      // verified_plus_inferred ONLY: surface the opt-in ai_inferred annotations, clearly labeled.
      if (Array.isArray(r.inferredAnnotations) && r.inferredAnnotations.length) {
        o.inferredAnnotations = r.inferredAnnotations.map((a: any) => ({ tier: "ai_inferred", provenance: "ai_inferred", verified: false, accepted: false, inferredTableName: a.inferredTableName ?? a.inferredValue ?? null, status: a.status ?? null, confidence: a.confidence ?? null }));
      }
      for (const k of Object.keys(o)) if (o[k] == null) delete o[k]; return o;
    }),
    note: "Role-ranked (data_relevant_gap first). For a scoped list prefer unknowns_near{file}. ai_inferred shown only on tier=verified_plus_inferred.",
    caveats: ["unknown=analysis stopped here, not absence. Static only. canPresentAsCompleteGraph:false."],
  };
}

// Call-graph is built per call from the resolved target. Cached by target path so repeated calls in
// one session are fast; a promotion changes the target path, so the cache never serves a stale run.
const graphCache = new Map<string, SymbolGraph>();
function graphFor(target: string): SymbolGraph {
  let g = graphCache.get(target);
  if (!g) { g = buildSymbolGraph(target); graphCache.set(target, g); }
  return g;
}
function graphInput(input: any): any { return { symbolId: maybeString(input, "symbolId") || undefined, filePath: maybeString(input, "filePath") || undefined, line: typeof input?.line === "number" ? input.line : undefined, column: typeof input?.column === "number" ? input.column : undefined, limit: typeof input?.limit === "number" ? input.limit : undefined, direction: maybeString(input, "direction") || undefined, depth: typeof input?.depth === "number" ? input.depth : undefined }; }

type JsonRpcRequest = { jsonrpc?: "2.0"; id?: string | number | null; method?: string; params?: any };
type ToolSpec = { name: string; description: string; inputSchema: Record<string, any>; handler: (input: any) => any };

// ---- Dogfood mode: serve ONLY the promoted current.json run, stamping the dogfood envelope on
// every response. The `target` input is ignored/overridden so MCP can never default to a stale
// path. repo_id/scan_run_id/commit_sha/generated_at/render_state +
// canPresentAsCompleteGraph are on every response.
//
// LIVE REFRESH (no-stale gate): current.json is re-read and the run root + envelope re-resolved on
// EVERY tool call. A promotion (commit A -> B) into a RUNNING server is served without restart.
// The per-call re-read is a tiny JSON file; the reader already re-scans merged rows per call, so
// this adds negligible cost. If current.json becomes missing/unreadable/!succeeded mid-run, the
// call FAILS LOUD — it never silently falls back to a stale run or to a default (there is no default
// target anywhere in this server).
export function createDogfoodTopologyMcpTools(currentPath: string): ToolSpec[] {
  // Fail loud at startup: the pointer must exist and name a succeeded run.
  const boot = requireSucceededCurrent(currentPath);

  // Resolve the LIVE pointer on every call so A->B promotions are served without a restart.
  const live = (): { target: string; envelope: Record<string, any> } => {
    const current = requireSucceededCurrent(currentPath);
    return { target: resolveCurrentRunRoot(current), envelope: dogfoodEnvelope(current) };
  };
  const stamp = (envelope: Record<string, any>, result: any) => {
    if (result && typeof result === "object" && !Array.isArray(result)) {
      // Generic tools add a target-derived `_meta`. Dogfood has the stronger promoted-current
      // envelope, so discard the generic copy instead of returning two competing provenances.
      const body = { ...result };
      delete body._meta;
      return { ...envelope, dogfood: true, ...body };
    }
    return { ...envelope, dogfood: true, result };
  };

  const topologyTools = createTopologyAutocompleteMcpTools().map((tool) => ({
    ...tool,
    description: `[dogfood:${boot.repoId}@${boot.source.commitSha.slice(0, 10)}] ${tool.description}`,
    handler: (input: any) => {
      const { target, envelope } = live();
      return stamp(envelope, tool.handler({ ...input, target }));
    },
  }));

  const transplantTools = createTransplantMcpTools(() => live().target).map((tool) => ({
    ...tool,
    description: `[dogfood:${boot.repoId}@${boot.source.commitSha.slice(0, 10)}] ${tool.description}`,
    handler: (input: any) => {
      const { target, envelope } = live();
      const boundTool = createTransplantMcpTools(() => target).find((candidate) => candidate.name === tool.name)!;
      return stamp(envelope, boundTool.handler(input));
    },
  }));

  return [...topologyTools, ...transplantTools];
}

/** Read current.json and HARD-FAIL unless it exists and is a succeeded run. Never returns a stale or default fallback. */
function requireSucceededCurrent(currentPath: string): DogfoodCurrent {
  const current = readCurrent(currentPath);
  if (!current) throw new Error(`Dogfood current pointer not found or unreadable: ${currentPath} (refusing to serve any default)`);
  if (current.status !== "succeeded") throw new Error(`Dogfood current.json is not a succeeded run (status=${(current as any).status}): ${currentPath} (refusing to serve a stale run)`);
  return current;
}

function requireString(input: any, key: string): string {
  const v = input?.[key];
  if (typeof v !== "string" || v.trim().length === 0) throw new Error(`Missing required string input: ${key}`);
  return v;
}

function maybeString(input: any, key: string): string | undefined {
  const v = input?.[key];
  return typeof v === "string" && v.trim().length > 0 ? v : undefined;
}

// R7 provenance: stamp a `_meta` envelope (repo_id/scan_run_id/commit_sha/canPresentAsCompleteGraph:false)
// onto every generic-mode response that doesn't already carry one (the pack tool already does). Read-only:
// reads the target's scan manifest. Never overwrites an existing _meta/canPresentAsCompleteGraph.
function genericMeta(target: string | undefined): Record<string, any> {
  if (!target) return { canPresentAsCompleteGraph: false };
  try {
    const root = path.isAbsolute(target) ? target : path.join(process.cwd(), target);
    const m = JSON.parse(fs.readFileSync(path.join(root, "repo-scan-manifest.v0.json"), "utf8"));
    const repo = m.repo || {};
    return { repo_id: String(m.repoId || m.repo_id || repo.safeRepoSlug || "repo"), scan_run_id: String(m.scanRunId || m.scan_run_id || ""), commit_sha: String(m.commit_sha || m.commitSha || repo.commit || repo.commitSha || "unknown"), canPresentAsCompleteGraph: false };
  } catch { return { canPresentAsCompleteGraph: false }; }
}
function withGenericMeta(tool: ToolSpec): ToolSpec {
  return { ...tool, handler: (input: any) => {
    const r = tool.handler(input);
    if (r && typeof r === "object" && !Array.isArray(r) && !("_meta" in r)) return { ...r, _meta: genericMeta(maybeString(input, "target")) };
    return r;
  } };
}

export function createTopologyAutocompleteMcpTools(): ToolSpec[] {
  const tools: ToolSpec[] = [
    {
      name: "akasha.verified_topology",
      description: "SLIM verified-topology overview (statically proven; trust over model recall). Counts + a small resolved-symbol sample; bulk detail via data_access_for/symbol_definition. verified=proven, never ai_inferred. canPresentAsCompleteGraph:false. Prefer orientation() at connect-time and data_access_for before editing data-touching code.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target"], properties: { target: { type: "string" } } },
      handler: (input) => slimVerifiedTopology(readVerifiedTopology(requireString(input, "target"))),
    },
    {
      name: "akasha.list_unknowns",
      description: "Repo-grain list of unknown stop-points (unknown=analysis stopped here, NOT proof of absence), role-ranked (data_relevant_gap first), caveats once, slim rows + drill-down IDs. Bounded: limit (default 50, max 500); totalUnknowns+truncated always reported. For unknowns near a specific edit, PREFER unknowns_near{file} (much smaller). tier=verified (default) excludes ai_inferred.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target"], properties: { target: { type: "string" }, tier: { type: "string", enum: ["verified", "verified_plus_inferred"] }, limit: { type: "number", minimum: 1, maximum: 500 }, scopeFile: { type: "string" }, scopeModule: { type: "string" } } },
      handler: (input) => slimUnknowns(listUnknowns(requireString(input, "target"), {
        tier: input?.tier === "verified_plus_inferred" ? "verified_plus_inferred" : "verified",
        limit: typeof input?.limit === "number" ? input.limit : undefined,
        scope: maybeString(input, "scopeFile") ? { file: input.scopeFile } : maybeString(input, "scopeModule") ? { module: input.scopeModule } : undefined,
      })),
    },
    {
      name: "akasha.orientation",
      description: "CONNECT-TIME routing map — CALL THIS FIRST. Freshness envelope + the data map (DATA objects/tables, ray counts per file, top data-touching files/symbols, unknownRole summary) + a contract paragraph teaching the tiers (verified/unknown/ai_inferred/code_context_gap). <=600 tokens. Tells you which scopes to drill into with data_access_for. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target"], properties: { target: { type: "string" } } },
      handler: (input) => orientationPacket(requireString(input, "target")),
    },
    {
      name: "akasha.data_access_for",
      description: "PRE-EDIT GROUNDING — call BEFORE editing a data-touching symbol/file (or one that calls into one). One packet for a scope {kind:'symbol'|'file'|'table'|'dataObject', id}: the accepted DATA rays it performs, tables touched, BLAST RADIUS (other code touching the same tables, via the reverse index), and adjacent role-ranked unknowns. codeContext is honest: proven_enclosing_symbol (scip-backed, rust/ts) OR code_context_gap (e.g. Python ORM rays where the ray is accepted but the enclosing symbol is NOT provable — never fabricated). verified, never ai_inferred. <=800 tokens typical; bulk via drill-down IDs. canPresentAsCompleteGraph:false. Bad scope returns an actionable error, not a stack trace.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "kind", "id"], properties: { target: { type: "string" }, kind: { type: "string", enum: ["symbol", "file", "table", "dataObject"] }, id: { type: "string" } } },
      handler: (input) => dataAccessFor(requireString(input, "target"), { kind: requireString(input, "kind") as any, id: requireString(input, "id") } as Scope),
    },
    // ---- File-Grain Verified Neighbors v0 (read-only traversal over existing context-feeder assets) ----
    {
      name: "akasha.get_neighbors",
      description: "FILE-GRAIN verified neighbors around a canonical node (file/data_object/...). Verified edges (ACCESSES file->table, INVOKES file->db_function, HAS_GAP, HAS_SECURITY_PRIMITIVE, HAS_SCALABILITY_PRIMITIVE) + known gaps, in the common traversal envelope. grain is always present; DATA access is file-grain (never function-grain in v0). CALLS/REFERENCES return an honest unavailable block. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "nodeId"], properties: { target: { type: "string" }, nodeId: { type: "string" }, edgeTypes: { type: "array", items: { type: "string" } }, direction: { type: "string", enum: ["incoming", "outgoing", "both"] }, limit: { type: "number", minimum: 1, maximum: 200 } } },
      handler: (input) => getNeighbors(requireString(input, "target"), requireString(input, "nodeId"), { edgeTypes: Array.isArray(input?.edgeTypes) ? input.edgeTypes : undefined, direction: maybeString(input, "direction") || undefined, limit: typeof input?.limit === "number" ? input.limit : undefined }),
    },
    {
      name: "akasha.subgraph_around",
      description: "Token-bounded file/table subgraph around a node (hops 1-2 across EXISTING ACCESSES edges only; no synthesis, no CALLS/function hops). Caps populate omitted_due_to_budget. Common envelope; grain file/table. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "nodeId"], properties: { target: { type: "string" }, nodeId: { type: "string" }, hops: { type: "number", minimum: 1, maximum: 2 }, edgeTypes: { type: "array", items: { type: "string" } }, maxEdges: { type: "number", minimum: 1, maximum: 500 } } },
      handler: (input) => subgraphAround(requireString(input, "target"), requireString(input, "nodeId"), { hops: typeof input?.hops === "number" ? input.hops : undefined, edgeTypes: Array.isArray(input?.edgeTypes) ? input.edgeTypes : undefined, budget: { maxEdges: typeof input?.maxEdges === "number" ? input.maxEdges : undefined } }),
    },
    {
      name: "akasha.file_grain_impact_surface",
      description: "FILE-GRAIN impact surface for a data object/table: files touching it + DATA-ray evidence + adjacent gaps. NOT a complete impact graph; functions touching the table are NOT resolved in v0 (file_span_only rays). Common envelope, grain file. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "dataObjectId"], properties: { target: { type: "string" }, dataObjectId: { type: "string" }, maxFiles: { type: "number", minimum: 1, maximum: 500 } } },
      handler: (input) => fileGrainImpactSurface(requireString(input, "target"), requireString(input, "dataObjectId"), { budget: { maxFiles: typeof input?.maxFiles === "number" ? input.maxFiles : undefined } }),
    },
    {
      name: "akasha.gaps_near",
      description: "Known gaps (unknown = analysis stopped here, NOT proof of absence) as HAS_GAP edges + known_gaps, in the common envelope. Truncation normalizes into omitted_due_to_budget. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "nodeId"], properties: { target: { type: "string" }, nodeId: { type: "string" }, limit: { type: "number", minimum: 1, maximum: 200 } } },
      handler: (input) => gapsNear(requireString(input, "target"), requireString(input, "nodeId"), { limit: typeof input?.limit === "number" ? input.limit : undefined }),
    },
    {
      name: "akasha.context_for_change",
      description: "Agent change-context for a node assembled through the traversal envelope: verified file-grain neighbors + gaps + presence evidence. Does NOT claim safe edit, complete blast radius, function-grain impact, or runtime lineage. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "nodeId"], properties: { target: { type: "string" }, nodeId: { type: "string" }, changeType: { type: "string" }, maxEdges: { type: "number", minimum: 1, maximum: 200 } } },
      handler: (input) => contextForChange(requireString(input, "target"), requireString(input, "nodeId"), { changeType: maybeString(input, "changeType") || undefined, budget: { maxEdges: typeof input?.maxEdges === "number" ? input.maxEdges : undefined } }),
    },
    {
      name: "akasha.presence_neighbors",
      description: "Nearby security/scalability PRIMITIVE PRESENCE edges (HAS_SECURITY_PRIMITIVE / HAS_SCALABILITY_PRIMITIVE) for a node. Presence only — never a security/scalability/performance verdict; no secure/protected/slow/N+1/bottleneck labels. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "nodeId"], properties: { target: { type: "string" }, nodeId: { type: "string" }, kind: { type: "string", enum: ["security", "scalability", "both"] } } },
      handler: (input) => presenceNeighbors(requireString(input, "target"), requireString(input, "nodeId"), { kind: (maybeString(input, "kind") as any) || undefined }),
    },
    // ---- explicitly UNSUPPORTED in v0 — honest unavailable envelope (never a degraded file-grain answer) ----
    {
      name: "akasha.functions_touching_table",
      description: "Function-grain ACCESSES touching a data object/table: PROVEN enclosing functions (substrate-backed span-within-symbol containment) with operations + source files per function, plus residualUnresolvedRayCount/residualUnresolvedFileCount for rays still file_span_only. not_claimed states the function list is incomplete when residual>0. If ZERO rays resolved to an enclosing callable, returns an honest empty/unavailable envelope (file-grain via file_grain_impact_surface) — never a claim that no functions touch the table. Data-access function-grain, NOT a call graph.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "dataObjectId"], properties: { target: { type: "string" }, dataObjectId: { type: "string" } } },
      handler: (input) => functionsTouchingTable(requireString(input, "target"), requireString(input, "dataObjectId")),
    },
    {
      name: "akasha.shortest_verified_path",
      description: "A STATICALLY VERIFIED call path function:A -> ... -> function:B using PROVEN CALLS edges ONLY (BFS). Dynamic-dispatch/unresolved edges never participate. Not a runtime/execution path. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "fromId", "toId"], properties: { target: { type: "string" }, fromId: { type: "string" }, toId: { type: "string" } } },
      handler: (input) => shortestVerifiedPath(requireString(input, "target"), requireString(input, "fromId"), requireString(input, "toId")),
    },
    {
      name: "akasha.callers_of",
      description: "Direct PROVEN static callers of function:X (resolved invocation + body-expanded caller). Dynamic-dispatch callers are not reverse-attributable in v0. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "nodeId"], properties: { target: { type: "string" }, nodeId: { type: "string" }, limit: { type: "number", minimum: 1, maximum: 200 } } },
      handler: (input) => callersOf(requireString(input, "target"), requireString(input, "nodeId"), { limit: typeof input?.limit === "number" ? input.limit : undefined }),
    },
    {
      name: "akasha.callees_of",
      description: "Direct PROVEN static callees of function:X + X's dynamic/unresolved callee boundaries (listed separately, not proven edges). canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "nodeId"], properties: { target: { type: "string" }, nodeId: { type: "string" }, limit: { type: "number", minimum: 1, maximum: 200 } } },
      handler: (input) => calleesOf(requireString(input, "target"), requireString(input, "nodeId"), { limit: typeof input?.limit === "number" ? input.limit : undefined }),
    },
    {
      name: "akasha.function_impact_surface",
      description: "What functions may need review if function:X changes — reverse traversal over PROVEN CALLS edges only (callers, callers-of-callers, ...), budget-bounded. Dynamic dispatch is a boundary note, not a proven path. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "nodeId"], properties: { target: { type: "string" }, nodeId: { type: "string" }, hops: { type: "number", minimum: 1, maximum: 8 }, budget: { type: "object" } } },
      handler: (input) => functionImpactSurface(requireString(input, "target"), requireString(input, "nodeId"), { hops: typeof input?.hops === "number" ? input.hops : undefined, budget: input?.budget }),
    },
    {
      name: "akasha.db_function_table_effects",
      description: "UNSUPPORTED in v0 — which tables a DB function reads/writes. Returns unavailable.blocked_by='SQL Function Body Resolver v0'. INVOKES records the function name only.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "dbFunctionId"], properties: { target: { type: "string" }, dbFunctionId: { type: "string" } } },
      handler: (input) => dbFunctionTableEffects(requireString(input, "target"), requireString(input, "dbFunctionId")),
    },
    {
      name: "akasha.calls",
      description: "Verified static CALLS traversal around function:X — proven CALLS (callees) + CALLED_BY (callers) + dynamic_call_boundaries (typed abstains). CALLS come only from resolved invocation references; language_references are NOT treated as CALLS. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "nodeId"], properties: { target: { type: "string" }, nodeId: { type: "string" } } },
      handler: (input) => callsTraversal(requireString(input, "target"), requireString(input, "nodeId")),
    },
    {
      name: "akasha.unknowns_near",
      description: "SCOPED unknowns for one file or module (unknown=analysis stopped here, not absence), role-ranked + grouped, caveats once, drill-down IDs. <=1.5k tokens typical — use this instead of list_unknowns for a specific edit. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target"], properties: { target: { type: "string" }, file: { type: "string" }, module: { type: "string" }, limit: { type: "number", minimum: 1, maximum: 100 } } },
      handler: (input) => unknownsNear(requireString(input, "target"), { file: maybeString(input, "file") || undefined, module: maybeString(input, "module") || undefined }, { limit: typeof input?.limit === "number" ? input.limit : undefined }),
    },
    {
      name: "akasha.autocomplete",
      description: "Return a DETERMINISTIC scoped-context packet for a scope. scopeKind=symbol takes an EXACT symbol id (mergedId|resolvedSymbolId|enclosingSymbolId), NOT a name substring; scopeKind=location takes 'path:line[:col]'. Both narrow to the enclosing span when one resolves and report scopeGrain ('symbol' or declared 'file' fallback) — symbol grain is never claimed while serving the whole file. Other scopes: unknownId|file|module|dataRay. Same target+scope = byte-identical packet. Calls no LLM and performs no network/model call. Any fill is the calling agent's own inference, to be written to the ai_inferred tier.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "scopeKind", "scopeValue"], properties: { target: { type: "string" }, scopeKind: { type: "string", enum: ["unknownId", "file", "module", "symbol", "location", "dataRay"] }, scopeValue: { type: "string" } } },
      handler: (input) => {
        const scope: AutocompleteScope = { kind: requireString(input, "scopeKind") as any, value: requireString(input, "scopeValue") };
        return autocomplete(requireString(input, "target"), scope);
      },
    },
    {
      name: "akasha.write_inferred",
      description: describeWriteInferred(),
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "unknownId", "inferredValue", "timestamp"], properties: { target: { type: "string" }, unknownId: { type: "string" }, inferredValue: {}, inferenceKind: { type: "string" }, agentId: { type: "string" }, modelId: { type: "string" }, timestamp: { type: "string" }, sourcePacketHash: { type: "string" } } },
      handler: (input) => writeInferred(requireString(input, "target"), {
        unknownId: requireString(input, "unknownId"),
        inferredValue: input.inferredValue,
        inferenceKind: input.inferenceKind,
        agentId: input.agentId,
        modelId: input.modelId,
        timestamp: requireString(input, "timestamp"),
        sourcePacketHash: input.sourcePacketHash,
      }),
    },
    {
      name: "akasha.read_inferred",
      description: "Read the ai_inferred annotation sidecar for a target (labeled, never verified).",
      inputSchema: { type: "object", additionalProperties: false, required: ["target"], properties: { target: { type: "string" } } },
      handler: (input) => readInferred(requireString(input, "target")),
    },
    // ---- Autocomplete inference loop (v0): propose hot DATA gaps -> fill (sidecar only) -> compare
    // by sidecar-blind rescan. Inference NEVER becomes verified by selection; only an independent
    // static rescan promotes a verified scan. canPresentAsCompleteGraph:false on every envelope.
    {
      name: "akasha.autocomplete_proposals",
      description: "Propose the hottest unfilled data_relevant_gaps as human-readable fill candidates (top N, default 10, max 50). Each: proposalId, unknownId, file/span, source_hash, hotnessScore/Kind, why it matters, what Akasha verified, what it does NOT know, suggestedFillType:inferred_table_target. Akasha is NOT inferring — a fill is the external agent's hypothesis, stored only on the ai_inferred tier. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target"], properties: { target: { type: "string" }, limit: { type: "number", minimum: 1, maximum: 50 } } },
      handler: (input) => buildProposals(requireString(input, "target"), { limit: typeof input?.limit === "number" ? input.limit : undefined }),
    },
    {
      name: "akasha.fill_inferred",
      description: describeFillInferred(),
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "proposalId", "unknownId", "created_at"], properties: { target: { type: "string" }, proposalId: { type: "string" }, unknownId: { type: "string" }, inferredTableName: { type: "string" }, inferredDataObjectId: { type: "string" }, rationale: { type: "string" }, confidence: { type: "string" }, agentId: { type: "string" }, modelId: { type: "string" }, created_at: { type: "string" }, save: { type: "boolean" }, sourceHash: { type: "string" } } },
      handler: (input) => fillInferred(requireString(input, "target"), { proposalId: requireString(input, "proposalId"), unknownId: requireString(input, "unknownId"), inferredTableName: maybeString(input, "inferredTableName") || null, inferredDataObjectId: maybeString(input, "inferredDataObjectId") || null, rationale: maybeString(input, "rationale"), confidence: maybeString(input, "confidence"), agentId: maybeString(input, "agentId"), modelId: maybeString(input, "modelId"), created_at: requireString(input, "created_at"), source_hash: maybeString(input, "sourceHash") ?? null, save: input?.save === true, fillType: "inferred_table_target" }),
    },
    {
      name: "akasha.inferred_status",
      description: "List ai_inferred loop fills with their sidecar-only status (ai_inferred_pending_review|saved|verified_by_rescan_*|contradicted_by_rescan|still_unproven_*|stale_after_rescan|...). Sidecar-only; never appears in any verified artifact. verified:false, accepted:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target"], properties: { target: { type: "string" } } },
      handler: (input) => listInferredStatus(requireString(input, "target")),
    },
    {
      name: "akasha.compare_inferred",
      description: "READ-ONLY compare of ai_inferred fills against an INDEPENDENT verified rescan result (verifiedTarget). The inferred fill is never an input to the verifier. Assigns each fill a status: same table proven=>verified_by_rescan_*; different=>contradicted_by_rescan; abstain=>still_unproven_*; unsafe source/span mapping=>stale_after_rescan. Statuses are written to the sidecar ONLY. Promotion advances the verified scan/current pointer only — never an inferred fill.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target"], properties: { target: { type: "string" }, verifiedTarget: { type: "string" }, extractorChanged: { type: "boolean" }, scanConfigChanged: { type: "boolean" } } },
      handler: (input) => compareAfterRescan(requireString(input, "target"), { verifiedTarget: maybeString(input, "verifiedTarget"), extractor_changed: input?.extractorChanged === true, scan_config_changed: input?.scanConfigChanged === true }),
    },
    {
      name: "akasha.request_verification_rescan",
      description: "Trigger a clean SIDECAR-BLIND static rescan that re-derives verified truth from CURRENT source (the verifier never reads ai_inferred). Loop fills are preserved; verified artifacts are re-derived. Use compare_inferred afterwards. Promotion later advances only the verified scan pointer.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "rescanRepo"], properties: { target: { type: "string" }, rescanRepo: { type: "string" }, rustScanMode: { type: "string" }, pythonScanMode: { type: "string" } } },
      handler: (input) => requestVerificationRescan(requireString(input, "target"), { rescanRepo: requireString(input, "rescanRepo"), rustScanMode: maybeString(input, "rustScanMode"), pythonScanMode: maybeString(input, "pythonScanMode") }),
    },
    {
      name: "akasha.promote_verified_scan",
      description: "Advance the current.json pointer to a VERIFIED scan run (gated: succeeded + non-tier-degraded). NEVER promotes an ai_inferred fill — inference can never become an accepted ray/inventory/reverse-index/verified-topology entry via promotion. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["currentPath", "repoId", "scanRunId", "commitSha", "runRoot", "promotedAt"], properties: { currentPath: { type: "string" }, repoId: { type: "string" }, scanRunId: { type: "string" }, commitSha: { type: "string" }, runRoot: { type: "string" }, promotedAt: { type: "string" }, runStatus: { type: "string" } } },
      handler: (input) => promoteVerifiedScan(requireString(input, "currentPath"), { repoId: requireString(input, "repoId"), scanRunId: requireString(input, "scanRunId"), commitSha: requireString(input, "commitSha"), runRoot: requireString(input, "runRoot"), promotedAt: requireString(input, "promotedAt"), runStatus: maybeString(input, "runStatus") as any }),
    },
    {
      name: "akasha.discard_inferred",
      description: "Mark an ai_inferred loop fill discarded_by_user (sidecar-only state). Never affects verified artifacts.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "annotationId"], properties: { target: { type: "string" }, annotationId: { type: "string" } } },
      handler: (input) => discardFill(requireString(input, "target"), requireString(input, "annotationId")),
    },
    {
      name: "akasha.keep_inferred_only",
      description: "Keep an ai_inferred loop fill as a saved hypothesis (ai_inferred_saved, sidecar-only). Never enters verified output.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "annotationId"], properties: { target: { type: "string" }, annotationId: { type: "string" } } },
      handler: (input) => keepInferredOnly(requireString(input, "target"), requireString(input, "annotationId")),
    },
    // ---- Call-graph slice: ONE traversable symbol graph. Exact symbolId OR filePath+line[/column]
    // resolving to the enclosing symbol — NEVER substring. Every response carries
    // callGraphComplete:false; edge states (resolved_internal/resolved_external/unresolved) are
    // explicit and counted; unresolved edges are declared, never dropped. Bounded by default.
    {
      name: "akasha.symbol_definition",
      description: "Exact symbol node (file/range, kind, substrate provenance). Input: symbolId OR filePath+line[+column] (enclosing symbol). No substring matching. callGraphComplete:false. Returns an explicit ambiguity response rather than guessing.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target"], properties: { target: { type: "string" }, symbolId: { type: "string" }, filePath: { type: "string" }, line: { type: "number" }, column: { type: "number" } } },
      handler: (input) => symbolDefinition(graphFor(requireString(input, "target")), graphInput(input)),
    },
    {
      name: "akasha.what_it_calls",
      description: "Direct OUTGOING call edges from a symbol: resolved_internal, resolved_external, and unresolved (all counted; unresolved never dropped). Input: symbolId OR filePath+line[+column]; optional limit (default 25, max 200). Ranked then truncated; total/returned/truncated reported. callGraphComplete:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target"], properties: { target: { type: "string" }, symbolId: { type: "string" }, filePath: { type: "string" }, line: { type: "number" }, column: { type: "number" }, limit: { type: "number", minimum: 1, maximum: 200 } } },
      handler: (input) => whatItCalls(graphFor(requireString(input, "target")), graphInput(input)),
    },
    {
      name: "akasha.who_calls",
      description: "Direct INCOMING internal callers of a symbol. External callers are NOT knowable from repo-only static analysis (stated explicitly, not silently empty). Input: symbolId OR filePath+line[+column]; optional limit. total/returned/truncated reported. callGraphComplete:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target"], properties: { target: { type: "string" }, symbolId: { type: "string" }, filePath: { type: "string" }, line: { type: "number" }, column: { type: "number" }, limit: { type: "number", minimum: 1, maximum: 200 } } },
      handler: (input) => whoCalls(graphFor(requireString(input, "target")), graphInput(input)),
    },
    {
      name: "akasha.references",
      description: "References whose RESOLVED TARGET symbol id EXACTLY matches the requested symbol (never observed-name matching). Unresolved references are reported separately as observations, not proven references. Input: symbolId OR filePath+line[+column]; optional limit. callGraphComplete:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target"], properties: { target: { type: "string" }, symbolId: { type: "string" }, filePath: { type: "string" }, line: { type: "number" }, column: { type: "number" }, limit: { type: "number", minimum: 1, maximum: 200 } } },
      handler: (input) => graphReferences(graphFor(requireString(input, "target")), graphInput(input)),
    },
    {
      name: "akasha.reachability",
      description: "Bounded static reachability. REQUIRES direction: 'callers'|'callees'|'both'. depth defaults to 1, hard-capped (maxDepth); hard node cap (limit). Ranked by hop distance; total/returned/truncated + unresolved/external edge counts reported. NOT full impact analysis. callGraphComplete:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "direction"], properties: { target: { type: "string" }, symbolId: { type: "string" }, filePath: { type: "string" }, line: { type: "number" }, column: { type: "number" }, direction: { type: "string", enum: ["callers", "callees", "both"] }, depth: { type: "number", minimum: 1, maximum: 4 }, limit: { type: "number", minimum: 1, maximum: 500 } } },
      handler: (input) => reachability(graphFor(requireString(input, "target")), graphInput(input)),
    },
    {
      name: "akasha.call_graph_summary",
      description: "Edge-state counts for the whole graph (nodes, resolvedInternalEdges, resolvedExternalEdges, unresolvedEdges, totalCallsites, fileLevelCoarseEdges). callGraphComplete:false. Never returns the full edge set.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target"], properties: { target: { type: "string" } } },
      handler: (input) => graphSummary(graphFor(requireString(input, "target"))),
    },
    {
      name: "akasha.change_criterion_context",
      description: "ONE-SHOT change-context pack for a change target — replaces the manual who_calls/what_it_calls/functions_touching_table/function_impact_surface/gaps_near scavenger hunt. Input {criterion_kind: function|file|symbol|model|table, criterion_id, offset?, limit?, budget?}. Returns a tiered VerifiedSliceContext (mustRead/shouldRead/maybeRead) — a RANKED, PAGINATED verified SEED (not the complete set) — with why+evidence+rank/rankReason on EVERY item, per-tier `pagination` (total_count/returned_count/next_offset/has_more) + a `pagination_notice`, typed per-criterion GAPS (dynamic/unresolved/external/residual), unavailable + notClaimed, coverage_ledger, and the _meta provenance envelope. For high-degree criteria page 1 is the top items by verified coupling; call again with offset to retrieve more. Pure composition of the verified primitives — no LLM, no new extraction, no invented edges. Resolution is honest: an ambiguous name returns candidates (never first-match), a missing one returns not_found — neither emits a fake pack. NOT a formal program slice; control-dependence is out of v0. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "criterion_kind", "criterion_id"], properties: { target: { type: "string" }, criterion_kind: { type: "string", enum: ["function", "file", "symbol", "model", "table"] }, criterion_id: { type: "string" }, offset: { type: "number", minimum: 0 }, limit: { type: "number", minimum: 1, maximum: 200 }, budget: { type: "object", additionalProperties: false, properties: { must: { type: "number" }, should: { type: "number" }, maybe: { type: "number" } } } } },
      handler: (input) => changeCriterionContext(requireString(input, "target"), requireString(input, "criterion_kind") as CriterionKind, requireString(input, "criterion_id"), { budget: typeof input?.budget === "object" ? input.budget : undefined, offset: typeof input?.offset === "number" ? input.offset : undefined, limit: typeof input?.limit === "number" ? input.limit : undefined }),
    },
    {
      name: "akasha.gapCapabilitySurface",
      description: "UNIFIED gap fill-capability feed: every fillable/annotatable gap + dark-star discovery target with its registry-computed CEILING, so you never propose against a gap the verifier cannot check. Merges call-site gaps, data_relevant_gap, and dark-star discovery targets, ceiling-first ordered (CONFIRMABLE first). Filter by classes[] / ceilings[] (both registry-validated; unknown => error) / proposable_only. NONE_POSSIBLE rows are EXCLUDED by default and by proposable_only — returned only when NONE_POSSIBLE is explicitly listed in ceilings[] (audit mode), and then carry proposable:false, writer_tool:null, blocked_by. Paginated by a STABLE order-key cursor (resume-safe across regenerated feeds); counts_by_class_and_ceiling shows the full distribution from page one. Every row also carries confirmation_path + confirmation_path_note (HOW, if ever, a proposal of that class becomes confirmed — e.g. call-site gaps confirm only via a later sidecar-blind substrate run, never by re-proposing against the same evidence). Exposes ceilings; does not invent capability; does not blend funnels; does not promote proposals into facts. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["target"], properties: { target: { type: "string" }, classes: { type: "array", items: { type: "string" } }, ceilings: { type: "array", items: { type: "string" } }, proposable_only: { type: "boolean" }, limit: { type: "number", minimum: 1, maximum: 200 }, cursor: { type: "string" }, includeDynamic: { type: "boolean" } } },
      handler: (input) => queryGapCapabilitySurface(requireString(input, "target"), {
        classes: Array.isArray(input?.classes) ? input.classes : undefined,
        ceilings: Array.isArray(input?.ceilings) ? input.ceilings : undefined,
        proposable_only: input?.proposable_only === true,
        limit: typeof input?.limit === "number" ? input.limit : undefined,
        cursor: maybeString(input, "cursor"),
        includeDynamic: input?.includeDynamic,
      }),
    },
    {
      name: "akasha.propose_resolution",
      description: describeProposeResolution(),
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "gap_id", "candidate"], properties: { target: { type: "string" }, gap_id: { type: "string" }, candidate: { type: "object", additionalProperties: false, required: ["kind", "id"], properties: { kind: { type: "string", enum: ["callee", "table", "model", "symbol", "file"] }, id: { type: "string" }, symbolId: { type: "string" }, filePath: { type: "string" }, line: { type: "number" } } }, rationale: { type: "string" }, expected_scan_run_id: { type: "string" }, created_at: { type: "string" } } },
      handler: (input) => proposeResolution(requireString(input, "target"), { gap_id: requireString(input, "gap_id"), candidate: input.candidate, rationale: maybeString(input, "rationale"), expected_scan_run_id: maybeString(input, "expected_scan_run_id"), created_at: maybeString(input, "created_at") }),
    },
    // ── Setup tools (agentic setup protocol) ──
    {
      name: "akasha.capabilities",
      description: "Audited six-theme capability registry with maturity, honest entry actions, requirements-registry references, and readiness annotated from live setup_status data; call to learn what akasha can do here.",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      handler: () => { const { setupStatus } = require("./akasha-init-v0"); return capabilitiesPayload(setupStatus()); },
    },
    {
      name: "akasha.setup_status",
      description: "SETUP — call when tools return no data or before first scan of a repo. Returns per-stack toolchain status (ready|installable|manual_required), what each unlocks, install commands for this OS, and the golden-path scan+serve commands. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      handler: () => { const { setupStatus } = require("./akasha-init-v0"); return setupStatus(); },
    },
    {
      name: "akasha.setup_verify",
      description: "SETUP VERIFY — after installing a stack's toolchain, call this to prove it works. Runs a smoke scan on a 3-file fixture and returns INSTALLED_VERIFIED with file/symbol/reference counts, or FAILED with the captured error. Agent claims are never trusted; the fixture scan is the proof.",
      inputSchema: { type: "object", additionalProperties: false, required: ["stack"], properties: { stack: { type: "string", enum: ["python", "typescript", "rust"], description: "Stack to verify" } } },
      handler: (input: any) => { const { setupVerify } = require("./akasha-init-v0"); return setupVerify(requireString(input, "stack")); },
    },
  ];
  return tools.map(withGenericMeta);
}

// ---- stdio JSON-RPC transport (mirrors akasha-readonly-mcp-v0.ts) ----
function jsonRpcResponse(id: any, result: any): any { return { jsonrpc: "2.0", id: id ?? null, result }; }
function jsonRpcError(id: any, code: number, message: string): any { return { jsonrpc: "2.0", id: id ?? null, error: { code, message } }; }
function send(message: any): void { stdout.write(Buffer.from(`${JSON.stringify(message)}\n`, "utf8")); }

function handleRequest(request: JsonRpcRequest, tools: ToolSpec[]): any | undefined {
  if (!request.method) return jsonRpcError(request.id, -32600, "Invalid request: missing method.");
  if (request.method.startsWith("notifications/")) return undefined;
  if (request.method === "initialize") return jsonRpcResponse(request.id, { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "akasha-topology-autocomplete", version: "0.0.1" } });
  if (request.method === "tools/list") return jsonRpcResponse(request.id, { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
  if (request.method === "tools/call") {
    const tool = tools.find((c) => c.name === request.params?.name);
    if (!tool) return jsonRpcError(request.id, -32602, `Unknown tool: ${request.params?.name}`);
    try { return jsonRpcResponse(request.id, { content: [{ type: "text", text: JSON.stringify(tool.handler(request.params?.arguments || {}), null, 2) }], isError: false }); }
    catch (error) { return jsonRpcResponse(request.id, { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true }); }
  }
  return jsonRpcError(request.id, -32601, `Method not found: ${request.method}`);
}

// ── Tool diet (idle-cost-v1) ── default serve = core query set + transplant session group + a 3-tool
// lazy door (list/get_schema/invoke) so the ~30 extended tools stay reachable without loading their
// schemas up front. AKASHA_MCP_FULL_SURFACE=1 (or --full-surface) serves everything (dogfood/dev).
const CORE_TOOL_NAMES = new Set<string>([
  "akasha.who_calls", "akasha.references", "akasha.change_criterion_context",
  "akasha.orientation", "akasha.setup_status", "akasha.setup_verify", "akasha.capabilities",
]);
function isCoreOrSession(name: string): boolean {
  return CORE_TOOL_NAMES.has(name) || name.startsWith("transplant");
}
export function applyToolDiet(all: ToolSpec[]): ToolSpec[] {
  if (process.env.AKASHA_MCP_FULL_SURFACE || process.argv.includes("--full-surface")) return all;
  const core = all.filter((t) => isCoreOrSession(t.name));
  const extended = all.filter((t) => !isCoreOrSession(t.name));
  if (extended.length === 0) return all;
  const byName = new Map(all.map((t) => [t.name, t]));
  const strip = (d: string) => String(d).replace(/^\[dogfood[^\]]*\]\s*/, "");
  const door: ToolSpec[] = [
    { name: "akasha.list_tools",
      description: "List the EXTENDED akasha topology tools (name + one-line) not loaded in the core set. Their full schemas load only on demand via akasha.get_tool_schema; invoke via akasha.invoke_tool.",
      inputSchema: { type: "object", properties: {} },
      handler: () => ({ core: core.map((t) => t.name), extended: extended.map((t) => ({ name: t.name, description: strip(t.description).slice(0, 140) })), how: "akasha.get_tool_schema {name} for the full schema, then akasha.invoke_tool {name, input}" }) },
    { name: "akasha.get_tool_schema",
      description: "Return the full description + inputSchema for one extended tool (name from akasha.list_tools).",
      inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      handler: (i: any) => { const t = byName.get(String(i?.name)); return t ? { name: t.name, description: strip(t.description), inputSchema: t.inputSchema } : { error: `unknown tool: ${i?.name}`, available: extended.map((t) => t.name) }; } },
    { name: "akasha.invoke_tool",
      description: "Invoke one extended tool by name with its input object (after akasha.get_tool_schema).",
      inputSchema: { type: "object", properties: { name: { type: "string" }, input: { type: "object" } }, required: ["name"] },
      handler: (i: any) => { const t = byName.get(String(i?.name)); if (!t) return { error: `unknown tool: ${i?.name}`, available: extended.map((t) => t.name) }; return t.handler(i?.input || {}); } },
  ];
  return [...core, ...door];
}

function startStdioServer(tools?: ToolSpec[]): void {
  tools = applyToolDiet(tools || createTopologyAutocompleteMcpTools());
  let buffer = Buffer.alloc(0);
  stdin.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    let idx: number;
    while ((idx = buffer.indexOf(0x0a)) >= 0) {
      const line = buffer.subarray(0, idx).toString("utf8").trim();
      buffer = buffer.subarray(idx + 1);
      if (!line) continue;
      let request: JsonRpcRequest;
      try { request = JSON.parse(line); } catch { send(jsonRpcError(null, -32700, "Parse error")); continue; }
      const response = handleRequest(request, tools);
      if (response !== undefined) send(response);
    }
  });
  stdin.on("end", () => process.exit(0));
}

const invokedDirect = (() => { try { return Boolean(process.argv[1] && /akasha-mcp-topology-autocomplete-v0.(ts|cjs|mjs)$/.test(process.argv[1])); } catch { return false; } })();
if (invokedDirect) {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  // Repo-selectable dogfood serve: resolve WHICH promoted current.json to serve (priority: --current >
  // --repo-id > AKASHA_DOGFOOD_CURRENT > AKASHA_DOGFOOD_REPO_ID). Without any of those (and no --dogfood
  // marker), stay in the existing generic per-target mode. --dogfood alone names no repo and is refused.
  const selection = resolveDogfoodCurrentSelection(argv, process.env);
  if (selection.mode === "generic") {
    startStdioServer(); // generic per-target tools (unchanged)
  } else {
    if (selection.source === "none" || !selection.currentPath) {
      console.error(JSON.stringify({ error: "AKASHA_MCP_NO_REPO_SELECTED", hint: "Pass --repo-id <repoId> or --current <path/to/current.json>." }));
      process.exit(1);
    }
    const allowExternal = argv.includes("--allow-external-current");
    const validation = validateDogfoodCurrent(selection.currentPath as string, { allowExternal, ...(selection.repoId !== undefined ? { repoId: selection.repoId } : {}) });
    if (!validation.ok) {
      // Structured error to STDERR; exit non-zero. NEVER fall back to another repo for an invalid request.
      console.error(JSON.stringify(validation.error));
      process.exit(1);
    }
    // Startup visibility on STDERR only — MCP protocol stdout stays clean.
    console.error(JSON.stringify(dogfoodStartupEvent(validation)));
    startStdioServer(createDogfoodTopologyMcpTools(validation.absPath));
  }
}
