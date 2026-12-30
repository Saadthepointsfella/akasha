// Prisma Call-Site Data Adapter v0 — pure parser.
//
// Turns LITERAL Prisma client model operations (prisma.user.findMany(), tx.field.create(), ...) into
// DATA-ray candidates by resolving:  receiver -> Prisma client  +  literal model accessor -> schema
// model -> table object  +  literal method -> operation kind.  Everything dynamic, computed, or
// receiver-unresolved ABSTAINS with an explicit reason; nothing is guessed from function/variable
// names or fixed character windows.
//
// This module is pure (no fs). The dispatch (repo-prisma-dispatch-v0.ts) walks files, calls this per
// file, and matches emit candidates to the discovered DATA inventory.

export type PrismaOperationKind = "read" | "create" | "update" | "upsert" | "delete" | "unknown";

// Operation kind comes ONLY from the literal method name — never from the function/variable name.
const READ_OPS = new Set(["findMany", "findUnique", "findFirst", "findUniqueOrThrow", "findFirstOrThrow", "count", "aggregate", "groupBy"]);
const CREATE_OPS = new Set(["create", "createMany", "createManyAndReturn"]);
const UPDATE_OPS = new Set(["update", "updateMany"]);
const UPSERT_OPS = new Set(["upsert"]);
const DELETE_OPS = new Set(["delete", "deleteMany"]);
const RAW_METHODS = new Set(["$queryRaw", "$executeRaw", "$queryRawUnsafe", "$executeRawUnsafe"]);

export function classifyPrismaOperation(method: string): PrismaOperationKind {
  if (READ_OPS.has(method)) return "read";
  if (CREATE_OPS.has(method)) return "create";
  if (UPDATE_OPS.has(method)) return "update";
  if (UPSERT_OPS.has(method)) return "upsert";
  if (DELETE_OPS.has(method)) return "delete";
  return "unknown";
}

export function isKnownPrismaOperation(method: string): boolean {
  return classifyPrismaOperation(method) !== "unknown";
}

// Prisma's generated client accessor is the model name with only the first character lowercased
// (User -> user, DocumentMeta -> documentMeta, OAuthClient -> oAuthClient). Not full camelCase.
export function modelAccessorFor(modelName: string): string {
  if (!modelName) return modelName;
  return modelName.charAt(0).toLowerCase() + modelName.slice(1);
}

export interface PrismaSchemaModel {
  schemaPath: string;
  modelName: string;
  modelAccessor: string;
  tableName: string;
  schemaName: string;
  mappedBy: "default_model_name" | "@@map";
  evidenceSpan: { startLine: number };
}

// --- masking helpers (keep byte offsets + line/columns stable by replacing with spaces) ---

// Blank line/block comments only; STRING LITERALS ARE PRESERVED (needed for @@map("x") / @@schema).
function maskComments(text: string): string {
  const out = text.split("");
  const n = text.length;
  let i = 0;
  let str: string | null = null;
  while (i < n) {
    const ch = text[i]!;
    if (str) {
      if (ch === "\\") { i += 2; continue; }
      if (ch === str) str = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { str = ch; i += 1; continue; }
    if (ch === "/" && text[i + 1] === "/") { while (i < n && text[i] !== "\n") { out[i] = " "; i += 1; } continue; }
    if (ch === "/" && text[i + 1] === "*") {
      out[i] = out[i + 1] = " "; i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) { if (text[i] !== "\n") out[i] = " "; i += 1; }
      if (i < n) { out[i] = out[i + 1] = " "; i += 2; }
      continue;
    }
    i += 1;
  }
  return out.join("");
}

