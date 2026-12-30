import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { operationUiRuntimeDir } from "./akasha-operation-ui-events-v0";

export const CHAT_STRUCTURAL_ROUTER_VERSION = "akasha.chat_structural_router.v1" as const;

export const CHAT_ACTIONS = [
  "QUERY",
  "PREVIEW_OPERATION",
  "PREVIEW_PATCH",
  "EXECUTE_ACTIVE_PLAN",
  "CANCEL_ACTIVE_PLAN",
  "SAVE_CUSTOM_OPERATION",
  "LIST_CUSTOM_OPERATIONS",
  "RUN_CUSTOM_OPERATION",
  "OTHER_AGENT_WORK",
] as const;
export type ChatAction = typeof CHAT_ACTIONS[number];

export const CORE4_OPERATIONS = [
  "RENAME_SYMBOL",
  "MOVE_SYMBOL_OR_FILE",
  "CHANGE_CONTRACT_OR_SIGNATURE",
  "API_CALL_PATTERN_MIGRATION",
] as const;
export type Core4Operation = typeof CORE4_OPERATIONS[number];

export type ChatStructuralSelection = {
  kind: "file" | "symbol" | "other";
  canonicalTarget: Record<string, unknown> | null;
  path: string | null;
  displayName: string;
};

export type ChatActivePlanStatus = "PREVIEW_READY" | "REFUSED" | "EXECUTING" | "VERIFIED" | "STALE" | "CANCELLED";
export type ChatActivePlan = {
  schemaVersion: "akasha.chat_active_plan.v1";
  repositoryId: string;
  indexId: string;
  threadId: string;
  planId: string;
  planSha: string;
  operationIdentity: string;
  target: unknown;
  status: ChatActivePlanStatus;
  createdIndexId: string;
  createdTurnId: number;
  readiness: string;
  createdAt: string;
  updatedAt: string;
  receiptId: string | null;
};

export type ChatContextEnvelope = {
  schemaVersion: "akasha.chat_context_envelope.v1";
  repositoryId: string;
  indexId: string;
  threadId: string;
  turnId: number;
  selection: ChatStructuralSelection | null;
  activePlan: Pick<ChatActivePlan, "planId" | "planSha" | "operationIdentity" | "target" | "status" | "createdIndexId" | "readiness"> | null;
  availableOperations: Core4Operation[];
};

type Store = { schemaVersion: "akasha.chat_active_plan_store.v1"; records: ChatActivePlan[] };
const now = (): string => new Date().toISOString();
const canonical = (value: string): string => path.resolve(value).toLowerCase();
const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").toUpperCase();

export function chatRouterRuntimeDir(repoPath: string): string {
  return operationUiRuntimeDir(repoPath);
}

export function chatActivePlanStorePath(repoPath: string): string {
  return path.join(chatRouterRuntimeDir(repoPath), "chat-active-plans.v1.json");
}

function readStore(repoPath: string): Store {
  try {
    const value = JSON.parse(fs.readFileSync(chatActivePlanStorePath(repoPath), "utf8"));
    if (value?.schemaVersion === "akasha.chat_active_plan_store.v1" && Array.isArray(value.records)) return value;
  } catch { /* no prior conversational plan */ }
  return { schemaVersion: "akasha.chat_active_plan_store.v1", records: [] };
}

