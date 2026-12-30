# Operations

Akasha supports four operations in TypeScript, Python, and Rust. Each runs only where the repository and its language provider can prove which sites must change.

| Operation | `operation` value | Input fields |
|---|---|---|
| Rename | `RENAME_SYMBOL` | `target`, `newName` |
| Move | `MOVE_SYMBOL_OR_FILE` | `target`, `destination` |
| Change Contract | `CHANGE_CONTRACT_OR_SIGNATURE` | `target`, `delta` |
| Migrate Calls | `API_CALL_PATTERN_MIGRATION` | `target`, `migration` |

Every change follows the same steps:

1. `akasha preview --input <intent.json>` freezes a plan and prints its `planId`. Preview does not change the repository.
2. A person reads the plan and approves that exact `planId`. A preview never authorizes execution.
3. `akasha execute --id <planId>` writes the planned bytes, runs the three independent checks in [SAFETY-MODEL.md](SAFETY-MODEL.md), rolls back on any failure, and prints a `receiptId`.
4. `akasha verify --id <receiptId>` reruns the residue and diagnostics checks on the repository as it is now, and compares each file the receipt changed with what execute wrote.

A plan records candidates, protected sites, unresolved sites, source identity, preimages, deterministic recipes, validation, and hashes. Any required UNKNOWN blocks execution. Some dynamic or incomplete targets refuse. Same-target Rename plus Change Contract remains unsupported in this release candidate when the service cannot prove a safe combined declaration postimage.

### When preview refuses for UNKNOWN sites

Preview refuses with `EXECUTION_REFUSED_UNKNOWN_CANDIDATES` when it cannot prove whether some sites must change. It lists each one: the file, line, column, the line's text, and a `candidateId`. You can decide those sites yourself:

```bash
akasha execute --id <planId> --confirm <candidateId>,<candidateId>:keep
```

- A bare `candidateId` says the site must change. For Rename, Akasha replaces exactly the old name at that line and column with the new name. If the text there is no longer the old name, execute refuses with `CONFIRM_SPAN_TEXT_MISMATCH`. Other operations have no edit to derive and refuse with `CONFIRM_NO_RECIPE_DERIVABLE`.
- `candidateId:keep` says the site stays as it is, for any operation. The residue check records it as `HUMAN_CONFIRMED`.
- An id that is not in the plan refuses with `CONFIRM_CANDIDATE_NOT_IN_PLAN`. An id the plan already decided refuses with `CONFIRM_CANDIDATE_NOT_UNKNOWN`. Sites you leave out stay UNKNOWN, and execute still refuses.

Your choice does not skip anything. Execute still runs all three checks in [SAFETY-MODEL.md](SAFETY-MODEL.md). If you keep a site that really had to change, the edit is rolled back and execute ends in a refusal such as `VERIFY_NEW_DIAGNOSTICS`. The receipt lists each site you confirmed with `confirmedBy: "human"`, the role you chose, and its line and column.

**Hints.** Set `AKASHA_SITE_SCORER` to a Python file with a `score(sites)` function, and each UNKNOWN site in the refusal carries a `suggestion`: `{"type": "choice", "choice": "yes" | "no", "confidence": 0..1, "probabilities": {"yes": p, "no": 1 - p}, "scorer": "<name>"}`, the scorer's answer to "Must this site change?". Each site the scorer receives has `candidateId`, `path`, `line`, `column`, `spelling`, `reason`, `lineText`, a few lines of `context`, `operation`, and `oldName`/`newName` for Rename. A hint is only shown to you. It never changes a site's role, the plan, or whether execute may run. Without a scorer, `suggestion` is `null`. A scorer that raises, runs longer than `AKASHA_SITE_SCORER_TIMEOUT_SECONDS` (default 60), or returns a malformed answer also gives `null`, with the reason in `suggestionDiagnostic` and `siteScorer.diagnostics`; preview itself still succeeds.

A `target` is one of three shapes:

