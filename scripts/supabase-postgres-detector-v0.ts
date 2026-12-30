import { createHash } from "node:crypto";

export type SupabaseReferenceKind =
  | "table_or_view_reference"
  | "schema_qualified_table_reference"
  | "rpc_function_reference"
  | "storage_bucket_reference"
  | "dynamic_unknown";

export type SupabaseDetectedReference = {
  reference_id: string;
  reference_kind: SupabaseReferenceKind;
  reference_status: "candidate_static" | "dynamic_unknown";
  evidence_tier: "candidate_static" | "unknown";
  confidence: "high" | "unknown";
  callee_name: "from" | "schema.from" | "rpc" | "storage.from" | "table";
  operation_kind: "read" | "create" | "update" | "delete" | "upsert" | "invoke" | "storage" | "unknown";
  literal_value_safe: string | null;
  schema_name: string | null;
  object_name: string | null;
  receiver_name: string | null;
  receiver_evidence: {
    reason: string;
    source: "builtin_receiver_name" | "local_create_client_assignment" | "local_supabase_factory_assignment" | "local_imported_client" | "typed_supabase_client_param";
    line: number | null;
    import_source?: string;
    imported_name?: string;
  } | null;
  range: { start_line: number | null; end_line: number | null };
  reference_origin: "supabase_client_call" | "storage_call" | "dynamic_unknown";
  default_bridge_eligible: boolean;
  default_render_ray_eligible: boolean;
  detector_reason_code: string;
  warnings: string[];
  unknowns: string[];
};

export function normalizeSupabaseTarget(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/^"+|"+$/g, "").toLowerCase();
}

export function operationFromSupabaseChain(callee: string):
  | "read"
  | "create"
  | "update"
  | "delete"
  | "upsert"
  | "invoke"
  | "storage"
  | "unknown" {
  if (callee === "rpc") return "invoke";
  if (callee === "storage.from") return "storage";
  return "read";
}

export function classifyDynamicSupabaseUnknown(reason: string): string {
  if (reason === "storage_from_literal") return "storage_bucket_data_object_not_available";
  if (reason === "rpc_literal") return "rpc_function_inventory_not_available";
  if (reason.includes("dynamic")) return reason;
  if (reason.includes("unknown_receiver")) return reason;
  if (reason.includes("table")) return reason;
  return "unsupported_supabase_reference";
}

export function classifySupabaseCall(reference: SupabaseDetectedReference):
  | "static_table_literal"
  | "static_schema_table_literal"
  | "static_rpc_literal"
  | "storage_literal"
  | "dynamic_or_unsupported" {
  if (reference.reference_kind === "table_or_view_reference") return "static_table_literal";
  if (reference.reference_kind === "schema_qualified_table_reference") return "static_schema_table_literal";
  if (reference.reference_kind === "rpc_function_reference") return "static_rpc_literal";
  if (reference.reference_kind === "storage_bucket_reference") return "storage_literal";
  return "dynamic_or_unsupported";
}

