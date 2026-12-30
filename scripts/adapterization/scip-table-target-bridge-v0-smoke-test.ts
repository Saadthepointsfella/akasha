// Tests for the SCIP-backed table-target bridge (v0). Diesel validated; others abstain by default.
// Synthetic fixtures exercise the resolver proof/abstain logic. (Checks against unpinned local clones of
// public repositories were removed: a test may only assert results from pinned public commits or in-tree fixtures.)

import fs from "node:fs";
import path from "node:path";
import {
  runBridge, BRIDGE_VERSION, type DeclarationResolver, type QuerySiteEvidence,
} from "../scip-table-target-bridge-v0";
import {
  buildDieselBridgeContext, collectDieselGenericQuerySites, dieselResolver,
  seaormResolver, sqlxResolver, djangoResolver, sqlalchemyResolver, supabaseResolver,
} from "../scip-table-target-resolvers-v0";
import { runRepoDieselDispatch } from "../repo-rust-orm-dispatch-v0";

const ROOT = process.cwd();
const TMP = path.join(ROOT, ".tmp", "bridge-test-fixture");
function assert(c: boolean, m: string): void { if (!c) throw new Error(`ASSERT FAILED: ${m}`); }

// ---- synthetic Diesel fixture (file name deliberately != table name) ----
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(path.join(TMP, "src"), { recursive: true });
// model file NAMED "payments.rs" but declares tables widgets/doohickeys/orphans (no file-name proof!)
fs.writeFileSync(path.join(TMP, "src", "payments.rs"), `
#[derive(Identifiable)]
#[diesel(table_name = widgets, check_for_backend(diesel::pg::Pg))]
pub struct Widget { pub id: i32 }

#[diesel(table_name = doohickeys)]
pub struct Doohickey { pub id: i32 }

pub struct Orphan { pub id: i32 }
`);
fs.writeFileSync(path.join(TMP, "src", "query.rs"), `
use diesel::associations::HasTable;
impl Widget {
    pub fn find(conn: &C) -> R { generics::generic_find_by_id::<<Self as HasTable>::Table, _, _>(conn, 1) }
}
impl Doohickey {
    pub fn ins(self, conn: &C) -> R { generics::generic_insert(conn, self) }
}
impl Orphan {
    pub fn find(conn: &C) -> R { generics::generic_find_by_id::<<Self as HasTable>::Table, _, _>(conn, 1) }
}
impl<T: HasTable> QueryDslExt for T {
    pub fn filt(conn: &C) -> R { generics::generic_filter::<<Self as HasTable>::Table, _, _, Self>(conn) }
}
`);
const synthObjects = [{ object_name: "widgets", qualified_name: "public.widgets", data_object_id: "do:widgets" }]; // doohickeys deliberately absent
const synthCtx = buildDieselBridgeContext(TMP, synthObjects);
const synthSites = collectDieselGenericQuerySites(TMP);
const synth = runBridge(synthSites, dieselResolver, synthCtx);

// 4: reads actual #[diesel(table_name)] attr
assert(synthCtx.modelTableMap.get("Widget")?.table === "widgets" && synthCtx.modelTableMap.get("Doohickey")?.table === "doohickeys", "4: resolver reads real #[diesel(table_name)] attr");
// 6 + 5: resolves Self/enclosing -> model -> table; NOT file name (file is payments.rs, table is widgets)
const widgetRay = synth.rays.find((r) => r.tableName === "widgets");
assert(Boolean(widgetRay) && widgetRay!.resolvedType.concreteType === "Widget", "6: resolves enclosing impl Self -> concrete model -> table");
assert(widgetRay!.tableName === "widgets" && !synth.rays.some((r) => r.tableName === "payments"), "5: table from attr, never from file name 'payments.rs'");
// 7: abstain when model has no table_name attr (Orphan)
assert(synth.abstains.some((a) => a.missingLink === "missing_table_name_attr"), "7: abstains missing_table_name_attr when model lacks the attr");
// 8: abstain when impl self is a generic parameter
assert(synth.abstains.some((a) => a.missingLink === "no_concrete_model_proof"), "8: abstains no_concrete_model_proof for generic impl self");
// 9: abstain when DATA inventory match missing (Doohickey->doohickeys not in inventory)
assert(synth.abstains.some((a) => a.missingLink === "no_inventory_match"), "9: abstains no_inventory_match when table absent from DATA inventory");
// 11/12/13/14/15: complete evidence chain on every ray
for (const r of synth.rays) {
  assert(r.proofChain.length === 4 && r.proofChain.map((p) => p.step).join(",") === "query_site,resolved_type,declaration,data_object", "12: every bridge ray has full proofChain[]");
  assert(Boolean(r.querySite.file && r.querySite.span), "14: ray has query-site evidence");
  assert(Boolean(r.declaration.declFile && r.declaration.tableName), "13: ray has declaration evidence");
  assert(Boolean(r.dataObjectId && r.canonicalDataObjectKey), "15: ray has DATA object evidence");
  assert(r.evidenceConfidence === "verified_static" && r.canPresentAsCompleteGraph === false, "25: ray verified_static + canPresentAsCompleteGraph false");
}
// 27: abstains ranked data_relevant_gap
assert(synth.abstains.every((a) => a.unknownRole === "data_relevant_gap"), "27: bridge abstains carry unknownRole data_relevant_gap");
// 28: bad evidence returns actionable diagnostic
assert(synth.abstains.every((a) => typeof a.reason === "string" && a.reason.length > 0 && typeof a.missingLink === "string"), "28: abstains carry actionable reason + missingLink");
// 24: canPresentAsCompleteGraph false on abstains too
assert(synth.abstains.every((a) => a.canPresentAsCompleteGraph === false), "24: canPresentAsCompleteGraph false on every abstain");
// 30: deterministic
assert(JSON.stringify(runBridge(synthSites, dieselResolver, synthCtx)) === JSON.stringify(synth), "30: deterministic output (byte-identical re-run)");

