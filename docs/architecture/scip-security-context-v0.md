# SCIP Security Context v0

This document defines how SCIP-backed symbol evidence may enrich security
context in Akasha without becoming a security verdict.

SCIP security context consumes the projection defined in
`docs/architecture/scip-adapter-contract-v0.md`. It does not read old
alpha-slice SCIP artifacts as source truth and does not replace the adopted
`akasha.extraction.v1` artifact, shard manifest, or consumer gate.

## Purpose

SCIP can improve security context by locating security and effect candidates at
symbol and occurrence granularity. It can make a file-level security signal more
precise, but it cannot prove security correctness.

Allowed SCIP-backed security statements:

- symbol references security control candidate
- symbol is near privileged client candidate
- symbol participates in sensitive effect candidate
- no mapped security signal found near symbol chain

Forbidden SCIP-backed security statements:

- secure
- vulnerable
- safe
- exploitable
- complete security proof

## Inputs

SCIP security context may consume:

- `scip_source`
- `scip_file_mapping`
- `scip_symbol`
- `scip_occurrence`
- `scip_symbol_edge`
- validated extraction artifact metadata
- validator-derived consumer gate
- accepted security/effect evidence projections when available

It must preserve:

- `source_commit`
- `source_ref`
- `extraction_job_id` when available
- `indexer_name`
- `indexer_version`
- `adapter_version`
- `requiredBanner`
- `canPresentAsCompleteGraph`
- `forbiddenClaims`
- `absence_semantics`
- `projection_not_source_of_truth`

## Output Shape

A future SCIP security context row should use a conservative shape:

```json
{
  "security_context_id": "string",
  "sourceLayer": "scip_security_context_v0",
  "projection_not_source_of_truth": true,
  "akasha_symbol_id": "string",
  "file_id": "string",
  "repo_relative_path": "string",
  "occurrence_ids": ["string"],
  "security_signal_kind": "security_control_candidate | privileged_client_candidate | sensitive_effect_candidate | no_mapped_security_signal_found | unknown",
  "join_status": "exact_symbol_match | file_level_fallback | ambiguous | unmapped",
  "evidenceTier": "accepted_static_index | candidate_static_index",
  "message_code": "string",
  "evidenceRefs": ["string"],
  "requiredBanner": "string",
  "forbiddenClaims": ["string"]
}
```

`file_level_fallback` means a security/effect signal joined only by file, not by
symbol. Consumers must display it as weaker context.

## Universal Security Vocabulary

These concepts are universal and can cross adapter boundaries:

- security control candidate
- auth boundary candidate
- tenant boundary candidate
- privileged client candidate
- webhook control candidate
- cron control candidate
- secret access candidate
- sensitive effect candidate
- external call candidate
- database write candidate
- no mapped security signal found

Universal vocabulary must describe evidence shape, not stack-specific policy
meaning.

## Stack-Specific Detectors

These remain detector-specific:

- Supabase RLS
- service-role clients
- webhook signatures
- HMAC checks
- tenant filters
- cron secrets
- framework middleware
- provider SDK authorization behavior
- database policy interpretation

Stack-specific detectors may emit evidence rows that SCIP security context joins
to symbols. The SCIP adapter itself must not infer provider or framework
security semantics from symbol names alone.

## Join Rules

Preferred joins:

1. exact symbol id to security/effect evidence
2. occurrence range overlap with security/effect evidence
3. same enclosing symbol when available
4. same file fallback

The output must record the join method. Any ambiguous or fallback join must use
`candidate_static_index`.

## Absence Rules

`no_mapped_security_signal_found` means no accepted security/effect evidence was
mapped to the symbol chain by this adapter and its configured inputs.

It does not mean:

- the code has no security behavior
- the code has no effect behavior
- the code is safe
- the security model is complete
- a detector covered every framework or provider feature

## Redaction Rules

Security context must not emit:

- raw source snippets
- secrets
- tokens
- API keys
- request bodies
- response bodies
- SQL bodies
- RLS policy bodies
- local absolute paths
- provider payload literals

## Consumer Requirements

Consumers must show:

- `requiredBanner`
- `forbiddenClaims`
- join status
- evidence tier
- unknowns and unmapped regions
- source commit/ref
- adapter and indexer versions

Consumers must not promote SCIP-backed security context into a security verdict.
