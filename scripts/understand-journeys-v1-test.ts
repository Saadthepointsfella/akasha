// Journeys: entries come from declared entry evidence or a function handed to a package outside the repo;
// each journey is one proven path to the nearest write or a typed stop; output is byte-stable; a caller-less
// file with no entry evidence yields nothing; Python and Rust say why they cannot support journeys yet.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildJourneys, DEPENDENCIES_NOT_INSTALLED, journeysResponse, journeyText, selectJourneys } from "./lib/understand-journeys-v1";
import { buildCallsForRun, calledContractKeys, traitReachedSymbols } from "./build-scip-calls-edges-v0";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-journeys-"));
const nd = (file: string, rows: unknown[]) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "")); };
const json = (file: string, v: unknown) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(v)); };

// ---------- 1. TypeScript provider: the syntax pass emits entry evidence ----------
{
  const repo = path.join(tmp, "ts-repo");
  const write = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
  write("package.json", JSON.stringify({ name: "fixture", bin: { fix: "dist/cli.js" }, scripts: { start: "tsx src/cli.ts --port 1", dev: "next dev", build: "rollup -c src/rollup.config.ts" }, dependencies: { react: "19", "@sentry/node": "9" } }));
  write("packages/lib/package.json", JSON.stringify({ name: "@fixture/lib" }));
  write("packages/lib/index.ts", "export function register(fn: () => void) { fn(); }\n");
  write("src/ui.tsx", "import { forwardRef } from 'react';\nimport * as Sentry from '@sentry/node';\nimport { register } from '@fixture/lib';\nimport { thing } from 'not-listed';\nimport { Hono } from 'hono';\nconst app = new Hono();\nexport const Button = forwardRef((p: any) => p);\nSentry.wrap(() => 1);\nregister(() => 2);\nthing(() => 3);\napp.get(() => 4);\n");
  write("src/rollup.config.ts", "export default {};\n");
  write("src/cli.ts", "import { serve } from './server';\nfunction main() { serve(); }\nmain();\n");
  write("src/server.ts", "import { Hono } from 'hono';\nimport { createUser } from './db';\nconst app = new Hono();\nfunction health() { return 1; }\nexport function serve() {\n  app.post('/users', async (c) => createUser(c));\n  app.get('/health', health);\n  [1, 2].map((x) => x + 1);\n}\n");
  write("src/jobs.ts", "import { Controller, Get } from 'framework';\n@Controller()\nexport class Jobs {\n  @Get('/run')\n  run() { return 1; }\n}\n");
  write("src/user.test.ts", "import { test } from 'vitest';\ntest('creates', async () => { await 1; });\n");
  write("src/rpc.ts", "import { memo } from 'react';\nexport const list = procedure.input(z).query(async () => 1);\nexport const one = procedure.query(async () => 2);\nexport default memo(() => null);\nlet later; later = lazy(() => 3);\nregisterAll([() => 4]);\n");
  const out = path.join(tmp, "ts-base");
  const r = spawnSync(process.execPath, [path.join("node_modules", "tsx", "dist", "cli.mjs"), "scripts/build-typescript-base-substrate-v0.ts", "--repo", repo, "--out", out], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const rows = fs.readFileSync(path.join(out, "language_entry_evidence.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const manifest = rows.filter((x) => x.evidenceKind === "manifest");
  assert.deepEqual(manifest.map((x) => [x.path, x.manifestKey]), [["src/cli.ts", "scripts.start"]], "only a source file a runner executes is declared; dist/, `next dev` and a config handed to rollup are not");
  const post = rows.find((x) => x.evidenceKind === "argument" && x.receiver.text === "post");
  assert.ok(post && post.functionShape === "inline" && post.receiver.rootIdentifier === "app" && post.functionSymbolId, "inline handler handed to app.post");
  assert.ok(rows.find((x) => x.functionShape === "reference" && x.referenceText === "health" && x.receiver.text === "get"), "function passed by name");
  assert.ok(rows.find((x) => x.receiver?.text === "map" && x.functionShape === "inline"), "builtin callback recorded (classified later)");
  const decorators = rows.filter((x) => x.evidenceKind === "decorator").map((x) => x.receiver.text).sort();
  assert.deepEqual(decorators, ["Controller", "Get"]);
  assert.ok(rows.find((x) => x.testFile && x.receiver?.rootIdentifier === "test"), "test callback in a test file");
  // by-import facts: which package a directly called import binding comes from, listed or not, workspace or not
  const ui = (text: string) => rows.find((x) => x.path === "src/ui.tsx" && x.receiver?.text === text)?.receiver;
  assert.deepEqual([ui("forwardRef").importedPackage, ui("forwardRef").importListed, ui("forwardRef").importWorkspace], ["react", true, false]);
  assert.deepEqual([ui("wrap").importedPackage, ui("wrap").importListed], ["@sentry/node", true], "member of a namespace import");
  assert.deepEqual([ui("register").importedPackage, ui("register").importWorkspace], ["@fixture/lib", true], "workspace package is flagged");
  assert.equal(ui("thing").importListed, false, "not in any package.json");
  assert.equal(ui("get").importedPackage, undefined, "a chained receiver (app.get) carries no import fact");
  // R4 fact: the call's result is bound straight to a name (a value the repo keeps), only for a direct callee
  assert.equal(ui("forwardRef").resultBound, true, "const Button = forwardRef(fn)");
  assert.equal(ui("get").resultBound, undefined, "app.get(fn) as a statement");
  const rpc = (text: string, line: number) => rows.find((x) => x.path === "src/rpc.ts" && x.receiver?.text === text && x.line === line)?.receiver;
  assert.equal(rpc("query", 2).resultBound, undefined, "a builder chain (procedure.input(z).query(fn)) is not a bound result");
  assert.equal(rpc("query", 3).resultBound, true, "procedure.query(fn) bound to a name is direct");
  assert.equal(rpc("memo", 4).resultBound, true, "export default memo(fn)");
  assert.equal(rpc("lazy", 5).resultBound, true, "assignment");
  const again = path.join(tmp, "ts-base-2");
  spawnSync(process.execPath, [path.join("node_modules", "tsx", "dist", "cli.mjs"), "scripts/build-typescript-base-substrate-v0.ts", "--repo", repo, "--out", again], { encoding: "utf8" });
  assert.equal(fs.readFileSync(path.join(again, "language_entry_evidence.ndjson"), "utf8"), fs.readFileSync(path.join(out, "language_entry_evidence.ndjson"), "utf8"), "provider evidence is byte-stable");
}

// ---------- 2. The walk, on a TypeScript run root ----------
type Edge = [string, string, number, number];
function runRoot(name: string, language: string, tier: string, opts: { evidence: boolean; edges: Edge[]; abstains?: unknown[]; entries?: unknown[]; writes?: Array<[string, string, string, number]> }) {
  const root = path.join(tmp, name);
  json(path.join(root, "calls", "v1", "calls_summary.json"), { byTier: { [tier]: opts.edges.length } });
  fs.mkdirSync(path.join(root, "language-substrate", language, "base", "v1"), { recursive: true });
  if (opts.evidence) nd(path.join(root, "language-substrate", language, "base", "v1", "language_entry_evidence.ndjson"), []);
  const fileOf = (id: string) => `src/${id.replace(/^.*:/, "")}.x`;
  nd(path.join(root, "calls", "v1", "calls_edges.ndjson"), opts.edges.map(([a, b, n, line]) => ({ language, tier, callerSymbolId: a, caller: { symbolId: a, name: a.replace(/^.*:/, ""), file: fileOf(a) }, callee: { symbolId: b, name: b.replace(/^.*:/, ""), file: fileOf(b) }, callCount: n, callSites: [{ startLine: line }] })));
  nd(path.join(root, "calls", "v1", "calls_abstains.ndjson"), opts.abstains ?? []);
  nd(path.join(root, "calls", "v1", "calls_entry_evidence.ndjson"), opts.entries ?? []);
  const writes = opts.writes ?? [];
  nd(path.join(root, "render-pack", "v1", "render_data_stars.ndjson"), [...new Set(writes.map((w) => w[1]))].map((t) => ({ data_object_id: `t:${t}`, label: t })));
  nd(path.join(root, "render-pack", "v1", "render_data_rays.ndjson"), writes.map((w, i) => ({ ray_id: `r${i}`, operation_kind: w[2], to_data_object_id: `t:${w[1]}` })));
  nd(path.join(root, "render-pack", "v1", "data_ray_code_contexts.ndjson"), writes.map((w, i) => ({ dataRayId: `r${i}`, enclosingSymbolId: w[0], sourceLocation: { startLine: w[3] } })));
  return root;
}
const fn = (id: string) => ({ symbolId: id, name: id.replace(/^.*:/, ""), file: `src/${id.replace(/^.*:/, "")}.x` });
const ev = (over: Record<string, unknown>) => ({ language: "typescript", line: 3, testFile: false, ...over });

const tsRoot = runRoot("ts-walk", "typescript", "scip_typescript", {
  evidence: true,
  edges: [
    ["f:main", "f:createUser", 1, 4], ["f:createUser", "f:insert", 2, 9],          // declared → write two hops away
    ["f:handler", "f:helper", 3, 5], ["f:handler", "f:audit", 1, 6], ["f:helper", "f:loopA", 1, 7], // handoff → broken chain
    ["f:loopA", "f:loopB", 1, 8], ["f:loopB", "f:loopA", 1, 9],                     // cycle on the trail
    ["f:tick", "f:tock", 1, 2], ["f:tock", "f:tock2", 1, 3], ["f:tock2", "f:tock", 1, 4], ["f:tock2", "f:save", 1, 5], // cycle that still reaches a write
    ["f:caller", "f:named", 1, 2],
  ],
  abstains: [
    { language: "typescript", caller: { symbolId: "f:loopB" }, reason: "unresolved_dynamic_dispatch" },
    { language: "typescript", caller: { symbolId: "f:loopB" }, reason: "unresolved_dynamic_dispatch" },
    { language: "typescript", caller: { symbolId: "f:loopB" }, reason: "external_callee" },
    { language: "typescript", caller: null, reason: "caller_context_gap", callSite: { file: "src/cli.ts", startLine: 3 }, resolvedCallee: fn("f:main") },
  ],
  entries: [
    ev({ evidenceKind: "manifest", reason: "package_script", manifest: "package.json", manifestKey: "scripts.start", file: "src/cli.ts", line: 1, function: { symbolId: "module:src/cli.ts", name: "module src/cli.ts", file: "src/cli.ts" } }),
    ev({ evidenceKind: "argument", functionShape: "inline", file: "src/server.ts", function: fn("f:handler"), receiver: { text: "post", rootIdentifier: "app", state: "external", package: "hono" } }),
    ev({ evidenceKind: "argument", functionShape: "inline", file: "src/clock.ts", function: fn("f:tick"), receiver: { text: "setInterval", rootIdentifier: "setInterval", state: "external", package: "@types/node" } }),
    ev({ evidenceKind: "argument", functionShape: "reference", file: "src/x.ts", function: fn("f:named"), receiver: { text: "on", state: "external", package: "events" } }), // has a proven caller
    ev({ evidenceKind: "argument", functionShape: "inline", file: "src/list.ts", function: fn("f:arrow"), holder: fn("f:listAll"), receiver: { text: "map", state: "external", package: "typescript" } }),
    ev({ evidenceKind: "decorator", file: "src/jobs.ts", function: fn("f:listAll"), receiver: { text: "Get", state: "external", package: "framework" } }),
    ev({ evidenceKind: "argument", functionShape: "inline", file: "src/a.test.ts", testFile: true, function: fn("f:spec"), receiver: { text: "test", rootIdentifier: "test", state: "unresolved" } }),
    ev({ evidenceKind: "argument", functionShape: "inline", file: "src/r.ts", function: fn("f:inRepo"), receiver: { text: "wrap", state: "repo", symbolId: "f:wrap" } }),
    ev({ evidenceKind: "argument", functionShape: "inline", file: "src/z.ts", function: fn("f:check"), holder: fn("f:lonely"), receiver: { text: "refine", state: "external", package: "zod" } }),
    ev({ evidenceKind: "argument", functionShape: "inline", file: "src/main.ts", function: fn("f:memo"), holder: fn("f:createUser"), receiver: { text: "useMemo", state: "external", package: "react" } }),
    ev({ evidenceKind: "argument", functionShape: "inline", file: "src/w.ts", function: fn("f:inWorkspace"), receiver: { text: "wrap", state: "repo_unindexed", package: "@org/lib" } }),
    ev({ evidenceKind: "argument", functionShape: "inline", file: "src/a.test.ts", testFile: true, function: fn("f:hook"), receiver: { text: "afterEach", rootIdentifier: "test", state: "unresolved" } }),
  ],
  writes: [["f:insert", "User", "create", 10], ["f:insert", "User", "update", 11], ["f:insert", "Audit", "create", 12], ["f:save", "Tick", "upsert", 5], ["f:arrow", "Row", "delete", 8], ["f:orphan", "Orphan", "create", 3], ["f:spec", "User", "create", 2]],
});
const idx = buildJourneys(tsRoot);
assert.equal(idx.languages[0]!.status, "supported");
const byStart = (id: string) => idx.journeys.find((j) => j.entry.function.symbolId === id)!;
// declared entry: module scope of the script target → main → createUser → insert (writes)
const declared = byStart("module:src/cli.ts");
assert.equal(declared.entry.kind, "declared");
assert.deepEqual(declared.steps.map((s) => s.function), ["module src/cli.ts", "main", "createUser", "insert"]);
assert.equal(declared.end.kind, "write");
assert.equal(declared.end.text, "writes User (create, update) and 1 more table");
assert.equal(declared.steps[0]!.tier, "declared entry (package.json scripts.start)");
assert.equal(declared.steps[2]!.line, 4, "line of the call into createUser");
// handoff, broken chain through a cycle: helper → loopA → loopB, loopB→loopA not revisited, stop with the reason at loopB
const handoff = byStart("f:handler");
assert.equal(handoff.entry.label, "handed to hono");
assert.deepEqual(handoff.steps.map((s) => s.function), ["handler", "helper", "loopA", "loopB"]);
assert.equal(handoff.end.kind, "stop");
assert.equal(handoff.end.text, "trail stops here");
assert.equal((handoff.end as any).reason, "2 calls here abstained: unresolved_dynamic_dispatch");
assert.equal(handoff.steps[0]!.notFollowed, 1, "audit was a proven call not followed");
assert.deepEqual(handoff.steps[3]!.abstentions, { external_callee: 1, unresolved_dynamic_dispatch: 2 });
// cycle that reaches a write: tick → tock ⇄ tock2 → save, no revisit
assert.deepEqual(byStart("f:tick").steps.map((s) => s.function), ["tick", "tock", "tock2", "save"]);
// builtin callback is followed from its holder: decorated listAll → (callback passed to map) arrow → writes Row
const decorated = byStart("f:listAll");
assert.equal(decorated.entry.label, "handed to framework");
assert.deepEqual(decorated.steps.map((s) => [s.function, s.tier]), [["listAll", "handed to framework"], ["arrow", "callback passed to map"]]);
assert.equal(decorated.end.text, "writes Row (delete)");
assert.ok(!byStart("f:arrow"), "a callback handed to the language's own library is not a way in");
assert.ok(!byStart("f:named"), "a handed function with a proven caller inside the repo is not a handoff entry");
assert.ok(!byStart("f:inRepo"), "a function handed to repo code is not an entry (no bridge over the unresolved call)");
assert.ok(!byStart("f:memo"), "a function handed over inside another function is a link from it, not a way in");
assert.equal(idx.counts.typescript!.handoffInsideFunction, 2);
assert.ok(!byStart("f:inWorkspace"), "a workspace package of the repo is not outside the repo");
assert.ok(!byStart("f:hook"), "a test hook is not a test");
assert.ok(!byStart("f:orphan"), "a caller-less function with no entry evidence yields no journey");
// tests are hidden unless asked for
assert.ok(byStart("f:spec").entry.test);
assert.ok(!selectJourneys(idx, {}).some((j) => j.entry.test));
assert.deepEqual(selectJourneys(idx, { kind: "test" }).map((j) => j.entry.function.name), ["spec"]);
assert.deepEqual(selectJourneys(idx, { kind: "handoff" }).map((j) => j.entry.function.name).sort(), ["handler", "listAll", "tick"]);
assert.deepEqual(selectJourneys(idx, { from: "src/cli.ts" }).map((j) => j.id), ["declared:module:src/cli.ts"]);
assert.equal(idx.counts.typescript!.endInWrite, 3); assert.equal(idx.counts.typescript!.endInStop, 1); assert.equal(idx.counts.typescript!["tests.endInWrite"], 1);
assert.ok(journeyText(handoff).startsWith("one proven path from handler (handed to hono)"));
assert.ok(!JSON.stringify(idx).includes("the flow\""), "wording");
// determinism: same scan → byte-identical JSON, also with input rows reordered
const once = JSON.stringify(buildJourneys(tsRoot));
assert.equal(JSON.stringify(buildJourneys(tsRoot)), once);
for (const f of ["calls_edges.ndjson", "calls_entry_evidence.ndjson", "calls_abstains.ndjson"]) {
  const p = path.join(tsRoot, "calls", "v1", f); fs.writeFileSync(p, fs.readFileSync(p, "utf8").trim().split("\n").reverse().join("\n") + "\n");
}
assert.equal(JSON.stringify(buildJourneys(tsRoot)), once, "row order on disk does not change the journeys");

// nested handoffs: memo sits in createUser (reached from the declared entry); check sits in lonely (reached by nothing)
assert.deepEqual(idx.nestedHandoffs.typescript, { total: 2, holderUnreachable: 1, holderUnreachableIncludingTests: 1, topUnreachablePackages: [["zod", 1]] });
assert.equal(idx.handoffs.typescript!.status, "proven");

// ---------- 2b. Default output is a summary plus the first 20, paging or all on request ----------
{
  const many = runRoot("ts-many", "typescript", "scip_typescript", {
    evidence: true, edges: [],
    entries: Array.from({ length: 45 }, (_, i) => ev({ evidenceKind: "argument", functionShape: "inline", file: `src/r${String(i).padStart(2, "0")}.ts`, function: fn(`f:route${i}`), receiver: { text: "mutation", state: "external", package: i % 3 ? "@trpc/server" : "hono" } })),
    writes: Array.from({ length: 45 }, (_, i) => [`f:route${i}`, "T", "create", 1] as [string, string, string, number]).filter((_, i) => i % 2 === 0),
  });
  const m = buildJourneys(many);
  const first = journeysResponse(m, {});
  assert.equal(first.status, "READY"); assert.equal(first.summary.total, 45); assert.equal(first.items.length, 20);
  assert.deepEqual(first.summary.page, { page: 1, pages: 3, pageSize: 20, next: 2 });
  assert.deepEqual(first.summary.byReceivingPackage, { "@trpc/server": { entries: 30, write: 15, stop: 15 }, hono: { entries: 15, write: 8, stop: 7 } });
  assert.deepEqual(first.summary.byEnding, { write: 23, "stop: no proven calls out of this function": 22 });
  assert.deepEqual(journeysResponse(m, { page: 3 }).items.map((j: any) => j.entry.file).slice(0, 2), ["src/r40.ts", "src/r41.ts"], "pages in stable order");
  assert.equal(journeysResponse(m, { all: true }).items.length, 45);
  assert.deepEqual(first.items.map((j: any) => j.id), journeysResponse(buildJourneys(many), {}).items.map((j: any) => j.id));
}

// ---------- 2c. As-cloned (no dependencies installed): a typed reason, not an empty list ----------
{
  // The documenso as-cloned shape: every receiver is unresolved, a workspace package, or the TS standard library.
  const bare = runRoot("ts-bare", "typescript", "scip_typescript", {
    evidence: true, edges: [["f:spec", "f:seed", 1, 3]],
    entries: [
      ev({ evidenceKind: "argument", functionShape: "inline", file: "src/route.ts", function: fn("f:route"), receiver: { text: "mutation", rootIdentifier: "authenticatedProcedure", state: "unresolved" } }),
      ev({ evidenceKind: "argument", functionShape: "inline", file: "src/lib.ts", function: fn("f:x"), receiver: { text: "AppError", state: "repo_unindexed", package: "@documenso/lib" } }),
      ev({ evidenceKind: "argument", functionShape: "inline", file: "src/lib.ts", function: fn("f:y"), holder: fn("f:z"), receiver: { text: "map", state: "external", package: "typescript" } }),
      ev({ evidenceKind: "argument", functionShape: "inline", file: "src/a.spec.ts", testFile: true, function: fn("f:spec"), receiver: { text: "test", rootIdentifier: "test", state: "unresolved" } }),
    ],
    writes: [["f:seed", "User", "create", 4]],
  });
  const b = buildJourneys(bare);
  assert.deepEqual(b.handoffs.typescript, { status: "dependencies_not_installed", receivingCalls: 4, resolvedOutside: 0, reason: DEPENDENCIES_NOT_INSTALLED });
  for (const kind of [null, "handoff"]) {
    const r = journeysResponse(b, { kind });
    assert.equal(r.status, "NO_JOURNEYS"); assert.equal(r.code, "DEPENDENCIES_NOT_INSTALLED");
    assert.equal(r.reason, "dependencies not installed: handoff entries cannot be proven");
  }
  const tests = journeysResponse(b, { kind: "test" });
  assert.equal(tests.status, "READY"); assert.equal(tests.items.length, 1);
  assert.equal(tests.notices[0].code, "DEPENDENCIES_NOT_INSTALLED", "the reason travels with any answer from this scan");
}

// ---------- 2d. TypeScript before dependencies are installed: by-import tier and the $transaction notice ----------
{
  const imp = (pkg: string, listed = true, workspace = false) => ({ package: pkg, listed, workspace });
  const asCloned = runRoot("ts-by-import", "typescript", "scip_typescript", {
    evidence: true, edges: [["f:Button", "f:save", 1, 2]],
    entries: [
      ev({ evidenceKind: "argument", functionShape: "inline", file: "src/ui.tsx", function: fn("f:Button"), receiver: { text: "forwardRef", state: "unresolved" }, imported: imp("react") }),
      ev({ evidenceKind: "argument", functionShape: "inline", file: "src/lib.ts", function: fn("f:viaWorkspace"), receiver: { text: "register", state: "unresolved" }, imported: imp("@fixture/lib", true, true) }),
      ev({ evidenceKind: "argument", functionShape: "inline", file: "src/x.ts", function: fn("f:unlisted"), receiver: { text: "thing", state: "unresolved" }, imported: imp("not-listed", false) }),
      ev({ evidenceKind: "argument", functionShape: "inline", file: "src/route.ts", function: fn("f:chained"), receiver: { text: "get", rootIdentifier: "app", state: "unresolved" } }),
      ev({ evidenceKind: "argument", functionShape: "inline", file: "src/tx.ts", function: fn("f:tx"), holder: fn("f:createDoc"), receiver: { text: "$transaction", rootIdentifier: "prisma", state: "unresolved" } }),
    ],
    writes: [["f:save", "User", "create", 3], ["f:tx", "Document", "create", 9], ["f:tx", "AuditLog", "create", 10]],
  });
  const t = buildJourneys(asCloned);
  assert.equal(t.handoffs.typescript!.status, "dependencies_not_installed");
  const byImport = t.journeys.filter((j) => j.entry.tier === "by_import");
  assert.deepEqual(byImport.map((j) => [j.entry.function.name, j.entry.label]), [["Button", "handed to react (by import, not resolved)"]], "workspace, unlisted and chained receivers stay out");
  assert.equal(byImport[0]!.end.kind, "write");
  assert.deepEqual(t.gaps.typescript, [{ code: "PRISMA_CLIENT_NOT_GENERATED", callbacks: 1, writes: 2, reason: t.gaps.typescript![0]!.reason }]);
  // Hidden by default (on documenso 123 of 125 were forwardRef); shown only when asked for by name.
  const hidden = journeysResponse(t, {});
  assert.equal(hidden.status, "NO_JOURNEYS");
  assert.equal(hidden.code, "DEPENDENCIES_NOT_INSTALLED");
  assert.equal(hidden.summary.hiddenByImport, 1, "the hidden count is reported");
  const r = journeysResponse(t, { tier: "by_import" });
  assert.equal(r.status, "READY", "weaker journeys are still journeys when asked for");
  assert.equal(r.summary.hiddenByImport, 0);
  assert.deepEqual(r.notices.map((n: any) => n.code).sort(), ["DEPENDENCIES_NOT_INSTALLED", "PRISMA_CLIENT_NOT_GENERATED"]);
  assert.deepEqual(Object.keys(r.summary.byReceivingPackage), ["react (by import, not resolved)"]);
  assert.equal(journeysResponse(t, { tier: "resolved" }).summary.total, 0, "a named tier shows only that tier");
  assert.equal(t.counts.typescript!["entries.handoff.by_import"], 1);
}

// ---------- 3. Rust provider: tree-sitter syntax pass emits entry evidence ----------
{
  const repo = path.join(tmp, "rs-repo");
  const write = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
  write("Cargo.toml", "[package]\nname = \"fixture\"\n\n[[bin]]\nname = \"tool\"\npath = \"src/tool.rs\"\n");
  write("src/main.rs", "#[tokio::main]\nasync fn main() { serve(); }\nfn handler() {}\nfn serve() {\n    let app = Router::new().route(\"/\", get(handler));\n    run(|x| save(x));\n    let n = format!(\"{}\", items.iter().map(|i| i + 1).count());\n    let svc = Handler::with_state(route::<u8>, state);\n    let db = CELL.get_or_init(|| async { 1 }).await;\n    let s = format!(\"{}\", once(|| 2));\n}\nstatic C: Lazy<u32> = Lazy::new(|| 1);\n");
  write("src/tool.rs", "fn main() { helper(); }\n");
  write("src/lib.rs", "#[test]\nfn plain_test() {}\n#[tokio::test]\nasync fn async_test() {}\n#[derive(Debug)]\nstruct S;\n#[instrument(skip(self))]\nfn traced() {}\n#[async_trait]\nimpl store::Store<u8> for Sqlite {\n    #[instrument]\n    async fn get(&self) {}\n}\n// fn in_comment() {}\nconst T: &str = \"struct InString\";\n");
  const out = path.join(tmp, "rs-base");
  const run = (dir: string) => spawnSync(process.execPath, [path.join("node_modules", "tsx", "dist", "cli.mjs"), "scripts/build-rust-language-substrate-v0.ts", "--repo", repo, "--out", dir], { encoding: "utf8" });
  const r = run(out); assert.equal(r.status, 0, r.stderr);
  const read = (f: string) => fs.readFileSync(path.join(out, f), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const ev = read("language_entry_evidence.ndjson");
  assert.deepEqual(ev.filter((x) => x.evidenceKind === "declared").map((x) => [x.path, x.reason]), [["src/main.rs", "cargo_bin Cargo.toml"], ["src/tool.rs", "cargo_bin Cargo.toml"]], "fn main in src/main.rs and in a [[bin]] path");
  const attrs = ev.filter((x) => x.evidenceKind === "decorator").map((x) => [x.attributePath, x.builtinTest ? "builtin" : x.receiver.text]);
  assert.deepEqual([...attrs].sort(), [["instrument", "instrument"], ["instrument", "instrument"], ["test", "builtin"], ["tokio::main", "main"], ["tokio::test", "test"]], "derive and other builtin attributes are not entries");
  assert.deepEqual(ev.filter((x) => x.attributePath === "instrument").map((x) => x.implTrait ?? null).sort(), ["Store", null], "a method's impl trait is recorded (macro-built impls get no SCIP symbol)");
  assert.ok(ev.find((x) => x.functionShape === "reference" && x.referenceText === "handler" && x.receiver.text === "get"), "fn passed by name");
  assert.ok(ev.find((x) => x.functionShape === "inline" && x.receiver.text === "run"), "closure argument");
  assert.ok(ev.find((x) => x.functionShape === "reference" && x.referenceText === "route" && x.receiver.text === "with_state"), "turbofish argument f::<T> is a function passed by name");
  const recv = (text: string) => ev.find((x) => x.receiver?.text === text)?.receiver;
  assert.equal(recv("new").resultBound, true, "static C = Lazy::new(f)");
  assert.equal(recv("get_or_init").resultBound, true, "let db = CELL.get_or_init(f).await");
  assert.equal(recv("get").resultBound, undefined, "get(handler) inside a builder chain");
  assert.equal(recv("run").resultBound, undefined, "a statement");
  assert.equal(recv("once").resultBound, undefined, "the macro-argument wrapper (let _ = ...) is not a binding");
  const symbols = read("language_symbols.ndjson");
  assert.ok(symbols.find((s) => s.symbolKind === "closure" && s.inMacroArguments), "closure inside format!(...) is parsed");
  assert.ok(!symbols.find((s) => /in_comment|InString/.test(s.symbolName)), "items in comments and strings are not symbols");
  const callNames = read("language_calls.ndjson").map((c) => c.calleeText);
  assert.ok(callNames.includes("map") && callNames.includes("save") && !callNames.includes("skip") && !callNames.includes("handler"), "calls inside macros yes, attribute arguments and definitions no");
  const again = path.join(tmp, "rs-base-2"); run(again);
  for (const f of ["language_symbols.ndjson", "language_calls.ndjson", "language_entry_evidence.ndjson"]) assert.equal(fs.readFileSync(path.join(again, f), "utf8"), fs.readFileSync(path.join(out, f), "utf8"), `${f} is byte-stable`);
}

// ---------- 4. The walk on Rust: declared, handoff, write, broken chain, cycle; no-dependencies case ----------
{
  const rev = (over: Record<string, unknown>) => ({ language: "rust", line: 3, testFile: false, ...over });
  const rs = runRoot("rs-walk", "rust", "scip_rust", {
    evidence: true,
    edges: [["f:main", "f:create", 1, 2], ["f:index", "f:svc", 2, 3], ["f:svc", "f:a", 1, 4], ["f:a", "f:b", 1, 5], ["f:b", "f:a", 1, 6], ["f:spawner", "f:x", 1, 2]],
    abstains: [{ language: "rust", caller: { symbolId: "f:b" }, reason: "trait_object_dispatch" }],
    entries: [
      rev({ evidenceKind: "declared", reason: "cargo_bin Cargo.toml", file: "src/main.rs", function: fn("f:main") }),
      rev({ evidenceKind: "decorator", attributePath: "tokio::main", file: "src/main.rs", function: fn("f:main"), receiver: { text: "main", state: "external", package: "tokio-macros" } }),
      rev({ evidenceKind: "decorator", attributePath: "get", file: "src/routes.rs", function: fn("f:index"), receiver: { text: "get", state: "external", package: "actix-web-codegen" } }),
      rev({ evidenceKind: "decorator", attributePath: "my_route", file: "src/routes.rs", function: fn("f:custom"), receiver: { text: "my_route", state: "unresolved" } }),
      rev({ evidenceKind: "decorator", attributePath: "internal::hook", file: "src/hooks.rs", function: fn("f:hooked"), receiver: { text: "hook", state: "repo_unindexed", package: "internal" } }),
      rev({ evidenceKind: "decorator", attributePath: "test", builtinTest: true, file: "src/lib.rs", function: fn("f:plain_test") }),
      rev({ evidenceKind: "decorator", attributePath: "tokio::test", file: "src/lib.rs", function: fn("f:async_test"), receiver: { text: "test", state: "external", package: "tokio-macros" } }),
      rev({ evidenceKind: "argument", functionShape: "inline", file: "src/w.rs", function: fn("f:cl"), holder: fn("f:spawner"), receiver: { text: "map", state: "external", package: "core" } }),
      rev({ evidenceKind: "argument", functionShape: "inline", file: "src/w.rs", function: fn("f:task"), holder: fn("f:spawner"), receiver: { text: "spawn", state: "external", package: "tokio" } }),
    ],
    writes: [["f:create", "users", "create", 9], ["f:cl", "jobs", "update", 4]],
  });
  const j = buildJourneys(rs);
  assert.equal(j.languages[0]!.status, "supported");
  const by = (id: string) => j.journeys.filter((x) => x.entry.function.symbolId === id);
  assert.deepEqual(by("f:main").map((x) => [x.entry.kind, x.end.kind]), [["declared", "write"]], "fn main is declared once, not also a tokio-macros handoff");
  const route = by("f:index")[0]!;
  assert.equal(route.entry.label, "handed to actix-web-codegen (#[get])");
  assert.deepEqual(route.steps.map((s) => s.function), ["index", "svc", "a", "b"], "broken chain through a cycle, no revisit");
  assert.equal((route.end as any).reason, "1 call here abstained: trait_object_dispatch");
  assert.equal(by("f:custom")[0]!.entry.tier, "attribute_unresolved");
  assert.equal(by("f:custom")[0]!.entry.label, "handed to #[my_route] (attribute, crate not resolved)", "the crate is never guessed");
  assert.equal(by("f:hooked").length, 0, "an attribute from a workspace crate is not outside the repo");
  assert.deepEqual([by("f:plain_test")[0]!.entry.test, by("f:async_test")[0]!.entry.test], [true, true]);
  assert.equal(by("f:task").length, 0, "handed to tokio inside spawner: a link, not an entry");
  assert.equal(j.nestedHandoffs.rust!.total, 1);
  assert.equal(j.counts.rust!["entries.handoff.resolved"], 1); assert.equal(j.counts.rust!["entries.handoff.attribute_unresolved"], 1);
  assert.equal(JSON.stringify(buildJourneys(rs)), JSON.stringify(j), "deterministic");
  // No dependencies fetched: no receiver resolves to an outside crate.
  const bare = buildJourneys(runRoot("rs-bare", "rust", "scip_rust", {
    evidence: true, edges: [],
    entries: [rev({ evidenceKind: "argument", functionShape: "inline", file: "src/w.rs", function: fn("f:cb"), receiver: { text: "route", state: "unresolved" } })],
  }));
  assert.equal(bare.handoffs.rust!.status, "dependencies_not_installed");
  assert.equal(journeysResponse(bare, {}).code, "DEPENDENCIES_NOT_INSTALLED");
}

// ---------- 4b. Entry rule R4 on TypeScript and Rust ----------
{
  // Trait reach: rust-analyzer names an impl method impl#[Type][Trait]m(); a proven call to Trait#m() reaches it.
  const syms = new Map<string, any>([
    ["t:get", { scipSymbol: "rust-analyzer cargo store 0.1.0 store/Store#get()." }],
    ["i:get", { scipSymbol: "rust-analyzer cargo sqlite 0.1.0 store/impl#[SqliteStore][Store]get()." }],
    ["i:put", { scipSymbol: "rust-analyzer cargo sqlite 0.1.0 store/impl#[SqliteStore][Store]put()." }],
    ["i:fmt", { scipSymbol: "rust-analyzer cargo sqlite 0.1.0 store/impl#[SqliteStore][`Display`]fmt()." }],
  ]);
  const reached = traitReachedSymbols(syms, [{ callee: { symbolId: "t:get" } }], [{ dispatchProjection: "contract_to_implementor_candidate", callee: { symbolId: "ts:impl" } }]);
  assert.deepEqual([...reached].sort(), ["i:get", "ts:impl"], "only the implementor of a called contract method");
  assert.deepEqual([...calledContractKeys(syms, [{ callee: { symbolId: "t:get" } }])], ["Store#get"], "an #[async_trait] impl method matches on its recorded trait and name");

  const rev = (over: Record<string, unknown>) => ({ language: "rust", line: 3, testFile: false, ...over });
  const root = runRoot("r4-walk", "rust", "scip_rust", {
    evidence: true,
    edges: [["f:main", "f:make_app", 1, 2], ["f:make_app", "f:router", 1, 3], ["f:shown", "f:helper", 1, 4], ["f:other", "f:called", 1, 5]],
    entries: [
      rev({ evidenceKind: "declared", reason: "cargo_bin Cargo.toml", file: "src/main.rs", function: fn("f:main") }),
      rev({ evidenceKind: "argument", functionShape: "reference", file: "src/router.rs", line: 7, function: fn("f:home"), holder: fn("f:router"), receiver: { text: "get", state: "external", package: "axum" } }),
      rev({ evidenceKind: "argument", functionShape: "reference", file: "src/router.rs", line: 8, function: fn("f:twice"), holder: fn("f:router"), receiver: { text: "get", state: "external", package: "axum" } }),
      rev({ evidenceKind: "argument", functionShape: "reference", file: "src/router.rs", line: 8, function: fn("f:twice"), holder: fn("f:router"), receiver: { text: "head", state: "external", package: "axum" } }),
      rev({ evidenceKind: "argument", functionShape: "inline", file: "src/router.rs", line: 9, function: fn("f:closure"), holder: fn("f:router"), receiver: { text: "get", state: "external", package: "axum" } }),
      rev({ evidenceKind: "argument", functionShape: "reference", file: "src/old.rs", function: fn("f:orphanRoute"), holder: fn("f:unusedRouter"), receiver: { text: "get", state: "external", package: "axum" } }),
      rev({ evidenceKind: "argument", functionShape: "reference", file: "src/router.rs", function: fn("f:cached"), holder: fn("f:router"), receiver: { text: "get_or_init", state: "external", package: "tokio", resultBound: true } }),
      rev({ evidenceKind: "argument", functionShape: "inline", file: "src/cache.rs", function: fn("f:init"), receiver: { text: "new", state: "external", package: "once_cell", resultBound: true } }),
      rev({ evidenceKind: "decorator", attributePath: "instrument", file: "src/store.rs", function: fn("f:storeGet"), reachedThroughTrait: true, receiver: { text: "instrument", state: "external", package: "tracing-attributes" } }),
      rev({ evidenceKind: "decorator", attributePath: "instrument", file: "src/m.rs", function: fn("f:shown"), receiver: { text: "instrument", state: "external", package: "tracing-attributes" } }),
      rev({ evidenceKind: "argument", functionShape: "reference", file: "src/m.rs", function: fn("f:shown"), holder: fn("f:svc"), receiver: { text: "with_state", state: "external", package: "axum", resultBound: true } }),
      rev({ evidenceKind: "decorator", attributePath: "post", file: "src/api.rs", function: fn("f:called"), receiver: { text: "post", state: "unresolved" } }),
    ],
  });
  const j = buildJourneys(root);
  const by = (id: string) => j.journeys.find((x) => x.entry.function.symbolId === id);
  const home = by("f:home")!;
  assert.equal(home.entry.label, "handed to axum (get) in router", "registered inside a router reachable from main");
  assert.deepEqual(home.entry.registeredIn, { function: "router", symbolId: "f:router", file: "src/router.rs", line: 7 });
  assert.ok(by("f:twice"), "registered under two methods is still registered");
  assert.ok(!by("f:closure"), "an inline closure inside a function is not a derived entry");
  assert.ok(!by("f:orphanRoute"), "a router no entry reaches gives no derived entry");
  assert.ok(!by("f:cached") && !by("f:init"), "a bound result (get_or_init, Lazy::new) hands back a value, not a way in");
  assert.ok(!by("f:storeGet"), "a decorated method the repo reaches through its trait is not a way in");
  assert.ok(!by("f:shown"), "a decorated function handed over somewhere else is not a way in by its decorator");
  assert.equal(by("f:called")?.entry.tier, "attribute_unresolved", "a route attribute stays an entry even when other code calls the function");
  assert.equal(j.counts.rust!.derivedEntries, 2);
  assert.equal(j.counts.rust!["handoffNotEntry.resultBound"], 1);
  assert.equal(j.counts.rust!["handoffNotEntry.reachedThroughTrait"], 1);
  assert.equal(j.counts.rust!["handoffNotEntry.handedElsewhere"], 1);
  assert.equal(JSON.stringify(buildJourneys(root)), JSON.stringify(j), "deterministic");

  const ts = buildJourneys(runRoot("r4-ts", "typescript", "scip_typescript", {
    evidence: true, edges: [],
    entries: [
      ev({ evidenceKind: "argument", functionShape: "inline", file: "src/button.tsx", function: fn("f:render"), receiver: { text: "forwardRef", state: "external", package: "@types/react", resultBound: true } }),
      ev({ evidenceKind: "argument", functionShape: "inline", file: "src/rpc.ts", function: fn("f:resolver"), receiver: { text: "query", state: "external", package: "@trpc/server" } }),
    ],
  }));
  assert.deepEqual(ts.journeys.map((x) => x.entry.function.name), ["resolver"], "tRPC stays; forwardRef does not");
}

// ---------- 4c. Calls pass: a decorated method in a macro-built impl is reached through its trait ----------
{
  const root = path.join(tmp, "trait-run");
  const lr = path.join(root, "language-substrate", "rust");
  const sym = (id: string, file: string, kind: string, name: string, line: number, scipSymbol?: string) => ({ symbolId: id, path: file, symbolKind: kind, symbolName: name, sourceLocation: { startLine: line, startColumn: 1, endLine: line + 2, endColumn: 2 }, ...(scipSymbol ? { scipSymbol } : {}) });
  nd(path.join(lr, "merged", "v1", "language_symbols.ndjson"), [
    sym("s:route", "src/api.rs", "function", "route", 1, "rust-analyzer cargo app 0.1.0 api/route()."),
    sym("s:tget", "src/store.rs", "method", "get", 1, "rust-analyzer cargo app 0.1.0 store/Store#get()."),
    sym("s:iget", "src/sqlite.rs", "method", "get", 3),       // #[async_trait] impl: no SCIP symbol
    sym("s:iput", "src/sqlite.rs", "method", "put", 7),       // same impl, never called through the trait
  ]);
  nd(path.join(lr, "merged", "v1", "language_calls.ndjson"), [{ path: "src/api.rs", calleeText: "get", sourceLocation: { startLine: 2, startColumn: 5 }, resolvedCalleeSymbolId: "s:tget", resolutionState: "resolved" }]);
  const dec = (line: number) => ({ schemaVersion: "akasha.language_entry_evidence.v1", language: "rust", path: "src/sqlite.rs", testFile: false, evidenceKind: "decorator", attributePath: "instrument", anchor: { startLine: line, startColumn: 14 }, line, functionRange: { startLine: line, startColumn: 5 }, receiver: { text: "instrument", rootIdentifier: "instrument", occurrenceRange: { startLine: line - 1, startColumn: 7 } }, implTrait: "Store" });
  nd(path.join(lr, "base", "v1", "language_entry_evidence.ndjson"), [dec(3), dec(7)]);
  buildCallsForRun(root);
  const rows = fs.readFileSync(path.join(root, "calls", "v1", "calls_entry_evidence.ndjson"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => [r.function.name, Boolean(r.reachedThroughTrait)]), [["get", true], ["put", false]], "Store#get() is called, Store#put() is not");
}

// ---------- 5. Python: typed refusal, with or without semantic calls ----------
const shapes = {
  edges: [["f:main", "f:create", 1, 2], ["f:view", "f:svc", 1, 3], ["f:svc", "f:a", 1, 4], ["f:a", "f:b", 1, 5], ["f:b", "f:a", 1, 6]] as Edge[],
  writes: [["f:create", "users", "create", 9]] as Array<[string, string, string, number]>,
};
const py = buildJourneys(runRoot("py", "python", "python_ast", { evidence: false, ...shapes }));
assert.equal(py.journeys.length, 0);
assert.equal(py.languages[0]!.status, "not_supported");
assert.match(py.languages[0]!.reasons.join(" | "), /python_ast \(syntax tier\)/);
assert.match(py.languages[0]!.reasons.join(" | "), /no containing Python function/);
const pySemantic = buildJourneys(runRoot("py-sem", "python", "scip_python", { evidence: false, ...shapes }));
assert.equal(pySemantic.languages[0]!.status, "not_supported", "semantic Python calls are not enough without entry evidence");
assert.match(pySemantic.languages[0]!.reasons.join(" | "), /does not emit entry evidence/);
assert.equal(journeysResponse(py, {}).code, "JOURNEYS_LANGUAGE_NOT_SUPPORTED");
assert.match(journeysResponse(py, {}).reason, /^python: /);

fs.rmSync(tmp, { recursive: true, force: true });
console.log("understand-journeys-v1-test: ok");
