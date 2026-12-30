# Safety model

Akasha’s deterministic guarantees begin after a valid typed intent exists. Planning and execution preserve repository identity, path containment, symlink/junction containment, candidate completeness, UNKNOWN blocking, protected/out-of-scope derivation, raw preimage checks, path-collision checks, a repository execution lock, whole-transaction rollback, and plan/receipt hashes.

Validation commands are selected by trusted product policy, not arbitrary plan input. Repository dependency installation and Rust project loading require consent. Client connection changes require `--apply`, use native client commands, back up recognized configuration, and are reversible.

## What VERIFIED means

The planner decides what to change. A separate verifier then checks the result. The verifier does not read the planner's candidate list or ask the language providers that built it. It reads the repository files, git's file list, and each language's own compiler or import check.

`execute` returns `VERIFIED` only when all three checks pass. If any fails, every file is restored to its exact previous bytes and the result names the files.

1. **Residue.** After the edit, the verifier searches every tracked file and every untracked file that git does not ignore for the old name, the old module path or import specifier, or the old call shape. Each hit must match a site the plan listed as left alone, with a reason you saw at preview: `NON_CODE_MENTION` for documentation, comments, and plain data files, `DISTINCT_BINDING` for a different symbol with the same spelling, or `HUMAN_CONFIRMED` for a site a person chose to keep with `--confirm <candidateId>:keep`. Any other hit fails with `VERIFY_RESIDUE_FOUND`.
2. **New diagnostics.** The verifier collects diagnostics for the whole repository before and after the edit. TypeScript checks every `tsconfig*.json` and `jsconfig*.json` program, plus one for files no config includes. Python checks that every in-repository import and module attribute still resolves. Rust runs `cargo check --all-targets`, then compiles every doc example (in `///`, `//!`, `/** */`, `#[doc]` and `doc = include_str!` files) as an example of a scratch package outside the repository, with `cargo check`. No doc example is run. An error that was not there before fails with `VERIFY_NEW_DIAGNOSTICS`. Errors that existed before the edit do not block it.
3. **Drift.** The plan records the content hash of every file it changes and every file with a residue hit. If any of those files changed after preview, or a new mention of the old name appeared anywhere, execute refuses with `SOURCE_DRIFT_AFTER_PREVIEW`. Unrelated edits elsewhere in the repository do not block execution.

`akasha verify --id <receiptId>` runs the residue and diagnostics checks again on the repository as it is now. It also compares each file the receipt changed with the bytes execute wrote, and reports `RECEIPT_SOURCE_DRIFTED` naming any file edited since.

## Sites a person confirms

When preview cannot prove a site, it refuses and lists the site. `akasha execute --id <planId> --confirm <candidateId>[:keep]` lets a person decide it: change it (Rename only, replacing exactly the old name at that line and column) or keep it. Only the named UNKNOWN sites of that plan can be confirmed. The choice is tied to the planId and to the content hash each file had at preview, so a file that changed since preview refuses with `SOURCE_DRIFT_AFTER_PREVIEW`.

A confirmation is not proof. It decides which edit to try; the three checks above still decide whether the result is VERIFIED. A wrong choice is rolled back and ends in a typed refusal. The receipt names every confirmed site with `confirmedBy: "human"`, so a reader can tell a person's decision from a parser's.

An optional scorer (`AKASHA_SITE_SCORER`) may show a yes/no hint next to each UNKNOWN site. The hint is display only: it is computed after the plan is frozen, is not part of the plan or its hash, and never changes a role or lets execute run.

VERIFIED does not mean the repository's tests pass. Akasha does not run your tests, and it does not run Rust doc examples; it only compiles them. See [LIMITATIONS.md](LIMITATIONS.md) for what the checks cannot see.
