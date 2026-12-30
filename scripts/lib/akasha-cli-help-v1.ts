export type FlagHelp = { flag: string; arg?: string; text: string };
export type VerbHelp = {
  verb: string;
  usage: string[];
  summary: string;
  repo?: boolean;
  required?: FlagHelp[];
  optional?: FlagHelp[];
  writes: string;
  example: string[];
};

const STATE = "~/.akasha/repos/<repoId>/";
const json: FlagHelp = { flag: "--json", text: "print the result as JSON" };
const input: FlagHelp = { flag: "--input", arg: "<file.json>", text: "request JSON file; --json-input '<json>' or stdin also work" };

export const CLI_VERBS: VerbHelp[] = [
  { verb: "setup", usage: ["akasha setup [--write] [--json]"], summary: "print MCP wiring instructions with resolved paths",
    optional: [{ flag: "--write", text: "run the `claude mcp add` registration" }, json],
    writes: "nothing, unless --write registers the MCP server with Claude Code", example: ["akasha setup --json"] },
  { verb: "init", usage: ["akasha init [repo] [--inspect-only] [--deep] [--trust-rust-project-load] [--json]"], summary: "inspect and index a repository", repo: true,
    optional: [{ flag: "--inspect-only", text: "report languages and readiness; do not index" }, { flag: "--deep", text: "use the DEEP scan profile" },
      { flag: "--trust-rust-project-load", text: "allow Rust analysis to run this repository's build scripts and macros" }, json],
    writes: `the index under ${STATE}; never writes the repository`, example: ["akasha init . --json"] },
  { verb: "open", usage: ["akasha open [repo] [--no-open] [--deep] [--timeout 30m] [--json]"], summary: "index or reuse the index, then open the local Mosaic", repo: true,
    optional: [{ flag: "--no-open", text: "start the Mosaic server but do not open a browser" }, { flag: "--deep", text: "use the DEEP scan profile" },
      { flag: "--profile", arg: "<BASE|SEMANTIC|DEEP>", text: "scan profile (default SEMANTIC)" }, { flag: "--timeout", arg: "<duration>", text: "scan time limit, for example 30m" }, json],
    writes: `the index and render under ${STATE}; serves http://127.0.0.1:7331`, example: ["akasha open ."] },
  { verb: "scan", usage: ["akasha scan [repo] [--force] [--deep] [--timeout 30m] [--json]", "akasha scan cancel [repo] [--run-id <id>] [--json]"], summary: "refresh the index; `scan cancel` stops a running scan", repo: true,
    optional: [{ flag: "--force", text: "rescan even when the index is fresh" }, { flag: "--deep", text: "use the DEEP scan profile" },
      { flag: "--timeout", arg: "<duration>", text: "scan time limit, for example 30m" }, { flag: "--analyzer-mode", arg: "<AUTO|SEMANTIC|LEXICAL>", text: "analyzer choice (default AUTO)" },
      { flag: "--allow-install", text: "allow installing missing analyzers" }, { flag: "--ask-install", text: "report missing analyzers as an install proposal" },
      { flag: "--run-id", arg: "<id>", text: "with `scan cancel`: the scan to cancel" }, json],
    writes: `the index under ${STATE}`, example: ["akasha scan . --json"] },
  { verb: "status", usage: ["akasha status [repo] [--json]"], summary: "identity, index freshness, capabilities, and the index run root", repo: true,
    optional: [json], writes: "nothing", example: ["akasha status . --json"] },
  { verb: "index-status", usage: ["akasha index-status [repo] [--json]"], summary: "same as `akasha status`", repo: true, optional: [json], writes: "nothing", example: ["akasha index-status . --json"] },
  { verb: "rescan", usage: ["akasha rescan [repo] [--json]"], summary: "same as `akasha scan --force`", repo: true, optional: [json], writes: `the index under ${STATE}`, example: ["akasha rescan . --json"] },
  { verb: "render", usage: ["akasha render [repo] [--index <id>] [--port <n>] [--no-open] [--json]"], summary: "open the Mosaic for the current index without rescanning", repo: true,
    optional: [{ flag: "--index", arg: "<IDX-...>", text: "render this index instead of the current one" }, { flag: "--patch-plan", arg: "<PATCHPLAN-...>", text: "show this composite plan" },
      { flag: "--custom-operation-preview", arg: "<id>", text: "show this Custom Operation preview" }, { flag: "--port", arg: "<n>", text: "serve the Mosaic on this port (default 7331); a port held by another process fails as UI_PORT_IN_USE" }, { flag: "--no-open", text: "do not open a browser" }, json],
    writes: `the render under ${STATE}; serves http://127.0.0.1:7331 unless --port is given`, example: ["akasha render . --no-open"] },
  { verb: "brief", usage: ["akasha brief [--repo <dir>] [--json]"], summary: "one page (<=1,500 tokens) on the repository: groups, flows between them, data, entry points, unknowns",
    optional: [{ flag: "--repo", arg: "<dir>", text: "the repository (default: the current folder)" }, json], writes: "nothing", example: ["akasha brief"] },
  { verb: "card", usage: ["akasha card <group|file|symbol> [--repo <dir>] [--json]"], summary: "a fixed-size card (group <=400, file <=200 tokens) with proven and unknown facts",
    optional: [{ flag: "--repo", arg: "<dir>", text: "the repository (default: the current folder)" }, json], writes: "nothing", example: ["akasha card src/server.ts"] },
  { verb: "path", usage: ["akasha path <from> <to> [--repo <dir>] [--json]"], summary: "shortest dependency path between two files, groups or symbols; weak hops marked",
    optional: [{ flag: "--repo", arg: "<dir>", text: "the repository (default: the current folder)" }, json], writes: "nothing", example: ["akasha path src/cli.ts src/db.ts"] },
  { verb: "reach", usage: ["akasha reach <file|group|symbol> [--repo <dir>] [--json]"], summary: "everything a change touches, with the unresolved-call boundary",
    optional: [{ flag: "--repo", arg: "<dir>", text: "the repository (default: the current folder)" }, json], writes: "nothing", example: ["akasha reach src/db.ts"] },
  { verb: "explore", usage: ["akasha discover \"<question>\" [--repo <dir>] [--json]"], summary: "the functions that answer a question as line-numbered source, with the calls between them; no model involved",
    optional: [{ flag: "--repo", arg: "<dir>", text: "the repository (default: the current folder)" }, json],
    writes: "nothing", example: ["akasha discover \"how does a payment get retried\""] },
  { verb: "ask", usage: ["akasha ask \"<question>\" [--budget <tokens>] [--repo <dir>] [--json]"], summary: "about 2,000 tokens of cited context for a question; no model involved",
    optional: [{ flag: "--budget", arg: "<tokens>", text: "token budget (default 2000)" }, { flag: "--repo", arg: "<dir>", text: "the repository (default: the current folder)" }, json],
    writes: "nothing", example: ["akasha ask \"where are sessions created\""] },
  { verb: "journeys", usage: ["akasha journeys [--from <file|function>] [--kind declared|handoff|test] [--page <n> | --all] [--repo <dir>] [--json]"], summary: "one proven path from each way into the code to the nearest write, or where the trail stops",
    optional: [{ flag: "--from", arg: "<file|function>", text: "only journeys starting in this file or function" }, { flag: "--kind", arg: "<declared|handoff|test>", text: "only this kind of entry; tests are hidden unless asked for" }, { flag: "--page", arg: "<n>", text: "20 journeys per page after the summary (default: page 1)" }, { flag: "--all", text: "every journey instead of one page" }, { flag: "--repo", arg: "<dir>", text: "the repository (default: the current folder)" }, json],
    writes: "nothing", example: ["akasha journeys --kind handoff"] },
  { verb: "capabilities", usage: ["akasha capabilities [repo] [--input <target.json>] [--json]"], summary: "which operations are ready for each language", repo: true,
    optional: [{ ...input, text: "optional {\"target\": ...} to ask about one target" }, json], writes: "nothing", example: ["akasha capabilities . --json"] },
  { verb: "resolve-target", usage: ["akasha resolve-target [repo] --input <target.json> [--json]"], summary: "bind a file or symbol to a targetRef", repo: true,
    required: [{ ...input, text: "{\"target\": {\"kind\": \"SYMBOL_QUERY\", \"path\": ..., \"symbolName\": ...}} or {\"kind\": \"FILE\", \"path\": ...}" }], optional: [json],
    writes: "nothing", example: ["akasha resolve-target --input target.json --json"] },
  { verb: "preview", usage: ["akasha preview [repo] --input <intent.json> [--json]"], summary: "plan a Rename, Move, Change Contract, or Migrate Calls operation", repo: true,
    required: [{ ...input, text: "one intent: {\"operation\": \"RENAME_SYMBOL\" | \"MOVE_SYMBOL_OR_FILE\" | \"CHANGE_CONTRACT_OR_SIGNATURE\" | \"API_CALL_PATTERN_MIGRATION\", ...}; see docs/OPERATIONS.md" }],
    optional: [json], writes: `the frozen plan to ${STATE}plans/; never writes the repository. Prints the planId that execute needs`,
    example: ["akasha preview --input rename.json --json"] },
  { verb: "execute", usage: ["akasha execute [repo] --id <PLAN-...> [--confirm <candidateId>[:keep][,...]] [--no-refresh] [--json]"], summary: "apply a previewed plan, validate it, and roll back on failure", repo: true,
    required: [{ flag: "--id", arg: "<PLAN-...>", text: "the planId printed by `akasha preview`" }],
    optional: [{ flag: "--confirm", arg: "<candidateId>[:keep][,...]", text: "decide UNKNOWN sites the preview listed: a bare id changes that site (Rename only), :keep leaves it alone. The three checks still run and roll back a wrong choice" },
      { flag: "--no-refresh", text: "skip the index rescan after execution" }, json],
    writes: `the planned files in the repository, and the receipt to ${STATE}receipts/. Prints the receiptId that verify needs`,
    example: ["akasha execute --id PLAN-6C7D9CA6E16A3B9F8A338FF2 --json", "akasha execute --id PLAN-6C7D9CA6E16A3B9F8A338FF2 --confirm RESIDUE-0123456789ABCDEF01234567,REN-89ABCDEF0123456789ABCDEF:keep"] },
  { verb: "verify", usage: ["akasha verify [repo] --id <RECEIPT-...> [--json]"], summary: "check that a receipt is intact and recorded VERIFIED", repo: true,
    required: [{ flag: "--id", arg: "<RECEIPT-...>", text: "the receiptId printed by `akasha execute`" }], optional: [json],
    writes: "nothing", example: ["akasha verify --id RECEIPT-7993DE07A5001AB2ADB6329B --json"] },
  { verb: "preview-patch", usage: ["akasha preview-patch [repo] --input <patch.json> [--json]"], summary: "plan one to four intents as one atomic patch", repo: true,
    required: [{ ...input, text: "{\"intents\": [<intent>, ...]} with one to four preview intents" }], optional: [json],
    writes: `the frozen patch plan to ${STATE}; prints the patchPlanId`, example: ["akasha preview-patch --input patch.json --json"] },
  { verb: "execute-patch", usage: ["akasha execute-patch [repo] --id <PATCHPLAN-...> [--no-refresh] [--json]"], summary: "apply a previewed patch plan", repo: true,
    required: [{ flag: "--id", arg: "<PATCHPLAN-...>", text: "the patchPlanId printed by `akasha preview-patch`" }], optional: [{ flag: "--no-refresh", text: "skip the index rescan after execution" }, json],
    writes: `the planned files in the repository, and the receipt to ${STATE}`, example: ["akasha execute-patch --id PATCHPLAN-0123456789ABCDEF01234567 --json"] },
  { verb: "verify-patch", usage: ["akasha verify-patch [repo] --id <PATCHRECEIPT-...> [--json]"], summary: "check a patch receipt", repo: true,
    required: [{ flag: "--id", arg: "<PATCHRECEIPT-...>", text: "the receiptId printed by `akasha execute-patch`" }], optional: [json],
    writes: "nothing", example: ["akasha verify-patch --id PATCHRECEIPT-0123456789ABCDEF01234567 --json"] },
  { verb: "list-plan-candidates", usage: ["akasha list-plan-candidates [repo] --input <request.json> [--json]"], summary: "page through a frozen plan's candidates", repo: true,
    required: [{ ...input, text: "{\"planId\": ..., \"role\"?: \"MUST_CHANGE\" | \"DO_NOT_TOUCH\" | \"UNKNOWN\" | \"ANY\", \"cursor\"?, \"limit\"?}" }], optional: [json],
    writes: "nothing", example: ["akasha list-plan-candidates --input request.json --json"] },
  { verb: "explain-plan-candidate", usage: ["akasha explain-plan-candidate [repo] --input <request.json> [--json]"], summary: "show the evidence for one candidate of a frozen plan", repo: true,
    required: [{ ...input, text: "{\"planId\": ..., \"candidateId\": ...}" }], optional: [json], writes: "nothing", example: ["akasha explain-plan-candidate --input request.json --json"] },
  { verb: "authorize-rust-project-load", usage: ["akasha authorize-rust-project-load [repo] [--json]"], summary: "allow Rust analysis to run this repository's build scripts and macros", repo: true,
    optional: [json], writes: `a trust record for the current repository state under ${STATE}`, example: ["akasha authorize-rust-project-load . --json"] },
  { verb: "custom", usage: ["akasha custom list|show <name>|validate <file>|preview <name|file> [--params <file>]|save <file>|execute <PATCHPLAN-...>|verify <CUSTOMRECEIPT-...>|delete <name> [--json]"],
    summary: "repository-scoped compositions of one to four operations",
    optional: [{ flag: "--repo", arg: "<path>", text: "repository (default: current directory)" }, { flag: "--params", arg: "<file.json>", text: "with `preview`: typed parameter values" },
      { flag: "--retry-of-request", arg: "<requestId>", text: "with `preview`: retry a refused request after authorization" },
      { flag: "--repository", text: "with `save`: store the definition in the repository" }, { flag: "--approve-repository-write", text: "with `save --repository` or `delete`: allow that repository write" }, json],
    writes: `definitions and plans under ${STATE}; \`custom execute\` writes the planned files`, example: ["akasha custom preview normalize-event-dispatch-v3 --params params.json --json"] },
  { verb: "mcp", usage: ["akasha mcp [--surface default|full] [--repo <path>] [--run <runRoot>]"], summary: "start the MCP server over stdio",
    optional: [{ flag: "--surface", arg: "<default|full>", text: "default: discover and scan; full: all enabled tools" }, { flag: "--repo", arg: "<path>", text: "bind a repository at start; otherwise the folder the server starts in, or akasha_scan with repoPath" }, { flag: "--run", arg: "<runRoot>", text: "fallback run root" }],
    writes: "nothing until a tool call asks for it", example: ["akasha mcp"] },
  { verb: "change", usage: ['akasha change reorder [file] <name> "first, second"'], summary: "reorder arguments across a trusted Git checkout and save the check result",
    writes: "tracked source files and a local check receipt", example: ['akasha change reorder choose "right, left"'] },
  { verb: "connect", usage: ["akasha connect [--apply] [--json]", "akasha connect claude-code|codex|status|remove <client> [--apply] [--json]"], summary: "preview the project AGENTS.md note or register the MCP server",
    optional: [{ flag: "--apply", text: "make the change; without it, connect only prints the client command" }, json],
    writes: "with --apply, the project note or the named client configuration", example: ["akasha connect claude-code --apply"] },
  { verb: "demo", usage: ["akasha demo start [--render] [--no-open] [--json]", "akasha demo reset <rename|move|contract|f2|custom|unknown|all> [--json]"], summary: "copy, index, and optionally render the packaged demo repository",
    optional: [{ flag: "--render", text: "with `start`: open the Mosaic" }, { flag: "--no-open", text: "do not open a browser" }, { flag: "--demo-home", arg: "<dir>", text: "demo location (default ~/.akasha/demo)" }, json],
    writes: "a fresh demo repository at ~/.akasha/demo/akasha-v1-demo and its index", example: ["akasha demo start --no-open --json"] },
  { verb: "doctor", usage: ["akasha doctor [--repo <path>] [--json|--agent|--deepscan]"], summary: "check the environment and the current index; one status line, or the JSON runbook with --json",
    optional: [{ flag: "--repo", arg: "<path>", text: "repository (default: current directory)" }, { flag: "--agent", text: "print per-OS fix commands; exit 2 on a failed check" }, { flag: "--deepscan", text: "check deep-scan prerequisites; exit 2 if one is missing" }, { flag: "--json", text: "accepted; JSON is the default output" }],
    writes: "nothing", example: ["akasha doctor"] },
  { verb: "agent-scan", usage: ["akasha agent-scan [--repo <path>] [--allow-network true] [--allow-degraded]"], summary: "scan into <repo>/.akasha/topology for the who-calls family",
    optional: [{ flag: "--repo", arg: "<path>", text: "repository (default: current directory)" }, { flag: "--allow-network", arg: "true", text: "allow analyzer downloads" }, { flag: "--allow-degraded", text: "scan even when every language would be lexical" }],
    writes: "a run root under <repo>/.akasha/topology/", example: ["akasha agent-scan --repo ."] },
  { verb: "who-calls", usage: ["akasha who-calls [--run <runRoot>] --file <f> --line <l>"], summary: "proven callers; also references, what-it-calls, reachability, summary, definition, who-implements",
    required: [{ flag: "--file", arg: "<f>", text: "file of the definition" }, { flag: "--line", arg: "<l>", text: "line of the definition" }],
    optional: [{ flag: "--run", arg: "<runRoot>", text: "index to read. Without it, reads <cwd>/.akasha/topology, which only agent-scan writes. After `akasha init`, pass index.runRoot from `akasha status --json`" },
      { flag: "--symbol", arg: "<symbolId>", text: "locate the symbol by id instead of --file and --line" }, { flag: "--limit", arg: "<n>", text: "cap returned rows" }],
    writes: "nothing", example: ["akasha who-calls --run <runRoot> --file src/api.ts --line 12"] },
  { verb: "render-pack", usage: ["akasha render-pack <runRoot>"], summary: "compile the render-pack/v1 projection of a run root", writes: "render-pack files inside the run root", example: ["akasha render-pack <runRoot>"] },
  { verb: "claude", usage: ["akasha claude install [--with-mcp]"], summary: "write the Akasha skill into this repository's .claude/ (use `akasha connect` for MCP)",
    optional: [{ flag: "--with-mcp", text: "source checkouts only: also write .mcp.json" }], writes: ".claude/ in the current repository", example: ["akasha claude install"] },
  { verb: "live-install", usage: ["akasha live-install [--run <runRoot>] --lang <ts|py|rust> --yes"], summary: "wire session hooks; refuses a run root with no CALLS layer",
    required: [{ flag: "--lang", arg: "<ts|py|rust>", text: "language" }, { flag: "--yes", text: "confirm the settings write" }], optional: [{ flag: "--run", arg: "<runRoot>", text: "run root" }],
    writes: "Claude Code hook settings", example: ["akasha live-install --lang ts --yes"] },
  { verb: "live-doctor", usage: ["akasha live-doctor --yes"], summary: "repair live hook configuration", required: [{ flag: "--yes", text: "confirm the repair" }],
    writes: "Claude Code hook settings, after a backup", example: ["akasha live-doctor --yes"] },
  { verb: "live-log", usage: ["akasha live-log [--json]"], summary: "every live hook event, with a diagnosis when none fired", optional: [json], writes: "nothing", example: ["akasha live-log"] },
  { verb: "ui", usage: ["akasha ui [--repo <path>] [--run <runRoot>] [--port 7331] [--no-open]"], summary: "open or start the local Mosaic server",
    optional: [{ flag: "--repo", arg: "<path>", text: "repository (default: current directory)" }, { flag: "--run", arg: "<runRoot>", text: "run root to serve" }, { flag: "--port", arg: "<n>", text: "port (default 7331); honored even when a UI already runs on another port; a port held by another process fails as UI_PORT_IN_USE" }, { flag: "--no-open", text: "do not open a browser" }],
    writes: "a server marker under ~/.akasha/ui-runtime/", example: ["akasha ui --no-open"] },
];

