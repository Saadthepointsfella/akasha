// Understanding layer v1: a repository explained by a few small, fixed-size answers computed at scan time.
//
// Reads what the scan already produced (render pack + language substrates), builds one weighted file graph,
// groups files, and writes cards (repo / group / file) under hard token budgets. Lookups (`path`, `reach`)
// run on the same stored graph. Deterministic: sorted inputs, no randomness, no model calls.
import fs from "node:fs";
import { writeJourneys } from "./understand-journeys-v1";
import { writeFunctionTable } from "./understand-functions-v1";
import path from "node:path";
import { pathTokens, subsystems, type SubsystemResult } from "./understand-subsystems-v1";
import { importResolver } from "./understand-imports-v1";

export const UNDERSTAND_SCHEMA = "akasha.understand.v1";
export const BUDGET = { repo: 1500, group: 400, file: 200 } as const;
/** Token estimate shared by every budget: one token per four characters of the rendered card. */
export const tokensOf = (text: string): number => Math.ceil(text.length / 4);

export type ProofTier = "proven" | "partial" | "syntax";
export type LinkKind = "call" | "import" | "reexport" | "data";
/** Base weight per link kind and tier, multiplied by log(1 + count). */
const BASE: Record<string, number> = { "call:proven": 1.0, "call:partial": 0.5, "call:syntax": 0.2, "import:syntax": 0.3, "import:proven": 0.3, "reexport:syntax": 0.2, "reexport:proven": 0.2, "data:proven": 0.3, "data:syntax": 0.3, "data:partial": 0.3 };

export interface Link { from: string; to: string; kind: LinkKind; tier: ProofTier; count: number; weight: number }
export interface FileNode { path: string; group: string; language: string | null; symbols: SymbolRow[]; data: Array<{ object: string; tier: ProofTier }>; unresolved: Record<string, number> }
export interface SymbolRow { name: string; kind: string; line: number; endLine?: number; exported: boolean }
export interface Grouping {
  method: "folders" | "graph"; note: string;
  foundation: string[];
  misplaced: SubsystemResult["misplaced"];
  parts: Record<string, Array<{ name: string; files: number }>>;
  folders: Record<string, { folder: string | null; agrees: boolean }>;
  resolution: SubsystemResult["resolution"];
}
export interface Graph { files: Map<string, FileNode>; links: Link[]; groups: Map<string, string[]>; grouping: Grouping }
export const FOUNDATION_GROUP = "foundation (shared)";

const symbolTokens = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2);

/** The previous index's grouping, so a rescan starts from it (the most recent sibling run that stored one). */
function previousGrouping(runRoot: string): Map<string, string> | null {
  const runs = path.dirname(runRoot);
  let best: { file: string; mtime: number } | null = null;
  try {
    for (const name of fs.readdirSync(runs)) {
      const file = path.join(runs, name, "understand", "v1", "grouping.json");
      if (path.join(runs, name) === runRoot || !fs.existsSync(file)) continue;
      const mtime = fs.statSync(file).mtimeMs;
      if (!best || mtime > best.mtime) best = { file, mtime };
    }
  } catch { return null; }
  const raw = best ? readJson(best.file) : null;
  return raw?.fileGroup ? new Map(Object.entries(raw.fileGroup as Record<string, string>)) : null;
}

export interface Neighbor { ref: string; count: number; tier: ProofTier; kinds: LinkKind[] }
export interface Fact { text: string; at: string | null; tier: ProofTier | "inventory" }
export interface Card {
  schema: typeof UNDERSTAND_SCHEMA; level: "repo" | "group" | "folder" | "data" | "file"; id: string; title: string; what: string;
  /** The card one level up: a file's group, a group's repo. */
  parent: string | null;
  inbound: Neighbor[]; outbound: Neighbor[]; data: Array<{ object: string; files: number; tier: ProofTier }>;
  entryPoints: Fact[]; facts: Fact[]; unknowns: Array<{ what: string; reason: string; count: number }>;
  cut: Record<string, number>; budget: number; tokens: number; text: string;
  /** File cards: distinct other files with a call into this one; the same count the map's details panel shows. */
  calledFrom?: number;
}

