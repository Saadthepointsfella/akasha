# Universal Vocabulary

Akasha's universal vocabulary is the stable language shared by adapters,
evidence records, responsibility cards, context packs, validation, topology UI,
and MCP outputs. It exists so an AI coding agent can answer, before editing:
what is this thing, what owns it, what touches it, what can it break, what
security/effect/test surfaces are nearby, what should be verified, and what is
still unknown.

The vocabulary is stack-neutral. Language, framework, provider, security, test,
and flow adapters can use stack-specific inputs internally, but Akasha core
receives only these universal terms. No framework, vendor, service, ORM, or
application-specific concept becomes a core contract.

## Node Kinds

`AkashaNodeKind` names the durable things Akasha can place in a topology:
`file`, `module`, `function`, `method`, `constructor`, `class`, `interface`,
`type_alias`, `type_parameter`, `enum`, `variable`, `constant`, `property`, `component`,
`route`, `api_endpoint`, `server_action`, `middleware`, `schema`, `table`,
`rpc`, `effect`, `provider_call`, `security_control`, `auth_boundary`,
`tenant_boundary`, `payment_surface`, `webhook_surface`, `test`, `fixture`,
`config`, `environment_variable`, `call_boundary`, `flow_source`, `flow_sink`,
`responsibility_cluster`, and `unknown_terminal`.

Generalized mappings:

- Language symbols map to nodes such as `function`, `method`,
  `constructor`, `class`, `interface`, `type_alias`, `type_parameter`,
  `enum`, `variable`, `constant`, `property`, `module`, or `component`.
- An HTTP handler in any framework maps to a `route` or `api_endpoint` node.
- Middleware or guards map to `middleware` nodes and, when supported,
  `security_control` nodes.
- Database models, tables, or collections map to `schema` or `table` nodes.
- Unsupported or degraded terminals map to `unknown_terminal` nodes.

General language-symbol node kinds are stack-neutral. A variable binding in one
language, a constant binding in another, an object property, an interface-like
type shape, a type alias-like declaration, a generic type parameter, and an
enum-like declaration should map to the corresponding universal value when
deterministic evidence supports that claim. `type_parameter` is stack-neutral:
it represents a named generic/type parameter in a typed language, not a
TypeScript-specific construct. `unknown_terminal` is reserved for ambiguous,
unsupported, or source-system-specific forms; it must not hide common portable
code concepts.

Language-symbol evidence may expose sanitized deterministic symbol identity
metadata such as `symbol_display_name`, `normalized_symbol_name`,
`declaration_kind`, `source_file_ref`, `containing_file_ref`, and
`symbol_identity_basis`. These names are allowed only when they are carried by
the deterministic symbol artifact itself. They are not raw source snippets and
must not include literal values, payloads, query bodies, policy bodies, secrets,
or host-absolute paths.

Export metadata is stricter. `export_status: exported` is allowed only when the
accepted symbol artifact contains deterministic export proof. If export proof is
not present, adapters must emit `export_status: unknown`; they must not infer
export status from framework conventions, route file names, or later consumer
needs. Entrypoint readiness must distinguish `export_proven` from
`convention_only_name_proven`.

Framework entrypoint evidence belongs to a framework layer such as 8A. 6A may
make an HTTP-method-shaped symbol visible, but it does not infer routes,
frameworks, auth, effects, tests, ownership, or flow.

## Vocabulary Versioning

`VOCABULARY_VERSION` remains `v1` for this pre-stable vocabulary. Additive,
stack-neutral node kinds such as `type_parameter` are v1-compatible while the
external vocabulary contract is still in its first compatibility window and old
readers can preserve or ignore unknown node kinds through normal evidence
record handling. A future stable external contract should bump the vocabulary
version when a vocabulary addition changes consumer interpretation or requires
new reader behavior.

`effect` is a node kind. It represents an observed or inferred side effect.
`provider_call` is a node kind. It represents an interaction with an external or
internal provider. `payment_surface` and `webhook_surface` are derived surface
nodes or classifications, not provider-specific implementations.

## Edge Kinds

`StructuralEdgeKind` describes broadly universal graph relationships:
`contains`, `exports`, `imports`, `calls`, `references`, `reads`, `writes`,
`validates`, `depends_on`, `tested_by`, `covers`, `flows_to`,
`arg_maps_to_param`, `return_maps_to_assignment`, `belongs_to_cluster`,
`blocked_by_unknown`, and `degraded_by`.

Structural adapters should emit these only when backed by deterministic
language, framework, ownership/reference, test, or flow evidence. Module
dependencies map to `imports`, `exports`, `references`, and `calls`. Universal
8B v0 may emit direct mapped imports, exports, references, and deterministic
code/file/module ownership, but direct reference evidence is not recursive
blast-radius proof. No mapped reference signal is not a no-references claim, and
ownership does not mean product, business-domain, or team ownership. A test that
exercises a public handler maps to a `test` node connected by `tested_by` or
`covers`. Universal 8D v0 may use generic basename colocation as an inspection
hint, but colocation alone cannot emit `tested_by` or `covers`. No mapped test
signal is not a no-tests claim.

`SemanticEdgeKind` describes interpreted relationships:
`handles`, `triggers`, `emits`, `uses_provider`, `creates_provider_object`,
`updates_provider_object`, `uses_security_control`, `checks_auth`,
`checks_tenant`, `has_policy`, `has_middleware`, `has_effect`, and
`classified_as_surface`.

Semantic edges still require provenance. They may be emitted by deterministic
adapters or derived from provider, effect, and security classifications. Do not
turn action effects into structural edge names; use effect nodes with
`EffectKind` instead.

## Effects

`EffectKind` classifies `effect` nodes: `db_read`, `db_write`, `network_call`,
`payment_action`, `email_send`, `sms_send`, `file_write`, `cache_read`,
`cache_write`, `queue_enqueue`, `background_job`, `webhook_receive`,
`webhook_send`, `analytics_emit`, and `unknown_effect`.

Generalized mappings:

- A database read through any query layer maps to `effect_kind: db_read`.
- A database mutation through any ORM, query builder, driver, or database maps
  to `effect_kind: db_write`.
- A payment operation through any payment provider maps to an `effect` with
  `effect_kind: payment_action`.
- Email and SMS operations map to `email_send` and `sms_send` regardless of
  provider.
- `file_write` requires persisted-output evidence such as storage upload,
  filesystem write, or explicit file save/export/write operation. Document or
  PDF generation alone is not `file_write`, but document generation is not a
  category-level denylist; a row with a proven sink maps to the sink's
  `EffectKind`.
- For v0, prefer effect nodes over action-specific edge names.

Effect classification follows operation-entails-effect. A mapper must not emit
an `EffectKind` from purpose/category labels, package imports, feature names, or
possible downstream consequences. If an operation proves some effect occurred
but the kind is not classifiable, use `unknown_effect`. If the operation itself
does not prove an effect occurred, emit diagnostic-only evidence instead.

## Providers

`ProviderKind` classifies `provider_call` nodes: `database`, `auth`,
`payments`, `email`, `sms`, `storage`, `cache`, `queue`, `analytics`, `search`,
`ai`, and `unknown_provider`.

Provider kind is not a node kind. It is a property on `provider_call`. A payment
operation maps to a `provider_call` with `provider_kind: payments` and an
`effect` with `effect_kind: payment_action`. An email operation maps to
`provider_kind: email` and `effect_kind: email_send`. Provider names stay behind
adapters.

## Security Controls

`SecurityControlKind` classifies `security_control` nodes: `authentication`,
`authorization`, `tenant_isolation`, `policy`, `middleware_guard`,
`webhook_signature`, `csrf_protection`, `rate_limit`, `input_validation`,
`secret_access`, `audit_log`, and `unknown_security_control`.

Edges describe relationships; control kinds classify nodes. A handler
`uses_security_control` security control X, and X has
`security_control_kind: authorization`. A signed inbound event receiver maps to
a `webhook_surface` plus a `webhook_signature` security control when evidence
supports it. Tenant checks map to `tenant_isolation`, not to a vendor-specific
policy name.

`authentication` means inbound/current-request identity verification. Outbound
provider authorization material, such as bearer headers, provider API keys, or
service credentials used by the code to call another system, is not an inbound
authentication control. If direction cannot be proven from accepted evidence,
the row remains diagnostic-only instead of emitting `checks_auth`.

`secret_access` means a protective secret or internal-token check. Reading,
referencing, or using a secret-bearing credential is safety-relevant usage, not
the control itself, unless the evidence proves check, verify, compare, enforce,
or gate semantics.

## Clusters And Surfaces

`ClusterKind` keeps responsibility cluster behavior portable:
`domain_cluster`, `infrastructure_cluster`, `integration_cluster`,
`security_cluster`, `data_cluster`, `test_cluster`, `cross_cutting_cluster`,
and `unknown_cluster`.

Project-specific cluster labels are allowed outside the vocabulary, but persisted
cluster proposals must choose from this closed set.

`SurfaceKind` is an optional classification, not a framework-specific route
type: `public_route_surface`, `api_surface`, `payment_surface`,
`webhook_surface`, `auth_surface`, `tenant_surface`, `admin_surface`,
`background_job_surface`, and `unknown_surface`.

## Evidence, Context, Claims, Provenance

`EvidenceOrigin` is descriptive: `source`, `symbol`, `semantic`, `runtime`,
`catalog`, or `derived`. It says where evidence came from.

`ContextTier` is prescriptive: `default_context`, `review_context`,
`on_request_context`, `terminal_context`, or `blocked_context`. It says how an
agent should consume the evidence.

These axes are independent. `evidence_origin: symbol` with
`context_tier: default_context` means symbol-derived evidence safe for default
context. `evidence_origin: symbol` with `context_tier: review_context` means
symbol-derived evidence that still needs review before relying on it.

`ClaimStatus` is `observed`, `inferred`, or `unknown`. Unknowns are first-class;
prefer explicit unknown records over vague prose.

`ProvenanceKind` is `deterministic_direct`, `deterministic_inferred`,
`ai_proposed_then_supported`, `ai_unverified_review_only`, or
`unknown_terminal`. Structural adapters must not use AI to create symbols,
edges, flows, security controls, or proof tiers. AI provenance is reserved for
future reviewed labels, summaries, cluster proposals, and ambiguous link ranking.

## Risk And Verification

`RiskTag` makes responsibility cards useful to agents: `auth_sensitive`,
`tenant_sensitive`, `money_sensitive`, `webhook_sensitive`,
`external_side_effect`, `db_write`, `schema_contract`, `public_surface`,
`background_job`, `email_or_sms_side_effect`, `rate_limit_sensitive`,
`idempotency_sensitive`, `secret_sensitive`, `migration_sensitive`, `test_gap`,
`unsupported_region`, `high_fanout`, and `ambiguous_boundary`.

`VerificationActionKind` powers structured verification plans:
`run_typecheck`, `run_unit_tests`, `run_integration_tests`, `run_e2e_tests`,
`inspect_policy`, `verify_auth_boundary`, `verify_tenant_boundary`,
`verify_idempotency`, `verify_webhook_signature`,
`verify_payment_side_effect`, `verify_email_or_sms_side_effect`,
`verify_schema_migration`, and `manual_review_unknown_terminal`.

Verification actions are not freeform prose. A context pack can emit
`money_sensitive` plus `verify_payment_side_effect` without naming any payment
provider.

## Typed Abstention

`AbstentionReasonCode` records explicit unknowns and degraded regions:
`no_mapped_symbol_signal_found`, `no_mapped_test_signal_found`,
`no_mapped_security_signal_found`, `dynamic_import_boundary`,
`runtime_generated_route`, `unsupported_language_region`,
`unsupported_framework_region`, `unsupported_provider_region`,
`adapter_degraded`, `artifact_stale`, `fanout_limit_reached`,
`cycle_limit_reached`, `redacted_sensitive_value`, and
`insufficient_provenance`.

Typed abstention must not turn unknown into absence. Say "no mapped auth signal
found", not "auth is missing", unless evidence truly proves absence.

## Artifact Kinds

`ArtifactKind` identifies Akasha outputs: `evidence_record`,
`responsibility_card`, `context_pack`, `topology_snapshot`, `adapter_result`,
`coverage_report`, `validation_report`, `artifact_manifest`, and
`artifact_index`.

## Forbidden Claims

The vocabulary must not imply full codebase understanding, perfect dataflow,
vulnerability detection, security proof, runtime truth, or complete test
coverage proof. Adapter outputs must not include raw source, secrets, literals,
absolute host paths, payloads, query/policy bodies, request bodies, or response
bodies.
