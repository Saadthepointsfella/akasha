/** Public engineering intent, not engine authority. This is the advertised and
 * enforced schema source for MCP, CLI JSON, and the browser facade. */
import { isDeepStrictEqual } from "node:util";
export type PublicSchema = {
  type?: string; description?: string; const?: unknown; enum?: unknown[];
  properties?: Record<string, PublicSchema>; required?: string[];
  additionalProperties?: boolean | PublicSchema; items?: PublicSchema;
  oneOf?: PublicSchema[]; anyOf?: PublicSchema[];
  minLength?: number; maxLength?: number; pattern?: string;
  minimum?: number; maximum?: number; minItems?: number; maxItems?: number; uniqueItems?: boolean;
};
export const PUBLIC_CONTRACT_VERSION = "akasha.public_operation.v1";
export class PublicIntentRefusal extends Error {
  /** `diagnostic` is native evidence for the local diagnostic file only, never the public record. */
  constructor(public readonly code: string, public readonly detail: string, public readonly expectedInput?: unknown, public readonly diagnostic?: unknown) {
    super(`${code}: ${detail}`); this.name = "PublicIntentRefusal";
  }
}
const string = (description: string, maxLength = 512): PublicSchema => ({ type: "string", minLength: 1, maxLength, description });
const integer = (description: string, maximum = 64): PublicSchema => ({ type: "integer", minimum: 0, maximum, description });
const literal = (value: string): PublicSchema => ({ type: "string", const: value, description: value });
const object = (properties: Record<string, PublicSchema>, required = Object.keys(properties), description = "Typed public value"): PublicSchema => ({ type: "object", properties, required, additionalProperties: false, description });
const array = (items: PublicSchema, minItems: number, maxItems: number, description: string): PublicSchema => ({ type: "array", items, minItems, maxItems, description });
const union = (oneOf: PublicSchema[], description: string): PublicSchema => ({ oneOf, description });
export const PUBLIC_PATH_SCHEMA: PublicSchema = { ...string("Repository-relative POSIX path; no parent traversal, drive, or absolute path.", 1024), pattern: "^(?!/)(?![A-Za-z]:)(?!.*\\\\)(?!.*(?:^|/)\\.\\.(?:/|$)).+$" };
export const PUBLIC_IDENTIFIER_SCHEMAS = {
  targetRef: { ...string("Repository-scoped resolved target reference."), pattern: "^TARGET-[A-F0-9]{24,64}$" },
  planId: { ...string("Frozen primitive plan ID, never a receipt."), pattern: "^PLAN-[A-F0-9]{24,64}$" },
  patchPlanId: { ...string("Frozen 1–4-step PatchPlan ID."), pattern: "^PATCHPLAN-[A-F0-9]{24,64}$" },
  customOperationId: { ...string("Validated Custom Operation definition identity."), pattern: "^COP-[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" },
  receiptId: { ...string("Execution receipt, not a preview plan."), pattern: "^(?:RECEIPT|PATCHRECEIPT|CUSTOMRECEIPT)-[A-F0-9]{24,64}$" },
  indexId: { ...string("Bound repository index identity."), pattern: "^IDX-[A-F0-9]{24,64}$" },
  renderId: { ...string("Mosaic projection identity."), pattern: "^RENDER-[A-F0-9]{24,64}$" },
} satisfies Record<string, PublicSchema>;
const symbol = object({ kind: literal("SYMBOL"), targetRef: PUBLIC_IDENTIFIER_SCHEMAS.targetRef });
const query = object({ kind: literal("SYMBOL_QUERY"), path: PUBLIC_PATH_SCHEMA, symbolName: string("Exact symbol or qualified symbol name."), line1Based: { ...integer("Optional one-based declaration line", 10_000_000), minimum: 1 } }, ["kind", "path", "symbolName"]);
const file = object({ kind: literal("FILE"), path: PUBLIC_PATH_SCHEMA });
export const PUBLIC_SYMBOL_TARGET_SCHEMA = union([symbol, query], "Resolved symbol, or explicit source query resolved before preview.");
export const PUBLIC_TARGET_SCHEMA = union([file, symbol, query], "Explicit FILE or SYMBOL target; a filename extension is never a symbol name.");
const nullable = (schema: PublicSchema): PublicSchema => union([schema, { const: null }], "Value or explicit null.");
// Existing ChatStructuralSelection envelope; this is not a parallel selection model.
const selection = object({ kind: { type: "string", enum: ["file", "symbol", "other"] },
  path: nullable(PUBLIC_PATH_SCHEMA), displayName: string("Current selection label", 2048),
  canonicalTarget: nullable(object({ path: nullable(PUBLIC_PATH_SCHEMA), canonicalSymbol: string("Exact selected symbol", 2048),
    container: string("Selected container"), symbolId: string("Indexed symbol ID", 2048), fileId: string("Indexed file ID", 2048) }, [])),
});
export const PUBLIC_TARGET_RESOLVE_SCHEMA = union([
  object({ target: PUBLIC_TARGET_SCHEMA }), object({ selection }),
  object({ useSelection: { type: "boolean", const: true } }),
], "Resolve a typed target or reuse the existing embedded-chat selection. Native MCP has no implicit selection.");
export const PUBLIC_CAPABILITIES_SCHEMA = object({target:PUBLIC_TARGET_SCHEMA},[]);
const expression = string("Language expression supplied as engineering adaptation policy, never shell or an execution recipe.", 2048);
const permutation = { ...array(integer("Zero-based original position"), 1, 32, "Permutation of original parameter or argument positions."), uniqueItems: true };
export const PUBLIC_CONTRACT_DELTA_SCHEMA = union([
  object({ kind: literal("INSERT_PARAMETER"), position: integer("Zero-based parameter position"), parameter: object({ name: string("Parameter identifier"), declaration: string("Complete language parameter declaration, e.g. ctx: Context", 2048) }), callerAdaptation: object({ kind: literal("INSERT_ARGUMENT"), position: integer("Zero-based argument position, including explicit receiver where required"), expression }) }),
  object({ kind: literal("REMOVE_PARAMETER"), position: integer("Zero-based parameter position"), callerAdaptation: object({ kind: literal("REMOVE_ARGUMENT"), position: integer("Zero-based argument position"), expectedExpression: expression }, ["kind", "position"]), expectedName: string("Optional preimage name; omitted requires unambiguous bound declaration evidence.") }, ["kind", "position", "callerAdaptation"]),
  object({ kind: literal("REORDER_PARAMETERS"), order: permutation, expectedNames: {...array(string("Original parameter name supplied as engineering preimage",256),1,32,"Original complete parameter order; required by the compiler for repeat-safe reordering."),uniqueItems:true}, callerAdaptation: object({ kind: literal("REORDER_ARGUMENTS"), order: permutation, beforeExpressions: array(expression, 1, 32, "Explicit original caller argument policy.") }, ["kind", "order"]) },["kind","order","callerAdaptation"]),
  object({ kind: literal("CHANGE_PARAMETER_TYPE"), position: integer("Zero-based parameter position"), newType: string("New language type", 2048) }),
  object({ kind: literal("CHANGE_RETURN_TYPE"), newType: string("New language return type", 2048) }),
], "Five bounded Contract deltas; caller adaptation is required only for caller-text changes.");
const roles = array(string("Semantic role label", 128), 2, 2, "Exactly two argument roles in order.");
export const PUBLIC_MIGRATION_SCHEMA = union([
  object({ kind: literal("REORDER_POSITIONAL_2"), oldRoles: roles, newRoles: roles }),
  object({ kind: literal("WRAP_POSITIONAL_2_OBJECT"), oldRoles: roles, properties: array(string("Destination object property name", 128), 2, 2, "Object property for each original argument.") }),
  object({ kind: literal("RECEIVER_TO_ARGUMENT_1"), receiverRole: string("Receiver semantic role", 128), argumentRole: string("Existing argument role", 128), functionName: string("Destination free-function identifier", 128) }),
], "Closed migration family; recipe implementation and state evidence remain server-owned. Insufficient role evidence produces typed clarification.");
export const PUBLIC_OPERATION_INTENT_SCHEMA = union([
  object({ operation: literal("RENAME_SYMBOL"), target: PUBLIC_SYMBOL_TARGET_SCHEMA, newName: string("New language-compatible identifier", 256) }),
  object({ operation: literal("MOVE_SYMBOL_OR_FILE"), target: PUBLIC_TARGET_SCHEMA, destination: PUBLIC_PATH_SCHEMA }),
  object({ operation: literal("CHANGE_CONTRACT_OR_SIGNATURE"), target: PUBLIC_SYMBOL_TARGET_SCHEMA, delta: PUBLIC_CONTRACT_DELTA_SCHEMA }),
  object({ operation: literal("API_CALL_PATTERN_MIGRATION"), target: PUBLIC_SYMBOL_TARGET_SCHEMA, migration: PUBLIC_MIGRATION_SCHEMA }),
], "Core-4 engineering intent; no source lists, identities, recipes, or provider configuration.");
export const PUBLIC_PATCH_INTENT_SCHEMA = object({ intents: array(PUBLIC_OPERATION_INTENT_SCHEMA, 1, 4, "One to four public intents, compiled independently and transacted atomically.") });
export const PUBLIC_CUSTOM_PARAMETER_SCHEMA = { type: "object", description: "Parameter names declared by the selected Custom Operation; each value is tagged and validated against that declaration.", additionalProperties: union([
  ...["STRING", "IDENTIFIER", "ENUM", "LANGUAGE_EXPRESSION", "CONTRACT_PARAMETER_DECLARATION"].map(type => object({ type: literal(type), value: string("Value for the declared parameter", 2048) })),
  object({ type: literal("INTEGER"), value: { type: "integer", description: "Declared integer parameter" } }),
  object({ type: literal("BOOLEAN"), value: { type: "boolean", description: "Declared boolean parameter" } }),
  object({ type: literal("REPOSITORY_RELATIVE_PATH"), value: PUBLIC_PATH_SCHEMA }),
  object({ type: literal("CANONICAL_TARGET"), value: symbol }),
], "One of the nine supported typed parameter values.") } satisfies PublicSchema;

