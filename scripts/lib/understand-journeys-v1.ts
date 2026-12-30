// Journeys: from each real way into the code (a declared entry, or a function handed to a package outside
// the repo), one proven path along function-level call edges to the nearest write, or to where the trail
// stops and why. One walk for every language; a language whose evidence cannot support it says so.
import fs from "node:fs";
import path from "node:path";

type Json = Record<string, any>;
export type EntryKind = "declared" | "handoff";
// Tier of the evidence behind an entry: declared (manifest, fn main, test), resolved (the receiving call or attribute
// resolves to an outside package in the index), by_import (TS: not resolved, but handed straight to a binding imported
// from a listed package), attribute_unresolved (Rust: an attribute macro the index did not resolve; crate not named).
export type EntryTier = "declared" | "resolved" | "by_import" | "attribute_unresolved";
export type Entry = {
  kind: EntryKind; tier: EntryTier; reason: string; test: boolean; language: string;
  function: { symbolId: string; name: string; file: string }; file: string; line: number;
  label: string; package?: string; via?: string;
  // A derived entry: a named function handed to an outside package inside a function that an entry reaches
  // (`get(handler)` in a router builder). Where it was registered: the holding function and the handing line.
  registeredIn?: { function: string; symbolId: string; file: string; line: number };
};
export type Step = {
  function: string; symbolId: string; file: string; line: number; tier: string;
  notFollowed: number; abstentions: Record<string, number>;
};
export type Journey = {
  id: string; entry: Entry; steps: Step[];
  end: { kind: "write"; text: string; writes: Array<{ table: string; operations: string[]; line: number }> }
    | { kind: "stop"; text: string; reason: string };
  byFile: Array<{ file: string; steps: number[] }>;
};
export type LanguageSupport = { language: string; status: "supported" | "not_supported"; tier: string; reasons: string[] };
// Whether handoff entries could be proven at all: a handoff needs the receiving call to resolve to an outside
// package, which only happens when the repo's dependencies are installed.
export type HandoffAvailability = { status: "proven" | "dependencies_not_installed"; receivingCalls: number; resolvedOutside: number; reason?: string };
// Functions handed to an outside package inside another function. They are links, not entries; the count of
// those whose enclosing function no entry reaches is how many ways in the rule might be missing.
export type NestedHandoffs = { total: number; holderUnreachable: number; holderUnreachableIncludingTests: number; topUnreachablePackages: Array<[string, number]> };
export type JourneysIndex = {
  schemaVersion: "akasha.journeys.v1"; wording: string; languages: LanguageSupport[];
  handoffs: Record<string, HandoffAvailability>; nestedHandoffs: Record<string, NestedHandoffs>;
  // Writes the walk cannot reach for a reason it can name (prisma.$transaction callbacks when the client is not generated).
  gaps: Record<string, Array<{ code: string; callbacks: number; writes: number; reason: string }>>;
  counts: Record<string, Record<string, number>>; journeys: Journey[];
};
export const DEPENDENCIES_NOT_INSTALLED = "dependencies not installed: handoff entries cannot be proven";

const MAX_HOPS = 8;
const WRITE_OPS = new Set(["create", "update", "delete", "upsert"]);
// Callbacks handed to the language's own standard library (Array#map, Promise#then) run inside the function
// that hands them over; they are followed as part of that function, never treated as a way in.
const BUILTIN_PACKAGES: Record<string, Set<string>> = { typescript: new Set(["typescript"]), rust: new Set(["std", "core", "alloc"]) };
// Rust test attributes: #[test] and test macros (#[tokio::test], #[sqlx::test], #[rstest], #[test_case]).
const isRustTestAttribute = (p: string): boolean => p === "test" || p.endsWith("::test") || ["rstest", "test_case", "test_log::test", "rstest::rstest"].includes(p);
// A test is a callback registered with test()/it() or a modifier of them (test.only); hooks and describe blocks are not tests.
const TEST_RECEIVERS = new Set(["test", "it"]);
const TEST_MODIFIERS = new Set(["only", "skip", "fixme", "fail", "slow", "concurrent", "todo", "each"]);
const isTestRegistration = (receiver: Json): boolean => TEST_RECEIVERS.has(String(receiver?.text))
  || (TEST_RECEIVERS.has(String(receiver?.rootIdentifier)) && TEST_MODIFIERS.has(String(receiver?.text)));

