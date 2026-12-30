/**
 * Transplant Slice Engine v0 — calls-first closure walker.
 *
 * READ-ONLY PROJECTION over existing verified artifacts. Does not create
 * new evidence, verify new facts, or edit any producer.
 */
import fs from "node:fs";
import path from "node:path";
import {
  buildSymbolGraph,
  resolveSymbol,
  type SymbolGraph,
  type GraphNode,
  type GraphEdge,
  type RefEdge,
} from "../akasha-call-graph-v0";
import { precisionClassForTier } from "../stack-ingest-contract-v0";
import {
  type TraversalMode,
  type MemberProvenance,
  type MemberVia,
  type FrontierKind,
  type SourceSymbolResolution,
  type TruncationKind,
  ENGINE_CAP_DEFAULTS,
  ENGINE_CAP_HARD,
  TRANSPLANT_CAVEAT,
  UNMODELED_DECLARATIONS,
} from "./transplant-slice-registry-v0";

// ── Types ──

export interface SliceInput {
  runRoot: string;
  seeds: Array<{ symbolId?: string; filePath?: string; line?: number; column?: number }>;
  mode?: TraversalMode;
  maxDepth?: number;
  maxSymbols?: number;
  maxFiles?: number;
  maxFrontierRows?: number;
  maxReferenceSamplesPerFile?: number;
  includeDataRays?: boolean;
  includeImportsAsContext?: boolean;
}

export interface SymbolMember {
  kind: "symbol";
  symbolId: string;
  name: string | null;
  file: string;
  fileId: string;
  added_by: MemberProvenance;
  via: MemberVia;
  depth: number;
  provenance: "proven_static" | "agent_judgment";
  source_symbol_resolution: SourceSymbolResolution;
  evidence: { artifact: string; edgeId?: string; referenceId?: string };
}

export interface FileMember {
  kind: "file";
  file: string;
  fileId: string;
  symbols_included: string[];
  provenance_mix: { proven_static: number; agent_judgment: number };
  tier_stamp: { effectiveTier: string; precisionClass: string; trustedBuildModeUsed: boolean };
  reverse_in_count: number;
}

export interface FrontierRow {
  frontierId: string;
  kind: FrontierKind;
  file: string;
  line: number | null;
  column: number | null;
  site: Record<string, unknown>;
  decision_state: "undecided";
  evidence: Record<string, unknown>;
  investigation_payload: Record<string, unknown>;
}

export interface TierHeader {
  effectiveTier: string;
  precisionClass: string;
  trustedBuildModeUsed: boolean;
  sourceMode: string;
  stack: string;
}

export interface Truncation {
  kind: TruncationKind;
  cap: number;
  actual: number;
}

export interface SliceResult {
  canPresentAsCompleteGraph: false;
  seeds: SliceInput["seeds"];
  mode: TraversalMode;
  symbol_members: SymbolMember[];
  file_members: FileMember[];
  frontier: FrontierRow[];
  tier_header: TierHeader;
  walk_density_disclosure: string;
  unmodeled_declarations: readonly string[];
  truncations: Truncation[];
  data_closure: string;
  license_check: { status: string; paths: string[] };
  caveat: string;
  deterministic_key: string;
}

// ── Helpers ──

function readNdjson(fp: string): Record<string, unknown>[] {
  if (!fs.existsSync(fp)) return [];
  const t = fs.readFileSync(fp, "utf8").trim();
  return t ? t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
}

function readJson<T>(fp: string, fallback: T): T {
  if (!fs.existsSync(fp)) return fallback;
  return JSON.parse(fs.readFileSync(fp, "utf8")) as T;
}

