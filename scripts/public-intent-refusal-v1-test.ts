import assert from "node:assert/strict";
import { test } from "node:test";
import { assertPublicSchema, PUBLIC_OPERATION_INTENT_SCHEMA, PublicIntentRefusal } from "./lib/public-operation-schema-v1";
import { publicErrorRecord } from "./lib/public-error-boundary-v1";

function refusal(value: unknown): PublicIntentRefusal {
  try { assertPublicSchema(PUBLIC_OPERATION_INTENT_SCHEMA, value); } catch (error) { if (error instanceof PublicIntentRefusal) return error; throw error; }
  assert.fail("expected a refusal");
}

test("a missing operation lists the accepted operations", () => {
  assert.match(refusal({ newName: "execute" }).detail, /^\$\.operation: required, one of "RENAME_SYMBOL", "MOVE_SYMBOL_OR_FILE"/);
});

test("the old engine rename shape names the target kind and the unknown field", () => {
  const error = refusal({ operation: "RENAME_SYMBOL", target: { canonicalSymbol: "A.b", path: "a.ts", container: "A" }, newName: "c", oldName: "b" });
  assert.equal(error.detail, `$.target.kind: required, one of "SYMBOL", "SYMBOL_QUERY"; $.oldName: unknown field`);
});

test("expectedInput is the selected variant with named target variants", () => {
  const record = publicErrorRecord(refusal({ operation: "RENAME_SYMBOL", target: { path: "a.ts" }, newName: "c" }), { AKASHA_STATE_ROOT: "\0" }) as any;
  assert.equal(record.expectedInput.properties.operation.const, "RENAME_SYMBOL");
  const kinds = record.expectedInput.properties.target.oneOf.map((variant: any) => variant.properties.kind.const);
  assert.deepEqual(kinds, ["SYMBOL", "SYMBOL_QUERY"]);
  assert.ok(record.expectedInput.properties.target.oneOf[1].properties.symbolName.description);
});
