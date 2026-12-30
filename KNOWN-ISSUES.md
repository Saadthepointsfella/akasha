# Known issues

For argument reordering, use `akasha connect --apply` to add the project note. Run `akasha change reorder choose "right, left"` on a clean tracked checkout. Review the diff on NEEDS_YOU. The other editing commands require explicit legacy opt-in.

Reorder needs Git and Python 3.11 or later. TypeScript uses the packaged compiler. For Python install pyright with pyright-langserver on PATH. For Rust install tree-sitter and tree-sitter-rust for Python, rust-analyzer and Cargo with dependencies available offline. Use only trusted projects. Reordering arguments can affect evaluation order. Review side effects, dynamic calls, untracked code and external consumers.

Before reporting **DONE**, Akasha checks the edits and saves a receipt with the command, output, exit code and file hashes.

- **TypeScript** runs a `tsc` type check on the edited files with `--noEmit --strict --moduleResolution nodenext --module nodenext --target es2022 --allowImportingTsExtensions --skipLibCheck`. It uses these flags instead of the project's `tsconfig.json`.
- **Rust** runs `cargo check --workspace --tests --offline --message-format=short`. This checks the test targets without running the tests.
- Python gets a syntax check, not a type check. Akasha uses Python's `compile()` on each edited file.

macOS is untested.

What is not finished or not proven yet, one line each: what, where, how to see it.

## Journeys

- Journeys cover TypeScript and Rust only; see `scripts/lib/understand-journeys-v1.ts`. Python returns a typed "not supported yet" answer: run `akasha journeys` in a Python repository.
- TypeScript journeys need the repository's dependencies installed; without `node_modules` you get the typed answer "dependencies not installed" (`akasha journeys` in a fresh clone). Prisma `$transaction` writes are reached only once the Prisma client is generated
- Rust journeys need `akasha authorize-rust-project-load`, which runs the project's build scripts and macros; without it there are no Rust call edges and no journeys (`akasha journeys` in a Rust repository).

## Map chat

- The map has no backend picker: it uses the first signed-in backend, Codex before Claude (`dev/mosaic-v1/src/chrome-binding-seam.js`, `__activeBackend`).
- The chat is verified only on Windows. CI runs its static checks on macOS and Linux (`.github/workflows/akasha-boot-corpus.yml`), but a live chat turn there has never been run, because CI has no Claude sign-in; `scripts/chat-turn-budget-v1-test.mjs --live` runs only by hand.
- Tier labels: an inference written without a hedge word ("loads an envelope by its id", read off a function's name) still renders PROVEN. The split in `dev/mosaic-v1/src/chrome-binding-seam.js` catches only words such as likely, probably, suggests, seems or guess.
- Tier labels: inference inside a TYPED_UNKNOWN claim ("most likely a Prisma client call") is not split out; only PROVEN claims are split (`dev/mosaic-v1/tests/chat-claims-tiers.test.mjs` covers PROVEN only).
- Tier labels: a TYPED_UNKNOWN row naming several reasons shows the explanation of the first reason only (`reasonCopy` in `dev/mosaic-v1/src/chrome-binding-seam.js`).
- Tier labels: when the agent writes a list and puts one badge after it, the badge attaches to the last list line only; the other lines render as uncited inference.
- A file card holds 200 tokens, so on large files it lists only the first definitions (`BUDGET` in `scripts/lib/understand-v1.ts`); the chat then reads a line range or says the rest was cut.
- Files the understanding graph does not hold get no card, so the chat states no caller count for them: 105 of 2,132 tiles on documenso (`scripts/chat-card-panel-agree-v1-test.mjs` reports them as noCard).

## Code CI does not run

- 26 shipped source files are reached by no CI test, only by the bundle: among them the transplant tools in `scripts/lib/transplant-*.ts`, the fixture adapters `scripts/build-prisma-fixture-adapter-v0.ts` and `scripts/build-drizzle-fixture-adapter-v0.ts`, and the vendored TOML parser in `scripts/_akasha_vendor/`. List them with `docs/understanding/tools/reachability.mjs` against the CI workflows.

## Other

- The `akasha.dev` schema namespace is gone: schema ids are `urn:akasha:schema:*`, and no file in the tree names `akasha.dev`. Older exported artifacts may still carry the old id.
- The local release check (`scripts/ci_local_v1.py`) and every live check in this file were run on Windows only.