- `{"kind": "SYMBOL_QUERY", "path": "<file>", "symbolName": "<name>", "line1Based": <line>}` names a declaration. `line1Based` is optional and picks one declaration when a name has several.
- `{"kind": "SYMBOL", "targetRef": "TARGET-..."}` reuses a target from `akasha resolve-target`.
- `{"kind": "FILE", "path": "<file>"}` moves a whole file. Only Move accepts it.

When preview refuses an input, the message names the field to fix, and `--json` adds `expectedInput` with the accepted shape. `akasha preview --help` lists the flags.

### Before you preview

- **Rust.** Analysis runs the repository's build scripts and macros, so it needs your consent once per repository state: `akasha init . --trust-rust-project-load`, or `akasha authorize-rust-project-load .` followed by `akasha scan . --force`. A new commit or checkout needs consent again. Run `cargo fetch` first; validation runs `cargo check --offline`, so missing dependencies refuse the plan. If rust-analyzer never gives a usable answer for the target, preview refuses with `RUST_ANALYZER_NOT_READY`; check that `cargo metadata --format-version 1` and `rust-analyzer --version` succeed in the repository, then preview again. The local diagnostic named by `diagnosticRef` holds rust-analyzer's own output.
- **Methods.** `symbolName` is the bare method name, for example `charge`, with `line1Based` on its declaration when the name is not unique. `Type.method` and `Type::method` are not accepted for Rust.
- **Move.** A Move takes the declaration's whole file. When the file declares other top-level symbols, Move refuses rather than splitting it.
- **Reordering arguments.** `REORDER_PARAMETERS` needs `delta.callerAdaptation` with `kind: "REORDER_ARGUMENTS"`, `order`, and the old call-site text in `beforeExpressions`. Declaration names are not call-site values, so preview asks for them.

## Worked examples on the demo repository

These examples run against the packaged demo. Start it, then work in the demo repository:

```sh
akasha demo start --no-open
cd ~/.akasha/demo/akasha-v1-demo
```

Run the four operation examples in order on one demo. Each touches different files. `akasha demo reset all` restores the demo at any time. `examples/akasha-v1-demo/demo-manifest.json` lists the same intents for Python and Rust under `publicIntents`.

The test `scripts/operations-doc-examples-v1-test.mjs` runs these examples and writes the output below. To regenerate it after a change, build the CLI and run the test with `--write`.

<!-- BEGIN GENERATED: scripts/operations-doc-examples-v1-test.mjs --write -->

### Rename a method (`RENAME_SYMBOL`)

Rename `PaymentProcessor.process` to `execute`. The interface method, both implementations, and the two calls in `checkout.ts` change. `ImagePipeline.process` in `lookalike.ts` does not.

Save this as `~/.akasha/demo/rename.json`, next to the repository:

```json
{
  "operation": "RENAME_SYMBOL",
  "target": {
    "kind": "SYMBOL_QUERY",
    "path": "typescript/rename/payment.ts",
    "symbolName": "PaymentProcessor.process"
  },
  "newName": "execute"
}
```

Preview it. Preview writes the plan under `~/.akasha` and does not change the repository.

```sh
akasha preview --input ../rename.json --json
```

Key fields of the output:

```json
{
  "status": "READY",
  "operation": "RENAME_SYMBOL",
  "planId": "<planId>",
  "semanticClosure": "UNIVERSE_RECONCILED_COMPLETE",
  "summary": {
    "mustChange": 5,
    "doNotTouch": 2,
    "unknown": 0,
    "affectedFiles": 2,
    "rawRecipes": 5
  },
  "affectedFiles": [
    "typescript/rename/checkout.ts",
    "typescript/rename/payment.ts"
  ]
}
```

Check the plan. Then apply it with the `planId` that preview printed:

```sh
akasha execute --id <planId> --json
```

```json
{
  "status": "VERIFIED",
  "receiptId": "<receiptId>",
  "filesModified": [
    "typescript/rename/checkout.ts",
    "typescript/rename/payment.ts"
  ],
  "filesCreated": [],
  "filesDeleted": [],
  "filesRelocated": [],
  "validation": "PASS"
}
```

Check the receipt with the `receiptId` that execute printed:

