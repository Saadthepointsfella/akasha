// Build corpus.lock.json: clone each pool candidate, install it, keep the first 10 per language whose own
// build and tests pass unmodified, pick 5 operations per repo from symbols with 3+ references, freeze a third as holdout.
// Usage: node bench/verified-rate/corpus.mjs [--jobs 6]
import fs from "node:fs";
import path from "node:path";
import { BENCH, LOCK, WORK, git, pool, resetRepo, sh, sha, venvPython } from "./lib.mjs";

const PER_LANGUAGE = 10;
const OPS_PER_REPO = 5;
const MIN_REFS = 3;
const jobs = Number(process.argv[process.argv.indexOf("--jobs") + 1]) || 6;
const poolSpec = JSON.parse(fs.readFileSync(path.join(BENCH, "pool.json"), "utf8"));
fs.mkdirSync(path.join(WORK, "repos"), { recursive: true });
fs.mkdirSync(path.join(WORK, "setup-logs"), { recursive: true });

const PY_REQS = ["requirements/tests.txt", "requirements/test.txt", "requirements-test.txt", "test-requirements.txt", "requirements-dev.txt", "tests/requirements.txt", "requirements/dev.txt"];

async function install(lang, c, dir) {
  if (lang === "python") {
    const py = venvPython(c.name);
    const reqs = PY_REQS.filter((r) => fs.existsSync(path.join(dir, r))).map((r) => `-r ${r}`).join(" ");
    return sh(`python -m venv "${path.dirname(path.dirname(py))}" && "${py}" -m pip install -q -e . pytest ${(c.pip ?? []).join(" ")} ${reqs}`, { cwd: dir });
  }
  if (lang === "typescript") {
    const pm = fs.existsSync(path.join(dir, "pnpm-lock.yaml")) ? "pnpm install" : fs.existsSync(path.join(dir, "yarn.lock")) ? "npx -y yarn@1 install --ignore-engines" : "npm install --no-audit --no-fund";
    return sh(pm, { cwd: dir });
  }
  return sh("cargo fetch -q", { cwd: dir });
}

function tsCheck(dir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const run = fs.existsSync(path.join(dir, "pnpm-lock.yaml")) ? "pnpm run" : "npm run";
  const parts = [];
  if (fs.existsSync(path.join(dir, "tsconfig.json"))) parts.push("npx tsc --noEmit -p tsconfig.json");
  if (deps.vitest) parts.push("npx vitest run");
  else if (deps.jest) parts.push("npx jest");
  else if (deps.ava) parts.push("npx ava");
  else if (pkg.scripts?.test) parts.push("npm test");
  if (pkg.scripts?.build) parts.push(`${run} build`);
  return parts.join(" && ");
}

function checkCandidates(lang, c, dir) {
  if (c.check) return [c.check];
  if (lang === "python") return [`"$BENCH_PY" -m pytest -q -p no:cacheprovider`];
  if (lang === "typescript") return [tsCheck(dir)];
  return ["cargo check --all-targets --offline && cargo test --offline", "cargo check --lib --tests --offline && cargo test --offline"];
}

function symbols(lang, dir) {
  const script = { python: "symbols_py.py", typescript: "symbols_ts.mjs", rust: "symbols_rs.mjs" }[lang];
  const cmd = lang === "python" ? `python "${path.join(BENCH, script)}" "${dir}"` : `node "${path.join(BENCH, script)}" "${dir}"`;
  return sh(cmd).then((r) => (r.code === 0 ? JSON.parse(r.out) : null));
}

const newName = (lang, name) => {
  if (/^[A-Z0-9_]+$/.test(name) && /[A-Z]/.test(name)) return `${name}_RENAMED`;
  if (/^[A-Z]/.test(name) || lang === "typescript") return `${name}Renamed`;
  return `${name}_renamed`;
};
const movedFile = (lang, file) => {
  const ext = path.posix.extname(file), stem = file.slice(0, -ext.length);
  return lang === "typescript" ? `${stem}-moved${ext}` : `${stem}_moved${ext}`;
};
const extraParam = {
  python: { name: "extra_arg", declaration: "extra_arg", expression: "None" },
  typescript: { name: "extraArg", declaration: "extraArg: number", expression: "0" },
  rust: { name: "extra_arg", declaration: "extra_arg: u8", expression: "0" },
};

