// Akasha Unified Gap Capability Surface v0 — ONE ranked, deduped feed that merges the call-site eligible gaps
// (eligible-gap-surface) + data_relevant_gap proposals (buildProposals) + dark-star DISCOVERY TARGETS into a
// single row shape whose ceiling/writer/blocked_by are all registry-sourced. READ-ONLY: no scan, no write, no
// sidecar mutation. The two existing surfaces remain for compat; this is the unified read-side view.
//
// PRODUCT INVARIANT: every row carries its computed ceiling; a NONE_POSSIBLE / NOT_PROPOSABLE row never
// renders a fill affordance. dark stars enter as GENERATORS (a proposal must add a concrete site) — never as a
// fillable "unused/dead" claim.

import fs from "node:fs";
import path from "node:path";
import { buildEligibleGapSurface } from "./eligible-gap-surface-v0";
import { buildProposals } from "./autocomplete-inference-loop-v0";
import {
  getClassRecord, computeInstanceCeiling, CEILINGS, CEILING, ceilingRank, GAP_CLASSES, isCeiling, rendersFillAffordance,
  CONFIRMATION_PATH_ONE_LINERS, type Ceiling, type GapClass, type ConfirmationPath,
} from "./lib/gap-capability-registry-v0";

type Json = Record<string, any>;
const ROOT = process.cwd();
const resolveTarget = (t: string) => (path.isAbsolute(t) ? t : path.join(ROOT, t));
function readNd(fp: string): Json[] { if (!fs.existsSync(fp)) return []; const t = fs.readFileSync(fp, "utf8").trim(); return t ? t.split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) as Json[] : []; }

export const GAP_CAPABILITY_SURFACE_SCHEMA = "akasha.gap_capability_surface.v0" as const;

export interface GapCapabilityRow {
  id: string;                       // gap_id | unknownId | discovery-target key
  row_kind: "gap" | "discovery_target";
  class: GapClass | "discovery_target";
  ceiling: Ceiling;                 // COMPUTED per-instance (agents read this field only)
  proposable: boolean;
  writer_tool: string | null;
  verdict_timing: "synchronous" | "next_rescan" | "none";
  confirmation_path: ConfirmationPath;       // HOW (if ever) this class becomes confirmed
  confirmation_path_note?: string;            // registry-sourced one-liner
  site?: { file: string; line: number };
  target?: { dataObjectId: string; qualified_name?: string };
  family?: string | null;
  reason?: string | null;
  blocked_by?: string | null;
  why_not_confirmable?: string | null;
  future_verifier?: string | null;
  proposals_must_include?: readonly string[];
  note?: string;
  rank_basis: string;
}

const clean = <T extends object>(o: T): T => { for (const k of Object.keys(o)) if ((o as any)[k] === undefined) delete (o as any)[k]; return o; };