```sh
akasha verify --id <receiptId> --json
```

```json
{
  "status": "VERIFIED",
  "receiptId": "<receiptId>",
  "receiptShaValid": true
}
```

The edited lines, from `git diff -U0`:

```diff
+++ b/typescript/rename/checkout.ts
-export const firstReceipt = primary.process("p-100");
-export const secondReceipt = backup.process("p-200");
+export const firstReceipt = primary.execute("p-100");
+export const secondReceipt = backup.execute("p-200");
+++ b/typescript/rename/payment.ts
-  process(paymentId: string): string;
+  execute(paymentId: string): string;
-  process(paymentId: string): string { return `card:${paymentId}`; }
+  execute(paymentId: string): string { return `card:${paymentId}`; }
-  process(paymentId: string): string { return `bank:${paymentId}`; }
+  execute(paymentId: string): string { return `bank:${paymentId}`; }
```

### Move a symbol to another file (`MOVE_SYMBOL_OR_FILE`)

Move `AuditService` from `legacy_service.ts` to `audit_service.ts`. Imports and the re-export follow it. An import of a different `legacy_service` stays.

Save this as `~/.akasha/demo/move.json`, next to the repository:

```json
{
  "operation": "MOVE_SYMBOL_OR_FILE",
  "target": {
    "kind": "SYMBOL_QUERY",
    "path": "typescript/move/legacy_service.ts",
    "symbolName": "AuditService"
  },
  "destination": "typescript/move/audit_service.ts"
}
```

Preview it. Preview writes the plan under `~/.akasha` and does not change the repository.

```sh
akasha preview --input ../move.json --json
```

Key fields of the output:

```json
{
  "status": "READY",
  "operation": "MOVE_SYMBOL_OR_FILE",
  "planId": "<planId>",
  "semanticClosure": "UNIVERSE_RECONCILED_COMPLETE",
  "summary": {
    "mustChange": 5,
    "doNotTouch": 1,
    "unknown": 0,
    "affectedFiles": 4,
    "rawRecipes": 2
  },
  "affectedFiles": [
    "typescript/move/audit_service.ts",
    "typescript/move/consumer.ts",
    "typescript/move/legacy_service.ts",
    "typescript/move/reexport.ts"
  ]
}
```

Check the plan. Then apply it with the `planId` that preview printed:

```sh
akasha execute --id <planId> --json
```

```json
{
  "status": "VERIFIED",
  "receiptId": "<receiptId>",
  "filesModified": [
    "typescript/move/consumer.ts",
    "typescript/move/reexport.ts"
  ],
  "filesCreated": [],
  "filesDeleted": [],
  "filesRelocated": [
    {
      "destinationPath": "typescript/move/audit_service.ts",
      "sourcePath": "typescript/move/legacy_service.ts"
    }
  ],
  "validation": "PASS"
}
```

Check the receipt with the `receiptId` that execute printed:

```sh
akasha verify --id <receiptId> --json
```

```json
{
  "status": "VERIFIED",
  "receiptId": "<receiptId>",
  "receiptShaValid": true
}
```

The edited lines, from `git diff -U0`:

```diff
+++ b/typescript/move/consumer.ts
-import { AuditService } from "./legacy_service";
+import { AuditService } from "./audit_service";
+++ b/typescript/move/reexport.ts
-export { AuditService } from "./legacy_service";
+export { AuditService } from "./audit_service";
```

### Add a parameter (`CHANGE_CONTRACT_OR_SIGNATURE`)

Insert `ctx: RequestContext` as the first parameter of `PaymentGateway.charge`, and `ctx` as the first argument at each call. `UnrelatedCounter.charge` does not change. The other delta kinds are `REMOVE_PARAMETER`, `REORDER_PARAMETERS`, `CHANGE_PARAMETER_TYPE`, and `CHANGE_RETURN_TYPE`.

Save this as `~/.akasha/demo/contract.json`, next to the repository:

