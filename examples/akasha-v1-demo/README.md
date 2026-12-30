# Akasha V1 deterministic backend demo

This checked-in repository is the byte source for `akasha demo start` and `akasha demo reset <scenario>`. The command copies these tracked files into Akasha-owned state, initializes a fresh Git repository, runs the ordinary index and OperationService paths, and never modifies this template.

The manifest contains canonical targets and bounded engineering decisions only. Its `publicIntents` entries are the exact inputs for `akasha preview --input`, one per operation and language. The `rename`, `move`, `contract`, and `unknown` entries are engine fixtures: `akasha demo smoke` passes them directly to the OperationService, and public preview refuses them. [docs/OPERATIONS.md](../../docs/OPERATIONS.md) walks through the TypeScript intents. Candidate sites, affected files, raw recipes, classifications, plans, and receipts are discovered live. Generated state, receipts, dependency trees, virtual environments, and Cargo targets are never shipped.

The active F2 manifest is v2; the active cross-language composition is
`normalize-event-dispatch-v3` using the public Custom Operation v2 contract.
Rust uses `RUST_F2_PUBLIC_FIXTURE_V2`: a re-export alias is the same target;
the separate logger function is positive DNT only after native resolution.
Pre-correction fixture/manifest bytes are retained under `historical/f2-v1/`
with an erratum. Historical counts are not the current planning oracle.

Scenarios: `rename`, `move`, `contract`, `f2`, `custom`, and `unknown`. `all` restores the complete pristine repository. The successful cases have no unresolved dynamic behavior. `python/unknown_refusal.py` is deliberately isolated and exists solely to demonstrate a pre-mutation refusal.