export const CALL_GRAPH_VERBS = ["who-calls", "who-implements", "references", "what-it-calls", "reachability", "summary", "definition"];

export function findVerbHelp(verb: string): VerbHelp | undefined {
  const key = verb === "discover" ? "explore" : CALL_GRAPH_VERBS.includes(verb) ? "who-calls" : verb;
  return CLI_VERBS.find((entry) => entry.verb === key);
}

const pad = (left: string, width: number) => (left.length >= width ? left + "  " : left.padEnd(width));
function flagRows(title: string, rows: FlagHelp[]): string[] {
  if (!rows.length) return [];
  return [title, ...rows.map((row) => `  ${pad(row.arg ? `${row.flag} ${row.arg}` : row.flag, 26)}${row.text}`)];
}

const reorderChecks = [
  "Before DONE, reorder checks the edits and saves a receipt with the command, output, exit code and file hashes.",
  "  TypeScript runs a tsc type check on edited files with explicit flags instead of tsconfig.json.",
  "    --noEmit --strict --moduleResolution nodenext --module nodenext --target es2022 --allowImportingTsExtensions --skipLibCheck",
  "  Rust runs cargo check --workspace --tests --offline --message-format=short without running tests.",
  "  Python gets a syntax check, not a type check. Akasha uses compile() on each edited file.",
  "macOS is untested.",
  "",
];

