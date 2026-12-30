/**
 * Transplant MCP Tools v0 — ToolSpec pattern for transplant slice operations.
 *
 * Bounded, not complete, not turnkey, verified artifacts only,
 * decisions are agent judgment.
 */
import {
  createSession,
  expandSession,
  excludeFromSession,
  decideInSession,
  getSessionStatus,
  listSessions,
} from "./lib/transplant-session-store-v0";
import { buildManifest, buildManifestMd } from "./lib/transplant-manifest-v0";
import { TRANSPLANT_CAVEAT } from "./lib/transplant-slice-registry-v0";
import type { SessionDecisionState, TraversalMode } from "./lib/transplant-slice-registry-v0";

type ToolSpec = { name: string; description: string; inputSchema: Record<string, any>; handler: (input: any) => any };

function maybeString(obj: any, key: string): string | undefined {
  const v = obj?.[key];
  return typeof v === "string" ? v : undefined;
}

export function createTransplantMcpTools(resolveRunRoot: () => string): ToolSpec[] {
  return [
    {
      name: "transplant_create",
      description: `Create a transplant slice session. ${TRANSPLANT_CAVEAT}`,
      inputSchema: {
        type: "object",
        properties: {
          symbolId: { type: "string", description: "Seed symbol ID" },
          filePath: { type: "string", description: "Seed file path (alternative to symbolId)" },
          line: { type: "number", description: "Seed line number (with filePath)" },
          column: { type: "number", description: "Seed column (optional)" },
          mode: { type: "string", enum: ["calls_first", "calls_plus_resolved_reference_usage"], description: "Traversal mode (default: calls_first)" },
          includeDataRays: { type: "boolean", description: "Include data ray closure" },
        },
      },
      handler(input: any) {
        const runRoot = resolveRunRoot();
        const seeds = input.symbolId
          ? [{ symbolId: input.symbolId }]
          : input.filePath ? [{ filePath: input.filePath, line: input.line, column: input.column }] : [];
        if (seeds.length === 0) return { error: "provide symbolId or filePath+line" };
        const session = createSession({
          runRoot,
          seeds,
          mode: (input.mode ?? "calls_first") as TraversalMode,
          includeDataRays: input.includeDataRays,
        });
        return {
          sessionId: session.sessionId,
          symbol_members: session.slice.symbol_members.length,
          file_members: session.slice.file_members.length,
          frontier: session.slice.frontier.length,
          tier: session.slice.tier_header,
          density: session.slice.walk_density_disclosure,
          canPresentAsCompleteGraph: false,
          caveat: session.slice.caveat,
          investigate: { use: "symbol_definition, who_calls, references to inspect members and frontier" },
        };
      },
    },
    {
      name: "transplant_expand",
      description: `Expand a transplant session with additional symbol IDs. Agent additions are labeled agent_judgment. ${TRANSPLANT_CAVEAT}`,
      inputSchema: {
        type: "object",
        required: ["sessionId", "symbolIds"],
        properties: {
          sessionId: { type: "string" },
          symbolIds: { type: "array", items: { type: "string" } },
          note: { type: "string" },
        },
      },
      handler(input: any) {
        const runRoot = resolveRunRoot();
        const session = expandSession(runRoot, input.sessionId, input.symbolIds ?? [], input.note ?? "expanded by agent");
        return { sessionId: session.sessionId, symbol_members: session.slice.symbol_members.length, file_members: session.slice.file_members.length, frontier: session.slice.frontier.length, canPresentAsCompleteGraph: false };
      },
    },
    {
      name: "transplant_exclude",
      description: `Exclude symbols from the transplant session. History preserved. ${TRANSPLANT_CAVEAT}`,
      inputSchema: {
        type: "object",
        required: ["sessionId", "symbolIds"],
        properties: {
          sessionId: { type: "string" },
          symbolIds: { type: "array", items: { type: "string" } },
          note: { type: "string" },
        },
      },
      handler(input: any) {
        const runRoot = resolveRunRoot();
        const session = excludeFromSession(runRoot, input.sessionId, input.symbolIds ?? [], input.note ?? "excluded by agent");
        return { sessionId: session.sessionId, symbol_members: session.slice.symbol_members.length, excluded: session.excludes.length, canPresentAsCompleteGraph: false };
      },
    },
    {
      name: "transplant_decide",
      description: `Decide on a frontier item (undecided/included/excluded/marked_rewire). Decisions are agent judgment. ${TRANSPLANT_CAVEAT}`,
      inputSchema: {
        type: "object",
        required: ["sessionId", "frontierId", "state"],
        properties: {
          sessionId: { type: "string" },
          frontierId: { type: "string" },
          state: { type: "string", enum: ["undecided", "included", "excluded", "marked_rewire"] },
          note: { type: "string" },
        },
      },
      handler(input: any) {
        const runRoot = resolveRunRoot();
        const session = decideInSession(runRoot, input.sessionId, input.frontierId, input.state as SessionDecisionState, input.note ?? "");
        return { sessionId: session.sessionId, decisions: session.decisions.length, canPresentAsCompleteGraph: false };
      },
    },
    {
      name: "transplant_status",
      description: `Get transplant session status or list all sessions. ${TRANSPLANT_CAVEAT}`,
      inputSchema: {
        type: "object",
        properties: { sessionId: { type: "string", description: "Omit to list all sessions" } },
      },
      handler(input: any) {
        const runRoot = resolveRunRoot();
        if (!input.sessionId) return { sessions: listSessions(runRoot), canPresentAsCompleteGraph: false };
        const session = getSessionStatus(runRoot, input.sessionId);
        if (!session) return { error: "session not found" };
        return {
          sessionId: session.sessionId,
          created_at: session.created_at,
          updated_at: session.updated_at,
          symbol_members: session.slice.symbol_members.length,
          file_members: session.slice.file_members.length,
          frontier: session.slice.frontier.length,
          decisions: session.decisions.length,
          canPresentAsCompleteGraph: false,
        };
      },
    },
    {
      name: "transplant_manifest",
      description: `Generate the transplant manifest for a session. ${TRANSPLANT_CAVEAT}`,
      inputSchema: {
        type: "object",
        required: ["sessionId"],
        properties: {
          sessionId: { type: "string" },
          format: { type: "string", enum: ["json", "markdown"], description: "Output format (default: json)" },
        },
      },
      handler(input: any) {
        const runRoot = resolveRunRoot();
        const session = getSessionStatus(runRoot, input.sessionId);
        if (!session) return { error: "session not found" };
        const manifest = buildManifest(session);
        if (input.format === "markdown") return { markdown: buildManifestMd(manifest), canPresentAsCompleteGraph: false };
        return manifest;
      },
    },
  ];
}