// Blank comments AND string/template-literal interiors. Used for code (call-site) scanning so that a
// string like "prisma.user.findMany()" or a SQL template never yields a false ray, while line/column
// offsets stay valid for span reporting.
function maskStringsAndComments(text: string): string {
  const out = text.split("");
  const n = text.length;
  let i = 0;
  while (i < n) {
    const ch = text[i]!;
    if (ch === "/" && text[i + 1] === "/") { while (i < n && text[i] !== "\n") { out[i] = " "; i += 1; } continue; }
    if (ch === "/" && text[i + 1] === "*") {
      out[i] = out[i + 1] = " "; i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) { if (text[i] !== "\n") out[i] = " "; i += 1; }
      if (i < n) { out[i] = out[i + 1] = " "; i += 2; }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      out[i] = " "; i += 1;
      while (i < n) {
        const c = text[i]!;
        if (c === "\\") { out[i] = " "; if (i + 1 < n && text[i + 1] !== "\n") out[i + 1] = " "; i += 2; continue; }
        if (c === q) { out[i] = " "; i += 1; break; }
        if (c !== "\n") out[i] = " ";
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return out.join("");
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function locAt(starts: number[], index: number): { line: number; column: number } {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= index) lo = mid; else hi = mid - 1;
  }
  return { line: lo + 1, column: index - starts[lo]! + 1 };
}

function extractQuotedAnnotation(text: string, name: "@@map" | "@@schema"): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Prisma accepts both @@map("t") and the named-argument form @@map(name: "t").
  const match = text.match(new RegExp(`${escaped}\\(\\s*(?:name\\s*:\\s*)?"([^"]+)"\\s*[,)]`));
  return match?.[1];
}

// Parse `model X { ... }` blocks from a single schema.prisma file (comments masked, strings kept).
export function parsePrismaSchemaModelMap(text: string, schemaPath: string): PrismaSchemaModel[] {
  const masked = maskComments(text);
  const starts = lineStarts(masked);
  const out: PrismaSchemaModel[] = [];
  const re = /\bmodel\s+([A-Za-z_][\w]*)\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(masked))) {
    const modelName = match[1]!;
    const bodyStart = re.lastIndex;
    let depth = 1;
    let i = bodyStart;
    for (; i < masked.length; i += 1) {
      const ch = masked[i];
      if (ch === "{") depth += 1;
      else if (ch === "}") { depth -= 1; if (depth === 0) break; }
    }
    if (depth !== 0) break;
    const body = masked.slice(bodyStart, i);
    const mapped = extractQuotedAnnotation(body, "@@map");
    const schemaName = (extractQuotedAnnotation(body, "@@schema") || "public").trim();
    out.push({
      schemaPath,
      modelName,
      modelAccessor: modelAccessorFor(modelName),
      tableName: (mapped || modelName).trim(),
      schemaName,
      mappedBy: mapped ? "@@map" : "default_model_name",
      evidenceSpan: { startLine: locAt(starts, match.index).line },
    });
    re.lastIndex = i + 1;
  }
  return out;
}

export interface AccessorResolution {
  status: "resolved" | "ambiguous" | "not_in_schema";
  model?: PrismaSchemaModel;
  candidates: PrismaSchemaModel[];
}

// accessor -> models[]. Ambiguity is only real when two models with the SAME accessor resolve to
// DIFFERENT (schema, table) targets; identical targets collapse to a single resolution.
export class PrismaSchemaIndex {
  private byAccessor = new Map<string, PrismaSchemaModel[]>();
  readonly models: PrismaSchemaModel[];

  constructor(models: PrismaSchemaModel[]) {
    this.models = models;
    for (const model of models) {
      const list = this.byAccessor.get(model.modelAccessor) ?? [];
      list.push(model);
      this.byAccessor.set(model.modelAccessor, list);
    }
  }

  resolve(accessor: string): AccessorResolution {
    const candidates = this.byAccessor.get(accessor) ?? [];
    if (candidates.length === 0) return { status: "not_in_schema", candidates };
    const targets = new Set(candidates.map((m) => `${m.schemaName}.${m.tableName}`));
    if (targets.size > 1) return { status: "ambiguous", candidates };
    return { status: "resolved", model: candidates[0], candidates };
  }
}

// --- receiver resolution ---

export type ReceiverKind = "prisma_client" | "transaction_client";
export interface ReceiverEvidence {
  kind: ReceiverKind;
  source:
    | "local_new_prismaclient"
    | "imported_prisma_named"
    | "imported_conventional_from_prisma_source"
    | "local_alias_of_prisma_client"
    | "transaction_callback_param";
  confidence: "high" | "medium";
  line: number | null;
}

function isPrismaImportSource(source: string): boolean {
  const s = source.toLowerCase();
  if (/(^|[/@._-])prisma([/._-]|$)/.test(s)) return true;
  if (/(^|\/)(db|database)$/.test(s)) return true;
  if (/\/server\/db$/.test(s)) return true;
  return false;
}

