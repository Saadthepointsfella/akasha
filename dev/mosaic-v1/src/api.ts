import type { RootSummary, Staleness } from "./wire.js";

type JsonRecord = Record<string, unknown>;

export class ApiError extends Error {
  constructor(readonly status: number, readonly payload: unknown) {
    super(`Akasha API ${status}`);
  }
}

export async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { cache: "no-store" });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, payload);
  return payload as T;
}

export async function postJson<T>(url: string, body?: JsonRecord): Promise<T> {
  const init: RequestInit = {
    method: "POST",
    headers: { "content-type": "application/json" },
  };
  if (body) init.body = JSON.stringify(body);
  const response = await fetch(url, init);
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, payload);
  return payload as T;
}

export type RootsResponse = { schemaVersion: string; roots: RootSummary[]; activeRootId: string | null };
export type RootResponse = { schemaVersion: string; root: RootSummary | null; staleness: Staleness | null };
export type BackendsResponse = {
  schemaVersion: string;
  backends: Array<{
    id: "codex" | "claude" | string;
    onPath: boolean;
    authenticated: boolean;
    available: boolean;
    detail: string;
    state: "not_installed" | "logged_out" | "available";
    installCopy: string | null;
    loginCommand: string | null;
    recheckUrl: string;
  }>;
  detection: { execution: Record<string, unknown>; envSource: "akasha.scan_execution_profile.v0" };
};
export type ChatStart = { schemaVersion: string; threadId: string; status: string; eventUrl: string; backend: string };
export type RescanStart = { schemaVersion: string; status: string; eventUrl: string; previousRootId: string | null };

export function openEventStream(url: string, onEvent: (type: string, data: JsonRecord) => void, onTransportError: () => void): EventSource {
  const source = new EventSource(url);
  const eventTypes = ["started", "progress", "completed", "failed", "revived", "output", "error", "idle_timeout"];
  for (const type of eventTypes) {
    source.addEventListener(type, (event) => {
      try { onEvent(type, JSON.parse((event as MessageEvent<string>).data) as JsonRecord); }
      catch { onEvent("protocol_unknown", { raw: (event as MessageEvent<string>).data, receivedType: type }); }
    });
  }
  source.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data) as JsonRecord;
      onEvent(typeof data.type === "string" ? data.type : "generic_unknown", data);
    } catch { onEvent("protocol_unknown", { raw: event.data }); }
  };
  source.onerror = onTransportError;
  return source;
}
