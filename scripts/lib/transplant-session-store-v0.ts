/**
 * Transplant Session Store v0 — additive sidecar state.
 *
 * Sessions live at <runRoot>/transplant-sessions/<session_id>.json.
 * They are NEVER read by scans, verifiers, or producers.
 * They are NEVER used as evidence.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { computeSlice, type SliceInput, type SliceResult, type SymbolMember, type FrontierRow } from "./transplant-slice-engine-v0";
import type { SessionDecisionState, MemberVia } from "./transplant-slice-registry-v0";

// ── Schema ──

export interface TransplantSession {
  schemaVersion: "akasha.transplant_session.v0";
  sessionId: string;
  runRoot: string;
  runRootFingerprint: string;
  repo: string | null;
  commit: string | null;
  created_at: string;
  updated_at: string;
  engine_commit: string;
  single_session_concurrency: "not_supported";
  seeds: SliceInput["seeds"];
  mode: SliceInput["mode"];
  caps: { maxDepth: number; maxSymbols: number; maxFiles: number; maxFrontierRows: number };
  slice: SliceResult;
  decisions: Array<{ frontierId: string; state: SessionDecisionState; note: string; decided_at: string }>;
  agent_includes: Array<{ symbolId: string; note: string; added_at: string }>;
  excludes: Array<{ symbolId: string; note: string; excluded_at: string }>;
  notes: Array<{ text: string; label: "agent_judgment"; added_at: string }>;
}

// ── Helpers ──

function sessionDir(runRoot: string): string {
  return path.join(runRoot, "transplant-sessions");
}

function sessionPath(runRoot: string, sessionId: string): string {
  return path.join(sessionDir(runRoot), `${sessionId}.json`);
}

function generateSessionId(): string {
  return `ts-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function runRootFingerprint(runRoot: string): string {
  // Hash of manifest + summary paths to detect run-root changes
  const manifestPath = path.join(runRoot, "repo-scan-manifest.v0.json");
  const content = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, "utf8") : runRoot;
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

function atomicWrite(filePath: string, data: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = filePath + ".tmp." + process.pid;
  fs.writeFileSync(tmp, data, "utf8");
  // Best-effort fsync (document fallback if unavailable)
  try { const fd = fs.openSync(tmp, "r"); fs.fsyncSync(fd); fs.closeSync(fd); } catch { /* fsync fallback: rename without sync */ }
  fs.renameSync(tmp, filePath);
}

function readSession(runRoot: string, sessionId: string): TransplantSession | null {
  const fp = sessionPath(runRoot, sessionId);
  if (!fs.existsSync(fp)) return null;
  return JSON.parse(fs.readFileSync(fp, "utf8")) as TransplantSession;
}

function writeSession(session: TransplantSession): void {
  session.updated_at = new Date().toISOString();
  atomicWrite(sessionPath(session.runRoot, session.sessionId), JSON.stringify(session, null, 2) + "\n");
}

// ── Operations ──

export function createSession(input: SliceInput): TransplantSession {
  const sessionId = generateSessionId();
  const slice = computeSlice(input);
  const manifest = fs.existsSync(path.join(input.runRoot, "repo-scan-manifest.v0.json"))
    ? JSON.parse(fs.readFileSync(path.join(input.runRoot, "repo-scan-manifest.v0.json"), "utf8")) as Record<string, unknown>
    : {};
  const session: TransplantSession = {
    schemaVersion: "akasha.transplant_session.v0",
    sessionId,
    runRoot: input.runRoot,
    runRootFingerprint: runRootFingerprint(input.runRoot),
    repo: String((manifest as Record<string, any>).repoId ?? (manifest as Record<string, any>).repo ?? null),
    commit: String((manifest as Record<string, any>).commitSha ?? (manifest as Record<string, any>).source?.commitSha ?? null),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    engine_commit: "transplant-slice-v1-rebuild",
    single_session_concurrency: "not_supported",
    seeds: input.seeds,
    mode: input.mode,
    caps: {
      maxDepth: input.maxDepth ?? 2,
      maxSymbols: input.maxSymbols ?? 300,
      maxFiles: input.maxFiles ?? 100,
      maxFrontierRows: input.maxFrontierRows ?? 500,
    },
    slice,
    decisions: [],
    agent_includes: [],
    excludes: [],
    notes: [],
  };
  writeSession(session);
  return session;
}