// ---------- reading the scan ----------
const readNd = (file: string): any[] => fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }) : [];
const readJson = (file: string): any => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const norm = (p: string): string => String(p || "").replace(/\\/g, "/").replace(/^\.\//, "");
const SEMANTIC = new Set(["scip_typescript", "scip_python", "scip_rust", "rust_semantic_scip", "rust_semantic_rust_analyzer", "precise"]);
const PARTIAL = new Set(["rust_semantic_partial", "partial_precise"]);
export const tierOf = (substrateTier: string): ProofTier => SEMANTIC.has(substrateTier) ? "proven" : PARTIAL.has(substrateTier) ? "partial" : "syntax";

function substrateDir(runRoot: string, language: string): string | null {
  for (const sub of ["merged/v1", "base/v1", "v1"]) {
    const dir = path.join(runRoot, "language-substrate", language, sub);
    if (fs.existsSync(path.join(dir, "language_files.ndjson"))) return dir;
  }
  return null;
}

/** Folder group: the first path segment, or the first two under a workspace container (packages/, apps/, crates/). */
export function folderGroupOf(file: string): string {
  const parts = norm(file).split("/");
  if (parts.length === 1) return "(root)";
  if (["packages", "apps", "crates", "libs", "services", "src"].includes(parts[0]!) && parts.length > 2) return `${parts[0]}/${parts[1]}`;
  return parts[0]!;
}

/** `repo` is the working tree; at scan time the scan manifest is not written yet, so the caller passes it. */
export function loadGraph(runRoot: string, repoPath: string | null = null): Graph {
  const pack = path.join(runRoot, "render-pack", "v1");
  const files = new Map<string, FileNode>();
  const ensure = (ref: string, language: string | null = null): FileNode => {
    const key = norm(ref);
    let node = files.get(key);
    if (!node) { node = { path: key, group: folderGroupOf(key), language, symbols: [], data: [], unresolved: {} }; files.set(key, node); }
    if (language && !node.language) node.language = language;
    return node;
  };
  const linkAgg = new Map<string, Link>();
  const addLink = (from: string, to: string, kind: LinkKind, tier: ProofTier, count: number) => {
    if (!from || !to || from === to) return;
    const key = `${from}\0${to}\0${kind}\0${tier}`;
    const row = linkAgg.get(key) ?? { from, to, kind, tier, count: 0, weight: 0 };
    row.count += count; linkAgg.set(key, row);
  };

  const pendingImports: Array<{ from: string; spec: string; language: string; kind: LinkKind }> = [];
  for (const language of ["typescript", "python", "rust"]) {
    const dir = substrateDir(runRoot, language);
    if (!dir) continue;
    const pathById = new Map<string, string>();
    for (const row of readNd(path.join(dir, "language_files.ndjson"))) { const p = norm(row.path); pathById.set(String(row.fileId), p); ensure(p, language); }
    for (const row of readNd(path.join(dir, "language_symbols.ndjson"))) {
      const p = norm(row.path || pathById.get(String(row.fileId)) || "");
      if (!p) continue;
      ensure(p, language).symbols.push({ name: String(row.symbolName || row.name || ""), kind: String(row.symbolKind || row.kind || ""), line: Number(row.sourceLocation?.startLine || row.range?.startLine || 0), endLine: Number(row.sourceLocation?.endLine || row.range?.endLine || 0) || undefined, exported: Boolean(row.exported) });
    }
    // The merged view can be empty while the syntax base holds the import rows (TypeScript): read whichever has rows.
    let importRows = readNd(path.join(dir, "language_imports.ndjson"));
    if (!importRows.length) importRows = readNd(path.join(runRoot, "language-substrate", language, "base", "v1", "language_imports.ndjson"));
    for (const row of importRows) {
      const from = norm(row.sourcePath || row.path || pathById.get(String(row.fileId)) || "");
      if (!from) continue;
      const kind: LinkKind = /export/i.test(String(row.importKind || "")) ? "reexport" : "import";
      const to = row.resolutionState === "resolved" && row.resolvedFileId ? pathById.get(String(row.resolvedFileId)) : undefined;
      if (to) addLink(from, to, kind, "syntax", 1);
      else pendingImports.push({ from, spec: String(row.importedModule || row.importText || ""), language, kind });
    }
  }
  // Specifiers the substrate left unresolved, resolved by each language's own rules against the files seen.
  if (pendingImports.length) {
    const repo = repoPath ?? readJson(path.join(runRoot, "repo-scan-manifest.v0.json"))?.repo?.workingTreePath ?? null;
    const resolver = importResolver(repo, new Set(files.keys()));
    for (const row of pendingImports) { const to = row.spec ? resolver.resolve(row.from, row.spec, row.language) : null; if (to && to !== row.from) addLink(row.from, to, row.kind, "syntax", 1); }
  }
  for (const row of readNd(path.join(pack, "render_calls_edges.ndjson"))) {
    ensure(row.from_file_ref); ensure(row.to_file_ref);
    for (const [substrateTier, count] of Object.entries(row.tiers || { [row.dominant_tier]: row.call_count })) addLink(norm(row.from_file_ref), norm(row.to_file_ref), "call", tierOf(substrateTier), Number(count) || 1);
  }
  const abstentions = readJson(path.join(pack, "render_calls_abstentions.json")) ?? [];
  for (const row of abstentions) {
    const node = ensure(row.fileRef);
    for (const [reason, count] of Object.entries(row.reasons || {})) node.unresolved[reason] = (node.unresolved[reason] || 0) + Number(count);
  }
  // Data touched: accepted rays name the code file and the data object.
  const touches = new Map<string, Set<string>>();
  // Cards name a table by its label (Account), not its internal id (repo-data:table:e6f2…).
  const dataName = new Map(readNd(path.join(pack, "render_data_stars.ndjson")).map((s) => [String(s.data_object_id), String(s.label || s.qualified_name || s.data_object_id)]));
  for (const row of readNd(path.join(pack, "render_data_rays.ndjson"))) {
    const file = norm(row.source_file_ref || row.code_file_ref || row.from_file_ref || row.file_ref || "");
    const id = String(row.data_object_id || row.to_data_object_id || "");
    const object = dataName.get(id) ?? String(row.to_qualified_name || row.qualified_name || id);
    if (!file || !object || !files.has(file)) continue;
    const tier: ProofTier = /accepted/.test(String(row.evidence_tier || row.proof_tier || "accepted")) ? "proven" : "syntax";
    files.get(file)!.data.push({ object, tier });
    if (!touches.has(object)) touches.set(object, new Set());
    touches.get(object)!.add(file);
  }
  for (const [object, set] of [...touches].sort(([a], [b]) => a.localeCompare(b))) {
    const list = [...set].sort();
    if (list.length > 40) continue; // a hub table touched everywhere says nothing about structure
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) { addLink(list[i]!, list[j]!, "data", "proven", 1); addLink(list[j]!, list[i]!, "data", "proven", 1); }
    void object;
  }
  const links = [...linkAgg.values()].map((link) => ({ ...link, weight: (BASE[`${link.kind}:${link.tier}`] ?? 0.2) * Math.log(1 + link.count) }))
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.kind.localeCompare(b.kind) || a.tier.localeCompare(b.tier));
  for (const node of files.values()) node.symbols.sort((a, b) => a.line - b.line || a.name.localeCompare(b.name));
  // Inventory-only pseudo files (no extension, no language, no links) are scan artifacts, not code.
  for (const [key, node] of [...files]) if (!node.language && !/\.[a-z0-9]+$/i.test(key) && !links.some((l) => l.from === key || l.to === key)) files.delete(key);
  const result = subsystems({
    files: [...files.keys()], links, folderOf: folderGroupOf, previous: previousGrouping(runRoot),
    tokensOf: (file) => [...pathTokens(file), ...(files.get(file)?.symbols ?? []).filter((s) => s.exported).slice(0, 40).flatMap((s) => symbolTokens(s.name))],
  });
  const groups = new Map<string, string[]>();
  for (const g of result.groups) groups.set(g.id, g.files);
  if (result.foundation.length) groups.set(FOUNDATION_GROUP, result.foundation);
  for (const [id, members] of groups) for (const f of members) files.get(f)!.group = id;
  const grouping: Grouping = {
    method: result.method, note: result.note, foundation: result.foundation, misplaced: result.misplaced, resolution: result.resolution,
    parts: Object.fromEntries(result.groups.filter((g) => g.children.length).map((g) => [g.id, g.children.map((c) => ({ name: c.name, files: c.files.length }))])),
    folders: Object.fromEntries(result.groups.map((g) => [g.id, { folder: g.folder, agrees: g.agreesWithFolder }])),
  };
  return { files, links, groups, grouping };
}

