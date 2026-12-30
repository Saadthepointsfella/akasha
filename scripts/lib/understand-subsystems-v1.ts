// Subsystems: 5 to 12 named parts of a repository from its file graph. Pure and deterministic: every loop runs in
// sorted path order and there is no randomness, so the same scan gives the same groups.
//
// Pipeline: foundation layer out -> strongly connected components (Tarjan) -> single-predecessor absorption ->
// Louvain on the Constant Potts Model, swept over 30 resolutions, widest plateau with 5-12 groups -> split any
// disconnected community -> recurse into groups over 25 units -> reconcile with folders -> name by TF-IDF.
import type { Link } from "./understand-v1";

export const GROUPS_MIN = 5, GROUPS_MAX = 12, RECURSE_OVER_UNITS = 25, RESOLUTIONS = 30;

export interface SubsystemInput { files: string[]; links: Link[]; folderOf: (file: string) => string; tokensOf: (file: string) => string[]; previous?: Map<string, string> | null }
export interface Subsystem { id: string; name: string; files: string[]; folder: string | null; agreesWithFolder: boolean; children: Array<{ name: string; files: string[] }> }
export interface SubsystemResult {
  method: "graph" | "folders";
  note: string;
  foundation: string[];
  groups: Subsystem[];
  /** Files whose group is not the group most of their folder went to: kept where the graph put them, flagged. */
  misplaced: Array<{ file: string; folder: string; group: string }>;
  resolution: { gamma: number | null; plateau: number; counts: number[] };
}

// ---------- graph helpers ----------
type Adj = Map<number, Map<number, number>>;
const addW = (adj: Adj, a: number, b: number, w: number) => { if (!adj.has(a)) adj.set(a, new Map()); adj.get(a)!.set(b, (adj.get(a)!.get(b) ?? 0) + w); };

/** Files called from 3+ top-level areas, inbound weight above the 95th percentile, inbound at least 5x outbound. */
export function foundationLayer(files: string[], links: Link[], folderOf: (f: string) => string): string[] {
  const inW = new Map<string, number>(), outW = new Map<string, number>(), areas = new Map<string, Set<string>>();
  for (const l of links) {
    if (l.kind === "data") continue;
    inW.set(l.to, (inW.get(l.to) ?? 0) + l.weight); outW.set(l.from, (outW.get(l.from) ?? 0) + l.weight);
    const area = folderOf(l.from).split("/")[0]!;
    if (!areas.has(l.to)) areas.set(l.to, new Set()); areas.get(l.to)!.add(area);
  }
  const sorted = files.map((f) => inW.get(f) ?? 0).sort((a, b) => a - b);
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
  return files.filter((f) => (areas.get(f)?.size ?? 0) >= 3 && (inW.get(f) ?? 0) > p95 && (inW.get(f) ?? 0) >= 5 * (outW.get(f) ?? 0)).sort();
}

/** Tarjan's strongly connected components, iterative, nodes visited in index (sorted path) order. */
export function tarjan(n: number, out: number[][]): number[] {
  const index = new Array(n).fill(-1), low = new Array(n).fill(0), onStack = new Array(n).fill(false), comp = new Array(n).fill(-1);
  const stack: number[] = []; let counter = 0, comps = 0;
  for (let root = 0; root < n; root++) {
    if (index[root] !== -1) continue;
    const work: Array<[number, number]> = [[root, 0]];
    while (work.length) {
      const frame = work[work.length - 1]!; const [v, i] = frame;
      if (i === 0) { index[v] = low[v] = counter++; stack.push(v); onStack[v] = true; }
      if (i < out[v]!.length) {
        frame[1] = i + 1; const w = out[v]![i]!;
        if (index[w] === -1) work.push([w, 0]); else if (onStack[w]) low[v] = Math.min(low[v], index[w]);
      } else {
        work.pop();
        if (work.length) { const parent = work[work.length - 1]![0]; low[parent] = Math.min(low[parent], low[v]); }
        if (low[v] === index[v]) { let w: number; do { w = stack.pop()!; onStack[w] = false; comp[w] = comps; } while (w !== v); comps++; }
      }
    }
  }
  return comp;
}

