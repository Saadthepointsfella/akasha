// Boot corpus: for every repo in corpus.lock.json, at its pinned commit, run `akasha init`, `akasha render`, load the UI
// headless, read `akasha status`, and classify the boot. Prints per repo: outcome, status, counts, diagnostics,
// console errors, seconds; then the pass rate for train and holdout.
// Usage: node bench/boot/run.mjs --label <name> [--split train|holdout|all] [--only a/b,c/d] [--jobs 3] [--tarball <tgz>] [--port <ui port>]
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const WORK = path.resolve(process.env.AKASHA_BOOT_WORK || path.join(ROOT, "..", "akasha-boot-work"));
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const label = arg("--label", `boot-${Date.now()}`);
const split = arg("--split", "all");
const only = arg("--only", "") ? new Set(arg("--only").split(",")) : null;
const jobs = Number(arg("--jobs", "3"));
// `render` serves on its default port (7331) unless --port names another, so two corpus runs can share a machine.
const uiPort = arg("--port", process.env.AKASHA_BOOT_PORT || "");
const RUN = path.join(WORK, "runs", label);
const TIMEOUT = { clone: 10 * 60_000, init: 30 * 60_000, render: 10 * 60_000, ui: 4 * 60_000, status: 2 * 60_000 };
fs.rmSync(RUN, { recursive: true, force: true });
fs.mkdirSync(path.join(RUN, "raw"), { recursive: true });

function sh(cmd, args, { cwd, env = {}, timeoutMs }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], shell: process.platform === "win32" && (/\.cmd$/i.test(cmd) || cmd === "npm") });
    child.on("error", (e) => resolve({ code: 127, out: "", err: String(e.message), timedOut: false, ms: Date.now() - started }));
    let out = "", err = "", timedOut = false;
    child.stdout.on("data", (b) => { out += b; if (out.length > 4e6) out = out.slice(-2e6); });
    child.stderr.on("data", (b) => { err += b; if (err.length > 1e6) err = err.slice(-5e5); });
    const t = setTimeout(() => { timedOut = true; if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]); else child.kill("SIGKILL"); }, timeoutMs);
    child.on("close", (code) => { clearTimeout(t); resolve({ code, out, err, timedOut, ms: Date.now() - started }); });
  });
}
const json = (s) => { const i = (s || "").indexOf("{"); if (i < 0) return null; try { return JSON.parse(s.slice(i)); } catch { return null; } };

// --- install the CLI under test once
const pkgDir = path.join(RUN, "pkg");
fs.mkdirSync(pkgDir, { recursive: true });
let tgz = arg("--tarball", "");
if (!tgz) {
  const p = await sh("npm", ["pack", "--pack-destination", pkgDir], { cwd: ROOT, timeoutMs: 10 * 60_000 });
  tgz = path.join(pkgDir, fs.readdirSync(pkgDir).find((f) => f.endsWith(".tgz")) || "missing.tgz");
  if (p.code) { console.error(p.err.slice(-2000)); process.exit(2); }
}
const prefix = path.join(RUN, "prefix");
const inst = await sh("npm", ["install", "-g", "--no-audit", "--no-fund", "--prefix", prefix, tgz], { cwd: RUN, timeoutMs: 10 * 60_000 });
if (inst.code) { console.error(inst.err.slice(-2000)); process.exit(2); }
const AKASHA = process.platform === "win32" ? path.join(prefix, "akasha.cmd") : path.join(prefix, "bin", "akasha");
const sourceCommit = spawnSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();

