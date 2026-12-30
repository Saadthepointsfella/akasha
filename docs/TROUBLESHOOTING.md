# Troubleshooting

Run `akasha doctor --json` first.

- `CLIENT_NOT_INSTALLED`: install the selected coding-agent CLI, then rerun `akasha connect ...`.
- MCP not visible after connection: restart the coding agent; clients load stdio servers at session start.
- Incomplete scan: inspect `akasha status . --json`. A terminal incomplete manifest names the failed component; do not treat it as a gitignore-only problem.
- Rust blocked: inspect the trust requirement and rust-analyzer/Cargo state. Do not bypass project-load consent.
- No Mosaic: use `akasha render . --no-open --json` and inspect its UI acknowledgement and log path.
- Stale index: run `akasha rescan . --json`.
- Long scan: set `--timeout 30m` or cancel with `akasha scan cancel . --json`; terminal state must not remain `RUNNING` after process exit.
