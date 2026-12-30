// Akasha CALLS Abstain Family Map v0 — canonical, deterministic read-side grouping.
//
// This is NOT a classifier. It performs ONE thing: map an already-emitted CALLS abstain
// `reason` string to an aggregate family bucket. It reads ONLY the reason string — never
// file/line/callee/caller/symbol/source/evidence-tier. Same reason -> same family, always.
//
// It explains WHY a first-party CALLS edge was not emitted, grouped into families that make the
// boundary shape legible (expected static ceiling vs potentially-recoverable). It does not
// reclassify rows, inspect source, join symbol tables, or infer anything. Unmapped reasons ->
// OTHER (named + counted, never dropped).

export type CallsAbstainFamily =
  | "LEAVES_REPO"
  | "NOT_FIRST_PARTY"
  | "IRREDUCIBLY_DYNAMIC"
  | "CALLER_UNNAMEABLE"
  | "OTHER";

// Fixed presentation order for families (used by the breakdown builder).
export const CALLS_ABSTAIN_FAMILY_ORDER: CallsAbstainFamily[] = [
  "LEAVES_REPO",
  "NOT_FIRST_PARTY",
  "IRREDUCIBLY_DYNAMIC",
  "CALLER_UNNAMEABLE",
  "OTHER",
];

// Canonical reason -> family mapping. Every reason the CALLS producer can currently emit
// (across Rust / Python / TypeScript legs) is listed here explicitly. A reason NOT present in
// this table maps to OTHER via familyForReason(). Keep this table the single source of truth.
export const CALLS_ABSTAIN_REASON_FAMILY: Readonly<Record<string, CallsAbstainFamily>> = {
  // --- LEAVES_REPO: callee is std/external or otherwise outside the first-party target. ---
  external_callee: "LEAVES_REPO",

  // --- NOT_FIRST_PARTY: resolved to nothing first-party, not indexable as a first-party callee,
  //     or not a real first-party function-call edge (includes external-method calls AND non-call
  //     syntax like enum/struct construction). The reason enum alone CANNOT split those sub-kinds. ---
  unresolved_reference: "NOT_FIRST_PARTY",
  unindexed_callee: "NOT_FIRST_PARTY",
  non_callable_target: "NOT_FIRST_PARTY",

  // --- IRREDUCIBLY_DYNAMIC: no static callee exists by definition, or the static target cannot be
  //     reduced without runtime information. ---
  unresolved_dynamic_dispatch: "IRREDUCIBLY_DYNAMIC",
  trait_object_dispatch: "IRREDUCIBLY_DYNAMIC",
  generic_type_dispatch: "IRREDUCIBLY_DYNAMIC",
  function_pointer_call: "IRREDUCIBLY_DYNAMIC",
  closure_variable_call: "IRREDUCIBLY_DYNAMIC",
  // Defensive: not in the current CallsAbstainReason enum (the producer emits *_dispatch), but named
  // in the canonical spec — pre-mapped so it buckets correctly if a future producer emits it.
  unresolved_dynamic_call: "IRREDUCIBLY_DYNAMIC",

  // --- CALLER_UNNAMEABLE: callee known, caller context unavailable/unnameable. The only family
  //     treated as borderline-recoverable. ---
  caller_context_gap: "CALLER_UNNAMEABLE",

  // --- OTHER (intentionally listed): a declared reason whose meaning is genuinely "role of the
  //     reference could not be determined". Mapped to OTHER on purpose (not a mapping omission) so
  //     it is named + counted, not silently absorbed. ---
  unknown_reference_role: "OTHER",
  // Base syntax observed in a first-party file that no accepted semantic config indexed.
  coverage_excluded: "OTHER",
};

// The set of reasons intentionally mapped above (used by tests to assert no known reason silently
// falls to OTHER). A real current CALLS reason absent from this set is a mapping bug.
export const KNOWN_CALLS_ABSTAIN_REASONS: ReadonlySet<string> = new Set(
  Object.keys(CALLS_ABSTAIN_REASON_FAMILY),
);

// Human-readable, per-family provable verdict (re-presentation, not a claim about individual rows).
export const CALLS_ABSTAIN_FAMILY_PROVABLE: Readonly<Record<CallsAbstainFamily, string>> = {
  LEAVES_REPO: "not a first-party edge (expected boundary: callee is std/external/outside the target)",
  NOT_FIRST_PARTY:
    "not a first-party function-call edge (includes external-method calls AND non-call syntax like enum/struct construction; the reason enum alone cannot split these)",
  IRREDUCIBLY_DYNAMIC: "not a first-party edge (expected boundary: no static callee without runtime information)",
  CALLER_UNNAMEABLE: "callee known, caller unresolved (borderline recoverable)",
  OTHER: "unclassified reason",
};