export function detectSupabaseReferencesInSource(input: {
  text: string;
  fileRef: string;
  fileId: string | null;
  adapterId?: string;
}): SupabaseDetectedReference[] {
  const adapterId = input.adapterId || "supabase-postgres";
  const rows: SupabaseDetectedReference[] = [];
  const matched: Array<{ start: number; end: number }> = [];
  const literal = `["']([^"']+)["']`;
  const receivers = discoverSupabaseReceiverEvidence(input.text);
  const receiverPattern = Array.from(receivers.keys()).map(escapeRegExp).join("|") || "supabase|client|admin";
  const detectors = [
    { re: new RegExp(`\\b(${receiverPattern})\\s*\\.schema\\s*\\(\\s*${literal}\\s*\\)\\s*\\.from\\s*\\(\\s*${literal}`, "gs"), kind: "schema_qualified_table_reference" as const, callee: "schema.from" as const, schemaGroup: 2, objectGroup: 3, reason: "schema_from_literal" },
    { re: new RegExp(`\\b(${receiverPattern})\\s*\\.storage\\s*\\.from\\s*\\(\\s*${literal}`, "gs"), kind: "storage_bucket_reference" as const, callee: "storage.from" as const, objectGroup: 2, reason: "storage_from_literal" },
    { re: new RegExp(`\\b(${receiverPattern})\\s*\\.from\\s*\\(\\s*${literal}`, "gs"), kind: "table_or_view_reference" as const, callee: "from" as const, objectGroup: 2, reason: "from_literal" },
    { re: new RegExp(`\\b(${receiverPattern})\\s*\\.rpc\\s*\\(\\s*${literal}`, "gs"), kind: "rpc_function_reference" as const, callee: "rpc" as const, objectGroup: 2, reason: "rpc_literal" },
  ];
  for (const detector of detectors) {
    for (const match of input.text.matchAll(detector.re)) {
      const index = match.index ?? 0;
      const receiverName = match[1] ?? null;
      matched.push({ start: index, end: index + match[0].length });
      rows.push(makeReference({
        adapterId,
        fileRef: input.fileRef,
        kind: detector.kind,
        callee: detector.callee,
        literal: match[detector.objectGroup] ?? null,
        schemaName: detector.schemaGroup ? match[detector.schemaGroup] ?? null : null,
        receiverName,
        receiverEvidence: receiverName ? receivers.get(receiverName) ?? null : null,
        index,
        text: input.text,
        reason: detector.reason,
      }));
    }
  }
  const unknownDetectors = [
    { re: new RegExp(`\\b(${receiverPattern})\\s*\\.from\\s*\\(\\s*[^"'\\s)][^)]*`, "gs"), callee: "from" as const, reason: "dynamic_non_literal_from" },
    { re: new RegExp(`\\b(${receiverPattern})\\s*\\.rpc\\s*\\(\\s*[^"'\\s)][^)]*`, "gs"), callee: "rpc" as const, reason: "dynamic_non_literal_rpc" },
    { re: /\b[A-Za-z_$][\w$]*\s*\.from\s*\(\s*["'][^"']+["']/gs, callee: "from" as const, reason: "unknown_receiver_from" },
    { re: /\b[A-Za-z_$][\w$]*\s*\.rpc\s*\(\s*["'][^"']+["']/gs, callee: "rpc" as const, reason: "unknown_receiver_rpc" },
    { re: new RegExp(`\\b(${receiverPattern})\\s*\\.table\\s*\\(`, "gs"), callee: "table" as const, reason: "unsupported_table_call" },
  ];
  for (const detector of unknownDetectors) {
    for (const match of input.text.matchAll(detector.re)) {
      const index = match.index ?? 0;
      if (overlaps(index, matched)) continue;
      const receiver = match[0].split(".")[0]?.trim();
      if ((detector.reason.startsWith("unknown_receiver") && receivers.has(receiver ?? ""))) continue;
      rows.push(makeReference({
        adapterId,
        fileRef: input.fileRef,
        kind: "dynamic_unknown",
        callee: detector.callee,
        literal: null,
        receiverName: receiver ?? null,
        receiverEvidence: receiver ? receivers.get(receiver) ?? null : null,
        index,
        text: input.text,
        dynamic: true,
        reason: detector.reason,
      }));
    }
  }
  return rows.sort((a, b) => (a.range.start_line ?? 0) - (b.range.start_line ?? 0) || a.reference_id.localeCompare(b.reference_id));
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) if (text.charCodeAt(cursor) === 10) line += 1;
  return line;
}

function overlaps(index: number, ranges: Array<{ start: number; end: number }>): boolean {
  return ranges.some((range) => index >= range.start && index <= range.end);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function discoverSupabaseReceiverEvidence(text: string): Map<string, NonNullable<SupabaseDetectedReference["receiver_evidence"]>> {
  const receivers = new Map<string, NonNullable<SupabaseDetectedReference["receiver_evidence"]>>();
  for (const name of ["supabase", "client", "admin"]) {
    receivers.set(name, { reason: "builtin Supabase receiver name", source: "builtin_receiver_name", line: null });
  }

  const factoryNames = new Set<string>();
  const factoryImport = /import\s*\{([^}]+)\}\s*from\s*["'](@supabase\/(?:supabase-js|ssr|auth-helpers-nextjs))["']/g;
  for (const match of text.matchAll(factoryImport)) {
    for (const part of (match[1] ?? "").split(",")) {
      const parsed = parseNamedImport(part);
      if (!parsed) continue;
      if (isSupabaseFactoryName(parsed.imported)) factoryNames.add(parsed.local);
    }
  }

  for (const factoryName of factoryNames) {
    const assignment = new RegExp(`(?:export\\s+)?(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*(?:await\\s+)?${escapeRegExp(factoryName)}\\s*\\(`, "g");
    for (const match of text.matchAll(assignment)) {
      const receiver = match[1];
      if (!receiver) continue;
      receivers.set(receiver, {
        reason: `local client assignment from ${factoryName}`,
        source: factoryName === "createClient" ? "local_create_client_assignment" : "local_supabase_factory_assignment",
        line: lineAt(text, match.index ?? 0),
      });
    }
  }

  const namedImport = /import[^;]*\{([^}]+)\}\s*from\s*["']([^"']+)["']/g;
  for (const match of text.matchAll(namedImport)) {
    const importSource = match[2] ?? "";
    if (!isLocalImport(importSource)) continue;
    for (const part of (match[1] ?? "").split(",")) {
      const parsed = parseNamedImport(part);
      if (!parsed) continue;
      if (!isSupabaseClientImport(importSource, parsed.imported, parsed.local)) continue;
      receivers.set(parsed.local, {
        reason: "local imported Supabase client binding",
        source: "local_imported_client",
        line: lineAt(text, match.index ?? 0),
        import_source: importSource,
        imported_name: parsed.imported,
      });
    }
  }

  const defaultImport = /import\s+([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']/g;
  for (const match of text.matchAll(defaultImport)) {
    const local = match[1] ?? "";
    const importSource = match[2] ?? "";
    if (!isLocalImport(importSource) || !isSupabaseClientImport(importSource, "default", local)) continue;
    receivers.set(local, {
      reason: "local default Supabase client import",
      source: "local_imported_client",
      line: lineAt(text, match.index ?? 0),
      import_source: importSource,
      imported_name: "default",
    });
  }

  const mixedDefaultImport = /import\s+([A-Za-z_$][\w$]*)\s*,\s*\{[^}]+\}\s*from\s*["']([^"']+)["']/g;
  for (const match of text.matchAll(mixedDefaultImport)) {
    const local = match[1] ?? "";
    const importSource = match[2] ?? "";
    if (!isLocalImport(importSource) || !isSupabaseClientImport(importSource, "default", local)) continue;
    receivers.set(local, {
      reason: "local default Supabase client import",
      source: "local_imported_client",
      line: lineAt(text, match.index ?? 0),
      import_source: importSource,
      imported_name: "default",
    });
  }

  // Typed receiver evidence: a parameter or local typed `: SupabaseClient` (the official
  // @supabase/supabase-js type). This is the dependency-injection shape real apps use —
  // `function f(db: SupabaseClient, ...)` — where `db` is not a builtin name nor a local
  // createClient assignment. High precision: only honored when SupabaseClient is actually
  // imported from @supabase/supabase-js, so `.from('literal')` on it is a PostgREST table
  // accessor, not a coincidental `.from`. Without this, `db.from('customers')` is dropped as
  // an unknown receiver even though the literal table identity is right there.
  const importsSupabaseClientType = /import\s+(?:type\s+)?\{[^}]*\bSupabaseClient\b[^}]*\}\s*from\s*["']@supabase\/supabase-js["']/.test(text);
  if (importsSupabaseClientType) {
    const typedReceiver = /\b([A-Za-z_$][\w$]*)\s*:\s*SupabaseClient\b/g;
    for (const match of text.matchAll(typedReceiver)) {
      const name = match[1];
      if (!name || name === "SupabaseClient") continue;
      if (receivers.has(name)) continue; // do not override a stronger builtin/import binding
      receivers.set(name, {
        reason: "parameter/local typed as @supabase/supabase-js SupabaseClient",
        source: "typed_supabase_client_param",
        line: lineAt(text, match.index ?? 0),
        import_source: "@supabase/supabase-js",
        imported_name: "SupabaseClient",
      });
    }
  }

  return receivers;
}

function parseNamedImport(value: string): { imported: string; local: string } | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const alias = trimmed.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
  if (alias?.[1] && alias[2]) return { imported: alias[1], local: alias[2] };
  const bare = trimmed.match(/^([A-Za-z_$][\w$]*)$/);
  if (bare?.[1]) return { imported: bare[1], local: bare[1] };
  return null;
}