function parseNamedImportPart(value: string): { imported: string; local: string } | null {
  const trimmed = value.trim().replace(/^type\s+/, "");
  if (!trimmed) return null;
  const alias = trimmed.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
  if (alias?.[1] && alias[2]) return { imported: alias[1], local: alias[2] };
  const bare = trimmed.match(/^([A-Za-z_$][\w$]*)$/);
  if (bare?.[1]) return { imported: bare[1], local: bare[1] };
  return null;
}

// Discover identifiers that resolve to a Prisma client in THIS file. Imports are read from the
// original text; construction/alias detection runs on string/comment-masked code.
export function discoverPrismaReceivers(originalText: string): Map<string, ReceiverEvidence> {
  const receivers = new Map<string, ReceiverEvidence>();
  const masked = maskStringsAndComments(originalText);
  const starts = lineStarts(originalText);

  // A. Direct construction: `const x = new PrismaClient()` (also export/let/var, await, .$extends()).
  const construction = /(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?[^;\n]*\bnew\s+PrismaClient\b/g;
  for (const match of masked.matchAll(construction)) {
    const name = match[1];
    if (!name) continue;
    receivers.set(name, { kind: "prisma_client", source: "local_new_prismaclient", confidence: "high", line: locAt(starts, match.index ?? 0).line });
  }

  // B. Imported singletons (named / default / aliased). Read from original text (sources intact).
  const namedImport = /import\s+(?:type\s+)?\{([^}]+)\}\s*from\s*["']([^"']+)["']/g;
  for (const match of originalText.matchAll(namedImport)) {
    const source = match[2] ?? "";
    const prismaSource = isPrismaImportSource(source);
    for (const part of (match[1] ?? "").split(",")) {
      const parsed = parseNamedImportPart(part);
      if (!parsed) continue;
      if (parsed.local === "PrismaClient") continue; // the class, not a client instance
      const nameLooksPrisma = /prisma/i.test(parsed.imported) || /prisma/i.test(parsed.local);
      if (nameLooksPrisma) {
        receivers.set(parsed.local, { kind: "prisma_client", source: "imported_prisma_named", confidence: "high", line: locAt(starts, match.index ?? 0).line });
      } else if (prismaSource && /^(db|client)$/i.test(parsed.local)) {
        receivers.set(parsed.local, { kind: "prisma_client", source: "imported_conventional_from_prisma_source", confidence: "medium", line: locAt(starts, match.index ?? 0).line });
      }
    }
  }
  const defaultImport = /import\s+([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']/g;
  for (const match of originalText.matchAll(defaultImport)) {
    const local = match[1] ?? "";
    const source = match[2] ?? "";
    if (/prisma/i.test(local)) {
      receivers.set(local, { kind: "prisma_client", source: "imported_prisma_named", confidence: "high", line: locAt(starts, match.index ?? 0).line });
    } else if (isPrismaImportSource(source) && /^(db|client)$/i.test(local)) {
      receivers.set(local, { kind: "prisma_client", source: "imported_conventional_from_prisma_source", confidence: "medium", line: locAt(starts, match.index ?? 0).line });
    }
  }

  // D. Simple local aliasing: `const db = prisma` / `const client = db` (fixpoint over a few passes).
  const aliasRe = /(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*(?:;|$|\n)/gm;
  for (let pass = 0; pass < 3; pass += 1) {
    let added = false;
    for (const match of masked.matchAll(aliasRe)) {
      const local = match[1];
      const rhs = match[2];
      if (!local || !rhs) continue;
      const rhsEvidence = receivers.get(rhs);
      if (rhsEvidence?.kind === "prisma_client" && !receivers.has(local)) {
        receivers.set(local, { kind: "prisma_client", source: "local_alias_of_prisma_client", confidence: rhsEvidence.confidence, line: locAt(starts, match.index ?? 0).line });
        added = true;
      }
    }
    if (!added) break;
  }

  return receivers;
}

// --- transaction scopes ---

export interface TransactionScope {
  txParam: string;
  bodyStart: number;
  bodyEnd: number;
  clientName: string;
}

// Find `<resolvedClient>.$transaction(async (tx) => { ...body... })` (and `function (tx)` form).
// The tx param is a transaction client ONLY within [bodyStart, bodyEnd]. Array-form $transaction has
// no callback and is intentionally not a scope (its inner prisma.<model> calls resolve normally).
export function discoverTransactionScopes(maskedText: string, receivers: Map<string, ReceiverEvidence>): TransactionScope[] {
  const scopes: TransactionScope[] = [];
  const re = /([A-Za-z_$][\w$]*)\s*(?:\?\.)?\.?\$transaction\s*\(\s*(?:async\s+)?(?:\(([^)]*)\)|function\s*[A-Za-z_$]*\s*\(([^)]*)\))\s*=>?\s*\{/g;
  // (the regex above also tolerates `async function (tx) {` where there is no `=>`)
  for (const match of maskedText.matchAll(re)) {
    const client = match[1];
    if (!client) continue;
    const clientEvidence = receivers.get(client);
    if (clientEvidence?.kind !== "prisma_client") continue;
    const params = (match[2] ?? match[3] ?? "").trim();
    const txParam = params.split(",")[0]?.trim().replace(/:.*$/, "").trim();
    if (!txParam || !/^[A-Za-z_$][\w$]*$/.test(txParam)) continue;
    // body opening brace is the last char the regex consumed
    const braceIndex = (match.index ?? 0) + match[0].length - 1;
    let depth = 1;
    let i = braceIndex + 1;
    for (; i < maskedText.length; i += 1) {
      const ch = maskedText[i];
      if (ch === "{") depth += 1;
      else if (ch === "}") { depth -= 1; if (depth === 0) break; }
    }
    scopes.push({ txParam, bodyStart: braceIndex + 1, bodyEnd: i, clientName: client });
  }
  return scopes;
}

// --- call-site extraction ---

export type PrismaAbstainReason =
  | "prisma_dynamic_model_accessor"
  | "prisma_unresolved_receiver"
  | "prisma_unknown_operation"
  | "prisma_schema_model_ambiguous"
  | "prisma_raw_query_unmapped"
  | "prisma_transaction_scope_unresolved"
  | "prisma_callsite_adapter_partial";

export interface PrismaCallSiteCandidate {
  fileRef: string;
  decision: "emit" | "abstain";
  receiver: string;
  receiverKind: ReceiverKind | null;
  receiverConfidence: "high" | "medium" | null;
  receiverSource: ReceiverEvidence["source"] | null;
  modelAccessor: string;
  operationMethod: string;
  operationKind: PrismaOperationKind;
  // emit-only resolved schema fields
  modelName?: string;
  tableName?: string;
  schemaName?: string;
  mappedBy?: PrismaSchemaModel["mappedBy"];
  schemaPath?: string;
  abstainReason?: PrismaAbstainReason;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

function txScopeAt(scopes: TransactionScope[], index: number): TransactionScope | null {
  for (const scope of scopes) if (index >= scope.bodyStart && index < scope.bodyEnd) return scope;
  return null;
}

export function detectPrismaCallSitesInSource(input: {
  text: string;
  fileRef: string;
  schemaIndex: PrismaSchemaIndex;
}): PrismaCallSiteCandidate[] {
  const { text, fileRef, schemaIndex } = input;
  const masked = maskStringsAndComments(text);
  const receivers = discoverPrismaReceivers(text);
  const scopes = discoverTransactionScopes(masked, receivers);
  const starts = lineStarts(text);
  const out: PrismaCallSiteCandidate[] = [];

  // Three-segment member call: Receiver(.|?.)Accessor(.|?.)Op( . The negative lookbehind anchors the
  // receiver at the start of the member chain (so `this.prisma.user.find` does NOT capture `prisma`).
  // \s* around each member operator so multiline / semicolon-free chains (a receiver split across lines
  // before each dot) classify correctly. The negative lookbehind keeps the receiver at the chain start.
  const callRe = /(?<![.\w$])([A-Za-z_$][\w$]*)\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)\s*(?:\?\.\s*)?\(/g;
  for (const match of masked.matchAll(callRe)) {
    const [whole, receiver, accessor, op] = match as unknown as [string, string, string, string];
    const index = match.index ?? 0;
    const loc = locAt(starts, index);
    const end = locAt(starts, index + whole.length);
    const base = {
      fileRef, receiver, modelAccessor: accessor, operationMethod: op,
      operationKind: classifyPrismaOperation(op),
      startLine: loc.line, startColumn: loc.column, endLine: end.line, endColumn: end.column,
    };

    // Receiver resolution: a tx param inside its scope, else a file-resolved prisma client.
    const scope = txScopeAt(scopes, index);
    let receiverKind: ReceiverKind | null = null;
    let receiverConfidence: "high" | "medium" | null = null;
    let receiverSource: ReceiverEvidence["source"] | null = null;
    if (scope && receiver === scope.txParam) {
      receiverKind = "transaction_client"; receiverConfidence = "high"; receiverSource = "transaction_callback_param";
    } else {
      const evidence = receivers.get(receiver);
      if (evidence) { receiverKind = evidence.kind; receiverConfidence = evidence.confidence; receiverSource = evidence.source; }
    }

    const accessorInSchema = schemaIndex.resolve(accessor);
    const prismaLike = accessorInSchema.status !== "not_in_schema";

    if (!receiverKind) {
      // Only surface a gap for Prisma-LIKE candidates (accessor is a known model + a known prisma op)
      // to avoid flooding unrelated `.findMany` on arbitrary receivers.
      if (prismaLike && isKnownPrismaOperation(op)) {
        out.push({ ...base, receiverKind: null, receiverConfidence: null, receiverSource: null, decision: "abstain", abstainReason: "prisma_unresolved_receiver" });
      }
      continue;
    }

    const common = { ...base, receiverKind, receiverConfidence, receiverSource };

    if (accessorInSchema.status === "ambiguous") {
      out.push({ ...common, decision: "abstain", abstainReason: "prisma_schema_model_ambiguous" });
      continue;
    }
    if (accessorInSchema.status === "not_in_schema") {
      // Resolved Prisma receiver + a known prisma op but the accessor is not a mapped model: partial
      // (model not in inventoried schema, or a non-model client property). Abstain, do not guess.
      if (isKnownPrismaOperation(op)) out.push({ ...common, decision: "abstain", abstainReason: "prisma_callsite_adapter_partial" });
      continue;
    }
    // accessor resolved to exactly one model target
    if (!isKnownPrismaOperation(op)) {
      out.push({ ...common, decision: "abstain", abstainReason: "prisma_unknown_operation" });
      continue;
    }
    const model = accessorInSchema.model!;
    out.push({
      ...common, decision: "emit",
      modelName: model.modelName, tableName: model.tableName, schemaName: model.schemaName,
      mappedBy: model.mappedBy, schemaPath: model.schemaPath,
    });
  }

  // Dynamic computed model accessors on a resolved receiver: prisma[modelName].findMany() / tx[x]...
  const dynamicRe = /(?<![.\w$])([A-Za-z_$][\w$]*)\s*(?:\?\.)?\[/g;
  for (const match of masked.matchAll(dynamicRe)) {
    const receiver = match[1];
    const index = match.index ?? 0;
    if (!receiver) continue;
    const scope = txScopeAt(scopes, index);
    const resolved = (scope && receiver === scope.txParam) || receivers.get(receiver)?.kind === "prisma_client";
    if (!resolved) continue;
    const loc = locAt(starts, index);
    const end = locAt(starts, index + match[0].length);
    out.push({
      fileRef, receiver,
      receiverKind: scope && receiver === scope.txParam ? "transaction_client" : "prisma_client",
      receiverConfidence: null, receiverSource: null,
      modelAccessor: "", operationMethod: "", operationKind: "unknown",
      decision: "abstain", abstainReason: "prisma_dynamic_model_accessor",
      startLine: loc.line, startColumn: loc.column, endLine: end.line, endColumn: end.column,
    });
  }

  // Raw Prisma SQL on a resolved receiver: prisma.$queryRaw`...` — NOT a model access, abstain.
  const rawRe = /(?<![.\w$])([A-Za-z_$][\w$]*)\s*(?:\?\.)?\.?(\$[A-Za-z]+)\b/g;
  for (const match of masked.matchAll(rawRe)) {
    const receiver = match[1];
    const method = match[2];
    const index = match.index ?? 0;
    if (!receiver || !method || !RAW_METHODS.has(method)) continue;
    if (receivers.get(receiver)?.kind !== "prisma_client" && !(txScopeAt(scopes, index)?.txParam === receiver)) continue;
    const loc = locAt(starts, index);
    const end = locAt(starts, index + match[0].length);
    out.push({
      fileRef, receiver, receiverKind: "prisma_client", receiverConfidence: null, receiverSource: null,
      modelAccessor: "", operationMethod: method, operationKind: "unknown",
      decision: "abstain", abstainReason: "prisma_raw_query_unmapped",
      startLine: loc.line, startColumn: loc.column, endLine: end.line, endColumn: end.column,
    });
  }

  return out.sort((a, b) => a.startLine - b.startLine || a.startColumn - b.startColumn);
}
