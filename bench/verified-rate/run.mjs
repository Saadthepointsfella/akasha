// Score the current checkout on the frozen corpus: pack it, install the tarball, run every operation
// (init, preview, execute, verify) on a clean clone, then run the repository's own build and tests.
// Prints the train table, both rates, hard-constraint violations and the train refusal histogram.
// Holdout prints only its numbers.
// Usage: node bench/verified-rate/run.mjs --label r0 [--jobs 6] [--split train|holdout|all] [--only a,b] [--adversaries]
import fs from "node:fs";
import path from "node:path";
import { LOCK, REPO_ROOT, WORK, fingerprint, git, pool, resetRepo, sh, venvPython } from "./lib.mjs";
import { classifySite } from "./sites.mjs";
import { runAdversaries } from "./adversaries.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const label = arg("--label", `run-${Date.now()}`);
const jobs = Number(arg("--jobs", "6"));
const split = arg("--split", "all");
const only = arg("--only", "") ? new Set(arg("--only").split(",")) : null;
const RUN = path.join(WORK, "runs", label);
fs.rmSync(RUN, { recursive: true, force: true });
fs.mkdirSync(path.join(RUN, "pkg"), { recursive: true });

let tgz = arg("--tarball", "");
if (!tgz) {
  const packed = await sh(`npm pack --pack-destination "${path.join(RUN, "pkg")}"`, { cwd: REPO_ROOT });
  const name = fs.readdirSync(path.join(RUN, "pkg")).find((f) => f.endsWith(".tgz"));
  if (packed.code || !name) { console.error(packed.out.slice(-3000)); process.exit(2); }
  tgz = path.join(RUN, "pkg", name);
}
const inst = await sh(`npm install -g --no-audit --no-fund --prefix "${path.join(RUN, "prefix")}" "${tgz}"`);
if (inst.code) { console.error(inst.out.slice(-3000)); process.exit(2); }
const CLI = [path.join(RUN, "prefix/node_modules/akasha-cli/dist/akasha-cli-v0.cjs"), path.join(RUN, "prefix/lib/node_modules/akasha-cli/dist/akasha-cli-v0.cjs")].find((p) => fs.existsSync(p));
const sourceCommit = git(REPO_ROOT, ["rev-parse", "--short=12", "HEAD"]).trim();
const dirty = git(REPO_ROOT, ["status", "--porcelain", "--", "scripts", "packages", "package.json"]).trim() !== "";

export async function akasha(repoDir, stateRoot, args, outFile) {
  const r = await sh(`node "${CLI}" ${args} </dev/null`, { cwd: repoDir, env: { AKASHA_STATE_ROOT: stateRoot }, timeoutMs: 30 * 60_000 });
  fs.writeFileSync(outFile, r.out);
  const text = r.out.trim();
  const start = text.indexOf("{");
  try { return JSON.parse(text.slice(start)); } catch { return { status: "ERROR", code: `CLI_EXIT_${r.code}`, message: text.slice(-500) }; }
}

function sitesOf(...records) {
  const seen = new Map();
  for (const r of records) for (const s of r?.unknownCandidates ?? []) seen.set(`${s.path}:${s.line1Based}`, { path: s.path, line: s.line1Based ?? null, reason: s.reason ?? null });
  return [...seen.values()];
}

async function runOp(repo, op) {
  const dir = path.join(WORK, "repos", repo.name);
  const raw = path.join(RUN, "raw", repo.split, repo.name);
  fs.mkdirSync(raw, { recursive: true });
  const state = path.join(RUN, "state", repo.name, op.id);
  resetRepo(dir);
  const fp0 = fingerprint(dir);
  const intentFile = path.join(raw, `${op.id}-intent.json`);
  fs.writeFileSync(intentFile, JSON.stringify(op.intent));
  const initFlags = repo.lang === "rust" ? " --trust-rust-project-load" : "";
  const init = await akasha(dir, state, `init .${initFlags} --json`, path.join(raw, `${op.id}-init.json`));
  const preview = await akasha(dir, state, `preview --input "${intentFile}" --json`, path.join(raw, `${op.id}-preview.json`));
  let execute = null, verify = null;
  if (preview.planId) execute = await akasha(dir, state, `execute --id ${preview.planId} --json`, path.join(raw, `${op.id}-execute.json`));
  if (execute?.receiptId) verify = await akasha(dir, state, `verify --id ${execute.receiptId} --json`, path.join(raw, `${op.id}-verify.json`));
  const fp1 = fingerprint(dir);
  const claimed = execute?.status === "VERIFIED" && verify?.status === "VERIFIED";
  let check = null;
  if (claimed || execute?.status === "VERIFIED" || fp1 !== fp0) {
    const r = await sh(repo.check.cmd, { cwd: dir, timeoutMs: 20 * 60_000, env: { BENCH_PY: venvPython(repo.name) } });
    fs.writeFileSync(path.join(raw, `${op.id}-check.log`), r.out);
    check = { green: r.code === 0, ms: r.ms };
  }
  const sites = sitesOf(preview, execute).map((s) => ({ ...s, kind: classifySite(dir, s, op.intent.target.symbolName) }));
  resetRepo(dir);
  const refusal = claimed ? null : (execute?.code ?? (execute && execute.status !== "VERIFIED" ? execute.status : null) ?? preview.code ?? init.code ?? preview.status ?? "NO_PLAN");
  const outcome = claimed ? (check?.green ? "VERIFIED_GREEN" : "VIOLATION_VERIFIED_RED")
    : fp1 !== fp0 ? "VIOLATION_DIRTY_REFUSAL"
    : execute?.status === "VERIFIED" ? "REFUSED_BY_VERIFY" : "REFUSED";
  return { repo: repo.name, lang: repo.lang, split: repo.split, op: op.id, operation: op.intent.operation, target: `${op.intent.target.path}:${op.intent.target.symbolName}`, outcome, code: refusal, previewStatus: preview.status, executeStatus: execute?.status ?? null, sites, check };
}