/**
 * Map a single CALLS abstain reason to its family. Reads ONLY the reason string.
 * Unknown / newly-seen reasons -> OTHER (never dropped, never guessed).
 */
export function familyForReason(reason: string): CallsAbstainFamily {
  return CALLS_ABSTAIN_REASON_FAMILY[reason] ?? "OTHER";
}

// ----------------------------------------------------------------- boundary breakdown
export const CALLS_ABSTAIN_BOUNDARY_NOTE =
  "Breakdown of CALLS rows not emitted as verified first-party edges, grouped by their existing typed reason. " +
  "This re-presents CALLS abstain reasons; it does not reclassify rows or inspect source code. " +
  "Most families are static boundaries, not necessarily missed coverage.";

export type CallsAbstainBoundaryBreakdown = {
  schemaVersion: "akasha.calls_abstain_boundary.v0";
  total_abstains: number;
  by_family: Array<{
    family: CallsAbstainFamily;
    member_reasons: string[];
    count: number;
    pct: number;
    provable: string;
  }>;
  by_reason: Array<{ reason: string; family: CallsAbstainFamily; count: number; pct: number }>;
  recoverable: { family: "CALLER_UNNAMEABLE"; count: number; pct: number };
  note: string;
};

// Stable one-decimal percentage of `total`. total===0 -> 0.
function pctOf(count: number, total: number): number {
  if (total <= 0) return 0;
  return +((count / total) * 100).toFixed(1);
}

/**
 * Deterministic aggregate breakdown of CALLS abstain rows by reason-family. PURE: reads ONLY
 * `row.reason` on each input. Same rows -> byte-identical output. No row is dropped; unmapped
 * reasons land in OTHER, named and counted.
 *
 * The parameter type is intentionally restricted to `{ reason: string }[]` — the family choice
 * cannot depend on file/line/callee/caller/symbol/source (provenance guard).
 */
export function callsAbstainBoundaryBreakdown(
  abstainRows: Array<{ reason: string }>,
): CallsAbstainBoundaryBreakdown {
  const total = abstainRows.length;

  // Tally per reason (bare reason string only).
  const reasonCount = new Map<string, number>();
  for (const row of abstainRows) {
    const reason = String(row?.reason ?? "");
    reasonCount.set(reason, (reasonCount.get(reason) ?? 0) + 1);
  }

  // Aggregate reasons into families.
  const familyCount = new Map<CallsAbstainFamily, number>();
  const familyReasons = new Map<CallsAbstainFamily, Set<string>>();
  for (const [reason, count] of reasonCount) {
    const fam = familyForReason(reason);
    familyCount.set(fam, (familyCount.get(fam) ?? 0) + count);
    (familyReasons.get(fam) ?? familyReasons.set(fam, new Set()).get(fam)!).add(reason);
  }

  // by_family: fixed family order, only families that actually occur.
  const by_family = CALLS_ABSTAIN_FAMILY_ORDER.filter((f) => (familyCount.get(f) ?? 0) > 0).map((family) => {
    const count = familyCount.get(family) ?? 0;
    return {
      family,
      member_reasons: [...(familyReasons.get(family) ?? new Set<string>())].sort(),
      count,
      pct: pctOf(count, total),
      provable: CALLS_ABSTAIN_FAMILY_PROVABLE[family],
    };
  });

  // by_reason: count descending, then reason ascending.
  const by_reason = [...reasonCount.entries()]
    .map(([reason, count]) => ({ reason, family: familyForReason(reason), count, pct: pctOf(count, total) }))
    .sort((a, b) => (b.count - a.count) || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0));

  const recoverableCount = familyCount.get("CALLER_UNNAMEABLE") ?? 0;

  return {
    schemaVersion: "akasha.calls_abstain_boundary.v0",
    total_abstains: total,
    by_family,
    by_reason,
    recoverable: { family: "CALLER_UNNAMEABLE", count: recoverableCount, pct: pctOf(recoverableCount, total) },
    note: CALLS_ABSTAIN_BOUNDARY_NOTE,
  };
}