function pickOps(lang, repo, table) {
  const names = new Set(table.names);
  const eligible = table.declarations.filter((d) => d.refs >= MIN_REFS && d.name.length > 2 && !names.has(newName(lang, d.name)));
  const order = (kind) => (d) => sha(`${repo}:${kind}:${d.path}:${d.name}:${d.line}`);
  const sorted = (list, kind) => list.map((d) => [order(kind)(d), d]).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((x) => x[1]);
  const used = new Set();
  const take = (list, kind) => { const d = sorted(list, kind).find((x) => !used.has(x.name)); if (d) used.add(d.name); return d; };
  const target = (d) => ({ kind: "SYMBOL_QUERY", path: d.path, symbolName: d.name, line1Based: d.line });
  const ops = [];
  const contract = take(eligible.filter((d) => d.kind === "function" && d.topLevel && d.plainParams), "contract");
  if (contract) {
    const p = extraParam[lang];
    ops.push({ id: "contract", intent: { operation: "CHANGE_CONTRACT_OR_SIGNATURE", target: target(contract), delta: { kind: "INSERT_PARAMETER", position: contract.params, parameter: { name: p.name, declaration: p.declaration }, callerAdaptation: { kind: "INSERT_ARGUMENT", position: contract.params, expression: p.expression } } } });
  }
  const move = take(eligible.filter((d) => d.topLevel && ["function", "class", "struct", "enum", "trait"].includes(d.kind)), "move");
  if (move) ops.push({ id: "move", intent: { operation: "MOVE_SYMBOL_OR_FILE", target: target(move), destination: movedFile(lang, move.path) } });
  for (let i = 0; ops.length < OPS_PER_REPO; i++) {
    const d = take(eligible, `rename${i}`);
    if (!d) break;
    ops.push({ id: `rename${i + 1}`, intent: { operation: "RENAME_SYMBOL", target: target(d), newName: newName(lang, d.name) } });
  }
  return { ops, eligible: eligible.length };
}

const candidates = Object.entries(poolSpec).filter(([k]) => k !== "comment").flatMap(([lang, list]) => list.map((c, index) => ({ lang, index, ...c })));
const results = await pool(candidates, jobs, async (c) => {
  const dir = path.join(WORK, "repos", c.name);
  const log = (m) => fs.appendFileSync(path.join(WORK, "setup-logs", `${c.name}.log`), m + "\n");
  if (!fs.existsSync(dir)) {
    const r = await sh(`git clone -q --depth 1 ${c.url} "${dir}"`);
    if (r.code) return { ...c, accepted: false, reason: "clone failed" };
  }
  const commit = git(dir, ["rev-parse", "HEAD"]).trim();
  const inst = await install(c.lang, c, dir);
  log(`install rc=${inst.code}\n${inst.out.slice(-4000)}`);
  if (inst.code) return { ...c, commit, accepted: false, reason: "install failed" };
  let check = null;
  for (const cmd of checkCandidates(c.lang, c, dir)) {
    const r = await sh(cmd, { cwd: dir, env: { BENCH_PY: venvPython(c.name) } });
    log(`baseline [${cmd}] rc=${r.code} ${r.ms}ms\n${r.out.slice(-4000)}`);
    resetRepo(dir);
    if (r.code === 0) { check = { cmd, baselineMs: r.ms }; break; }
  }
  if (!check) return { ...c, commit, accepted: false, reason: "baseline build or tests fail" };
  const table = await symbols(c.lang, dir);
  if (!table) return { ...c, commit, accepted: false, reason: "symbol extraction failed" };
  const { ops, eligible } = pickOps(c.lang, c.name, table);
  if (ops.length < OPS_PER_REPO) return { ...c, commit, accepted: false, reason: `only ${ops.length} operations from ${eligible} eligible symbols` };
  console.error(`[corpus] ${c.lang} ${c.name} accepted (${eligible} eligible symbols)`);
  return { ...c, commit, accepted: true, check, eligibleSymbols: eligible, ops };
});

const repos = [];
const rejected = [];
for (const lang of ["python", "typescript", "rust"]) {
  const mine = results.filter((r) => r.lang === lang).sort((a, b) => a.index - b.index);
  const kept = mine.filter((r) => r.accepted).slice(0, PER_LANGUAGE);
  rejected.push(...mine.filter((r) => !r.accepted).map((r) => ({ lang, name: r.name, reason: r.reason })));
  if (kept.length < PER_LANGUAGE) console.error(`[corpus] WARNING ${lang}: only ${kept.length} repos accepted`);
  repos.push(...kept);
}
const holdout = new Set();
for (const lang of ["python", "typescript", "rust"]) {
  repos.filter((r) => r.lang === lang).sort((a, b) => (sha(`holdout:${a.name}`) < sha(`holdout:${b.name}`) ? -1 : 1)).slice(0, 3).forEach((r) => holdout.add(r.name));
}
const target = Math.round(repos.length / 3);
for (const r of [...repos].sort((a, b) => (sha(`holdout:${a.name}`) < sha(`holdout:${b.name}`) ? -1 : 1))) if (holdout.size < target) holdout.add(r.name);

const lock = {
  schema: "akasha.bench.corpus.v1",
  rule: `first ${PER_LANGUAGE} pool repos per language with a green baseline; ${OPS_PER_REPO} operations per repo from declarations with ${MIN_REFS}+ references, ordered by sha256; holdout = 3 per language by sha256("holdout:"+name), topped up to a third`,
  repos: repos.map(({ index, accepted, ...r }) => ({ ...r, split: holdout.has(r.name) ? "holdout" : "train" })),
  rejected,
};
fs.writeFileSync(LOCK, JSON.stringify(lock, null, 2) + "\n");
console.log(`wrote ${LOCK}: ${lock.repos.length} repos (${lock.repos.filter((r) => r.split === "holdout").length} holdout), ${lock.repos.reduce((n, r) => n + r.ops.length, 0)} operations; rejected ${rejected.length}`);
