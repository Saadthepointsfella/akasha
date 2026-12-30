const replay = process.argv[3] || "";
const contextRows = [...replay.matchAll(/USER_TURN_CONTEXT\s+(\{[^\n]+\})/g)];
let plan = {};
try { plan = JSON.parse(contextRows.at(-1)?.[1] || "{}"); } catch { plan = {}; }
const question = (replay.match(/USER_QUESTION:\s*([^\n]+)\s*$/m)?.[1] || "").toLowerCase();
let answer;
if (plan.questionShape === "selection_data_node") {
  answer = "public.language is a statically discovered table with 184 accepted static rays. PROVEN evidenceRef:data-inventory:evidence:86e263b999f804dc\nThe table is created by the language-tags migration. PROVEN migrations/2022-06-21-123144_language-tags/up.sql:1\nIts connectivity is static code-to-data evidence, not runtime lineage. PROVEN evidenceRef:repo-render:raw-sql:ray:cb6ab6ac3b4d31b2";
} else if (plan.questionShape === "selection_district") {
  answer = "The selected district is an aggregate of its listed member files, not one file. PROVEN evidenceRef:render-pack/v1/render_tiles.ndjson\nIts request flow should be read through proven member chains rather than the repository inventory. PROVEN crates/api/src/lib.rs:1\nAsk for the full selected-district chain. AGENT_INFERENCE crates/api/src/lib.rs:1";
} else if (plan.questionShape === "differential") {
  answer = "This root carries 214 data objects and 939 static data rays in addition to language call edges. PROVEN evidenceRef:render-pack/v1/render_pack_manifest.v1.json\nThe map explicitly cannot present itself as a complete graph. PROVEN evidenceRef:calls/v1/calls_summary.json\nThat cross-stratum mix is the measured distinction available here; product purpose remains outside the graph. TYPED_UNKNOWN(repository_purpose)";
} else if (plan.questionShape === "causal_chain") {
  answer = "The backend flow is anchored by the server entry path and its proven callees. PROVEN crates/server/src/main.rs:1\nThe evidence plan is a callee chain, not a generic repository inventory. PROVEN evidenceRef:calls/v1/calls_summary.json";
} else if (plan.questionShape === "repo_overview") {
  answer = "The scanned repository contains Rust and TypeScript evidence surfaces. PROVEN evidenceRef:repo-scan-manifest.v0.json\nThe render pack contains 722 file tiles and 214 data objects. PROVEN evidenceRef:render-pack/v1/render_pack_manifest.v1.json\nThe evidence map does not prove the repository's business purpose. TYPED_UNKNOWN(repository_purpose)";
} else if (question.includes("reason fixture")) {
  answer = "The documentation surface is outside the indexed evidence. TYPED_UNKNOWN(documentation_not_indexed)";
} else {
  answer = "The named target needs a narrower evidence lookup. TYPED_UNKNOWN(unresolved_symbol)";
}
process.stdout.write(`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: answer } })}\n`);
process.stdout.write(`${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 12, output_tokens: 8, cached_input_tokens: 0 } })}\n`);