const inspectablePlanId = { ...string("Frozen primitive or composite plan to inspect."), pattern: "^(?:PLAN|PATCHPLAN)-[A-F0-9]{24,64}$" } satisfies PublicSchema;
export const PUBLIC_PLAN_CANDIDATE_LIST_SCHEMA = object({
  planId: inspectablePlanId, role: { type: "string", enum: ["MUST_CHANGE", "DO_NOT_TOUCH", "UNKNOWN", "ANY"] },
  operationState: string("Optional exact frozen operation state; independent of role.", 128),
  cursor: { ...string("Opaque cursor returned for this exact plan/filter.", 128), pattern: "^[a-f0-9]{16}:[0-9]+$" },
  limit: { type: "integer", minimum: 1, maximum: 20 },
}, ["planId"]);
export const PUBLIC_PLAN_CANDIDATE_EXPLAIN_SCHEMA = object({
  planId: inspectablePlanId, candidateId: string("Exact candidate ID returned by this plan; never inferred from name.", 2048),
});

const forbidden = new Set(["rawrecipes", "bytestart", "byteend", "preimage", "replacement", "candidaterows", "mustchange", "donottouch", "unknown", "affectedfiles", "callerlist", "referencelist", "providercontext", "enginecontext", "frozenrecipedefinitions", "validationcommands", "command", "shell", "script", "expectedrepositoryidentity", "intenthash", "intentsha256", "recipes", "providerpositives", "semanticfacts"]);
export function rejectPublicAuthority(value: unknown, location = "$", depth = 0): void {
  if (depth > 32) throw new PublicIntentRefusal("PUBLIC_REQUEST_TOO_DEEP", "Public request exceeds 32 nested levels.");
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) { value.forEach((entry, index) => rejectPublicAuthority(entry, `${location}[${index}]`, depth + 1)); return; }
  for (const [key, child] of Object.entries(value)) {
    if (forbidden.has(key.replace(/[^a-z0-9]/gi, "").toLowerCase())) throw new PublicIntentRefusal("PUBLIC_INTENT_FORBIDDEN_AUTHORITY", `Engine authority is not public intent: ${location}.${key}`);
    rejectPublicAuthority(child, `${location}.${key}`, depth + 1);
  }
}