function readNd(file: string, each: (row: Json) => void): void {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, "utf8");
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf("\n", start); if (end < 0) end = text.length;
    const line = text.slice(start, end).trim(); start = end + 1;
    if (line) each(JSON.parse(line));
  }
}
const readJson = (file: string): Json | null => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// What each language's evidence on disk can support. Every missing piece is named, nothing is approximated.
export function languageSupport(runRoot: string): LanguageSupport[] {
  const summary = readJson(path.join(runRoot, "calls", "v1", "calls_summary.json")) || {};
  const out: LanguageSupport[] = [];
  const subRoot = path.join(runRoot, "language-substrate");
  const langs = fs.existsSync(subRoot) ? fs.readdirSync(subRoot).filter((l) => ["typescript", "python", "rust"].includes(l)).sort() : [];
  for (const language of langs) {
    const tierCounts = Object.keys(summary.byTier || {});
    const tier = tierCounts.find((t) => t.startsWith(language === "typescript" ? "scip_typescript" : language === "python" ? "scip_python" : "scip_rust"))
      ?? tierCounts.find((t) => t.startsWith(language === "typescript" ? "typescript" : language)) ?? "none";
    const reasons: string[] = [];
    if (tier === "none") reasons.push(`no ${language} call edges in this scan`);
    else if (!tier.startsWith("scip_")) reasons.push(`call edges are ${tier} (syntax tier); a journey needs SCIP-proven function-level calls`);
    if (!fs.existsSync(path.join(subRoot, language, "base", "v1", "language_entry_evidence.ndjson"))) {
      reasons.push(language === "rust"
        ? "this scan's Rust syntax pass emitted no entry evidence (scanned before the tree-sitter parser); rescan"
        : language === "python"
        ? "the Python provider does not emit entry evidence yet, so no decorator or handed-over function is recorded"
        : "this scan's syntax pass emitted no entry evidence (scanned before journeys existed); rescan");
    }
    if (language === "python") reasons.push("write rays carry no containing Python function: the render pack joins only TypeScript and Rust adapters to functions");
    out.push({ language, status: reasons.length ? "not_supported" : "supported", tier, reasons });
  }
  return out;
}

type Out = { to: string; count: number; line: number; via: string };

