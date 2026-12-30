// who-implements: serve proven trait-implementation edges from the language substrate.
//
// WHY THIS EXISTS. Every substrate builder WRITES language_relationships.ndjson and, until this module,
// nothing in the repo READ it — the implements relation reached the substrate and was never served. The
// Rust adapter now proves 247 implements edges on lemmy; without a serving verb they are invisible to
// every consumer, agent and pack.
//
// Two producers feed the same lane and are NOT conflated:
//   - relationshipEvidence "scip_rust_symbol_descriptor": implementor and trait named directly on the row.
//   - SCIP SymbolInformation.relationship rows (Python/TypeScript): no trait name, so the display name is
//     derived from the target symbol descriptor and labelled nameSource="derived_from_scip_symbol".
//
// HONEST RESOLUTION. An unknown trait name is a typed NO_MATCH carrying candidates — never an empty
// success. A trait that exists but whose rows carry no resolved line keeps the rows and reports the
// missing lines as abstentions. Nothing here is promoted beyond what the producer proved.

import fs from "node:fs";
import path from "node:path";
import { forEachNdjsonStreamed } from "./lib/ndjson-stream-writer-v0";

type Json = Record<string, any>;

export type ImplementsRow = {
  implementorName: string;
  implementorType: string | null;
  traitName: string;
  traitType: string | null;
  file: string;
  line: number | null;
  lineProvenance: string | null;
  language: string;
  evidence: string;
  confidence: "proven_static";
  nameSource: "descriptor" | "derived_from_scip_symbol";
};

const slash = (v: string): string => String(v ?? "").replaceAll("\\", "/");