```json
{
  "operation": "CHANGE_CONTRACT_OR_SIGNATURE",
  "target": {
    "kind": "SYMBOL_QUERY",
    "path": "typescript/contract/gateway.ts",
    "symbolName": "PaymentGateway.charge"
  },
  "delta": {
    "kind": "INSERT_PARAMETER",
    "position": 0,
    "parameter": {
      "name": "ctx",
      "declaration": "ctx: RequestContext"
    },
    "callerAdaptation": {
      "kind": "INSERT_ARGUMENT",
      "position": 0,
      "expression": "ctx"
    }
  }
}
```

Preview it. Preview writes the plan under `~/.akasha` and does not change the repository.

```sh
akasha preview --input ../contract.json --json
```

Key fields of the output:

```json
{
  "status": "READY",
  "operation": "CHANGE_CONTRACT_OR_SIGNATURE",
  "planId": "<planId>",
  "semanticClosure": "UNIVERSE_RECONCILED_COMPLETE",
  "summary": {
    "mustChange": 6,
    "doNotTouch": 1,
    "unknown": 0,
    "affectedFiles": 3,
    "rawRecipes": 6
  },
  "affectedFiles": [
    "typescript/contract/callers.ts",
    "typescript/contract/gateway.ts",
    "typescript/contract/implementations.ts"
  ]
}
```

Check the plan. Then apply it with the `planId` that preview printed:

```sh
akasha execute --id <planId> --json
```

```json
{
  "status": "VERIFIED",
  "receiptId": "<receiptId>",
  "filesModified": [
    "typescript/contract/callers.ts",
    "typescript/contract/gateway.ts",
    "typescript/contract/implementations.ts"
  ],
  "filesCreated": [],
  "filesDeleted": [],
  "filesRelocated": [],
  "validation": "PASS"
}
```

Check the receipt with the `receiptId` that execute printed:

```sh
akasha verify --id <receiptId> --json
```

```json
{
  "status": "VERIFIED",
  "receiptId": "<receiptId>",
  "receiptShaValid": true
}
```

The edited lines, from `git diff -U0`:

```diff
+++ b/typescript/contract/callers.ts
-export function chargePrimary(gateway: PaymentGateway): string { return gateway.charge(payment); }
-export const stripeCharge = new StripeGateway().charge(payment);
-export const backupCharge = new BackupGateway().charge(payment);
+export function chargePrimary(gateway: PaymentGateway): string { return gateway.charge(ctx, payment); }
+export const stripeCharge = new StripeGateway().charge(ctx, payment);
+export const backupCharge = new BackupGateway().charge(ctx, payment);
+++ b/typescript/contract/gateway.ts
-  charge(payment: Payment): string;
+  charge(ctx: RequestContext, payment: Payment): string;
+++ b/typescript/contract/implementations.ts
-  charge(payment: Payment): string { return `stripe:${payment.id}`; }
+  charge(ctx: RequestContext, payment: Payment): string { return `stripe:${payment.id}`; }
-  charge(payment: Payment): string { return `backup:${payment.id}`; }
+  charge(ctx: RequestContext, payment: Payment): string { return `backup:${payment.id}`; }
```

### Migrate a call pattern (`API_CALL_PATTERN_MIGRATION`)

Swap the two arguments of every `emit(eventName, payload)` call. A call that already uses the new order and `logger.emit` stay unchanged. The other migration kinds are `WRAP_POSITIONAL_2_OBJECT` and `RECEIVER_TO_ARGUMENT_1`.

Save this as `~/.akasha/demo/migrate.json`, next to the repository:

```json
{
  "operation": "API_CALL_PATTERN_MIGRATION",
  "target": {
    "kind": "SYMBOL_QUERY",
    "path": "typescript/events.ts",
    "symbolName": "emit",
    "line1Based": 2
  },
  "migration": {
    "kind": "REORDER_POSITIONAL_2",
    "oldRoles": [
      "eventName",
      "payload"
    ],
    "newRoles": [
      "payload",
      "eventName"
    ]
  }
}
```

Preview it. Preview writes the plan under `~/.akasha` and does not change the repository.

```sh
akasha preview --input ../migrate.json --json
```

Key fields of the output:

