import { Buffer } from "node:buffer";
import { stdin, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import { createAgentContextAssembler, parseTargetArgs, type AgentContextAssemblerOptions } from "./agent-context-packet-assembler";
import { createCoverageToolSpecs } from "./mcp-coverage-tool-v0";

type JsonRpcRequest = {
  jsonrpc?: "2.0";
  id?: string | number | null;
  method?: string;
  params?: any;
};

type ToolSpec = {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
  handler: (input: any) => any;
};

const REQUIRED_CAVEATS = [
  "Static evidence only.",
  "Not runtime proof.",
  "Not safe-edit proof.",
  "Not a complete dependency graph.",
  "Unknown means not determined from available accepted artifacts.",
];

function withRequiredCaveats(packet: any): any {
  if (!packet || typeof packet !== "object") return packet;
  const existing = Array.isArray(packet.caveats) ? packet.caveats : [];
  return {
    ...packet,
    caveats: Array.from(new Set([...existing, ...REQUIRED_CAVEATS])),
  };
}

function requireString(input: any, key: string): string {
  const value = input?.[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Missing required string input: ${key}`);
  }
  return value;
}

function maybeString(input: any, key: string): string | undefined {
  const value = input?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function resolveExactlyOne(primary: string | undefined, alternate: string | undefined, primaryName: string, alternateName: string): string {
  if (primary && alternate) {
    throw new Error(`Ambiguous input: provide either ${primaryName} or ${alternateName}, not both.`);
  }
  if (primary) return primary;
  if (alternate) return alternate;
  throw new Error(`Missing input: provide ${primaryName} or ${alternateName}.`);
}

export function createAkashaReadOnlyMcpTools(options: AgentContextAssemblerOptions = {}): ToolSpec[] {
  const assembler = createAgentContextAssembler(options);
  return [
    {
      name: "akasha.get_repo_summary",
      description: "Return a read-only Akasha repository context summary with caveats.",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      handler: () => withRequiredCaveats(assembler.getRepoSummary()),
    },
    {
      name: "akasha.get_file_context",
      description: "Return read-only context for a FILE tile by fileId or exact filePath.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          fileId: { type: "string" },
          filePath: { type: "string" },
        },
      },
      handler: (input) => withRequiredCaveats(assembler.getFileContext(resolveExactlyOne(maybeString(input, "fileId"), maybeString(input, "filePath"), "fileId", "filePath"))),
    },
    {
      name: "akasha.get_data_object_context",
      description: "Return read-only context for a DATA object by dataObjectId or exact qualifiedDataObjectName.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          dataObjectId: { type: "string" },
          qualifiedDataObjectName: { type: "string" },
        },
      },
      handler: (input) => withRequiredCaveats(assembler.getDataObjectContext(resolveExactlyOne(maybeString(input, "dataObjectId"), maybeString(input, "qualifiedDataObjectName"), "dataObjectId", "qualifiedDataObjectName"))),
    },
    {
      name: "akasha.get_data_ray_context",
      description: "Return read-only context for an accepted DATA ray by dataRayId.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["dataRayId"],
        properties: { dataRayId: { type: "string" } },
      },
      handler: (input) => withRequiredCaveats(assembler.getDataRayContext(requireString(input, "dataRayId"))),
    },
    {
      name: "akasha.list_review_candidates",
      description: "List read-only review candidates. Review candidates are prompts, not verdicts.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: { limit: { type: "number", minimum: 1, maximum: 500 } },
      },
      handler: (input) => withRequiredCaveats(assembler.listReviewCandidates(typeof input?.limit === "number" ? input.limit : 50)),
    },
    {
      name: "akasha.get_review_candidate",
      description: "Return a read-only review candidate packet by candidateId.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["candidateId"],
        properties: { candidateId: { type: "string" } },
      },
      handler: (input) => {
        const packet = assembler.getReviewCandidate(requireString(input, "candidateId"));
        return withRequiredCaveats({
          ...packet,
          caveat: `${packet.caveat} Review candidate only. Not a security verdict.`,
        });
      },
    },
    {
      name: "akasha.get_unknowns",
      description: "Return known unknowns and blind spots from existing Akasha artifacts.",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      handler: () => withRequiredCaveats(assembler.getUnknowns()),
    },
    {
      name: "akasha.get_context_packet",
      description: "Return a read-only context packet by type and stable id.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["type", "id"],
        properties: {
          type: { type: "string", enum: ["repo", "file", "data_object", "data_ray", "review_candidate", "unknowns"] },
          id: { type: "string" },
        },
      },
      handler: (input) => withRequiredCaveats(assembler.getContextPacket({ type: requireString(input, "type"), id: requireString(input, "id") })),
    },
    {
      name: "akasha.explain_evidence_chain",
      description: "Resolve evidence-chain rows for a target id or explicit evidence refs.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          targetId: { type: "string" },
          evidenceRefs: {
            type: "array",
            items: {
              type: "object",
              required: ["sidecar", "evidenceId"],
              properties: {
                sidecar: { type: "string" },
                evidenceId: { type: "string" },
              },
            },
          },
        },
      },
      handler: (input) => {
        const refs = Array.isArray(input?.evidenceRefs) ? input.evidenceRefs : undefined;
        const targetId = maybeString(input, "targetId");
        if (refs && targetId) throw new Error("Ambiguous input: provide either targetId or evidenceRefs, not both.");
        if (!refs && !targetId) throw new Error("Missing input: provide targetId or evidenceRefs.");
        return withRequiredCaveats({
          packetType: "evidence_chain",
          sourceArtifacts: Object.values(assembler.paths.SOURCE_ARTIFACTS).filter((value) => typeof value === "string"),
          evidenceChain: assembler.resolveEvidenceChain(refs || targetId),
          forbiddenClaims: assembler.constants.FORBIDDEN_CLAIMS,
        });
      },
    },
    // Additive read-only coverage tools (evidence-classifier truth surface). Do not change existing tools above.
    ...createCoverageToolSpecs(options.target),
  ];
}

function jsonRpcResponse(id: string | number | null | undefined, result: any): any {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function jsonRpcError(id: string | number | null | undefined, code: number, message: string): any {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function encodeMessage(message: any): Buffer {
  // MCP stdio transport: newline-delimited JSON (one JSON-RPC object per line).
  // JSON.stringify never emits raw newlines, so each message is a single line.
  return Buffer.from(`${JSON.stringify(message)}\n`, "utf8");
}

function send(message: any): void {
  stdout.write(encodeMessage(message));
}

function handleRequest(request: JsonRpcRequest, tools: ToolSpec[]): any | undefined {
  if (!request.method) return jsonRpcError(request.id, -32600, "Invalid request: missing method.");
  if (request.method.startsWith("notifications/")) return undefined;

  if (request.method === "initialize") {
    return jsonRpcResponse(request.id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "akasha-readonly-context", version: "0.0.1" },
    });
  }

  if (request.method === "tools/list") {
    return jsonRpcResponse(request.id, {
      tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    });
  }

  if (request.method === "tools/call") {
    const name = request.params?.name;
    const args = request.params?.arguments || {};
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) return jsonRpcError(request.id, -32602, `Unknown tool: ${name}`);
    try {
      const packet = tool.handler(args);
      return jsonRpcResponse(request.id, {
        content: [{ type: "text", text: JSON.stringify(packet, null, 2) }],
        isError: false,
      });
    } catch (error) {
      return jsonRpcResponse(request.id, {
        content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
        isError: true,
      });
    }
  }

  return jsonRpcError(request.id, -32601, `Method not found: ${request.method}`);
}

function startStdioServer(options: AgentContextAssemblerOptions = {}): void {
  const tools = createAkashaReadOnlyMcpTools(options);
  let buffer = Buffer.alloc(0);

  stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      // MCP stdio transport: messages are newline-delimited JSON.
      const newlineIndex = buffer.indexOf(0x0a); // "\n"
      if (newlineIndex === -1) return;
      const line = buffer.subarray(0, newlineIndex).toString("utf8").replace(/\r$/, "").trim();
      buffer = buffer.subarray(newlineIndex + 1);
      if (line.length === 0) continue;
      try {
        const request = JSON.parse(line) as JsonRpcRequest;
        const response = handleRequest(request, tools);
        if (response) send(response);
      } catch (error) {
        send(jsonRpcError(null, -32700, error instanceof Error ? error.message : String(error)));
      }
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startStdioServer(parseTargetArgs());
}