/** Collapse SCCs, then absorb any unit whose only predecessor is one other unit (it is reachable only through it). */
export function collapse(files: string[], links: Link[]): string[][] {
  const id = new Map(files.map((f, i) => [f, i]));
  const out: number[][] = files.map(() => []);
  // Only call links bind files into one unit: an import ring (common across subsystems) must not weld them together.
  for (const l of links) if (l.kind === "call" && id.has(l.from) && id.has(l.to)) out[id.get(l.from)!]!.push(id.get(l.to)!);
  for (const row of out) row.sort((a, b) => a - b);
  const comp = tarjan(files.length, out);
  const units = new Map<number, number[]>();
  files.forEach((_, i) => { const c = comp[i]!; if (!units.has(c)) units.set(c, []); units.get(c)!.push(i); });
  // Unit predecessors in the condensed graph.
  const preds = new Map<number, Set<number>>();
  out.forEach((targets, from) => { for (const to of targets) if (comp[from] !== comp[to]) { if (!preds.has(comp[to]!)) preds.set(comp[to]!, new Set()); preds.get(comp[to]!)!.add(comp[from]!); } });
  const parent = new Map<number, number>();
  const find = (u: number): number => { let r = u; while (parent.has(r)) r = parent.get(r)!; return r; };
  const order = [...units.keys()].sort((a, b) => Math.min(...units.get(a)!) - Math.min(...units.get(b)!));
  for (let changed = true; changed;) {
    changed = false;
    for (const u of order) {
      if (parent.has(u)) continue;
      const p = new Set([...(preds.get(u) ?? [])].map(find).filter((x) => x !== find(u)));
      if (p.size === 1) { parent.set(u, [...p][0]!); changed = true; }
    }
  }
  const merged = new Map<number, string[]>();
  for (const [u, members] of units) { const r = find(u); if (!merged.has(r)) merged.set(r, []); merged.get(r)!.push(...members.map((i) => files[i]!)); }
  return [...merged.values()].map((m) => m.sort()).sort((a, b) => a[0]!.localeCompare(b[0]!));
}

// ---------- Louvain on the Constant Potts Model ----------
/** One CPM Louvain run. Node sizes are file counts; quality = sum_c (w_in(c) - gamma * S_c(S_c - 1) / 2). */
export function louvainCpm(sizes: number[], adj: Adj, gamma: number, start?: number[]): number[] {
  let nodeSize = [...sizes], graph = adj, membership = start ? [...start] : sizes.map((_, i) => i);
  let mapping = sizes.map((_, i) => i); // original node -> current super node
  for (let level = 0; level < 20; level++) {
    const n = nodeSize.length;
    const comm = level === 0 && start ? [...membership] : nodeSize.map((_, i) => i);
    const commSize = new Map<number, number>();
    for (let i = 0; i < n; i++) commSize.set(comm[i]!, (commSize.get(comm[i]!) ?? 0) + nodeSize[i]!);
    let moved = true, any = false;
    for (let pass = 0; moved && pass < 50; pass++) {
      moved = false;
      for (let i = 0; i < n; i++) {
        const own = comm[i]!, si = nodeSize[i]!;
        const toComm = new Map<number, number>();
        for (const [j, w] of graph.get(i) ?? []) if (j !== i) toComm.set(comm[j]!, (toComm.get(comm[j]!) ?? 0) + w);
        const stay = (toComm.get(own) ?? 0) - gamma * si * ((commSize.get(own) ?? 0) - si);
        let best = own, bestGain = 0;
        for (const [c, w] of [...toComm].sort((a, b) => a[0] - b[0])) {
          if (c === own) continue;
          const gain = (w - gamma * si * (commSize.get(c) ?? 0)) - stay;
          if (gain > bestGain + 1e-12) { best = c; bestGain = gain; }
        }
        // Leaving to be alone is also a move (gain = -stay).
        if (-stay > bestGain + 1e-12 && (commSize.get(own) ?? 0) > si) { best = Math.max(...comm) + 1 + i; bestGain = -stay; }
        if (best !== own) {
          commSize.set(own, (commSize.get(own) ?? 0) - si); commSize.set(best, (commSize.get(best) ?? 0) + si);
          comm[i] = best; moved = true; any = true;
        }
      }
    }
    // Relabel communities densely in first-node order, then aggregate.
    const relabel = new Map<number, number>();
    for (let i = 0; i < n; i++) if (!relabel.has(comm[i]!)) relabel.set(comm[i]!, relabel.size);
    const dense = comm.map((c) => relabel.get(c)!);
    mapping = mapping.map((m) => dense[m]!);
    if (!any && level > 0) break;
    if (relabel.size === n) break;
    const nextSize = new Array(relabel.size).fill(0);
    for (let i = 0; i < n; i++) nextSize[dense[i]!] += nodeSize[i]!;
    const nextAdj: Adj = new Map();
    for (const [i, row] of graph) for (const [j, w] of row) addW(nextAdj, dense[i]!, dense[j]!, w);
    nodeSize = nextSize; graph = nextAdj;
  }
  return mapping;
}

