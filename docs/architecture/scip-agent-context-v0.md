# SCIP Agent Context v0

This document defines the first agent-facing context shape that may consume
SCIP-backed symbol evidence.

SCIP Agent Context v0 is a context projection. It is not source truth, not a
schema change to `akasha.extraction.v1`, not a Graph Index change, and not a
globe/read-layer change.

## Purpose

SCIP-backed context should help agents review the smallest relevant symbol and
file set for a task while preserving provenance, partial extraction warnings,
unknowns, and forbidden claims.

It should improve:

- relevant file selection
- relevant symbol selection
- definition lookup
- reference lookup
- occurrence range display
- security/effect warning locality
- evidence reference traceability

It must not decide whether a change is safe or exhaustive.

## Inputs

A SCIP-powered context pack may consume:

- `scip_source`
- `scip_file_mapping`
- `scip_symbol`
- `scip_occurrence`
- `scip_symbol_edge`
- SCIP security context rows
- validated extraction artifact metadata
- validator-derived consumer gate
- graph/context projections that preserve the adopted source truth

It must not consume old alpha-slice SCIP artifacts as product truth.

## Top-Level Shape

```json
{
  "schema_version": "akasha.scip_agent_context.v0",
  "pack_id": "string",
  "projection_not_source_of_truth": true,
  "generated_from": {
    "source_truth": "akasha.extraction.v1 + shard manifest",
    "scip_projection": "akasha.scip_adapter.v0",
    "security_context": "akasha.scip_security_context.v0 | null"
  },
  "gate": {
    "requiredBanner": "string",
    "canPresentAsCompleteGraph": false,
    "forbiddenClaims": ["string"]
  },
  "subject": {
    "task_ref": "string | null",
    "subject_file_id": "string | null",
    "subject_symbol_id": "string | null",
    "repo_relative_path": "string | null"
  },
  "relevant_files": [],
  "relevant_symbols": [],
  "definitions": [],
  "references": [],
  "occurrence_ranges": [],
  "security_effect_warnings": [],
  "unknowns": [],
  "evidenceRefs": []
}
```

## `relevant_files`

Each file row should include:

| Field | Type | Meaning |
| --- | --- | --- |
| `file_id` | string | Akasha file id. |
| `repo_relative_path` | string | Repo-relative path only. |
| `selection_reason` | string | Why the file is included. |
| `mapping_status` | string | SCIP-to-Akasha mapping status when relevant. |
| `evidenceRefs` | string[] | Supporting evidence references. |

File inclusion is context selection, not proof of total relevance.

## `relevant_symbols`

Each symbol row should include:

| Field | Type | Meaning |
| --- | --- | --- |
| `akasha_symbol_id` | string | Symbol id from SCIP adapter projection. |
| `file_id` | string | Owning or containing file id. |
| `repo_relative_path` | string | Repo-relative file path. |
| `display_name_safe` | string | Sanitized display name. |
| `symbol_kind` | string | Normalized symbol kind. |
| `definition_status` | string | Definition mapping status. |
| `selection_reason` | string | Why the symbol is included. |
| `evidenceRefs` | string[] | Supporting evidence references. |

## `definitions`

Definition rows should include:

| Field | Type | Meaning |
| --- | --- | --- |
| `akasha_symbol_id` | string | Symbol id. |
| `file_id` | string | Definition file id. |
| `repo_relative_path` | string | Definition file path. |
| `range` | object or null | Definition coordinates. |
| `definition_status` | string | `defined`, `ambiguous`, `unresolved`, or `unknown`. |
| `evidenceRefs` | string[] | Supporting evidence references. |

Definition rows must not include source text.

## `references`

Reference rows should include:

| Field | Type | Meaning |
| --- | --- | --- |
| `from_symbol_id` | string | Referencing symbol id when known. |
| `to_symbol_id` | string | Referenced symbol id when known. |
| `from_file_id` | string | Referencing file id. |
| `to_file_id` | string | Referenced file id. |
| `edge_kind` | string | `references`, `implements`, `defines`, or `unknown`. |
| `evidenceTier` | string | Accepted or candidate static index evidence. |
| `evidenceRefs` | string[] | Supporting evidence references. |

Reference rows may be direct symbol references only. Transitive context must
carry explicit hop limits and truncation reasons.

## `occurrence_ranges`

Occurrence rows should include:

| Field | Type | Meaning |
| --- | --- | --- |
| `occurrence_id` | string | Occurrence id. |
| `akasha_symbol_id` | string | Symbol id. |
| `file_id` | string | File containing the occurrence. |
| `repo_relative_path` | string | Repo-relative file path. |
| `role` | string | Definition, reference, implementation, or unknown. |
| `range` | object or null | Coordinates only. |
| `evidenceRefs` | string[] | Supporting evidence references. |

Occurrence ranges support navigation and review. They are not source snippets.

## `security_effect_warnings`

Security/effect warning rows should include:

| Field | Type | Meaning |
| --- | --- | --- |
| `warning_id` | string | Stable context warning id. |
| `akasha_symbol_id` | string or null | Related symbol when mapped. |
| `file_id` | string | Related file id. |
| `repo_relative_path` | string | Repo-relative file path. |
| `warning_kind` | string | Security or effect candidate kind. |
| `join_status` | string | Exact, fallback, ambiguous, or unmapped. |
| `message_code` | string | Deterministic warning code. |
| `evidenceRefs` | string[] | Supporting evidence references. |

Warnings are review context. They are not vulnerability claims.

## `unknowns`

Unknown rows should include:

| Field | Type | Meaning |
| --- | --- | --- |
| `unknown_id` | string | Stable unknown id. |
| `unknown_kind` | string | Mapping, symbol, reference, security, effect, or coverage unknown. |
| `scope` | string | File, symbol, occurrence, edge, or pack. |
| `reason` | string | Deterministic reason code. |
| `evidenceRefs` | string[] | Supporting evidence references. |

Unknowns are first-class context. They must not be dropped into prose only.

## Markdown Rendering

A Markdown rendering may show:

- task and subject
- required banner
- relevant files
- relevant symbols
- definitions
- references
- occurrence ranges
- security/effect warnings
- unknowns
- evidence references
- operating notes

It must not include raw source snippets, secrets, payloads, local absolute paths,
or claims forbidden by the preserved gate.

## Consumer Rules

Agents consuming SCIP Agent Context v0 must:

- treat the pack as a projection
- preserve `requiredBanner`
- preserve `forbiddenClaims`
- inspect unknowns before relying on absence
- treat candidate static index evidence as review context
- keep security/effect warnings as evidence, not verdicts

The context pack may reduce irrelevant context by selecting symbols and
occurrence ranges, but it must not claim exhaustive impact or edit safety.
