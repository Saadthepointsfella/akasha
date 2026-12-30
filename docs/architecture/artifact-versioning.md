# Artifact Versioning

Akasha artifacts are product contracts. Adapter results, evidence records,
responsibility cards, context packs, topology snapshots, topology deltas,
coverage reports, validation reports, manifests, indexes, and MCP-facing outputs
must remain readable after the system evolves.

Versioning exists so a reader can parse, migrate, preserve, reject, invalidate,
or re-extract an artifact without guessing what produced it or which public shape
it follows.

## Schema Version And Adapter Version

`schema_version` is the consumer parsing contract. It tells a reader which public
output shape it is parsing. A breaking output-shape change requires a new schema
version.

Akasha uses qualified schema tokens such as:

- `adapter_result:v1`
- `evidence_record:v1`
- `responsibility_card:v1`
- `context_pack:v1`
- `topology_snapshot:v1`
- `topology_delta:v1`
- `artifact_manifest:v1`
- `artifact_index:v1`
- `coverage_report:v1`
- `validation_report:v1`

The artifact kind prefix prevents a `v1` context pack from being confused with a
`v1` evidence record. The current policy uses simple `v1`, `v2`, and later
integer steps. Future contracts may adopt finer versions, but this first contract
does not require version-range parsing.

`adapter_version` is producer behavior. Any adapter behavior change that can
alter emitted evidence, exclusions, coverage accounting, support matching,
redaction, or validation behavior requires an adapter version bump. An adapter
can change behavior without changing schema shape, and a schema can change even
if the producer behavior is conceptually the same.

## Version Metadata

Every versioned artifact carries `ArtifactVersionMetadata`:

- `schema_version`
- `producer_id`
- `producer_version`
- `created_at`
- `repo_snapshot_id`
- `commit_sha`
- `working_tree_snapshot_id`
- `input_artifact_refs`
- `vocabulary_version`
- `compatibility_status`

`vocabulary_version` records the universal vocabulary used to produce the
artifact. This matters because responsibility cards, topology UI, context packs,
and MCP outputs all rely on the same vocabulary for node kinds, edge kinds,
effects, providers, security controls, risk tags, verification actions, and
typed abstentions.

For the current pre-stable v1 vocabulary, additive stack-neutral entries can
remain v1-compatible when existing readers can safely preserve or ignore the
new value. A vocabulary addition must bump the vocabulary version, or carry an
explicit compatibility decision, when it changes existing meaning or requires
new reader behavior.

## Commit And Working-Tree Rule

Exactly one of `commit_sha` or `working_tree_snapshot_id` must be present.

Use `commit_sha` when the artifact was produced from a committed repository
snapshot. Use `working_tree_snapshot_id` when local or uncommitted changes were
part of the input.

`working_tree_snapshot_id` is a deterministic local snapshot id, usually derived
from changed-file content hashes or an equivalent stable working-tree
fingerprint. This contract does not implement that hashing algorithm.

Do not allow both fields. Do not allow neither. Otherwise the artifact cannot be
reliably tied to a reproducible input state.

## Compatibility Status

Artifacts carry `compatibility_status` directly so consumers can make a simple
decision without range parsing:

- `compatible`: parse and use as-is.
- `migration_required`: migrate forward before use.
- `reextract_required`: do not migrate; rerun the relevant adapter or extractor.
- `unsupported`: reject the artifact.
- `unknown`: compatibility has not been determined.

A central version compatibility matrix remains the source for computing and
validating that status, but the artifact records the result for straightforward
consumer behavior.

## Evolution Policies

Akasha does not use one global policy for every artifact kind. Evolution is
artifact-specific:

- `parse_as_is`: use the artifact without migration.
- `migrate_forward`: apply a known migration to produce a newer schema.
- `preserve_pinned`: keep readable for audit and history, but do not reinterpret
  it as current truth.
- `invalidate_and_re_extract`: treat as stale and rerun the relevant producer.
- `reject_unsupported`: reject and surface an unsupported-version error.

Evidence records often prefer `preserve_pinned` because audit trails matter.
Responsibility cards may prefer `migrate_forward` for cheap shape-only changes.
Topology snapshots and deltas may prefer `invalidate_and_re_extract` when current
topology is easier to rebuild. Context packs may prefer `reject_unsupported` or
regeneration from source artifacts. Adapter results may use `preserve_pinned` or
re-extraction depending on whether producer behavior changed.

## Artifact Use

Adapter results record producer behavior and schema shape. Evidence records keep
their original provenance and vocabulary version. Responsibility cards and
context packs record the artifact inputs they were built from so stale context
can be rejected or regenerated. Topology snapshots and deltas record the repo
state they summarize. Manifests and indexes record their own schema and the
artifacts they include.

Old runs stay readable through pinned artifacts and explicit compatibility
status. They are not silently reinterpreted as current truth.

MCP-facing outputs and context packs should reject unsupported artifacts safely.
They can ask for migration, regeneration, or manual review, but they should not
hide an unsupported-version decision in prose.

This contract also supports hosted snapshots later. A hosted system can persist
the same metadata, matrix decisions, and repo snapshot identifiers without
changing the artifact contract.
