# Agent Context Vocabulary

Akasha's vocabulary is designed for editing context. It gives an AI coding
agent compact, structured facts before it changes code: ownership, nearby
dependencies, effects, security controls, tests, risks, verification actions,
and explicit unknowns.

The vocabulary is intentionally not a stack ontology. It is a safe context
language that adapters, responsibility cards, task context packs, topology UI,
and MCP tools can all share.

## Responsibility Cards

Responsibility cards should use structured node, edge, effect, provider,
security, risk, and verification fields instead of vague prose.

Portable examples:

- Language symbols become `function`, `module`, `class`, or `component` nodes.
- An HTTP handler in any framework becomes a `route` or `api_endpoint` node.
- Module dependencies become `imports`, `exports`, `references`, and `calls`
  edges.
- Middleware or guards become `middleware` nodes and, where supported,
  `security_control` nodes.
- Database models, tables, or collections become `schema` or `table` nodes.
- Database reads and mutations become `effect` nodes with `db_read` or
  `db_write`.
- Payment operations become `provider_call` nodes with `provider_kind:
  payments` and `effect` nodes with `effect_kind: payment_action`.
- Email and SMS operations become provider calls with `provider_kind: email` or
  `sms` and effects with `email_send` or `sms_send`.
- Authorization checks become `security_control` nodes with
  `security_control_kind: authorization`.
- Tenant checks become `security_control_kind: tenant_isolation`.
- Tests become `test` nodes connected with `tested_by` or `covers`.

These examples are category mappings. They do not define framework, ORM,
payment-provider, email-provider, or application-specific contracts.

## Context Packs

Task context packs use `ContextTier` to decide what the agent sees by default:

- `default_context`: safe, high-signal context to include immediately.
- `review_context`: relevant context the agent should verify before relying on.
- `on_request_context`: available detail that should be fetched only when useful.
- `terminal_context`: terminal evidence or leaf context that can answer a
  focused question.
- `blocked_context`: context blocked by unsupported regions, redaction, stale
  artifacts, or insufficient provenance.

`EvidenceOrigin` remains separate. A symbol-derived record can be
`default_context` when low-risk and well-grounded, or `review_context` when high
fanout, ambiguous, or sensitive.

EvidenceOrigin and ContextTier are independent axes.

```json
{
  "evidence_origin": "symbol",
  "context_tier": "default_context"
}
```

This means symbol-derived evidence safe for default context.

```json
{
  "evidence_origin": "symbol",
  "context_tier": "review_context"
}
```

This means symbol-derived evidence that still needs review before relying on it.

## Risks And Verification

Risk tags help an agent decide what edits are dangerous. A public endpoint with a
database write can carry `public_surface`, `db_write`, and possibly
`auth_sensitive` or `tenant_sensitive`. A payment provider call can carry
`money_sensitive`, `external_side_effect`, and `idempotency_sensitive`. An email
or SMS operation can carry `email_or_sms_side_effect`.

Verification actions turn those risks into plans:

- Public auth-sensitive handlers suggest `verify_auth_boundary`.
- Tenant-sensitive paths suggest `verify_tenant_boundary`.
- Payment actions suggest `verify_payment_side_effect` and
  `verify_idempotency`.
- Email or SMS effects suggest `verify_email_or_sms_side_effect`.
- Schema changes suggest `verify_schema_migration`.
- Unknown terminals suggest `manual_review_unknown_terminal`.

Structured actions let `get_verification_plan` produce stable MCP output without
inventing prose for every stack.

## Unknowns And Abstention

Unknowns are surfaced as first-class records, not hidden in summaries.
Unsupported or degraded regions become `unknown_terminal` nodes, `blocked_context`
or `review_context` entries, and typed abstention reason codes.

Use wording like "no mapped auth signal found" when the system lacks a mapped
signal. Do not say "auth is missing" unless evidence proves absence.

Typed abstention protects agents from over-editing around gaps such as dynamic
imports, runtime-generated routes, unsupported language regions, unsupported
provider regions, stale artifacts, fanout limits, cycle limits, and redacted
sensitive values.

## MCP Use

MCP tools can consume the same primitives later:

- Responsibility card lookup by node id, risk tag, or cluster.
- Task context packs filtered by context tier.
- Nearby security/effect/test surfaces for a proposed edit.
- Verification plans using `VerificationActionKind`.
- Unknown terminal lookup using abstention reason codes.

MCP outputs should preserve structured fields. They should not collapse risk,
effect, security, provenance, and unknowns into vague prose.

## Forbidden Claims

Context packs and MCP tools must not imply full codebase understanding, perfect
dataflow, vulnerability detection, security proof, runtime truth, or complete
test coverage proof. If an adapter cannot support a region, the context should
say so with `unsupported_region`, `unknown_terminal`, and the relevant
abstention reason.

Examples must remain portable across stacks. If a concrete implementation is
mentioned elsewhere, it should map back to the same universal values as
equivalent implementations in other languages, frameworks, providers, and test
systems.