// ---------- cards ----------
const TIER_RANK: Record<ProofTier, number> = { proven: 0, partial: 1, syntax: 2 };
const strongest = (a: ProofTier, b: ProofTier): ProofTier => TIER_RANK[a] <= TIER_RANK[b] ? a : b;
const callTierSummary = (links: Link[]): string => {
  const by: Record<string, number> = {};
  for (const l of links.filter((x) => x.kind === "call")) by[l.tier] = (by[l.tier] || 0) + l.count;
  return Object.entries(by).sort().map(([t, n]) => `${n} ${t}`).join(", ") || "none";
};

function neighbors(links: Link[], keyOf: (l: Link) => string): Neighbor[] {
  const agg = new Map<string, Neighbor>();
  for (const l of links) {
    const ref = keyOf(l);
    const row = agg.get(ref) ?? { ref, count: 0, tier: l.tier, kinds: [] };
    row.count += l.count; row.tier = strongest(row.tier, l.tier);
    if (!row.kinds.includes(l.kind)) row.kinds.push(l.kind);
    agg.set(ref, row);
  }
  return [...agg.values()].map((n) => ({ ...n, kinds: n.kinds.sort() })).sort((a, b) => b.count - a.count || a.ref.localeCompare(b.ref));
}

function unknownsOf(nodes: FileNode[]): Card["unknowns"] {
  const by: Record<string, number> = {};
  for (const node of nodes) for (const [reason, n] of Object.entries(node.unresolved)) by[reason] = (by[reason] || 0) + n;
  const what: Record<string, string> = {
    unresolved_dynamic_dispatch: "calls on values whose type is not known statically", external_callee: "calls into dependencies or the standard library",
    unresolved_reference: "call targets no resolver bound", caller_context_gap: "calls at module scope (no enclosing function)",
    non_callable_target: "calls on names that resolve to non-functions", coverage_excluded: "files outside every semantic config",
  };
  return Object.entries(by).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([reason, count]) => ({ what: what[reason] ?? reason.replace(/_/g, " "), reason, count }));
}

