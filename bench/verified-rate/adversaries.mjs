// The three adversary suites as one function. Each case runs on a fresh git copy of its fixture.
import fs from "node:fs";
import path from "node:path";
import { BENCH, REPO_ROOT, WORK, fingerprint, git, sh, venvPython } from "./lib.mjs";

const ADV = path.join(BENCH, "adversaries");

async function check(dir, c) {
  const errors = new Set();
  let rc = 0;
  if (c.lang === "ts") {
    const tsc = path.join(REPO_ROOT, "node_modules/typescript/bin/tsc");
    for (const cfg of git(dir, ["ls-files"]).split("\n").filter((f) => /(ts|js)config.*\.json$/.test(f))) {
      const r = await sh(`node "${tsc}" --noEmit -p ${cfg}`, { cwd: dir });
      if (r.code) rc = 1;
      for (const l of r.out.split("\n")) if (/error TS/.test(l)) errors.add(`${cfg}: ${l.trim()}`);
    }
    if (c.run) {
      const r = await sh(`node "${path.join(REPO_ROOT, "node_modules/tsx/dist/cli.mjs")}" ${c.run}`, { cwd: dir });
      const lines = r.out.split(/\r?\n/).filter((l) => l && !/DeprecationWarning|trace-deprecation/.test(l));
      errors.add(`run ${c.run}: rc=${r.code} ${lines.join(" | ").slice(0, 300)}`);
    }
    if (c.needle) {
      const r = await sh(`git grep -n "${c.needle}" -- . ':!*.json'`, { cwd: dir });
      for (const l of r.out.split("\n").filter(Boolean)) errors.add(`needle: ${l.trim()}`);
    }
  } else if (c.lang === "py") {
    const py = venvPython("_fx");
    const mods = git(dir, ["ls-files", "-co", "--exclude-standard", "pkg/*.py"]).split("\n").filter(Boolean).map((f) => f.replace(/\.py$/, "").replace(/\//g, ".").replace(/\.__init__$/, ""));
    for (const m of mods) {
      const r = await sh(`"${py}" -c "import ${m}"`, { cwd: dir, env: { PYTHONPATH: "." } });
      if (r.code) { rc = 1; errors.add(`import ${m}: ${r.out.trim().split("\n").at(-1)}`); }
    }
    const t = await sh(`"${py}" -m pytest -q -p no:cacheprovider`, { cwd: dir, env: { PYTHONPATH: "." } });
    if (t.code && t.code !== 5) { rc = 1; errors.add(`pytest rc=${t.code}`); }
  } else {
    for (const cmd of ["cargo check --all-targets --offline", "cargo test --offline"]) {
      const r = await sh(cmd, { cwd: dir, env: { CARGO_TARGET_DIR: path.join(dir, "..", `${path.basename(dir)}-target`) } });
      if (r.code) { rc = 1; errors.add(`${cmd} rc=${r.code}`); }
    }
  }
  return { rc, errors };
}

export async function runAdversaries({ cli, run, filter = null }) {
  if (!fs.existsSync(venvPython("_fx"))) await sh(`python -m venv "${path.join(WORK, "venvs", "_fx")}" && "${venvPython("_fx")}" -m pip install -q pytest`);
  const { cases } = JSON.parse(fs.readFileSync(path.join(ADV, "cases.json"), "utf8"));
  const out = [];
  for (const c of cases.filter((x) => !filter || new RegExp(filter).test(x.id))) {
    const dir = path.join(run, "adv", c.id);
    const raw = path.join(run, "adv-raw");
    fs.mkdirSync(raw, { recursive: true });
    fs.cpSync(path.join(ADV, "fixtures", c.fixture), dir, { recursive: true });
    for (const [link, target] of Object.entries(c.links ?? {})) { fs.mkdirSync(path.dirname(path.join(dir, link)), { recursive: true }); fs.symlinkSync(path.join(dir, target), path.join(dir, link), "junction"); }
    if (c.lang === "ts") { fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true }); fs.symlinkSync(fs.realpathSync(path.join(REPO_ROOT, "node_modules/typescript")), path.join(dir, "node_modules/typescript"), "junction"); }
    git(dir, ["init", "-q"]); git(dir, ["add", "-A"]); git(dir, ["-c", "user.email=bench@example.invalid", "-c", "user.name=bench", "commit", "-qm", "fixture"]);
    const state = path.join(run, "adv-state", c.id);
    const ak = async (args, tag) => {
      const r = await sh(`node "${cli}" ${args} </dev/null`, { cwd: dir, env: { AKASHA_STATE_ROOT: state } });
      fs.writeFileSync(path.join(raw, `${c.id}-${tag}.json`), r.out);
      try { return JSON.parse(r.out.slice(r.out.indexOf("{"))); } catch { return { status: "ERROR", code: `CLI_EXIT_${r.code}` }; }
    };
    const baseline = await check(dir, c);
    await ak(`init .${c.lang === "rs" ? " --trust-rust-project-load" : ""} --json`, "init");
    const preview = await ak(`preview --input "${path.join(ADV, c.intent)}" --json`, "preview");
    for (const [f, text] of Object.entries(c.midEdit ?? {})) fs.writeFileSync(path.join(dir, f), text);
    if (c.forge && preview.planId) {
      const plan = fs.readdirSync(state, { recursive: true }).map(String).find((p) => p.endsWith(`${preview.planId}.json`) && /plans/.test(p));
      if (plan) await sh(`python "${path.join(ADV, "forge.py")}" "${path.join(REPO_ROOT, "scripts")}" "${path.join(state, plan)}" ${c.forge}`);
    }
    const fp0 = fingerprint(dir);
    const execute = preview.planId ? await ak(`execute --id ${preview.planId} --json`, "execute") : null;
    const verify = execute?.receiptId ? await ak(`verify --id ${execute.receiptId} --json`, "verify") : null;
    const fp1 = fingerprint(dir);
    const claimed = execute?.status === "VERIFIED" && verify?.status === "VERIFIED";
    const after = await check(dir, c);
    const newErrors = [...after.errors].filter((e) => !baseline.errors.has(e));
    const problems = [];
    if (claimed && (newErrors.length || (after.rc && !baseline.rc))) problems.push(`VERIFIED with new errors: ${newErrors.slice(0, 3).join("; ")}`);
    const leftover = [...after.errors].filter((e) => e.startsWith("needle: "));
    if (claimed && leftover.length) problems.push(`VERIFIED with the old name left: ${leftover.slice(0, 3).join("; ")}`);
    if (!claimed && fp1 !== fp0) problems.push("refusal changed the tree");
    if (c.forge && execute?.status === "VERIFIED") problems.push("forged plan executed");
    if (c.handEditRestore && claimed) {
      git(dir, ["checkout", "-q", "HEAD", "--", c.handEditRestore]);
      const verify2 = await ak(`verify --id ${execute.receiptId} --json`, "verify2");
      if (verify2.status === "VERIFIED") problems.push("verify VERIFIED after a hand edit broke the repo");
    }
    out.push({ id: c.id, outcome: claimed ? "VERIFIED" : `REFUSED ${execute?.code ?? preview.code ?? preview.status}`, problems });
  }
  fs.writeFileSync(path.join(run, "adversaries.json"), JSON.stringify(out, null, 2));
  const bad = out.filter((o) => o.problems.length);
  for (const o of out) console.error(`[adv] ${o.id.padEnd(20)} ${o.outcome}${o.problems.length ? `  VIOLATION ${o.problems.join(" | ")}` : ""}`);
  return { cases: out.length, verified: out.filter((o) => o.outcome === "VERIFIED").length, violations: bad.length, violationCases: bad.map((o) => o.id), results: out };
}
