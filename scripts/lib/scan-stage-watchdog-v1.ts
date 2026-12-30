// Scan stage watchdog v1. A worker thread (its own event loop, so it runs while the scan's main thread is blocked
// in spawnSync or a long synchronous loop) follows scan-diagnostics/phase-progress.v0.ndjson. When a phase stays
// open past its budget it writes scan-diagnostics/stage-overrun.v1.json and stops the scan process tree; the
// parent (publicScan) turns that file into a TIMED_OUT index with SCAN_STAGE_OVER_BUDGET.
import { Worker } from "node:worker_threads";
import { STAGE_OVERRUN_FILE } from "./boot-contract-v1";

const WORKER_SOURCE = `
const { workerData } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { runRoot, budgets, pollMs, startedAt, pid, overrunFile } = workerData;
const progress = path.join(runRoot, "scan-diagnostics", "phase-progress.v0.ndjson");
let fired = false;
setInterval(() => {
  if (fired) return;
  const open = new Map();
  let text = "";
  try { text = fs.readFileSync(progress, "utf8"); } catch { return; }
  for (const line of text.split(/\\r?\\n/)) {
    if (!line) continue;
    let row; try { row = JSON.parse(line); } catch { continue; }
    const at = Date.parse(row.ts);
    if (!(at >= startedAt)) continue; // rows from an earlier run of the same root
    if (row.event === "enter") open.set(row.phase, at); else if (row.event === "exit") open.delete(row.phase);
  }
  const now = Date.now();
  for (const [phase, at] of open) {
    const budgetMs = budgets[phase];
    if (!(budgetMs > 0) || now - at <= budgetMs) continue;
    fired = true;
    const record = { schemaVersion: "akasha.stage_overrun.v1", code: "SCAN_STAGE_OVER_BUDGET", phase, elapsedMs: now - at, budgetMs, pid, at: new Date(now).toISOString() };
    try { fs.mkdirSync(path.dirname(path.join(runRoot, overrunFile)), { recursive: true }); fs.writeFileSync(path.join(runRoot, overrunFile), JSON.stringify(record, null, 2)); } catch {}
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
    else { try { spawnSync("pkill", ["-KILL", "-P", String(pid)]); } catch {} try { process.kill(pid, "SIGKILL"); } catch {} }
    return;
  }
}, pollMs);
`;

/** Starts the watchdog for this process; it never keeps the process alive. Budgets are milliseconds per phase name. */
export function startStageWatchdog(input: { runRoot: string; budgets: Record<string, number>; pollMs?: number }): Worker {
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: { runRoot: input.runRoot, budgets: input.budgets, pollMs: input.pollMs ?? 1_000, startedAt: Date.now() - 1_000, pid: process.pid, overrunFile: STAGE_OVERRUN_FILE },
  });
  worker.unref();
  worker.on("error", () => { /* a failed watchdog never fails the scan; the overall deadline still applies */ });
  return worker;
}

/** Budgets from the policy, merged with AKASHA_SCAN_STAGE_BUDGETS_MS ({"phase": ms}) for an explicit override. */
export function stageBudgetsFromEnv(policy: Record<string, number>, env: NodeJS.ProcessEnv = process.env): Record<string, number> {
  try {
    const override = env.AKASHA_SCAN_STAGE_BUDGETS_MS ? JSON.parse(env.AKASHA_SCAN_STAGE_BUDGETS_MS) : {};
    const valid = Object.fromEntries(Object.entries(override ?? {}).filter(([, value]) => typeof value === "number" && value > 0)) as Record<string, number>;
    return { ...policy, ...valid };
  } catch { return policy; }
}