export function renderVerbHelp(entry: VerbHelp): string {
  const optional = [...(entry.repo ? [{ flag: "--repo", arg: "<path>", text: "repository; same as [repo] (default: current directory)" }] : []), ...(entry.optional ?? [])];
  return [
    "Usage:", ...entry.usage.map((line) => `  ${line}`), "", entry.summary[0]!.toUpperCase() + entry.summary.slice(1) + ".", "",
    ...(entry.verb === "change" ? reorderChecks : []),
    ...flagRows("Required:", entry.required ?? []), ...flagRows("Optional:", optional), "",
    `Writes: ${entry.writes}.`, ...(entry.writes.includes("~/.akasha") ? ["AKASHA_STATE_ROOT, when set, replaces ~/.akasha."] : []), "", "Example:", ...entry.example.map((line) => `  ${line}`),
  ].join("\n");
}

export function renderTopHelp(version: string): string {
  const rows = CLI_VERBS.flatMap((entry) => entry.usage.map((line, index) => index === 0 ? `  ${pad(line, 66)}${entry.summary}` : `  ${line}`));
  return [`akasha-cli ${version} is a local, deterministic structural execution layer for coding agents.`, "", ...rows, "", ...reorderChecks,
    "  Run `akasha <verb> --help` for one verb's flags, outputs, and an example.",
    "  Plans, receipts, and the index live under ~/.akasha unless AKASHA_STATE_ROOT is set."].join("\n");
}
