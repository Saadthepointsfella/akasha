# Repository-defined structural operations

Custom Operations let an agent name and save a repository-specific workflow made from one to four of Akasha's built-in structural primitives. A definition is declarative data: it identifies canonical targets, typed parameters, Core-4 steps, and explicit step dependencies. It never contains edits, affected-file lists, shell commands, validation commands, or raw-byte recipes.

Akasha still derives the candidate universe, raw patch recipes, validation plan, and dependency classification independently when the operation is previewed. If any required candidate or dependency remains `UNKNOWN`, the complete operation is refused before mutation. Execution applies all steps in one PatchPlan transaction and exact rollback covers every language in that transaction.

## Supported cells

The four operations are `RENAME_SYMBOL`, `MOVE_SYMBOL_OR_FILE`, `CHANGE_CONTRACT_OR_SIGNATURE`, and `API_CALL_PATTERN_MIGRATION`. Each can be used with `typescript`, `python`, or `rust` when that repository's capability probe reports it available. A Custom Operation does not add a fifth transformation engine and is not an arbitrary codemod facility.

Definitions are bounded to four steps, 16 parameters, 32 values per enum, and 65,536 serialized bytes. Parameter types are `STRING`, `IDENTIFIER`, `INTEGER`, `ENUM`, `BOOLEAN`, `REPOSITORY_RELATIVE_PATH`, `CANONICAL_TARGET`, `LANGUAGE_EXPRESSION`, and `CONTRACT_PARAMETER_DECLARATION`. Templates may use only typed `PARAM_REF` and `LITERAL` nodes; free-form string interpolation is rejected.

## Agent authoring flow

1. Query the repository index and resolve each canonical target.
2. Check the Core-4 capability matrix for every language/operation pair.
3. For public F2 composition, draft an `akasha.custom_operation.v2` definition using the [bounded V2 contract](CUSTOM-F2-PUBLIC-V2.md). V1 remains historical/internal compatibility; broader public composition parity is not established by the F2 checkpoint.
4. Validate and preview it.
5. Explain the derived candidate counts, affected paths, validation, dependencies, and any refusal.
6. Save only with the user's chosen storage scope.
7. Execute only after a separate explicit call, then verify the receipt.

Repository-owned definitions in `.akasha/operations/*.json` are discovered and validated during `akasha init`. They are untrusted input and cannot expand filesystem, MCP, process, or validation permissions.

## Storage and identity

Local storage is the default and lives under Akasha's external per-repository state directory. It writes nothing to the target checkout. Repository storage writes `.akasha/operations/<name>.json` and therefore requires `--repository --approve-repository-write`. Definition hashes include a stable repository ID and canonical-root fingerprint, never a developer-machine absolute path. Runtime locators and the creation timestamp are outside the semantic hash preimage.

## CLI

```text
akasha custom list --repo <repo> --json
akasha custom show <name-or-id> --repo <repo> --json
akasha custom validate <definition.json> --repo <repo> --json
akasha custom preview <definition-or-name> --repo <repo> --params <json-or-file> --json
akasha custom save <definition.json> --repo <repo> [--repository --approve-repository-write] --json
akasha custom execute <patch-plan-id> --repo <repo> --json
akasha custom verify <receipt-id> --repo <repo> --json
akasha custom delete <name-or-id> --repo <repo> [--approve-repository-write] --json
```

Preview is non-mutating. Execute uses the normal repository lock, raw/path preflight, validation router, and rollback owner. A second preview after a successful operation reports a no-op when all participants are already compliant.

## MCP tools

Agents receive the same service through `akasha_list_custom_operations`, `akasha_get_custom_operation`, `akasha_validate_custom_operation`, `akasha_preview_custom_operation`, `akasha_save_custom_operation`, `akasha_execute_custom_operation`, `akasha_verify_custom_operation`, and `akasha_delete_custom_operation`. Mutation annotations are present on save/execute/delete; repository writes still require explicit approval in the request.

## Mixed-language example

The current [demo definition](../examples/akasha-v1-demo/custom-operations/normalize-event-dispatch-v3.json) composes one public F2 step per language. The agent supplies canonical target references and the two-role migration decision. Akasha derives candidates and state evidence, validates the three languages, and executes one PatchPlan transaction. Expected counts are QA outputs, never planning input. The old V1 demo definition is retained under `historical/f2-v1/` as an erratum, not current execution authority.

## Security and limits

- Definitions are strict, size-bounded, repository-bound, and hash-stamped.
- Paths must be repository-relative and cannot traverse outside the checkout.
- Raw recipes, byte coordinates, candidate/site lists, validators, shell commands, and scripts are forbidden at every nesting level.
- Repository definitions cannot authorize their own execution or storage.
- `UNKNOWN` is never converted to `DO_NOT_TOUCH`; one unknown blocks the whole operation.
- Sequential steps are accepted only when the shared PatchPlan compiler can prove their dependency. A declared `dependsOn` edge is not proof by itself.

Custom Operations are macros over bounded, independently verified primitives. The agent still owns the repository-specific conceptual choice, and dynamic language behavior or missing toolchains can still force a refusal.