/** Split communities whose members are not connected by internal edges. */
export function splitDisconnected(membership: number[], adj: Adj): number[] {
  const out = new Array(membership.length).fill(-1); let next = 0;
  for (let s = 0; s < membership.length; s++) {
    if (out[s] !== -1) continue;
    const queue = [s]; out[s] = next;
    while (queue.length) { const v = queue.shift()!; for (const [w] of adj.get(v) ?? []) if (out[w] === -1 && membership[w] === membership[s]) { out[w] = next; queue.push(w); } }
    next++;
  }
  return out;
}

/** Groups that count toward 5-12: communities holding at least minFiles files (singletons and pairs do not). */
const countOf = (m: number[], sizes: number[], minFiles: number) => {
  const total = new Map<number, number>(); m.forEach((c, i) => total.set(c, (total.get(c) ?? 0) + sizes[i]!));
  return [...total.values()].filter((n) => n >= minFiles).length;
};

/** Sweep resolutions; take the middle of the widest run of equal group counts inside [min, max]. */
export function sweep(sizes: number[], adj: Adj, min = GROUPS_MIN, max = GROUPS_MAX, start?: number[], minFiles = 1): { membership: number[]; gamma: number | null; plateau: number; counts: number[] } {
  const total = sizes.reduce((a, b) => a + b, 0);
  let weight = 0; for (const row of adj.values()) for (const w of row.values()) weight += w; weight /= 2;
  const density = weight / Math.max(1, (total * (total - 1)) / 2);
  const gammas = Array.from({ length: RESOLUTIONS }, (_, k) => density * 10 ** (-2 + (4 * k) / (RESOLUTIONS - 1)));
  const runs = gammas.map((g) => splitDisconnected(louvainCpm(sizes, adj, g, start), adj));
  const counts = runs.map((m) => countOf(m, sizes, minFiles));
  let best = { from: -1, len: 0 };
  for (let i = 0; i < counts.length;) {
    let j = i; while (j + 1 < counts.length && counts[j + 1] === counts[i]) j++;
    if (counts[i]! >= min && counts[i]! <= max && j - i + 1 > best.len) best = { from: i, len: j - i + 1 };
    i = j + 1;
  }
  if (best.from < 0) {
    // No plateau in range: the run whose count is nearest the range.
    const distance = (c: number) => c < min ? min - c : c > max ? c - max : 0;
    const i = counts.map((c, k) => [distance(c), k] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1])[0]![1];
    return { membership: runs[i]!, gamma: null, plateau: 0, counts };
  }
  const mid = best.from + Math.floor((best.len - 1) / 2);
  return { membership: runs[mid]!, gamma: Number(gammas[mid]!.toPrecision(4)), plateau: best.len, counts };
}

// ---------- naming ----------
/** Top tokens by TF-IDF: frequent in this group's paths and symbols, rare across the other groups. */
export function tfidfNames(groups: string[][], tokensOf: (file: string) => string[], top = 2): string[][] {
  const docs = groups.map((files) => { const tf = new Map<string, number>(); for (const f of files) for (const t of tokensOf(f)) tf.set(t, (tf.get(t) ?? 0) + 1); return tf; });
  const df = new Map<string, number>(); for (const tf of docs) for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  return docs.map((tf) => [...tf].map(([t, n]) => [t, n * Math.log((1 + docs.length) / (1 + (df.get(t) ?? 0)))] as const)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, top).map(([t]) => t));
}

