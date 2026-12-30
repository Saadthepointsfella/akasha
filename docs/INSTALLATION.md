# Installation

For argument reordering, use `akasha connect --apply` to add the project note. Run `akasha change reorder choose "right, left"` on a clean tracked checkout. Review the diff on NEEDS_YOU. The other editing commands require explicit legacy opt-in.

Reorder needs Git and Python 3.11 or later. TypeScript uses the packaged compiler. For Python install pyright with pyright-langserver on PATH. For Rust install tree-sitter and tree-sitter-rust for Python, rust-analyzer and Cargo with dependencies available offline. Use only trusted projects. Reordering arguments can affect evaluation order. Review side effects, dynamic calls, untracked code and external consumers.

Before reporting **DONE**, Akasha checks the edits and saves a receipt with the command, output, exit code and file hashes.

- **TypeScript** runs a `tsc` type check on the edited files with `--noEmit --strict --moduleResolution nodenext --module nodenext --target es2022 --allowImportingTsExtensions --skipLibCheck`. It uses these flags instead of the project's `tsconfig.json`.
- **Rust** runs `cargo check --workspace --tests --offline --message-format=short`. This checks the test targets without running the tests.
- Python gets a syntax check, not a type check. Akasha uses Python's `compile()` on each edited file.

macOS is untested.

Akasha requires Node.js 22 or newer and Git. CI tests Node 22 and the newest LTS line; Node 18 and 20 are end of life and not supported. Python operations and the Python AST scanner require a supported Python 3 interpreter. Rust semantic work may require Cargo, rustc, rustup, and rust-analyzer; project loading is trust-gated because build scripts and procedural macros can execute repository code. TypeScript semantic operations may require the repository’s own dependencies and configuration.

```sh
npm install -g akasha-cli
akasha --version
akasha doctor --json
```

The npm package ships the CLI, scanner bundles, MCP server, UI, deterministic Python modules, schemas, prompts, and demo. It does not ship language toolchains or the dependencies of repositories you scan.