/** Last descriptor segment of a SCIP symbol, e.g. `... traits/Crud#read().` -> `Crud`. */
function traitNameFromScipSymbol(sym: string): string | null {
  const s = String(sym || "");
  const m = /([A-Za-z_]\w*)#(?:[A-Za-z_]\w*\(\)\.)?$/.exec(s.trim());
  if (m) return m[1]!;
  const tail = s.trim().split(/[\s/]+/).pop() || "";
  const bare = tail.replace(/[#().]+$/g, "");
  return /^[A-Za-z_]\w*$/.test(bare) ? bare : null;
}

/** Every merged relationships artifact in the run root, one per language substrate. */
export function relationshipArtifacts(runRoot: string): Array<{ language: string; relative: string; absolute: string }> {
  const base = path.join(runRoot, "language-substrate");
  if (!fs.existsSync(base)) return [];
  const out: Array<{ language: string; relative: string; absolute: string }> = [];
  for (const language of fs.readdirSync(base)) {
    const absolute = path.join(base, language, "merged", "v1", "language_relationships.ndjson");
    if (fs.existsSync(absolute)) out.push({ language, relative: `language-substrate/${language}/merged/v1/language_relationships.ndjson`, absolute });
  }
  return out;
}

/** Abstentions the producers recorded about impl evidence specifically. */
const IMPL_ABSTENTION_KINDS = new Set(["impl_line_unresolved", "unnameable_impl_self_type"]);

export function readImplementsRows(runRoot: string): { rows: ImplementsRow[]; artifacts: string[] } {
  const rows: ImplementsRow[] = [];
  const artifacts: string[] = [];
  for (const art of relationshipArtifacts(runRoot)) {
    artifacts.push(art.relative);
    forEachNdjsonStreamed(art.absolute, (raw: any) => {
      if (String(raw?.relationshipKind) !== "implements") return;
      const named = typeof raw?.traitName === "string" && raw.traitName;
      const traitName = named ? String(raw.traitName) : traitNameFromScipSymbol(String(raw?.targetScipSymbol ?? ""));
      if (!traitName) return;                                  // cannot name the trait: not servable, not guessed
      const implementorName = typeof raw?.implementorName === "string" && raw.implementorName
        ? String(raw.implementorName)
        : traitNameFromScipSymbol(String(raw?.sourceScipSymbol ?? "")) ?? "";
      if (!implementorName) return;
      rows.push({
        implementorName,
        implementorType: raw?.implementorType ?? null,
        traitName,
        traitType: raw?.traitType ?? null,
        file: slash(raw?.sourcePath ?? ""),
        line: Number.isFinite(raw?.sourceLine) ? Number(raw.sourceLine) : null,
        lineProvenance: raw?.lineProvenance ?? null,
        language: String(raw?.language ?? art.language),
        evidence: String(raw?.relationshipEvidence ?? "scip_relationship"),
        confidence: "proven_static",
        nameSource: named ? "descriptor" : "derived_from_scip_symbol",
      });
    });
  }
  return { rows, artifacts };
}

function readImplAbstentions(runRoot: string): { total: number; byKind: Record<string, number>; rows: Json[]; artifacts: string[] } {
  const byKind: Record<string, number> = {};
  const rows: Json[] = [];
  const artifacts: string[] = [];
  const base = path.join(runRoot, "language-substrate");
  if (!fs.existsSync(base)) return { total: 0, byKind, rows, artifacts };
  for (const language of fs.readdirSync(base)) {
    const absolute = path.join(base, language, "merged", "v1", "language_unknowns.ndjson");
    if (!fs.existsSync(absolute)) continue;
    artifacts.push(`language-substrate/${language}/merged/v1/language_unknowns.ndjson`);
    forEachNdjsonStreamed(absolute, (raw: any) => {
      const kind = String(raw?.kind ?? raw?.unknownKind ?? "");
      if (!IMPL_ABSTENTION_KINDS.has(kind)) return;
      byKind[kind] = (byKind[kind] ?? 0) + 1;
      if (rows.length < 50) rows.push({ kind, path: slash(raw?.path ?? ""), reason: raw?.reason ?? null });
    });
  }
  return { total: Object.values(byKind).reduce((a, b) => a + b, 0), byKind, rows, artifacts };
}

/** Trait names near a miss, so a wrong name yields candidates instead of a fabricated zero. */
function candidatesFor(query: string, all: Iterable<string>): string[] {
  const q = query.toLowerCase();
  const names = [...new Set(all)];
  const exactCase = names.filter((n) => n.toLowerCase() === q);
  const contains = names.filter((n) => n.toLowerCase().includes(q) || q.includes(n.toLowerCase()));
  return [...new Set([...exactCase, ...contains])].sort().slice(0, 20);
}

export function buildWhoImplementsOperation(input: { runRoot: string; trait: string; limit?: number }): { pack: Json; exitCode: number } {
  const runRoot = path.resolve(input.runRoot);
  const trait = String(input.trait ?? "").trim();
  const limit = Math.max(1, Math.min(5000, Number(input.limit ?? 500) || 500));
  const { rows, artifacts } = readImplementsRows(runRoot);
  const abstentions = readImplAbstentions(runRoot);
  const allTraits = rows.map((r) => r.traitName);

  const common = {
    schemaVersion: "akasha.who_implements.v0",
    operation: { name: "who-implements", edgeKind: "IMPLEMENTS" },
    runRoot: slash(runRoot),
    requested: { trait },
    canPresentAsCompleteGraph: false,
    provenance: { artifacts: [...artifacts, ...abstentions.artifacts], caveat: "Implements edges are static compiler-front-end evidence. Absence of an edge is not proof a type does not implement a trait." },
  };

  // A run root whose substrate proves no implements at all is a TIER GAP, not "no implementors".
  if (rows.length === 0) {
    return {
      pack: { ...common, status: "NO_IMPLEMENTS_LAYER", found: false, implementors: [],
        explanation: artifacts.length === 0
          ? "This run root has no language_relationships.ndjson, so implements questions cannot be answered."
          : "The substrate proved zero implements edges, so nothing may be concluded about implementors of any trait." },
      exitCode: 3,
    };
  }

  const matched = rows.filter((r) => r.traitName === trait);
  if (matched.length === 0) {
    return {
      pack: { ...common, status: "NO_MATCH", found: false, implementors: [],
        explanation: `No proven implements edge names the trait '${trait}'.`,
        candidates: candidatesFor(trait, allTraits),
        distinctTraits: new Set(allTraits).size },
      exitCode: 4,
    };
  }

  const sorted = matched.slice().sort((a, b) => a.file.localeCompare(b.file) || a.implementorName.localeCompare(b.implementorName));
  const returned = sorted.slice(0, limit);
  const unresolvedLines = matched.filter((r) => r.line === null);

  return {
    pack: {
      ...common,
      status: "RESOLVED",
      found: true,
      trait,
      implementors: returned,
      limits: { total: matched.length, returned: returned.length, truncated: matched.length > returned.length, beyond: Math.max(0, matched.length - returned.length) },
      lineResolution: { withLine: matched.length - unresolvedLines.length, withoutLine: unresolvedLines.length,
        note: "lineProvenance is stated per row; earliest_member_definition is the first member inside the impl block, not the impl keyword line." },
      abstentions: { total: abstentions.total, byKind: abstentions.byKind, rows: abstentions.rows,
        note: "Impl evidence the producers declined to turn into edges. Counted run-wide, not filtered to this trait." },
      evidence: { tiers: [...new Set(matched.map((r) => r.evidence))], confidence: "proven_static" },
    },
    exitCode: 0,
  };
}