/** Merge the three sources into one ranked, deduped feed. Pure read. */
export function buildGapCapabilitySurface(targetInput: string, opts: { limit?: number; includeDynamic?: boolean } = {}): Json {
  const targetRoot = resolveTarget(targetInput);
  const rows: GapCapabilityRow[] = [];
  const seen = new Set<string>();
  const push = (r: GapCapabilityRow) => { if (seen.has(r.id)) return; seen.add(r.id); rows.push(clean(r)); };

  // ---- source A: call-site eligible gaps (unresolved_ref / unindexed_callee / dynamic_call) ----
  let eligible: Json[] = [];
  try { eligible = (buildEligibleGapSurface(targetRoot, { includeDynamic: opts.includeDynamic !== false }).eligible as Json[]) ?? []; } catch { eligible = []; }
  for (const g of eligible) {
    const cls = String(g.gap_kind) as GapClass;
    const rec = getClassRecord(cls);
    push({
      id: String(g.gap_id), row_kind: "gap", class: cls,
      ceiling: (g.ceiling as Ceiling) ?? computeInstanceCeiling(cls),
      proposable: g.proposable ?? (rec.writer_tool !== null),
      writer_tool: rec.writer_tool, verdict_timing: rec.verdict_timing,
      confirmation_path: rec.confirmation_path, confirmation_path_note: CONFIRMATION_PATH_ONE_LINERS[rec.confirmation_path],
      site: { file: String(g.file), line: Number(g.line) },
      reason: g.origin ?? null, blocked_by: g.blocked_by ?? rec.blocked_by, why_not_confirmable: rec.why_not_confirmable, future_verifier: rec.future_verifier,
      rank_basis: `${g.rank?.rank_source ?? "eligible"}#${g.rank?.global_rank ?? "?"}`,
    });
  }

  // ---- source B: data_relevant_gap proposals (table-fill, CONFIRMABLE next_rescan). buildProposals returns
  // the HOTTEST-N preview (capped), so we record the TRUE universe total to avoid a silent cap. ----
  let proposals: Json[] = [];
  let drgTotal = 0, drgReturned = 0;
  try { const bp = buildProposals(targetRoot, { limit: 50 }); proposals = (bp.proposals as Json[]) ?? []; drgTotal = Number(bp.totalDataRelevantGaps ?? proposals.length); drgReturned = Number(bp.returned ?? proposals.length); } catch { proposals = []; }
  const drgRec = getClassRecord("data_relevant_gap");
  for (const p of proposals) {
    const site = p.file_path && p.span?.startLine != null ? { file: String(p.file_path), line: Number(p.span.startLine) } : undefined;
    push({
      id: String(p.unknownId), row_kind: "gap", class: "data_relevant_gap",
      ceiling: computeInstanceCeiling("data_relevant_gap"), proposable: true,
      writer_tool: drgRec.writer_tool, verdict_timing: drgRec.verdict_timing,
      confirmation_path: drgRec.confirmation_path, confirmation_path_note: CONFIRMATION_PATH_ONE_LINERS[drgRec.confirmation_path],
      ...(site ? { site } : {}),
      reason: p.hotnessKind ?? null, blocked_by: null, why_not_confirmable: drgRec.why_not_confirmable, future_verifier: drgRec.future_verifier,
      rank_basis: `hotness:${p.hotnessKind ?? "none"}#${p.hotnessScore ?? 0}`,
    });
  }

  // ---- source C: dark-star DISCOVERY TARGETS (generators, not gaps). A proposal must add {file,line}. ----
  const stars = readNd(path.join(targetRoot, "render-pack/v1/render_data_stars.ndjson"));
  const dsRec = getClassRecord("dark_star_unused");
  let discoveryCount = 0;
  for (const s of stars) {
    const isDark = s.dark_star_state === "dark_unknown_coverage" || s.no_bridge_evidence === true || Number(s.accepted_ray_count ?? 0) === 0;
    if (!isDark) continue;
    const dataObjectId = String(s.data_object_id || s.dataObjectId || "");
    if (!dataObjectId) continue;
    discoveryCount++;
    push({
      id: `discovery:${dataObjectId}`, row_kind: "discovery_target", class: "discovery_target",
      // the GENERATED table_link proposal would be CONFIRMABLE; the dark star itself is NONE_POSSIBLE for "unused".
      ceiling: CEILING.CONFIRMABLE, proposable: false, writer_tool: getClassRecord("table_link").writer_tool, verdict_timing: getClassRecord("table_link").verdict_timing,
      confirmation_path: getClassRecord("table_link").confirmation_path, confirmation_path_note: CONFIRMATION_PATH_ONE_LINERS[getClassRecord("table_link").confirmation_path],
      target: clean({ dataObjectId, qualified_name: s.qualified_name ?? undefined }) as GapCapabilityRow["target"],
      blocked_by: dsRec.blocked_by, why_not_confirmable: dsRec.why_not_confirmable,
      proposals_must_include: ["site.file", "site.line", "dataObjectId"],
      note: "propose a concrete site→table claim (fillType table_link_target); the table alone is not proposable. No unused/dead/safe-to-delete claim is offered.",
      rank_basis: `dark_star:${dataObjectId}`,
    });
  }

  const byClass: Record<string, number> = {};
  for (const r of rows) byClass[r.class] = (byClass[r.class] ?? 0) + 1;
  const limited = opts.limit && opts.limit > 0 ? rows.slice(0, opts.limit) : rows;

  // Honest preview accounting: call-site classes are COMPLETE; data_relevant_gap is a hottest-N preview of
  // its true universe. Surfaced so the counts header is never mistaken for the complete data_relevant_gap set.
  const previews = drgTotal > drgReturned ? { data_relevant_gap: { shown: drgReturned, total: drgTotal, basis: "hottest-N preview (buildProposals cap); call-site classes are complete" } } : {};
  return {
    schemaVersion: GAP_CAPABILITY_SURFACE_SCHEMA, surface: "gap_capability_surface",
    target: path.basename(targetRoot),
    counts: { total: rows.length, byClass, discoveryTargets: discoveryCount },
    previews,
    rows: limited,
    contract: "Unified read-side gap feed. Each row carries its registry-computed ceiling; a proposal is RECORDED and receives a VERDICT — never added/accepted, never served as an edge. NOT_PROPOSABLE/NONE_POSSIBLE rows render no fill affordance.",
    canPresentAsCompleteGraph: false,
  };
}

