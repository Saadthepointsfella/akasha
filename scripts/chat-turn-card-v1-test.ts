// The map chat starts from what akasha already holds: the selected file's, district's or table's card, or the repo
// brief, inside the turn message. Its agent sees only the chat tools, reads source by line range only, gets the chat
// prompt and none of the user's own Claude Code settings. The card warrants what it states, and the turn reports
// whether the answer was built from the card alone.
//   node node_modules/tsx/dist/cli.mjs scripts/chat-turn-card-v1-test.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataObjectCard, fileCard, folderCard, groupCard, repoCard, serializeGraph, type Graph, type UnderstandIndex } from "./lib/understand-v1";
import { chatTurnCard } from "./lib/chat-turn-card-v1";
import { CHAT_READ_MAX_LINES, CHAT_TOOL_NAMES } from "./lib/chat-surface-v1";
import { agentTurnMessage, answerSource, buildAgentSpawn, buildChatTurnPlan, countToolCalls, parseAgentOutput, withCardWarrant } from "./akasha-ui-backend-v0";
import { boundChatResult, createChatAgentTools, handleRepoAgentMcpRequest, CHAT_LIST_LIMIT, CHAT_MCP_INSTRUCTIONS } from "./akasha-repo-agent-mcp-v0";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-chat-card-"));
const repo = path.join(tmp, "repo"), runRoot = path.join(tmp, "run");
const write = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
write("apps/web/page.ts", "import { getUser } from '../../packages/db/user';\nexport function page() { return getUser(); }\n");
write("packages/db/user.ts", Array.from({ length: 200 }, (_, i) => (i === 0 ? "export function getUser() { return db.user.find(); }" : `// line ${i + 1}`)).join("\n"));

// ---------- a small stored graph: two folders, one table, one unresolved call ----------
const graph: Graph = {
  files: new Map([
    ["apps/web/page.ts", { path: "apps/web/page.ts", group: "web", language: "typescript", data: [], unresolved: {},
      symbols: [{ name: "x", kind: "local", line: 1, exported: true }, { name: "page", kind: "function", line: 2, exported: true }] }],
    ["packages/db/user.ts", { path: "packages/db/user.ts", group: "db", language: "typescript", data: [{ object: "User", tier: "proven" }, { object: "User", tier: "syntax" }], unresolved: { unresolved_dynamic_dispatch: 1 },
      symbols: [{ name: "local ts`", kind: "local", line: 1, exported: true }, { name: "id", kind: "class_or_member", line: 1, exported: true }, { name: "7", kind: "unknown", line: 1, exported: true }, { name: "UserRow", kind: "class_or_member", line: 1, exported: true }, { name: "getUser", kind: "function", line: 1, exported: true }] }],
  ]),
  links: [{ from: "apps/web/page.ts", to: "packages/db/user.ts", kind: "call", tier: "proven", count: 1, weight: 1 }, { from: "packages/db/user.ts", to: "packages/db/user.ts", kind: "call", tier: "proven", count: 1, weight: 1 }],
  groups: new Map([["web", ["apps/web/page.ts"]], ["db", ["packages/db/user.ts"]]]),
  grouping: { method: "folders", note: "folders", foundation: [], misplaced: [], parts: {}, folders: {}, resolution: { tried: 0, chosen: 0, plateau: 0 } as any },
};
const cards: UnderstandIndex = { schema: "akasha.understand.v1", grouping: graph.grouping, counts: { files: 2, links: 1, groups: 2 }, repo: repoCard(graph, "fixture"), groups: [...graph.groups.keys()].map((g) => groupCard(graph, g)) } as UnderstandIndex;
fs.mkdirSync(path.join(runRoot, "understand", "v1"), { recursive: true });
fs.writeFileSync(path.join(runRoot, "understand", "v1", "cards.json"), JSON.stringify(cards));
fs.writeFileSync(path.join(runRoot, "understand", "v1", "graph.json"), JSON.stringify(serializeGraph(graph)));

