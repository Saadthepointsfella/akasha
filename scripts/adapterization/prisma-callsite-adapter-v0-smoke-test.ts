// Prisma Call-Site Data Adapter v0 — smoke test.
//
// Literal prisma.<model>.<op>() / tx.<model>.<op>() become DATA rays resolved against the Prisma schema
// model/accessor/table map; everything dynamic, receiver-unresolved, unknown-op, raw, or schema-ambiguous
// ABSTAINS. Operation kind comes ONLY from the literal method name. Pure detector + on-disk fixture
// dispatch + per-surface coverage feed. Documenso-scale validation lives in REPORT.md.
// Run: pnpm akasha:prisma:test:v0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PrismaSchemaIndex,
  classifyPrismaOperation,
  detectPrismaCallSitesInSource,
  modelAccessorFor,
  parsePrismaSchemaModelMap,
} from "../prisma-callsite-detector-v0";
import { discoverDataInventoryFromPrisma } from "../repo-prisma-inventory-discovery-v0";
import { runRepoPrismaDispatch } from "../repo-prisma-dispatch-v0";
import { computeDataCoverage } from "../lib/data-coverage-status-v0";

let pass = 0, fail = 0;
function assert(c: boolean, m: string): void { if (c) { pass++; } else { fail++; console.log(`  FAIL ${m}`); } }
const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const SCHEMA = `
model User {
  id Int @id
  email String
}
model Envelope {
  id Int @id
  title String
}
model DocumentMeta {
  id Int @id
  subject String
  @@map("document_meta")
}
`;
const models = parsePrismaSchemaModelMap(SCHEMA, "prisma/schema.prisma");
const index = new PrismaSchemaIndex(models);

function detect(src: string, idx: PrismaSchemaIndex = index) {
  const cands = detectPrismaCallSitesInSource({ text: src, fileRef: "f.ts", schemaIndex: idx });
  return {
    emits: cands.filter((c) => c.decision === "emit"),
    abstains: cands.filter((c) => c.decision === "abstain"),
    reasons: cands.filter((c) => c.decision === "abstain").map((c) => c.abstainReason),
  };
}

// 1: schema model map — 3 models, correct names.
assert(models.length === 3 && models.map((m) => m.modelName).sort().join(",") === "DocumentMeta,Envelope,User", "1: parse Prisma schema model map");

// 2: @@map resolves DocumentMeta -> document_meta (mappedBy @@map); default models keep their name.
{
  const dm = models.find((m) => m.modelName === "DocumentMeta")!;
  const user = models.find((m) => m.modelName === "User")!;
  assert(dm.tableName === "document_meta" && dm.mappedBy === "@@map", "2: @@map -> document_meta");
  assert(user.tableName === "User" && user.mappedBy === "default_model_name", "2b: default model name -> table name");
}

// 3: lowerCamelCase accessor resolves to model.
assert(modelAccessorFor("User") === "user" && modelAccessorFor("DocumentMeta") === "documentMeta" && modelAccessorFor("OAuthClient") === "oAuthClient", "3: model accessor (first-char-lower)");
assert(index.resolve("documentMeta").model?.tableName === "document_meta", "3b: accessor documentMeta resolves to document_meta table");

// 4: direct new PrismaClient receiver emits a ray.
{
  const r = detect(`import { PrismaClient } from "@prisma/client";\nconst prisma = new PrismaClient();\nasync function f(){ return prisma.user.findMany(); }`);
  assert(r.emits.length === 1 && r.emits[0]!.operationKind === "read" && r.emits[0]!.tableName === "User", "4: new PrismaClient receiver emits ray");
}

// 5: imported singleton from a known prisma source emits.
{
  const r = detect(`import { prisma } from "@acme/prisma";\nasync function f(){ return prisma.envelope.create({}); }`);
  assert(r.emits.length === 1 && r.emits[0]!.operationKind === "create", "5: imported singleton receiver emits ray");
}

// 6: simple alias receiver emits.
{
  const r = detect(`import { prisma } from "./db";\nconst db = prisma;\nfunction f(){ return db.user.delete({}); }`);
  assert(r.emits.length === 1 && r.emits[0]!.operationKind === "delete" && r.emits[0]!.receiverKind === "prisma_client", "6: alias receiver emits ray");
}

// 7: transaction callback tx emits ONLY inside scope; a tx outside is an unresolved receiver.
{
  const r = detect(`import { prisma } from "./db";\nasync function f(){ await prisma.$transaction(async (tx) => { await tx.envelope.update({}); }); }\nfunction g(tx){ return tx.user.findMany(); }`);
  const txEmit = r.emits.find((e) => e.receiverKind === "transaction_client");
  assert(r.emits.length === 1 && txEmit?.operationKind === "update" && txEmit?.tableName === "Envelope", "7: tx emits inside transaction scope only");
  assert(r.reasons.includes("prisma_unresolved_receiver"), "7b: tx outside scope is NOT treated as Prisma (unresolved receiver)");
}

