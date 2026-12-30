# Codex

For argument reordering, use `akasha connect --apply` to add the project note. Run `akasha change reorder choose "right, left"` on a clean tracked checkout. Review the diff on NEEDS_YOU. The other editing commands require explicit legacy opt-in.

Reorder needs Git and Python 3.11 or later. TypeScript uses the packaged compiler. For Python install pyright with pyright-langserver on PATH. For Rust install tree-sitter and tree-sitter-rust for Python, rust-analyzer and Cargo with dependencies available offline. Use only trusted projects. Reordering arguments can affect evaluation order. Review side effects, dynamic calls, untracked code and external consumers.

Before reporting **DONE**, Akasha checks the edits and saves a receipt with the command, output, exit code and file hashes.

- **TypeScript** runs a `tsc` type check on the edited files with `--noEmit --strict --moduleResolution nodenext --module nodenext --target es2022 --allowImportingTsExtensions --skipLibCheck`. It uses these flags instead of the project's `tsconfig.json`.
- **Rust** runs `cargo check --workspace --tests --offline --message-format=short`. This checks the test targets without running the tests.
- Python gets a syntax check, not a type check. Akasha uses Python's `compile()` on each edited file.

macOS is untested.

```sh
akasha connect codex --json
akasha connect codex --apply
akasha connect status
```

The connector uses the installed Codex CLI’s native `mcp add/get/remove` interface and registers the installed Akasha package, never a source-checkout path. Without `--apply` it is read-only. Remove only Akasha with `akasha connect remove codex --apply`, then restart Codex.