function isSupabaseFactoryName(name: string): boolean {
  return [
    "createClient",
    "createServerComponentClient",
    "createRouteHandlerClient",
    "createBrowserClient",
  ].includes(name);
}

function isLocalImport(source: string): boolean {
  return source.startsWith(".") || source.startsWith("/") || source.startsWith("@/") || source.startsWith("~/");
}

function isSupabaseClientImport(source: string, imported: string, local: string): boolean {
  const sourceLooksLikeClient = /(?:^|[/_-])(?:supabase|client|db)(?:$|[/_.-])/i.test(source);
  const importedLooksSupabase = /supabase/i.test(imported);
  const localLooksSupabase = /supabase/i.test(local);
  return importedLooksSupabase || localLooksSupabase || (sourceLooksLikeClient && /^(client|db|supabase)$/i.test(local));
}

// Bound the operation scan to the ACTUAL member-call chain attached to this `.from(...)` — never the
// "next semicolon or +600 chars" window, which leaks a DOWNSTREAM statement's `.insert()`/`.update()`
// into an unrelated `.select()` in semicolon-free code (e.g. `supabase.from('t').select('*')` followed
// by another function that inserts). The chain is walked with balanced parens + string skipping and
// stops at the end of the chained expression, so the operation reflects only THIS call's methods.
function boundedMemberChain(text: string, index: number): string {
  const n = text.length;
  let depth = 0, started = false;
  let str: string | null = null;
  for (let i = index; i < n; i++) {
    const ch = text[i];
    if (str) { if (ch === "\\") { i++; continue; } if (ch === str) str = null; continue; }
    if (ch === '"' || ch === "'" || ch === "`") { str = ch; continue; }
    if (ch === "(") { depth++; started = true; continue; }
    if (ch === ")") {
      depth--;
      if (depth <= 0 && started) {
        let j = i + 1;
        while (j < n && /\s/.test(text[j]!)) j++;
        if (text[j] === ".") continue;          // chain continues onto the next .method(...)
        return text.slice(index, i + 1);          // chained expression ends here
      }
    }
  }
  return text.slice(index, Math.min(n, index + 600)); // fallback: chain never closed
}

