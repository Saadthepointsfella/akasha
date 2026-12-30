#!/usr/bin/env node
// Provenance gate: nothing in this tree may depend on a repository, scan or dataset that is not public and pinned,
// or not in the tree itself. Checked by rule, not by a list of names:
//   SCAN_RUN_ID_REFERENCE      a scan run id (`<10 hex>-<13 digits>`, `IDX-...`) names a scan output that is not in the tree
//   FOREIGN_SCAN_PATH          a hardcoded `topology/repos/<slug>` or `topology/dogfood/repos/<id>` path of one specific repo
//   ABSOLUTE_USER_PATH         a path inside someone's home folder
//   UNPINNED_REPOSITORY        a GitHub repository that is neither pinned (url + commit) in a bench corpus lock,
//                              nor credited in THIRD_PARTY_NOTICES.md, nor a reference link listed below
//   node scripts/provenance-gate-v1.mjs [--list]
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8", maxBuffer: 1 << 26 }).trim().split("\n");
const BINARY = /\.(png|jpe?g|gif|ico|woff2?|ttf|otf|wasm|zip|gz|tgz|pdf|scip)$/i;
const SKIP = new Set(["pnpm-lock.yaml", ".secrets.baseline", "scripts/provenance-gate-v1.mjs"]);

// Public repositories a doc or comment links to as a reference; nothing measures them, so no commit is pinned.
const REFERENCE_LINKS = new Map([
  ["sourcegraph/scip", "SCIP index format specification"],
  ["yamadashy/repomix", "credited as prior art for the bundling model"],
  ["o/r", "synthetic URL inside a parser test"],
  ["rust-lang/crates.io-index", "the crates.io registry index, as written in a fixture's Cargo.lock"],
]);
// This package's own repository, as package.json names it.
const own = JSON.parse(fs.readFileSync("package.json", "utf8")).repository;
const ownMatch = String(own?.url ?? own ?? "").match(/github\.com[/:]([^/]+\/[^/.]+)/);
if (ownMatch) REFERENCE_LINKS.set(ownMatch[1], "this package's own repository");
const pinned = new Map();
for (const lock of tracked.filter((f) => /^bench\/.+\/corpus\.lock\.json$/.test(f))) {
  const j = JSON.parse(fs.readFileSync(lock, "utf8"));
  for (const r of j.repos || []) {
    const name = (r.url ? r.url.replace(/^https:\/\/github\.com\//, "") : r.name).replace(/\.git$/, "");
    if (r.commit && /^[0-9a-f]{40}$/.test(r.commit)) pinned.set(name.toLowerCase(), `${lock} @ ${r.commit}`);
  }
}
const pool = tracked.includes("bench/verified-rate/pool.json") ? JSON.parse(fs.readFileSync("bench/verified-rate/pool.json", "utf8")) : {};
const poolNames = new Set(Object.values(pool).filter(Array.isArray).flat().map((r) => r.url.replace(/^https:\/\/github\.com\//, "").toLowerCase()));
const notices = fs.readFileSync("THIRD_PARTY_NOTICES.md", "utf8");
const credited = new Set([...notices.matchAll(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/g)].map((m) => m[1].replace(/\.$/, "").toLowerCase()));

const fixtureDirs = new Set(tracked.filter((f) => f.startsWith("fixtures/")).map((f) => f.split("/")[1]));
const rules = [
  { code: "SCAN_RUN_ID_REFERENCE", re: /\b[0-9a-f]{10}-\d{13}\b|\bIDX-[0-9A-F]{16,}\b/g },
  { code: "FOREIGN_SCAN_PATH", re: /\btopology\/(?:dogfood\/)?repos\/([A-Za-z0-9][A-Za-z0-9_.-]*)/g,
    ok: (m) => m[1] === "sample-app" || [...fixtureDirs].some((d) => m[1].startsWith(`fixtures-${d}-`)) },
  { code: "ABSOLUTE_USER_PATH", re: /[A-Za-z]:[\\/]+Users[\\/]+[A-Za-z0-9._-]+|(?<![\w.])\/(?:home|Users)\/([A-Za-z0-9._-]+)/g,
    ok: (m) => ["user", "runner", "private", "local", "me", "example", "you", "someone"].includes((m[1] || "").toLowerCase()) },
  { code: "UNPINNED_REPOSITORY", re: /github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?=[^A-Za-z0-9_.-]|$)/g,
    ok: (m) => { const n = `${m[1]}/${m[2]}`.replace(/\.$/, ""); const k = n.toLowerCase(); return pinned.has(k) || poolNames.has(k) || credited.has(k) || REFERENCE_LINKS.has(n); } },
];

const problems = [];
for (const file of tracked) {
  if (BINARY.test(file) || SKIP.has(file)) continue;
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
  if (text.includes("\u0000")) continue;
  text.split("\n").forEach((line, i) => {
    for (const r of rules) for (const m of line.matchAll(r.re)) if (!r.ok || !r.ok(m)) problems.push({ code: r.code, at: `${file}:${i + 1}`, value: m[0] });
  });
}
// Pool entries are candidates: corpus.mjs pins the ones it measures (corpus.lock.json) and lists the ones it
// rejected. A candidate never reached has no number reported about it, so it needs no pin.
const list = process.argv.includes("--list");
for (const p of list ? problems : problems.slice(0, 40)) (list ? console.log : console.error)(`${p.code} ${p.at} ${p.value}`);
const byCode = {};
for (const p of problems) byCode[p.code] = (byCode[p.code] || 0) + 1;
console.log(JSON.stringify({ files: tracked.length, pinnedRepositories: pinned.size, problems: problems.length, byCode, verdict: problems.length ? "PROVENANCE_GAPS" : "PROVENANCE_CLEAN" }));
process.exit(problems.length ? 1 : 0);
