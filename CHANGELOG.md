# Changelog

## 1.0.0-rc.11 — 2026-12-29

- Added `akasha explore` and `akasha_explore`. A question returns line-numbered source with links between functions, callers and explicit omissions.
- Made exploration, scanning, preview, execution and verification the default MCP menu. The full surface remains available through `akasha mcp --surface full`.
- Grouped merge candidates by file and name. Fixed deletion of read-only run directories on Windows with Node.js 22 (`scripts/run-root-readonly-deletable-v1-test.ts` and `scripts/run-root-readonly-acl-v0-test.ts`).

## 1.0.0-rc.10 — 2026-12-28

Changes since 1.0.0-rc.7, the previous version on npm:

- Added the experimental understanding tools `brief`, `card`, `path`, `reach` and `ask`, on the CLI and over MCP.
- Added `journeys` (experimental): one proven path from each way into the code to the nearest write, or where it stops and why.
- The Mosaic's chat answers from the stored card of what you selected, and runs on Claude Code when it is available.
- A scan now ends with counts that agree or with a typed reason; `docs/SUPPORT-MATRIX.md` lists what maps.
- Added operation verification. The edit benchmark runs the repository's build and tests separately.

## 1.0.0-rc.4 — 2026-09-02

- Added the public `open`, `mcp`, and reversible `connect` command surface.
- Packaged the scanner, MCP server, Mosaic, Core-4 OperationService, schemas, routing instructions, and mixed-language demo behind an explicit npm allowlist.
- Added TypeScript, Python, and Rust support for Rename, Move, Change Contract, and Migrate Calls, plus bounded Custom Operations.
- Kept same-target Rename plus Change Contract explicitly unsupported when safe semantic composition cannot be proven.
- Added public install, client, MCP, safety, limitation, troubleshooting, and contribution documentation.

This is a release candidate. Cross-platform and real-repository results are reported as tested evidence, not universal compatibility.
