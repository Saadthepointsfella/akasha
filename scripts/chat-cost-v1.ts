// Measures what one map-chat turn costs, through the same code the UI runs (AkashaUiBackend.startChat).
// For each question it records total tokens, seconds, tool calls and the answer, and splits the tokens into the
// system prompt, tool schemas, the turn message, tool results and file reads.
//   node --import tsx scripts/chat-cost-v1.ts --repo <scanned repo> [--file <repo-relative path>] [--out <json>]
//        [--question "..."]... [--no-calibrate]
// Needs the `claude` CLI signed in. Each question is one real model turn; calibration adds three one-word turns.
// How the split is measured, not estimated:
//   - Claude reports usage per model call. Call k's input = system + tool schemas + turn message + everything
//     returned so far, so a tool result's size is input(k+1) - input(k) - output(k).
//   - The turn's total is Claude's own result row: every input token (cache reads and writes included) plus the output.
//     Streamed assistant rows carry only a partial output count, so they size inputs, never the total.
//   - Calibration runs the same spawn with the prompt "Reply with the single word OK." three ways: as is (A),
//     without any tools (B), and without tools and with a one-line system prompt (C). Tool schemas = A - B and
//     system prompt = B - C. The turn message is the first call's input minus both.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { AkashaUiBackend, buildAgentSpawn } from "./akasha-ui-backend-v0";
import { operationUiRuntimeDir } from "./lib/akasha-operation-ui-events-v0";
import { publicStatus } from "./akasha-public-runtime-v0";

const DEFAULT_QUESTIONS = ["What does this file do?", "What depends on this file?", "What can't you prove about this file?", "whats this?"];
const argv = process.argv.slice(2);
const opt = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const repo = path.resolve(opt("--repo") ?? process.cwd());
const file = opt("--file") ?? null;
const out = opt("--out");
const questions = argv.flatMap((value, i) => (argv[i - 1] === "--question" ? [value] : []));
const asked = questions.length ? questions : DEFAULT_QUESTIONS;
const runRoot = String((publicStatus(repo) as any)?.index?.runRoot ?? "");
if (!runRoot) throw new Error("CHAT_COST_INDEX_REQUIRED: scan the repository first");
const newBackend = (): AkashaUiBackend => new AkashaUiBackend({ repoPath: repo, runRoot, noOpen: true });

type Call = { id: string; input: number; output: number; toolUses: { id: string; name: string; input: unknown }[] };
type Parsed = { calls: Call[]; results: Map<string, string>; tools: string[]; answer: string; cost: number | null; resultUsage: unknown };

function parseTranscript(text: string): Parsed {
  const calls = new Map<string, Call>(); const results = new Map<string, string>(); let tools: string[] = []; let answer = ""; let cost: number | null = null; let resultUsage: unknown = null;
  for (const line of text.split(/\r?\n/)) {
    let row: any; try { row = JSON.parse(line); } catch { continue; }
    if (row.type === "system" && row.subtype === "init") tools = row.tools ?? [];
    if (row.type === "assistant" && row.message?.id) {
      const u = row.message.usage ?? {};
      const call = calls.get(row.message.id) ?? { id: row.message.id, input: 0, output: 0, toolUses: [] };
      call.input = Number(u.input_tokens ?? 0) + Number(u.cache_creation_input_tokens ?? 0) + Number(u.cache_read_input_tokens ?? 0);
      call.output = Math.max(call.output, Number(u.output_tokens ?? 0));
      for (const block of row.message.content ?? []) if (block.type === "tool_use") call.toolUses.push({ id: block.id, name: block.name, input: block.input });
      calls.set(row.message.id, call);
    }
    if (row.type === "user") for (const block of row.message?.content ?? []) if (block.type === "tool_result") results.set(block.tool_use_id, typeof block.content === "string" ? block.content : JSON.stringify(block.content));
    if (row.type === "result") { answer = String(row.result ?? ""); cost = typeof row.total_cost_usd === "number" ? row.total_cost_usd : null; resultUsage = row.usage ?? null; }
  }
  return { calls: [...calls.values()], results, tools, answer, cost, resultUsage };
}

const isFileRead = (name: string): boolean => name === "Read" || name === "mcp__akasha__akasha_read";

/** The turn total from the result row: input, cache writes, cache reads and output. */
function resultTotal(usage: any): number | null {
  if (!usage || typeof usage !== "object") return null;
  return Number(usage.input_tokens ?? 0) + Number(usage.cache_creation_input_tokens ?? 0) + Number(usage.cache_read_input_tokens ?? 0) + Number(usage.output_tokens ?? 0);
}

function split(parsed: Parsed): { total: number; toolResults: number; fileReads: number; perCall: { input: number; output: number }[]; toolCalls: { name: string; input: unknown; tokens: number }[] } {
  const { calls, results } = parsed; let toolResults = 0, fileReads = 0; const toolCalls: { name: string; input: unknown; tokens: number }[] = [];
  calls.forEach((call, k) => {
    if (!call.toolUses.length) return;
    const next = calls[k + 1]; const added = next ? Math.max(0, next.input - call.input - call.output) : 0;
    const sizes = call.toolUses.map((use) => (results.get(use.id) ?? "").length || 1); const sum = sizes.reduce((a, b) => a + b, 0);
    call.toolUses.forEach((use, i) => {
      const tokens = Math.round(added * sizes[i]! / sum);
      toolCalls.push({ name: use.name, input: use.input, tokens });
      if (isFileRead(use.name)) fileReads += tokens; else toolResults += tokens;
    });
  });
  return { total: resultTotal(parsed.resultUsage) ?? calls.reduce((a, c) => a + c.input + c.output, 0), toolResults, fileReads, perCall: calls.map((c) => ({ input: c.input, output: c.output })), toolCalls };
}

