// The function table `explore` reads: every named function, method and class with its line range, the calls between
// them at their own proof tier, and the calls the scan could not resolve. Written at scan time as
// understand/v1/functions.json; an index from before that file existed is read from the scan's raw rows instead.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ProofTier } from "./understand-v1";
import { tierOf } from "./understand-v1";
import { forEachNdjsonStreamed } from "./ndjson-stream-writer-v0";

export type CodeKind = "function" | "class" | "type";
export interface CodeUnit { name: string; container: string | null; file: string; line: number; endLine: number; kind: CodeKind; language: string }
/** `lines` are call-site lines in the caller's file. */
export interface CallEdge { from: number; to: number; tier: ProofTier; count: number; lines: number[] }
export interface UnresolvedCall { from: number; text: string; line: number; reason: string }
export interface FunctionTable {
  schema: "akasha.understand.functions.v1"; units: CodeUnit[]; edges: CallEdge[]; unresolved: UnresolvedCall[];
  /** sha256 of each code file when it was scanned; null for an index that did not record it. */
  hashes: Record<string, string> | null; scannedAt: number | null;
}

const FUNCTIONS = new Set(["function", "method", "constructor", "arrow_function", "closure", "lambda", "async_function"]);
const CLASSES = new Set(["class", "struct", "trait", "impl"]);
const TYPES = new Set(["interface", "type_alias", "enum", "union"]);
const kindOf = (k: string): CodeKind | null => FUNCTIONS.has(k) ? "function" : CLASSES.has(k) ? "class" : TYPES.has(k) ? "type" : null;
const norm = (p: unknown): string => String(p || "").replace(/\\/g, "/").replace(/^\.\//, "");
export const hashText = (text: Buffer | string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);
const each = (file: string, visit: (row: any) => void): void => { if (fs.existsSync(file)) forEachNdjsonStreamed(file, visit); };
const TIER_RANK: Record<ProofTier, number> = { proven: 0, partial: 1, syntax: 2 };

/** `Type#method().` and `impl#[Type]method().` in a SCIP symbol name the type a method belongs to. */
function containerFromScip(scip: string): string | null {
  const impl = /impl#\[`?([A-Za-z_][\w]*)[^\]]*\](?:\[[^\]]*\])?`?[\w<>$]+`?\(/.exec(scip); if (impl) return impl[1]!;
  return /([A-Za-z_$][\w$]*)#`?[\w<>$]+`?\((?:\+\d+)?\)\.$/.exec(scip)?.[1] ?? null;
}

interface Row { ids: string[]; name: string; container: string | null; file: string; line: number; endLine: number; kind: CodeKind; language: string; anonymous: boolean; column: number }

/** The same function can have a syntax id and a semantic id (Rust), so rows merge on file, name and start line. */
function mergeRows(rows: Row[]): Row[] {
  const out: Row[] = [];
  const byKey = new Map<string, Row[]>();
  rows.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || b.endLine - a.endLine || a.name.localeCompare(b.name));
  for (const row of rows) {
    const key = `${row.file}\0${row.name}\0${row.kind}`;
    const seen = byKey.get(key) ?? byKey.set(key, []).get(key)!;
    // A decorated Python function may start at its decorator in one table and at `def` in the other.
    const same = seen.find((s) => Math.abs(s.line - row.line) <= 1 || (row.line > s.line && row.line <= s.line + 10 && (row.endLine === s.endLine || row.endLine === row.line)));
    if (!same) { const kept = { ...row, ids: [...row.ids] }; seen.push(kept); out.push(kept); continue; }
    same.ids.push(...row.ids); same.line = Math.min(same.line, row.line); same.endLine = Math.max(same.endLine, row.endLine); same.container ??= row.container;
  }
  return out;
}