function operationFromText(text: string, index: number, callee: SupabaseDetectedReference["callee_name"]): SupabaseDetectedReference["operation_kind"] {
  if (callee === "rpc") return "invoke";
  if (callee === "storage.from") return "storage";
  const chain = boundedMemberChain(text, index);
  // Precedence: a mutating terminal wins over a trailing `.select()` returning-clause (e.g.
  // `.insert(x).select()` is a create-returning, not a read). `.from()` with no terminal => unknown.
  if (/\.\s*delete\s*\(/.test(chain)) return "delete";
  if (/\.\s*upsert\s*\(/.test(chain)) return "upsert";
  if (/\.\s*insert\s*\(/.test(chain)) return "create";
  if (/\.\s*update\s*\(/.test(chain)) return "update";
  if (/\.\s*select\s*\(/.test(chain)) return "read";
  return "unknown";
}

function makeReference(input: {
  adapterId: string;
  fileRef: string;
  kind: SupabaseReferenceKind;
  callee: SupabaseDetectedReference["callee_name"];
  literal: string | null;
  schemaName?: string | null;
  receiverName?: string | null;
  receiverEvidence?: SupabaseDetectedReference["receiver_evidence"];
  index: number;
  text: string;
  dynamic?: boolean;
  reason: string;
}): SupabaseDetectedReference {
  const line = lineAt(input.text, input.index);
  const dynamic = input.dynamic === true;
  const bridgeEligible = !dynamic && input.literal !== null && input.kind !== "storage_bucket_reference";
  const idSeed = [input.fileRef, line, input.callee, input.literal ?? "dynamic", input.kind, input.reason].join("|");
  return {
    reference_id: `${input.adapterId}:ref:${hash(idSeed)}`,
    reference_kind: input.kind,
    reference_status: dynamic ? "dynamic_unknown" : "candidate_static",
    evidence_tier: dynamic ? "unknown" : "candidate_static",
    confidence: dynamic ? "unknown" : "high",
    callee_name: input.callee,
    operation_kind: operationFromText(input.text, input.index, input.callee),
    literal_value_safe: input.literal,
    schema_name: input.schemaName ?? null,
    object_name: input.literal,
    receiver_name: input.receiverName ?? null,
    receiver_evidence: input.receiverEvidence ?? null,
    range: { start_line: line, end_line: line },
    reference_origin: dynamic ? "dynamic_unknown" : input.kind === "storage_bucket_reference" ? "storage_call" : "supabase_client_call",
    default_bridge_eligible: bridgeEligible,
    default_render_ray_eligible: bridgeEligible,
    detector_reason_code: input.reason,
    warnings: bridgeEligible ? [] : ["Not eligible for default bridge/ray without additional evidence."],
    unknowns: dynamic ? [input.reason] : [],
  };
}
