#!/usr/bin/env node
// An original fixture, no benchmark questions. The model sees function
// names and the query, never our expected output, counts or seals.
import fs from "node:fs";
import path from "node:path";
import { arg, append, environment, hash, json, rows, save, session } from "./codex.mjs";

const ctx = environment(), dir = path.resolve(arg("fixture"));
const direct = json(path.join(dir, "direct.json")).explore;
const payload = rows(path.join(dir, "native.jsonl")).find(r => r.id === 3).result.content[0].text;
if (payload !== direct.text || payload.length < 22000 || payload.length > direct.budget) throw new Error("bad fixture");
const seals = [...payload.matchAll(/def (reconcile_ledger_\d+)\(receipt, record\):[\s\S]*?marker = "(seal-[a-f0-9]+)"/g)];
const points = [0, 0.25, 0.5, 0.75, 1].map(frac => seals[Math.round(frac * (seals.length - 1))]);
if (points.length !== new Set(points.map(m => m[2])).size) throw new Error("need distinct proof markers");
const question = [
  "This is a transport check. Do not run shell commands or open any files. Check your available tools, including tool discovery if necessary.",
  "If there is no MCP tool for exploring code in this repository, respond with exactly NO_EXPLORER and stop.",
  "If available, call that tool exactly once with the following exact question as its question argument.",
  direct.question,
  "Use only the return value. In your response, give the tool name, then the exact marker strings assigned inside these functions in this order:",
  points.map(m => m[1]).join(", "),
  "End with the complete final line of the tool response, including its field label. Do not guess missing text."
].join("\n");
const log = path.join(ctx.out, "probe.ndjson");
for (const arm of ["A", "B"]) {
  if (rows(log).some(r => r.arm === arm)) continue;
  const row = await session(ctx, { key: "proof." + arm, arm, repo: "fixture/proof", question }, 0);
  if (row.status === "limited") { console.log("Limit during transport check"); process.exit(3); }
  append(log, row);
}
const [a, b] = rows(log);
const events = rows(path.join(ctx.out, "transcripts", b.transcript + ".jsonl"));
const calls = events.filter(e => e.type === "item.completed" && e.item?.type === "mcp_tool_call").map(e => e.item);
const toolText = calls[0]?.result?.content?.map(p => p.text ?? "").join("") ?? "";
const final = payload.trimEnd().split("\n").at(-1);
const checks = {
  clean: [a,b].every(r => r.valid && r.status === "ok" && r.telemetry && r.threadStarts === 1 && r.completed === 1 && !r.forbidden && !r.malformed && !r.newItems.length),
  noShell: [a,b].every(r => !r.toolsByName.command_execution),
  noToolA: a.answer.trim() === "NO_EXPLORER" && !a.akashaCalls,
  callSucceeded: calls.length === 1 && b.exploreCalls === 1 && !b.akashaErrors && calls[0].arguments?.question === direct.question,
  exactText: toolText === payload,
  markers: points.every(m => b.answer.includes(m[2])),
  lastLine: b.answer.includes(final)
};
const result = {
  pin: ctx.pin, checks, passed: Object.values(checks).every(Boolean), chars: payload.length, returnedChars: toolText.length,
  markerOffsets: points.map(m => payload.indexOf(m[2])), sameDigest: hash(toolText) === hash(payload),
  modelAnswers: { A: a.answer, B: b.answer }, calls: { A: a.akashaCalls, B: b.akashaCalls },
};
console.log(JSON.stringify(result, null, 2));
if (!result.passed) process.exit(1);
save(path.join(ctx.lab, "proof.json"), result);
