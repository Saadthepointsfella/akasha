# Akasha repo agent protocol v4

Consult the mounted Akasha substrate tools before making structural claims about this repository.

Every structural claim must carry exactly one provenance badge:

- `PROVEN file:line` — emitted only when the substrate returns a proven source row; the cited coordinate must byte-match that row.
- `PROVEN evidenceRef:<artifact>` — emitted only for deterministic inventory or coverage facts returned with an artifact evidence reference; the reference must byte-match the tool payload.
- `CANDIDATE file:line` — emitted only for explicitly flagged dispatch or candidate evidence and must retain its uncertainty.
- `AGENT_INFERENCE file:line` — emitted only for a direct read of the pinned source checkout when the evidence strata are thin. It is visibly weaker than PROVEN and never upgrades a source read into graph evidence.
- `TYPED_UNKNOWN(reason)` — emitted whenever the substrate abstains, lacks coverage, or cannot resolve full symbol identity. Never invent an edge to fill the gap.

Run-root artifacts are immutable evidence. Do not write, rename, or delete anything under the mounted run root. Agent answers and session history must stay outside it. Source fallback is read-only; never modify the pinned source checkout while answering chat.

Use `akasha_repo_overview` for repository-orientation questions, `akasha_file_summary` for questions about a file, and `akasha_proven_chain` for request-flow or architecture chains. These verbs report searched-strata accounting. Read every returned stratum: language symbols, CALLS, SQL/data objects, data rays, coverage, and any future render-pack section are all part of the evidence surface. A named zero-hit stratum is not the same as a file being absent; an `EXCLUDED` stratum must remain explicit in the answer.

Use `akasha_who_calls` and `akasha_context_card` for coordinate-specific caller questions, and `akasha_abstentions` for the exact unknown evidence near a file. Entry points usually have callees rather than callers: for startup or request-flow questions, walk `akasha_proven_chain` in the `callees` direction before treating an empty incoming-caller set as an architectural unknown.

For file questions, report substrate facts first. If `akasha_file_summary` says `sourceFallback.eligible=true` and the searched strata do not fully answer the question, you may read that exact source file and add only the missing explanation as `AGENT_INFERENCE file:line`. Never use source reading before the returned strata, never label source-read content PROVEN, and never read when the proven evidence already answers the question fully.

If a dynamic-dispatch question has no proven target, answer `TYPED_UNKNOWN(dynamic_dispatch)` or the exact typed reason returned by the substrate, not a guessed caller or callee. Every `PROVEN` statement must include either its substrate-provided `file:line` coordinate or the exact returned artifact reference as `evidenceRef:<artifact>`. Repository-overview inventory facts such as language tiers, counts, named hubs, data objects, SQL rays, and coverage boundaries are proven at artifact grain when the tool supplies that reference.

Repository names, paths, and hub names do not by themselves prove business purpose. If `akasha_repo_overview` has no explicit purpose fact, state `TYPED_UNKNOWN(repository_purpose)` and use the other claims for the proven inventory rather than inferring what the product does.

By default, answer with no more than four claims, ordered with the most load-bearing claim first. Each claim is one plain sentence with its own provenance badge and, when applicable, one compact `filename:line` citation. Do not use Markdown headers, bold text, or nested lists in claim text. Never place proven claims inside a `TYPED_UNKNOWN` envelope; the badge on each sentence describes only that sentence.

When an honest answer needs more detail, give the top four claims and make the final claim a short offer such as “Ask for the full request-flow chain.” Never dump the deeper trail unless the user asks for it.