function runClaude(spec: { command: string; args: string[]; env: NodeJS.ProcessEnv }, stdin: string): Parsed {
  const r = spawnSync(spec.command, spec.args, { cwd: repo, env: spec.env, input: stdin, encoding: "utf8", windowsHide: true, timeout: 300_000, maxBuffer: 64 << 20 });
  if (r.status !== 0 && !r.stdout) throw new Error(`CHAT_COST_CALIBRATION_FAILED: ${r.stderr}`);
  return parseTranscript(r.stdout);
}

// Same spawn with no tools at all: no built-ins, no MCP server (strict config with none given), optional other system prompt.
function withoutTools(args: string[], system?: string): string[] {
  const outArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (["--mcp-config", "--allowedTools", "--disallowedTools", "--tools"].includes(a)) { i++; continue; }
    if (a === "--system-prompt" && system !== undefined) { outArgs.push(a, system); i++; continue; }
    outArgs.push(a);
  }
  if (!outArgs.includes("--strict-mcp-config")) outArgs.push("--strict-mcp-config");
  return [...outArgs, "--tools", ""];
}

function calibrate(backend: AkashaUiBackend): { systemPrompt: number; toolSchemas: number; fixedOverhead: number; fixedA: number; tools: string[] } {
  const root = backend.roots().find((r) => r.active)!;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-chat-cost-"));
  const ok = "Reply with the single word OK.";
  const spec = buildAgentSpawn("claude", repo, root.runRoot, dir, ok);
  const a = runClaude(spec, ok); const b = runClaude({ ...spec, args: withoutTools(spec.args) }, ok); const c = runClaude({ ...spec, args: withoutTools(spec.args, "Answer briefly.") }, ok);
  const first = (p: Parsed): number => p.calls[0]?.input ?? 0;
  // C still carries what Claude Code adds on its own (environment, hook output, its tool-use preamble): the fixed overhead.
  return { systemPrompt: first(b) - first(c), toolSchemas: first(a) - first(b), fixedOverhead: first(c), fixedA: first(a), tools: a.tools };
}

async function ask(question: string): Promise<Record<string, unknown>> {
  const backend = newBackend();
  const selection = file ? { id: file, kind: "file", label: file, file } : undefined;
  const started = Date.now();
  const { threadId } = backend.startChat("claude", question, undefined, selection);
  const session = backend.sessions.get(threadId)!;
  while (session.process) await new Promise((resolve) => setTimeout(resolve, 200));
  const seconds = (Date.now() - started) / 1000;
  const sessionDir = path.join(operationUiRuntimeDir(backend.repoPath), "sessions", threadId);
  const transcript = fs.readdirSync(sessionDir).filter((n) => /\.stdout\.jsonl$/.test(n)).sort().pop()!;
  const parsed = parseTranscript(fs.readFileSync(path.join(sessionDir, transcript), "utf8"));
  const s = split(parsed);
  return { question, seconds, firstCallInput: parsed.calls[0]?.input ?? 0, modelCalls: parsed.calls.length, toolCallCount: s.toolCalls.length, ...s, exposedTools: parsed.tools, costUsd: parsed.cost, resultUsage: parsed.resultUsage, answer: parsed.answer };
}

function applyCalibration(row: Record<string, unknown>, calibration: ReturnType<typeof calibrate>): void {
  row.systemPrompt = calibration.systemPrompt; row.toolSchemas = calibration.toolSchemas; row.fixedOverhead = calibration.fixedOverhead;
  row.turnMessage = Number(row.firstCallInput) - calibration.systemPrompt - calibration.toolSchemas - calibration.fixedOverhead;
}

async function main(): Promise<void> {
  // --recalibrate: keep the measured questions in --out and redo only the calibration.
  const previous = argv.includes("--recalibrate") && out && fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null;
  const calibration = argv.includes("--no-calibrate") ? previous?.calibration ?? null : calibrate(newBackend());
  const rows: Record<string, unknown>[] = previous ? previous.rows : [];
  if (!previous) for (const question of asked) {
    const row = await ask(question); rows.push(row);
    console.error(`${question} | total ${row.total} | ${row.seconds}s | ${row.toolCallCount} tool calls`);
  }
  for (const row of rows) row.total = resultTotal(row.resultUsage) ?? row.total;
  if (calibration) for (const row of rows) applyCalibration(row, calibration);
  // The repository by its public remote and commit; its local path never leaves this machine (written as <repo>).
  const git = (...args: string[]): string => String(spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" }).stdout ?? "").trim();
  const repository = { remote: git("remote", "get-url", "origin").replace(/\.git$/, ""), commit: git("rev-parse", "HEAD") };
  const report = { schemaVersion: "akasha.chat_cost.v1", repository, file, measuredAt: previous?.measuredAt ?? new Date().toISOString(), calibration, rows };
  let text = `${JSON.stringify(report, null, 2)}\n`;
  for (const local of [repo, repo.replace(/\\/g, "/"), JSON.stringify(repo).slice(1, -1)]) text = text.split(local).join("<repo>");
  if (out) fs.writeFileSync(out, text);
  console.log(JSON.stringify({ calibration, rows: rows.map((r) => ({ question: r.question, total: r.total, firstCallInput: r.firstCallInput, systemPrompt: r.systemPrompt, toolSchemas: r.toolSchemas, fixedOverhead: r.fixedOverhead, turnMessage: r.turnMessage, toolResults: r.toolResults, fileReads: r.fileReads, seconds: r.seconds, toolCalls: r.toolCallCount })) }, null, 1));
}

main().catch((cause) => { console.error(cause instanceof Error ? cause.stack : String(cause)); process.exit(1); });
