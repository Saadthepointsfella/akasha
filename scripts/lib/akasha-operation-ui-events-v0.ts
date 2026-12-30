import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

export const OPERATION_UI_EVENT_SCHEMA_VERSION = "akasha.ui_operation_event.v1" as const;

export type OperationUiEventType =
  | "OPERATION_PERMISSION_GRANTED"
  | "OPERATION_CAPABILITIES"
  | "OPERATION_INDEX_REFRESHED"
  | "OPERATION_PREVIEW"
  | "OPERATION_EXECUTION_STARTED"
  | "OPERATION_PREFLIGHT_COMPLETE"
  | "OPERATION_TRANSACTION_STARTED"
  | "OPERATION_VALIDATION_STARTED"
  | "OPERATION_VALIDATION_STEP"
  | "OPERATION_VERIFYING"
  | "OPERATION_VERIFIED"
  | "OPERATION_REFUSED"
  | "OPERATION_FAILED"
  | "OPERATION_ROLLED_BACK"
  | "OPERATION_NO_OP";

const slash = (value: string): string => value.replaceAll("\\", "/");
const canonical = (value: string): string => path.resolve(value).toLowerCase();

export function operationUiGlobalRuntimeDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(path.resolve(env.AKASHA_STATE_ROOT || path.join(os.homedir(), ".akasha")), "ui-runtime");
}

export function operationUiRuntimeDir(repoPath: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(operationUiGlobalRuntimeDir(env), createHash("sha256").update(canonical(repoPath)).digest("hex").slice(0, 20));
}

export function operationUiEventFile(repoPath: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(operationUiRuntimeDir(repoPath, env), "operation-events.v1.ndjson");
}

export function emitOperationUiEvent(input: {
  repoPath: string;
  repositoryId: string;
  indexId?: string | null;
  type: OperationUiEventType;
  command: string;
  payload?: unknown;
  planId?: string | null;
  patchPlanId?: string | null;
  receiptId?: string | null;
  threadId?: string | null;
  requestId?: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const env = input.env ?? process.env;
  const runtime = operationUiRuntimeDir(input.repoPath, env);
  const markerPath = path.join(runtime, "ui-server.json");
  let marker: any;
  try { marker = JSON.parse(fs.readFileSync(markerPath, "utf8")); } catch { return false; }
  if (canonical(String(marker.repoPath || "")) !== canonical(input.repoPath) || typeof marker.operationSessionId !== "string") return false;
  const row = {
    schemaVersion: OPERATION_UI_EVENT_SCHEMA_VERSION,
    eventId: randomUUID(),
    requestId: input.requestId || randomUUID(),
    sequence: 0,
    at: new Date().toISOString(),
    type: input.type,
    command: input.command,
    repositoryId: input.repositoryId,
    indexId: input.indexId ?? marker.indexId ?? null,
    sessionId: marker.operationSessionId,
    threadId: input.threadId || env.AKASHA_UI_THREAD_ID || "agent",
    planId: input.planId ?? null,
    patchPlanId: input.patchPlanId ?? null,
    receiptId: input.receiptId ?? null,
    payload: input.payload ?? null,
  };
  fs.mkdirSync(runtime, { recursive: true });
  // Serialize append + sequence allocation across CLI children. Never reuse a
  // timestamp as a sequence: two commands may finish in the same millisecond.
  const lock = path.join(runtime, "operation-events.lock"); let fd: number | undefined;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { fd = fs.openSync(lock, "wx"); break; }
    catch (error: any) { if (error.code !== "EEXIST") return false; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); }
  }
  if (fd === undefined) return false;
  try {
    const file = operationUiEventFile(input.repoPath, env);
    let sequence = 0;
    if (fs.existsSync(file)) for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      try { const previous = JSON.parse(line); if (previous.sessionId === row.sessionId) sequence = Math.max(sequence, Number(previous.sequence) || 0); } catch { /* incomplete prior line is not an event */ }
    }
    row.sequence = sequence + 1;
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, "utf8");
  } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
  return true;
}

export function operationUiMarkerFields(repoPath: string, operationSessionId: string): Record<string, string> {
  return { operationSessionId, operationEventFile: slash(operationUiEventFile(repoPath)) };
}
