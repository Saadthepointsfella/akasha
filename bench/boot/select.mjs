// Pick the boot corpus: candidates from GitHub repository search (fixed queries, star thresholds), each classified
// from its full file tree (no clone) into a support-matrix cell and a size band, then one repo per (cell, band)
// in sha256 order. Pins the default-branch commit and freezes a third as holdout.
// Usage: node bench/boot/select.mjs [--max-candidates 600]
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(HERE, ".cache");
fs.mkdirSync(CACHE, { recursive: true });
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const maxCandidates = Number(process.argv[process.argv.indexOf("--max-candidates") + 1]) || 600;

const QUERIES = [
  "language:TypeScript stars:>3000", "language:TypeScript stars:500..3000", "language:JavaScript stars:>3000",
  "topic:prisma stars:>200", "topic:drizzle-orm stars:>100", "topic:drizzle stars:>100", "topic:monorepo stars:>500",
  "topic:turborepo stars:>200", "topic:nextjs topic:postgresql stars:>300",
  "language:Python stars:>3000", "language:Python stars:500..3000", "topic:django stars:>300", "topic:sqlalchemy stars:>200",
  "topic:fastapi stars:>500", "language:Rust stars:>3000", "language:Rust stars:500..3000", "topic:sqlx stars:>100",
  "topic:diesel stars:>100", "topic:axum stars:>300",
];

function gh(args) {
  const key = sha(args.join(" ")).slice(0, 24);
  const file = path.join(CACHE, `${key}.json`);
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
  let out;
  try { out = execFileSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 256 << 20, stdio: ["ignore", "pipe", "pipe"] }); }
  catch (e) { return { error: String(e.stderr || e.message).slice(0, 300) }; }
  fs.writeFileSync(file, out);
  if (args[0].startsWith("search/")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2300);
  return JSON.parse(out);
}

const SKIP = /(^|\/)(node_modules|dist|build|vendor|third_party|\.git|target|out|coverage|__pycache__|\.next|fixtures?|testdata|examples?)\//;
const EXT = { ts: /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, py: /\.py$/, rs: /\.rs$/ };

