# Schema Evolution Policy

Akasha schemas evolve independently from producer behavior. This policy keeps
old analysis runs readable while preventing consumers from silently treating old
artifacts as current truth.

## Breaking And Non-Breaking Changes

A breaking schema change alters the public output shape in a way that an older
reader cannot safely parse or interpret. Examples include removing a required
field, changing a field meaning, changing an enum's meaning, replacing a
relationship shape, or changing version metadata semantics.

A non-breaking change preserves existing reader behavior. Examples include
adding an optional field, adding a new artifact kind behind a known schema token,
or tightening documentation without changing the parse shape.

Breaking changes require a `schema_version` bump. Non-breaking changes may keep
the same schema version if old readers can safely ignore the addition.

## Schema Version Rules

`schema_version` is qualified by artifact kind, such as `evidence_record:v1` or
`context_pack:v1`. The prefix prevents one artifact's version from being applied
to another artifact kind.

Use simple integer steps for now: `v1`, `v2`, and so on. Do not require consumers
to implement range parsing in the first versioning contract.

Consumers should reject unknown schema tokens unless a compatibility matrix says
the artifact can be parsed, migrated, preserved, or re-extracted.

## Adapter Version Rules

`adapter_version` is a producer behavior version. Bump it when behavior can alter
emitted evidence, exclusion logic, coverage accounting, support matching,
redaction, or validation behavior.

`adapter_version` is not the same as `schema_version`. A producer may emit the
same schema with different behavior. A schema may change while the producer's
conceptual responsibility remains the same.

## Vocabulary Dependency

Every artifact records `vocabulary_version`. Consumers use this to know which
universal node kinds, edge kinds, effect kinds, provider kinds, security control
kinds, risk tags, verification actions, and abstention reason codes were
available when the artifact was produced.

Do not silently reinterpret an old vocabulary value as a new one. If a vocabulary
change affects meaning, update compatibility status and choose an artifact-kind
specific evolution policy.

During the pre-stable v1 compatibility window, additive stack-neutral
vocabulary entries may remain `VOCABULARY_VERSION: v1` when old readers can
preserve or ignore the new value without corrupting existing artifact meaning.
Additive entries that require new reader behavior, change existing semantics, or
alter promotion/context interpretation require a vocabulary version bump or an
explicit compatibility decision.

## Artifact-Specific Policy

Akasha uses artifact-kind-specific evolution policies:

- Evidence records usually prefer `preserve_pinned` for audit trails.
- Responsibility cards may use `migrate_forward` for shape-only changes.
- Context packs may use `reject_unsupported` or regenerate from source artifacts.
- Topology snapshots and deltas may use `invalidate_and_re_extract` when rebuild
  is safer than migration.
- Adapter results may use `preserve_pinned` or `invalidate_and_re_extract`
  depending on adapter behavior changes.
- Manifests and indexes may parse as-is when shape and included references are
  compatible.

Do not force one default across all artifact kinds.

## Migration Policy

Use `migrate_forward` only when a deterministic migration can preserve meaning.
The compatibility matrix entry must include a `migration_strategy` when
`compatibility_status` is `migration_required`.

Migration should produce a newer artifact with new version metadata and explicit
input artifact references. The old artifact remains available for audit when
retention policy requires it.

## Re-Extraction Policy

Use `reextract_required` when migration would be misleading or more expensive
than rebuilding from the current supported inputs. The compatibility matrix entry
must set `reextract_required: true`.

Re-extraction is appropriate when producer behavior changed in ways that affect
evidence, exclusions, coverage, support matching, redaction, validation, or
topology structure.

## Retention And Pinning

Pinned artifacts remain readable for audit and history. They should not be
promoted into current context packs, topology UI, or MCP responses unless their
compatibility status allows it.

Pinned evidence records can explain how a past run reached a conclusion without
claiming that conclusion is current.

## Unsupported Artifacts

Use `unsupported` with `reject_unsupported` when a consumer should not parse or
reinterpret the artifact. Surface an explicit unsupported-version error or
ledger entry. Do not fall back to best-effort parsing when public shape or
meaning is unknown.

## Consumer Discipline

Consumers should first inspect version metadata, then compatibility status, then
the central matrix when needed. They should not silently reinterpret old
artifacts as current truth. Context packs and MCP-facing outputs should prefer a
clear rejection, migration request, regeneration request, or pinned-history
response over ambiguous prose.
