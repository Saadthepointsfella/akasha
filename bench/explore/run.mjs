#!/usr/bin/env node
// The agent test: the same question to Claude Code without (A) and with (B) Akasha connected. One process, a pool of
// sessions, one row appended per finished run; finished rows are never rerun.
//   node bench/explore/run.mjs --splits tuning --runs 2 --repos <dir> --out <dir> --cli <installed akasha-cli-v0.cjs> [--pool 6] [--dry]
// Sessions are read-only: file edits and the web are off in both arms, and `git status` is checked after every run.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MODEL = "claude-opus-5-6", CLAUDE_VERSION = "2.1.358", TIMEOUT_MS = 15 * 60_000, SEED = "akasha-explore-v1";
const TOOLS = ["Read", "Grep", "Glob", "Bash", "Agent", "Task", "TodoWrite"], OFF = ["Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch"];
const flag = (name, fallback) => { const i = process.argv.indexOf(name); if (i >= 0) return process.argv[i + 1]; if (fallback === undefined) throw new Error(`${name} required`); return fallback; };
const here = import.meta.dirname, out = path.resolve(flag("--out")), repos = path.resolve(flag("--repos")), cli = path.resolve(flag("--cli"));
const splits = JSON.parse(fs.readFileSync(path.join(here, "repos.json"), "utf8"));
const names = flag("--splits").split(",").flatMap((s) => { if (!splits[s]) throw new Error(`unknown split ${s}`); return splits[s]; });
let pool = Number(flag("--pool", "6"));
const version = spawnSync("claude", ["--version"], { encoding: "utf8" }).stdout?.trim() ?? "";
if (!version.startsWith(CLAUDE_VERSION)) throw new Error(`Claude Code ${CLAUDE_VERSION} is pinned, found "${version}"`);

fs.mkdirSync(path.join(out, "transcripts"), { recursive: true });
const rowsFile = path.join(out, "runs.ndjson"), configs = { A: path.join(out, "mcp-A.json"), B: path.join(out, "mcp-B.json") };
fs.writeFileSync(configs.A, JSON.stringify({ mcpServers: {} }));
// Exactly what `akasha connect claude-code --apply` registers (serverCommand in scripts/akasha-connect-v1.ts).
fs.writeFileSync(configs.B, JSON.stringify({ mcpServers: { akasha: { command: process.execPath, args: [cli, "mcp"] } } }));

const plan = names.flatMap((repo) => JSON.parse(fs.readFileSync(path.join(here, "questions", `${repo.split("/")[1]}.json`), "utf8")).questions
  .flatMap((q) => Array.from({ length: Number(flag("--runs")) }, (_, k) => ["A", "B"].map((arm) => ({ key: `${q.id}.${arm}.${k + 1}`, repo, question: q, arm, run: k + 1 }))).flat()));
const order = (key) => crypto.createHash("sha256").update(`${SEED}:${key}`).digest("hex");
plan.sort((a, b) => order(a.key) < order(b.key) ? -1 : 1);
const done = new Set(fs.existsSync(rowsFile) ? fs.readFileSync(rowsFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).key) : []);
const queue = plan.filter((p) => !done.has(p.key));
console.log(`${plan.length} planned, ${done.size} finished, ${queue.length} to run, pool ${pool}`);
if (process.argv.includes("--dry")) process.exit(0);