export function classify(paths) {
  const src = paths.filter((p) => !SKIP.test(p));
  const counts = Object.fromEntries(Object.entries(EXT).map(([k, re]) => [k, src.filter((p) => re.test(p) && !/\.d\.ts$/.test(p)).length]));
  const lang = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  if (!lang || lang[1] < 20) return null;
  const language = { ts: "typescript", py: "python", rs: "rust" }[lang[0]];
  const has = (re) => src.some((p) => re.test(p));
  const count = (re) => src.filter((p) => re.test(p)).length;
  let layout;
  if (language === "rust") {
    layout = count(/(^|\/)Cargo\.toml$/) >= 3 ? "workspace" : "single";
  } else if (language === "typescript") {
    const appManifests = count(/^(apps|services|sites)\/[^/]+\/package\.json$/);
    const pkgManifests = count(/^(packages|libs|modules)\/[^/]+\/package\.json$/);
    const wsFile = has(/^(pnpm-workspace\.yaml|lerna\.json|turbo\.json|nx\.json|rush\.json)$/);
    layout = appManifests >= 2 ? "nested-apps" : (wsFile || pkgManifests >= 2) ? "workspace" : has(/^src\//) ? "src-layout" : "single";
  } else {
    const manifests = count(/(^|\/)(pyproject\.toml|setup\.py)$/);
    const appManifests = count(/^(apps|services|backend|server)\/[^/]+\/(pyproject\.toml|setup\.py|requirements\.txt)$/);
    layout = appManifests >= 2 ? "nested-apps" : manifests >= 3 ? "workspace" : has(/^src\/[^/]+\/__init__\.py$/) ? "src-layout" : "single";
  }
  let data = "none";
  if (has(/(^|\/)schema\.prisma$|(^|\/)prisma\/schema\/[^/]+\.prisma$/)) data = "prisma";
  else if (has(/(^|\/)drizzle\.config\.(ts|js|mjs|cjs)$/)) data = "drizzle";
  else if (language === "python" && has(/(^|\/)manage\.py$/) && has(/(^|\/)models(\.py|\/__init__\.py)$/)) data = "django";
  else if (count(/\.sql$/) >= 3) data = "sql";
  const files = paths.length;
  const band = files < 300 ? "small" : files < 2000 ? "medium" : "large";
  return { language, layout, data, band, files, counts };
}

const candidates = new Map();
for (const q of QUERIES) {
  for (const pageNo of [1, 2]) {
    const res = gh([`search/repositories?q=${encodeURIComponent(q + " archived:false fork:false")}&sort=stars&order=desc&per_page=50&page=${pageNo}`]);
    if (res.error) console.error(`[select] search failed: ${q} p${pageNo}: ${res.error}`);
    for (const it of res.items || []) if (!candidates.has(it.full_name)) candidates.set(it.full_name, { name: it.full_name, branch: it.default_branch, stars: it.stargazers_count, license: it.license?.spdx_id ?? null, sizeKb: it.size, query: q });
  }
}
const pool = [...candidates.values()].sort((a, b) => (sha(a.name) < sha(b.name) ? -1 : 1)).slice(0, maxCandidates);
console.error(`[select] ${candidates.size} candidates from ${QUERIES.length} queries; classifying ${pool.length}`);
const classified = [];
for (const c of pool) {
  if (c.sizeKb > 600000) continue;
  const tree = gh([`repos/${c.name}/git/trees/${encodeURIComponent(c.branch)}?recursive=1`]);
  if (!tree.tree || tree.truncated) continue;
  const cls = classify(tree.tree.filter((t) => t.type === "blob").map((t) => t.path));
  if (!cls) continue;
  classified.push({ ...c, ...cls, commit: null, treeSha: tree.sha });
}
const cells = new Map();
for (const r of classified) {
  const key = `${r.language}|${r.layout}|${r.data}`;
  if (!cells.has(key)) cells.set(key, { small: [], medium: [], large: [] });
  cells.get(key)[r.band].push(r);
}
const chosen = [];
for (const [key, bands] of [...cells].sort()) {
  for (const band of ["small", "medium", "large"]) {
    const pick = bands[band].sort((a, b) => (sha(`${key}:${a.name}`) < sha(`${key}:${b.name}`) ? -1 : 1))[0];
    if (!pick) continue;
    const commit = gh([`repos/${pick.name}/commits/${encodeURIComponent(pick.branch)}`]);
    chosen.push({ ...pick, cell: key, commit: commit.sha ?? null });
  }
}
const order = [...chosen].sort((a, b) => (sha(`holdout:${a.name}`) < sha(`holdout:${b.name}`) ? -1 : 1));
const holdout = new Set(order.slice(0, Math.round(chosen.length / 3)).map((r) => r.name));
const lock = {
  schema: "akasha.bench.boot_corpus.v1",
  rule: "repositories from fixed GitHub searches, classified from their full file tree into language x layout x data layer x size band; one repo per (cell, band) by sha256(cell:name); a third frozen as holdout by sha256(holdout:name)",
  queries: QUERIES,
  repos: chosen.map(({ query, treeSha, counts, ...r }) => ({ ...r, split: holdout.has(r.name) ? "holdout" : "train" })),
  cells: Object.fromEntries([...cells].map(([k, b]) => [k, { small: b.small.length, medium: b.medium.length, large: b.large.length }])),
};
fs.writeFileSync(path.join(HERE, "corpus.lock.json"), JSON.stringify(lock, null, 2) + "\n");
console.log(`wrote corpus.lock.json: ${chosen.length} repos in ${new Set(chosen.map((r) => r.cell)).size} cells, ${holdout.size} holdout; ${classified.length} classified candidates`);
