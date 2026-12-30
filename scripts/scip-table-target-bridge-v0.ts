// Akasha SCIP-backed code→DATA table-target bridge — FRAMEWORK-AGNOSTIC CORE (v0).
//
// PROBLEM: literal code→table matchers only resolve a DATA ray when the table name is written
// literally at the query site. Real apps hide table identity behind ORM abstractions where the table
// is a generic type parameter, so the literal path captures the generic receiver and abstains.
//
// MECHANISM (general): query site → resolve enclosing/receiver CONCRETE type → follow that type to a
// framework-specific table DECLARATION → emit a verified DATA ray ONLY if every link is proven by
// static evidence → otherwise abstain LOUDLY with a ranked unknown.
//
// This CORE is framework-agnostic. It receives query-site evidence and an injected framework
// DECLARATION RESOLVER, runs the emit-or-abstain proof gate, and validates the full evidence chain.
// All framework specifics (ORM names, attribute syntax, type conventions) live ONLY in resolvers.
//
// INVARIANTS: Akasha calls no LLM and infers nothing. No fabricated table targets. No file-name as
// proof. Abstain over guess. Every ray carries proofChain + canPresentAsCompleteGraph:false. Only a
// resolver whose status is "validated" may ever produce a ray — unvalidated/out-of-mechanism
// resolvers are forced to abstain by the core (defense in depth).

export const BRIDGE_VERSION = "akasha.scip_table_target_bridge.v0" as const;

export interface Span { startLine: number; startColumn: number; endLine: number; endColumn: number }

/** Framework-opaque evidence about a single ORM query call-site, produced by an adapter. */
export interface QuerySiteEvidence {
  adapterId: string;
  file: string;
  span: Span;
  callShape: string;          // raw matched text — opaque to the core
  operation?: string;         // read/create/update/delete if the adapter could tell; opaque otherwise
  raw?: Record<string, unknown>;
}

/** A proven concrete type at/around the query site (e.g. the enclosing model struct). */
export interface ResolvedTypeEvidence {
  concreteType: string;
  evidenceKind: string;       // resolver-defined, e.g. "enclosing_impl_static" | "scip_enclosing_symbol"
  file: string;
  span: Span;
  detail?: string;
}

/** A proven table declaration reached from the concrete type (a framework table-name declaration). */
export interface DeclarationEvidence {
  tableName: string;
  declKind: string;           // resolver-defined kind of the declaration evidence
  declFile: string;
  declSpan: Span;
  // DATA-inventory linkage (resolver fills these by matching tableName to a discovered object).
  dataObjectId?: string;
  canonicalDataObjectKey?: string;
}

export interface ProofChainLink {
  step: string;               // "query_site" | "resolved_type" | "declaration" | "data_object"
  evidence: string;
  file?: string;
  span?: Span;
}

export type Abstain = { abstain: string; detail?: string };
export function isAbstain(x: unknown): x is Abstain {
  return Boolean(x) && typeof (x as any).abstain === "string";
}

/** Injected framework resolver. Two pure proof steps; either may abstain. */
export interface DeclarationResolver {
  framework: string;
  /** Whether this resolver is allowed to emit accepted rays. Only "validated" can. */
  status: "validated" | "implemented_unvalidated" | "out_of_mechanism_string_dataflow";
  rationale: string;
  resolveType(site: QuerySiteEvidence, ctx: unknown): ResolvedTypeEvidence | Abstain;
  resolveDeclaration(type: ResolvedTypeEvidence, ctx: unknown): DeclarationEvidence | Abstain;
}

export interface BridgeRay {
  bridgeVersion: typeof BRIDGE_VERSION;
  adapterId: string;
  framework: string;
  rayId: string;
  querySite: { file: string; span: Span; callShape: string };
  resolvedType: ResolvedTypeEvidence;
  declaration: DeclarationEvidence;
  tableName: string;
  dataObjectId: string;
  canonicalDataObjectKey: string;
  operation: string | null;
  proofChain: ProofChainLink[];
  evidenceConfidence: "verified_static";
  caveats: string[];
  canPresentAsCompleteGraph: false;
}

export interface AbstainUnknown {
  kind: string;
  adapterId: string;
  framework: string;
  file: string;
  span: Span;
  reason: string;
  missingLink: string;
  unknownRole: "data_relevant_gap";
  caveat: string;
  canPresentAsCompleteGraph: false;
}

const NOT_ABSENCE = "Abstain, not absence: a query site Akasha could not statically resolve to a proven table declaration. Unknown does not imply no access.";
const RAY_CAVEATS = [
  "Static structural/SCIP evidence only. Not runtime access, not data lineage, not safe-edit, not security, not a complete graph.",
  "Table target proven by following the enclosing concrete model type to its framework table declaration; never guessed, never from file name.",
];

function deterministicRayId(framework: string, site: QuerySiteEvidence, tableName: string): string {
  // No crypto needed for determinism here; a stable string id keyed by the proven facts.
  const key = `${framework}|${site.file}|${site.span.startLine}:${site.span.startColumn}|${tableName}`;
  let h = 0;
  for (let i = 0; i < key.length; i += 1) { h = (Math.imul(31, h) + key.charCodeAt(i)) | 0; }
  return `repo-bridge-${framework}:ray:${(h >>> 0).toString(16).padStart(8, "0")}`;
}

function abstainOf(site: QuerySiteEvidence, framework: string, reason: string, missingLink: string): AbstainUnknown {
  return {
    kind: `bridge_${framework}_${missingLink}`,
    adapterId: site.adapterId,
    framework,
    file: site.file,
    span: site.span,
    reason,
    missingLink,
    unknownRole: "data_relevant_gap",
    caveat: NOT_ABSENCE,
    canPresentAsCompleteGraph: false,
  };
}

/**
 * Run the bridge over query sites with one resolver. Emits a verified ray ONLY when the resolver is
 * "validated" AND the full proof chain (type → declaration → data object) is complete; otherwise a
 * loud abstain unknown. The core never inspects framework specifics — it only checks completeness.
 */
export function runBridge(
  sites: QuerySiteEvidence[],
  resolver: DeclarationResolver,
  ctx: unknown,
): { rays: BridgeRay[]; abstains: AbstainUnknown[] } {
  const rays: BridgeRay[] = [];
  const abstains: AbstainUnknown[] = [];
  const seen = new Set<string>();

  for (const site of sites) {
    // Defense in depth: a resolver that is not validated can never produce a ray.
    if (resolver.status !== "validated") {
      abstains.push(abstainOf(site, resolver.framework, `${resolver.framework} resolver is ${resolver.status}: ${resolver.rationale}`, "resolver_not_validated"));
      continue;
    }

    const typeEv = resolver.resolveType(site, ctx);
    if (isAbstain(typeEv)) {
      abstains.push(abstainOf(site, resolver.framework, typeEv.detail || typeEv.abstain, typeEv.abstain));
      continue;
    }
    if (!typeEv.concreteType) { abstains.push(abstainOf(site, resolver.framework, "resolver returned no concrete type", "no_concrete_type")); continue; }

    const declEv = resolver.resolveDeclaration(typeEv, ctx);
    if (isAbstain(declEv)) {
      abstains.push(abstainOf(site, resolver.framework, declEv.detail || declEv.abstain, declEv.abstain));
      continue;
    }
    // Core proof-chain completeness gate — every link must be present and evidence-backed.
    if (!declEv.tableName || !declEv.dataObjectId || !declEv.canonicalDataObjectKey || !declEv.declFile) {
      abstains.push(abstainOf(site, resolver.framework, "declaration evidence incomplete (missing table/data-object/declaration link)", "incomplete_declaration"));
      continue;
    }

    const rayId = deterministicRayId(resolver.framework, site, declEv.tableName);
    if (seen.has(rayId)) continue; // dedup: one ray per (site, table)
    seen.add(rayId);

    rays.push({
      bridgeVersion: BRIDGE_VERSION,
      adapterId: site.adapterId,
      framework: resolver.framework,
      rayId,
      querySite: { file: site.file, span: site.span, callShape: site.callShape },
      resolvedType: typeEv,
      declaration: declEv,
      tableName: declEv.tableName,
      dataObjectId: declEv.dataObjectId,
      canonicalDataObjectKey: declEv.canonicalDataObjectKey,
      operation: site.operation || null,
      proofChain: [
        { step: "query_site", evidence: site.callShape, file: site.file, span: site.span },
        { step: "resolved_type", evidence: `${typeEv.evidenceKind}: ${typeEv.concreteType}`, file: typeEv.file, span: typeEv.span },
        { step: "declaration", evidence: `${declEv.declKind}: ${declEv.tableName}`, file: declEv.declFile, span: declEv.declSpan },
        { step: "data_object", evidence: `${declEv.canonicalDataObjectKey} (${declEv.dataObjectId})` },
      ],
      evidenceConfidence: "verified_static",
      caveats: RAY_CAVEATS,
      canPresentAsCompleteGraph: false,
    });
  }

  return { rays, abstains };
}
