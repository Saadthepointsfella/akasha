import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BENCH = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(BENCH, "..", "..");
export const WORK = path.resolve(process.env.AKASHA_BENCH_WORK || path.join(REPO_ROOT, "..", "akasha-bench-work"));
export const LOCK = path.join(BENCH, "corpus.lock.json");
export const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
export const IS_WIN = process.platform === "win32";
export const venvPython = (name) => path.join(WORK, "venvs", name, IS_WIN ? "Scripts/python.exe" : "bin/python");

export function sh(cmd, { cwd, timeoutMs = 15 * 60_000, env = {} } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn("bash", ["-c", cmd], { cwd, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const keep = (b) => { out += b; if (out.length > 400_000) out = out.slice(-200_000); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => { out += `\n[timeout after ${timeoutMs} ms]`; spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]); child.kill("SIGKILL"); }, timeoutMs);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 124, out, ms: Date.now() - started }); });
  });
}

export function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} in ${cwd}: ${r.stderr}`);
  return r.stdout;
}

export function fingerprint(cwd) {
  const files = git(cwd, ["ls-files", "-co", "--exclude-standard", "-z"]).split("\0").filter(Boolean).sort();
  const h = crypto.createHash("sha256");
  for (const f of files) {
    h.update(f + "\0");
    try { h.update(fs.readFileSync(path.join(cwd, f))); } catch { h.update("<missing>"); }
  }
  return h.digest("hex").slice(0, 16);
}

export function resetRepo(cwd) {
  git(cwd, ["checkout", "-q", "--", "."]);
  git(cwd, ["clean", "-qfd", "-e", "*.pyd", "-e", "*.so", "-e", "*.egg-info"]);
}

export async function pool(items, jobs, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, async () => {
    while (next < items.length) { const i = next++; results[i] = await fn(items[i], i); }
  }));
  return results;
}

export const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } };
