import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createAgentContextAssembler, parseTargetArgs, type AgentContextAssemblerOptions } from "./agent-context-packet-assembler";
import { createAkashaReadOnlyMcpTools } from "./akasha-readonly-mcp-v0";

const ROOT = process.cwd();
function parseArgs(): any {
  const targetOptions = parseTargetArgs();
  let outDir = path.join(ROOT, "agent-context-readiness/mcp-v0");
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--out") outDir = path.isAbsolute(args[i + 1]) ? args[i + 1] : path.join(ROOT, args[i + 1]);
  }
  return { targetOptions, outDir };
}

let OUT_DIR = path.join(ROOT, "agent-context-readiness/mcp-v0");
const REQUIRED_CAVEATS = [
  "Static evidence only.",
  "Not runtime proof.",
  "Not safe-edit proof.",
  "Not a complete dependency graph.",
  "Unknown means not determined from available accepted artifacts.",
];

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function encodeMessage(message: any): Buffer {
  return Buffer.from(`${JSON.stringify(message)}\n`, "utf8");
}

function extractMessages(buffer: Buffer): { messages: any[]; rest: Buffer } {
  const messages: any[] = [];
  let rest = buffer;
  while (true) {
    const newlineIndex = rest.indexOf(0x0a);
    if (newlineIndex === -1) return { messages, rest };
    const line = rest.subarray(0, newlineIndex).toString("utf8").replace(/\r$/, "").trim();
    rest = rest.subarray(newlineIndex + 1);
    if (line.length === 0) continue;
    messages.push(JSON.parse(line));
  }
}

async function smokeServerStarts(options: AgentContextAssemblerOptions): Promise<any> {
  return await new Promise((resolve, reject) => {
    const scriptArgs = ["akasha:mcp:context:v0"];
    if (options.target || options.manifest) {
      scriptArgs.push("--");
      if (options.target) scriptArgs.push("--target", options.target);
      if (options.manifest) scriptArgs.push("--manifest", options.manifest);
    }
    const child = spawn("cmd", ["/c", "pnpm", ...scriptArgs], {
      cwd: ROOT,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = Buffer.alloc(0);
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`MCP server initialize timed out. stderr=${stderr}`));
    }, 10000);
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.stdout.on("data", (chunk) => {
      output = Buffer.concat([output, chunk]);
      const parsed = extractMessages(output);
      output = parsed.rest;
      const initialize = parsed.messages.find((message) => message.id === 1);
      if (initialize) {
        clearTimeout(timer);
        child.kill();
        resolve(initialize);
      }
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.stdin.write(
      encodeMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "akasha-smoke", version: "0.0.1" },
        },
      }),
    );
  });
}

function flattenVisibleStrings(value: any, pathParts: string[] = []): Array<{ path: string; value: string }> {
  if (typeof value === "string") {
    const key = pathParts.join(".");
    if (key.includes("forbiddenClaims") || key.includes("claimSemantics") || key.includes("forbiddenPositiveLabelScan")) return [];
    return [{ path: key, value }];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => flattenVisibleStrings(item, [...pathParts, String(index)]));
  }
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) => flattenVisibleStrings(item, [...pathParts, key]));
  }
  return [];
}

function scanForbiddenPositiveLabels(forbiddenClaims: string[], outputs: Record<string, any>): any[] {
  const allowedNegatedFragments = [
    "Not runtime lineage",
    "Not safe-edit proof",
    "Not a complete dependency graph",
    "not a complete dependency graph",
    "does not mean unused",
    "does not prove unused",
    "do not infer",
    "Do not infer",
    "not a verdict",
    "not a confirmed gap",
    "not proof",
    "not runtime",
    "not safe-edit",
    "not determined",
    "not app-run behavior",
    "Review candidate only. Not a security verdict.",
  ];
  const hits: any[] = [];
  for (const [toolName, output] of Object.entries(outputs)) {
    for (const entry of flattenVisibleStrings(output)) {
      for (const term of forbiddenClaims) {
        if (!entry.value.toLowerCase().includes(term.toLowerCase())) continue;
        if (allowedNegatedFragments.some((fragment) => entry.value.includes(fragment))) continue;
        hits.push({ toolName, path: entry.path, term, value: entry.value });
      }
    }
  }
  return hits;
}

function hasRequiredCaveats(packet: any): boolean {
  return REQUIRED_CAVEATS.every((caveat) => Array.isArray(packet.caveats) && packet.caveats.includes(caveat));
}

