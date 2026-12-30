# Rust semantic provider priority

Akasha treats the repository-pinned `rust-analyzer` process and Cargo project
model as the primary authority for Rust symbol identity, definitions,
references, implementations, rename locations, crate ownership, project
coverage, and macro/generated-source ownership.

The native product surface is `akasha.rust_semantic_provider.v0`, implemented
by `scripts/rust_native_semantic_provider_v0.py`. Its operations are:

- `resolve_symbol`
- `definition`
- `find_references`
- `find_implementations`
- `prepare_rename`
- `rename_locations`
- `crate_ownership`
- `project_coverage`
- `macro_source_ownership`

The provider is deterministic and read-only. It makes no model calls and does
not apply a `WorkspaceEdit`. `scripts/build_rust_verified_closure_v0.py` is a
separate projection that combines these observations into a verified-change
closure with explicit `mustChange`, `doNotTouch`, and `unknown` rows.

Existing SCIP Rust artifacts remain supported as
`SCIP_SECONDARY_INDEXED_EVIDENCE`. They may supply fast navigation or historical
index evidence, but they may not override native symbol identity, manufacture
closure membership, or convert an unknown ownership mapping into an observed
source edit.

## Ownership vocabulary

Every location crossing a macro/generated boundary must be classified as one
of:

- `SOURCE_OWNED_STATIC`
- `DECL_MACRO_SOURCE_MAPPED`
- `PROC_MACRO_SOURCE_MAPPED`
- `GENERATED_OWNED`
- `GENERATED_UNOWNED`
- `EXPANSION_ONLY`
- `CFG_UNRESOLVED`
- `EXTERNAL_CRATE`
- `UNKNOWN_SOURCE_MAPPING`

Only source-owned states may enter `mustChange`. All other states remain
first-class unknowns or protected evidence; they are never silently dropped.
