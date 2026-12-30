// Akasha table-target bridge — FRAMEWORK RESOLVERS (v0).
//
// Only DIESEL is validated in this pass. SeaORM / SQLx / Django / SQLAlchemy are scaffolded but
// ABSTAIN BY DEFAULT (status implemented_unvalidated) until proven on real targets. Supabase is an
// explicit out-of-mechanism string-dataflow stub (always abstains). The framework-agnostic core
// (scip-table-target-bridge-v0) additionally forces any non-"validated" resolver to abstain.
//
// DIESEL proof chain (structural-but-static, proof chain B; SCIP corroborates the enclosing model
// symbol downstream in the render-pack code-context join):
//   generic query site  →  enclosing `impl <Model>` header (read)  →  concrete model struct
//   →  that struct's `#[diesel(table_name = <table>)]` attribute (read)  →  DATA inventory object.
// No file-name as proof. No convention guess. No inferred table. Every link is a direct source read.

import fs from "node:fs";
import path from "node:path";
import type {
  DeclarationResolver, QuerySiteEvidence, ResolvedTypeEvidence, DeclarationEvidence, Abstain, Span,
} from "./scip-table-target-bridge-v0";

const SKIP_DIRS = new Set([".git", "target", "node_modules", ".venv", "venv", "__pycache__", "topology", "agent-context-readiness", "dist", "build"]);

function walkRustFiles(repoRoot: string, cap = 12000): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (out.length > cap || depth > 14) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && e.name.endsWith(".rs")) out.push(full);
      if (out.length > cap) return;
    }
  };
  if (fs.existsSync(repoRoot)) walk(repoRoot, 0);
  return out.sort();
}
function repoRel(root: string, full: string): string { return path.relative(root, full).replace(/\\/g, "/"); }
function lineColAt(text: string, index: number): { line: number; column: number } {
  let line = 1, column = 1;
  for (let i = 0; i < index && i < text.length; i += 1) { if (text.charCodeAt(i) === 10) { line += 1; column = 1; } else column += 1; }
  return { line, column };
}
function lineStartOffsets(text: string): number[] { const o = [0]; for (let i = 0; i < text.length; i += 1) if (text[i] === "\n") o.push(i + 1); return o; }

// Rust-aware brace matcher (skips // and /* */ comments, "..." and r#".."# strings, char/lifetime).
function findMatchingBrace(text: string, openOffset: number): number {
  let depth = 0, i = openOffset; const n = text.length;
  while (i < n) {
    const ch = text[i]!, ch2 = text[i + 1];
    if (ch === "/" && ch2 === "/") { const nl = text.indexOf("\n", i); if (nl < 0) return -1; i = nl + 1; continue; }
    if (ch === "/" && ch2 === "*") { let bd = 1; i += 2; while (i < n && bd > 0) { if (text[i] === "/" && text[i + 1] === "*") { bd += 1; i += 2; } else if (text[i] === "*" && text[i + 1] === "/") { bd -= 1; i += 2; } else i += 1; } continue; }
    if (ch === "r" && (text[i + 1] === "\"" || text[i + 1] === "#")) {
      let j = i + 1, hashes = 0; while (text[j] === "#") { hashes += 1; j += 1; }
      if (text[j] === "\"") { const close = "\"" + "#".repeat(hashes); const end = text.indexOf(close, j + 1); if (end < 0) return -1; i = end + close.length; continue; }
    }
    if (ch === "\"") { i += 1; while (i < n) { if (text[i] === "\\") i += 2; else if (text[i] === "\"") { i += 1; break; } else i += 1; } continue; }
    if (ch === "'") { const m = /^'(\\.|[^'\\\n])'/.exec(text.slice(i, i + 12)); if (m) { i += m[0].length; continue; } i += 1; continue; }
    if (ch === "{") depth += 1;
    else if (ch === "}") { depth -= 1; if (depth === 0) return i; }
    i += 1;
  }
  return -1;
}

// ---------------- Diesel context (built once per repo) ----------------

export interface ImplBlock { selfType: string; isGeneric: boolean; startLine: number; endLine: number; headerSpan: Span }
export interface ModelTableDecl { table: string; declFile: string; declLine: number; declCol: number }
export interface DieselBridgeCtx {
  repoRoot: string;
  implIndexByFile: Map<string, ImplBlock[]>;
  modelTableMap: Map<string, ModelTableDecl>;
  ambiguousModels: Set<string>;
  dataObjectByName: Map<string, { dataObjectId: string; canonicalKey: string; objectName: string }>;
}