// --- the matrix is the definition of "supported": read its tables
function readMatrix() {
  const text = fs.readFileSync(path.join(ROOT, "docs", "SUPPORT-MATRIX.md"), "utf8");
  const cells = {};
  const langOf = { "TypeScript / JavaScript": "typescript", Python: "python", Rust: "rust" };
  const layoutOf = (row) => /single/i.test(row) ? "single" : /workspace/i.test(row) ? "workspace" : /src/i.test(row) ? "src-layout" : /nested/i.test(row) ? "nested-apps" : null;
  const dataCols = ["prisma", "drizzle", "django", "sql", "none"];
  let lang = null;
  for (const line of text.split(/\r?\n/)) {
    const h = line.match(/^##\s+(.*)$/); if (h) lang = langOf[h[1].trim()] ?? null;
    if (!lang || !line.startsWith("|") || /^\|\s*(Layout|---)/.test(line)) continue;
    const parts = line.split("|").slice(1, -1).map((s) => s.trim());
    const layout = layoutOf(parts[0]); if (!layout) continue;
    dataCols.forEach((d, i) => { cells[`${lang}|${layout}|${d}`] = (parts[i + 1] || "").toLowerCase(); });
  }
  return cells;
}
const MATRIX = readMatrix();

// --- one UI at a time: `render` serves on a shared port
let uiLock = Promise.resolve();
const withUiLock = (fn) => { const next = uiLock.then(fn, fn); uiLock = next.catch(() => {}); return next; };
// Playwright is not a dependency of this repo: point AKASHA_PLAYWRIGHT_FROM at a folder where it is installed.
const PW_FROM = process.env.AKASHA_PLAYWRIGHT_FROM || process.cwd();
const pw = (() => { try { return createRequire(path.join(PW_FROM, "package.json"))("playwright"); } catch { throw new Error("playwright not found from " + PW_FROM + ": set AKASHA_PLAYWRIGHT_FROM to a folder where 'npm i playwright' was run"); } })();
const CHROMIUM = process.env.AKASHA_CHROMIUM || undefined;

async function loadUi(url) {
  const browser = await pw.chromium.launch({ headless: true, executablePath: CHROMIUM });
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const consoleLines = [];
  page.on("console", (m) => { if (["error", "warning"].includes(m.type())) consoleLines.push(`${m.type()}: ${m.text()}`.slice(0, 400)); });
  page.on("pageerror", (e) => consoleLines.push(`pageerror: ${e.message}`.slice(0, 400)));
  const started = Date.now();
  let settled = false, header = null, invariants = null, degraded = null, expectations = null, startupReason = null;
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForFunction(() => ["settled", "failed", "degraded"].includes(document.documentElement.dataset.akashaStartup), null, { timeout: TIMEOUT.ui });
    await page.waitForTimeout(1500);
    const s = await page.evaluate(() => ({ startup: document.documentElement.dataset.akashaStartup, invariants: document.documentElement.dataset.akashaInvariants ?? null, expectations: document.documentElement.dataset.akashaExpectations ?? null, startupReason: document.documentElement.dataset.akashaStartupReason ?? null, header: (document.body.innerText.match(/PACK=[^\n]*/) || [""])[0], degraded: /degraded/i.test(document.getElementById("akasha-shell")?.innerText || "") }));
    settled = s.startup === "settled"; header = s.header; invariants = s.invariants; degraded = s.degraded; expectations = s.expectations; startupReason = s.startupReason;
  } catch (e) { consoleLines.push(`harness: ${String(e.message).slice(0, 200)}`); }
  await browser.close();
  return { settled, header, invariants, degraded, expectations, startupReason, console: consoleLines, ms: Date.now() - started };
}
const headerCounts = (h) => { const m = (h || "").match(/(\d+)\s*TILES\s*·\s*(\d+)\s*CALLS\s*·\s*(\d+)\s*DATA\s*·\s*(\d+)\s*RAYS/i); return m ? { tiles: +m[1], calls: +m[2], data: +m[3], rays: +m[4] } : null; };
function codesIn(...docs) {
  const found = new Set();
  const walk = (v, key) => { if (v && typeof v === "object") { for (const [k, x] of Object.entries(v)) walk(x, k); } else if (typeof v === "string" && /^(code|failureCode|reason|fallbackReason)$/.test(key || "") && /^[A-Z][A-Z0-9_]{3,}$/.test(v)) found.add(v); };
  for (const d of docs) walk(d);
  return [...found].sort();
}
function killServer(render) {
  const pid = render?.ui?.serverPid;
  if (pid) { if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"]); else try { process.kill(pid, "SIGKILL"); } catch {} }
}

async function boot(repo) {
  const t0 = Date.now();
  const raw = path.join(RUN, "raw", repo.name.replace("/", "__"));
  fs.mkdirSync(raw, { recursive: true });
  const dir = path.join(WORK, "repos", repo.name.replace("/", "__"));
  const state = path.join(RUN, "state", repo.name.replace("/", "__"));
  const env = { AKASHA_STATE_ROOT: state, RUSTUP_AUTO_INSTALL: "0" };
  const row = { repo: repo.name, split: repo.split, cell: repo.cell, band: repo.band, files: repo.files, matrix: MATRIX[repo.cell] ?? "unlisted", stages: {} };
  const save = (k, r) => { fs.writeFileSync(path.join(raw, `${k}.out`), r.out || ""); fs.writeFileSync(path.join(raw, `${k}.err`), r.err || ""); };
  if (!fs.existsSync(path.join(dir, ".git"))) {
    fs.mkdirSync(dir, { recursive: true });
    const c = await sh("bash", ["-c", `git init -q && git remote add origin https://github.com/${repo.name} && git fetch -q --depth 1 origin ${repo.commit} && git checkout -q FETCH_HEAD`], { cwd: dir, timeoutMs: TIMEOUT.clone });
    if (c.code) return { ...row, outcome: "HARNESS_CLONE_FAILED", detail: c.err.slice(-300), seconds: Math.round((Date.now() - t0) / 1000) };
  }
  const initArgs = ["init", ".", "--json", ...(repo.language === "rust" ? ["--trust-rust-project-load"] : [])];
  const init = await sh(AKASHA, initArgs, { cwd: dir, env, timeoutMs: TIMEOUT.init }); save("init", init);
  const initJ = json(init.out);
  row.stages.init = { exit: init.code, seconds: Math.round(init.ms / 1000), status: initJ?.status ?? null, timedOut: init.timedOut };
  let render = null, renderJ = null, ui = null, statusJ = null, manifest = null;
  if (!init.timedOut && initJ) {
    await withUiLock(async () => {
      render = await sh(AKASHA, ["render", ".", "--no-open", "--json", ...(uiPort ? ["--port", uiPort] : [])], { cwd: dir, env, timeoutMs: TIMEOUT.render }); save("render", render);
      renderJ = json(render.out);
      row.stages.render = { exit: render.code, seconds: Math.round(render.ms / 1000), status: renderJ?.status ?? null, timedOut: render.timedOut };
      if (renderJ?.url) { ui = await loadUi(renderJ.url); row.stages.ui = { settled: ui.settled, seconds: Math.round(ui.ms / 1000), invariants: ui.invariants, degraded: ui.degraded, expectations: ui.expectations, startupReason: ui.startupReason }; }
      killServer(renderJ);
    });
    const st = await sh(AKASHA, ["status", "--json"], { cwd: dir, env, timeoutMs: TIMEOUT.status }); save("status", st);
    statusJ = json(st.out);
    row.stages.status = { exit: st.code, status: statusJ?.status ?? statusJ?.scanRun?.status ?? null };
    const mp = renderJ?.projection?.manifestPath;
    if (mp && fs.existsSync(mp)) manifest = JSON.parse(fs.readFileSync(mp, "utf8"));
  }
  const sc = manifest?.sectionCounts || {};
  row.counts = {
    manifest: manifest ? { tiles: sc["render_file_tiles.ndjson"], calls: sc["render_calls_edges.ndjson"], data: sc["render_data_stars.ndjson"], rays: sc["render_data_rays.ndjson"] } : null,
    renderJson: renderJ?.projection?.counts ? { tiles: renderJ.projection.counts.fileTiles, calls: renderJ.projection.counts.callsEdges, data: renderJ.projection.counts.dataStars, rays: renderJ.projection.counts.dataRays } : null,
    header: headerCounts(ui?.header),
  };
  row.diagnostics = codesIn(initJ, renderJ, statusJ);
  row.console = (ui?.console || []).slice(0, 12);
  row.seconds = Math.round((Date.now() - t0) / 1000);
  row.outcome = classify(row, repo, { init, initJ, render, renderJ, ui });
  fs.writeFileSync(path.join(raw, "row.json"), JSON.stringify(row, null, 2));
  if (manifest) fs.writeFileSync(path.join(raw, "manifest.json"), JSON.stringify({ sectionCounts: manifest.sectionCounts }, null, 2));
  if (!process.argv.includes("--keep-state")) fs.rmSync(state, { recursive: true, force: true });
  fs.rmSync(path.join(dir, "target"), { recursive: true, force: true });
  return row;
}

function classify(row, repo, { init, initJ, render, renderJ, ui }) {
  const fail = (k, why) => { row.why = why; return k; };
  if (init.timedOut) return fail("FAIL_HANG", "init timed out");
  if (render?.timedOut) return fail("FAIL_HANG", "render timed out");
  if (!initJ) return fail("FAIL_CRASH", `init exit ${init.code} with no JSON status`);
  const typedStop = !renderJ?.url && row.diagnostics.length > 0;
  if (typedStop) {
    // The product refused because this machine lacks disk room: a property of the runner, not of the repository shape.
    if (row.diagnostics.includes("DISK_SPACE_LOW")) return fail("HARNESS_DISK", "state volume too small for this repository (DISK_SPACE_LOW)");
    if (row.matrix === "supported") return fail("FAIL_SUPPORT_CLAIM", `supported cell stopped: ${row.diagnostics.slice(0, 4).join(",")}`);
    return "PASS_TYPED";
  }
  if (!renderJ) return fail("FAIL_CRASH", `render exit ${render?.code} with no JSON status`);
  if (!ui?.settled) return fail("FAIL_UI_LOAD", `UI did not settle${ui?.startupReason ? `: ${ui.startupReason}` : ""}`);
  if ((ui.console || []).some((l) => /\[invariant\].*FAILED|pageerror/.test(l)) || (ui.invariants && ui.invariants !== "pass")) return fail("FAIL_UI_INVARIANT", (ui.console.find((l) => /invariant|pageerror/.test(l)) || ui.invariants || "").slice(0, 160));
  const { manifest, renderJson, header } = row.counts;
  for (const k of ["tiles", "calls", "data", "rays"]) {
    const vals = [manifest?.[k], renderJson?.[k], header?.[k]].filter((v) => v !== undefined && v !== null);
    if (new Set(vals).size > 1) return fail("FAIL_COUNT_MISMATCH", `${k}: manifest ${manifest?.[k]} renderJson ${renderJson?.[k]} header ${header?.[k]}`);
  }
  const codes = row.diagnostics.join(" ");
  const LANG = { typescript: /TS|TYPESCRIPT|JAVASCRIPT|TSCONFIG/, python: /PY|PYTHON/, rust: /RUST|CARGO/ }[repo.language];
  if (manifest && manifest.calls === 0 && !LANG.test(codes)) return fail("FAIL_SILENT_ZERO", `0 call rows for a ${repo.language} repo with no ${repo.language} diagnostic`);
  if (manifest && repo.data !== "none" && manifest.data === 0 && !/DATA|PRISMA|DJANGO|DRIZZLE|SQL|ORM/.test(codes)) return fail("FAIL_SILENT_ZERO", `0 data objects with a ${repo.data} marker and no data diagnostic`);
  if (row.matrix === "supported" && /PARTIAL|DEGRADED/.test(String(renderJ.status)) && row.diagnostics.length === 0) return fail("FAIL_SILENT_ZERO", "partial render with no diagnostic");
  if (/^gap:/.test(ui.expectations || "")) { row.why = ui.expectations; return "PASS_TYPED_GAP"; }
  return "PASS_CLEAN";
}

async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); fs.appendFileSync(path.join(RUN, "rows.jsonl"), JSON.stringify(out[k]) + "\n"); } }));
  return out;
}