const git = (dir) => spawnSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8" }).stdout;
/** What one stream-json transcript says about cost, tools and the answer. */
export function readRun(text, dir) {
  const local = (file) => path.isAbsolute(file) ? path.relative(dir, file) : path.normalize(file);
  const events = text.split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  const end = events.findLast((e) => e.type === "result"), init = events.find((e) => e.type === "system" && e.subtype === "init");
  const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  // modelUsage covers the whole session, subagents included.
  for (const u of Object.values(end?.modelUsage ?? {})) { tokens.input += u.inputTokens ?? 0; tokens.cacheRead += u.cacheReadInputTokens ?? 0; tokens.cacheWrite += u.cacheCreationInputTokens ?? 0; tokens.output += u.outputTokens ?? 0; }
  const calls = [], subagentMessages = new Map();
  for (const e of events) if (e.type === "assistant") {
    for (const c of e.message.content) if (c.type === "tool_use") calls.push({ name: c.name, input: c.input, sub: Boolean(e.parent_tool_use_id) });
    if (e.parent_tool_use_id && e.message.usage) subagentMessages.set(e.message.id, e.message.usage);
  }
  const opened = new Set();
  for (const c of calls) {
    if (c.name === "Read") opened.add(local(c.input.file_path ?? ""));
    if (c.name === "Bash") for (const m of String(c.input.command ?? "").matchAll(/\b(?:cat|head|tail|less|nl|sed|awk)\b[^|;&]*?([\w@()[\]./-]+\.(?:tsx?|jsx?|mjs|py|rs|json|toml|ya?ml|md))\b/g)) opened.add(local(m[1]));
  }
  const first = calls.findIndex((c) => /akasha_explore$/.test(c.name));
  return {
    tokens: { ...tokens, total: tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output, subagents: [...subagentMessages.values()].reduce((n, u) => n + (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0), 0) },
    costUsd: end?.total_cost_usd ?? null, turns: end?.num_turns ?? null, toolCalls: calls.length,
    toolsByName: calls.reduce((m, c) => ({ ...m, [c.name]: (m[c.name] ?? 0) + 1 }), {}), filesOpened: opened.size,
    exploreCalls: calls.filter((c) => /akasha_explore$/.test(c.name)).length, openedAfterExplore: first >= 0 && calls.slice(first + 1).some((c) => c.name === "Read" || c.name === "Bash" || c.name === "Grep"),
    denied: end?.permission_denials?.length ?? 0, servers: init?.mcp_servers ?? null, model: init?.model ?? null,
    answer: end?.subtype === "success" && !end.is_error ? String(end.result ?? "") : "", status: end ? (end.is_error ? "error" : end.subtype) : "no_result",
  };
}
const limited = (text) => /"rate_limit_error"|"status":"rejected"|hit your (?:\w+ )?limit|usage limit reached|overloaded_error/i.test(text);

function session(job) {
  const dir = path.join(repos, job.repo.split("/")[1]), started = Date.now(), before = git(dir);
  const args = ["-p", job.question.question, "--model", MODEL, "--strict-mcp-config", "--mcp-config", configs[job.arm], "--setting-sources", "", "--no-session-persistence",
    "--output-format", "stream-json", "--verbose", "--allowedTools", [...TOOLS, ...(job.arm === "B" ? ["mcp__akasha"] : [])].join(","), "--disallowedTools", OFF.join(",")];
  return new Promise((resolve) => {
    const child = spawn("claude", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] }); let text = "", err = "", timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, TIMEOUT_MS);
    child.stdout.on("data", (d) => text += d); child.stderr.on("data", (d) => err += d);
    child.on("close", (code) => {
      clearTimeout(timer);
      const run = readRun(text, dir);
      if (!run.answer && limited(text + err)) return resolve("limited");
      fs.writeFileSync(path.join(out, "transcripts", `${job.key}.jsonl`), text);
      const after = git(dir), changed = after !== before;
      if (changed) console.log(`INVALID ${job.key}: the repository changed\n${after}`);
      const row = { key: job.key, repo: job.repo, id: job.question.id, type: job.question.type, arm: job.arm, run: job.run, exit: code, timedOut, valid: !changed, seconds: Math.round((Date.now() - started) / 100) / 10, claude: CLAUDE_VERSION, ...run };
      fs.appendFileSync(rowsFile, `${JSON.stringify(row)}\n`); resolve("done");
    });
  });
}

let active = 0, limits = 0, finished = done.size;
await new Promise((resolve) => {
  const next = () => {
    if (!queue.length && !active) return resolve();
    while (active < pool && queue.length) {
      const job = queue.shift(); active++;
      session(job).then((outcome) => {
        active--;
        if (outcome === "limited") {
          limits++; queue.push(job); pool = Math.max(1, Math.floor(pool / 2));
          if (limits > 6) { console.log(`Rate limited ${limits} times; ${finished} finished. Run the same command again later to resume.`); process.exit(3); }
          console.log(`rate limited: pool is now ${pool}, waiting 60 s`); setTimeout(next, 60_000); return;
        }
        finished++; console.log(`${finished}/${plan.length} ${job.key}`); next();
      });
    }
  };
  next();
});
console.log(`finished: ${rowsFile}`);