export function expandSession(runRoot: string, sessionId: string, ids: string[], note: string): TransplantSession {
  const session = readSession(runRoot, sessionId);
  if (!session) throw new Error(`Session ${sessionId} not found`);
  // Concurrency check
  const currentFingerprint = runRootFingerprint(runRoot);
  if (currentFingerprint !== session.runRootFingerprint) {
    throw new Error(`run_root_changed: fingerprint mismatch (session: ${session.runRootFingerprint}, current: ${currentFingerprint})`);
  }
  // Re-walk with expanded seeds
  const existingSymbolIds = new Set(session.slice.symbol_members.map((m) => m.symbolId));
  const newSeeds = ids.filter((id) => !existingSymbolIds.has(id)).map((id) => ({ symbolId: id }));
  if (newSeeds.length === 0) return session;
  // Agent-include additions: labeled agent_judgment
  for (const seed of newSeeds) {
    session.agent_includes.push({ symbolId: seed.symbolId!, note, added_at: new Date().toISOString() });
  }
  // Re-compute slice with expanded seeds
  const allSeeds = [...session.seeds, ...newSeeds];
  const newSlice = computeSlice({ ...session, seeds: allSeeds, runRoot });
  // Agent-included members keep their provenance
  for (const m of newSlice.symbol_members) {
    if (session.agent_includes.some((ai) => ai.symbolId === m.symbolId)) {
      m.added_by = "agent_include";
      m.provenance = "agent_judgment";
      m.via = "agent_include" as MemberVia;
    }
  }
  session.seeds = allSeeds;
  session.slice = newSlice;
  writeSession(session);
  return session;
}

export function excludeFromSession(runRoot: string, sessionId: string, ids: string[], note: string): TransplantSession {
  const session = readSession(runRoot, sessionId);
  if (!session) throw new Error(`Session ${sessionId} not found`);
  for (const id of ids) {
    session.excludes.push({ symbolId: id, note, excluded_at: new Date().toISOString() });
  }
  // Remove excluded symbols from slice (append-only history preserved in excludes[])
  const excludeSet = new Set(session.excludes.map((e) => e.symbolId));
  session.slice.symbol_members = session.slice.symbol_members.filter((m) => !excludeSet.has(m.symbolId));
  // Rebuild file members
  const fileMap = new Map<string, string[]>();
  for (const m of session.slice.symbol_members) {
    const arr = fileMap.get(m.file) ?? [];
    arr.push(m.symbolId);
    fileMap.set(m.file, arr);
  }
  session.slice.file_members = session.slice.file_members.filter((f) => fileMap.has(f.file));
  for (const f of session.slice.file_members) {
    f.symbols_included = fileMap.get(f.file) ?? [];
  }
  writeSession(session);
  return session;
}

export function decideInSession(runRoot: string, sessionId: string, frontierId: string, state: SessionDecisionState, note: string): TransplantSession {
  const session = readSession(runRoot, sessionId);
  if (!session) throw new Error(`Session ${sessionId} not found`);
  session.decisions.push({ frontierId, state, note, decided_at: new Date().toISOString() });
  // Update frontier row's decision_state
  const row = session.slice.frontier.find((f) => f.frontierId === frontierId);
  if (row) (row as { decision_state: string }).decision_state = state;
  writeSession(session);
  return session;
}

export function getSessionStatus(runRoot: string, sessionId: string): TransplantSession | null {
  return readSession(runRoot, sessionId);
}

export function listSessions(runRoot: string): string[] {
  const dir = sessionDir(runRoot);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""));
}