/** Parse `#[diesel(table_name = X ...)]` ... `[pub] struct Name` across the repo into Name→table. */
function buildModelTableMap(files: string[], repoRoot: string): { map: Map<string, ModelTableDecl>; ambiguous: Set<string> } {
  const map = new Map<string, ModelTableDecl>();
  const ambiguous = new Set<string>();
  // Nested-paren robust: for each `#[diesel(`, look at the region up to the NEXT `struct <Name>`,
  // and accept the mapping iff `table_name = <table>` appears in that attribute region. This handles
  // `#[diesel(table_name = X, check_for_backend(diesel::pg::Pg))]` (nested parens) which a naive
  // `#[diesel(...)]` match breaks on.
  const dieselRe = /#\[diesel\(/g;
  for (const file of files) {
    let text = ""; try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
    if (!text.includes("table_name")) continue;
    const rel = repoRel(repoRoot, file);
    for (const m of text.matchAll(dieselRe)) {
      const rest = text.slice(m.index!);
      const sm = rest.match(/\b(?:pub\s+)?struct\s+([A-Za-z_]\w*)/);
      if (!sm || sm.index === undefined) continue;
      const region = rest.slice(0, sm.index); // between `#[diesel(` and the struct keyword
      const tn = region.match(/table_name\s*=\s*([a-zA-Z_][\w]*)/);
      if (!tn) continue;
      const table = tn[1]!;
      const name = sm[1]!;
      const structIdx = m.index! + sm.index + sm[0].indexOf(name);
      const pos = lineColAt(text, structIdx);
      const existing = map.get(name);
      if (existing && existing.table !== table) { ambiguous.add(name); continue; }
      if (!existing) map.set(name, { table, declFile: rel, declLine: pos.line, declCol: pos.column });
    }
  }
  for (const a of ambiguous) map.delete(a);
  return { map, ambiguous };
}

/** Parse impl block headers + body ranges for the given files. */
function buildImplIndex(files: string[], repoRoot: string): Map<string, ImplBlock[]> {
  const index = new Map<string, ImplBlock[]>();
  const implRe = /\bimpl\b/g;
  for (const file of files) {
    let text = ""; try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
    if (!text.includes("impl")) continue;
    const rel = repoRel(repoRoot, file);
    const offsets = lineStartOffsets(text);
    const lineOf = (idx: number): number => { let lo = 0, hi = offsets.length - 1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (offsets[mid]! <= idx) lo = mid + 1; else hi = mid - 1; } return Math.max(1, hi + 1); };
    const blocks: ImplBlock[] = [];
    for (const m of text.matchAll(implRe)) {
      const start = m.index!;
      // word-boundary guard: previous char not identifier-ish
      const prev = text[start - 1]; if (prev && /[A-Za-z0-9_]/.test(prev)) continue;
      const brace = text.indexOf("{", start);
      if (brace < 0) continue;
      const header = text.slice(start + 4, brace); // after "impl"
      // declared generics: impl<...>
      const gen = header.match(/^\s*<([^>]*)>/);
      const genParams = gen ? gen[1]!.split(",").map((s) => s.trim().split(/[:\s]/)[0]!).filter(Boolean) : [];
      // self type = part after " for " (trait impl) else the leading type
      let selfRaw: string;
      const forIdx = header.search(/\sfor\s/);
      if (forIdx >= 0) selfRaw = header.slice(forIdx + 5).trim();
      else selfRaw = header.replace(/^\s*<[^>]*>/, "").trim();
      // strip generic args + path, take base ident
      const baseMatch = selfRaw.replace(/<.*$/, "").trim().match(/([A-Za-z_]\w*)\s*$/);
      const selfType = baseMatch ? baseMatch[1]! : selfRaw;
      const isGeneric = genParams.includes(selfType) || /^[A-Z]$/.test(selfType) || selfType === "";
      const end = findMatchingBrace(text, brace);
      if (end < 0) continue;
      const startLine = lineOf(start), endLine = lineOf(end);
      blocks.push({ selfType, isGeneric, startLine, endLine, headerSpan: { startLine, startColumn: 1, endLine: startLine, endColumn: header.length } });
    }
    if (blocks.length) index.set(rel, blocks);
  }
  return index;
}

