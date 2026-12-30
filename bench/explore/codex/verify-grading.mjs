#!/usr/bin/env node
// Reproduce the blinding discrepancy from the public pilot. No score changes.
import assert from "node:assert/strict";
import path from "node:path";
import { hash, here, json, rows } from "./codex.mjs";
import { blind, prompt } from "./grade.mjs";

const data = path.join(here, "results", "codex");
const pilot = path.join(data, "pilot");
const audit = json(path.join(pilot, "masking-audit.json"));
const source = audit.source;
const revision = json(path.join(data, "frozen-proof.json")).pinnedRepositories[source.repository].commit.replace(/^sha1:/, "");
assert.equal(source.url, "https://github.com/" + source.repository + "/blob/" + revision + "/" +
  source.file + "#L" + source.lines.join("-L"));
const commands = source.arguments.join(" ");
const runs = rows(path.join(pilot, "runs.jsonl"));
const grades = new Map(rows(path.join(pilot, "grades.jsonl")).map(g => [g.key, g]));
const cases = new Map(audit.examples.map(e => [e.key, e]));
const counts = { A: { allFactsMarkedPresent: 0, rejected: 0 }, B: { allFactsMarkedPresent: 0, rejected: 0 } };
assert.equal(runs.length, audit.promptsChecked);
assert.equal(cases.size, audit.changedByMask);

for (const r of runs) {
  const g = grades.get(r.key);
  assert(g.facts.length && g.facts.every(f => f.present));
  counts[r.arm].allFactsMarkedPresent++;
  if (!g.correct) counts[r.arm].rejected++;
  const masked = blind(r.answer);
  if (masked === r.answer) {
    assert(!cases.has(r.key) && g.correct);
    continue;
  }
  const example = cases.get(r.key);
  assert(example && r.repo === source.repository && r.answer.includes(commands));
  assert.equal(example.lockedCorrect, g.correct);
  assert.deepEqual(r.answer.split("\n").filter(s => s.includes("codex resume")).map(s => s.trim()), example.original);
  assert.deepEqual(example.original.map(blind), example.forGrade);
  assert(!r.answer.includes("the tool resume") && masked.includes("the tool resume"));
  const key = json(path.join(here, "questions", r.repo.split("/")[1] + ".json")).questions.find(q => q.id === r.id);
  assert.equal("sha256:" + hash(prompt(key, r.answer)), example.promptDigest);
  assert.equal(g.false_statements.length, g.correct ? 0 : 1);
  const reason = g.false_statements[0];
  assert.equal(reason?.statement ?? null, example.soleObjection);
  if (reason) {
    assert(reason.statement.includes("the tool resume"));
    assert(reason.evidence.includes("codex resume") && reason.evidence.includes(source.file));
  }
  cases.delete(r.key);
}
assert.equal(cases.size, 0);
assert.deepEqual(counts, audit.outcome);
console.log("Blinding discrepancy reproduced. The rejected commands were introduced by masking. The saved grades are unchanged.");