/** A function without a name of its own is known by the constant it is assigned to (`export const createUser = route.mutation(...)`). */
function assignedName(lines: string[] | null, line: number): { name: string; line: number } | null {
  if (!lines) return null;
  for (let i = line - 1; i >= 0 && i > line - 60; i--) {
    const text = lines[i] ?? "";
    if (!/^[A-Za-z@]/.test(text)) continue; // only a statement at the left edge owns the function
    const m = /^(?:export\s+)?(?:default\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(text) ?? /^(?:module\.)?exports\.([\w$]+)\s*=/.exec(text) ?? /^(?:async\s+)?(?:def|class)\s+(\w+)/.exec(text);
    return m ? { name: m[1]!, line: i + 1 } : { name: text.trim().replace(/\s+/g, " ").slice(0, 60), line: i + 1 };
  }
  return null;
}

export function buildFunctionTable(runRoot: string, repo: string | null): FunctionTable {
  const rows: Row[] = [], seenIds = new Set<string>(), codeFiles = new Set<string>();
  for (const language of ["typescript", "python", "rust"]) for (const layer of ["merged/v1", "scip-overlay/v1", "base/v1", "v1"]) {
    const dir = path.join(runRoot, "language-substrate", language, ...layer.split("/"));
    each(path.join(dir, "language_files.ndjson"), (row) => { if (row.path) codeFiles.add(norm(row.path)); });
    each(path.join(dir, "language_symbols.ndjson"), (row) => {
      const kind = kindOf(String(row.symbolKind || row.kind || "")), id = String(row.symbolId || ""), file = norm(row.path);
      if (!kind || !file || seenIds.has(id)) return;
      seenIds.add(id);
      const name = String(row.symbolName || row.name || ""), at = row.sourceLocation ?? row.range ?? {};
      const line = Number(at.startLine || 0); if (!line) return;
      rows.push({ ids: [id], name, container: containerFromScip(String(row.scipSymbol || "")), file, line, endLine: Math.max(line, Number(at.endLine || line)), kind, language, column: Number(at.startColumn || 0), anonymous: Boolean(row.anonymous) || !/^[A-Za-z_$][\w$]*$/.test(name) });
    });
  }
  const text = new Map<string, string[] | null>();
  const hashes: Record<string, string> = {};
  const linesOf = (file: string): string[] | null => {
    if (!text.has(file)) { try { text.set(file, repo ? fs.readFileSync(path.join(repo, file), "utf8").split(/\r?\n/) : null); } catch { text.set(file, null); } }
    return text.get(file)!;
  };
  const merged = mergeRows(rows);
  const byFile = new Map<string, Row[]>();
  for (const row of merged) (byFile.get(row.file) ?? byFile.set(row.file, []).get(row.file)!).push(row);
  const units: CodeUnit[] = [], unitOf = new Map<string, number>();
  for (const file of [...byFile.keys()].sort()) {
    const list = byFile.get(file)!;
    const named = list.filter((r) => !r.anonymous);
    const encloser = (r: Row, pool: Row[]): Row | null => pool.filter((o) => o !== r && o.line <= r.line && o.endLine >= r.endLine && (o.line < r.line || o.endLine > r.endLine || !o.anonymous)).sort((a, b) => (a.endLine - a.line) - (b.endLine - b.line))[0] ?? null;
    const functions = named.filter((r) => r.kind === "function"), classes = named.filter((r) => r.kind === "class");
    const add = (r: Row, unit: CodeUnit): void => { const i = units.push(unit) - 1; for (const id of r.ids) unitOf.set(id, i); };
    for (const r of named) add(r, { name: r.name, container: r.container ?? (r.kind === "function" ? encloser(r, classes)?.name ?? null : null), file, line: r.line, endLine: r.endLine, kind: r.kind, language: r.language });
    // An unnamed callback belongs to the named function around it; at module level it stands for its own statement.
    const declared = new Map(functions.map((r) => [r.line, unitOf.get(r.ids[0]!)!]));
    const statements = new Map<number, number>();
    for (const r of list.filter((x) => x.anonymous && x.kind === "function")) {
      const owner = encloser(r, functions);
      if (owner) { for (const id of r.ids) unitOf.set(id, unitOf.get(owner.ids[0]!)!); continue; }
      const inside = [...statements.values()].find((i) => units[i]!.line <= r.line && units[i]!.endLine >= r.endLine);
      const at = inside === undefined ? assignedName(linesOf(file), r.line) : null;
      const line = at?.line ?? r.line, known = inside ?? statements.get(line) ?? (at ? declared.get(line) : undefined);
      if (known !== undefined) { units[known]!.endLine = Math.max(units[known]!.endLine, r.endLine); for (const id of r.ids) unitOf.set(id, known); continue; }
      add(r, { name: at?.name ?? `callback at line ${r.line}`, container: null, file, line, endLine: r.endLine, kind: "function", language: r.language });
      statements.set(line, units.length - 1);
    }
  }
  // An id only the call rows know still resolves when exactly one unit has its file and name.
  const byName = new Map<string, number[]>();
  units.forEach((u, i) => { const k = `${u.file}\0${u.name}`; (byName.get(k) ?? byName.set(k, []).get(k)!).push(i); });
  const resolve = (ref: any): number | undefined => {
    if (!ref) return undefined;
    const hit = unitOf.get(String(ref.symbolId)); if (hit !== undefined) return hit;
    const named = byName.get(`${norm(ref.file)}\0${ref.name}`); return named?.length === 1 ? named[0] : undefined;
  };
  const edges = new Map<string, CallEdge>();
  const addEdge = (from: number | undefined, to: number | undefined, tier: ProofTier, sites: any[], count: number): void => {
    if (from === undefined || to === undefined || from === to) return;
    const key = `${from}>${to}`, edge = edges.get(key) ?? { from, to, tier, count: 0, lines: [] };
    if (TIER_RANK[tier] < TIER_RANK[edge.tier]) edge.tier = tier;
    edge.count += count; for (const s of sites) if (s?.startLine && edge.lines.length < 6) edge.lines.push(Number(s.startLine));
    edges.set(key, edge);
  };
  const calls = path.join(runRoot, "calls", "v1");
  each(path.join(calls, "calls_edges.ndjson"), (e) => addEdge(resolve(e.caller), resolve(e.callee), tierOf(String(e.tier)), e.callSites ?? [], Number(e.callCount || 1)));
  // Through an interface the implementation is one possible target, so the hop is partial, never proven.
  each(path.join(calls, "calls_dispatch_edges.ndjson"), (e) => addEdge(resolve(e.caller), resolve(e.implementor), "partial", e.callSites ?? (e.callSite ? [e.callSite] : []), 1));
  const unresolved: UnresolvedCall[] = [];
  each(path.join(calls, "calls_abstains.ndjson"), (a) => {
    if (a.reason === "external_callee" || a.reason === "non_callable_target" || !a.caller) return;
    const from = resolve(a.caller); if (from === undefined) return;
    unresolved.push({ from, text: String(a.calleeText || "").replace(/\s+/g, " ").slice(0, 80), line: Number(a.callSite?.startLine || 0), reason: String(a.reason) });
  });
  if (repo) for (const file of [...codeFiles].sort()) { try { hashes[file] = hashText(fs.readFileSync(path.join(repo, file))); } catch { /* listed by the scan, not readable now */ } }
  return {
    schema: "akasha.understand.functions.v1", units, unresolved: unresolved.sort((a, b) => a.from - b.from || a.line - b.line || a.text.localeCompare(b.text)),
    edges: [...edges.values()].map((e) => ({ ...e, lines: e.lines.sort((a, b) => a - b) })).sort((a, b) => a.from - b.from || a.to - b.to), hashes: repo ? hashes : null, scannedAt: null,
  };
}

const tableFile = (runRoot: string): string => path.join(runRoot, "understand", "v1", "functions.json");
export function writeFunctionTable(runRoot: string, repo: string | null): void {
  fs.mkdirSync(path.dirname(tableFile(runRoot)), { recursive: true });
  fs.writeFileSync(tableFile(runRoot), JSON.stringify(buildFunctionTable(runRoot, repo)) + "\n");
}

let cached: { runRoot: string; table: FunctionTable } | null = null;
export function readFunctionTable(runRoot: string, repo: string): FunctionTable {
  if (cached?.runRoot === runRoot) return cached.table;
  const file = tableFile(runRoot);
  let table: FunctionTable;
  if (fs.existsSync(file)) table = JSON.parse(fs.readFileSync(file, "utf8"));
  else {
    // An older index recorded no file hashes; the time its brief was written is when the source was last known to match.
    const brief = path.join(runRoot, "BRIEF.md");
    table = { ...buildFunctionTable(runRoot, repo), hashes: null, scannedAt: fs.existsSync(brief) ? fs.statSync(brief).mtimeMs : null };
  }
  cached = { runRoot, table };
  return table;
}
