# TypeScript Language Adapter Step 2E

Step 2E completes the current TypeScript-owned callable seam by adding alpha-slice-9A function-local flow and alpha-slice-10A exact call boundaries behind the existing TypeScriptLanguageAdapter wrapper.

This step combines 9A and 10A because the safe callable pattern was already proven on 6A, 8B, and 8C: inert script imports, guarded CLI execution, explicit adapter invocation, and a zero-delta comparator gate. The algorithms remain in the existing scripts.

## What Changed

- `scripts/v2-alpha-slice-9a.ts` now exports `runAlphaSlice9A`.
- `scripts/v2-alpha-slice-10a.ts` now exports `runAlphaSlice10A`.
- Both scripts preserve their existing CLI behavior through direct-execution guards.
- `TypescriptLanguageAdapter.run(input)` can explicitly invoke `6a`, `8b`, `8c`, `9a`, and `10a` through `slice_scope`.
- Importing the scripts or adapter module does not execute extraction or write artifacts.
- Real artifact writers keep truthful timing metadata such as `generated_at`; zero-delta ignores timing-only drift in comparator-side normalized JSON content hashes.

The adapter still delegates to existing artifact-producing behavior. It does not emit adapter-native universal evidence rows yet.

## Scope

The active TypeScriptLanguageAdapter scope is now:

- alpha-slice-6A: symbol substrate
- alpha-slice-8B: reference ownership
- alpha-slice-8C: call edges
- alpha-slice-9A: function-local flow
- alpha-slice-10A: exact call boundaries

This closes the TypeScript adapter callable scope for the current v2 substrate.

## CLI Preservation

The existing 9A and 10A CLI commands still invoke the same script behavior. The only structural change is replacing unconditional top-level execution with guarded direct execution and exported callables.

The adapter calls 9A or 10A only when `run(input)` includes the corresponding `slice_scope` value. It does not register itself as the active extraction path.

## Zero-Delta Gate

Step 2E is accepted only if the baseline comparator reports:

- `zero_delta: true`
- zero failures
- zero changed dimensions
- all nine accepted v2 baseline directories present
- 10B excluded

The gate protects artifact names, evidence counts, exclusion reason counts, validation statuses, leak counters, write integrity counters, schema metadata, provenance, origin, context tier, and semantic artifact content. Timing-only fields are normalized by the comparator, including when they appear inside JSON artifact files. Step 2E does not preserve stale `generated_at` values in generated artifacts.

## Outside This Step

Step 2E does not move framework, provider, security, or test logic. It does not implement adapter-native universal evidence emission, responsibility cards, context packs, MCP, registry activation, database storage, or any AI behavior.

## Next Step

The next phase should begin framework/provider adapterization or a closing audit for the completed TypeScriptLanguageAdapter callable scope, depending on whether the team wants a formal acceptance gate before extracting non-language seams.