// 1: core source contains NO framework strings
const coreSrc = fs.readFileSync(path.join(ROOT, "scripts/scip-table-target-bridge-v0.ts"), "utf8");
for (const fw of ["diesel", "seaorm", "sqlx", "django", "sqlalchemy", "supabase", "table_name", "HasTable"]) {
  assert(!new RegExp(fw, "i").test(coreSrc), `1: core is framework-agnostic (no '${fw}')`);
}
// 2/3: core emits ray only when chain complete; abstain otherwise (synthetic validated resolver)
const fullResolver: DeclarationResolver = { framework: "x", status: "validated", rationale: "t", resolveType: () => ({ concreteType: "M", evidenceKind: "k", file: "f", span: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 } }), resolveDeclaration: () => ({ tableName: "t", declKind: "k", declFile: "f", declSpan: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 }, dataObjectId: "d", canonicalDataObjectKey: "s.t" }) };
const oneSite: QuerySiteEvidence = { adapterId: "x", file: "f", span: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 }, callShape: "c" };
assert(runBridge([oneSite], fullResolver, {}).rays.length === 1, "2: core emits ray when proof chain complete");
const incompleteResolver: DeclarationResolver = { ...fullResolver, resolveDeclaration: () => ({ tableName: "t", declKind: "k", declFile: "f", declSpan: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 } }) as any };
const inc = runBridge([oneSite], incompleteResolver, {});
assert(inc.rays.length === 0 && inc.abstains.length === 1 && inc.abstains[0].missingLink === "incomplete_declaration", "3: core abstains when proof chain incomplete (missing data object)");

// 18-22: unvalidated resolvers abstain by default; supabase out-of-mechanism
for (const [r, label] of [[seaormResolver, "seaorm"], [sqlxResolver, "sqlx"], [djangoResolver, "django"], [sqlalchemyResolver, "sqlalchemy"]] as const) {
  assert(r.status === "implemented_unvalidated", `${label} status implemented_unvalidated`);
  const res = runBridge([oneSite], r, {});
  assert(res.rays.length === 0 && res.abstains.length === 1, `18-21: ${label} resolver present but abstains by default (no rays)`);
}
assert(supabaseResolver.status === "out_of_mechanism_string_dataflow", "22a: supabase status out_of_mechanism_string_dataflow");
const sup = runBridge([oneSite], supabaseResolver, {});
assert(sup.rays.length === 0 && /string/i.test(supabaseResolver.rationale) && /dataflow/i.test(supabaseResolver.rationale), "22: supabase abstains always + reports string-dataflow out-of-mechanism");

// 23/26: bridge does not touch the ai_inferred sidecar / verified moat (structural assertions)
const resolversSrc = fs.readFileSync(path.join(ROOT, "scripts/scip-table-target-resolvers-v0.ts"), "utf8");
assert(!/ai_inferred|inferred\//i.test(coreSrc + resolversSrc) && !/writeInferred|readInferred/.test(coreSrc + resolversSrc), "23: bridge never reads/writes the ai_inferred sidecar (verified moat untouched)");

fs.rmSync(TMP, { recursive: true, force: true });
console.log(JSON.stringify({
  verdict: "SCIP_TABLE_TARGET_BRIDGE_TESTS_PASSED",
  bridgeVersion: BRIDGE_VERSION,
  synthRays: synth.rays.length, synthAbstainReasons: [...new Set(synth.abstains.map((a) => a.missingLink))].sort(),
  validatedResolvers: ["diesel"], scaffoldedAbstaining: ["seaorm", "sqlx", "django", "sqlalchemy"], outOfMechanism: ["supabase"],
}, null, 2));