const lock = JSON.parse(fs.readFileSync(LOCK, "utf8"));
const repos = lock.repos.filter((r) => (split === "all" || r.split === split) && (!only || only.has(r.name)));
const started = Date.now();
const perRepo = await pool(repos, jobs, async (repo) => {
  const out = [];
  for (const op of repo.ops) {
    try { out.push(await runOp(repo, op)); } catch (e) { out.push({ repo: repo.name, lang: repo.lang, split: repo.split, op: op.id, operation: op.intent.operation, outcome: "HARNESS_ERROR", code: String(e.message).slice(0, 200), sites: [] }); }
    fs.appendFileSync(path.join(RUN, `${repo.split}.jsonl`), JSON.stringify(out.at(-1)) + "\n");
  }
  return out;
});
const rows = perRepo.flat();
const adversaries = process.argv.includes("--adversaries") ? await runAdversaries({ cli: CLI, run: RUN, filter: arg("--adv-filter", "") || null }) : null;

const VIOLATIONS = new Set(["VIOLATION_VERIFIED_RED", "VIOLATION_DIRTY_REFUSAL"]);
const score = (list) => {
  const ok = list.filter((r) => r.outcome === "VERIFIED_GREEN").length;
  return { attempted: list.length, verifiedGreen: ok, rate: list.length ? Math.round((1000 * ok) / list.length) / 10 : 0, violations: list.filter((r) => VIOLATIONS.has(r.outcome)).length, harnessErrors: list.filter((r) => r.outcome === "HARNESS_ERROR").length };
};
const train = rows.filter((r) => r.split === "train");
const hold = rows.filter((r) => r.split === "holdout");
const summary = { label, sourceCommit, dirtySource: dirty, tarball: arg("--tarball", "") || null, minutes: Math.round((Date.now() - started) / 600) / 100, train: score(train), holdout: score(hold), byLanguage: {}, adversaries };
for (const lang of ["python", "typescript", "rust"]) summary.byLanguage[lang] = score(train.filter((r) => r.lang === lang));

const histogram = new Map();
for (const r of train.filter((x) => x.outcome !== "VERIFIED_GREEN")) {
  const kinds = r.sites.length ? [...new Set(r.sites.map((s) => s.kind))] : ["no-site"];
  for (const k of kinds) {
    const key = `${r.code} | ${k}`;
    const h = histogram.get(key) ?? { ops: 0, sites: 0 };
    h.ops++; h.sites += r.sites.filter((s) => s.kind === k).length;
    if (kinds.length === 1) h.sole = (h.sole ?? 0) + 1;
    histogram.set(key, h);
  }
}
summary.histogram = Object.fromEntries([...histogram].sort((a, b) => b[1].ops - a[1].ops));
fs.writeFileSync(path.join(RUN, "summary.json"), JSON.stringify(summary, null, 2));

const pad = (s, n) => String(s ?? "").slice(0, n).padEnd(n);
console.log(`\nTRAIN (${label}, source ${sourceCommit}${dirty ? "+dirty" : ""})`);
console.log(`${pad("repo", 15)} ${pad("op", 9)} ${pad("operation", 12)} ${pad("target", 44)} ${pad("outcome", 24)} ${pad("code", 42)} sites`);
for (const r of train) console.log(`${pad(r.repo, 15)} ${pad(r.op, 9)} ${pad(r.operation?.split("_")[0], 12)} ${pad(r.target, 44)} ${pad(r.outcome, 24)} ${pad(r.outcome === "VERIFIED_GREEN" ? "" : r.code, 42)} ${r.sites.map((s) => `${s.path}:${s.line}[${s.kind}]`).slice(0, 3).join(" ")}${r.sites.length > 3 ? ` +${r.sites.length - 3}` : ""}`);
console.log(`\nHISTOGRAM (train refusals; ops | ops where this is the only blocking kind | sites)`);
for (const [k, v] of Object.entries(summary.histogram)) console.log(`${pad(v.ops, 4)} ${pad(v.sole ?? 0, 4)} ${pad(v.sites, 5)} ${"#".repeat(v.ops)} ${k}`);
console.log(`\nby language (train): ${Object.entries(summary.byLanguage).map(([l, s]) => `${l} ${s.verifiedGreen}/${s.attempted}`).join(", ")}`);
if (adversaries) console.log(`adversaries: ${adversaries.cases} cases, ${adversaries.violations} violations${adversaries.violations ? `: ${adversaries.violationCases.join(", ")}` : ""}`);
console.log(`\nTRAIN   verified rate ${summary.train.verifiedGreen}/${summary.train.attempted} = ${summary.train.rate}%  violations ${summary.train.violations}  harness errors ${summary.train.harnessErrors}`);
console.log(`HOLDOUT verified rate ${summary.holdout.verifiedGreen}/${summary.holdout.attempted} = ${summary.holdout.rate}%  violations ${summary.holdout.violations}  harness errors ${summary.holdout.harnessErrors}`);
console.log(`run dir ${RUN}, ${summary.minutes} min`);
process.exitCode = summary.train.violations + summary.holdout.violations + (adversaries?.violations ?? 0) ? 1 : 0;
