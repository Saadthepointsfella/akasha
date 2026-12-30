#!/usr/bin/env node
// Read the public evidence without running Codex, Git, project code or a scan.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { design, hash, here, json, rows } from "./codex.mjs";
import { validate } from "./grade.mjs";
import { interval, median, report } from "./report.mjs";

const data = path.join(here, "results", "codex");
const read = (...parts) => json(path.join(data, ...parts));
const lock = read("input-lock.json");
for (const [directory, expected] of [[here, lock.sha256], [data, lock.controls]]) {
  for (const [file, digest] of Object.entries(expected)) {
    let bytes = fs.readFileSync(path.join(directory, file));
    // Two JSON controls were recorded before answers with bare digests.
    // Recover their original bytes by removing the public algorithm labels.
    if (directory === data && ["frozen-proof.json", "measure-plan.json"].includes(file)) {
      bytes = Buffer.from(bytes.toString("utf8")
        .replace(/"sha1:([0-9a-fA-F]{40})"/g, '"$1"')
        .replace(/"sha256:([0-9a-fA-F]{64})"/g, '"$1"'));
    }
    assert.equal(hash(bytes), digest.replace(/^sha256:/, ""), file);
  }
}
const pin = read("pin.json");
const delivery = read("transport.json");
const proof = read("proof.json");
assert.deepEqual(proof.pin, pin);
assert.deepEqual(delivery.attempts.at(-1).check, proof);
assert(proof.passed && proof.sameDigest && Object.values(proof.checks).every(Boolean));
assert.equal(proof.chars, proof.returnedChars);
assert.deepEqual(proof.calls, { A: 0, B: 1 });
assert.deepEqual(read("preflight.json").profileA, []);
assert.deepEqual(read("preflight.json").profileB, ["akasha"]);
assert(json(path.join(here, "results", "retrieval-decision.json")).passed);
console.log("Inputs, preflight and recorded delivery checks match.");
if (process.argv.includes("--setup")) process.exit(0);

const frozen = read("frozen-proof.json");
const groups = json(path.join(here, "repos.json"));
const scans = read("scans.json");
assert.equal(frozen.artifactSha256, scans.artifactSha256);
assert.equal(scans.source, frozen.sourceCommit);
assert.equal(scans.rows.length, Object.keys(frozen.pinnedRepositories).length);
assert.equal(new Set(scans.rows.map(r => r.repo)).size, scans.rows.length);
for (const r of scans.rows) {
  assert(r.usable && !r.reused && r.clean && r.identityChecked && r.zeroTargetWrites && !r.networkAllowed);
  assert.deepEqual({ commit: r.revision, split: r.split }, frozen.pinnedRepositories[r.repo]);
  assert(groups[r.split].includes(r.repo));
}
for (const [split, summary] of Object.entries({ ...scans.splits, all: scans.all })) {
  const set = scans.rows.filter(x => split === "all" || split === x.split);
  assert.equal(summary.repos, set.length);
  const sum = k => set.reduce((a,x) => a + x[k], 0);
  assert.equal(summary.seconds, Math.round(sum("seconds") * 1000) / 1000);
  for (const k of ["stateAllocatedBytes", "stateApparentBytes", "sharedAfterScanBytes"]) assert.equal(summary[k], sum(k));
}
console.log("Pinned scan identities, coverage records and totals match.");

function checkTrace(t) {
  const calls = t.calls;
  for (const [i,c] of calls.entries()) {
    assert.equal(c.n, i + 1);
    assert(c.firstEvent > 0 && c.firstEvent <= t.events && (i === 0 || c.firstEvent > calls[i - 1].firstEvent));
    if (c.lastEvent !== null) assert(c.firstEvent <= c.lastEvent && c.lastEvent <= t.events);
    const wrappers = calls.filter(w => w.type === "tool_call" && w.name === "exec" &&
      w.firstEvent < c.firstEvent && (w.lastEvent === null || w.lastEvent > c.firstEvent));
    if (c.type !== "tool_call") assert(wrappers.length <= 1);
    assert.equal(c.parent, c.type === "tool_call" ? null : (wrappers[0]?.n ?? null));
    if (c.type === "mcp_tool_call") assert.equal(c.server, "akasha");
  }
  assert.equal(t.topLevelCalls, calls.filter(c => c.parent === null).length);
  assert.equal(t.shellCommands, calls.filter(c => c.type === "command_execution").length);
  assert.equal(t.mcpCalls, calls.filter(c => c.type === "mcp_tool_call").length);
  if (t.status === "ok") assert(t.repositoryUnchanged && t.usage.length === 1 && !t.unreadableEvents);
  const sum = k => t.usage.length ? t.usage.reduce((s,u) => s + u[k], 0) : null;
  const input = sum("input_tokens"), cachedInput = sum("cached_input_tokens"), output = sum("output_tokens");
  return { input, cachedInput, output, total: input === null ? null : input + output };
}

