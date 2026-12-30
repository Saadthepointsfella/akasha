// explore: functions (never fields or parameters) as verbatim, line-numbered source read from disk now; whatever the
// question names is always there; call links, callers and unresolved calls each at their own tier; a hard size cap that
// says what was cut. The default MCP surface: five small tools with explore loaded up front.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDefaultAgentTools, createSessionAgentTools, DEFAULT_MCP_INSTRUCTIONS, DEFAULT_SURFACE, handleRepoAgentMcpRequest } from "./akasha-repo-agent-mcp-v0";
import { ask } from "./lib/understand-ask-v1";
import { EXPLORE_MAX_CHARS, explore, exploreBudget, isTestFile, namedIn, rankUnits } from "./lib/understand-explore-v1";
import { buildFunctionTable, readFunctionTable, writeFunctionTable } from "./lib/understand-functions-v1";
import type { Graph } from "./lib/understand-v1";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-explore-"));
const repo = path.join(tmp, "repo"), run = path.join(tmp, "run");
const write = (rel: string, text: string): void => { const f = path.join(repo, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const nd = (rel: string, rows: unknown[]): void => { const f = path.join(run, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, rows.map((r) => `${JSON.stringify(r)}\n`).join("")); };

write("src/billing/invoice.ts", `import { retryCharge } from "./retry";

export interface InvoiceOptions {
  retryLimit: number;
}

export function settleInvoice(options: InvoiceOptions) {
  const outcome = retryCharge(options.retryLimit);
  plugin.notify(outcome);
  return outcome;
}
`);
write("src/billing/retry.ts", `// Waits longer after every failed charge.
export function retryCharge(retryLimit: number) {
  let attempt = 0;
  while (attempt < retryLimit) attempt += 1;
  return recordAttempt(attempt);
}

function recordAttempt(attempt: number) {
  return { attempt };
}
`);
write("src/jobs/nightly.ts", `import { settleInvoice } from "../billing/invoice";

export const nightlyRoute = procedure
  .input(schema)
  .mutation(async ({ input }) => {
    return settleInvoice(input);
  });

export function notify(message: string) {
  return message;
}
`);
write("src/billing/retry.test.ts", `import { retryCharge } from "./retry";
export function checksRetryCharge() {
  return retryCharge(3);
}
`);
const symbol = (id: string, file: string, name: string, kind: string, startLine: number, endLine: number, extra = {}) => ({ symbolId: id, path: file, symbolName: name, symbolKind: kind, sourceLocation: { startLine, startColumn: 1, endLine, endColumn: 2 }, ...extra });
const I = "src/billing/invoice.ts", R = "src/billing/retry.ts", N = "src/jobs/nightly.ts", T = "src/billing/retry.test.ts";
const base = "language-substrate/typescript/merged/v1/";
nd(`${base}language_files.ndjson`, [I, R, N, T].map((p) => ({ fileId: p, path: p, language: "typescript" })));
nd(`${base}language_symbols.ndjson`, [
  symbol("opt", I, "InvoiceOptions", "interface", 3, 5), symbol("field", I, "retryLimit", "class_or_member", 4, 4), symbol("settle", I, "settleInvoice", "function", 7, 11),
  symbol("param", I, "options", "local", 7, 7), symbol("retry", R, "retryCharge", "function", 2, 6), symbol("limit", R, "retryLimit", "local", 2, 2), symbol("record", R, "recordAttempt", "function", 8, 10),
  symbol("cb", N, "<anonymous:mutation@5:13>", "arrow_function", 5, 7, { anonymous: true }), symbol("notify", N, "notify", "function", 9, 11), symbol("test", T, "checksRetryCharge", "function", 2, 4),
]);
// The second id for the same function, as Rust's semantic layer writes it.
nd("language-substrate/typescript/scip-overlay/v1/language_symbols.ndjson", [symbol("retry-semantic", R, "retryCharge", "function", 2, 6)]);
const call = (from: [string, string, string], to: [string, string, string], line: number, tier = "scip_typescript") => ({ tier, caller: { symbolId: from[0], name: from[1], file: from[2] }, callee: { symbolId: to[0], name: to[1], file: to[2] }, callCount: 1, callSites: [{ file: from[2], startLine: line }] });
nd("calls/v1/calls_edges.ndjson", [
  call(["settle", "settleInvoice", I], ["retry-semantic", "retryCharge", R], 8), call(["retry", "retryCharge", R], ["record", "recordAttempt", R], 5, "rust_semantic_partial"),
  call(["cb", "<anonymous:mutation@5:13>", N], ["settle", "settleInvoice", I], 6, "typescript_base"), call(["test", "checksRetryCharge", T], ["retry", "retryCharge", R], 3),
]);
const gap = (from: [string, string, string], calleeText: string, startLine: number, reason: string) => ({ reason, calleeText, caller: { symbolId: from[0], name: from[1], file: from[2] }, callSite: { file: from[2], startLine } });
nd("calls/v1/calls_abstains.ndjson", [gap(["settle", "settleInvoice", I], "plugin.notify", 9, "unresolved_dynamic_dispatch"), gap(["settle", "settleInvoice", I], "console.log", 9, "external_callee"), gap(["notify", "notify", N], "hidden.elsewhere", 10, "unresolved_dynamic_dispatch")]);

const table = buildFunctionTable(run, repo);
const unit = (name: string) => table.units.find((u) => u.name === name);

// ---------- 1. functions, not files; fields and parameters never take a slot ----------
assert.equal(table.units.filter((u) => u.name === "retryCharge").length, 1, "two ids for one function are one function");
assert.equal(unit("retryLimit"), undefined, "a field or parameter is not a unit");
assert.deepEqual([unit("nightlyRoute")?.line, unit("nightlyRoute")?.endLine], [3, 7], "an unnamed top-level callback is known by the constant it is assigned to");
const plain = explore(table, repo, "how are failed charges retried?");
assert.equal(plain.shown[0]?.name, "retryCharge");
assert.ok(!plain.shown.some((s) => ["retryLimit", "options", "InvoiceOptions"].includes(s.name)), "no field, parameter or type in a source slot");
assert.ok(!plain.shown.some((s) => isTestFile(s.file)), "tests are skipped");
assert.ok(explore(table, repo, "which test covers retryCharge?").shown.some((s) => s.file === T), "tests appear when the question asks for them");
assert.deepEqual(namedIn("what breaks if `notify` or settleInvoice() in src/billing/retry.ts changes?"), { symbols: [{ name: "notify", container: null }, { name: "settleInvoice", container: null }], files: [R] });
assert.ok(explore(table, repo, "how are failed charges retried, and what does `notify` do?").shown.some((s) => s.name === "notify"), "a named function is always included");
assert.ok(explore(table, repo, "what is InvoiceOptions?").shown.some((s) => s.name === "InvoiceOptions"), "a type is shown when it is named");
assert.match(explore(table, repo, "where is chargeBackHandler?").text, /not indexed as a function, class or type: chargeBackHandler/);

// ---------- 2. verbatim source, read now; a changed file says so and never shows old line numbers ----------
const lines = fs.readFileSync(path.join(repo, R), "utf8").split("\n");
for (let n = 2; n <= 6; n++) assert.ok(plain.text.includes(`${n}\t${lines[n - 1]}`), `line ${n} verbatim`);
assert.deepEqual(plain.changedFiles, []);
write(R, `// a new first line\n// and a second\n${lines.join("\n").replace("attempt += 1", "attempt += 2")}`);
const moved = explore(table, repo, "retryCharge");
assert.deepEqual(moved.changedFiles, [R]);
assert.match(moved.text, /Changed since the scan: src\/billing\/retry\.ts/);
assert.ok(moved.text.includes("4\texport function retryCharge(retryLimit: number) {"), "the current line number, not the scanned one");
assert.ok(moved.text.includes("attempt += 2") && !moved.text.includes("2\texport function retryCharge"));
write(R, "export const nothing = 1;\n");
const gone = explore(table, repo, "retryCharge");
assert.match(gone.text, /Not found where the scan saw them, so not shown: retryCharge/);
assert.ok(!gone.shown.some((s) => s.name === "retryCharge"));
write(R, lines.join("\n"));

// ---------- 3 and 5. path, outside callers, unresolved calls, each with its own tier ----------
const trace = explore(table, repo, "trace nightlyRoute to recordAttempt");
assert.match(trace.text, /nightlyRoute \(src\/jobs\/nightly\.ts:3\) -> settleInvoice \[syntax, called at src\/jobs\/nightly\.ts:6\] -> retryCharge \[proven, called at src\/billing\/invoice\.ts:8\] -> recordAttempt \[partial, called at src\/billing\/retry\.ts:5\]/);
for (const name of ["nightlyRoute", "settleInvoice", "retryCharge", "recordAttempt"]) assert.ok(trace.shown.some((s) => s.name === name), `${name} is on the path`);
assert.match(trace.text, /settleInvoice: plugin\.notify :9/, "an unresolved call inside a shown function");
assert.ok(!trace.text.includes("console.log") && !trace.text.includes("hidden.elsewhere"), "not a dependency's call, not another function's");
assert.match(explore(table, repo, "recordAttempt and settleInvoice", 1_400).text, /1 in tests|nightlyRoute|retryCharge/);
// A second dispatch branch may be one hop longer. Give a caller both
// proven paths, never join a guessed method into the second path.
const branch = { ...table, units: ["startRoute", "flushJob", "selectQueue", "emitMessage", "endRoute"].map((name) =>
  ({ name, file: "src/routing.ts", line: 1, endLine: 1, kind: "function" as const, language: "typescript", container: null })),
  edges: [[0,1],[1,4],[0,2],[2,3],[3,4]].map(([from,to]) => ({ from: from!, to: to!, tier: "proven" as const, count: 1, lines: [1] })),
  unresolved: [] };
write("src/routing.ts", "function startRoute() {}");
const paths = rankUnits(branch, repo, "trace startRoute to endRoute");
assert.deepEqual(paths.routes.map((route) => route.map((e) => e.to)), [[1,4],[2,3,4]]);
const limitedBranch = { ...branch, edges: branch.edges.map((e) => e.from === 2 ? { ...e, tier: "partial" as const } : e) };
assert.equal(rankUnits(limitedBranch, repo, "trace startRoute to endRoute").routes.length, 1);
const jobs = { ...branch, units: ["kickOff", "nearby", "deliver"].map((name, i) =>
  ({ ...branch.units[0]!, name, file: ["jobs/start.ts", "jobs/dispatch-other.handler.ts", "jobs/dispatch-order.handler.ts"][i]! })), edges: [] };
write("jobs/start.ts", "function kickOff() { post('queue.dispatch-order'); }");
write("jobs/dispatch-order.handler.ts", "function deliver() { dispatch(); }");
write("jobs/dispatch-other.handler.ts", "function nearby() { dispatch(); }");
const hintedJob = rankUnits(jobs, repo, "kickOff dispatch");
assert.deepEqual(hintedJob.order, [0, 2, 1], "the literal breaks a tie between equally relevant modules");
assert.equal(hintedJob.out.size, 0, "a literal can rank a module without proving a call");

const graph = { files: new Map([[I, { path: I, group: "g", language: "typescript", data: [], unresolved: {}, symbols: [{ name: "retryLimit", kind: "class_or_member", line: 4, exported: true }] }]]), links: [{ from: N, to: I, kind: "call", tier: "proven", count: 1, weight: 1 }], groups: new Map(), grouping: {} } as unknown as Graph;
assert.match(ask(graph, repo, "retryLimit").text, /retryLimit: number; \[inventory\]/, "ask: an interface field is listed, never proven");

// A call left unresolved is a hint by name only: same class, same module, or the one place that defines it.
write("src/scale.py", "class Scaler:\n    def apply(self, grads):\n        return self._halve(grads)\n\n    def _halve(self, grads):\n        return grads / 2\n");
const guess = { units: [...table.units, { name: "apply", container: "Scaler", file: "src/scale.py", line: 2, endLine: 3, kind: "function", language: "python" }, { name: "_halve", container: "Scaler", file: "src/scale.py", line: 5, endLine: 6, kind: "function", language: "python" }], edges: table.edges, hashes: null, scannedAt: null } as typeof table;
guess.unresolved = [{ from: table.units.length, text: "self._halve", line: 3, reason: "unresolved_dynamic_dispatch" }];
const hinted = explore(guess, repo, "trace Scaler.apply to Scaler._halve");
assert.match(hinted.text, /Scaler\.apply \(src\/scale\.py:2\) -> Scaler\._halve \[unknown, matched by name, called at src\/scale\.py:3\]/);
assert.ok(!/_halve \[(?:proven|partial|syntax)/.test(hinted.text), "a name match is never printed as a call fact");

// Rust keeps unit tests inside the file they test: they are skipped like any other test, and shown when asked about.
write("src/meter.rs", "pub fn read_meter(raw: u32) -> u32 {\n    raw / 10\n}\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n\n    #[test]\n    fn read_meter_divides_the_raw_meter_value() {\n        assert_eq!(read_meter(50), 5);\n    }\n}\n");
const rusty = { units: [{ name: "read_meter", container: null, file: "src/meter.rs", line: 1, endLine: 3, kind: "function", language: "rust" }, { name: "read_meter_divides_the_raw_meter_value", container: null, file: "src/meter.rs", line: 10, endLine: 12, kind: "function", language: "rust" }], edges: [{ from: 1, to: 0, tier: "proven", count: 1, lines: [11] }], unresolved: [], hashes: null, scannedAt: null } as unknown as typeof table;
assert.deepEqual(explore(rusty, repo, "how is the raw meter value divided").shown.map((u) => u.name), ["read_meter"]);
assert.match(explore(rusty, repo, "how is the raw meter value divided").text, /read_meter: 1 in tests/);
assert.ok(explore(rusty, repo, "which tests cover the raw meter value").shown.some((u) => u.name.startsWith("read_meter_divides")));

// ---------- 4. size follows the repository, with a hard cap that says what it cut ----------
assert.ok(exploreBudget(100) < exploreBudget(2_000) && exploreBudget(100_000) === EXPLORE_MAX_CHARS && EXPLORE_MAX_CHARS === 24_000);
const big: typeof table = { ...table, hashes: null, edges: [], unresolved: [], units: [] };
for (let f = 0; f < 40; f++) {
  const body = Array.from({ length: 120 }, (_, k) => `  const payload${k} = widen("charge ${f} ${k}");`).join("\n");
  write(`src/gen/part${f}.ts`, `export function charge${f}() {\n${body}\n}\n`);
  big.units.push({ name: `charge${f}`, container: null, file: `src/gen/part${f}.ts`, line: 1, endLine: 122, kind: "function", language: "typescript" });
}
const capped = explore(big, repo, "how does charge work", 1_000_000);
assert.ok(capped.text.length <= EXPLORE_MAX_CHARS, `capped at ${capped.text.length}`);
assert.match(capped.text, /\ncut: .*parts of \d+ long functions/);
assert.ok(capped.listed.length > 0, "what did not fit is listed with its place");
const long = explore(big, repo, "charge7()", 3_000);
assert.ok(long.text.length <= 3_000 && /\[cut: lines \d+-\d+, \d+ lines of charge7\]/.test(long.text), "a long function names the lines it left out");
assert.equal(explore(big, repo, "how does charge work").text, explore(big, repo, "how does charge work").text, "deterministic");

// The table a scan stores is the table explore reads.
writeFunctionTable(run, repo);
assert.deepEqual(readFunctionTable(run, repo), JSON.parse(JSON.stringify(table)));

// ---------- 6. the default surface ----------
const listOf = (tools: ReturnType<typeof createDefaultAgentTools>) => (handleRepoAgentMcpRequest({ id: 1, method: "tools/list" }, tools) as any).result.tools;
const slim = listOf(createDefaultAgentTools({ repo }));
assert.deepEqual(slim.map((t: any) => t.name), [...DEFAULT_SURFACE]);
assert.ok(JSON.stringify(slim).length < 12_000, `schemas are ${JSON.stringify(slim).length} characters`);
assert.deepEqual(slim[0]._meta, { "anthropic/alwaysLoad": true });
assert.ok(DEFAULT_MCP_INSTRUCTIONS.length < 2_048 && /akasha_discover before Read or Grep/.test(DEFAULT_MCP_INSTRUCTIONS), "short enough that no client cuts it");
assert.deepEqual([...DEFAULT_SURFACE], ["akasha_discover", "akasha_scan"]);
for (const surface of [slim, listOf(createSessionAgentTools({ repo }))])
  assert.ok(!surface.some((t: any) => /^akasha_(preview|execute|verify)/.test(t.name)));
process.env.AKASHA_LEGACY_EDITS = "1";
const full = listOf(createSessionAgentTools({ repo }));
for (const name of [...DEFAULT_SURFACE, "akasha_init", "akasha_ask", "akasha_who_calls", "akasha_preview_patch"]) assert.ok(full.some((t: any) => t.name === name), `full surface has ${name}`);
const legacy = createSessionAgentTools({ repo });
delete process.env.AKASHA_LEGACY_EDITS;
const invoke = (name: string, args: unknown) => (handleRepoAgentMcpRequest({ id: 1, method: "tools/call", params: { name, arguments: args } }, name === "akasha_preview" ? legacy : createDefaultAgentTools({ repo })) as any).result;
process.env.AKASHA_STATE_ROOT = path.join(tmp, "state");
assert.match(invoke("akasha_explore", { question: "retryCharge" }).content[0].text, /INDEX_REQUIRED.*Call akasha_scan once/);
assert.equal(invoke("akasha_explore", {}).isError, true);
assert.deepEqual(invoke("akasha_discover", { question: "retryCharge" }), invoke("akasha_explore", { question: "retryCharge" }));
assert.equal(invoke("akasha_preview", { payload: { operation: "RENAME_SYMBOL", target: { kind: "SYMBOL_QUERY", path: I, symbolName: "settleInvoice" }, newName: "x", callerlist: [] } }).isError, true, "the compact form is still checked by the strict schema");
const bad = spawnSync(process.execPath, [path.join("node_modules", "tsx", "dist", "cli.mjs"), "scripts/akasha-repo-agent-mcp-v0.ts", "--surface", "everything"], { encoding: "utf8", input: "" });
assert.notEqual(bad.status, 0); assert.match(bad.stderr, /MCP_SURFACE_UNKNOWN/);

fs.rmSync(tmp, { recursive: true, force: true });
console.log("UNDERSTAND_EXPLORE_V1_PASS");
