#!/usr/bin/env node
// Token budget for a map-chat turn on a selected file tile, on a scanned repository (CI: the demo repository).
//   node scripts/chat-turn-budget-v1-test.mjs --repo <scanned repo> --run <runRoot> [--file <repo-relative>] [--live]
// Static (no model, runs in CI): the first model call's input is the chat system prompt, the chat MCP server's
// instructions and tool schemas, Claude Code's fixed overhead, and the turn message with the file's card. The test
// builds those exact bytes from the shipped dist, converts them to tokens at a conservative ratio and fails above
// FIRST_CALL_CEILING. It also fails if the card in the turn message lacks what the card says about the file.
// --live (needs the `claude` CLI signed in): asks two questions the card answers and fails if a turn reads any source
// or its measured total exceeds TURN_CEILING.
// Ceilings come from bench/chat-cost/after.json (documenso, docs/CHAT-COST.md): first call 4,213 tokens at most,
// card-only turns 4,605 to 4,688 tokens in all. Each ceiling leaves about 20% for repositories with longer cards.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const FIRST_CALL_CEILING = 5_500;
const TURN_CEILING = 5_500;
const FIXED_OVERHEAD = 700; // measured 607: Claude Code's own preamble, without the user's settings and without plan mode
const BYTES_PER_TOKEN = 2.0; // measured 2.3 to 2.8 for these payloads; lower counts more tokens

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const repo = path.resolve(opt("--repo") ?? "."); const runRoot = opt("--run");
if (!runRoot) { console.error("CHAT_BUDGET_RUN_REQUIRED: --run <runRoot>"); process.exit(2); }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.env.AKASHA_DIST_DIR = path.join(root, "dist");
const require = createRequire(import.meta.url);
const backend = require(path.join(root, "dist", "akasha-ui-backend-v0.cjs"));
const fail = (message) => { console.error(`CHAT_TURN_BUDGET_FAILED: ${message}`); process.exit(1); };

// The tile: the file with the most inbound links, unless --file names one.
const graph = JSON.parse(fs.readFileSync(path.join(runRoot, "understand", "v1", "graph.json"), "utf8"));
const inbound = new Map(); for (const l of graph.links) inbound.set(l.to, (inbound.get(l.to) ?? 0) + l.count);
const file = opt("--file") ?? [...inbound].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
if (!file) fail("the scan has no linked file to select");
const selection = { id: file, kind: "file", label: file, file };

function turnMessage(question) {
  const plan = backend.buildChatTurnPlan(question, selection);
  const card = backend.chatTurnCard(runRoot, plan.selection);
  return { card, message: backend.agentTurnMessage({ role: "user", text: question, selection: plan.selection, turnPlan: plan, structuralContext: null, card }) };
}

// ---------- static: the first call's bytes ----------
const { card, message } = turnMessage("What does this file do?");
if (card.source === "none") fail(`no card for ${file}: ${card.code}`);
for (const line of card.text.split("\n").slice(0, 2)) if (!message.includes(line)) fail(`the turn message lacks the card line: ${line}`);
const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-chat-budget-"));
const spec = backend.buildAgentSpawn("claude", repo, runRoot, sessionDir, message);
const arg = (name) => spec.args[spec.args.indexOf(name) + 1];
const mcp = JSON.parse(fs.readFileSync(arg("--mcp-config"), "utf8")).mcpServers.akasha;
const listed = spawnSync(mcp.command, mcp.args, { input: ['{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}', '{"jsonrpc":"2.0","id":2,"method":"tools/list"}', ""].join("\n"), encoding: "utf8", timeout: 60_000, env: { ...process.env } });
const [init, tools] = String(listed.stdout).trim().split("\n");
if (!init || !tools) fail(`the chat MCP server did not answer: ${listed.stderr}`);
const bytes = { systemPrompt: Buffer.byteLength(arg("--system-prompt")), mcpInstructions: Buffer.byteLength(JSON.parse(init).result.instructions), toolSchemas: Buffer.byteLength(tools), turnMessage: Buffer.byteLength(message) };
const estimate = FIXED_OVERHEAD + Math.ceil(Object.values(bytes).reduce((a, b) => a + b, 0) / BYTES_PER_TOKEN);
const toolNames = JSON.parse(tools).result.tools.map((t) => t.name);
fs.rmSync(sessionDir, { recursive: true, force: true });
console.log(JSON.stringify({ file, card: { source: card.source, level: card.level, tokens: card.tokens }, bytes, tools: toolNames.length, firstCallEstimate: estimate, ceiling: FIRST_CALL_CEILING }));
if (toolNames.length !== 8 || toolNames.some((n) => /execute|patch|verify|custom|preview/.test(n))) fail(`the chat lists tools beyond the chat surface: ${toolNames.join(",")}`);
if (estimate > FIRST_CALL_CEILING) fail(`first call estimated at ${estimate} tokens, over the ceiling of ${FIRST_CALL_CEILING}`);

// ---------- live: real turns the card answers ----------
if (argv.includes("--live")) {
  for (const question of ["What does this file do?", "whats this?"]) {
    const ui = new backend.AkashaUiBackend({ repoPath: repo, runRoot, noOpen: true });
    const { threadId } = ui.startChat("claude", question, undefined, selection);
    const session = ui.sessions.get(threadId);
    while (session.process) await new Promise((resolve) => setTimeout(resolve, 200));
    const dir = path.join(backend.uiRuntimeDirFor(repo), "sessions", threadId);
    const transcript = fs.readFileSync(path.join(dir, fs.readdirSync(dir).filter((n) => n.endsWith(".stdout.jsonl")).sort().pop()), "utf8");
    let total = 0; const used = [];
    for (const line of transcript.split(/\r?\n/)) {
      let row; try { row = JSON.parse(line); } catch { continue; }
      // The result row is the turn total: all input (cache reads and writes included) plus the output.
      if (row.type === "result") { const u = row.usage ?? {}; total = Number(u.input_tokens ?? 0) + Number(u.cache_creation_input_tokens ?? 0) + Number(u.cache_read_input_tokens ?? 0) + Number(u.output_tokens ?? 0); }
      if (row.type === "assistant") for (const block of row.message?.content ?? []) if (block.type === "tool_use") used.push(block.name);
    }
    if (!total) fail(`"${question}" left no result row to measure`);
    console.log(JSON.stringify({ question, total, ceiling: TURN_CEILING, tools: used }));
    if (used.includes("mcp__akasha__akasha_read")) fail(`"${question}" read source although the card answers it`);
    if (total > TURN_CEILING) fail(`"${question}" used ${total} tokens, over the ceiling of ${TURN_CEILING}`);
  }
}
console.log("chat-turn-budget-v1-test: PASS");