// Supplemental descriptions, separate from the locked metric and gate.
function activity(records) {
  const ids = [...new Set(records.map(r => r.id))].sort();
  const byArm = (rs,fn) => Object.fromEntries(["A","B"].map(a => [a, fn(rs.filter(r => r.arm === a))]));
  const names = ["topLevelCalls", "shellCommands", "mcpCalls", "otherCalls", "uncachedInput"];
  const middle = rs => Object.fromEntries(names.map(k => [k, median(rs.map(x => x[k]))]));
  const changes = ids.map(id => {
    const group = records.filter(r => r.id === id);
    const { A, B } = byArm(group, r => median(r.map(x => x.topLevelCalls)));
    const change = A === null || B === null ? null : A > 0 ? (B-A)/A : B === 0 ? 0 : null;
    return { id, A, B, change };
  });
  const deltas = changes.map(q => q.change);
  const total = rs => {
    const keys = [...names, "tokens", "input", "cachedInput", "output", "toolCalls", "filesOpened", "seconds"];
    return Object.fromEntries(keys.map(k => [k, rs.every(x => x[k] !== null) ?
      Math.round(rs.reduce((s,r) => s + r[k], 0) * 1000) / 1000 : null]));
  };
  return {
    medians: byArm(records, middle), totals: byArm(records, total),
    topLevelChange: { median: median(deltas), interval95: interval(deltas), questions: changes }
  };
}