function writeStore(repoPath: string, value: Store): void {
  const file = chatActivePlanStorePath(repoPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(temp, file);
}

function keyMatches(row: ChatActivePlan, input: Pick<ChatContextEnvelope, "repositoryId" | "indexId" | "threadId">): boolean {
  return row.repositoryId === input.repositoryId && row.indexId === input.indexId && row.threadId === input.threadId;
}

export function readActivePlan(repoPath: string, input: Pick<ChatContextEnvelope, "repositoryId" | "indexId" | "threadId">): ChatActivePlan | null {
  const rows = readStore(repoPath).records.filter((row) => row.repositoryId === input.repositoryId && row.threadId === input.threadId);
  const exact = rows.find((row) => row.indexId === input.indexId) ?? null;
  if (exact) return exact;
  const prior = rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  return prior ? { ...prior, status: "STALE", readiness: "index_identity_changed" } : null;
}

export function writeActivePlan(repoPath: string, context: ChatContextEnvelope, result: any, operationIdentity: string): ChatActivePlan {
  const planId = String(result?.patchPlanId ?? result?.planId ?? result?.customOperationPreviewId ?? "");
  if (!planId) throw new Error("CHAT_PREVIEW_MISSING_PLAN_ID");
  const refused = result?.status === "REFUSED" || result?.executionReadiness?.state === "REFUSED" || Number(result?.unknown ?? result?.candidateUniverseSummary?.unknown ?? 0) > 0;
  const noOp = result?.aggregateStatus === "NO_OP_ALREADY_COMPLIANT" || result?.status === "NO_OP_ALREADY_COMPLIANT";
  const timestamp = now();
  const record: ChatActivePlan = {
    schemaVersion: "akasha.chat_active_plan.v1",
    repositoryId: context.repositoryId,
    indexId: context.indexId,
    threadId: context.threadId,
    planId,
    planSha: String(result?.patchPlanSha256 ?? result?.planSha256 ?? result?.planSha ?? hash(result)),
    operationIdentity,
    target: result?.target ?? result?.intent?.target ?? result?.operationIntent?.target ?? context.selection?.canonicalTarget ?? null,
    status: refused || noOp ? "REFUSED" : "PREVIEW_READY",
    createdIndexId: context.indexId,
    createdTurnId: context.turnId,
    readiness: noOp ? "NO_OP_ALREADY_COMPLIANT" : String(result?.executionReadiness?.state ?? result?.readiness ?? (refused ? "REFUSED" : "READY")),
    createdAt: timestamp,
    updatedAt: timestamp,
    receiptId: null,
  };
  const store = readStore(repoPath);
  store.records = store.records.filter((row) => !keyMatches(row, context));
  store.records.push(record);
  writeStore(repoPath, store);
  return record;
}

export function updateActivePlan(repoPath: string, context: ChatContextEnvelope, update: Partial<Pick<ChatActivePlan, "status" | "readiness" | "receiptId">>): ChatActivePlan {
  const store = readStore(repoPath);
  const at = store.records.findIndex((row) => keyMatches(row, context));
  if (at < 0) throw new Error("CHAT_ACTIVE_PLAN_MISSING");
  const current = store.records[at]!;
  const next: ChatActivePlan = { ...current, ...update, updatedAt: now() };
  store.records[at] = next;
  writeStore(repoPath, store);
  return next;
}

export function cancelActivePlan(repoPath: string, context: ChatContextEnvelope): ChatActivePlan {
  return updateActivePlan(repoPath, context, { status: "CANCELLED", readiness: "cancelled_by_user" });
}

export function assertExecutableActivePlan(repoPath: string, context: ChatContextEnvelope, requestedId: string): ChatActivePlan {
  const active = readActivePlan(repoPath, context);
  if (!active) throw new Error("CHAT_EXECUTE_WITHOUT_ACTIVE_PLAN");
  if (active.status !== "PREVIEW_READY" || active.readiness !== "READY") throw new Error(`CHAT_ACTIVE_PLAN_NOT_EXECUTABLE: ${active.status}/${active.readiness}`);
  if (active.indexId !== context.indexId || active.createdIndexId !== context.indexId) throw new Error("CHAT_ACTIVE_PLAN_STALE_INDEX");
  if (active.planId !== requestedId) throw new Error("CHAT_EXECUTE_PLAN_ID_MISMATCH");
  if (active.createdTurnId >= context.turnId) throw new Error("CHAT_PREVIEW_AND_EXECUTE_SAME_TURN_FORBIDDEN");
  return active;
}

export function buildChatContextEnvelope(input: {
  repoPath: string;
  repositoryId: string;
  indexId: string;
  threadId: string;
  turnId: number;
  selection: any;
}): ChatContextEnvelope {
  const raw = input.selection;
  const actionable = raw && (raw.kind === "file" || raw.kind === "symbol");
  const selection: ChatStructuralSelection | null = raw ? {
    kind: actionable ? raw.kind : "other",
    canonicalTarget: raw.kind === "symbol"
      ? { canonicalSymbol: raw.label, symbolId: raw.id, path: raw.file ?? null }
      : raw.kind === "file" ? { path: raw.file ?? raw.label, fileId: raw.id } : null,
    path: raw.file ?? null,
    displayName: raw.label,
  } : null;
  const key = { repositoryId: input.repositoryId, indexId: input.indexId, threadId: input.threadId };
  const active = readActivePlan(input.repoPath, key);
  return {
    schemaVersion: "akasha.chat_context_envelope.v1",
    repositoryId: input.repositoryId,
    indexId: input.indexId,
    threadId: input.threadId,
    turnId: input.turnId,
    selection,
    activePlan: active ? {
      planId: active.planId,
      planSha: active.planSha,
      operationIdentity: active.operationIdentity,
      target: active.target,
      status: active.status,
      createdIndexId: active.createdIndexId,
      readiness: active.readiness,
    } : null,
    availableOperations: actionable ? [...CORE4_OPERATIONS] : [],
  };
}

export function readChatContextFile(file: string | undefined): ChatContextEnvelope | null {
  if (!file) return null;
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value?.schemaVersion === "akasha.chat_context_envelope.v1" ? value : null;
  } catch { return null; }
}