export function buildJourneys(runRoot: string): JourneysIndex {
  const languages = languageSupport(runRoot);
  const supported = new Set(languages.filter((l) => l.status === "supported").map((l) => l.language));
  const calls = path.join(runRoot, "calls", "v1");
  const names = new Map<string, { name: string; file: string }>();
  const out = new Map<string, Out[]>();
  const addOut = (from: string, o: Out) => { const list = out.get(from) ?? out.set(from, []).get(from)!; const same = list.find((x) => x.to === o.to && x.via === o.via); if (same) { same.count += o.count; same.line = Math.min(same.line, o.line); } else list.push(o); };
  const provenCallees = new Set<string>();
  readNd(path.join(calls, "calls_edges.ndjson"), (e) => {
    if (!supported.has(String(e.language))) return;
    names.set(e.caller.symbolId, { name: e.caller.name, file: e.caller.file });
    names.set(e.callee.symbolId, { name: e.callee.name, file: e.callee.file });
    provenCallees.add(e.callee.symbolId);
    addOut(e.caller.symbolId, { to: e.callee.symbolId, count: Number(e.callCount || 1), line: Number(e.callSites?.[0]?.startLine || 0), via: "proven call" });
  });
  const abstentions = new Map<string, Record<string, number>>();
  readNd(path.join(calls, "calls_abstains.ndjson"), (a) => {
    if (!supported.has(String(a.language))) return;
    if (a.caller?.symbolId) { const m = abstentions.get(a.caller.symbolId) ?? abstentions.set(a.caller.symbolId, {}).get(a.caller.symbolId)!; m[a.reason] = (m[a.reason] || 0) + 1; return; }
    if (a.resolvedCallee && a.callSite?.file) {
      const mod = `module:${a.callSite.file}`;
      names.set(mod, { name: `module ${a.callSite.file}`, file: a.callSite.file });
      names.set(a.resolvedCallee.symbolId, { name: a.resolvedCallee.name, file: a.resolvedCallee.file });
      addOut(mod, { to: a.resolvedCallee.symbolId, count: 1, line: Number(a.callSite.startLine || 0), via: "proven call" });
    }
  });

  // Entries and links from the resolved entry evidence.
  const entries = new Map<string, Entry>();
  const counts: JourneysIndex["counts"] = {};
  const bump = (lang: string, key: string) => { const m = counts[lang] ?? (counts[lang] = {}); m[key] = (m[key] || 0) + 1; };
  const receiving: Record<string, { calls: number; outside: number }> = {};
  const nested: Array<{ language: string; holder: string; pkg: string }> = [];
  const transactionCallbacks = new Set<string>(); // TS: functions handed to an unresolved prisma.$transaction
  // Entry rule (R4, chosen on labelled receivers across documenso, rustical, vaultwarden and axum_admin):
  // a function handed straight to an outside package is a way in unless the package hands back a value the repo
  // keeps (the call's result is bound to a name: forwardRef, Lazy::new), the function is handed over somewhere
  // else too, or the repo already reaches it through its trait or interface (#[instrument] on a store method).
  // A proven caller rules out an argument handoff but not a decorator (a route handler other handlers also call).
  const handedCount = new Map<string, number>();
  readNd(path.join(calls, "calls_entry_evidence.ndjson"), (ev) => {
    if ((ev.evidenceKind === "argument" || ev.evidenceKind === "decorator") && ev.function?.symbolId) handedCount.set(ev.function.symbolId, (handedCount.get(ev.function.symbolId) || 0) + 1);
  });
  const notAnEntry = (ev: Json, fn: Json): string | null => ev.receiver?.resultBound ? "resultBound"
    : (handedCount.get(fn.symbolId) || 0) > 1 ? "handedElsewhere"
    : ev.reachedThroughTrait ? "reachedThroughTrait"
    : ev.evidenceKind !== "decorator" && provenCallees.has(fn.symbolId) ? "provenCaller" : null;
  // Named functions handed over inside a function: a derived entry once that function is reachable from an entry.
  const derived: Array<{ ev: Json; fn: Json; pkg: string; tier: EntryTier; language: string }> = [];
  const link = (holder: Json, fn: Json, line: number, via: string) => {
    names.set(holder.symbolId, { name: holder.name, file: holder.file });
    addOut(holder.symbolId, { to: fn.symbolId, count: 1, line, via });
  };
  readNd(path.join(calls, "calls_entry_evidence.ndjson"), (ev) => {
    const language = String(ev.language);
    if (!supported.has(language)) return;
    const fn = ev.function; if (!fn?.symbolId) return;
    const receiverResolves = ev.evidenceKind === "argument" || (ev.evidenceKind === "decorator" && !ev.builtinTest);
    if (receiverResolves) {
      const r = receiving[language] ?? (receiving[language] = { calls: 0, outside: 0 });
      r.calls += 1;
      if (ev.receiver?.state === "external" && !BUILTIN_PACKAGES[language]?.has(String(ev.receiver.package))) r.outside += 1;
    }
    names.set(fn.symbolId, { name: fn.name, file: fn.file });
    let entry: Entry | null = null;
    const at = { language, function: fn, file: String(ev.file), line: Number(ev.line || 0) };
    const state = String(ev.receiver?.state || "");
    if (ev.evidenceKind === "manifest") {
      entry = { kind: "declared", tier: "declared", reason: String(ev.reason), test: false, ...at, label: `declared entry (${ev.manifest} ${ev.manifestKey})` };
    } else if (ev.evidenceKind === "declared") {
      entry = { kind: "declared", tier: "declared", reason: String(ev.reason || "declared"), test: false, ...at, label: `declared entry (fn main, ${ev.reason})` };
    } else if ((ev.evidenceKind === "argument" && ev.testFile && isTestRegistration(ev.receiver)) || (language === "rust" && ev.evidenceKind === "decorator" && (ev.builtinTest || isRustTestAttribute(String(ev.attributePath || ""))))) {
      entry = { kind: "declared", tier: "declared", reason: "test", test: true, ...at, label: language === "rust" ? `declared entry (test, #[${ev.attributePath}])` : "declared entry (test)" };
    } else if (state === "external") {
      // `prisma generate` writes the client as package `prisma-client-<hash>`; name it for a reader.
      const pkg = /^prisma-client-[0-9a-f]{16,}$/.test(String(ev.receiver.package)) ? "@prisma/client (generated)" : String(ev.receiver.package);
      if (BUILTIN_PACKAGES[language]?.has(pkg)) { if (ev.holder?.symbolId) link(ev.holder, fn, Number(ev.line || 0), `callback passed to ${ev.receiver.text}`); return; }
      // Handed over inside a function (useMemo(fn), match().with(fn), get(handler) in a router builder): a labelled
      // link from that function. A named function handed over there may become a derived entry (below).
      if (ev.holder?.symbolId) {
        link(ev.holder, fn, Number(ev.line || 0), `handed to ${pkg} (${ev.receiver.text})`); bump(language, "handoffInsideFunction"); nested.push({ language, holder: ev.holder.symbolId, pkg });
        if (ev.functionShape === "reference" && !ev.testFile && !ev.receiver?.resultBound && !provenCallees.has(fn.symbolId)) derived.push({ ev, fn, pkg, tier: "resolved", language });
        return;
      }
      // Handed over at module scope (or by a decorator / attribute) nothing in the repo runs first: the way in.
      const why = notAnEntry(ev, fn); if (why) { bump(language, why === "provenCaller" ? "handoffWithProvenCaller" : `handoffNotEntry.${why}`); return; }
      entry = { kind: "handoff", tier: "resolved", reason: ev.evidenceKind, test: Boolean(ev.testFile), ...at, package: pkg, via: String(ev.receiver.text), label: ev.attributePath ? `handed to ${pkg} (#[${ev.attributePath}])` : `handed to ${pkg}` };
    } else if (language === "typescript" && state !== "repo" && state !== "repo_unindexed" && ev.imported?.listed && !ev.imported.workspace) {
      // Lower tier: the receiver did not resolve, but it is a binding imported straight from a package that a
      // package.json lists and that is not one of the repo's own. Chains (`app.get(fn)`) never qualify.
      const pkg = String(ev.imported.package);
      if (String(ev.receiver?.text) === "$transaction") transactionCallbacks.add(fn.symbolId);
      if (ev.holder?.symbolId) {
        link(ev.holder, fn, Number(ev.line || 0), `handed to ${pkg} (by import, not resolved) (${ev.receiver.text})`); bump(language, "handoffInsideFunction.byImport"); nested.push({ language, holder: ev.holder.symbolId, pkg: `${pkg} (by import)` });
        if (ev.functionShape === "reference" && !ev.testFile && !ev.receiver?.resultBound && !provenCallees.has(fn.symbolId)) derived.push({ ev, fn, pkg, tier: "by_import", language });
        return;
      }
      const why = notAnEntry(ev, fn); if (why) { bump(language, why === "provenCaller" ? "handoffWithProvenCaller" : `handoffNotEntry.${why}`); return; }
      entry = { kind: "handoff", tier: "by_import", reason: ev.evidenceKind, test: Boolean(ev.testFile), ...at, package: pkg, via: String(ev.receiver.text), label: `handed to ${pkg} (by import, not resolved)` };
    } else if (language === "rust" && ev.evidenceKind === "decorator" && state !== "repo" && state !== "repo_unindexed") {
      // An attribute macro the index did not resolve: kept with its own path and a lower tier. The crate is never guessed.
      const why = notAnEntry(ev, fn); if (why) { bump(language, `handoffNotEntry.${why}`); return; }
      entry = { kind: "handoff", tier: "attribute_unresolved", reason: "decorator", test: Boolean(ev.testFile), ...at, via: String(ev.attributePath), label: `handed to #[${ev.attributePath}] (attribute, crate not resolved)` };
    } else {
      if (language === "typescript" && String(ev.receiver?.text) === "$transaction" && state !== "external") transactionCallbacks.add(fn.symbolId);
      bump(language, state === "repo" || state === "repo_unindexed" ? "receiverInRepo" : "receiverUnresolved");
      return;
    }
    const key = `${entry.kind}|${fn.symbolId}`;
    if (!entries.has(key)) entries.set(key, entry);
  });
  // A function that is a declared entry (fn main under #[tokio::main]) is not also a handoff entry.
  for (const [key, e] of [...entries]) if (e.kind === "handoff" && entries.has(`declared|${e.function.symbolId}`)) entries.delete(key);
  // Derived entries: the holding function is reachable from a non-test entry over proven calls and handoff links.
  const reachFrom = (starts: string[]) => {
    const seen = new Set(starts); const queue = [...starts];
    while (queue.length) for (const o of out.get(queue.shift()!) || []) if (!seen.has(o.to)) { seen.add(o.to); queue.push(o.to); }
    return seen;
  };
  const fromEntries = reachFrom([...entries.values()].filter((e) => !e.test).map((e) => e.function.symbolId));
  for (const d of derived) {
    const { ev, fn, pkg, tier, language } = d;
    if (!fromEntries.has(ev.holder.symbolId) || entries.has(`handoff|${fn.symbolId}`) || entries.has(`declared|${fn.symbolId}`)) continue;
    const via = String(ev.receiver.text);
    entries.set(`handoff|${fn.symbolId}`, { kind: "handoff", tier, reason: "registered", test: false, language, function: fn, file: String(ev.file), line: Number(ev.line || 0), package: pkg, via,
      label: `handed to ${pkg}${tier === "by_import" ? " (by import, not resolved)" : ""} (${via}) in ${ev.holder.name}`,
      registeredIn: { function: String(ev.holder.name), symbolId: String(ev.holder.symbolId), file: String(ev.file), line: Number(ev.line || 0) } });
    bump(language, "derivedEntries");
  }

  // Writes, by the function that contains them.
  const tableName = new Map<string, string>();
  readNd(path.join(runRoot, "render-pack", "v1", "render_data_stars.ndjson"), (s) => tableName.set(String(s.data_object_id), String(s.label || s.qualified_name || s.data_object_id)));
  const rayInfo = new Map<string, { op: string; table: string }>();
  readNd(path.join(runRoot, "render-pack", "v1", "render_data_rays.ndjson"), (r) => {
    const op = String(r.operation_kind || "");
    if (WRITE_OPS.has(op)) rayInfo.set(String(r.ray_id), { op, table: tableName.get(String(r.to_data_object_id)) ?? String(r.to_qualified_name || r.to_data_object_id) });
  });
  const writes = new Map<string, Array<{ table: string; op: string; line: number }>>();
  readNd(path.join(runRoot, "render-pack", "v1", "data_ray_code_contexts.ndjson"), (c) => {
    const ray = rayInfo.get(String(c.dataRayId)); if (!ray || !c.enclosingSymbolId) return;
    (writes.get(c.enclosingSymbolId) ?? writes.set(c.enclosingSymbolId, []).get(c.enclosingSymbolId)!).push({ table: ray.table, op: ray.op, line: Number(c.sourceLocation?.startLine || 0) });
  });

  const order = (list: Out[]) => [...list].sort((a, b) => b.count - a.count || a.line - b.line || cmp(a.to, b.to) || cmp(a.via, b.via));
  const nameOf = (id: string) => names.get(id) ?? { name: id, file: "" };
  const journeys: Journey[] = [];
  const sortedEntries = Array.from(entries.values()).sort((a, b) => cmp(a.file, b.file) || a.line - b.line || cmp(a.function.symbolId, b.function.symbolId) || cmp(a.kind, b.kind));
  for (const entry of sortedEntries) {
    const start = entry.function.symbolId;
    // Shortest proven path to the nearest function that writes. BFS in call-count-then-path order.
    const parent = new Map<string, { from: string; via: Out } | null>([[start, null]]);
    const queue = [start]; let target: string | null = null;
    while (queue.length) {
      const id = queue.shift()!;
      if (writes.has(id)) { target = id; break; }
      for (const o of order(out.get(id) || [])) if (!parent.has(o.to)) { parent.set(o.to, { from: id, via: o }); queue.push(o.to); }
    }
    let pathIds: Array<{ id: string; via: Out | null }> = [];
    let end: Journey["end"];
    if (target) {
      for (let id: string | null = target; id; ) { const p = parent.get(id)!; pathIds.unshift({ id, via: p ? p.via : null }); id = p ? p.from : null; }
      const byTable = new Map<string, { ops: Set<string>; line: number }>();
      for (const w of [...writes.get(target)!].sort((a, b) => a.line - b.line || cmp(a.table, b.table))) {
        const t = byTable.get(w.table) ?? byTable.set(w.table, { ops: new Set(), line: w.line }).get(w.table)!; t.ops.add(w.op);
      }
      const list = Array.from(byTable.entries()).map(([table, v]) => ({ table, operations: Array.from(v.ops).sort(), line: v.line }));
      end = { kind: "write", text: `writes ${list[0].table} (${list[0].operations.join(", ")})${list.length > 1 ? ` and ${list.length - 1} more table${list.length > 2 ? "s" : ""}` : ""}`, writes: list };
    } else {
      // No write reachable: follow the highest-count proven edge to a leaf, at most 8 hops, no revisits.
      const seen = new Set([start]); pathIds = [{ id: start, via: null }];
      let reason = "no proven calls out of this function";
      for (let hop = 0; ; hop += 1) {
        const cur = pathIds[pathIds.length - 1].id;
        const next = order(out.get(cur) || []).find((o) => !seen.has(o.to));
        if (!next) { if ((out.get(cur) || []).length) reason = "every proven call from here was already on this path"; break; }
        if (hop === MAX_HOPS) { reason = `stopped after ${MAX_HOPS} hops`; break; }
        seen.add(next.to); pathIds.push({ id: next.to, via: next });
      }
      const last = pathIds[pathIds.length - 1].id;
      const ab = Object.entries(abstentions.get(last) || {}).sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]));
      if (ab.length && reason !== `stopped after ${MAX_HOPS} hops`) reason = `${ab[0][1]} call${ab[0][1] === 1 ? "" : "s"} here abstained: ${ab[0][0]}`;
      end = { kind: "stop", text: "trail stops here", reason };
    }
    const steps: Step[] = pathIds.map(({ id, via }, i) => {
      const followed = pathIds[i + 1]?.id;
      const outs = new Set((out.get(id) || []).map((o) => o.to));
      const n = nameOf(id);
      return {
        function: n.name, symbolId: id, file: n.file || entry.file,
        line: via ? via.line : entry.line,
        tier: i === 0 ? entry.label : via!.via,
        notFollowed: outs.size - (followed && outs.has(followed) ? 1 : 0),
        abstentions: Object.fromEntries(Object.entries(abstentions.get(id) || {}).sort((a, b) => cmp(a[0], b[0]))),
      };
    });
    const byFile: Journey["byFile"] = [];
    steps.forEach((s, i) => { const last = byFile[byFile.length - 1]; if (last && last.file === s.file) last.steps.push(i); else byFile.push({ file: s.file, steps: [i] }); });
    journeys.push({ id: `${entry.kind}:${start}`, entry, steps, end, byFile });
    // Counts are for non-test journeys; tests are counted apart under "tests.".
    const pre = entry.test ? "tests." : "";
    bump(entry.language, entry.test ? "tests.entries" : `${entry.kind}Entries`);
    if (!entry.test) bump(entry.language, `entries.${entry.kind}.${entry.tier}`);
    bump(entry.language, `${pre}${end.kind === "write" ? "endInWrite" : "endInStop"}`);
    if (end.kind === "stop") bump(entry.language, `${pre}stop: ${end.reason.replace(/^\d+ calls? here abstained: /, "abstained: ")}`);
  }
  for (const m of Object.values(counts)) for (const k of Object.keys(m).sort()) { const v = m[k]; delete m[k]; m[k] = v; }

  const handoffs: JourneysIndex["handoffs"] = {};
  for (const language of [...supported].sort()) {
    const r = receiving[language] ?? { calls: 0, outside: 0 };
    handoffs[language] = r.calls > 0 && r.outside === 0
      // Rust: rust-analyzer can also fail to load fetched crates (observed on vaultwarden), so the cause is not claimed.
      ? { status: "dependencies_not_installed", receivingCalls: r.calls, resolvedOutside: 0, reason: language === "rust" ? `${DEPENDENCIES_NOT_INSTALLED} (no outside crate resolved: dependencies not fetched, or rust-analyzer did not load them)` : DEPENDENCIES_NOT_INSTALLED }
      : { status: "proven", receivingCalls: r.calls, resolvedOutside: r.outside };
  }
  // Everything any entry reaches, over the same links the walk follows (non-test entries, then with tests).
  const reached = reachFrom(sortedEntries.filter((e) => !e.test).map((e) => e.function.symbolId));
  const reachedWithTests = reachFrom(sortedEntries.map((e) => e.function.symbolId));
  const nestedHandoffs: JourneysIndex["nestedHandoffs"] = {};
  for (const language of [...supported].sort()) {
    const mine = nested.filter((n) => n.language === language);
    const unreachable = mine.filter((n) => !reached.has(n.holder));
    const byPkg = new Map<string, number>(); for (const n of unreachable) byPkg.set(n.pkg, (byPkg.get(n.pkg) || 0) + 1);
    nestedHandoffs[language] = {
      total: mine.length, holderUnreachable: unreachable.length,
      holderUnreachableIncludingTests: mine.filter((n) => !reachedWithTests.has(n.holder)).length,
      topUnreachablePackages: [...byPkg.entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0])).slice(0, 5),
    };
  }
  const gaps: JourneysIndex["gaps"] = {};
  const txWrites = [...transactionCallbacks].filter((id) => writes.has(id));
  if (txWrites.length) gaps.typescript = [{ code: "PRISMA_CLIENT_NOT_GENERATED", callbacks: txWrites.length, writes: txWrites.reduce((n, id) => n + writes.get(id)!.length, 0),
    reason: "writes inside prisma.$transaction(...) callbacks are not reached: $transaction does not resolve because the Prisma client is not generated (or dependencies are not installed). Akasha does not run install or generate commands" }];
  return { schemaVersion: "akasha.journeys.v1", wording: "Each journey is one proven path from a real way into the code, not the flow.", languages, handoffs, nestedHandoffs, gaps, counts, journeys };
}

