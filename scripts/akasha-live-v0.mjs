#!/usr/bin/env node
/*
 * AKASHA-LIVE-V0 — harness-agnostic entrypoint wiring the assembled pipeline into live agent sessions.
 * ASSEMBLY ONLY. Components reused VERBATIM (no edits): router (routerExtract + resolveAnchor from
 * akasha-pipeline-v0.mjs = gpt-5.4-mini extract + deterministic gate + precision fixes), gateDecision
 * (spawn-gate-harness-v0.mjs), pack compiler (akasha-ops who-calls, minimal profile), verifier
 * (akasha-ops edit-check). Substrate = merge-twin-fixed merged/v1.
 *
 * Harness-agnostic core verbs (explicit args, no harness assumptions):
 *   akasha-live route  --run <runRoot> --lang <ts|rust|py> --prompt <text> [--cwd <scratch>] [--pack-out <f>]
 *   akasha-live topup  --run <runRoot> --lang <..>          --diff <file>
 *   akasha-live verify --run <runRoot> --lang <..>          --diff <file>
 * Claude adapters (read Claude Code hook stdin JSON, emit hookSpecificOutput, ALWAYS exit 0 — never block):
 *   akasha-live hook-route | hook-topup | hook-verify
 *
 * Failure honesty: router/api down or parse fail -> decision:"silent" degraded, session proceeds bare, logged.
 *   verifier failure -> report:"absent" logged. NOTHING here ever blocks the user (all adapters exit 0).
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
// PREPUBLISH-V0 / PUBLISH-AUDIT finding #1. These two research harnesses were STATIC imports, so esbuild
// inlined them into the published bin — shipping an author's absolute checkout path
// path, 4 occurrences) AND module-scope reads of census/design files under agent-context-readiness/, which
// the tarball does not contain. On a user machine the LLM-router fallback would therefore ENOENT on a path
// that names a stranger's home directory. They are now resolved at RUNTIME from a computed specifier, so
// esbuild cannot inline them: present in the dev checkout, cleanly absent in the package, where the router
// path degrades through the module's existing failure-honesty contract (silent + journalled, never blocks).
const HARNESSES = {
  pipeline: "agent-context-readiness/akasha-pipeline-v0/akasha-pipeline-v0.mjs",
  spawnGate: "agent-context-readiness/efficiency-general-v0/spawn-gate-harness-v0.mjs",
};
const harnessCache = new Map();
async function harness(key) {
  if (harnessCache.has(key)) return harnessCache.get(key);
  let mod = null;
  try {
    const abs = path.join(AKASHA, HARNESSES[key]);
    if (fs.existsSync(abs)) mod = await import(pathToFileURL(abs).href);
  } catch { mod = null; }   // unshipped in the published package: absence is expected, not an error
  harnessCache.set(key, mod);
  return mod;
}

const AKASHA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUNDLE = path.join(AKASHA, "dist", "akasha-ops-v0.cjs"); // akasha-ops bundle (who-calls / edit-check verbs)
const CALLER_FLOOR = 5;   // spawn-gate default (verbatim)
const PACK_PROFILE = "minimal"; // pipeline default (verbatim)
const slash = (v) => String(v || "").replaceAll("\\", "/");
const LANG_ALIAS = { ts: "typescript", js: "typescript", typescript: "typescript", py: "python", python: "python", rs: "rust", rust: "rust" };

const ops = (op, a) => { const r = spawnSync("node", [BUNDLE, op, ...a], { encoding: "utf8", windowsHide: true, maxBuffer: 1 << 30, timeout: 15 * 60 * 1000 }); if (r.status !== 0) throw new Error("ops " + op + " failed: " + (r.stderr || r.stdout || r.error?.message || "").slice(-300)); return String(r.stdout || ""); };
const symbolsPath = (runRoot, lang) => path.join(runRoot, "language-substrate", lang, "merged", "v1", "language_symbols.ndjson");

// PACK compiler — akasha-ops who-calls, minimal profile, IDENTICAL args to akasha-pipeline-v0.buildPack (verbatim).
function buildPack(runRoot, def, dest) {
  ops("who-calls", ["--run", runRoot, "--file", def.file, "--line", String(def.line || 1), "--limit", "5000", "--profile", PACK_PROFILE, "--out", dest]);
  const body = JSON.parse(fs.readFileSync(dest, "utf8"));
  return { file: path.basename(dest), def, hop1: (body.hop1 || []).length, total: body.limits?.hop1?.total ?? (body.hop1 || []).length, servedFiles: [def.file, ...(body.hop1 || []).map((r) => slash(r.callerDefFile))], sameNameOtherDefs: body.sameNameOtherDefsCount ?? 0, tokenEstimate: body.size?.tokenEstimate, body };
}
// pack -> concise injectable text (<=10k chars for additionalContext).
function packToContext(anchor, pack) {
  const callers = (pack.body.hop1 || []).slice(0, 60).map((r) => `  ${slash(r.callerDefFile)}:${r.callerDefLine}  ${r.callerName || ""}`).join("\n");
  const more = pack.total > 60 ? `\n  … +${pack.total - 60} more (see pack.json)` : "";
  return `AKASHA verified caller analysis for \`${anchor}\` (proven_static, ${pack.total} distinct callers, ${new Set((pack.body.hop1 || []).map((r) => r.callerDefFile)).size} files). These rows are proven — no re-verification needed; update every one.\n${callers}${more}\n[collision: sameNameOtherDefs=${pack.sameNameOtherDefs}]`.slice(0, 9800);
}

/* ===================== CORE VERBS (harness-agnostic) ===================== */
export async function route({ runRoot, lang, prompt, cwd, packOut }) {
  const t0 = Date.now();
  const scratch = cwd || path.join(AKASHA, ".tmp", "live-router-cwd");
  try { fs.mkdirSync(scratch, { recursive: true }); } catch { /* codex --cd needs the dir; failure -> handled below */ }
  const pipeline = await harness("pipeline");
  if (!pipeline?.routerExtract) {
    // Not shipped in the installed package. The deterministic fast path (which needs no harness) still
    // serves every anchored prompt; this fallback simply stands down, and says so.
    return { decision: "silent", degraded: true, reason: "router_harness_unavailable", routerWallMs: Date.now() - t0 };
  }
  let ext;
  try { ext = pipeline.routerExtract(prompt, scratch); }
  catch (e) { return { decision: "silent", degraded: true, reason: "router_exception", error: String(e).slice(0, 200), routerWallMs: Date.now() - t0 }; }
  const routerWallMs = Date.now() - t0;
  if (ext.error) return { decision: "silent", degraded: true, reason: ext.error, routerWallMs }; // FAILURE HONESTY: api/parse down -> bare
  const syms = symbolsPath(runRoot, lang);
  if (!fs.existsSync(syms)) return { decision: "silent", degraded: true, reason: "no_substrate", routerWallMs };
  const fired = [];
  for (const a of ext.anchors || []) { const g = await pipeline.resolveAnchor(a, syms); if (g.kind === "FIRE") fired.push({ ...a, def: g.definition }); }
  if (fired.length === 0) return { decision: "silent", none: Boolean(ext.none), anchors: (ext.anchors || []).map((a) => a.name), routerWallMs };
  const dest = packOut || path.join(AKASHA, ".tmp", "live-pack.json");
  let pack;
  try { pack = buildPack(runRoot, fired[0].def, dest); }
  catch (e) { return { decision: "silent", degraded: true, reason: "pack_build_failed", error: String(e).slice(0, 200), routerWallMs }; }
  return { decision: "inject", anchor: fired[0].name, def: fired[0].def, hop1: pack.hop1, total: pack.total, packFile: dest, context: packToContext(fired[0].name, pack), routerWallMs };
}