// 8: array transaction emits normal prisma.<model> calls.
{
  const r = detect(`import { prisma } from "./db";\nfunction f(){ return prisma.$transaction([ prisma.user.findMany(), prisma.documentMeta.create({}) ]); }`);
  assert(r.emits.length === 2 && r.emits.every((e) => e.receiverKind === "prisma_client"), "8: array transaction emits ordinary prisma calls");
}

// 9: dynamic model accessor abstains.
{
  const r = detect(`import { prisma } from "./db";\nfunction f(m){ return prisma[m].findMany(); }`);
  assert(r.emits.length === 0 && r.reasons.includes("prisma_dynamic_model_accessor"), "9: dynamic accessor abstains");
}

// 10: unresolved receiver abstains.
{
  const r = detect(`function f(client){ return client.user.findMany(); }`);
  assert(r.emits.length === 0 && r.reasons.includes("prisma_unresolved_receiver"), "10: unresolved receiver abstains");
}

// 11: unknown operation abstains (no guess).
{
  const r = detect(`import { prisma } from "./db";\nfunction f(){ return prisma.user.frobnicate(); }`);
  assert(r.emits.length === 0 && r.reasons.includes("prisma_unknown_operation"), "11: unknown operation abstains");
}

// 12: $queryRaw / $executeRaw do not emit a model ray; recorded as raw-unmapped.
{
  const r = detect(`import { prisma } from "./db";\nfunction f(){ return prisma.$queryRaw\`SELECT * FROM "User"\`; }`);
  assert(r.emits.length === 0 && r.reasons.includes("prisma_raw_query_unmapped"), "12: raw Prisma SQL does not emit a model ray");
}

// 13: operation mapping read/create/update/upsert/delete correct (literal method only).
{
  assert(classifyPrismaOperation("findMany") === "read" && classifyPrismaOperation("count") === "read" && classifyPrismaOperation("aggregate") === "read", "13: read ops");
  assert(classifyPrismaOperation("create") === "create" && classifyPrismaOperation("createMany") === "create", "13b: create ops");
  assert(classifyPrismaOperation("update") === "update" && classifyPrismaOperation("updateMany") === "update", "13c: update ops");
  assert(classifyPrismaOperation("upsert") === "upsert" && classifyPrismaOperation("delete") === "delete" && classifyPrismaOperation("deleteMany") === "delete", "13d: upsert/delete ops");
  assert(classifyPrismaOperation("save") === "unknown", "13e: non-prisma method -> unknown");
}

// 14: NO function-name / variable-name inference — a function named createUser doing findMany is READ.
{
  const r = detect(`import { prisma } from "./db";\nasync function createUser(){ const created = await prisma.user.findMany(); return created; }`);
  assert(r.emits.length === 1 && r.emits[0]!.operationKind === "read", "14: op from method name only, not function/variable name");
}

// 15: multiline / semicolon-free chain classifies correctly.
{
  const r = detect(`import { prisma } from "./db";\nfunction f(){ return prisma\n  .documentMeta\n  .upsert({}) }`);
  assert(r.emits.length === 1 && r.emits[0]!.operationKind === "upsert" && r.emits[0]!.tableName === "document_meta", "15: multiline chain classifies");
}

// 16: duplicate/ambiguous schema models (same accessor, different table) abstain.
{
  const a = parsePrismaSchemaModelMap(`model User { id Int @id }`, "a/schema.prisma");
  const b = parsePrismaSchemaModelMap(`model User { id Int @id\n@@map("users_v2") }`, "b/schema.prisma");
  const ambiguousIndex = new PrismaSchemaIndex([...a, ...b]);
  const r = detect(`import { prisma } from "./db";\nfunction f(){ return prisma.user.findMany(); }`, ambiguousIndex);
  assert(r.emits.length === 0 && r.reasons.includes("prisma_schema_model_ambiguous"), "16: ambiguous schema model abstains");
}

// ---- on-disk fixture dispatch ----
const FIXTURE = path.join(ROOT, "scripts/adapterization/fixtures/prisma-callsite-v0");
const inv = discoverDataInventoryFromPrisma(FIXTURE);
const outRoot = path.join(os.tmpdir(), `akasha-prisma-fixture-${pass}`);
const dispatch = runRepoPrismaDispatch({ repoRoot: FIXTURE, dataObjects: inv.objects, outputRoot: outRoot, planEntryId: "prisma-fixture", evidenceRefs: [] });

