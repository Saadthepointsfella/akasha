# Agent setup

For argument reordering, use `akasha connect --apply` to add the project note. Run `akasha change reorder choose "right, left"` on a clean tracked checkout. Review the diff on NEEDS_YOU. The other editing commands require explicit legacy opt-in.

Reorder needs Git and Python 3.11 or later. TypeScript uses the packaged compiler. For Python install pyright with pyright-langserver on PATH. For Rust install tree-sitter and tree-sitter-rust for Python, rust-analyzer and Cargo with dependencies available offline. Use only trusted projects. Reordering arguments can affect evaluation order. Review side effects, dynamic calls, untracked code and external consumers.

Before reporting **DONE**, Akasha checks the edits and saves a receipt with the command, output, exit code and file hashes.

- **TypeScript** runs a `tsc` type check on the edited files with `--noEmit --strict --moduleResolution nodenext --module nodenext --target es2022 --allowImportingTsExtensions --skipLibCheck`. It uses these flags instead of the project's `tsconfig.json`.
- **Rust** runs `cargo check --workspace --tests --offline --message-format=short`. This checks the test targets without running the tests.
- Python gets a syntax check, not a type check. Akasha uses Python's `compile()` on each edited file.

macOS is untested.

Akasha’s supported agent interface is its packaged MCP server.

```sh
akasha doctor --json
akasha connect status
akasha connect codex --apply
# or
akasha connect claude-code --apply
```

Without `--apply`, `connect` is read-only and prints the exact native client command it proposes. With `--apply`, it checks the installed client, backs up the recognized user configuration when present, uses that client’s native MCP command, verifies the `akasha` entry, and prints the removal command. Restart the client after registration.

Then, in the repository:

```sh
akasha open .
```

Or ask the connected agent: “Use Akasha on this repository and show me the Mosaic.” The MCP server includes the structural routing instructions; no large prompt needs to be pasted.

For a direct protocol check, send JSON-RPC `initialize` and `tools/list` lines to `akasha mcp`. The server can start before a repository is indexed; scan and init are themselves MCP tools. Evidence-only verbs become available after a usable index exists.