// ---------- 1. cards: a file's facts are what it defines, functions first ----------
{
  const card = fileCard(graph, "packages/db/user.ts");
  assert.deepEqual(card.facts.map((f) => f.text), ["function getUser", "class_or_member UserRow"], "locals, numeric members and lower-case fields are not facts");
  assert.match(card.text, /in: apps\/web\/page\.ts ×1 \[proven; call\]/);
  assert.deepEqual(card.unknowns.map((u) => u.reason), ["unresolved_dynamic_dispatch"]);
  assert.equal(card.calledFrom, 1, "callers are other files: a file calling itself is not counted, as in the details panel");
  const table = dataObjectCard(graph, "public.User");
  assert.match(table.what, /touched by 1 file in 1 group, strongest tier proven/, "a file that touches a table twice counts once, at its strongest tier");
  assert.equal(folderCard(graph, "apps").what.startsWith("1 file"), true);
  assert.throws(() => folderCard(graph, "nowhere"), /UNDERSTAND_FOLDER_NOT_FOUND/);
}

// ---------- 2. the turn's card: file, district, table, group, nothing selected, missing ----------
{
  const file = chatTurnCard(runRoot, { id: "f", kind: "file", label: "user.ts", file: "packages/db/user.ts" });
  assert.equal(file.source, "stored_graph"); assert.ok(file.source !== "none" && file.evidenceRef === "understand/v1/graph.json" && file.unknownReasons[0] === "unresolved_dynamic_dispatch");
  const district = chatTurnCard(runRoot, { id: "repo-render:district:1", kind: "district", label: "apps", file: null });
  assert.ok(district.source !== "none" && district.level === "folder" && district.ref === "apps");
  const table = chatTurnCard(runRoot, { id: "d", kind: "data_node", label: "public.User", file: null });
  assert.ok(table.source !== "none" && table.level === "data");
  const group = chatTurnCard(runRoot, { id: "g", kind: "district", label: "db", file: null });
  assert.ok(group.source === "stored_card" && group.evidenceRef === "understand/v1/cards.json", "a selection naming a stored group gets the stored card");
  const brief = chatTurnCard(runRoot, null);
  assert.ok(brief.source === "stored_card" && brief.level === "repo" && /group web:/.test(brief.text), "nothing selected: the repo brief with one line per group");
  assert.deepEqual(chatTurnCard(runRoot, { id: "f", kind: "file", label: "gone.ts", file: "gone.ts" }), { schemaVersion: "akasha.chat_turn_card.v1", source: "none", code: "UNDERSTAND_REF_NOT_FOUND", ref: "gone.ts" });
  assert.equal((chatTurnCard(tmp, null) as any).code, "UNDERSTAND_NOT_BUILT");
}