const lock = JSON.parse(fs.readFileSync(path.join(HERE, "corpus.lock.json"), "utf8"));
let repos = lock.repos.filter((r) => (split === "all" || r.split === split) && (!only || only.has(r.name)));
if (process.argv.includes("--smoke")) {
  // Per language: the smallest train repo with a data layer and the smallest without one.
  const pick = new Map();
  for (const r of [...repos].filter((x) => x.split === "train").sort((a, b) => a.files - b.files)) {
    const key = `${r.language}|${r.data === "none" ? "none" : "data"}`;
    if (!pick.has(key)) pick.set(key, r);
  }
  repos = [...pick.values()];
}
const started = Date.now();
const rows = await pool(repos, jobs, (r) => boot(r).catch((e) => ({ repo: r.name, split: r.split, cell: r.cell, outcome: "HARNESS_ERROR", why: String(e.message).slice(0, 200) })));
const pad = (s, n) => String(s ?? "").slice(0, n).padEnd(n);
console.log(`\nBOOT CORPUS ${label} (akasha ${sourceCommit}), ${rows.length} repos, ${Math.round((Date.now() - started) / 60000)} min`);
console.log(`${pad("repo", 34)} ${pad("split", 7)} ${pad("cell", 34)} ${pad("matrix", 12)} ${pad("outcome", 20)} ${pad("tiles/calls/data/rays (manifest|header)", 40)} ${pad("s", 5)} why / diagnostics`);
for (const r of rows) {
  const m = r.counts?.manifest, h = r.counts?.header;
  console.log(`${pad(r.repo, 34)} ${pad(r.split, 7)} ${pad(r.cell, 34)} ${pad(r.matrix, 12)} ${pad(r.outcome, 20)} ${pad(m ? `${m.tiles}/${m.calls}/${m.data}/${m.rays}` : "-", 20)}${pad(h ? `${h.tiles}/${h.calls}/${h.data}/${h.rays}` : "-", 20)} ${pad(r.seconds, 5)} ${r.why ?? ""} ${(r.diagnostics || []).slice(0, 5).join(",")}`);
}
// Harness outcomes (clone failed, runner error, machine out of disk) say nothing about Akasha: out of the denominator, listed below.
const rate = (all) => { const list = all.filter((r) => !/^HARNESS/.test(r.outcome)); const p = list.filter((r) => /^PASS/.test(r.outcome)).length; return `${p}/${list.length}${list.length ? ` = ${Math.round((1000 * p) / list.length) / 10}%` : ""}`; };
const hist = {}; for (const r of rows) hist[r.outcome] = (hist[r.outcome] || 0) + 1;
const summary = { label, sourceCommit, train: rate(rows.filter((r) => r.split === "train")), holdout: rate(rows.filter((r) => r.split === "holdout")), outcomes: hist };
fs.writeFileSync(path.join(RUN, "summary.json"), JSON.stringify(summary, null, 2));
console.log(`\noutcomes: ${JSON.stringify(hist)}`);
console.log(`TRAIN   boot pass ${summary.train}`);
console.log(`HOLDOUT boot pass ${summary.holdout}`);
// Ratchet: fail only on a repo that is not a known failure (bench/boot/expected.json).
const expectedPath = path.join(HERE, "expected.json");
const known = fs.existsSync(expectedPath) ? JSON.parse(fs.readFileSync(expectedPath, "utf8")).knownFailures || {} : {};
const harness = rows.filter((r) => /^HARNESS/.test(r.outcome));
if (harness.length) console.log(`NOT MEASURED (harness): ${harness.map((r) => `${r.repo} ${r.outcome}`).join("; ")}`);
const regressions = rows.filter((r) => !/^(PASS|HARNESS)/.test(r.outcome) && !known[r.repo]);
const fixedKnown = rows.filter((r) => /^PASS/.test(r.outcome) && known[r.repo]).map((r) => r.repo);
if (fixedKnown.length) console.log(`now passing, remove from expected.json: ${fixedKnown.join(", ")}`);
if (regressions.length) console.log(`REGRESSIONS (not in expected.json): ${regressions.map((r) => `${r.repo} ${r.outcome}`).join("; ")}`);
process.exitCode = regressions.length ? 1 : 0;