const STOP = new Set(["src", "lib", "index", "init", "main", "test", "tests", "spec", "py", "ts", "tsx", "js", "rs", "mod", "the", "and", "get", "set", "self", "new", "utils", "util"]);
export const pathTokens = (file: string): string[] => file.toLowerCase().replace(/\.[a-z0-9]+$/, "").split(/[^a-z0-9]+/).filter((t) => t.length > 2 && !STOP.has(t) && !/^\d+$/.test(t));

// ---------- the whole pipeline ----------
function unitGraph(units: string[][], links: Link[]): { sizes: number[]; adj: Adj; unitOf: Map<string, number> } {
  const unitOf = new Map<string, number>(); units.forEach((u, i) => u.forEach((f) => unitOf.set(f, i)));
  const adj: Adj = new Map();
  for (const l of links) {
    const a = unitOf.get(l.from), b = unitOf.get(l.to);
    if (a === undefined || b === undefined || a === b) continue;
    addW(adj, a, b, l.weight); addW(adj, b, a, l.weight);
  }
  return { sizes: units.map((u) => u.length), adj, unitOf };
}

export function subsystems(input: SubsystemInput): SubsystemResult {
  const files = [...input.files].sort();
  const foundation = foundationLayer(files, input.links, input.folderOf);
  const core = files.filter((f) => !foundation.includes(f));
  const coreSet = new Set(core);
  const coreLinks = input.links.filter((l) => coreSet.has(l.from) && coreSet.has(l.to));
  const structural = coreLinks.filter((l) => l.kind !== "data");
  const linked = new Set(structural.flatMap((l) => [l.from, l.to]));
  const folderGroups = (): SubsystemResult => {
    const by = new Map<string, string[]>();
    for (const f of core) { const k = input.folderOf(f); if (!by.has(k)) by.set(k, []); by.get(k)!.push(f); }
    return { method: "folders", note: `Folder groups: the graph is too thin to group by (${structural.length} links among ${core.length} files; ${linked.size} files linked).`, foundation, misplaced: [], resolution: { gamma: null, plateau: 0, counts: [] },
      groups: [...by].sort(([a], [b]) => a.localeCompare(b)).map(([folder, members]) => ({ id: folder, name: folder, files: members, folder, agreesWithFolder: true, children: [] })) };
  };
  // Too thin: fewer links than half the files, or under half the files linked at all.
  if (structural.length < core.length * 0.5 || linked.size < core.length * 0.5) return folderGroups();

  const units = collapse(core, coreLinks);
  const { sizes, adj, unitOf } = unitGraph(units, coreLinks);
  // Rescan: start from the previous grouping (units whose files were grouped together start together).
  let start: number[] | undefined;
  if (input.previous?.size) {
    const label = new Map<string, number>();
    start = units.map((u, i) => { const prev = u.map((f) => input.previous!.get(f)).find(Boolean); if (!prev) return 100000 + i; if (!label.has(prev)) label.set(prev, label.size); return label.get(prev)!; });
  }
  // A group must hold at least 3 files (1% on large repos); unlinked files and smaller islands join their folder's group.
  const minFiles = Math.max(3, Math.ceil(core.length * 0.01));
  const top = sweep(sizes, adj, GROUPS_MIN, GROUPS_MAX, start, minFiles);
  const byCommunity = new Map<number, number[]>();
  top.membership.forEach((c, u) => { if (!byCommunity.has(c)) byCommunity.set(c, []); byCommunity.get(c)!.push(u); });
  const communities = [...byCommunity.values()].map((us) => us.flatMap((u) => units[u]!).sort());
  const raw = communities.filter((c) => c.length >= minFiles).sort((a, b) => b.length - a.length || a[0]!.localeCompare(b[0]!));
  const loose = communities.filter((c) => c.length < minFiles).flat().sort();
  {
    // Home group of a folder: where most of its grouped files went. Folders with none get one group of their own.
    const homeOf = new Map<string, number>();
    const tally = new Map<string, Map<number, number>>();
    raw.forEach((g, i) => { for (const f of g) { const k = input.folderOf(f); if (!tally.has(k)) tally.set(k, new Map()); tally.get(k)!.set(i, (tally.get(k)!.get(i) ?? 0) + 1); } });
    for (const [k, m] of tally) homeOf.set(k, [...m].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]![0]);
    const extra = new Map<string, string[]>();
    for (const f of loose) { const k = input.folderOf(f); const home = homeOf.get(k); if (home !== undefined) raw[home]!.push(f); else { if (!extra.has(k)) extra.set(k, []); extra.get(k)!.push(f); } }
    for (const g of raw) g.sort();
    raw.push(...[...extra].sort(([a], [b]) => a.localeCompare(b)).map(([, fs]) => fs.sort()));
    raw.sort((a, b) => b.length - a.length || a[0]!.localeCompare(b[0]!));
  }

  // Children: recurse into groups of more than 25 units, aiming for 2-12 parts.
  const childrenOf = (members: string[]): string[][] => {
    const memberUnits = [...new Set(members.map((f) => unitOf.get(f)!))].sort((a, b) => a - b);
    if (memberUnits.length <= RECURSE_OVER_UNITS) return [];
    const local = new Map(memberUnits.map((u, i) => [u, i]));
    const subAdj: Adj = new Map();
    for (const u of memberUnits) for (const [v, w] of adj.get(u) ?? []) if (local.has(v)) addW(subAdj, local.get(u)!, local.get(v)!, w);
    const sub = sweep(memberUnits.map((u) => sizes[u]!), subAdj, 2, GROUPS_MAX, undefined, 3);
    const parts = new Map<number, string[]>();
    sub.membership.forEach((c, i) => { if (!parts.has(c)) parts.set(c, []); parts.get(c)!.push(...units[memberUnits[i]!]!.filter((f) => members.includes(f))); });
    return parts.size > 1 ? [...parts.values()].map((p) => p.sort()).sort((a, b) => b.length - a.length || a[0]!.localeCompare(b[0]!)) : [];
  };

  // Reconcile with folders: a group and a folder agree when each holds >= 80% of the other.
  const folderFiles = new Map<string, string[]>();
  for (const f of core) { const k = input.folderOf(f); if (!folderFiles.has(k)) folderFiles.set(k, []); folderFiles.get(k)!.push(f); }
  const dominantFolder = (members: string[]) => {
    const by = new Map<string, number>(); for (const f of members) by.set(input.folderOf(f), (by.get(input.folderOf(f)) ?? 0) + 1);
    return [...by].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]!;
  };
  const tokens = tfidfNames(raw, input.tokensOf);
  const used = new Set<string>();
  const groups: Subsystem[] = raw.map((members, i) => {
    const [folder, inFolder] = dominantFolder(members);
    const agrees = inFolder / members.length >= 0.8 && inFolder / (folderFiles.get(folder)?.length ?? 1) >= 0.8;
    let name = agrees ? folder : `${folder}: ${tokens[i]!.join(" ") || "misc"}`;
    while (used.has(name)) name = `${name} ${i + 1}`;
    used.add(name);
    const children = childrenOf(members);
    const childTokens = tfidfNames(children, input.tokensOf, 2);
    return { id: name, name, files: members, folder, agreesWithFolder: agrees, children: children.map((c, k) => ({ name: `${dominantFolder(c)[0]}: ${childTokens[k]!.join(" ") || "misc"}`, files: c })) };
  });
  // A folder's home group is where most of its files went; files elsewhere are flagged, not moved.
  const groupOfFile = new Map<string, string>(); for (const g of groups) for (const f of g.files) groupOfFile.set(f, g.id);
  const misplaced: SubsystemResult["misplaced"] = [];
  for (const [folder, members] of [...folderFiles].sort(([a], [b]) => a.localeCompare(b))) {
    const by = new Map<string, number>(); for (const f of members) by.set(groupOfFile.get(f)!, (by.get(groupOfFile.get(f)!) ?? 0) + 1);
    const home = [...by].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
    for (const f of members) if (groupOfFile.get(f) !== home && members.length >= 3) misplaced.push({ file: f, folder, group: groupOfFile.get(f)! });
  }
  return {
    method: "graph",
    note: `Graph groups: Louvain (CPM) over ${units.length} units from ${core.length} files; ${top.gamma === null ? `no resolution gave ${GROUPS_MIN}-${GROUPS_MAX} groups on a plateau, nearest taken` : `widest plateau ${top.plateau}/${RESOLUTIONS} resolutions`}; ${foundation.length} foundation file(s) pulled out.`,
    foundation, groups, misplaced, resolution: { gamma: top.gamma, plateau: top.plateau, counts: top.counts },
  };
}