```json
{
  "status": "READY",
  "operation": "API_CALL_PATTERN_MIGRATION",
  "planId": "<planId>",
  "semanticClosure": "UNIVERSE_RECONCILED_COMPLETE",
  "summary": {
    "mustChange": 4,
    "doNotTouch": 2,
    "unknown": 0,
    "affectedFiles": 1,
    "rawRecipes": 2
  },
  "affectedFiles": [
    "typescript/events.ts"
  ]
}
```

Check the plan. Then apply it with the `planId` that preview printed:

```sh
akasha execute --id <planId> --json
```

```json
{
  "status": "VERIFIED",
  "receiptId": "<receiptId>",
  "filesModified": [
    "typescript/events.ts"
  ],
  "filesCreated": [],
  "filesDeleted": [],
  "filesRelocated": [],
  "validation": "PASS"
}
```

Check the receipt with the `receiptId` that execute printed:

```sh
akasha verify --id <receiptId> --json
```

```json
{
  "status": "VERIFIED",
  "receiptId": "<receiptId>",
  "receiptShaValid": true
}
```

The edited lines, from `git diff -U0`:

```diff
+++ b/typescript/events.ts
-  emit(eventName, payload);
-  emit(eventName, payload);
+  emit(payload, eventName);
+  emit(payload, eventName);
```

### Run a saved Custom Operation

`akasha demo start` saves the demo's `normalize-event-dispatch-v3` operation. It applies the Migrate Calls change to `emit` in TypeScript, Python, and Rust as one plan. This example touches the same files as the Migrate Calls example, so reset the demo first:

```sh
akasha demo reset all
cd ~/.akasha/demo/akasha-v1-demo
```

The reset recreates the repository directory, so `cd` into it again.

A Custom Operation takes resolved targets, not file queries. Resolve each target. For TypeScript, save this as `~/.akasha/demo/target.json`:

```json
{
  "target": {
    "kind": "SYMBOL_QUERY",
    "path": "typescript/events.ts",
    "symbolName": "emit",
    "line1Based": 2
  }
}
```

```sh
akasha resolve-target --input ../target.json --json
```

```json
{
  "status": "TARGET_RESOLVED",
  "targetRef": "<targetRef>",
  "target": {
    "kind": "SYMBOL",
    "targetRef": "<targetRef>"
  }
}
```

Repeat for the Python and Rust targets from the `publicIntents.f2` entries in `demo-manifest.json`. Put the three `targetRef` values in `~/.akasha/demo/params.json`:

```json
{
  "typescriptTarget": {
    "type": "CANONICAL_TARGET",
    "value": {
      "kind": "SYMBOL",
      "targetRef": "<targetRef of typescript/events.ts>"
    }
  },
  "pythonTarget": {
    "type": "CANONICAL_TARGET",
    "value": {
      "kind": "SYMBOL",
      "targetRef": "<targetRef of python/events.py>"
    }
  },
  "rustTarget": {
    "type": "CANONICAL_TARGET",
    "value": {
      "kind": "SYMBOL",
      "targetRef": "<targetRef of rust/events.rs>"
    }
  }
}
```

Preview, execute, and verify:

```sh
akasha custom preview normalize-event-dispatch-v3 --params ../params.json --json
```

```json
{
  "aggregateStatus": "READY",
  "patchPlanId": "<patchPlanId>",
  "steps": [
    {
      "language": "typescript",
      "operation": "API_CALL_PATTERN_MIGRATION"
    },
    {
      "language": "python",
      "operation": "API_CALL_PATTERN_MIGRATION"
    },
    {
      "language": "rust",
      "operation": "API_CALL_PATTERN_MIGRATION"
    }
  ],
  "summary": {
    "mustChange": 13,
    "doNotTouch": 5,
    "unknown": 0,
    "alreadyCompliant": 7,
    "affectedFiles": 3,
    "rawRecipes": 6
  }
}
```

```sh
akasha custom execute <patchPlanId> --json
```

```json
{
  "status": "VERIFIED",
  "receiptId": "<receiptId>",
  "filesModified": [
    "python/events.py",
    "rust/events.rs",
    "typescript/events.ts"
  ],
  "validation": "PASS"
}
```