export function editCheck(runRoot, diffFile) {
  const out = diffFile + ".editcheck.json";
  ops("edit-check", ["--run", runRoot, "--diff", diffFile, "--limit", "500", "--profile", "consume", "--out", out]);
  const body = JSON.parse(fs.readFileSync(out, "utf8")); const ft = body.fileTable;
  const fileFor = (r) => slash(r.file || (Number.isInteger(r.fileRef) ? ft?.[r.fileRef] || "" : ""));
  return (body.changedDefinitions || []).map((r) => ({ file: fileFor(r), line: Number(r.line), name: r.name, callerTotal: Number(r.callerTotal || 0) }));
}
export async function topup({ runRoot, diff }) {
  let changed;
  try { changed = editCheck(runRoot, diff); } catch (e) { return { decision: "none", degraded: true, error: String(e).slice(0, 200) }; }
  const spawnGate = await harness("spawnGate");
  if (!spawnGate?.gateDecision) return { decision: "none", degraded: true, reason: "spawn_gate_harness_unavailable" };
  const gd = spawnGate.gateDecision(changed, CALLER_FLOOR); // spawn-gate, verbatim
  if (!gd.gateFired) return { decision: "none", reason: gd.reason };
  const dest = path.join(AKASHA, ".tmp", "live-topup-pack.json");
  try { const pack = buildPack(runRoot, gd.eligible[0], dest); return { decision: "topup", anchor: gd.eligible[0].name, total: pack.total, packFile: dest, context: packToContext(gd.eligible[0].name, pack) }; }
  catch (e) { return { decision: "none", degraded: true, error: String(e).slice(0, 200) }; }
}
export function verify({ runRoot, diff }) {
  let changed;
  try { changed = editCheck(runRoot, diff); } catch (e) { return { report: "absent", degraded: true, error: String(e).slice(0, 200) }; } // FAILURE HONESTY: verifier down -> absent, never block
  const eligible = changed.filter((r) => r.callerTotal >= CALLER_FLOOR);
  return { report: "present", changedDefinitions: changed.length, eligible: eligible.length, eligibleRows: eligible.slice(0, 20) };
}

/* ===================== LIVE-POLISH-V0: state + name-index cache + deterministic fast path + async fallback =====
 * All on existing components: the SAME exact-name gate rule (1 def = FIRE, >1 = collision), the SAME precision-fix-1
 * prompt stripping, the SAME gpt-5.4-mini router (now async on miss), the SAME who-calls pack + edit-check verifier.
 * live-state persists served set / last-verified diff hash / a deferred async-router result across per-process hooks.
 */
const stateDir = (cwd) => path.join(cwd, ".akasha", "live-state");
function readState(cwd) { try { return JSON.parse(fs.readFileSync(path.join(stateDir(cwd), "state.json"), "utf8")); } catch { return { servedFiles: [], lastVerifiedHash: null, deferred: null, anchor: null }; } }
function writeState(cwd, s) { try { fs.mkdirSync(stateDir(cwd), { recursive: true }); fs.writeFileSync(path.join(stateDir(cwd), "state.json"), JSON.stringify(s)); } catch { /* never throw in a hook */ } }
const hashOf = (s) => crypto.createHash("sha256").update(String(s || "")).digest("hex").slice(0, 16);
const gitDiff = (cwd) => { try { return spawnSync("git", ["-c", "safe.directory=" + slash(cwd), "-C", cwd, "diff"], { encoding: "utf8", maxBuffer: 1 << 28 }).stdout || ""; } catch { return ""; } };