function hashId(v: string): string {
  let h = 2166136261;
  for (let i = 0; i < v.length; i++) { h ^= v.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function fileId(ref: string): string {
  return `transplant:file:${hashId(ref)}`;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

// ── Tier header ──

function buildTierHeader(runRoot: string): TierHeader {
  const stacks = ["typescript", "python", "rust"] as const;
  for (const stack of stacks) {
    const mss = readJson<Record<string, unknown>>(
      path.join(runRoot, `language-substrate/${stack}/merged/v1/merged_substrate_summary.json`),
      null as unknown as Record<string, unknown>,
    );
    if (!mss) continue;
    // Sentinel fallback: semantic ?? syntax ?? substrate; absent/blocked/unknown fall through.
    const SENTINELS = new Set(["absent", "blocked", "unknown", ""]);
    const sem = String((mss as Record<string, unknown>).semanticEvidenceTier ?? "");
    const syn = String((mss as Record<string, unknown>).syntaxEvidenceTier ?? "");
    const sub = String((mss as Record<string, unknown>).substrateEvidenceTier ?? "");
    const tier = !SENTINELS.has(sem) ? sem : !SENTINELS.has(syn) ? syn : !SENTINELS.has(sub) ? sub : "unknown";
    return {
      effectiveTier: tier,
      precisionClass: precisionClassForTier(tier),
      trustedBuildModeUsed: Boolean((mss as Record<string, unknown>).trustedBuildModeUsed),
      sourceMode: String((mss as Record<string, unknown>).sourceMode ?? "unknown"),
      stack,
    };
  }
  return { effectiveTier: "absent", precisionClass: "unavailable", trustedBuildModeUsed: false, sourceMode: "unknown", stack: "unknown" };
}

function walkDensityDisclosure(tierHeader: TierHeader): string {
  const { stack, precisionClass } = tierHeader;
  if (stack === "python" || precisionClass === "search_based") {
    return "reference reach partial and sparse; closure calls-dominant";
  }
  return "references dense, kind unknown; usage expansion not dependency truth";
}

// ── License lookup ──

function findLicense(runRoot: string): { status: string; paths: string[] } {
  // Try to find the working tree; for topology roots, the source may not be adjacent
  const manifest = readJson<Record<string, unknown>>(path.join(runRoot, "repo-scan-manifest.v0.json"), {});
  const workingTree = String((manifest as Record<string, unknown>).workingTreePath ?? "");
  const candidates = workingTree ? [workingTree, runRoot] : [runRoot];
  const found: string[] = [];
  for (const base of candidates) {
    if (!fs.existsSync(base)) continue;
    try {
      const entries = fs.readdirSync(base);
      for (const e of entries) {
        if (/^(LICENSE|LICENCE|COPYING|NOTICE)/i.test(e)) {
          found.push(path.join(base, e));
        }
      }
    } catch { /* tree may not be accessible */ }
    if (found.length > 0) break;
  }
  if (found.length > 0) return { status: "checked", paths: found };
  return workingTree ? { status: "license_not_found", paths: [] } : { status: "license_not_checked", paths: [] };
}

// ── Core engine ──

export function computeSlice(input: SliceInput): SliceResult {
  const runRoot = input.runRoot;
  const mode: TraversalMode = input.mode ?? "calls_first";
  const maxDepth = clamp(input.maxDepth ?? ENGINE_CAP_DEFAULTS.maxDepth, 1, ENGINE_CAP_HARD.maxDepth);
  const maxSymbols = clamp(input.maxSymbols ?? ENGINE_CAP_DEFAULTS.maxSymbols, 1, ENGINE_CAP_HARD.maxSymbols);
  const maxFiles = clamp(input.maxFiles ?? ENGINE_CAP_DEFAULTS.maxFiles, 1, ENGINE_CAP_HARD.maxFiles);
  const maxFrontierRows = clamp(input.maxFrontierRows ?? ENGINE_CAP_DEFAULTS.maxFrontierRows, 1, ENGINE_CAP_HARD.maxFrontierRows);
  const maxRefSamples = clamp(input.maxReferenceSamplesPerFile ?? ENGINE_CAP_DEFAULTS.maxReferenceSamplesPerFile, 1, ENGINE_CAP_HARD.maxReferenceSamplesPerFile);
  const truncations: Truncation[] = [];

  // 1. Build graph (for seed resolution + reference edges + node metadata)
  const graph = buildSymbolGraph(runRoot);

  // 1b. Load calls/v1/calls_edges.ndjson DIRECTLY for BFS closure walk.
  // The graph's edgesByCaller comes from the joined callsite surface (AST×SCIP range join),
  // which may have unresolved callees. calls_edges.ndjson has proven edges with symbolId on
  // BOTH endpoints — these are the edges the BFS must walk.
  const rawCallsEdges = readNdjson(path.join(runRoot, "calls/v1/calls_edges.ndjson"));
  const callsEdgesByCaller = new Map<string, Array<{ calleeSymbolId: string; calleeName: string; calleeFile: string; edgeEvidence: string }>>();
  const callsEdgesByCallee = new Map<string, number>(); // for reverse-in count
  for (const ce of rawCallsEdges) {
    const callerSym = String((ce as Record<string, any>).caller?.symbolId ?? "");
    const calleeSym = String((ce as Record<string, any>).callee?.symbolId ?? "");
    if (!callerSym || !calleeSym) continue;
    const list = callsEdgesByCaller.get(callerSym) ?? [];
    list.push({ calleeSymbolId: calleeSym, calleeName: String((ce as Record<string, any>).callee?.name ?? ""), calleeFile: String((ce as Record<string, any>).callee?.file ?? ""), edgeEvidence: String((ce as Record<string, any>).evidence?.source ?? "calls_edges") });
    callsEdgesByCaller.set(callerSym, list);
    callsEdgesByCallee.set(calleeSym, (callsEdgesByCallee.get(calleeSym) ?? 0) + 1);
  }

  // 2. Resolve seeds
  const resolvedSeeds: Array<{ symbolId: string; resolution: SourceSymbolResolution }> = [];
  const seedErrors: Array<{ input: (typeof input.seeds)[number]; reason: string; candidates?: string[] }> = [];

  for (const seed of input.seeds) {
    const result = resolveSymbol(graph, seed);
    if (result.ok) {
      resolvedSeeds.push({ symbolId: result.symbolId, resolution: seed.symbolId ? "exact" : "narrowest_callable" });
    } else {
      seedErrors.push({ input: seed, reason: result.reason, candidates: (result as { candidates?: string[] }).candidates });
    }
  }

  // 3. Calls-first BFS closure walk (over calls/v1/calls_edges.ndjson proven edges)
  const symbolMembers = new Map<string, SymbolMember>();
  const visited = new Set<string>();
  const queue: Array<{ symbolId: string; depth: number; via: MemberVia; edgeId?: string }> = [];

  // Seed members
  for (const seed of resolvedSeeds) {
    const node = graph.nodes.get(seed.symbolId);
    if (!node) continue;
    const member: SymbolMember = {
      kind: "symbol",
      symbolId: seed.symbolId,
      name: node.name,
      file: node.file,
      fileId: fileId(node.file),
      added_by: "closure_walk",
      via: "seed",
      depth: 0,
      provenance: "proven_static",
      source_symbol_resolution: seed.resolution,
      evidence: { artifact: `language-substrate/${node.stack}/merged/v1/language_symbols.ndjson` },
    };
    symbolMembers.set(seed.symbolId, member);
    visited.add(seed.symbolId);
    // Forward calls from calls/v1/calls_edges.ndjson (proven edges, symbolId both endpoints)
    const directEdges = callsEdgesByCaller.get(seed.symbolId) ?? [];
    for (const edge of directEdges) {
      if (!visited.has(edge.calleeSymbolId)) {
        queue.push({ symbolId: edge.calleeSymbolId, depth: 1, via: "call_edge", edgeId: edge.edgeEvidence });
      }
    }
  }

  // BFS
  while (queue.length > 0) {
    const item = queue.shift()!;
    if (visited.has(item.symbolId)) continue;
    if (symbolMembers.size >= maxSymbols) {
      truncations.push({ kind: "max_symbols", cap: maxSymbols, actual: symbolMembers.size });
      break;
    }
    visited.add(item.symbolId);
    const node = graph.nodes.get(item.symbolId);
    if (!node) continue;

    const member: SymbolMember = {
      kind: "symbol",
      symbolId: item.symbolId,
      name: node.name,
      file: node.file,
      fileId: fileId(node.file),
      added_by: "closure_walk",
      via: item.via,
      depth: item.depth,
      provenance: "proven_static",
      source_symbol_resolution: "exact",
      evidence: { artifact: `calls/v1/calls_edges.ndjson`, edgeId: item.edgeId },
    };
    symbolMembers.set(item.symbolId, member);

    // Continue BFS if under depth limit (from calls/v1/calls_edges.ndjson proven edges)
    if (item.depth < maxDepth) {
      const directEdges = callsEdgesByCaller.get(item.symbolId) ?? [];
      for (const edge of directEdges) {
        if (!visited.has(edge.calleeSymbolId)) {
          queue.push({ symbolId: edge.calleeSymbolId, depth: item.depth + 1, via: "call_edge", edgeId: edge.edgeEvidence });
        }
      }
    } else {
      truncations.push({ kind: "max_depth", cap: maxDepth, actual: item.depth });
    }
  }

  // 4. Optional usage expansion (ONE hop over resolved references)
  if (mode === "calls_plus_resolved_reference_usage") {
    const memberSymbolIds = new Set(symbolMembers.keys());
    let refCount = 0;
    for (const ref of graph.referenceEdges) {
      if (!ref.targetSymbolId || !ref.callerSymbolId) continue;
      if (!memberSymbolIds.has(ref.callerSymbolId)) continue;
      if (visited.has(ref.targetSymbolId)) continue;
      if (symbolMembers.size >= maxSymbols) {
        truncations.push({ kind: "max_symbols", cap: maxSymbols, actual: symbolMembers.size });
        break;
      }
      const node = graph.nodes.get(ref.targetSymbolId);
      if (!node) continue;
      visited.add(ref.targetSymbolId);
      symbolMembers.set(ref.targetSymbolId, {
        kind: "symbol",
        symbolId: ref.targetSymbolId,
        name: node.name,
        file: node.file,
        fileId: fileId(node.file),
        added_by: "closure_walk",
        via: "resolved_reference_usage",
        depth: (symbolMembers.get(ref.callerSymbolId)?.depth ?? 0) + 1,
        provenance: "proven_static",
        source_symbol_resolution: "exact",
        evidence: { artifact: `language-substrate/${node.stack}/merged/v1/language_references.ndjson`, referenceId: ref.referenceId },
      });
      refCount++;
    }
  }

  // 5. Build file members
  const fileMap = new Map<string, { symbols: string[]; proven: number; agent: number; reverseIn: number }>();
  for (const [, m] of symbolMembers) {
    let entry = fileMap.get(m.file);
    if (!entry) { entry = { symbols: [], proven: 0, agent: 0, reverseIn: 0 }; fileMap.set(m.file, entry); }
    entry.symbols.push(m.symbolId);
    if (m.provenance === "proven_static") entry.proven++; else entry.agent++;
  }

  // Reverse-in count: from calls/v1/calls_edges (proven) + graph edges (reference surface)
  const memberFiles = new Set(fileMap.keys());
  const memberSymbolIds = new Set(symbolMembers.keys());
  // Count from calls_edges: callers outside the slice that call into slice members
  for (const ce of rawCallsEdges) {
    const callerSym = String((ce as Record<string, any>).caller?.symbolId ?? "");
    const calleeSym = String((ce as Record<string, any>).callee?.symbolId ?? "");
    const callerFile = String((ce as Record<string, any>).caller?.file ?? "");
    if (calleeSym && memberSymbolIds.has(calleeSym) && !memberSymbolIds.has(callerSym) && !memberFiles.has(callerFile)) {
      const calleeNode = graph.nodes.get(calleeSym);
      const calleeFile = calleeNode?.file ?? "";
      const entry = fileMap.get(calleeFile);
      if (entry) entry.reverseIn++;
    }
  }

  const tierHeader = buildTierHeader(runRoot);
  const fileMembers: FileMember[] = [];
  let fileCount = 0;
  for (const [file, entry] of fileMap) {
    if (fileCount >= maxFiles) {
      truncations.push({ kind: "max_files", cap: maxFiles, actual: fileMap.size });
      break;
    }
    fileMembers.push({
      kind: "file",
      file,
      fileId: fileId(file),
      symbols_included: entry.symbols,
      provenance_mix: { proven_static: entry.proven, agent_judgment: entry.agent },
      tier_stamp: { effectiveTier: tierHeader.effectiveTier, precisionClass: tierHeader.precisionClass, trustedBuildModeUsed: tierHeader.trustedBuildModeUsed },
      reverse_in_count: entry.reverseIn,
    });
    fileCount++;
  }

  // 6. Build frontier
  const frontier: FrontierRow[] = [];
  let frontierCount = 0;

  // External frontier: resolved-external call edges from members
  for (const [symId] of symbolMembers) {
    const edges = graph.edgesByCaller.get(symId) ?? [];
    for (const edge of edges) {
      if (edge.state === "resolved_external" && frontierCount < maxFrontierRows) {
        const callerNode = graph.nodes.get(symId);
        frontier.push({
          frontierId: `frontier:external:${hashId(edge.calleeText ?? edge.evidenceRefs[0] ?? String(frontierCount))}`,
          kind: "external",
          file: edge.callsiteFile,
          line: edge.callsiteRange?.startLine ?? null,
          column: edge.callsiteRange?.startColumn ?? null,
          site: { calleeText: edge.calleeText, callKind: edge.callKind },
          decision_state: "undecided",
          evidence: { edgeId: edge.evidenceRefs[0], artifact: "calls/v1/calls_edges.ndjson" },
          investigation_payload: { symbolId: symId },
        });
        frontierCount++;
      }
    }
  }

  // Abstain frontier: calls_abstains in member files
  const callsAbstains = readNdjson(path.join(runRoot, "calls/v1/calls_abstains.ndjson"));
  for (const ca of callsAbstains) {
    const callerFile = String((ca as Record<string, any>).caller?.file ?? "");
    if (!memberFiles.has(callerFile) || frontierCount >= maxFrontierRows) continue;
    frontier.push({
      frontierId: `frontier:abstain:${hashId(String(frontierCount))}`,
      kind: "abstain",
      file: callerFile,
      line: (ca as Record<string, any>).callSite?.startLine ?? null,
      column: (ca as Record<string, any>).callSite?.startColumn ?? null,
      site: { calleeText: (ca as Record<string, any>).calleeText, reason: (ca as Record<string, any>).reason, callKind: (ca as Record<string, any>).callSite?.callKind },
      decision_state: "undecided",
      evidence: { artifact: "calls/v1/calls_abstains.ndjson" },
      investigation_payload: {},
    });
    frontierCount++;
  }

  // Unresolved refs: counted per file, sampled ≤ cap
  for (const ref of graph.referenceEdges) {
    if (ref.state !== "unresolved" || !memberFiles.has(ref.file) || frontierCount >= maxFrontierRows) continue;
    frontier.push({
      frontierId: `frontier:unresolved_ref:${hashId(ref.referenceId)}`,
      kind: "unresolved_ref",
      file: ref.file,
      line: ref.range?.startLine ?? null,
      column: ref.range?.startColumn ?? null,
      site: { refText: ref.refText },
      decision_state: "undecided",
      evidence: { referenceId: ref.referenceId, artifact: "language-substrate/merged/v1/language_references.ndjson" },
      investigation_payload: {},
    });
    frontierCount++;
  }

  // Data rays: if present and requested
  let dataClosure = "not_requested";
  if (input.includeDataRays) {
    const dataRays = readNdjson(path.join(runRoot, "render-pack/v1/render_data_rays.ndjson"));
    if (dataRays.length === 0) {
      dataClosure = "not_present_in_root";
    } else {
      dataClosure = "present";
      for (const ray of dataRays) {
        const fromRef = String((ray as Record<string, any>).from_file_ref ?? "");
        if (!memberFiles.has(fromRef) || frontierCount >= maxFrontierRows) continue;
        frontier.push({
          frontierId: `frontier:data_object:${hashId(String((ray as Record<string, any>).to_data_object_id))}`,
          kind: "data_object",
          file: fromRef,
          line: null,
          column: null,
          site: { to_qualified_name: (ray as Record<string, any>).to_qualified_name, bridge_kind: (ray as Record<string, any>).bridge_kind },
          decision_state: "undecided",
          evidence: { artifact: "render-pack/v1/render_data_rays.ndjson", rayId: (ray as Record<string, any>).ray_id },
          investigation_payload: { dataObjectId: (ray as Record<string, any>).to_data_object_id },
        });
        frontierCount++;
      }
    }
  }

  // Repo-uses-slice frontier (reverse-in summary)
  const reverseInTotal = fileMembers.reduce((sum, f) => sum + f.reverse_in_count, 0);
  if (reverseInTotal > 0 && frontierCount < maxFrontierRows) {
    frontier.push({
      frontierId: `frontier:repo_uses_slice:summary`,
      kind: "repo_uses_slice",
      file: "(summary)",
      line: null,
      column: null,
      site: { reverse_in_total: reverseInTotal, warning: "copying-not-moving: this many call sites in the repo reference slice members" },
      decision_state: "undecided",
      evidence: {},
      investigation_payload: {},
    });
    frontierCount++;
  }

  // Unmodeled boundary (always disclosed)
  for (const decl of UNMODELED_DECLARATIONS) {
    if (frontierCount >= maxFrontierRows) break;
    frontier.push({
      frontierId: `frontier:unmodeled:${hashId(decl)}`,
      kind: "unmodeled_boundary",
      file: "(declaration)",
      line: null,
      column: null,
      site: { declaration: decl },
      decision_state: "undecided",
      evidence: {},
      investigation_payload: {},
    });
    frontierCount++;
  }

  if (frontierCount >= maxFrontierRows) {
    truncations.push({ kind: "max_frontier_rows", cap: maxFrontierRows, actual: frontierCount });
  }

  // 7. License
  const licenseCheck = findLicense(runRoot);

  // 8. Deterministic key
  const seedKey = input.seeds.map((s) => s.symbolId ?? `${s.filePath}:${s.line}:${s.column}`).sort().join("|");
  const deterministic_key = `${runRoot}|${seedKey}|${mode}|${maxDepth}|${maxSymbols}`;

  return {
    canPresentAsCompleteGraph: false,
    seeds: input.seeds,
    mode,
    symbol_members: [...symbolMembers.values()],
    file_members: fileMembers,
    frontier,
    tier_header: tierHeader,
    walk_density_disclosure: walkDensityDisclosure(tierHeader),
    unmodeled_declarations: UNMODELED_DECLARATIONS,
    truncations,
    data_closure: dataClosure,
    license_check: licenseCheck,
    caveat: TRANSPLANT_CAVEAT,
    deterministic_key,
  };
}