/** Render a card to text, dropping the lowest-ranked list items until it fits; every drop is counted in `cut`. */
function fit(card: Omit<Card, "text" | "tokens" | "cut">): Card {
  const lists = { inbound: [...card.inbound], outbound: [...card.outbound], data: [...card.data], entryPoints: [...card.entryPoints], facts: [...card.facts], unknowns: [...card.unknowns] };
  const cut: Record<string, number> = { inbound: 0, outbound: 0, data: 0, entryPoints: 0, facts: 0, unknowns: 0 };
  const render = (): string => {
    const lines = [`# ${card.title} (${card.level})`, card.what];
    const nb = (n: Neighbor) => `${n.ref} ×${n.count} [${n.tier}; ${n.kinds.join("+")}]`;
    if (lists.inbound.length) lines.push(`in: ${lists.inbound.map(nb).join("; ")}`);
    if (lists.outbound.length) lines.push(`out: ${lists.outbound.map(nb).join("; ")}`);
    if (lists.data.length) lines.push(`data: ${lists.data.map((d) => `${d.object} (${d.files} file${d.files === 1 ? "" : "s"}, ${d.tier})`).join("; ")}`);
    if (lists.entryPoints.length) lines.push(`entry: ${lists.entryPoints.map((f) => `${f.text}${f.at ? ` @${f.at}` : ""} [${f.tier}]`).join("; ")}`);
    for (const f of lists.facts) lines.push(`- ${f.text}${f.at ? ` @${f.at}` : ""} [${f.tier}]`);
    if (lists.unknowns.length) lines.push(`unknown: ${lists.unknowns.map((u) => `${u.count} ${u.what} (${u.reason})`).join("; ")}`);
    const cuts = Object.entries(cut).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`);
    if (cuts.length) lines.push(`cut: ${cuts.join(", ")}`);
    return lines.join("\n");
  };
  // Drop from the longest list first (its tail is its least important item).
  let text = render();
  while (tokensOf(text) > card.budget) {
    const longest = (Object.keys(lists) as Array<keyof typeof lists>).filter((k) => lists[k].length > 0).sort((a, b) => lists[b].length - lists[a].length || a.localeCompare(b))[0];
    if (!longest) break;
    lists[longest].pop(); cut[longest]! += 1;
    text = render();
  }
  return { ...card, ...lists, cut, tokens: tokensOf(text), text };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const languagesOf = (nodes: FileNode[]) => [...new Set(nodes.map((n) => n.language).filter(Boolean))].sort().join("/") || "no parsed";

export function fileCard(graph: Graph, ref: string): Card {
  const node = graph.files.get(norm(ref));
  if (!node) throw new Error(`UNDERSTAND_FILE_NOT_FOUND: ${ref}`);
  const inLinks = graph.links.filter((l) => l.to === node.path), outLinks = graph.links.filter((l) => l.from === node.path);
  // Distinct other files with a call in; a file calling itself does not count (the details panel counts the same way).
  const called = new Set(inLinks.filter((l) => l.kind === "call" && l.from !== node.path).map((l) => l.from));
  // What the file defines, functions first: the substrate marks every symbol it lists as exported, so `exported`
  // cannot rank them. Locals, unnamed or numeric members and lower-case fields say nothing about what a file does.
  const rank = (s: SymbolRow): number => /function|method/.test(s.kind) ? 0 : /class|interface|type|enum|struct|trait/.test(s.kind) && /^[A-Z]/.test(s.name) ? 1 : 9;
  const top = node.symbols.filter((s) => rank(s) < 9 && /^[A-Za-z_$][\w$]*$/.test(s.name)).sort((a, b) => rank(a) - rank(b) || a.line - b.line);
  return { ...fit({
    schema: UNDERSTAND_SCHEMA, level: "file", id: node.path, title: node.path, parent: node.group, budget: BUDGET.file,
    what: `${node.language ?? "unparsed"} file in ${node.group}: ${plural(node.symbols.length, "symbol")}, called from ${plural(called.size, "file")}, calls ${callTierSummary(outLinks)}.`,
    inbound: neighbors(inLinks, (l) => l.from), outbound: neighbors(outLinks, (l) => l.to),
    data: node.data.map((d) => ({ object: d.object, files: 1, tier: d.tier })),
    entryPoints: [], facts: top.map((s) => ({ text: `${s.kind} ${s.name}`, at: `${node.path}:${s.line}`, tier: "inventory" as const })),
    unknowns: unknownsOf([node]),
  }), calledFrom: called.size };
}

export function groupCard(graph: Graph, group: string): Card {
  const members = graph.groups.get(group);
  if (!members) throw new Error(`UNDERSTAND_GROUP_NOT_FOUND: ${group}`);
  return membersCard(graph, { level: "group", id: group, members, facts: groupFacts(graph, group) });
}

/** A card for every file under one top-level folder: what the map draws as a district. */
export function folderCard(graph: Graph, folder: string): Card {
  const prefix = `${norm(folder).replace(/\/+$/, "")}/`;
  const members = [...graph.files.keys()].filter((p) => p.startsWith(prefix)).sort();
  if (!members.length) throw new Error(`UNDERSTAND_FOLDER_NOT_FOUND: ${folder}`);
  return membersCard(graph, { level: "folder", id: prefix.slice(0, -1), members, facts: [] });
}

/** A card for one data object (a table or model): the files that touch it, strongest tier first. */
export function dataObjectCard(graph: Graph, object: string): Card {
  const name = object.split(".").pop() ?? object;
  // One row per file, at the strongest tier any of its touches reached.
  const byFile = new Map<string, { file: FileNode; tier: ProofTier }>();
  for (const f of graph.files.values()) for (const d of f.data) if (d.object === object || d.object === name) {
    const row = byFile.get(f.path); byFile.set(f.path, { file: f, tier: row ? strongest(row.tier, d.tier) : d.tier });
  }
  const touching = [...byFile.values()];
  if (!touching.length) throw new Error(`UNDERSTAND_DATA_OBJECT_NOT_FOUND: ${object}`);
  const groups = new Set(touching.map((t) => t.file.group));
  const tier = touching.reduce<ProofTier>((best, t) => strongest(best, t.tier), touching[0]!.tier);
  const rank = (t: { tier: ProofTier }) => (t.tier === "proven" ? 0 : t.tier === "partial" ? 1 : 2);
  return fit({
    schema: UNDERSTAND_SCHEMA, level: "data", id: name, title: name, parent: "repo", budget: BUDGET.file,
    what: `data object ${name}: touched by ${plural(touching.length, "file")} in ${plural(groups.size, "group")}, strongest tier ${tier}.`,
    inbound: [], outbound: [], data: [{ object: name, files: touching.length, tier }], entryPoints: [],
    facts: touching.sort((a, b) => rank(a) - rank(b) || a.file.path.localeCompare(b.file.path)).map((t) => ({ text: "touches it", at: t.file.path, tier: t.tier })),
    unknowns: [],
  });
}

function membersCard(graph: Graph, input: { level: "group" | "folder"; id: string; members: string[]; facts: Fact[] }): Card {
  const { members, id } = input;
  const set = new Set(members);
  const nodes = members.map((m) => graph.files.get(m)!);
  const inLinks = graph.links.filter((l) => set.has(l.to) && !set.has(l.from)), outLinks = graph.links.filter((l) => set.has(l.from) && !set.has(l.to));
  const internal = graph.links.filter((l) => set.has(l.from) && set.has(l.to) && l.kind === "call").reduce((n, l) => n + l.count, 0);
  // Entry points: member files the rest of the repo reaches, ranked by inbound count.
  const entry = neighbors(inLinks, (l) => l.to).map((n) => ({ text: `${n.ref} ←${n.count}`, at: n.ref, tier: n.tier as ProofTier }));
  const dataBy = new Map<string, { files: Set<string>; tier: ProofTier }>();
  for (const node of nodes) for (const d of node.data) { const row = dataBy.get(d.object) ?? { files: new Set(), tier: d.tier }; row.files.add(node.path); row.tier = strongest(row.tier, d.tier); dataBy.set(d.object, row); }
  const groupOf = (p: string) => graph.files.get(p)?.group ?? folderGroupOf(p);
  const symbols = nodes.reduce((n, f) => n + f.symbols.length, 0);
  return fit({
    schema: UNDERSTAND_SCHEMA, level: input.level, id, title: id, parent: "repo", budget: BUDGET.group,
    what: `${plural(members.length, "file")} (${languagesOf(nodes)}), ${plural(symbols, "symbol")}; ${internal} internal calls; called from outside ${callTierSummary(inLinks)}.`,
    inbound: neighbors(inLinks, (l) => groupOf(l.from)), outbound: neighbors(outLinks, (l) => groupOf(l.to)),
    data: [...dataBy].map(([object, v]) => ({ object, files: v.files.size, tier: v.tier })).sort((a, b) => b.files - a.files || a.object.localeCompare(b.object)),
    entryPoints: entry, facts: input.facts, unknowns: unknownsOf(nodes),
  });
}

function groupFacts(graph: Graph, group: string): Fact[] {
  const facts: Fact[] = [];
  const folder = graph.grouping.folders[group];
  if (group === FOUNDATION_GROUP) facts.push({ text: "shared layer: files called from 3+ top-level areas with mostly inbound links", at: null, tier: "inventory" });
  else if (folder) facts.push({ text: folder.agrees ? `matches folder ${folder.folder}` : `mostly ${folder.folder}, spans folders`, at: null, tier: "inventory" });
  for (const part of graph.grouping.parts[group] ?? []) facts.push({ text: `part ${part.name} (${part.files} files)`, at: null, tier: "inventory" });
  for (const m of graph.grouping.misplaced.filter((x) => x.group === group)) facts.push({ text: `${m.file} sits in ${m.folder} but links here`, at: m.file, tier: "inventory" });
  return facts;
}

export function repoCard(graph: Graph, repoName: string): Card {
  const nodes = [...graph.files.values()];
  const groupLinks = new Map<string, Link[]>();
  for (const l of graph.links) {
    const a = graph.files.get(l.from)?.group, b = graph.files.get(l.to)?.group;
    if (!a || !b || a === b) continue;
    const key = `${a} → ${b}`;
    if (!groupLinks.has(key)) groupLinks.set(key, []);
    groupLinks.get(key)!.push(l);
  }
  const groupFacts: Fact[] = [...graph.groups].map(([group, members]) => {
    const card = groupCard(graph, group);
    const inCount = card.inbound.reduce((n, x) => n + x.count, 0);
    return { text: `${group}: ${plural(members.length, "file")}, ${inCount} links in`, at: group, tier: "inventory" as const, members: members.length };
  }).sort((a, b) => b.members - a.members || a.text.localeCompare(b.text)).map(({ members: _m, ...fact }) => fact);
  const flows = [...groupLinks].map(([key, links]) => ({ key, count: links.reduce((n, l) => n + l.count, 0), tier: links.reduce<ProofTier>((t, l) => strongest(t, l.tier), "syntax") }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key)).map((f) => ({ text: `${f.key} ×${f.count}`, at: null, tier: f.tier as ProofTier }));
  const dataBy = new Map<string, { files: Set<string>; tier: ProofTier }>();
  for (const node of nodes) for (const d of node.data) { const row = dataBy.get(d.object) ?? { files: new Set(), tier: d.tier }; row.files.add(node.path); dataBy.set(d.object, row); }
  const inDegree = new Map<string, number>();
  for (const l of graph.links) if (graph.files.get(l.from)?.group !== graph.files.get(l.to)?.group) inDegree.set(l.to, (inDegree.get(l.to) || 0) + l.count);
  const entry = [...inDegree].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([ref, n]) => ({ text: `${ref} ←${n} from other groups`, at: ref, tier: "inventory" as const }));
  const calls = graph.links.filter((l) => l.kind === "call");
  return fit({
    schema: UNDERSTAND_SCHEMA, level: "repo", id: "repo", title: repoName, parent: null, budget: BUDGET.repo,
    what: `${plural(nodes.length, "file")} (${languagesOf(nodes)}) in ${plural(graph.groups.size, "group")}. Call links: ${callTierSummary(calls)}. ${graph.grouping.note}`,
    inbound: [], outbound: [],
    data: [...dataBy].map(([object, v]) => ({ object, files: v.files.size, tier: v.tier })).sort((a, b) => b.files - a.files || a.object.localeCompare(b.object)),
    entryPoints: entry, facts: [...groupFacts, ...flows], unknowns: unknownsOf(nodes),
  });
}

// ---------- lookups ----------
/** Cost of a hop: proven calls are cheapest; weaker evidence costs more, so the path prefers proof. */
const hopCost = (l: Link): number => 1 / Math.max(0.05, BASE[`${l.kind}:${l.tier}`] ?? 0.2);
const weak = (l: Link): boolean => !(l.kind === "call" && l.tier === "proven");

export interface PathResult { from: string; to: string; direction: "forward" | "reverse" | "none"; hops: Array<{ from: string; to: string; kind: LinkKind; tier: ProofTier; count: number; weak: boolean }>; weakHops: number; cost: number | null }

export function resolveRef(graph: Graph, ref: string): string[] {
  const key = norm(ref);
  if (graph.files.has(key)) return [key];
  if (graph.groups.has(key)) return graph.groups.get(key)!;
  const bySymbol = [...graph.files.values()].filter((f) => f.symbols.some((s) => s.name === ref)).map((f) => f.path);
  if (bySymbol.length) return bySymbol;
  const bySuffix = [...graph.files.keys()].filter((p) => p.endsWith(`/${key}`) || p === key);
  return bySuffix;
}

export function shortestPath(graph: Graph, a: string, b: string): PathResult {
  const sources = resolveRef(graph, a), targets = new Set(resolveRef(graph, b));
  const run = (reverse: boolean) => {
    const adj = new Map<string, Link[]>();
    for (const l of graph.links) { const k = reverse ? l.to : l.from; if (!adj.has(k)) adj.set(k, []); adj.get(k)!.push(l); }
    const dist = new Map<string, number>(), prev = new Map<string, Link>();
    const queue: Array<[number, string]> = sources.map((s) => [0, s]);
    for (const s of sources) dist.set(s, 0);
    while (queue.length) {
      queue.sort((x, y) => x[0] - y[0] || x[1].localeCompare(y[1]));
      const [d, node] = queue.shift()!;
      if (d > (dist.get(node) ?? Infinity)) continue;
      if (targets.has(node) && !sources.includes(node)) {
        const hops: PathResult["hops"] = [];
        for (let at = node; prev.has(at);) { const l = prev.get(at)!; hops.unshift({ from: l.from, to: l.to, kind: l.kind, tier: l.tier, count: l.count, weak: weak(l) }); at = reverse ? l.to : l.from; }
        return { hops, cost: d };
      }
      for (const l of adj.get(node) ?? []) {
        const next = reverse ? l.from : l.to, nd = d + hopCost(l);
        if (nd < (dist.get(next) ?? Infinity)) { dist.set(next, nd); prev.set(next, l); queue.push([nd, next]); }
      }
    }
    return null;
  };
  const forward = run(false);
  const reverse = forward ? null : run(true);
  const found = forward ?? reverse;
  return { from: a, to: b, direction: forward ? "forward" : reverse ? "reverse" : "none", hops: found?.hops ?? [], weakHops: (found?.hops ?? []).filter((h) => h.weak).length, cost: found ? Number(found.cost.toFixed(3)) : null };
}

export interface ReachResult { target: string; files: Array<{ path: string; depth: number; tier: ProofTier; via: LinkKind }>; groups: Record<string, number>; boundary: Array<{ path: string; unresolved: number }>; unresolvedTotal: number; note: string }

/** Everything that depends on X (callers, importers, transitively), with the weakest tier on each route. */
export function reach(graph: Graph, ref: string, maxDepth = 6): ReachResult {
  const start = resolveRef(graph, ref);
  const incoming = new Map<string, Link[]>();
  for (const l of graph.links) if (l.kind !== "data") { if (!incoming.has(l.to)) incoming.set(l.to, []); incoming.get(l.to)!.push(l); }
  const seen = new Map<string, { depth: number; tier: ProofTier; via: LinkKind }>();
  let frontier = start.map((s) => ({ path: s, tier: "proven" as ProofTier }));
  for (let depth = 1; depth <= maxDepth && frontier.length; depth++) {
    const next: typeof frontier = [];
    for (const { path: at, tier } of frontier) for (const l of incoming.get(at) ?? []) {
      if (start.includes(l.from)) continue;
      const routeTier = TIER_RANK[l.tier] > TIER_RANK[tier] ? l.tier : tier;
      const prior = seen.get(l.from);
      if (prior && (prior.depth < depth || TIER_RANK[prior.tier] <= TIER_RANK[routeTier])) continue;
      seen.set(l.from, { depth, tier: routeTier, via: l.kind }); next.push({ path: l.from, tier: routeTier });
    }
    frontier = next;
  }
  const files = [...seen].map(([p, v]) => ({ path: p, ...v })).sort((a, b) => a.depth - b.depth || TIER_RANK[a.tier] - TIER_RANK[b.tier] || a.path.localeCompare(b.path));
  const groups: Record<string, number> = {};
  for (const f of files) { const g = graph.files.get(f.path)?.group ?? "?"; groups[g] = (groups[g] || 0) + 1; }
  // The boundary: reached files (and the target) with unresolved calls. A caller hidden behind one is not counted.
  const boundary = [...start, ...files.map((f) => f.path)].map((p) => ({ path: p, unresolved: Object.entries(graph.files.get(p)?.unresolved ?? {}).filter(([r]) => r !== "external_callee").reduce((n, [, c]) => n + c, 0) }))
    .filter((b) => b.unresolved > 0).sort((a, b) => b.unresolved - a.unresolved || a.path.localeCompare(b.path));
  return { target: ref, files, groups, boundary, unresolvedTotal: boundary.reduce((n, b) => n + b.unresolved, 0), note: "Dependents by calls and imports. Unresolved calls (dynamic dispatch, unbound references) can hide more; they are the boundary." };
}

// ---------- stored output ----------
export interface UnderstandIndex { schema: typeof UNDERSTAND_SCHEMA; grouping: Graph["grouping"]; counts: { files: number; links: number; groups: number }; repo: Card; groups: Card[] }

/** Written at scan time next to the render pack; every surface reads these files. */
export function writeUnderstanding(runRoot: string, repoName: string, repoPath: string | null = null): UnderstandIndex {
  const graph = loadGraph(runRoot, repoPath);
  const out = path.join(runRoot, "understand", "v1");
  fs.mkdirSync(out, { recursive: true });
  const index: UnderstandIndex = {
    schema: UNDERSTAND_SCHEMA, grouping: graph.grouping, counts: { files: graph.files.size, links: graph.links.length, groups: graph.groups.size },
    repo: repoCard(graph, repoName), groups: [...graph.groups.keys()].map((g) => groupCard(graph, g)),
  };
  fs.writeFileSync(path.join(out, "cards.json"), JSON.stringify(index) + "\n");
  fs.writeFileSync(path.join(out, "graph.json"), JSON.stringify(serializeGraph(graph)) + "\n");
  // BRIEF.md in the index folder: the repo card and every group card, readable without Akasha.
  const brief = [
    `<!-- Generated by Akasha at scan time from this index. Regenerated on every scan; do not edit. -->`,
    index.repo.text, "", `## Groups (${graph.grouping.method === "graph" ? "from the code graph" : "folders"})`, graph.grouping.note, "",
    ...index.groups.flatMap((card) => [card.text, ""]),
    "More: `akasha explore \"<question>\"` (the source that answers it), `akasha card <group|file|symbol>`, `akasha path <a> <b>`, `akasha reach <x>`, `akasha ask \"<question>\"`.",
  ].join("\n");
  fs.writeFileSync(path.join(runRoot, "BRIEF.md"), brief + "\n");
  writeJourneys(runRoot);
  writeFunctionTable(runRoot, repoPath);
  fs.writeFileSync(path.join(out, "grouping.json"), JSON.stringify({ schema: UNDERSTAND_SCHEMA, fileGroup: Object.fromEntries([...graph.files.values()].map((f) => [f.path, f.group])) }) + "\n");
  return index;
}

export function serializeGraph(graph: Graph) {
  return { schema: UNDERSTAND_SCHEMA, grouping: graph.grouping, files: [...graph.files.values()], links: graph.links, groups: Object.fromEntries(graph.groups) };
}

export function readStoredGraph(runRoot: string): Graph {
  const raw = readJson(path.join(runRoot, "understand", "v1", "graph.json"));
  if (!raw) throw new Error(`UNDERSTAND_NOT_BUILT: ${runRoot} has no understand/v1/graph.json; rescan to build it`);
  return { files: new Map((raw.files as FileNode[]).map((f) => [f.path, f])), links: raw.links, groups: new Map(Object.entries(raw.groups as Record<string, string[]>)), grouping: raw.grouping };
}