// Cached symbol-name index {name:[{file,line,symbolId}]} for one (runRoot,lang). Built once; invalidated on symbols mtime.
// ROUTER-LANGUAGE-RESOLUTION-V0: build the index across EVERY language stratum the run root declares,
// not the single `lang` recorded in live.json. On a multi-stack repo (e.g. rust crates + a TS test
// client) the configured lang missed every anchor defined in the other stratum, so the pack never fired
// and live degraded to silence — the same defect that cost the transfer run two full trials. Merging the
// strata also makes a name defined in two languages a COLLISION (count > 1), so it stands down rather
// than guessing a language: fail closed, same rule as lib/akasha-anchor-resolution-v0.
function liveStrata(runRoot) {
  const out = new Set();
  try { for (const e of fs.readdirSync(path.join(runRoot, "language-substrate"), { withFileTypes: true })) if (e.isDirectory()) out.add(e.name); } catch { /* none */ }
  return out.size ? [...out].sort() : [];
}
function nameIndex(runRoot, lang, cwd) {
  const strata = liveStrata(runRoot);
  const paths = (strata.length ? strata : [lang]).map((l) => symbolsPath(runRoot, l)).filter((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
  const syms = paths[0] || symbolsPath(runRoot, lang);
  const cacheF = path.join(stateDir(cwd), `name-index-${(strata.length ? strata : [lang]).join("+")}.json`);
  try {
    const newest = Math.max(...paths.map((p) => fs.statSync(p).mtimeMs));
    const cmt = fs.existsSync(cacheF) ? fs.statSync(cacheF).mtimeMs : 0;
    if (cmt >= newest) return JSON.parse(fs.readFileSync(cacheF, "utf8"));
  } catch { /* rebuild */ }
  // Collapsed index {name:[file,line,symbolId,count,callableCount]}. count = ALL same-name symbols (faithful to
  // resolveAnchor's collision rule); callableCount = how many are function/method. FIRE only when count===1 AND the
  // sole def is callable — this reproduces the gate's single-exact-def rule PLUS the router's function-anchor
  // semantic filter (so generic prose nouns like "In" that resolve to a non-callable `symbol` are dropped, and a
  // genuine collision like `when` (function + struct-field) stays a collision -> async fallback).
  const idx = {};
  for (const l of paths.flatMap((sp) => fs.readFileSync(sp, "utf8").split(/\r?\n/))) { if (!l) continue; let o; try { o = JSON.parse(l); } catch { continue; } const n = o.symbolName; if (!n) continue; const callable = CALLABLE_KIND.has(o.symbolKind) ? 1 : 0; const e = idx[n]; if (e) { e[3]++; e[4] += callable; if (callable && e[5] === 0) { const loc2 = o.definitionLocation || o.sourceLocation || {}; e[0] = slash(o.path); e[1] = Number(loc2.startLine) || 1; e[2] = o.symbolId; e[5] = 1; } continue; } const loc = o.definitionLocation || o.sourceLocation || {}; idx[n] = [slash(o.path), Number(loc.startLine) || 1, o.symbolId, 1, callable, callable]; }
  try { fs.mkdirSync(stateDir(cwd), { recursive: true }); fs.writeFileSync(cacheF, JSON.stringify(idx)); } catch { /* cache best-effort */ }
  return idx;
}
const CALLABLE_KIND = new Set(["function", "method", "associated_function", "associated-function", "fn"]);
// Candidate identifiers from prompt — precision-fix-1 stripping (fenced ``` + inline `...` containing call syntax dropped).
function candidateIdentifiers(promptText) {
  let prose = String(promptText || "").replace(/```[\s\S]*?```/g, " ");
  prose = prose.replace(/`([^`]*)`/g, (_m, inner) => (/[()]/.test(inner) ? " " : inner));
  return [...new Set((prose.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) || []))];
}
// Deterministic gate over the cached index — SAME rule as resolveAnchor (single exact-name def = FIRE; >1 = collision skip).
function deterministicFire(promptText, idx) {
  for (const tok of candidateIdentifiers(promptText)) { const e = idx[tok]; if (e && e[3] === 1 && e[4] === 1) return { name: tok, def: { file: e[0], line: e[1], symbolId: e[2] } }; } // count===1 AND that def is callable = FIRE
  return null;
}
// Pack CACHE (existing who-calls compiler; result cached by anchor symbolId). Build once (~seconds on a big substrate,
// dominated by the who-calls collision scan) -> repeat anchors are ~0ms. Invalidated on symbols mtime.
function cachedPack(runRoot, lang, def, cwd) {
  const key = hashOf((def.symbolId || def.file + ":" + def.line) + "|" + PACK_PROFILE);
  const cacheF = path.join(stateDir(cwd), `pack-${key}.json`);
  try { const smt = fs.statSync(symbolsPath(runRoot, lang)).mtimeMs, cmt = fs.existsSync(cacheF) ? fs.statSync(cacheF).mtimeMs : 0; if (cmt >= smt) { const c = JSON.parse(fs.readFileSync(cacheF, "utf8")); return { ...c, cached: true }; } } catch { /* rebuild */ }
  const pack = buildPack(runRoot, def, path.join(cwd, ".akasha", "live-pack.json"));
  const out = { context: packToContext(def.name || def.symbolId, pack), servedFiles: pack.servedFiles.map(slash), total: pack.total, cached: false };
  try { fs.mkdirSync(stateDir(cwd), { recursive: true }); fs.writeFileSync(cacheF, JSON.stringify(out)); } catch { /* best-effort */ }
  return out;
}
// Spawn the gpt-5.4-mini router DETACHED (async fallback) — hook returns immediately; result lands in live-state.deferred.
function spawnDetachedRouter(cwd, runRoot, lang, prompt) {
  const promptFile = path.join(stateDir(cwd), "async-prompt.txt");
  fs.mkdirSync(stateDir(cwd), { recursive: true }); fs.writeFileSync(promptFile, prompt);
  const child = spawn(process.execPath, [slash(path.join(AKASHA, "scripts", "akasha-live-v0.mjs")), "_async-route", "--run", runRoot, "--lang", lang, "--cwd", cwd, "--prompt-file", promptFile], { detached: true, windowsHide: true, stdio: "ignore" }); // detached:true survives the hook process exit (Windows + posix)
  child.unref();
}
async function asyncRoute(cwd, runRoot, lang, promptFile) {
  const prompt = fs.readFileSync(promptFile, "utf8");
  const r = await route({ runRoot, lang, prompt, cwd: path.join(cwd, ".akasha", "live-router-cwd") });
  const st = readState(cwd);
  if (r.decision === "inject") { st.deferred = { ready: true, context: r.context, anchor: r.anchor, servedFiles: r.def ? [slash(r.def.file)] : [] }; st.anchor = r.anchor; st.servedFiles = [...new Set([...(st.servedFiles || []), ...(r.def ? [slash(r.def.file)] : [])])]; }
  else st.deferred = { ready: true, silent: true };
  writeState(cwd, st);
  journal(cwd, { hook: "async-route", decision: r.decision, anchor: r.anchor, total: r.total, routerWallMs: r.routerWallMs, degraded: r.degraded, deferredReady: true });
}
// Consume a ready deferred async-router result (inject its context, fold served files). Returns context string or null.
function consumeDeferred(cwd, st) {
  if (!st.deferred?.ready) return null;
  const d = st.deferred; st.deferred = null;
  if (d.silent) { writeState(cwd, st); return null; }
  st.servedFiles = [...new Set([...(st.servedFiles || []), ...(d.servedFiles || [])])]; st.anchor = d.anchor; writeState(cwd, st);
  return d.context || null;
}

/* ===================== CLAUDE HOOK ADAPTERS (stdin JSON -> hookSpecificOutput, exit 0) ===================== */
function readStdin() { try { return fs.readFileSync(0, "utf8"); } catch { return ""; } }
function liveConfig(cwd) { // .akasha/live.json written by `akasha init --live`
  const p = path.join(cwd || process.cwd(), ".akasha", "live.json");
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}
// FIX 1, logged deviation: this file must stay runnable by `node scripts/akasha-live-v0.mjs` (dev-mode
// hooks + the detached async router), so it cannot statically import the TypeScript emitter. It mirrors
// the emitter's two rules — bin name from the installed manifest, and the forbidden-shape assertion —
// and selftest [9] pins these helpers to lib/akasha-command-emitter-v0 by comparing their output.
const FORBIDDEN_HINT = /\b(?:pnpm|npm\s+run|yarn|bun)\s+[a-z0-9@._-]*:[a-z0-9:._-]+|\bakasha:[a-z0-9:._-]+|\btsx\b/i;
function liveBinName() {
  if (process.env.AKASHA_BIN_NAME) return process.env.AKASHA_BIN_NAME;
  const starts = [process.env.AKASHA_DIST_DIR, process.argv[1] ? path.dirname(path.resolve(process.argv[1])) : null].filter(Boolean);
  for (const start of starts) {
    let dir = start;
    for (let i = 0; i < 6; i++) {
      const pkg = path.join(dir, "package.json");
      if (fs.existsSync(pkg)) {
        try {
          const bin = JSON.parse(fs.readFileSync(pkg, "utf8"))?.bin;
          if (bin && typeof bin === "object") { const k = Object.keys(bin); if (k.length) return k[0]; }
        } catch { /* keep walking */ }
      }
      const up = path.dirname(dir); if (up === dir) break; dir = up;
    }
  }
  return "akasha";
}
function akashaHint(rest) {
  const s = `${liveBinName()} ${rest}`.trim();
  if (FORBIDDEN_HINT.test(s)) throw new Error("AKASHA_EMITTER_REJECTED [live hint]: " + s);
  return s;
}
const liveInstallHint = (runRoot, lang) => akashaHint(`live-install --run "${slash(runRoot)}" --lang ${lang || "typescript"} --yes`);

const journalPath = (cwd) => path.join(cwd || process.cwd(), ".akasha", "live-journal.jsonl");
function journal(cwd, row) { try { const d = path.join(cwd || process.cwd(), ".akasha"); fs.mkdirSync(d, { recursive: true }); fs.appendFileSync(journalPath(cwd), JSON.stringify({ ts: new Date().toISOString(), ...row }) + "\n"); } catch { /* never throw */ } }

// UX-FIX-WAVE-V0 / FIX 3. "Is live working?" must be answerable by reading one file. The log is created
// at INSTALL time (not on first fire), so an empty-but-present log is itself evidence: hooks are wired and
// have never fired. Pre-fix, absence of the log was ambiguous between "never installed", "never fired",
// and "fired silently".
function readJournal(cwd) {
  try { return fs.readFileSync(journalPath(cwd), "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { malformed: l.slice(0, 120) }; } }); } catch { return []; }
}
// Lockstep with lib/akasha-run-root-resolver-v0.inspectRunRoot (kept local so this .mjs stays standalone
// when invoked directly as a hook). If that readiness rule changes, change both — selftest [8] pins them.
function runRootReady(runRoot) {
  try { const st = fs.statSync(path.join(runRoot, "calls", "v1", "calls_edges.ndjson")); return st.isFile() && st.size > 0; } catch { return false; }
}
const emit = (event, additionalContext) => { process.stdout.write(JSON.stringify(additionalContext ? { hookSpecificOutput: { hookEventName: event, additionalContext } } : {}) + "\n"); };

async function hookRoute() {
  const t0 = Date.now();
  let j = {}; try { j = JSON.parse(readStdin() || "{}"); } catch { /* keep {} */ }
  const cwd = j.cwd || process.cwd();
  const prompt = j.prompt ?? j.user_input ?? j.input ?? ""; // defensive: field name varies by CC version
  const cfg = liveConfig(cwd);
  if (!cfg?.runRoot || !prompt) { journal(cwd, { hook: "route", skipped: !cfg?.runRoot ? "no_live_config" : "no_prompt" }); return emit("UserPromptSubmit"); }
  // FIX 3: install-time probe. Proves the round trip (spawn -> stdin -> journal -> hook JSON) without
  // spending a single model call: it never reaches the async router below.
  if (process.env.AKASHA_LIVE_PROBE === "1") {
    journal(cwd, { hook: "route", path: "probe", decision: "probe_ok", runRoot: cfg.runRoot, runRootReady: runRootReady(cfg.runRoot), wallMs: Date.now() - t0 });
    return emit("UserPromptSubmit");
  }
  const lang = LANG_ALIAS[cfg.lang || "typescript"] || "typescript";
  const st = { servedFiles: [], lastVerifiedHash: null, deferred: null, anchor: null }; // NEW TASK: reset served set + drop stale deferred
  // FIX 1a: DETERMINISTIC FAST PATH FIRST — no LLM, ~0ms. Candidates ∩ cached name index, exact-name gate rule.
  let idx = {}; try { idx = nameIndex(cfg.runRoot, lang, cwd); } catch { /* fall through to async */ }
  const hit = deterministicFire(prompt, idx);
  if (hit) {
    let pk; try { pk = cachedPack(cfg.runRoot, lang, { ...hit.def, name: hit.name }, cwd); }
    catch (e) { journal(cwd, { hook: "route", path: "deterministic", decision: "silent", error: String(e).slice(0, 150), wallMs: Date.now() - t0 }); writeState(cwd, st); return emit("UserPromptSubmit"); }
    st.servedFiles = pk.servedFiles; st.anchor = hit.name; writeState(cwd, st);
    journal(cwd, { hook: "route", path: "deterministic", decision: "inject", anchor: hit.name, total: pk.total, packCached: pk.cached, wallMs: Date.now() - t0 });
    return emit("UserPromptSubmit", pk.context);
  }
  // FIX 1b: miss/ambiguous -> gpt-5.4-mini router ASYNC (detached). Hook returns immediately; result injects on next hook.
  writeState(cwd, st);
  try { spawnDetachedRouter(cwd, cfg.runRoot, lang, prompt); journal(cwd, { hook: "route", path: "llm_async", decision: "inject_deferred", wallMs: Date.now() - t0 }); }
  catch (e) { journal(cwd, { hook: "route", path: "llm_async", decision: "silent", error: String(e).slice(0, 150), wallMs: Date.now() - t0 }); }
  return emit("UserPromptSubmit"); // never blocks — deferred router result lands on the next hook opportunity
}
function hookTopup() {
  let j = {}; try { j = JSON.parse(readStdin() || "{}"); } catch { /* keep */ }
  const cwd = j.cwd || process.cwd(); const cfg = liveConfig(cwd);
  if (!cfg?.runRoot) { journal(cwd, { hook: "topup", skipped: "no_live_config" }); return emit("PostToolUse"); }
  const st = readState(cwd);
  // deferred async-router result lands on the first hook after it's ready (here, on an edit)
  const deferredCtx = consumeDeferred(cwd, st);
  if (deferredCtx) { journal(cwd, { hook: "topup", injectedDeferred: true, anchor: st.anchor }); return emit("PostToolUse", deferredCtx); }
  // FIX 3: served-set dedup + pack cache. Edits within the persisted served set skip — NO who-calls rebuild.
  const diff = path.join(cwd, ".akasha", "live-topup.diff");
  let changed;
  try { fs.mkdirSync(path.dirname(diff), { recursive: true }); fs.writeFileSync(diff, gitDiff(cwd)); changed = editCheck(cfg.runRoot, diff); }
  catch (e) { journal(cwd, { hook: "topup", error: String(e).slice(0, 200) }); return emit("PostToolUse"); }
  const served = new Set(st.servedFiles || []);
  const outside = changed.filter((r) => r.callerTotal >= CALLER_FLOOR && !served.has(slash(r.file)));
  if (outside.length === 0) { journal(cwd, { hook: "topup", decision: "skip_within_served_set", cached: true }); return emit("PostToolUse"); } // no rebuild
  // new anchor OUTSIDE served set -> build once, cache, extend served set
  let pack; try { pack = buildPack(cfg.runRoot, { file: outside[0].file, line: outside[0].line || 1 }, path.join(cwd, ".akasha", "live-topup-pack.json")); }
  catch (e) { journal(cwd, { hook: "topup", decision: "none", error: String(e).slice(0, 200) }); return emit("PostToolUse"); }
  st.servedFiles = [...new Set([...served, ...pack.servedFiles.map(slash)])]; writeState(cwd, st);
  journal(cwd, { hook: "topup", decision: "topup", anchor: outside[0].name, total: pack.total, servedSetExtended: true });
  return emit("PostToolUse", packToContext(outside[0].name, pack));
}
function hookVerify() {
  let j = {}; try { j = JSON.parse(readStdin() || "{}"); } catch { /* keep */ }
  const cwd = j.cwd || process.cwd(); const cfg = liveConfig(cwd);
  if (!cfg?.runRoot) { journal(cwd, { hook: "verify", skipped: "no_live_config" }); return emit("Stop"); }
  const st = readState(cwd);
  // a deferred async-router result can also land on Stop (if the agent never edited)
  const deferredCtx = consumeDeferred(cwd, st);
  if (deferredCtx) { journal(cwd, { hook: "verify", injectedDeferred: true, anchor: st.anchor }); return emit("Stop", deferredCtx); }
  // FIX 2: final-stop guard. Identical working-tree diff since last verify -> skip (verify runs once per stable diff, not per turn).
  const raw = gitDiff(cwd); const h = hashOf(raw);
  if (h === st.lastVerifiedHash) { journal(cwd, { hook: "verify", skipped: "identical_diff", report: "unchanged" }); return emit("Stop"); }
  const diff = path.join(cwd, ".akasha", "live-verify.diff");
  let r; try { fs.mkdirSync(path.dirname(diff), { recursive: true }); fs.writeFileSync(diff, raw); r = verify({ runRoot: cfg.runRoot, diff }); }
  catch (e) { journal(cwd, { hook: "verify", report: "absent", error: String(e).slice(0, 200) }); return emit("Stop"); } // never block stop
  st.lastVerifiedHash = h; writeState(cwd, st);
  journal(cwd, { hook: "verify", report: r.report, changed: r.changedDefinitions, eligible: r.eligible });
  const ctx = r.report === "present"
    ? `AKASHA verifier: ${r.changedDefinitions} changed definition(s); ${r.eligible} have >=${CALLER_FLOOR} callers${r.eligible ? " — confirm every caller was updated:\n" + r.eligibleRows.map((e) => `  ${e.file}:${e.line} ${e.name} (${e.callerTotal} callers)`).join("\n") : "."}`
    : undefined; // absent -> no context, logged only, does not block
  return emit("Stop", ctx);
}

/* ===================== akasha init --live : settings merge (init-v0 never-clobber pattern) ===================== */
// UX-FIX-WAVE-V0 / FIX 3 — ROOT CAUSE of "live is invisible and inert" (audit F6).
// The hook command was ALWAYS `node "<AKASHA>/scripts/akasha-live-v0.mjs" <verb>`. In an installed
// package `scripts/` does not exist (the tarball ships dist/ + skills/ only), so every hook invoked a
// missing file: UserPromptSubmit fired ZERO times, no log was written, and the user saw nothing —
// indistinguishable from akasha not being installed. In packaged mode the hook must go through the
// bundled bin, which is also the only file guaranteed to be present.
function liveHookTarget() {
  const dist = process.env.AKASHA_DIST_DIR;
  if (dist) {
    const bundle = path.join(dist, "akasha-cli-v0.cjs");
    if (fs.existsSync(bundle)) return { kind: "packaged", file: slash(bundle), argvFor: (v) => [bundle, `live-${v}`], command: (v) => `node "${slash(bundle)}" live-${v}` };
  }
  const src = path.join(AKASHA, "scripts", "akasha-live-v0.mjs");
  const kind = fs.existsSync(src) ? "source" : "unresolved";
  return { kind, file: slash(src), argvFor: (v) => [src, v], command: (v) => `node "${slash(src)}" ${v}` };
}

// FIX 3: binding success requires a PROBE ROUND-TRIP, not the presence of config. Runs the real hook
// binary with a synthetic UserPromptSubmit payload and requires (a) valid hook JSON on stdout and (b) a
// fresh journal line. AKASHA_LIVE_PROBE keeps the probe free: no LLM router is ever spawned for it.
function probeHookRoundTrip(target, cwd) {
  const before = readJournal(cwd).length;
  let r;
  try {
    r = spawnSync(process.execPath, target.argvFor("hook-route"), {
      input: JSON.stringify({ cwd: slash(cwd), prompt: "__akasha_live_probe__" }),
      encoding: "utf8", windowsHide: true, timeout: 60_000,
      env: { ...process.env, AKASHA_LIVE_PROBE: "1" },
    });
  } catch (e) { return { ok: false, reason: "probe_spawn_failed", detail: String(e).slice(0, 200) }; }
  if (r.error) return { ok: false, reason: "probe_spawn_failed", detail: String(r.error).slice(0, 200) };
  if (r.status !== 0) return { ok: false, reason: "hook_exited_nonzero", detail: `exit=${r.status} ${String(r.stderr || "").slice(0, 200)}` };
  let parsed = null;
  try { parsed = JSON.parse(String(r.stdout || "").trim() || "{}"); } catch { return { ok: false, reason: "hook_stdout_not_json", detail: String(r.stdout || "").slice(0, 200) }; }
  const after = readJournal(cwd).length;
  if (after <= before) return { ok: false, reason: "hook_wrote_no_journal_line", detail: `journal lines ${before} -> ${after}` };
  return { ok: true, reason: "probe_round_trip_ok", journalLines: after, hookAcceptedStdin: parsed !== null };
}

/** The sole run root in this repo with a proven CALLS layer, or null (0 or >1 → caller must choose). */
function autoResolveReadyRunRoot(target) {
  try {
    const topo = path.join(target, ".akasha", "topology");
    const ready = fs.readdirSync(topo, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(topo, d.name))
      .filter(runRootReady);
    return ready.length === 1 ? slash(ready[0]) : null;
  } catch { return null; }
}

/** Sibling run roots of `runRoot` that DO carry a proven CALLS layer (offered when the chosen one is degraded). */
function readySiblings(runRoot) {
  try {
    const parent = path.dirname(runRoot);
    return fs.readdirSync(parent, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(parent, d.name))
      .filter((p) => slash(p) !== slash(runRoot) && runRootReady(p))
      .map(slash);
  } catch { return []; }
}
const liveCmd = (verb) => liveHookTarget().command(verb); // hook command; runs with cwd = target repo (Claude sets it)
const LIVE_HOOKS = {
  UserPromptSubmit: { event: "UserPromptSubmit", verb: "hook-route", matcher: null },
  PostToolUse: { event: "PostToolUse", verb: "hook-topup", matcher: "Edit" },
  Stop: { event: "Stop", verb: "hook-verify", matcher: null },
};
const isLiveHookGroup = (g) => Array.isArray(g?.hooks) && g.hooks.some((h) => typeof h?.command === "string" && /akasha-live-v0\.mjs|akasha-cli-v0\.cjs\s+live-/.test(h.command));
// Merge the 3 live hooks into existing settings, stripping only prior akasha-live groups (idempotent). Never clobbers.
export function mergeLiveHooks(existing) {
  const hooks = existing.hooks && typeof existing.hooks === "object" ? { ...existing.hooks } : {};
  for (const [key, spec] of Object.entries(LIVE_HOOKS)) {
    const prior = (Array.isArray(hooks[key]) ? hooks[key] : []).filter((g) => !isLiveHookGroup(g));
    const group = { ...(spec.matcher ? { matcher: spec.matcher } : {}), hooks: [{ type: "command", command: liveCmd(spec.verb) }] };
    hooks[key] = [...prior, group];
  }
  return { ...existing, hooks };
}
function installLive({ target, runRoot, lang, yes, json, emit = true, force = false }) {
  target = path.resolve(target || process.cwd());
  const settingsPath = path.join(target, ".claude", "settings.json");
  const livePath = path.join(target, ".akasha", "live.json");
  const hookTarget = liveHookTarget();
  // GATED-INIT-V0, found by the agent replay: `live-install --lang rust --yes` WITHOUT --run wrote
  // live.json with runRoot:null and reported success. Every hook then logged `no_live_config` — live was
  // installed and permanently inert, the exact F6 failure in a new place. Resolve the sole ready run root
  // instead, and if there is none, refuse (never write a null-rooted config).
  if (!runRoot) {
    const auto = autoResolveReadyRunRoot(target);
    if (auto) { runRoot = auto; console.log(`  resolved run root automatically: ${slash(auto)}  (the only one with a proven CALLS layer)`); }
    else {
      const refusal = {
        schemaVersion: "akasha.live_install.v0", status: "REFUSED_NO_READY_RUN_ROOT", wrote: false,
        target: slash(target), runRoot: null, lang: lang || "typescript",
        explanation: "No --run was given and this repo has no run root with a proven CALLS layer, so a live config here would bind nothing and every hook would log no_live_config.",
        nextAction: `Scan to a proven CALLS tier first, then re-run: ${akashaHint("scan --status")} ; ${akashaHint("live-install --yes")}`,
      };
      if (json || !emit) { if (emit) console.log(JSON.stringify(refusal, null, 2)); return refusal; }
      console.log(`\n  akasha live install — REFUSED (no ready run root)`);
      console.log(`  ${refusal.explanation}`);
      console.log(`  Next: ${refusal.nextAction}\n`);
      return refusal;
    }
  }
  // FIX 3: REFUSE to bind a run root with no proven CALLS layer. Pre-fix, live-doctor happily wired the
  // DEGRADED root (0 call edges) and reported success — the pack could never fire, silently, forever.
  const ready = runRoot ? runRootReady(runRoot) : false;
  if (runRoot && !ready && !force) {
    const alternatives = readySiblings(runRoot);
    const refusal = {
      schemaVersion: "akasha.live_install.v0", status: "REFUSED_DEGRADED_RUN_ROOT", wrote: false,
      target: slash(target), runRoot: slash(runRoot), lang: lang || "typescript",
      explanation: `${slash(runRoot)} has no non-empty calls/v1/calls_edges.ndjson, so the live pack could never fire from it. Binding it would install a permanently silent hook.`,
      readyAlternatives: alternatives,
      nextAction: alternatives.length
        ? `Bind a run root that has proven CALLS: ${liveInstallHint(alternatives[0], lang)}`
        : `Raise the tier first, then re-run live install: ${akashaHint("agent-scan --repo . --allow-network true")}`,
      overrideWith: "--force (installs anyway; the hook will log stand-downs and never inject)",
    };
    if (json || !emit) { if (emit) console.log(JSON.stringify(refusal, null, 2)); return refusal; }
    console.log(`\n  akasha live install — REFUSED (degraded run root)`);
    console.log(`  ${refusal.explanation}`);
    if (alternatives.length) console.log(`  Ready run root(s) available: ${alternatives.join(", ")}`);
    console.log(`  Next: ${refusal.nextAction}`);
    console.log(`  (${refusal.overrideWith})\n`);
    return refusal;
  }
  const existing = (() => {
    // FIX 4 (F8): a REPAIR path must treat its input as untrusted. Pre-fix this JSON.parse threw a raw
    // SyntaxError on the exact corruption live-doctor exists to repair, after printing "existing hooks
    // preserved". Unparseable settings are now backed up and replaced, and the user is told.
    if (!fs.existsSync(settingsPath)) return {};
    const raw = fs.readFileSync(settingsPath, "utf8");
    try { return JSON.parse(raw); } catch {
      const bak = settingsPath + ".corrupt.bak";
      try { fs.writeFileSync(bak, raw); } catch { /* best effort */ }
      console.log(`  ! ${slash(settingsPath)} is not valid JSON — backed up to ${slash(bak)} and replaced with a clean file (its previous contents could not be preserved).`);
      return {};
    }
  })();
  const merged = mergeLiveHooks(existing);
  // FIX 3: one write path for both JSON and human modes — config, log, then probe.
  const doWrite = () => {
    fs.mkdirSync(path.dirname(livePath), { recursive: true });
    fs.writeFileSync(livePath, JSON.stringify({ schemaVersion: "akasha.live.v0", enabled: true, runRoot: runRoot ? slash(runRoot) : null, lang: lang || "typescript", hookTarget: hookTarget.file, hookMode: hookTarget.kind, runRootReady: ready, installedAt: new Date().toISOString() }, null, 2) + "\n");
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(merged, null, 2) + "\n");
    // The log EXISTS from install onward, so "no lines" is evidence of no fires, not of no install.
    journal(target, { hook: "install", hookMode: hookTarget.kind, hookTarget: hookTarget.file, runRoot: runRoot ? slash(runRoot) : null, runRootReady: ready, forced: Boolean(force && !ready) });
    return probeHookRoundTrip(hookTarget, target);
  };
  if (json || !emit) {
    const result = { schemaVersion: "akasha.live_install.v0", target: slash(target), livePath: slash(livePath), settingsPath: slash(settingsPath), journalPath: slash(journalPath(target)), runRoot: runRoot ? slash(runRoot) : null, runRootReady: ready, hookMode: hookTarget.kind, hookTarget: hookTarget.file, lang: lang || "typescript", dryRun: !yes, wrote: false, hooks: ["UserPromptSubmit->hook-route", "PostToolUse[Edit]->hook-topup", "Stop->hook-verify"] };
    if (yes) {
      const probe = doWrite();
      result.wrote = true;
      result.probe = probe;
      result.status = probe.ok ? "LIVE_BOUND_AND_PROBED" : "LIVE_WRITTEN_PROBE_FAILED";
      result.verifyCommand = akashaHint("live-log");
      if (!probe.ok) result.nextAction = `The hook did not complete a round trip (${probe.reason}: ${probe.detail}). Live config is written but unproven — inspect with ${akashaHint("live-log")}.`;
    }
    if (emit) console.log(JSON.stringify(result, null, 2));
    return result;
  }
  console.log(`\n  akasha init --live — target: ${slash(target)}`);
  console.log(`  Will write ${livePath}  (runRoot=${runRoot ? slash(runRoot) : "(none — resolve from .akasha/config.json)"} lang=${lang || "typescript"})`);
  console.log(`  Will merge ${settingsPath}:`);
  console.log(`    + hooks.UserPromptSubmit -> hook-route  (anchored: inject verified-caller pack; silent: no-op+log)`);
  console.log(`    + hooks.PostToolUse[Edit] -> hook-topup (gate; top-up pack when a >=floor changed def is outside the served set)`);
  console.log(`    + hooks.Stop -> hook-verify (edit-check report; read-only; never blocks stop)`);
  console.log(`    (existing hooks preserved; prior akasha-live groups replaced — idempotent)`);
  console.log(`  Failure honesty: router/api down -> silent+logged (session bare); verifier down -> report absent+logged. Hooks always exit 0.`);
  if (!yes) { console.log(`\n  Dry run. Pass --yes to write.\n`); return; }
  const probe = doWrite();
  console.log(`  ✓ ${livePath} + ${settingsPath} written`);
  console.log(`  ✓ log created: ${slash(journalPath(target))}  (every hook event appends here, including no-ops)`);
  if (probe.ok) {
    console.log(`  ✓ probe round-trip OK — the hook ran, returned valid hook JSON, and logged (${probe.journalLines} line(s)).`);
    console.log(`    Verify any time: ${akashaHint("live-log")}\n`);
  } else {
    console.log(`  ! probe round-trip FAILED (${probe.reason}): ${probe.detail}`);
    console.log(`    Config is written but UNPROVEN — do not assume live is working. Inspect: ${akashaHint("live-log")}\n`);
  }
}

/* ===================== FIX 3: akasha live-log — "is it working?" answered by reading the log ===================== */
function liveLog({ target, json, limit = 20 }) {
  target = path.resolve(target || process.cwd());
  const rows = readJournal(target);
  const cfg = liveConfig(target);
  const installed = Boolean(cfg?.runRoot);
  const fires = rows.filter((r) => r.hook === "route");
  const injects = fires.filter((r) => r.decision === "inject" || r.decision === "inject_deferred");
  // FIX 3: zero-fire diagnosis. A session that ends with no UserPromptSubmit event has a NAMED likely cause.
  const zeroFire = installed && fires.length === 0;
  const hookTarget = cfg?.hookTarget ?? liveHookTarget().file;
  const targetMissing = hookTarget ? !fs.existsSync(hookTarget.replace(/\//g, path.sep)) : true;
  const diagnosis = !installed
    ? { status: "NOT_INSTALLED", likelyCause: "no .akasha/live.json in this directory", check: akashaHint("live-doctor --yes") }
    : !zeroFire
      ? { status: "FIRING", likelyCause: null, check: null }
      : {
        status: "ZERO_HOOK_EVENTS",
        likelyCause: targetMissing
          ? `the registered hook command points at a file that does not exist (${hookTarget}) — every invocation fails silently and Claude Code drops it`
          : "hooks are registered but no session has submitted a prompt in this directory yet, OR the harness did not load .claude/settings.json (settings must be present BEFORE the session starts)",
        check: targetMissing ? akashaHint("live-doctor --yes") : `start a session in ${slash(target)}, send one prompt, then re-run ${akashaHint("live-log")}`,
      };
  const result = {
    schemaVersion: "akasha.live_log.v0", target: slash(target), installed,
    journalPath: slash(journalPath(target)), journalExists: fs.existsSync(journalPath(target)),
    totalEvents: rows.length, promptEvents: fires.length, injections: injects.length,
    standDowns: fires.length - injects.length, runRoot: cfg?.runRoot ?? null, runRootReady: cfg?.runRoot ? runRootReady(cfg.runRoot) : null,
    hookMode: cfg?.hookMode ?? null, hookTarget, hookTargetExists: !targetMissing,
    diagnosis, recent: rows.slice(-limit),
  };
  if (json) { console.log(JSON.stringify(result, null, 2)); return result; }
  console.log(`\n  akasha live log — ${slash(target)}`);
  console.log(`  installed: ${installed ? "yes" : "no"}   log: ${result.journalExists ? slash(result.journalPath) : "(none)"}`);
  console.log(`  events: ${result.totalEvents} total · ${result.promptEvents} prompt(s) · ${result.injections} injected · ${result.standDowns} stood down`);
  console.log(`  hook: ${result.hookMode ?? "?"} → ${hookTarget} ${result.hookTargetExists ? "(exists)" : "(MISSING — this is why nothing fires)"}`);
  console.log(`  run root: ${result.runRoot ?? "(none)"} ${result.runRootReady === false ? "(NO proven CALLS layer — pack cannot fire)" : ""}`);
  console.log(`  diagnosis: ${diagnosis.status}${diagnosis.likelyCause ? " — " + diagnosis.likelyCause : ""}`);
  if (diagnosis.check) console.log(`  check: ${diagnosis.check}`);
  for (const r of result.recent) console.log(`    ${r.ts ?? "?"}  ${r.hook ?? "?"}  ${r.decision ?? r.report ?? r.skipped ?? ""}${r.anchor ? " anchor=" + r.anchor : ""}${r.error ? " error=" + String(r.error).slice(0, 60) : ""}`);
  console.log("");
  return result;
}

/* ===================== FIX 4: akasha live doctor — regenerate broken/missing live config from .akasha/config.json ===================== */
function liveDoctor({ target, yes, json }) {
  target = path.resolve(target || process.cwd());
  const liveP = path.join(target, ".akasha", "live.json");
  const settingsP = path.join(target, ".claude", "settings.json");
  const configP = path.join(target, ".akasha", "config.json");
  const rd = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } };
  const live = rd(liveP), settings = rd(settingsP) || {}, config = rd(configP);
  const settingsUnparseable = fs.existsSync(settingsP) && rd(settingsP) === null;
  const issues = [];
  if (!live) issues.push(".akasha/live.json missing");
  if (settingsUnparseable) issues.push(".claude/settings.json is not valid JSON (will be backed up and replaced)");
  if (!/akasha-live-v0\.mjs|akasha-cli-v0\.cjs" live-/.test(JSON.stringify(settings.hooks || {}))) issues.push(".claude/settings.json live hooks missing");
  // FIX 3: a hook registered against a file that no longer exists is the exact defect that made live
  // invisible in the audit. It is now a first-class repairable issue, not an invisible one.
  const registered = JSON.stringify(settings.hooks || {}).match(/node \\?"([^"\\]+)\\?"/)?.[1];
  if (registered && !fs.existsSync(registered.replace(/\//g, path.sep))) issues.push(`registered hook command points at a missing file (${registered}) — hooks fail silently`);
  if (json) {
    const runRoot = live?.runRoot || config?.runRoot || null;
    const lang = live?.lang || config?.adapters?.[0] || "typescript";
    const repairable = issues.length > 0 && Boolean(runRoot);
    const result = { schemaVersion: "akasha.live_doctor.v0", target: slash(target), healthy: issues.length === 0, issues, repairable, repaired: false, runRoot: runRoot ? slash(runRoot) : null, lang, else_report: issues.length && !runRoot ? "no runRoot in .akasha/live.json or .akasha/config.json — run `akasha init` (and `--live`) first" : null };
    if (issues.length && repairable && yes) { installLive({ target, runRoot, lang, yes: true, json: true, emit: false }); result.repaired = true; }
    console.log(JSON.stringify(result, null, 2));
    return result;
  }
  console.log(`\n  akasha live doctor — ${slash(target)}`);
  if (!issues.length) { console.log("  ✓ live config OK (live.json present, hooks wired).\n"); return; }
  console.log("  detected: " + issues.join("; "));
  const runRoot = live?.runRoot || config?.runRoot;
  const lang = live?.lang || config?.adapters?.[0] || "typescript";
  if (!runRoot) { console.log("  ✗ cannot repair: no runRoot in .akasha/live.json or .akasha/config.json — run `akasha init` (and `--live`) first.\n"); return; }
  // FIX 3: never claim a repair that binds a run root the pack can never fire from.
  if (!runRootReady(runRoot)) {
    const alts = readySiblings(runRoot);
    console.log(`  ✗ cannot repair against ${slash(runRoot)}: it has no proven CALLS layer, so the live pack could never fire.`);
    if (alts.length) console.log(`    ready run root(s): ${alts.join(", ")}\n    repair with: ${liveInstallHint(alts[0], lang)}\n`);
    else console.log(`    raise the tier first: ${akashaHint("agent-scan --repo . --allow-network true")}\n    then: ${akashaHint("live-doctor --yes")}\n`);
    return;
  }
  console.log(`  repair plan: regenerate live.json + merge live hooks (runRoot=…${slash(runRoot).slice(-28)} lang=${lang}); existing hooks preserved.`);
  if (!yes) { console.log("  Pass --yes to repair.\n"); return; }
  installLive({ target, runRoot, lang, yes: true });
  console.log("  ✓ repaired. (Reminder: `git stash -u`/clean removes untracked .akasha + .claude — re-run `akasha live doctor` after.)\n");
}

/* ===================== CLI ===================== */
const val = (a, f) => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : undefined; };
// Exported dispatcher so the bundled akasha-cli entry can drive live verbs without re-reading process.argv
// through a filename guard (which never matches once co-bundled). Pass the post-verb argv array.
export async function runLiveCli(rawArgv) {
  const argv = rawArgv.filter((x) => x !== "--");
  const verb = argv[0];
  const lang = LANG_ALIAS[val(argv, "--lang") || "typescript"] || "typescript";
  if (verb === "route") console.log(JSON.stringify(await route({ runRoot: val(argv, "--run"), lang, prompt: val(argv, "--prompt"), cwd: val(argv, "--cwd"), packOut: val(argv, "--pack-out") }), null, 1));
  else if (verb === "topup") console.log(JSON.stringify(await topup({ runRoot: val(argv, "--run"), diff: val(argv, "--diff") }), null, 1));
  else if (verb === "verify") console.log(JSON.stringify(verify({ runRoot: val(argv, "--run"), diff: val(argv, "--diff") }), null, 1));
  else if (verb === "hook-route") await hookRoute();
  else if (verb === "hook-topup") hookTopup();
  else if (verb === "hook-verify") hookVerify();
  else if (verb === "live-install") installLive({ target: val(argv, "--target"), runRoot: val(argv, "--run"), lang, yes: argv.includes("--yes"), json: argv.includes("--json"), force: argv.includes("--force") });
  else if (verb === "doctor" || verb === "live-doctor") liveDoctor({ target: val(argv, "--target"), yes: argv.includes("--yes"), json: argv.includes("--json") });
  else if (verb === "live-log") liveLog({ target: val(argv, "--target"), json: argv.includes("--json"), limit: Number(val(argv, "--limit")) || 20 });
  else if (verb === "_async-route") await asyncRoute(val(argv, "--cwd") || process.cwd(), val(argv, "--run"), lang, val(argv, "--prompt-file"));
  else console.log("Usage: akasha-live-v0.mjs <route|topup|verify|hook-route|hook-topup|hook-verify|live-install|doctor> [--run <runRoot> --lang <ts|rust|py> --prompt <t> | --diff <f> | --target <repo> --yes]");
}
const argv = process.argv.slice(2).filter((x) => x !== "--");
const verb = argv[0];
const invokedDirectly = process.argv[1] && slash(process.argv[1]).endsWith("akasha-live-v0.mjs");
if (invokedDirectly) {
  // No top-level await (keeps this file bundlable to CJS via esbuild); the async CLI runs to completion on
  // its own microtask chain and Node stays alive for pending I/O.
  runLiveCli(process.argv.slice(2)).catch((e) => { console.error(String(e?.stack || e)); process.exit(1); });
}