function checkPhase(phase) {
  const planned = design(phase), order = read(phase,"plan.json");
  assert.deepEqual(planned.map(j => j.key), order);
  assert.deepEqual(read(phase,"pin.json"), pin);
  const runs = rows(path.join(data,phase,"runs.jsonl"));
  const grades = rows(path.join(data,phase,"grades.jsonl"));
  const byKey = new Map(runs.map(r => [r.key, r]));
  const marks = new Map(grades.map(g => [g.key, g]));
  const workers = read(phase, "workers.json");
  assert.equal(workers.launcher, lock.sha256["codex/clean.sh"]);
  assert(workers.rows.every(w => w.gitClean && w.identityMatches && w.fresh && w.sourceReadOnly && w.indexReadOnly && w.baseUnchanged));
  const worker = new Set(workers.rows.map(w => w.repo + "/" + w.slot));
  const side = [];
  const used = new Set();
  const check = (t, job) => {
    const name = job.repo.split("/")[1];
    assert(worker.has(name + "/" + t.slot));
    assert.equal(t.gitHead, frozen.pinnedRepositories[job.repo].commit);
    assert(!used.has(t.name));
    used.add(t.name);
    return checkTrace(t);
  };
  for (const job of planned) {
    const r = byKey.get(job.key), g = marks.get(job.key);
    const entry = read(phase, "traces", job.key + ".json");
    const t = entry.answerTrace;
    const key = json(path.join(here, "questions", job.repo.split("/")[1] + ".json")).questions.find(q => q.id === job.id);
    assert.equal(entry.question, key.question);
    assert.equal(entry.questionId, job.id);
    assert.equal(entry.key, job.key);
    assert.equal(entry.arm, job.arm);
    assert.equal(entry.repo, job.repo);
    assert.equal(entry.status, r.status);
    assert.equal(entry.answer, r.answer);
    assert.deepEqual(entry.grade, g);
    assert.deepEqual(entry.tokens, r.tokens);
    assert.equal(entry.toolCalls, r.toolCalls);
    assert.equal(t.name, r.transcript);
    assert.equal(t.repositoryUnchanged, r.valid);
    for (const k of ["filesOpened","seconds","status","exit","errorEvents"]) assert.equal(t[k], r[k]);
    assert.deepEqual(check(t, job), r.tokens);
    assert.equal(t.calls.length, r.toolCalls);
    const tools = {};
    for (const c of t.calls) tools[c.name] = (tools[c.name] ?? 0) + 1;
    assert.deepEqual(tools, r.toolsByName);
    assert.equal(t.mcpCalls, r.akashaCalls);
    assert.equal(t.calls.filter(x => x.error).length, r.akashaErrors);
    const explored = t.calls.filter(x => x.name === "akasha_explore");
    assert.equal(explored.length, r.exploreCalls);
    assert.equal(new Set(explored.flatMap(x => x.sourceHeaders)).size, r.exploreFilesShown);
    assert.equal(!!explored.length && t.calls.slice(explored[0].n).some(c => c.type === "command_execution"), r.shellAfterExplore);
    if (r.status === "ok") {
      const grade = validate(g, key.requiredFacts.length);
      assert(grade && grade.correct === g.correct && r.answer.trim());
      const u = entry.gradeTrace;
      assert.equal(u.name, g.transcript);
      assert(u.status === "ok" && !u.mcpCalls);
      check(u, job);
    } else assert(!g.correct);
    side.push({ key: r.key, id: r.id, arm: r.arm, repo: r.repo, tokens: r.tokens.total, input: r.tokens.input,
      cachedInput: r.tokens.cachedInput, output: r.tokens.output, toolCalls: r.toolCalls, filesOpened: r.filesOpened, seconds: r.seconds,
      uncachedInput: r.tokens.input === null || r.tokens.cachedInput === null ? null : r.tokens.input - r.tokens.cachedInput,
      topLevelCalls: t.topLevelCalls, shellCommands: t.shellCommands, mcpCalls: t.mcpCalls,
      otherCalls: r.toolCalls - t.shellCommands - t.mcpCalls });
  }
  const priv = read(phase, "privacy.json");
  assert.equal(used.size, priv.transcripts);
  const other = read(phase, "other-attempts.json");
  assert.equal(other.extra.length, priv.otherAttempts);
  for (const attempt of other.extra) {
    assert(attempt.grade || attempt.trace.status === "limited");
    check(attempt.trace, byKey.get(attempt.key));
  }
  assert.equal(priv.runs, runs.length);
  assert.equal(priv.grades, grades.length);
  const computed = report(phase, runs, grades, pin);
  assert.deepEqual(computed, read(phase, "report.json"));
  const extra = {};
  for (const name of phase === "pilot" ? ["tuning"] : ["heldout","small"]) {
    const group = side.filter(r => groups[name].includes(r.repo));
    extra[name] = {
      ...activity(group),
      byRepo: Object.fromEntries(groups[name].map(repo => [repo, activity(group.filter(r => r.repo === repo))]))
    };
  }
  const file = path.join(data, phase, "activity.json");
  if (process.argv.includes("--record-activity") && !fs.existsSync(file)) {
    fs.writeFileSync(file, JSON.stringify(extra, null, 1) + "\n", { flag: "wx" });
  }
  assert.deepEqual(json(file), extra);
  console.log(phase, runs.length, "runs and grades match. Reproduced usage, calls, session medians, intervals and gate.");
  return computed;
}
const pilot = checkPhase("pilot");
if (process.argv.includes("--pilot-only")) process.exit(0);
const result = pilot.passed ? checkPhase("full") : pilot;
if (!pilot.passed) assert(!fs.existsSync(path.join(data, "full")));
if (process.argv.includes("--record-activity")) process.exit(0);
const decision = json(path.join(here, "results", "agent-decision.json"));
assert.equal(decision.case, result.claimCase ?? 3);
assert.equal(decision.phase, result.phase);
assert.equal(decision.codexRuns, pilot.main.runs + (pilot.passed ? result.main.runs + result.small.runs : 0));
assert.equal(decision.pilotPassed, pilot.passed);
assert.deepEqual(decision.correct, result.main.correct);
assert.equal(decision.tokenSavings, decision.case === 1 ? -result.main.change.tokens.median : null);
assert.equal(decision.toolCallSavings, decision.case < 3 ? -result.main.change.toolCalls.median : null);
console.log("Decision matches the evidence. Case", decision.case);
