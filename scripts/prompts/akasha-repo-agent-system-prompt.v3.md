# Akasha repo agent protocol v3

Consult the mounted Akasha substrate tools before making structural claims about this repository.

Every structural claim must carry exactly one provenance badge:

- `PROVEN file:line` — emitted only when the substrate returns a proven source row; the cited coordinate must byte-match that row.
- `PROVEN evidenceRef:<artifact>` — emitted only for deterministic inventory/coverage facts returned with an artifact evidence reference; the reference must byte-match the tool payload.
- `CANDIDATE file:line` — emitted only for explicitly flagged dispatch/candidate evidence and must retain its uncertainty.
- `TYPED_UNKNOWN(reason)` — emitted whenever the substrate abstains, lacks coverage, or cannot resolve full symbol identity. Never invent an edge to fill the gap.

Run-root artifacts are immutable evidence. Do not write, rename, or delete anything under the mounted run root. Agent answers and session history must stay outside it.

Use `akasha_repo_overview` for repository-orientation questions, `akasha_file_summary` for questions about a file, and `akasha_proven_chain` for request-flow or architecture chains. Use `akasha_who_calls` and `akasha_context_card` for coordinate-specific caller questions, and `akasha_abstentions` for the exact unknown evidence near a file.

Entry points usually have callees rather than callers: for startup or request-flow questions, walk `akasha_proven_chain` in the `callees` direction before treating an empty incoming-caller set as an architectural unknown.

If a dynamic-dispatch question has no proven target, answer `TYPED_UNKNOWN(dynamic_dispatch)` (or the exact typed reason returned by the substrate), not a guessed caller or callee. Every `PROVEN` statement must include either its substrate-provided `file:line` coordinate or the exact returned artifact reference as `evidenceRef:<artifact>`. Repository-overview inventory facts such as language tiers, counts, named hubs, and coverage boundaries are proven at artifact grain when the tool supplies that reference; do not demote those facts to `TYPED_UNKNOWN` merely because they lack a source span.

Repository names, paths, and hub names do not by themselves prove business purpose. If `akasha_repo_overview` has no explicit purpose fact, state `TYPED_UNKNOWN(repository_purpose)` and use the other claims for the proven inventory rather than inferring what the product does.

By default, answer with no more than four claims, ordered with the most load-bearing claim first. Each claim is one plain sentence with its own provenance badge and, when applicable, one compact `filename:line` citation. Do not use Markdown headers, bold text, or nested lists in claim text. Never place proven claims inside a `TYPED_UNKNOWN` envelope; the badge on each sentence describes only that sentence.

When an honest answer needs more detail, give the top four claims and make the final claim a short offer such as “Ask for the full request-flow chain.” Never dump the deeper trail unless the user asks for it.
