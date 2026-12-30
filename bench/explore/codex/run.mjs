#!/usr/bin/env node
// node bench/explore/codex/run.mjs --phase pilot --lab <clean lab> --out <fresh or resumed results>
import path from "node:path";
import fs from "node:fs";
import { append, arg, design, environment, here, json, pool, recover, rows, save, session } from "./codex.mjs";

const phase = arg("phase");
const jobs = design(phase);
if (process.argv.includes("--dry")) {
  console.log(JSON.stringify({ phase, planned: jobs.length, first: jobs[0].key }));
  process.exit(0);
}
const ctx = environment(), file = path.join(ctx.out, "runs.ndjson");
const proof = json(path.join(ctx.lab, "proof.json"));
if (!proof.passed || JSON.stringify(proof.pin) !== JSON.stringify(ctx.pin)) throw new Error("prove tool delivery first");
if (!json(path.join(here, "results", "retrieval-decision.json")).passed) throw new Error("held-out gate failed");
if (phase === "full") {
  const pilot = json(path.join(path.resolve(arg("pilot")), "report.json"));
  if (pilot.phase !== "pilot" || !pilot.passed || JSON.stringify(pilot.pin) !== JSON.stringify(ctx.pin)) throw new Error("pilot gate failed");
}
const plan = jobs.map(j => j.key), planFile = path.join(ctx.out, "plan.json");
if (!fs.existsSync(planFile)) save(planFile, plan);
if (JSON.stringify(json(planFile)) !== JSON.stringify(plan)) throw new Error("plan changed");
const done = recover(ctx, jobs, file);
if (done.size !== rows(file).length || [...done].some(k => !plan.includes(k))) throw new Error("unexpected or duplicated job");
let count = done.size;
console.log(count + "/" + jobs.length + " already finished");
await pool(ctx, jobs.filter(j => !done.has(j.key)), async (job, slot) => {
  const row = await session(ctx, job, slot);
  if (row.status === "limited") return row;
  append(file, row);
  console.log(++count + "/" + jobs.length, row.key, row.status, row.seconds);
  if (!row.valid || row.forbidden || (row.arm === "A" && row.akashaCalls)) throw new Error("isolation check failed for " + row.key);
  if (row.status === "ok" && (row.malformed || row.threadStarts !== 1 || row.completed !== 1 || row.newItems.length ||
      !row.telemetry || row.tokens.input === null || row.tokens.output === null || row.tokens.cachedInput === null)) {
    throw new Error("inspect event accounting in " + row.key);
  }
});
if (!process.exitCode && count !== jobs.length) throw new Error("missing runs");