export function writeJourneys(runRoot: string): JourneysIndex {
  const index = buildJourneys(runRoot);
  const dir = path.join(runRoot, "understand", "v1");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "journeys.json"), `${JSON.stringify(index, null, 1)}\n`);
  return index;
}

export function readJourneys(runRoot: string): JourneysIndex | null {
  return readJson(path.join(runRoot, "understand", "v1", "journeys.json")) as JourneysIndex | null;
}

// Filter for surfaces: tests hidden unless asked for; the by_import tier hidden unless asked for by name
// (on documenso 123 of its 125 entries were react forwardRef); --from matches a file path or function name.
export const HIDDEN_TIERS: readonly EntryTier[] = ["by_import"];
export function selectJourneys(index: JourneysIndex, opts: { from?: string | null; kind?: string | null; tier?: string | null }): Journey[] {
  const kind = opts.kind || null;
  return index.journeys.filter((j) => {
    if (opts.tier) { if (j.entry.tier !== opts.tier) return false; }
    else if (HIDDEN_TIERS.includes(j.entry.tier)) return false;
    if (kind === "test") { if (!j.entry.test) return false; }
    else if (j.entry.test) return false;
    if (kind && kind !== "test" && j.entry.kind !== kind) return false;
    if (opts.from) {
      const f = opts.from.replace(/\\/g, "/");
      if (!(j.entry.file === f || j.entry.file.endsWith(`/${f}`) || j.entry.function.name === f || j.steps[0].function === f)) return false;
    }
    return true;
  });
}