/** Deliberately small closed JSON-schema vocabulary. Unknown schema keywords are
 * a programmer error, not silently ignored validation. Schemas are data, never
 * evaluated code. The same object is emitted in tools/list and checked here. */
export function schemaErrors(schema: PublicSchema, value: unknown, location = "$"): string[] {
  const vocabulary = new Set(["type", "description", "const", "enum", "properties", "required", "additionalProperties", "items", "oneOf", "anyOf", "minLength", "maxLength", "pattern", "minimum", "maximum", "minItems", "maxItems", "uniqueItems"]);
  for (const key of Object.keys(schema)) if (!vocabulary.has(key)) throw new Error(`PUBLIC_SCHEMA_UNSUPPORTED_KEYWORD:${key}`);
  if (schema.oneOf) {
    const matches = schema.oneOf.filter(candidate => schemaErrors(candidate, value, location).length === 0);
    if (matches.length > 1) return [`${location}: matches more than one declared variant`];
    if (matches.length === 0) return variantErrors(schema.oneOf, value, location);
  }
  if (schema.anyOf && !schema.anyOf.some(candidate => schemaErrors(candidate, value, location).length === 0)) return [`${location}: no declared variant matched`];
  const errors: string[] = [];
  if (schema.const !== undefined && value !== schema.const) errors.push(`${location}: expected ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${location}: value is outside the declared enum`);
  if (schema.type === "object" || !schema.type && (schema.properties || schema.required || schema.additionalProperties !== undefined)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [`${location}: expected object`];
    const row = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!Object.hasOwn(row, key)) errors.push(`${location}.${key}: required`);
    for (const [key, child] of Object.entries(row)) {
      const childSchema = schema.properties && Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
      if (childSchema) errors.push(...schemaErrors(childSchema, child, `${location}.${key}`));
      else if (schema.additionalProperties === false) errors.push(`${location}.${key}: unknown field`);
      else if (typeof schema.additionalProperties === "object") errors.push(...schemaErrors(schema.additionalProperties, child, `${location}.${key}`));
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) return [`${location}: expected array`];
    if (schema.minItems !== undefined && value.length < schema.minItems || schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${location}: array length outside bounds`);
    if (schema.uniqueItems && value.some((item, index) => value.slice(0, index).some(prior => isDeepStrictEqual(prior, item)))) errors.push(`${location}: duplicate array entries`);
    if (schema.items) value.forEach((child, index) => errors.push(...schemaErrors(schema.items!, child, `${location}[${index}]`)));
  } else if (schema.type === "string") {
    if (typeof value !== "string") return [`${location}: expected string`];
    if (schema.minLength !== undefined && value.length < schema.minLength || schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${location}: string length outside bounds`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${location}: invalid format`);
  } else if (schema.type === "integer" || schema.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value) || schema.type === "integer" && !Number.isInteger(value)) return [`${location}: expected ${schema.type}`];
    if (schema.minimum !== undefined && value < schema.minimum || schema.maximum !== undefined && value > schema.maximum) errors.push(`${location}: number outside bounds`);
  } else if (schema.type === "boolean" && typeof value !== "boolean") errors.push(`${location}: expected boolean`);
  return errors;
}
function discriminator(variants: PublicSchema[]): string | undefined {
  const keys = variants.map(variant => Object.entries(variant.properties ?? {}).filter(([, child]) => child.const !== undefined).map(([key]) => key));
  return keys[0]?.find(key => keys.every(row => row.includes(key)));
}
function selectedVariant(variants: PublicSchema[], value: unknown): PublicSchema | undefined {
  const key = discriminator(variants);
  if (!key || !value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return variants.find(variant => variant.properties?.[key]?.const === (value as Record<string, unknown>)[key]);
}
function variantErrors(variants: PublicSchema[], value: unknown, location: string): string[] {
  const key = discriminator(variants);
  if (key && value && typeof value === "object" && !Array.isArray(value)) {
    const allowed = variants.map(variant => JSON.stringify(variant.properties![key]!.const)).join(", ");
    const row = value as Record<string, unknown>;
    if (!Object.hasOwn(row, key)) return [`${location}.${key}: required, one of ${allowed}`];
    const selected = selectedVariant(variants, value);
    return selected ? schemaErrors(selected, value, location) : [`${location}.${key}: expected one of ${allowed}`];
  }
  const ranked = variants.map(variant => schemaErrors(variant, value, location)).sort((left, right) => left.length - right.length);
  return ranked[0]?.length ? ranked[0] : [`${location}: matches no declared variant`];
}
function expectedSchema(schema: PublicSchema, value: unknown): PublicSchema {
  return schema.oneOf ? selectedVariant(schema.oneOf, value) ?? schema : schema;
}
export function assertPublicSchema(schema: PublicSchema, value: unknown): void {
  rejectPublicAuthority(value);
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new PublicIntentRefusal("PUBLIC_INTENT_INVALID", "Public request must be JSON data.");
  if (Buffer.byteLength(encoded, "utf8") > 65_536) throw new PublicIntentRefusal("PUBLIC_REQUEST_TOO_LARGE", "Public request exceeds 64 KiB.");
  const errors = schemaErrors(schema, value);
  if (errors.length) throw new PublicIntentRefusal("PUBLIC_INTENT_INVALID", errors.slice(0, 5).join("; "), expectedSchema(schema, value));
}
export function assertIdentifier(kind: keyof typeof PUBLIC_IDENTIFIER_SCHEMAS, value: unknown): void {
  if (schemaErrors(PUBLIC_IDENTIFIER_SCHEMAS[kind], value).length) throw new PublicIntentRefusal("WRONG_IDENTIFIER_KIND", `Expected ${kind}.`, { required: kind });
}

export const OPERATION_IDENTIFIER_KIND = {
  execute: "planId", "execute-patch": "patchPlanId", "execute-custom": "patchPlanId",
  verify: "receiptId", "verify-patch": "receiptId", "verify-custom": "receiptId",
} as const;
export function assertOperationIdentifier(command: string, id: unknown): void {
  const kind = OPERATION_IDENTIFIER_KIND[command as keyof typeof OPERATION_IDENTIFIER_KIND];
  if (kind) assertIdentifier(kind, id);
}
export function operationIdentifierRequestSchema(command: keyof typeof OPERATION_IDENTIFIER_KIND): PublicSchema {
  const kind = OPERATION_IDENTIFIER_KIND[command];
  return object({ [kind]: PUBLIC_IDENTIFIER_SCHEMAS[kind], ...(command.startsWith("execute") ? { refresh: { type: "boolean" } } : {}) }, [kind]);
}
