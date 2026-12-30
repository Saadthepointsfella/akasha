// The map chat answers questions; it does not change code. Shared by the MCP server (which tools it lists on
// `--surface chat`) and the UI backend (what the spawned agent may call). Execute, patch, verify and custom-operation
// tools stay on the operation UI and on the full surface outside agents use.
export const CHAT_TOOL_NAMES = ["akasha_brief", "akasha_card", "akasha_path", "akasha_reach", "akasha_ask", "akasha_who_calls", "akasha_abstentions", "akasha_read"] as const;
/** akasha_read returns at most this many lines per call. */
export const CHAT_READ_MAX_LINES = 120;