export function buildDieselBridgeContext(repoRoot: string, dataObjects: any[]): DieselBridgeCtx {
  const files = walkRustFiles(repoRoot);
  const { map, ambiguous } = buildModelTableMap(files, repoRoot);
  const implIndexByFile = buildImplIndex(files, repoRoot);
  const dataObjectByName = new Map<string, { dataObjectId: string; canonicalKey: string; objectName: string }>();
  for (const o of dataObjects) {
    const name = String(o.object_name || o.objectName || "").toLowerCase();
    if (!name) continue;
    if (!dataObjectByName.has(name)) dataObjectByName.set(name, { dataObjectId: String(o.data_object_id || o.dataObjectId), canonicalKey: String(o.qualified_name || o.canonicalDataObjectKey || name), objectName: String(o.object_name || name) });
  }
  return { repoRoot, implIndexByFile, modelTableMap: map, ambiguousModels: ambiguous, dataObjectByName };
}

/**
 * Collect generic Diesel query sites and the MODEL the call binds the table to (proven from the
 * call text, NOT the enclosing impl alone), so we never attribute an explicit-model query to the
 * wrong table:
 *   `<Self as HasTable>::Table` / `Self::table()` / `generic_insert(.., self)`  -> boundModel "Self"
 *   `<PaymentAttempt as HasTable>::Table`                                       -> boundModel that model
 *   anything else                                                               -> boundModel null (abstain)
 */
