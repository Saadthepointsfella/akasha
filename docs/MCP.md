# MCP interface

`akasha mcp` starts the packaged stdio server. `akasha connect codex --apply` registers it. By default it exposes two tools:

| Tool | Use |
|---|---|
| `akasha_discover` | Answer a question about the code with the source of the functions involved, the calls between them, their outside callers, and unresolved calls |
| `akasha_scan` | Index the repository, or refresh the index |

The default server works on the folder it starts in. `akasha_discover` reads source from disk on each call. It reports files that changed since the scan, and never shows a stale line number as current. Its answer is at most 24,000 characters and ends with what was cut. It asks Claude Code to load it at session start, without a tool search.

## The full surface

`akasha mcp --surface full` exposes enabled tools. Legacy operations require AKASHA_LEGACY_EDITS=1. The complete surface includes repository init, status, scan, and index status, render, capabilities, preview, execute, and verify, PatchPlan, evidence retrieval such as `akasha_who_calls`, and Custom Operation tools.

The full server starts without a repository. Until one is bound, every tool except `akasha_init` refuses with `REPOSITORY_BINDING_REQUIRED`. Bind a repository in one of two ways:

- Call `akasha_init` with `{"repoPath": "<absolute repository path>"}`. 
- Start the server with `akasha mcp --surface full --repo <path>`.

Retrieval tools read the bound repository's current index under `~/.akasha`. A rescan does not need a reconnect.

Responses preserve evidence tier and abstention reasons, and mark capped lists with `shown`, `total`, and truncation state. MCP does not duplicate operation semantics: mutation tools call the same OperationService and plan and receipt path as the CLI. `akasha_execute` takes the `planId` from `akasha_preview`, and `akasha_verify` takes the `receiptId` from `akasha_execute`.

To test a package directly, send JSON-RPC `initialize` and `tools/list` lines to `akasha mcp` or `akasha mcp --surface full`.