```sh
akasha custom verify <receiptId> --json
```

```json
{
  "status": "VERIFIED",
  "receiptId": "<receiptId>",
  "receiptShaValid": true
}
```

The edited lines, from `git diff -U0`:

```diff
+++ b/python/events.py
-    emit(event_name, payload)
-    emit(event_name, payload)
+    emit(payload, event_name)
+    emit(payload, event_name)
+++ b/rust/events.rs
-    emit(event_name, payload);
-    alias::emit(event_name, payload);
+    emit(payload, event_name);
+    alias::emit(payload, event_name);
+++ b/typescript/events.ts
-  emit(eventName, payload);
-  emit(eventName, payload);
+  emit(payload, eventName);
+  emit(payload, eventName);
```

<!-- END GENERATED -->

## Frozen plan evidence (RC.5)

`akasha_list_plan_candidates` and `akasha_explain_plan_candidate` inspect a saved
plan without changing its execution state. The corresponding CLI verbs are
`list-plan-candidates` and `explain-plan-candidate`; pass the same request JSON
with `--input request.json --json`. Browser facade routes are
`POST /api/operations/list-plan-candidates` and
`POST /api/operations/explain-plan-candidate`, using the existing `{payload: ...}`
request envelope.

List input: `{planId, role?, operationState?, cursor?, limit?}`. `planId` is an
actual `PLAN-...` or `PATCHPLAN-...` from preview. `role` is `ANY` (default),
`MUST_CHANGE`, `DO_NOT_TOUCH`, or `UNKNOWN`. Pages default to 20 and never exceed
20. A cursor belongs to that exact plan and filter. Explain input:
`{planId, candidateId}`. Neither response exposes execution recipes.

Candidate role is membership/protection authority; operation state is separate.
For example a `MUST_CHANGE` family member may be `ALREADY_COMPLIANT` and require
no text edit. `alreadyCompliant` overlaps the membership counts: it is not a
fourth disjoint role. Generic same-name lookups cannot override frozen roles.

Locations use `path`, `line1Based`, `column1Based`, explicit Unicode-codepoint
columns, UTF-8 encoding, and a source SHA. They are frozen before execution, not
relocated by reading edited source. Missing coordinate authority is explicitly
reported, never guessed. Evidence lists carry `shown` and `total`. A candidate
shared by Custom Operation steps retains each step's role and state.

The plan's `summary` is authoritative across previews, response diet, and card
models. Membership, already-compliant, semantic-no-text, raw recipes, path
actions, relocations, creates/deletes, and validation steps stay distinct.
`affectedFiles` in this summary counts unique recipe/action paths, including both
ends of a relocation. Absent historical measurements are `null`, not zero.
## RC.5 public binding and identifier boundary (source checkpoint)

The native MCP process advertises all public and retrieval tools before an index
exists. `akasha_init` accepts `repoPath` to bind an existing repository. Subsequent
calls consult that repository's current index; reindexing does not require an MCP
reconnect. A repository switch clears the prior fallback run root. Embedded chat
remains root-bound and cannot rebind. Invalid init inputs cannot change binding.

`akasha_resolve_target` accepts the closed FILE / SYMBOL / SYMBOL_QUERY forms, or
the existing embedded selection. Native MCP cannot invent a UI selection or chat
thread; cancellation without embedded context explicitly refuses.

Execute tools take `planId` for a primitive or `patchPlanId` for PatchPlan/Custom.
Verify tools take `receiptId`. CLI/browser adapters map their transport identifier
to that same runtime contract. Wrong-kind IDs fail before repository inspection,
process spawn, or lifecycle emission. A missing/invalid receipt lookup does not
replace the existing plan card. Plan and receipt event identity fields are
separate; a receipt ID is never copied into planId.

This checkpoint does not yet claim all public preview inputs use the new compiler.
The Rename/Contract compiler foundation is tested separately; Move/F2 policy and
the complete MCP/CLI/browser mutation integration remain release gates.