export function collectDieselGenericQuerySites(repoRoot: string): QuerySiteEvidence[] {
  const sites: QuerySiteEvidence[] = [];
  const opOf = (s: string): string => /generic_insert/.test(s) ? "create" : /generic_delete/.test(s) ? "delete" : /generic_update/.test(s) ? "update" : "read";
  const callRe = /generics\s*::\s*(generic_[a-z_]+)\b/g;
  const lines = (text: string): string[] => text.split("\n");
  for (const file of walkRustFiles(repoRoot)) {
    const rel = repoRel(repoRoot, file);
    if (rel.endsWith("schema.rs")) continue;
    let text = ""; try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
    if (!text.includes("generics") || !text.includes("generic_")) continue;
    const srcLines = lines(text);
    const seenLines = new Set<number>();
    for (const m of text.matchAll(callRe)) {
      const idx = m.index || 0; const pos = lineColAt(text, idx);
      if (seenLines.has(pos.line)) continue; // one site per line
      seenLines.add(pos.line);
      const method = m[1]!;
      // window = this line through the next 3 lines (type args / args can wrap)
      const win = srcLines.slice(pos.line - 1, pos.line + 3).join("\n");
      let boundModel: string | null = null;
      const hasTable = win.match(/<\s*(Self|[A-Za-z_]\w*)\s+as\s+HasTable\s*>\s*::\s*Table\b/);
      if (hasTable) boundModel = hasTable[1]!;
      else if (/\bSelf\s*::\s*table\s*\(/.test(win)) boundModel = "Self";
      else if (/generic_(insert|update|delete)\w*\s*\(\s*[A-Za-z_]\w*\s*,\s*self\b/.test(win) || /generic_insert\s*\(\s*conn\s*,\s*self\b/.test(win)) boundModel = "Self";
      const shape = m[0].slice(0, 60);
      sites.push({ adapterId: "rust-diesel", file: rel, span: { startLine: pos.line, startColumn: pos.column, endLine: pos.line, endColumn: pos.column + m[0].length }, callShape: shape, operation: opOf(method), raw: { boundModel, method } });
    }
  }
  return sites;
}

// ---------------- Resolvers ----------------

export const dieselResolver: DeclarationResolver = {
  framework: "diesel",
  status: "validated",
  rationale: "Diesel model→table via #[diesel(table_name)] is validated on Hyperswitch.",
  resolveType(site: QuerySiteEvidence, ctx: unknown): ResolvedTypeEvidence | Abstain {
    const c = ctx as DieselBridgeCtx;
    const boundModel = (site.raw && (site.raw as any).boundModel) as string | null | undefined;
    if (boundModel === undefined || boundModel === null) {
      return { abstain: "unresolved_table_binding", detail: "could not prove the call binds the table to a concrete model (no <X as HasTable>::Table / Self::table / self-insert)" };
    }
    // Explicit model in the call (e.g. `<PaymentAttempt as HasTable>::Table`) — proven directly,
    // independent of the enclosing impl.
    if (boundModel !== "Self") {
      return { concreteType: boundModel, evidenceKind: "explicit_hastable_type_arg", file: site.file, span: site.span, detail: `<${boundModel} as HasTable>::Table` };
    }
    // `Self`-bound — resolve the enclosing `impl <Model>` to a concrete model.
    const blocks = c.implIndexByFile.get(site.file) || [];
    let best: ImplBlock | undefined;
    for (const b of blocks) {
      if (b.startLine <= site.span.startLine && site.span.startLine <= b.endLine) {
        if (!best || (b.startLine >= best.startLine && b.endLine <= best.endLine)) best = b;
      }
    }
    if (!best) return { abstain: "no_enclosing_impl", detail: "Self-bound query site is not inside a resolvable impl block; concrete model not provable" };
    if (best.isGeneric) return { abstain: "no_concrete_model_proof", detail: `enclosing impl self type '${best.selfType}' is a generic parameter, not a concrete model; multiple impls possible` };
    return { concreteType: best.selfType, evidenceKind: "enclosing_impl_static", file: site.file, span: best.headerSpan, detail: `Self = impl ${best.selfType}` };
  },
  resolveDeclaration(type: ResolvedTypeEvidence, ctx: unknown): DeclarationEvidence | Abstain {
    const c = ctx as DieselBridgeCtx;
    if (c.ambiguousModels.has(type.concreteType)) return { abstain: "multiple_possible_impls", detail: `model '${type.concreteType}' maps to multiple table_name declarations` };
    const decl = c.modelTableMap.get(type.concreteType);
    if (!decl) return { abstain: "missing_table_name_attr", detail: `no #[diesel(table_name=…)] declaration found for model struct '${type.concreteType}'` };
    const obj = c.dataObjectByName.get(decl.table.toLowerCase());
    if (!obj) return { abstain: "no_inventory_match", detail: `table '${decl.table}' has no matching DATA inventory object` };
    return {
      tableName: decl.table,
      declKind: "diesel_table_name_attr",
      declFile: decl.declFile,
      declSpan: { startLine: decl.declLine, startColumn: decl.declCol, endLine: decl.declLine, endColumn: decl.declCol + type.concreteType.length },
      dataObjectId: obj.dataObjectId,
      canonicalDataObjectKey: obj.canonicalKey,
    };
  },
};

// Scaffolded resolvers — implemented shape, UNVALIDATED, abstain by default (core also forces this).
function scaffold(framework: string, declSite: string, future: string): DeclarationResolver {
  return {
    framework,
    status: "implemented_unvalidated",
    rationale: `${framework} resolver is implemented but unvalidated on real targets. Declaration site: ${declSite}. Future validation: ${future}.`,
    resolveType: () => ({ abstain: "unvalidated_resolver", detail: `${framework} resolver abstains by default until real-target validation` }),
    resolveDeclaration: () => ({ abstain: "unvalidated_resolver", detail: `${framework} resolver abstains by default until real-target validation` }),
  };
}

export const seaormResolver = scaffold("seaorm", "DeriveEntityModel + #[sea_orm(table_name=…)] on Entity Model", "SeaORM-on-real-repo");
export const sqlxResolver = scaffold("sqlx", "table usually literal in the SQL string (separate SQL parser); type-routed cases rare", "SQLx type-routed query macros");
export const djangoResolver = scaffold("django", "model class + Meta.db_table (class-name fallback only if adapter already treats it as evidence)", "Django ORM on real repo");
export const sqlalchemyResolver = scaffold("sqlalchemy", "model class + __tablename__ / mapped Table()", "SQLAlchemy on real repo");

// Supabase — explicitly OUT OF MECHANISM. Table identity is a runtime string in a builder chain
// (.from("table")); this type→declaration bridge cannot resolve arbitrary string dataflow. Always abstains.
export const supabaseResolver: DeclarationResolver = {
  framework: "supabase",
  status: "out_of_mechanism_string_dataflow",
  rationale: "Supabase table identity is usually a runtime string flowing through a builder chain (.from(\"table\")). SCIP can resolve client TYPES but not arbitrary string flow; resolving this needs string/dataflow tracking, NOT this type→declaration bridge.",
  resolveType: () => ({ abstain: "out_of_mechanism_string_dataflow", detail: "Supabase table is a runtime string argument, not a type-to-declaration target" }),
  resolveDeclaration: () => ({ abstain: "out_of_mechanism_string_dataflow", detail: "Supabase table is a runtime string argument, not a type-to-declaration target" }),
};

export const ALL_RESOLVERS = { dieselResolver, seaormResolver, sqlxResolver, djangoResolver, sqlalchemyResolver, supabaseResolver };