// =================================================================================================
// QUERY ENGINE — filter + ceiling-first order + STABLE order-key cursor + counts header. Backs the MCP
// tool (Cell 1) and the CLI listing face (Cell 4). Pure read over buildGapCapabilitySurface.
// =================================================================================================
export class GapSurfaceParamError extends Error { readonly code = "invalid_param"; constructor(msg: string) { super(msg); this.name = "GapSurfaceParamError"; } }

export interface GapSurfaceQuery {
  classes?: string[];
  ceilings?: string[];
  proposable_only?: boolean;
  limit?: number;              // 1-200, default 50
  cursor?: string;
  includeDynamic?: boolean;
}

// The order key encoded in a cursor: (ceiling_rank, rank_basis, class, id). STABLE across regenerated/
// filtered feeds — a resumed page skips exactly the rows at-or-before the last-seen key, no offset.
interface OrderKey { cr: number; rb: string; cl: string; id: string }
function orderKeyOf(r: GapCapabilityRow): OrderKey { return { cr: ceilingRank(r.ceiling as Ceiling), rb: String(r.rank_basis ?? ""), cl: String(r.class), id: String(r.id) }; }
function cmpKey(a: OrderKey, b: OrderKey): number { return a.cr - b.cr || a.rb.localeCompare(b.rb) || a.cl.localeCompare(b.cl) || a.id.localeCompare(b.id); }
function encodeCursor(k: OrderKey): string { return Buffer.from(JSON.stringify(k)).toString("base64url"); }
function decodeCursor(c: string): OrderKey | null { try { const k = JSON.parse(Buffer.from(c, "base64url").toString("utf8")); if (typeof k?.cr === "number" && typeof k?.rb === "string" && typeof k?.cl === "string" && typeof k?.id === "string") return k; } catch { /* fall through */ } return null; }

function validateQuery(q: GapSurfaceQuery): { classes: Set<string> | null; ceilings: Set<Ceiling> | null } {
  let classes: Set<string> | null = null;
  if (q.classes !== undefined) {
    if (!Array.isArray(q.classes)) throw new GapSurfaceParamError("classes must be an array of registry class names");
    for (const c of q.classes) if (!(GAP_CLASSES as readonly string[]).includes(String(c))) throw new GapSurfaceParamError(`unknown class '${c}' (closed set: ${GAP_CLASSES.join(", ")})`);
    classes = new Set(q.classes.map(String));
  }
  let ceilings: Set<Ceiling> | null = null;
  if (q.ceilings !== undefined) {
    if (!Array.isArray(q.ceilings)) throw new GapSurfaceParamError("ceilings must be an array of CEILING values");
    for (const c of q.ceilings) if (!isCeiling(c)) throw new GapSurfaceParamError(`unknown ceiling '${c}' (closed set: ${CEILINGS.join(", ")})`);
    ceilings = new Set(q.ceilings as Ceiling[]);
  }
  if (q.limit !== undefined && (typeof q.limit !== "number" || q.limit < 1 || q.limit > 200)) throw new GapSurfaceParamError("limit must be a number in [1, 200]");
  return { classes, ceilings };
}

// The NONE_POSSIBLE audit face of a dark star: the "is this table unused?" claim the system REFUSES.
// Synthesized (never a fill affordance) only on explicit request — never in the default/proposable feed.
function nonePossibleRowFromDiscovery(d: GapCapabilityRow): GapCapabilityRow {
  const ds = getClassRecord("dark_star_unused");
  return clean({
    id: `none_possible:${d.target?.dataObjectId ?? d.id}`, row_kind: "gap", class: "dark_star_unused",
    ceiling: CEILING.NONE_POSSIBLE, proposable: false, writer_tool: null, verdict_timing: "none",
    confirmation_path: ds.confirmation_path, confirmation_path_note: CONFIRMATION_PATH_ONE_LINERS[ds.confirmation_path],
    ...(d.target ? { target: d.target } : {}),
    blocked_by: ds.blocked_by, why_not_confirmable: ds.why_not_confirmable,
    note: "the 'is this table unused/dead/safe-to-delete?' claim is refused: absence of accepted rays is not static evidence. No fill affordance.",
    rank_basis: `none_possible:${d.target?.dataObjectId ?? d.id}`,
  }) as GapCapabilityRow;
}

