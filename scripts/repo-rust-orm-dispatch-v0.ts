// Diesel + SeaORM Rust ORM DATA bridges (v0).
//
// Table evidence is LEXICAL/STRUCTURAL Rust source evidence:
//   - Diesel:  `diesel::table! { users (id) { id -> Int4, ... } }`
//   - SeaORM:  `#[derive(DeriveEntityModel)] #[sea_orm(table_name = "users")] struct Model { ... }`
// Accepted DATA rays require a static query call-site that maps to a discovered table in the
// DATA inventory. The Rust SCIP (`scip_rust`) substrate is NOT used to prove the table target;
// it only backs the enclosing-symbol code-context join downstream (build-repo-render-pack).
//
// dataEvidenceSubstrateBacked stays false for all rays emitted here.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RepoDataObject, RepoDataAttribute } from "./repo-data-inventory-discovery-v0";
import { runBridge } from "./scip-table-target-bridge-v0";
import { buildDieselBridgeContext, collectDieselGenericQuerySites, dieselResolver } from "./scip-table-target-resolvers-v0";
import { walkRepoFiles } from "./lib/repo-file-walk-v0";

const DIESEL_CAVEAT = "Diesel table evidence is lexical/structural Rust source (table! macro). Not runtime proof, safe-edit proof, security verdict, or a complete dependency graph.";
const SEAORM_CAVEAT = "SeaORM table evidence is structural Rust source (DeriveEntityModel + table_name). Not runtime proof, safe-edit proof, security verdict, or a complete dependency graph.";

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}
function repoRel(repoRoot: string, fullPath: string): string {
  return path.relative(repoRoot, fullPath).replace(/\\/g, "/");
}
function lineColAt(text: string, index: number): { line: number; column: number } {
  let line = 1, column = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) { line += 1; column = 1; } else column += 1;
  }
  return { line, column };
}
function walkRustFiles(repoRoot: string): string[] {
  return walkRepoFiles(repoRoot, (name) => name.endsWith(".rs"));
}
function findMatchingBrace(text: string, openIndex: number): number {
  // openIndex points at "{"
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

export type RustOrmDiscovery = {
  objects: RepoDataObject[];
  attributes: RepoDataAttribute[];
  unknowns: Array<{ id: string; kind: string; source: string; reason: string; evidenceRefs: string[]; status: "unknown"; consequence: string }>;
  seaormEntities?: Array<{ moduleSegment: string; filePath: string; table: string; dataObjectId: string }>;
};

// ---------------- Diesel inventory ----------------
export function discoverDieselInventory(repoRoot: string): RustOrmDiscovery {
  const objects: RepoDataObject[] = [];
  const attributes: RepoDataAttribute[] = [];
  const unknowns: RustOrmDiscovery["unknowns"] = [];
  const seen = new Set<string>();
  for (const file of walkRustFiles(repoRoot)) {
    const rel = repoRel(repoRoot, file);
    const text = fs.readFileSync(file, "utf8");
    // table! { [schema.]name (pk) { col -> Type, ... } }  (optionally diesel:: prefixed)
    const headerRe = /(?:diesel\s*::\s*)?table!\s*\{/g;
    for (const m of text.matchAll(headerRe)) {
      const braceOpen = (m.index || 0) + m[0].length - 1;
      const braceClose = findMatchingBrace(text, braceOpen);
      if (braceClose < 0) continue;
      const body = text.slice(braceOpen + 1, braceClose);
      // table header: [schema.]name (pk[, pk2]) {
      const head = body.match(/^\s*(?:([A-Za-z_]\w*)\.)?([A-Za-z_]\w*)\s*\(([^)]*)\)\s*\{/);
      if (!head) { const pos = lineColAt(text, m.index || 0); unknowns.push({ id: `unknown:diesel:${hash(`${rel}:${pos.line}:shape`)}`, kind: "diesel_unsupported_table_macro_shape", source: rel, reason: "diesel_unsupported_table_macro_shape", evidenceRefs: [`repo-file:${rel}`], status: "unknown", consequence: "Diesel table! macro shape not statically parseable; no DATA object accepted." }); continue; }
      const schema = head[1] || "diesel";
      const table = head[2]!;
      const pkList = (head[3] || "").split(",").map((s) => s.trim()).filter(Boolean);
      const colBlock = body.slice(body.indexOf("{", body.indexOf(head[0]) === -1 ? 0 : 0) + 0);
      // columns: `name -> Type,`
      const innerOpen = body.indexOf("{");
      const inner = innerOpen >= 0 ? body.slice(innerOpen + 1) : body;
      const pos = lineColAt(text, m.index || 0);
      const dataObjectId = `diesel:data:${schema}.${table}`;
      const qualified = `${schema}.${table}`;
      if (seen.has(dataObjectId)) continue;
      seen.add(dataObjectId);
      const evidenceId = `diesel:evidence:${hash(`${rel}:${pos.line}:${table}`)}`;
      objects.push({
        data_object_id: dataObjectId,
        schema_name: schema,
        object_name: table,
        qualified_name: qualified,
        object_kind: "table",
        ray_eligible: true,
        evidence_refs: [evidenceId, `repo-file:${rel}`],
        provenance: [{ evidence_id: evidenceId, source_file_ref: rel, startLine: pos.line, startColumn: pos.column, discoveryMethod: "diesel_table_macro" as any }],
        source_family: "diesel_schema" as any,
        table_name_policy: "explicit_diesel_table_macro",
        table_name_is_convention_derived: false,
      } as RepoDataObject);
      const colRe = /^\s*([A-Za-z_]\w*)\s*->\s*([A-Za-z_][\w:<>]*)/gm;
      for (const c of inner.matchAll(colRe)) {
        const col = c[1]!;
        const rawType = c[2]!;
        attributes.push({
          schema_version: "akasha.repo_data_attribute.v0",
          attribute_id: `diesel:data_attribute:${schema}.${table}.${col}`,
          parent_data_object_id: dataObjectId,
          parent_qualified_name: qualified,
          attribute_name: col,
          raw_type: rawType,
          nullable: /Nullable\s*</.test(rawType) ? true : null,
          primary_key: pkList.includes(col),
          evidence_refs: [evidenceId],
          provenance: [{ evidence_id: evidenceId, source_file_ref: rel, discoveryMethod: "diesel_table_macro" as any }],
        } as RepoDataAttribute);
      }
    }
  }
  return { objects, attributes, unknowns };
}

// ---------------- SeaORM inventory ----------------
export function discoverSeaormInventory(repoRoot: string): RustOrmDiscovery {
  const objects: RepoDataObject[] = [];
  const attributes: RepoDataAttribute[] = [];
  const unknowns: RustOrmDiscovery["unknowns"] = [];
  const seaormEntities: NonNullable<RustOrmDiscovery["seaormEntities"]> = [];
  const seen = new Set<string>();
  for (const file of walkRustFiles(repoRoot)) {
    const rel = repoRel(repoRoot, file);
    const text = fs.readFileSync(file, "utf8");
    if (!/DeriveEntityModel/.test(text)) continue;
    // Find each DeriveEntityModel-derived struct Model and its table_name attribute.
    const deriveRe = /#\[derive\([^)]*DeriveEntityModel[^)]*\)\]/g;
    for (const d of text.matchAll(deriveRe)) {
      const start = d.index || 0;
      // window from derive to the struct body open brace
      const after = text.slice(start, start + 1200);
      const tableNameMatch = after.match(/#\[sea_orm\s*\(\s*[^)]*table_name\s*=\s*["']([^"']+)["']/);
      const structMatch = after.match(/struct\s+(\w+)\s*\{/);
      const pos = lineColAt(text, start);
      const moduleSegment = path.basename(rel, ".rs");
      if (!structMatch) { unknowns.push({ id: `unknown:seaorm:${hash(`${rel}:${pos.line}:shape`)}`, kind: "seaorm_unsupported_model_shape", source: rel, reason: "seaorm_unsupported_model_shape", evidenceRefs: [`repo-file:${rel}`], status: "unknown", consequence: "SeaORM DeriveEntityModel struct not statically parseable; no DATA object accepted." }); continue; }
      let table = tableNameMatch?.[1];
      let policy = "explicit_seaorm_table_name";
      let conventionDerived = false;
      if (!table) {
        // No explicit table_name. v0 strictness: do not auto-derive by default.
        unknowns.push({ id: `unknown:seaorm:${hash(`${rel}:${pos.line}:missing_table_name`)}`, kind: "seaorm_missing_explicit_table_name", source: rel, reason: "seaorm_missing_explicit_table_name", evidenceRefs: [`repo-file:${rel}`], status: "unknown", consequence: "SeaORM model lacks an explicit #[sea_orm(table_name)] and was not auto-derived; no DATA object accepted." });
        continue;
      }
      const dataObjectId = `seaorm:data:seaorm.${table}`;
      const qualified = `seaorm.${table}`;
      if (seen.has(dataObjectId)) continue;
      seen.add(dataObjectId);
      const evidenceId = `seaorm:evidence:${hash(`${rel}:${pos.line}:${table}`)}`;
      objects.push({
        data_object_id: dataObjectId,
        schema_name: "seaorm",
        object_name: table,
        qualified_name: qualified,
        object_kind: "table",
        ray_eligible: true,
        evidence_refs: [evidenceId, `repo-file:${rel}`],
        provenance: [{ evidence_id: evidenceId, source_file_ref: rel, startLine: pos.line, startColumn: pos.column, discoveryMethod: "seaorm_derive_entity_model" as any }],
        source_family: "seaorm_model" as any,
        table_name_policy: policy,
        table_name_is_convention_derived: conventionDerived,
      } as RepoDataObject);
      seaormEntities.push({ moduleSegment, filePath: rel, table, dataObjectId });
      // struct fields as attributes (skip relation-only / non-scalar where obvious)
      const bodyOpen = text.indexOf("{", start + (structMatch.index || 0));
      const bodyClose = bodyOpen >= 0 ? findMatchingBrace(text, bodyOpen) : -1;
      const structBody = bodyOpen >= 0 && bodyClose >= 0 ? text.slice(bodyOpen + 1, bodyClose) : "";
      const fieldRe = /(?:#\[sea_orm\s*\(([^)]*)\)\]\s*)?pub\s+([A-Za-z_]\w*)\s*:\s*([A-Za-z_][\w:<>, ]*)/g;
      for (const f of structBody.matchAll(fieldRe)) {
        const attrs = f[1] || "";
        if (/\bignore\b/.test(attrs)) continue;
        const col = f[2]!;
        const rawType = (f[3] || "").trim();
        const explicitCol = attrs.match(/column_name\s*=\s*["']([^"']+)["']/)?.[1];
        attributes.push({
          schema_version: "akasha.repo_data_attribute.v0",
          attribute_id: `seaorm:data_attribute:${table}.${explicitCol || col}`,
          parent_data_object_id: dataObjectId,
          parent_qualified_name: qualified,
          attribute_name: explicitCol || col,
          raw_type: rawType,
          nullable: /Option\s*</.test(rawType) ? true : null,
          primary_key: /\bprimary_key\b/.test(attrs),
          evidence_refs: [evidenceId],
          provenance: [{ evidence_id: evidenceId, source_file_ref: rel, discoveryMethod: "seaorm_derive_entity_model" as any }],
        } as RepoDataAttribute);
      }
    }
  }
  return { objects, attributes, unknowns, seaormEntities };
}

// ---------------- shared ray/reference/dispatch types ----------------
type OrmRay = {
  schema_version: "akasha.repo_rust_orm_data_ray.v0";
  ray_id: string;
  adapter_id: "rust-diesel" | "rust-seaorm";
  source_reference_id: string;
  source_file_ref: string;
  target_data_object_id: string;
  target_qualified_name: string;
  target_schema_name: string;
  target_object_name: string;
  target_object_kind: string;
  operation_kind: string;
  operation_confidence: "known" | "unknown";
  bridge_kind: string;
  evidence_tier: "lexical_diesel_table_macro" | "structural_seaorm_entity" | "structural_diesel_model_bridge";
  substrateBacked: false;
  dataEvidenceSubstrateBacked: false;
  runtime_access_claimed: false;
  data_lineage_claimed: false;
  security_verdict_claimed: false;
  complete_graph_claimed: false;
  evidence_refs: string[];
  provenance: Array<Record<string, unknown>>;
  claim_safety_note: string;
};
type OrmReference = {
  schema_version: "akasha.repo_rust_orm_reference.v0";
  reference_id: string;
  adapter_id: "rust-diesel" | "rust-seaorm";
  source_file_ref: string;
  sourceLocation: { startLine: number; startColumn: number; endLine: number; endColumn: number };
  call_shape: string;
  target_identifier: string;
  operation_kind: string;
  evidence_refs: string[];
  claim_safety_note: string;
};
type OrmUnknown = { id: string; kind: string; source: string; reason: string; evidenceRefs: string[]; status: "unknown"; consequence: string };

type DispatchInput = { repoRoot: string; dataObjects: any[]; outputRoot: string; planEntryId: string; evidenceRefs: string[] };
export type RustOrmDispatchOutput = {
  rays: OrmRay[];
  references: OrmReference[];
  unknowns: OrmUnknown[];
  summary: any;
  result: any;
};

function writeJson(fp: string, v: unknown): void { fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, `${JSON.stringify(v, null, 2)}\n`, "utf8"); }
function writeNdjson(fp: string, rows: unknown[]): void { fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, rows.length ? `${rows.map((r) => JSON.stringify(r)).join("\n")}\n` : "", "utf8"); }

function opBridge(adapter: string, op: string): string { return `${adapter}_${op}_table`; }

// ---------------- Diesel dispatch ----------------
export function runRepoDieselDispatch(input: DispatchInput): RustOrmDispatchOutput {
  const dieselObjects = input.dataObjects.filter((o) => o.source_family === "diesel_schema" || String(o.schema_name) === "diesel");
  const byName = new Map(dieselObjects.map((o) => [String(o.object_name).toLowerCase(), o]));
  const rays: OrmRay[] = [];
  const references: OrmReference[] = [];
  const unknowns: OrmUnknown[] = [];
  for (const file of walkRustFiles(input.repoRoot)) {
    const rel = repoRel(input.repoRoot, file);
    if (rel.endsWith("schema.rs")) continue; // schema definitions are inventory, not call-sites
    const text = fs.readFileSync(file, "utf8");
    // raw sql -> unsupported
    for (const m of text.matchAll(/\b(?:diesel\s*::\s*)?sql_query\s*\(/g)) {
      const pos = lineColAt(text, m.index || 0);
      unknowns.push({ id: `unknown:rust-diesel:${hash(`${rel}:${pos.line}:sql_query`)}`, kind: "diesel_unsupported_query_shape", source: rel, reason: "diesel_unsupported_query_shape", evidenceRefs: [`repo-file:${rel}`], status: "unknown", consequence: "Diesel raw sql_query has no static table! target; no DATA ray accepted." });
    }
    // `[path::]<table>::table` call-sites
    for (const m of text.matchAll(/\b([A-Za-z_]\w*)\s*::\s*table\b/g)) {
      const table = m[1]!;
      const idx = m.index || 0;
      const before = text.slice(Math.max(0, idx - 48), idx);
      let op = "read";
      let confidence: "known" | "unknown" = "known";
      if (/\b(?:diesel\s*::\s*)?insert_into\s*\(\s*$/.test(before) || /\b(?:diesel\s*::\s*)?insert_into\s*\(\s*[A-Za-z_][\w:]*\s*::\s*$/.test(before)) op = "create";
      else if (/\b(?:diesel\s*::\s*)?update\s*\(\s*$/.test(before) || /\b(?:diesel\s*::\s*)?update\s*\(\s*[A-Za-z_][\w:]*\s*::\s*$/.test(before)) op = "update";
      else if (/\b(?:diesel\s*::\s*)?delete\s*\(\s*$/.test(before) || /\b(?:diesel\s*::\s*)?delete\s*\(\s*[A-Za-z_][\w:]*\s*::\s*$/.test(before)) op = "delete";
      else {
        const after = text.slice(idx, idx + 240);
        if (/\.(load|first|get_result|get_results)\b/.test(after)) op = "read";
        else if (/\.(execute)\b/.test(after)) { op = "read"; confidence = "unknown"; }
        else op = "read";
      }
      const pos = lineColAt(text, idx);
      const target = byName.get(table.toLowerCase());
      const referenceId = `repo-rust-diesel:ref:${hash(`${rel}:${pos.line}:${pos.column}:${table}:${op}`)}`;
      if (!target) {
        unknowns.push({ id: `unknown:rust-diesel:${hash(referenceId)}`, kind: "diesel_no_inventory_match", source: rel, reason: "diesel_no_inventory_match", evidenceRefs: [`repo-file:${rel}`], status: "unknown", consequence: `Diesel query references table '${table}' with no matching table! inventory; no DATA ray accepted.` });
        continue;
      }
      const evidenceId = `repo-rust-diesel:evidence:${hash(referenceId)}`;
      references.push({
        schema_version: "akasha.repo_rust_orm_reference.v0",
        reference_id: referenceId,
        adapter_id: "rust-diesel",
        source_file_ref: rel,
        sourceLocation: { startLine: pos.line, startColumn: pos.column, endLine: pos.line, endColumn: pos.column + m[0].length },
        call_shape: `${table}::table`,
        target_identifier: table,
        operation_kind: op,
        evidence_refs: [evidenceId],
        claim_safety_note: DIESEL_CAVEAT,
      });
      rays.push({
        schema_version: "akasha.repo_rust_orm_data_ray.v0",
        ray_id: `repo-rust-diesel:ray:${hash(referenceId)}`,
        adapter_id: "rust-diesel",
        source_reference_id: referenceId,
        source_file_ref: rel,
        target_data_object_id: target.data_object_id,
        target_qualified_name: target.qualified_name,
        target_schema_name: target.schema_name || "diesel",
        target_object_name: target.object_name,
        target_object_kind: target.object_kind || "table",
        operation_kind: op,
        operation_confidence: confidence,
        bridge_kind: opBridge("diesel", op),
        evidence_tier: "lexical_diesel_table_macro",
        substrateBacked: false,
        dataEvidenceSubstrateBacked: false,
        runtime_access_claimed: false,
        data_lineage_claimed: false,
        security_verdict_claimed: false,
        complete_graph_claimed: false,
        evidence_refs: [evidenceId, ...(target.evidence_refs || [])],
        provenance: [{ adapterId: "rust-diesel", sourceReferenceId: referenceId, targetDataObjectId: target.data_object_id, dataEvidenceSubstrateBacked: false, caveat: DIESEL_CAVEAT }],
        claim_safety_note: DIESEL_CAVEAT,
      });
    }
  }
  // ---------------- ADDITIVE: SCIP-backed table-target bridge for generic query sites ----------------
  // The literal `name::table` path above is UNCHANGED. The bridge resolves generic abstracted query
  // sites (`generics::generic_*::<<Self as HasTable>::Table>`, `Self::table()`) by following the
  // enclosing/explicit concrete model -> its `#[diesel(table_name=…)]` -> DATA object. Verified-only:
  // every bridge ray carries a complete proof chain; unproven sites abstain as data_relevant_gap.
  // Supersede the literal matcher's bogus `table 'Self'` no-inventory unknowns (the bridge owns them).
  const filteredUnknowns = unknowns.filter((u) => !(u.kind === "diesel_no_inventory_match" && /'Self'/.test(u.consequence)));
  let bridgeRayCount = 0;
  try {
    const ctx = buildDieselBridgeContext(input.repoRoot, input.dataObjects);
    const sites = collectDieselGenericQuerySites(input.repoRoot);
    const { rays: bRays, abstains: bAbstains } = runBridge(sites, dieselResolver, ctx);
    for (const br of bRays) {
      const refId = `repo-rust-diesel-bridge:ref:${hash(`${br.querySite.file}:${br.querySite.span.startLine}:${br.querySite.span.startColumn}:${br.tableName}`)}`;
      const schema = br.canonicalDataObjectKey.includes(".") ? br.canonicalDataObjectKey.split(".")[0]! : "diesel";
      references.push({
        schema_version: "akasha.repo_rust_orm_reference.v0",
        reference_id: refId,
        adapter_id: "rust-diesel",
        source_file_ref: br.querySite.file,
        sourceLocation: br.querySite.span,
        call_shape: br.querySite.callShape,
        target_identifier: br.tableName,
        operation_kind: br.operation || "read",
        evidence_refs: [refId],
        claim_safety_note: DIESEL_CAVEAT,
      });
      rays.push({
        schema_version: "akasha.repo_rust_orm_data_ray.v0",
        ray_id: br.rayId,
        adapter_id: "rust-diesel",
        source_reference_id: refId,
        source_file_ref: br.querySite.file,
        target_data_object_id: br.dataObjectId,
        target_qualified_name: br.canonicalDataObjectKey,
        target_schema_name: schema,
        target_object_name: br.tableName,
        target_object_kind: "table",
        operation_kind: br.operation || "read",
        operation_confidence: "known",
        bridge_kind: `diesel_model_target_bridge_${br.operation || "read"}`,
        evidence_tier: "structural_diesel_model_bridge",
        substrateBacked: false,
        dataEvidenceSubstrateBacked: false,
        runtime_access_claimed: false,
        data_lineage_claimed: false,
        security_verdict_claimed: false,
        complete_graph_claimed: false,
        evidence_refs: [refId],
        provenance: [{
          adapterId: "rust-diesel",
          mechanism: "scip_table_target_bridge_v0",
          bridgeVersion: br.bridgeVersion,
          resolvedModel: br.resolvedType.concreteType,
          resolvedModelEvidence: br.resolvedType.evidenceKind,
          tableDeclaration: `${br.declaration.declFile}:${br.declaration.declSpan.startLine} #[diesel(table_name=${br.tableName})]`,
          proofChain: br.proofChain,
          dataEvidenceSubstrateBacked: false,
          caveat: DIESEL_CAVEAT,
        }],
        claim_safety_note: DIESEL_CAVEAT,
      });
      bridgeRayCount += 1;
    }
    for (const ab of bAbstains) {
      filteredUnknowns.push({ id: `unknown:rust-diesel-bridge:${hash(`${ab.file}:${ab.span.startLine}:${ab.missingLink}`)}`, kind: `bridge_${ab.missingLink}`, source: ab.file, reason: ab.reason, evidenceRefs: [`repo-file:${ab.file}`], status: "unknown", consequence: `Diesel generic query-site bridge abstained (${ab.missingLink}): ${ab.reason}. No DATA ray accepted; not absence.` });
    }
  } catch (err) {
    filteredUnknowns.push({ id: `unknown:rust-diesel-bridge:error`, kind: "bridge_internal_error", source: ".", reason: "diesel_bridge_internal_error", evidenceRefs: [], status: "unknown", consequence: `Diesel table-target bridge errored: ${err instanceof Error ? err.message : String(err)}. Literal path unaffected.` });
  }
  const out = finishDispatch("rust-diesel", input, rays, references, filteredUnknowns, "repo_diesel");
  (out.summary as any).bridgeRays = bridgeRayCount;
  return out;
}

// ---------------- SeaORM dispatch ----------------
export function runRepoSeaormDispatch(input: DispatchInput & { seaormEntities?: NonNullable<RustOrmDiscovery["seaormEntities"]> }): RustOrmDispatchOutput {
  const seaormObjects = input.dataObjects.filter((o) => o.source_family === "seaorm_model" || String(o.schema_name) === "seaorm");
  const entities = input.seaormEntities || [];
  const byModule = new Map(entities.map((e) => [e.moduleSegment, e]));
  const byTable = new Map(seaormObjects.map((o) => [String(o.object_name).toLowerCase(), o]));
  const onlyEntity = seaormObjects.length === 1 ? seaormObjects[0] : undefined;
  const rays: OrmRay[] = [];
  const references: OrmReference[] = [];
  const unknowns: OrmUnknown[] = [];
  const OPS: Record<string, string> = { find: "read", find_by_id: "read", insert: "create", update: "update", update_many: "update", delete: "delete", delete_by_id: "delete", delete_many: "delete" };
  const files = walkRustFiles(input.repoRoot);
  // Resolve a module segment (entity file basename) to its DATA object, if discovered.
  const moduleToTarget = (mod: string | undefined): any | undefined => {
    if (!mod) return undefined;
    const ent = byModule.get(mod);
    return ent ? byTable.get(ent.table.toLowerCase()) : undefined;
  };
  // GLOBAL cross-file alias map: `[pub] use [path::]<mod>::Entity as Alias;` -> module segment.
  // Real SeaORM apps declare these aliases (or re-exports) in one module and query from another,
  // so per-file resolution misses them.
  const aliasToModule = new Map<string, string>();
  for (const file of files) {
    let t = "";
    try { t = fs.readFileSync(file, "utf8"); } catch { continue; }
    if (!t.includes("Entity")) continue;
    for (const a of t.matchAll(/(?:pub\s+)?use\s+[\w:]*?(\w+)\s*::\s*Entity\s+as\s+(\w+)\s*;/g)) aliasToModule.set(a[2]!, a[1]!);
  }
  for (const file of files) {
    const rel = repoRel(input.repoRoot, file);
    const text = fs.readFileSync(file, "utf8");
    if (!/Entity\s*::|::\s*find\b|::\s*insert\b/.test(text)) continue;
    // Per-file non-aliased `use [path::]<mod>::Entity;` brings bare `Entity` into scope. If
    // exactly one such import exists, bare `Entity::op` resolves to that module.
    const bareImportModules = [...text.matchAll(/(?:pub\s+)?use\s+[\w:]*?(\w+)\s*::\s*Entity\s*;/g)].map((x) => x[1]!);
    const bareEntityModule = bareImportModules.length === 1 ? bareImportModules[0] : undefined;
    // call-sites: [path::]<mod>::Entity::op(  OR  <mod>::op(  OR  Alias::op(  OR  Entity::op(
    const callRe = /\b([A-Za-z_]\w*)\s*::\s*(?:Entity\s*::\s*)?(find|find_by_id|insert|update|update_many|delete|delete_by_id|delete_many)\s*\(/g;
    for (const m of text.matchAll(callRe)) {
      const lead = m[1]!;
      const opName = m[2]!;
      const op = OPS[opName] || "read";
      const idx = m.index || 0;
      const pos = lineColAt(text, idx);
      // Resolve entity target across module-qualified, alias, re-export, and bare forms:
      let target: any | undefined;
      let resolution = "";
      let unresolvedReason = "seaorm_unresolved_entity";
      const matchedWord = text.slice(idx, idx + m[0].length);
      const isEntityForm = /::\s*Entity\s*::/.test(matchedWord);
      if (isEntityForm) {
        // `<mod>::Entity::op` — lead is the module segment (last path segment before ::Entity)
        target = moduleToTarget(lead);
        resolution = "module_qualified_entity";
        if (!target) unresolvedReason = "seaorm_module_qualified_entity_unresolved";
      } else if (aliasToModule.has(lead)) {
        target = moduleToTarget(aliasToModule.get(lead));
        resolution = "aliased_entity";
        if (!target) unresolvedReason = "seaorm_reexport_alias_unresolved";
      } else if (lead === "Entity") {
        if (bareEntityModule && moduleToTarget(bareEntityModule)) { target = moduleToTarget(bareEntityModule); resolution = "bare_entity_single_import"; }
        else if (onlyEntity) { target = onlyEntity; resolution = "single_entity_bare"; }
        else unresolvedReason = "seaorm_unresolved_entity";
      }
      // Note: `<mod>::op` without `Entity::` is not a documented SeaORM shape; not accepted.
      const referenceId = `repo-rust-seaorm:ref:${hash(`${rel}:${pos.line}:${pos.column}:${lead}:${opName}`)}`;
      if (!target) {
        unknowns.push({ id: `unknown:rust-seaorm:${hash(referenceId)}`, kind: unresolvedReason, source: rel, reason: unresolvedReason, evidenceRefs: [`repo-file:${rel}`], status: "unknown", consequence: `SeaORM query entity '${lead}' could not be resolved to a discovered DeriveEntityModel table; no DATA ray accepted.` });
        continue;
      }
      const evidenceId = `repo-rust-seaorm:evidence:${hash(referenceId)}`;
      references.push({
        schema_version: "akasha.repo_rust_orm_reference.v0",
        reference_id: referenceId,
        adapter_id: "rust-seaorm",
        source_file_ref: rel,
        sourceLocation: { startLine: pos.line, startColumn: pos.column, endLine: pos.line, endColumn: pos.column + m[0].length },
        call_shape: `${lead}::${isEntityForm ? "Entity::" : ""}${opName}`,
        target_identifier: lead,
        operation_kind: op,
        evidence_refs: [evidenceId],
        claim_safety_note: SEAORM_CAVEAT,
      });
      rays.push({
        schema_version: "akasha.repo_rust_orm_data_ray.v0",
        ray_id: `repo-rust-seaorm:ray:${hash(referenceId)}`,
        adapter_id: "rust-seaorm",
        source_reference_id: referenceId,
        source_file_ref: rel,
        target_data_object_id: target.data_object_id,
        target_qualified_name: target.qualified_name,
        target_schema_name: target.schema_name || "seaorm",
        target_object_name: target.object_name,
        target_object_kind: target.object_kind || "table",
        operation_kind: op,
        operation_confidence: "known",
        bridge_kind: opBridge("seaorm", op),
        evidence_tier: "structural_seaorm_entity",
        substrateBacked: false,
        dataEvidenceSubstrateBacked: false,
        runtime_access_claimed: false,
        data_lineage_claimed: false,
        security_verdict_claimed: false,
        complete_graph_claimed: false,
        evidence_refs: [evidenceId, ...(target.evidence_refs || [])],
        provenance: [{ adapterId: "rust-seaorm", sourceReferenceId: referenceId, targetDataObjectId: target.data_object_id, resolution, dataEvidenceSubstrateBacked: false, caveat: SEAORM_CAVEAT }],
        claim_safety_note: SEAORM_CAVEAT,
      });
    }
  }
  return finishDispatch("rust-seaorm", input, rays, references, unknowns, "repo_seaorm");
}

function finishDispatch(adapter: "rust-diesel" | "rust-seaorm", input: DispatchInput, rays: OrmRay[], references: OrmReference[], unknowns: OrmUnknown[], filePrefix: string): RustOrmDispatchOutput {
  const summary = {
    schemaVersion: "akasha.repo_rust_orm_dispatch_summary.v0",
    adapterId: adapter,
    acceptedDataRays: rays.length,
    references: references.length,
    unknowns: unknowns.length,
    dataEvidenceSubstrateBacked: false,
    tableEvidence: adapter === "rust-diesel" ? "lexical_diesel_table_macro" : "structural_seaorm_entity",
  };
  writeNdjson(path.join(input.outputRoot, `${filePrefix}_data_rays.ndjson`), rays);
  writeNdjson(path.join(input.outputRoot, `${filePrefix}_references.ndjson`), references);
  writeNdjson(path.join(input.outputRoot, `${filePrefix}_unknowns.ndjson`), unknowns);
  writeJson(path.join(input.outputRoot, `${filePrefix}_dispatch_summary.json`), summary);
  return {
    rays, references, unknowns, summary,
    result: {
      id: `dispatch:${hash(input.planEntryId)}`,
      planEntryId: input.planEntryId,
      adapterId: adapter,
      status: rays.length > 0 ? "ran_successfully" : "ran_with_unknowns",
      outputPath: path.relative(process.cwd(), input.outputRoot).replace(/\\/g, "/"),
      acceptedRayCount: rays.length,
      unknownCount: unknowns.length,
      diagnostics: [`${adapter} lexical/structural ORM dispatch ran against discovered DATA inventory.`],
      limitations: [adapter === "rust-diesel" ? DIESEL_CAVEAT : SEAORM_CAVEAT, "Accepted rays require static query evidence + DATA inventory match.", "dataEvidenceSubstrateBacked=false; scip_rust only backs enclosing-symbol code context."],
      evidenceRefs: input.evidenceRefs,
    },
  };
}