function mainDirectSmoke(options: AgentContextAssemblerOptions): any {
  const assembler = createAgentContextAssembler(options);
  const tools = createAkashaReadOnlyMcpTools(options);
  const toolMap = new Map(tools.map((tool) => [tool.name, tool]));
  const ray = assembler.data.dataRays.find((row: any) => assembler.data.review.reviewCandidates.some((candidate: any) => candidate.targetType === "data_ray" && candidate.targetId === row.ray_id)) || assembler.data.dataRays[0];
  const candidate = (ray ? assembler.data.review.reviewCandidates.find((row: any) => row.targetType === "data_ray" && row.targetId === ray.ray_id) : undefined) || assembler.data.review.reviewCandidates[0];
  const fileId = ray?.from_file_id || assembler.data.fileTiles[0]?.file_id;
  const dataObjectId = ray?.to_data_object_id || assembler.data.dataStars[0]?.data_object_id;
  const contextTarget = ray?.ray_id ? { type: "data_ray", id: ray.ray_id } : fileId ? { type: "file", id: fileId } : { type: "repo", id: "repo" };
  const evidenceTargetId = ray?.ray_id || fileId || "repo";

  const calls: Array<{ name: string; args: any }> = [
    { name: "akasha.get_repo_summary", args: {} },
    { name: "akasha.list_review_candidates", args: { limit: 5 } },
    { name: "akasha.get_unknowns", args: {} },
    { name: "akasha.get_context_packet", args: contextTarget },
    { name: "akasha.explain_evidence_chain", args: { targetId: evidenceTargetId } },
  ];
  if (fileId) calls.splice(1, 0, { name: "akasha.get_file_context", args: { fileId } });
  if (dataObjectId) calls.splice(fileId ? 2 : 1, 0, { name: "akasha.get_data_object_context", args: { dataObjectId } });
  if (ray?.ray_id) calls.splice((fileId ? 1 : 0) + (dataObjectId ? 1 : 0) + 1, 0, { name: "akasha.get_data_ray_context", args: { dataRayId: ray.ray_id } });
  if (candidate) calls.splice(5, 0, { name: "akasha.get_review_candidate", args: { candidateId: candidate.candidateId } });

  const outputs: Record<string, any> = {};
  for (const call of calls) {
    const tool = toolMap.get(call.name);
    if (!tool) throw new Error(`Missing tool: ${call.name}`);
    outputs[call.name] = tool.handler(call.args);
  }

  const caveatFailures = Object.entries(outputs)
    .filter(([, output]) => !hasRequiredCaveats(output))
    .map(([name]) => name);
  const sourceArtifactFailures = Object.entries(outputs)
    .filter(([, output]) => !Array.isArray(output.sourceArtifacts) || output.sourceArtifacts.length === 0)
    .map(([name]) => name);
  const forbiddenPositiveLabelsDetected = scanForbiddenPositiveLabels(assembler.constants.FORBIDDEN_CLAIMS, outputs);
  const mutationTools = tools.map((tool) => tool.name).filter((name) => /edit|mutat|delete|remove|write|fix|apply/i.test(name));
  const acceptedDataRayCountMatchesTargetSummary = assembler.data.summary.data_ray_count === assembler.data.dataRays.length;

  return {
    tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    sampleInputs: calls,
    outputs,
    checks: {
      toolCount: tools.length,
      caveatFailures,
      sourceArtifactFailures,
      forbiddenPositiveLabelsDetected,
      mutationTools,
      acceptedDataRayCountMatchesTargetSummary,
    },
  };
}

async function main(): Promise<void> {
  const parsed = parseArgs();
  OUT_DIR = parsed.outDir;
  ensureDir(OUT_DIR);
  const direct = mainDirectSmoke(parsed.targetOptions);
  const serverInitialize = await smokeServerStarts(parsed.targetOptions);
  const passed =
    serverInitialize?.result?.serverInfo?.name === "akasha-readonly-context" &&
    direct.checks.toolCount === 9 &&
    direct.checks.caveatFailures.length === 0 &&
    direct.checks.sourceArtifactFailures.length === 0 &&
    direct.checks.forbiddenPositiveLabelsDetected.length === 0 &&
    direct.checks.mutationTools.length === 0 &&
    direct.checks.acceptedDataRayCountMatchesTargetSummary === true;

  const summary = {
    verdict: passed ? "READ_ONLY_MCP_V0_READY" : "NEEDS_MCP_TOOL_WRAPPER_FIX",
    serverInitialize,
    checks: direct.checks,
    toolNames: direct.tools.map((tool: any) => tool.name),
  };

  fs.writeFileSync(path.join(OUT_DIR, "sample-mcp-tool-outputs.json"), `${JSON.stringify(direct, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(OUT_DIR, "mcp-v0-smoke-report.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  fs.writeFileSync(
    path.join(OUT_DIR, "README.md"),
    `# Akasha Read-Only MCP Server v0

## Command

\`\`\`json
{
  "mcpServers": {
    "akasha-readonly-context": {
      "command": "cmd",
      "args": ["/c", "pnpm", "akasha:mcp:context:v0"],
      "cwd": ROOT.replace(/\\/g, "/")
    }
  }
}
\`\`\`

## Exposed Tools

${direct.tools.map((tool: any) => `- ${tool.name}`).join("\n")}

## Guardrails

This server is read-only. It exposes context packets only. It does not expose mutation, edit, deletion, remediation, or AI-fill tools.

Every packet includes static-evidence caveats and forbidden-claim boundaries.
`,
    "utf8",
  );

  console.log(JSON.stringify(summary, null, 2));
  if (!passed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
