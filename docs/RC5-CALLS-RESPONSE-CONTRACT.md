# RC.5 Phase 1: CALLS and agent response contracts

## CALLS stage

The normal scanner awaits the shared postpass. Its single gate/state generator
is shared with the legacy synchronous API, so stack eligibility is unchanged.
The product-owned launcher uses `process.execPath` with argv, `shell:false`,
and either the packaged `.cjs` entry or the source `.ts` entry through the owned
tsx ESM loader file URL. There is no CALLS pnpm, cmd, or shell fallback.

Substrate paths are contained in the bound run root and SHA-stamped before and
after the child. Outputs must be newly submitted, parse correctly, and reconcile
edge/site counts with the summary. Failure cannot reuse stale output as success.
Diagnostics retain 4 Ki-character tails per stream. The normal asynchronous
route handles AbortSignal, SIGINT/SIGTERM, and a ten-minute deadline, escalating
child termination after 500 ms if needed. (Constants and codes: `scripts/lib/calls-node-launcher-v1.ts`.) Stable failures are
`CALLS_SUBSTRATE_MISSING`, `CALLS_SUBSTRATE_IDENTITY_MISMATCH`,
`CALLS_LAUNCHER_NOT_FOUND`, `CALLS_LAUNCHER_FAILED`, `CALLS_OUTPUT_MISSING`,
`CALLS_OUTPUT_INVALID`, and `CALLS_STAGE_TIMED_OUT`. Cancellation is a
`CALLS_LAUNCHER_FAILED` with `CALLS_STAGE_CANCELLED` detail.

Source manifests remain `UNBUNDLED_PIPELINE`, not citable. Scoped git ownership
configuration enables source pipeline identity stamping without a global trust
change. Explicit render may display an identity-matching terminal usable pack;
autoboot still requires canonical COMPLETE. An incomplete terminal manifest is
never promoted. This explicit-render dependency was exposed by the cold scan.

## Chain v3 / response diet v2

The producer and serializer share `normalizeChainResponse`. The public schema
is `schemas/repo-agent-chain.v3.json`; runtime checks enforce cross-field bounds.
The old overloaded `abstentionsEncountered` field is not emitted.

| Input/evaluation | Count | Presence | Summaries availability |
| --- | --- | --- | --- |
| Current measured traversal | exact integer | count > 0 | MEASURED |
| Unresolved target / traversal not run | null | null | NOT_EVALUATED |
| Archived Boolean | null | exact Boolean | LEGACY_PRESENCE_ONLY |
| Archived integer | exact integer | count > 0 | LEGACY_COUNT_ONLY |
| Archived v1/v2 measured object | exact total | total > 0 | MEASURED |

`abstentionSummaries` carries rows, shown, total, truncated, byReason, and
availability. Unknown total/truncation are null. Wrong types and resolved legacy
responses lacking accounting are contract errors, never empty/zero substitutions.
Archived v2 nested collections get an explicit compatibility disposition.

The preserved ManyToOne opaque-ID query remains in the retained regression.
Its historical TypeORM root is absent in this checkout's external evidence set;
that query is NOT_EVALUATED, not a measured zero. The obsolete expectation that
it must resolve and clip is retired. Current Lemmy traversal and a separate
350-edge deterministic ceiling fixture replace that assumption, not the archive.
The old chat fixture's six-tool enumeration is updated for the already-shipped
who_implements verb; its original count and read-only assertions are retained.
No UI consumer reads the removed field; the affected readers were those tests.

Diet v2 keeps exact authoritative plan summaries and verification SHA validity,
while omitting default full candidate universes. Candidate pages retain explicit
bounds/cursors. Ambiguous target choices are capped at three with shown/total.
Capability setup proposals retain their real array, trust reasons, and risk text.
Internal machine paths are omitted only in the agent projection; raw local
receipts and UI evidence remain unchanged. Refusals are bounded structured JSON,
not Python tracebacks. Tool descriptions advertise both versions.

## Reproducible gates

- `node --import tsx scripts/calls-node-launcher-v1-test.ts`
- `node --import tsx scripts/chain-response-contract-v3-test.ts`
- `node --import tsx scripts/response-diet-v2-test.ts [retained-lifecycle-directory] [fixture-repository]`
- `node --import tsx scripts/terminal-pack-render-v1-test.ts`
- `node --import tsx scripts/rc5-cold-calls-pipeline-v1-test.ts <fresh-output-directory>`

The optional response matrix distinguishes deterministic contract fixtures,
unmodified retained producer payloads (with input hashes), and current public
calls. It does not claim fresh execution of every retained operation. Cold scans
use the frozen Rust V2 crate through the ordinary orchestrator, no reuse or direct
resume. Render is HTTP/backend verification, not browser E2E. Launcher subprocess
execution was exercised on Windows; portable argv/file-URL tests are not a claim
of execution on a second operating system. Historical Lemmy Move remains
`RUST_MOVE_REAL_REPLAY_NOT_READY`.