/** Query the unified surface: validate → filter (classes/ceilings/proposable_only + NONE_POSSIBLE matrix) →
 *  ceiling-first order → cursor-resume → page. Returns rows + truncation + counts_by_class_and_ceiling. */
export function queryGapCapabilitySurface(targetInput: string, q: GapSurfaceQuery = {}): Json {
  const { classes, ceilings } = validateQuery(q);
  const limit = q.limit ?? 50;
  const wantNonePossible = !q.proposable_only && !!ceilings?.has(CEILING.NONE_POSSIBLE);

  const base = buildGapCapabilitySurface(targetInput, { includeDynamic: q.includeDynamic !== false });
  let rows = (base.rows as GapCapabilityRow[]).slice();

  // NONE_POSSIBLE matrix: default & proposable_only EXCLUDE it; it returns ONLY when explicitly requested.
  if (wantNonePossible) for (const d of rows.filter((r) => r.row_kind === "discovery_target")) rows.push(nonePossibleRowFromDiscovery(d));

  const filtered = rows.filter((r) => {
    if (r.ceiling === CEILING.NONE_POSSIBLE && !wantNonePossible) return false;   // never leaks by default
    if (q.proposable_only && !r.proposable) return false;                   // proposable_only also drops NONE_POSSIBLE + discovery
    if (classes && !classes.has(String(r.class))) return false;
    if (ceilings && !ceilings.has(r.ceiling as Ceiling)) return false;
    return true;
  });

  // counts_by_class_and_ceiling over the FULL filtered feed (visible from page one).
  const counts_by_class_and_ceiling: Record<string, Record<string, number>> = {};
  const counts_by_ceiling: Record<string, number> = {};
  for (const r of filtered) {
    (counts_by_class_and_ceiling[r.class] ??= {})[r.ceiling] = ((counts_by_class_and_ceiling[r.class] ??= {})[r.ceiling] ?? 0) + 1;
    counts_by_ceiling[r.ceiling] = (counts_by_ceiling[r.ceiling] ?? 0) + 1;
  }

  filtered.sort((a, b) => cmpKey(orderKeyOf(a), orderKeyOf(b)));
  const cur = q.cursor ? decodeCursor(q.cursor) : null;
  const started = cur ? filtered.filter((r) => cmpKey(orderKeyOf(r), cur) > 0) : filtered;
  const page = started.slice(0, limit);
  const hasMore = started.length > page.length;
  const nextCursor = hasMore && page.length ? encodeCursor(orderKeyOf(page[page.length - 1]!)) : null;

  return {
    schemaVersion: GAP_CAPABILITY_SURFACE_SCHEMA, surface: "gap_capability_surface",
    target: base.target,
    counts_by_class_and_ceiling, counts_by_ceiling, matched_total: filtered.length,
    ...(base.previews && Object.keys(base.previews).length ? { previews: base.previews } : {}),
    returned: page.length, has_more: hasMore, ...(nextCursor ? { next_cursor: nextCursor } : {}),
    rows: page,
    contract: base.contract,
    canPresentAsCompleteGraph: false,
  };
}

// ---- CLI: akasha:gap-surface:v0 -- --repo <runRoot> [--limit N] [--include-dynamic true|false] ----
function parseArgs(argv: string[]): Json {
  const o: Json = { includeDynamic: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo") o.repo = argv[++i];
    else if (a === "--limit") o.limit = Number(argv[++i]);
    else if (a === "--include-dynamic") o.includeDynamic = String(argv[++i]).toLowerCase() !== "false";
  }
  return o;
}
function isMain(): boolean { try { return path.resolve(process.argv[1] ?? "") === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")); } catch { return false; } }
if (isMain()) {
  const o = parseArgs(process.argv.slice(2));
  if (!o.repo) { process.stderr.write("usage: --repo <runRoot> [--limit N] [--include-dynamic true|false]\n"); process.exit(2); }
  const out = buildGapCapabilitySurface(o.repo, { includeDynamic: o.includeDynamic, ...(o.limit ? { limit: o.limit } : {}) });
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  process.exit(0);
}