// 17: fixture dispatch — 8 accepted rays, 2 transaction-client rays, correct operation tallies.
{
  const s = dispatch.summary;
  assert(s.acceptedDataRays === 8 && s.txClientRays === 2 && s.prismaClientRays === 6, `17: fixture 8 rays (2 tx, 6 client) (got ${s.acceptedDataRays}/${s.txClientRays}/${s.prismaClientRays})`);
  assert(s.operationCounts.read === 4 && s.operationCounts.create === 2 && s.operationCounts.update === 1 && s.operationCounts.delete === 1, `17b: op tally read4/create2/update1/delete1 (got ${JSON.stringify(s.operationCounts)})`);
}

// 18: @@map fixture model resolves to document_meta and is a hot table (2 rays); no false "Document".
{
  const fanin = Object.fromEntries(dispatch.summary.topTableFanIn.map((t) => [t.qualified_name, t.rays]));
  assert(fanin["public.document_meta"] === 2 && fanin["public.User"] === 4, "18: @@map document_meta fan-in resolved");
  assert(!dispatch.rays.some((r) => /\.Document$/.test(r.target_qualified_name)), "18b: no false Document table (schema has Envelope, not Document)");
}

// 19: fixture abstentions cover every gap origin.
{
  const s = dispatch.summary;
  assert(s.dynamicModelAccessor === 1 && s.unresolvedReceiver === 2 && s.unknownOperation === 1 && s.rawQueryUnmapped === 1, `19: abstain origins (dyn1/unres2/unk1/raw1) (got ${JSON.stringify({ d: s.dynamicModelAccessor, u: s.unresolvedReceiver, o: s.unknownOperation, r: s.rawQueryUnmapped })})`);
}

// 20: rays carry the Prisma evidence shape + grain and never claim a complete graph.
{
  const r = dispatch.rays[0]!;
  assert(r.adapter === "prisma" && r.source_kind === "prisma_callsite" && r.evidence_grain === "app_call_site" && r.access_layer === "application", "20: prisma ray shape (adapter/source_kind/grain/layer)");
  assert(r.canPresentAsCompleteGraph === false && r.runtime_access_claimed === false && typeof r.sourceLocation.startLine === "number", "20b: no complete-graph claim; precise span for fn-grain join");
}

// 21 + 22: per-surface coverage — prisma surfaceRayCounts feeds clean; raw-SQL alone does NOT clean prisma.
{
  const detections = [
    { name: "Prisma schema", surfaceKind: "schema_source" },
    { name: "Prisma", surfaceKind: "data_bridge" },
    { name: "Raw SQL files", surfaceKind: "schema_source" },
  ];
  const planEntries = [
    { candidateAdapterId: "prisma", adapterSlot: "data_bridge", surfaceName: "Prisma", supportStatus: "dispatch_ready", dispatchDecision: "run" },
    { candidateAdapterId: "raw-sql", adapterSlot: "data_bridge", surfaceName: "Raw SQL files", supportStatus: "dispatch_ready", dispatchDecision: "run" },
  ];
  const clean = computeDataCoverage({ detections, planEntries, dispatchResults: [], acceptedRayCountTotal: 8, dataInventoryObjectCount: 3, renderPackProduced: true, surfaceRayCounts: { prisma: 8, "raw-sql": 0 } });
  assert(clean.cleanDataSurfaceCoverage === true && clean.status === "DATA_EXTRACTED_WITH_RAYS", "21: prisma surfaceRayCounts feeds clean per-surface coverage");
  const masked = computeDataCoverage({ detections, planEntries, dispatchResults: [], acceptedRayCountTotal: 71, dataInventoryObjectCount: 3, renderPackProduced: true, surfaceRayCounts: { prisma: 0, "raw-sql": 71 } });
  assert(masked.cleanDataSurfaceCoverage === false && masked.dominantUnmappedSurfaces.includes("prisma:data_bridge"), "22: raw-SQL rays do NOT clean an unmapped Prisma surface");
}

// 23: agnostic — the detector keys on schema/accessor structure, never on a repo or model-name hardcode.
{
  const det = read("scripts/prisma-callsite-detector-v0.ts");
  assert(!/documenso|envelope|recipient|\bEnvelope\b|\bRecipient\b/i.test(det), "23: detector has no repo/model-name hardcode (keys on schema map + method set)");
}

console.log(`\nprisma-callsite-adapter-v0 smoke: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
console.log(JSON.stringify({ verdict: "PRISMA_CALLSITE_ADAPTER_V0_SMOKE_PASS", passed: pass }, null, 2));
