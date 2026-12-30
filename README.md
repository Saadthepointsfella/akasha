# Akasha

**Codemods for coding agents. Your agent decides the change. Akasha makes it everywhere.**

    akasha change reorder Likeable::like "form, pool"

When a function is used all over your code, an agent pays to search, edit and check, step after step. Akasha finds the declaration and calls, swaps the arguments and checks the edits in one command. No AI makes the edits.

![The Mosaic: Akasha's map of a public TypeScript app](docs/assets/mosaic.png)

**58% fewer tokens** at the median and **about 66% lower estimated cost** than Codex alone, with the same correct edits. The [study plan](bench/reorder/protocol.json) covered 4 open-source repos and 40 runs with packages already installed. Codex received an [AGENTS.md note](bench/reorder/AGENT-NOTE.txt) about the command. These are historical results for that workflow. Run logs and audit results are archived separately.

Without date-fns the median saving was **57%**. Codex looked for TypeScript in missing local directories there, though a compiler was on PATH. See the [calculation](bench/reorder/recount.py). Earlier Lemmy tests used more tokens. The gspread example returned NEEDS_YOU. Asking questions through Akasha did not save tokens in our tests.

## Try it

Install [akasha-cli](https://www.npmjs.com/package/akasha-cli) with Node.js 22 or later. Start at the root of a trusted Git checkout with clean tracked files and installed dependencies. See [requirements](docs/INSTALLATION.md).

```sh
akasha connect --apply
akasha open .
```

The first command adds the reorder instructions to AGENTS.md. Commit that note before editing tracked code. The second draws a local map. Click a file to see its indexed callers, calls and data. Building the map uses no AI tokens.

**Use reorder when** a change spans many places. For a small edit in one file, your agent alone is fine. The example above assumes a Rust trait named Likeable. Use the function name and desired parameter order from your own project.

## What reorder checks

Before reporting **DONE**, Akasha checks the edits and saves a receipt with the command, output, exit code and file hashes.

- **TypeScript** runs a `tsc` type check on the edited files with `--noEmit --strict --moduleResolution nodenext --module nodenext --target es2022 --allowImportingTsExtensions --skipLibCheck`. It uses these flags instead of the project's `tsconfig.json`.
- **Rust** runs `cargo check --workspace --tests --offline --message-format=short`. This checks the test targets without running the tests.
- Python gets a syntax check, not a type check. Akasha uses Python's `compile()` on each edited file.

macOS is untested.

**NEEDS_YOU** means review is required. Check the diff before continuing. Edits can remain after a failed check.

**Today** you can reorder arguments in TypeScript, Python and Rust. Indirect calls and virtual dispatch can require manual review. See [limitations](docs/LIMITATIONS.md) and the [Codex guide](docs/CODEX.md).
