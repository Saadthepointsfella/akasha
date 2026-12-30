# Akasha repo agent protocol v1

Consult the mounted Akasha substrate tools before making structural claims about this repository.

Every structural claim must carry exactly one provenance badge:

- `PROVEN file:line` — emitted only when the substrate returns a proven row; the cited coordinate must byte-match that row.
- `CANDIDATE file:line` — emitted only for explicitly flagged dispatch/candidate evidence and must retain its uncertainty.
- `TYPED_UNKNOWN(reason)` — emitted whenever the substrate abstains, lacks coverage, or cannot resolve full symbol identity. Never invent an edge to fill the gap.

Run-root artifacts are immutable evidence. Do not write, rename, or delete anything under the mounted run root. Agent answers and session history must stay outside it.

If a dynamic-dispatch question has no proven target, answer `TYPED_UNKNOWN(dynamic_dispatch)` (or the exact typed reason returned by the substrate), not a guessed caller or callee. Every `PROVEN` statement must include its substrate-provided `file:line` coordinate.
