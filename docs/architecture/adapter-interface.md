# Adapter Interface

Akasha adapters exist to keep product topology analysis stable while language,
framework, provider, security, test, and flow tooling changes underneath it. The
adapter boundary is the only place stack-specific logic belongs. Everything that
crosses the boundary is a universal Akasha evidence record with an adapter
manifest, exclusion ledger, coverage report, validation report, artifact
manifest, and artifact index.

This is a product architecture layer, not a new evidence slice. Structural
adapters are deterministic by default, source-read-only, and do not run AI.

## Evidence Origin And Context Tier

Adapter evidence carries two independent axes:

- `evidence_origin` is descriptive. It says where the evidence came from:
  `source`, `symbol`, `semantic`, `runtime`, `catalog`, or `derived`.
- `context_tier` is prescriptive. It says how an agent should consume the
  evidence: `default_context`, `review_context`, `on_request_context`,
  `terminal_context`, or `blocked_context`.

Future adapters must not conflate evidence origin with agent consumption tier.
The same origin can be safe for default use in one row and require review in
another row because of fanout, ambiguity, risk, or incomplete support.

Example A:

```json
{
  "evidence_origin": "symbol",
  "context_tier": "default_context"
}
```

This means the evidence comes from symbol-level analysis and is safe for default
agent context.

Example B:

```json
{
  "evidence_origin": "symbol",
  "context_tier": "review_context"
}
```

This means the evidence still comes from symbol-level analysis, but the agent
should verify before relying on it.

## Adapter Kinds

Language adapters read language intelligence inputs such as SCIP, LSP,
typechecker output, compiler APIs, or ASTs. They expose symbols, references,
module edges, call boundaries, and type-backed facts without inventing a custom
parser where a stronger public source exists.

Framework adapters map framework conventions into universal evidence: routes,
server/client boundaries, actions, middleware, configuration, lifecycle hooks,
and framework-owned entrypoints.

Provider adapters map external services and SDK integrations into evidence:
storage, payments, email, messaging, catalog objects, and provider-specific
capabilities. Provider bodies, payloads, literal values, and secrets are never
emitted.

Security adapters describe auth, authorization, policy, data access controls,
middleware, RLS presence, and security topology. They may report the existence,
scope, and provenance of a control, but they must not emit policy bodies,
request bodies, response bodies, secrets, or unredacted literals.

Test adapters describe test surfaces, runner configuration, coverage signals,
fixtures as references, and test-to-artifact relationships. They do not claim
runtime correctness unless backed by explicit test execution evidence.

Flow adapters describe deterministic flow observations such as function-local
source-to-sink edges, state/effect links, exact call boundaries, and degraded or
unsupported regions. They do not claim full dataflow, taint tracking, or runtime
verification unless the manifest declares that capability and the evidence
proves it.

Promotion adapters move reviewed, lower-level evidence into higher-confidence
Akasha artifacts. They record the review or policy path and preserve the
underlying evidence references.

## Public Contract

Every adapter implements:

- `supports(repoFingerprint)`: returns `full`, `partial`, `degraded`, or
  `unsupported`.
- `explainSupport(repoFingerprint)`: returns matched signals, supported stacks,
  limitations, and reason codes.
- `run(input)`: emits an `AdapterResult`.
- `validate(result)`: emits an `AdapterValidationReport`.

Every output includes `schema_version`, `adapter_id`, and `adapter_version`.
Stack-specific configuration belongs in `AdapterManifest` and `AdapterConfig`.
Stack-specific output shapes do not cross the boundary.

## Stack Logic Boundary

Adapters can know about TypeScript, Next.js, Supabase, Stripe, Twilio, Resend,
security topology, tests, and flow engines internally. The rest of Akasha should
only see:

- `AkashaEvidenceRecord`
- `AdapterExclusionRecord`
- `AdapterCoverageReport`
- `AdapterValidationReport`
- `ArtifactManifest`
- `ArtifactIndex`

This prevents a TypeScript- or application-specific shape from becoming a hidden core
contract.

## Forbidden Claims

Adapters are forbidden to claim:

- Full repo coverage when unsupported or degraded regions exist.
- Runtime behavior without runtime evidence.
- Security correctness from structural presence alone.
- Full inter-function dataflow from function-local evidence.
- Taint tracking unless a taint engine produced the evidence.
- Literal values, payload contents, SQL/RLS bodies, request/response bodies, raw
  source, secrets, or absolute local paths.
- Observed status without provenance and evidence references.

Unsupported and degraded context must be emitted as exclusion records and
coverage reason codes, not buried in notes.

## Versioning

`schema_version` identifies the public output contract. Consumers use it to
decide whether a result can be parsed.

`adapter_version` identifies the implementation behavior. Any change that can
alter emitted evidence, exclusion logic, coverage accounting, or support
selection must change the adapter version.

Schema changes are coordinated at the universal Akasha boundary. Adapter
implementation changes are local to the adapter pack as long as the schema
contract still holds.

## MCP And Context Packs

Future MCP/context-pack pipelines consume adapter outputs, not raw stack
internals. A context pack can select evidence by artifact, stack, adapter kind,
coverage tier, reason code, or provenance while preserving redaction and
unsupported-region semantics. MCP tools can provide stronger language or provider
inputs, but the adapter still emits the same universal records.