// ---------- 3. the turn message carries the card; the warrant and the answer source follow it ----------
{
  const selection = { id: "f", kind: "file", label: "packages/db/user.ts", file: "packages/db/user.ts" };
  const plan = buildChatTurnPlan("What does this file do?", selection);
  const card = chatTurnCard(runRoot, plan.selection);
  const message = agentTurnMessage({ role: "user", text: "What does this file do?", selection: plan.selection, turnPlan: plan, structuralContext: null, card });
  assert.match(message, /^USER_TURN_CONTEXT \{"questionShape":"selection_file_or_symbol"/);
  assert.match(message, /\nAKASHA_CARD level=file ref=packages\/db\/user\.ts evidenceRef:understand\/v1\/graph\.json\n# packages\/db\/user\.ts \(file\)/);
  assert.match(message, /AKASHA_CARD_END\nUSER_QUESTION: What does this file do\?$/);
  assert.ok(!/AKASHA_STRUCTURAL_CONTEXT|toolPlan/.test(message), "the operation envelope and tool plan stay out of the chat turn");
  const empty = { provenSpans: [], abstentions: [], verbCalls: 0 };
  assert.deepEqual(withCardWarrant(empty, card), { provenSpans: [], abstentions: ["unresolved_dynamic_dispatch"], verbCalls: 0, cards: 1 }, "the card warrants its own abstention reasons");
  assert.equal(withCardWarrant(empty, { schemaVersion: "akasha.chat_turn_card.v1", source: "none", code: "X", ref: null }).cards, 0);
  assert.equal(answerSource(card, 0), "card_only"); assert.equal(answerSource(card, 2), "card_and_tools"); assert.equal(answerSource(null, 1), "tools_only"); assert.equal(answerSource(null, 0), "no_evidence");
}

// ---------- 4. usage and tool calls are read once per turn ----------
{
  const stream = [
    { type: "assistant", message: { id: "m1", usage: { input_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 10 }, content: [{ type: "text", text: "x" }, { type: "tool_use", id: "t1", name: "mcp__akasha__akasha_reach", input: {} }] } },
    { type: "assistant", message: { id: "m1", usage: { input_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 10 }, content: [{ type: "tool_use", id: "t2", name: "mcp__akasha__akasha_card", input: {} }] } },
    { type: "result", result: "answer", usage: { input_tokens: 9, cache_creation_input_tokens: 150, cache_read_input_tokens: 100, output_tokens: 30 } },
  ].map((row) => JSON.stringify(row)).join("\n");
  assert.deepEqual(parseAgentOutput("claude", stream).usage, { inputTokens: 259, outputTokens: 30, cachedInputTokens: 100 }, "the result row is the turn total, cache writes included; assistant rows are not added again");
  assert.equal(countToolCalls(stream), 2);
}

// ---------- 5. the chat agent: chat tools only, no built-ins, no user settings, the chat prompt ----------
{
  const spec = buildAgentSpawn("claude", repo, runRoot, fs.mkdtempSync(path.join(tmp, "s-")), "hi");
  const arg = (name: string) => spec.args[spec.args.indexOf(name) + 1];
  assert.equal(arg("--tools"), "", "no built-in tool: source is read through akasha_read");
  assert.equal(arg("--setting-sources"), "", "the user's hooks, skills and settings stay out of the map chat");
  assert.ok(spec.args.includes("--disable-slash-commands") && spec.args.includes("--strict-mcp-config"));
  assert.deepEqual(arg("--allowedTools").split(","), CHAT_TOOL_NAMES.map((n) => `mcp__akasha__${n}`));
  assert.ok(!/execute|patch|verify|custom|preview/.test(arg("--allowedTools")!), "no operation tool in the chat");
  const mcp = JSON.parse(fs.readFileSync(arg("--mcp-config")!, "utf8")).mcpServers.akasha.args as string[];
  assert.equal(mcp[mcp.indexOf("--surface") + 1], "chat");
  assert.match(arg("--system-prompt")!, /^# Akasha map chat/);
  assert.ok(Buffer.byteLength(arg("--system-prompt")!) <= 2_500, "the chat prompt stays under 2,500 bytes");
}

// ---------- 6. the chat MCP surface: eight tools, small schemas, ranges only ----------
{
  const tools = createChatAgentTools({ repo, runRoot });
  assert.deepEqual(tools.map((t) => t.name), [...CHAT_TOOL_NAMES]);
  const listed = JSON.stringify(handleRepoAgentMcpRequest({ id: 1, method: "tools/list" }, tools, CHAT_MCP_INSTRUCTIONS));
  assert.ok(Buffer.byteLength(listed) <= 8_000, `chat tool schemas stay under 8,000 bytes (were 231,040 for the full surface); now ${Buffer.byteLength(listed)}`);
  const read = tools.find((t) => t.name === "akasha_read")!;
  const range = read.run({ path: "packages/db/user.ts", startLine: 1, endLine: 2 }) as any;
  assert.equal(range.text, "1: export function getUser() { return db.user.find(); }\n2: // line 2");
  assert.equal(range.tier, "AGENT_INFERENCE");
  assert.throws(() => read.run({ path: "packages/db/user.ts", startLine: 1, endLine: CHAT_READ_MAX_LINES + 1 }), /READ_RANGE_TOO_LONG/, "a whole file is never one read");
  assert.throws(() => read.run({ path: "packages/db/user.ts", startLine: 5 }), /READ_RANGE_INVALID/);
  assert.throws(() => read.run({ path: "../outside.txt", startLine: 1, endLine: 1 }), /REPOSITORY_PATH_OUTSIDE_ROOT|PUBLIC|path/i);
}

// ---------- 7. chat results fit in the chat: no grouping record, reach bounded with its totals ----------
{
  const big = { status: "READY", grouping: { misplaced: Array(500).fill({ file: "x" }) }, reach: { target: "t", files: Array.from({ length: 809 }, (_, i) => ({ path: `f${i}` })), boundary: Array(615).fill({ path: "b" }), unresolvedTotal: 9 } };
  const out = boundChatResult("akasha_reach", big) as any;
  assert.equal(out.grouping, undefined);
  assert.deepEqual([out.reach.files.length, out.reach.filesShown, out.reach.filesTotal, out.reach.boundaryShown, out.reach.boundaryTotal], [CHAT_LIST_LIMIT, CHAT_LIST_LIMIT, 809, 20, 615]);
  assert.equal(out.reach.unresolvedTotal, 9);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log("chat-turn-card-v1-test: PASS");