export const JOURNEYS_PAGE_SIZE = 20;
const endingOf = (j: Journey) => (j.end.kind === "write" ? "write" : `stop: ${j.end.reason.replace(/^\d+ calls? here abstained: /, "abstained: ")}`);
const sourceOf = (j: Journey) => (j.entry.tier === "by_import" ? `${j.entry.package} (by import, not resolved)` : j.entry.tier === "attribute_unresolved" ? `#[${j.entry.via}] (attribute, crate not resolved)` : j.entry.kind === "handoff" ? String(j.entry.package) : j.entry.test ? "test" : `declared (${j.entry.reason})`);

// The one response every surface (CLI, API, MCP) returns. By default a summary and the first 20 journeys in
// stable order; the full list only with `all`, or a page at a time. No journeys is a typed reason, never [].
export function journeysResponse(index: JourneysIndex, opts: { from?: string | null; kind?: string | null; tier?: string | null; all?: boolean; page?: number | null }): Json {
  const selected = selectJourneys(index, opts);
  const notices: Json[] = [];
  for (const l of index.languages) if (l.status !== "supported") notices.push({ code: "JOURNEYS_LANGUAGE_NOT_SUPPORTED", language: l.language, reason: l.reasons.join("; ") });
  for (const [language, h] of Object.entries(index.handoffs || {})) if (h.status === "dependencies_not_installed")
    notices.push({ code: "DEPENDENCIES_NOT_INSTALLED", language, reason: h.reason, detail: `0 of ${h.receivingCalls} calls receiving a function resolved to an outside package; install the repo's dependencies and rescan` });
  for (const [language, list] of Object.entries(index.gaps || {})) for (const g of list)
    notices.push({ code: g.code, language, reason: g.reason, detail: `${g.writes} write${g.writes === 1 ? "" : "s"} in ${g.callbacks} callback${g.callbacks === 1 ? "" : "s"}` });
  const bySource: Record<string, { entries: number; write: number; stop: number }> = {};
  const byEnding: Record<string, number> = {};
  for (const j of selected) {
    const s = bySource[sourceOf(j)] ?? (bySource[sourceOf(j)] = { entries: 0, write: 0, stop: 0 });
    s.entries += 1; s[j.end.kind] += 1;
    byEnding[endingOf(j)] = (byEnding[endingOf(j)] || 0) + 1;
  }
  const sortObj = <T>(o: Record<string, T>, by: (v: T) => number) => Object.fromEntries(Object.entries(o).sort((a, b) => by(b[1]) - by(a[1]) || cmp(a[0], b[0])));
  const pages = Math.max(1, Math.ceil(selected.length / JOURNEYS_PAGE_SIZE));
  const page = opts.all ? null : Math.min(Math.max(1, Math.floor(Number(opts.page || 1))), pages);
  const items = opts.all ? selected : selected.slice((page! - 1) * JOURNEYS_PAGE_SIZE, page! * JOURNEYS_PAGE_SIZE);
  const summary = {
    wording: index.wording, total: selected.length, hiddenTests: opts.kind === "test" ? 0 : index.journeys.filter((j) => j.entry.test).length,
    hiddenByImport: opts.tier ? 0 : index.journeys.filter((j) => j.entry.tier === "by_import" && (opts.kind === "test") === j.entry.test).length,
    byReceivingPackage: sortObj(bySource, (v) => v.entries), byEnding: sortObj(byEnding, (v) => v),
    nestedHandoffs: index.nestedHandoffs, page: page ? { page, pages, pageSize: JOURNEYS_PAGE_SIZE, next: page < pages ? page + 1 : null } : { all: true },
  };
  if (!selected.length) {
    const deps = notices.find((n) => n.code === "DEPENDENCIES_NOT_INSTALLED");
    const unsupported = index.languages.length > 0 && index.languages.every((l) => l.status !== "supported");
    const handoffAsked = !opts.kind || opts.kind === "handoff";
    const code = deps && handoffAsked ? "DEPENDENCIES_NOT_INSTALLED" : unsupported ? "JOURNEYS_LANGUAGE_NOT_SUPPORTED" : "JOURNEYS_NONE_FOUND";
    const reason = code === "DEPENDENCIES_NOT_INSTALLED" ? DEPENDENCIES_NOT_INSTALLED
      : code === "JOURNEYS_LANGUAGE_NOT_SUPPORTED" ? notices.map((n) => `${n.language}: ${n.reason}`).join(" | ")
      : "no declared or handoff entry matched";
    return { status: "NO_JOURNEYS", code, reason, notices, summary, items: [] };
  }
  return { status: "READY", notices, summary, items };
}

export function journeyText(j: Journey): string {
  const lines = [`one proven path from ${j.entry.function.name} (${j.entry.label}) @${j.entry.file}:${j.entry.line}`];
  j.steps.forEach((s, i) => {
    const extra = [s.notFollowed ? `${s.notFollowed} proven call${s.notFollowed === 1 ? "" : "s"} not followed` : "", Object.keys(s.abstentions).length ? `abstained: ${Object.entries(s.abstentions).map(([k, v]) => `${v} ${k}`).join(", ")}` : ""].filter(Boolean).join("; ");
    lines.push(`  ${i + 1}. ${s.function}  ${s.file}:${s.line}  [${s.tier}]${extra ? `  (${extra})` : ""}`);
  });
  lines.push(j.end.kind === "write" ? `  → ${j.end.text}` : `  → ${j.end.text}: ${j.end.reason}`);
  return lines.join("\n");
}
