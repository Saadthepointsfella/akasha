import { REQUIREMENTS, type ToolRequirement } from "./akasha-requirements-registry-v0";

export type OnboardCapabilityId =
  | "blast_radius"
  | "packets_orientation"
  | "transplant"
  | "fill_verify"
  | "gaps_unknowns"
  | "setup";

export type OnboardMaturity = "shipped" | "usable_but_rough_cli_first" | "operator_only";

export interface OnboardCapability {
  id: OnboardCapabilityId;
  name: string;
  one_liner: string;
  what_you_can_ask: string;
  maturity: OnboardMaturity;
  requires: readonly ToolRequirement[];
  entry_action: string;
}

function requirement(tool: string): ToolRequirement {
  const found = REQUIREMENTS.find((candidate) => candidate.tool === tool);
  if (!found) throw new Error(`Unknown Akasha requirement reference: ${tool}`);
  return found;
}

// These are object references into the requirements registry. The onboarding registry never
// restates probe, install, degradation, or consent facts.
const CORE_RUNTIME_REQUIREMENTS = Object.freeze([
  requirement("node"),
  requirement("pnpm"),
  requirement("git"),
]);

export const ONBOARD_TOUR_COPY = Object.freeze({
  greeting: "Welcome to Akasha. Here are the six doors that are real in this checkout.",
  pick: "Pick one, or point me at a repo.",
  ready_now: "ready now",
  needs_prefix: "needs",
});

export const AKASHA_EXAMPLE_QUESTIONS = Object.freeze([
  "Give me the orientation packet for this scan.",
  "What is the verified blast radius of <symbol-or-file>?",
  "Which explicit unknowns are nearest to <file-or-module>?",
]);

export const ONBOARD_CAPABILITIES: readonly OnboardCapability[] = Object.freeze([
  {
    id: "blast_radius",
    name: "Blast radius / change context",
    one_liner: "Ask what a change can affect, then walk only verified callers, callees, data touches, and explicit gaps.",
    what_you_can_ask: "Point at a function, file, symbol, model, or table and ask what could move with it. Akasha returns ranked verified context and names what its static evidence cannot prove.",
    maturity: "shipped",
    requires: CORE_RUNTIME_REQUIREMENTS,
    entry_action: "akasha.change_criterion_context",
  },
  {
    id: "packets_orientation",
    name: "Packets / orientation",
    one_liner: "Get a compact map of a scanned repository before choosing where to drill down.",
    what_you_can_ask: "Ask what data objects, hot files, symbols, evidence tiers, and unknown roles define this scan. Use the packet as a routing map, then open a narrower evidence-backed tool.",
    maturity: "shipped",
    requires: CORE_RUNTIME_REQUIREMENTS,
    entry_action: "akasha.orientation",
  },
  {
    id: "transplant",
    name: "Transplant",
    one_liner: "Draft a bounded, evidence-linked code slice without pretending it is a complete or turnkey migration.",
    what_you_can_ask: "Choose a symbol or source location and inspect the call/reference frontier around it. Today the dependable entry is the CLI, and every frontier decision stays explicit in an additive session manifest.",
    maturity: "usable_but_rough_cli_first",
    requires: CORE_RUNTIME_REQUIREMENTS,
    entry_action: "pnpm akasha:transplant:v0 create --target <runRoot> --seed <symbolId>",
  },
  {
    id: "fill_verify",
    name: "Fill / propose / verify",
    one_liner: "Inspect evidence gaps and, for operators, stage hypotheses through explicit rescan and review gates.",
    what_you_can_ask: "Start with the read-only gap inventory to see which classes are eligible and how they can be confirmed. Actual fill is operator-only: it writes inferred sidecars and requires an explicit compare, keep, discard, or promotion decision.",
    maturity: "operator_only",
    requires: CORE_RUNTIME_REQUIREMENTS,
    entry_action: "pnpm akasha:gaps:v0 -- --repo <runRoot>",
  },
  {
    id: "gaps_unknowns",
    name: "Gaps / unknowns",
    one_liner: "Find where static analysis stopped, especially near the code or data surface you plan to change.",
    what_you_can_ask: "Ask for unknowns near a file or symbol instead of treating missing edges as absence. Akasha ranks explicit gaps and preserves their evidence role and verification ceiling.",
    maturity: "shipped",
    requires: CORE_RUNTIME_REQUIREMENTS,
    entry_action: "akasha.unknowns_near",
  },
  {
    id: "setup",
    name: "Setup",
    one_liner: "See which language toolchains are ready, installable, or manual before the first scan.",
    what_you_can_ask: "Ask for the live stack menu, each missing toolchain's degradation, and the consent-aware install path. Then verify any installed stack and follow the reported scan-and-serve golden path.",
    maturity: "shipped",
    requires: CORE_RUNTIME_REQUIREMENTS,
    entry_action: "akasha.setup_status",
  },
]);

export interface CapabilityReadiness {
  state: "ready_now" | "needs";
  missing: readonly string[];
  label: string;
}

export function capabilityReadiness(
  capability: OnboardCapability,
  setupStatus: Record<string, any>,
): CapabilityReadiness {
  const missing = capability.requires
    .filter((req) => req.stack === "core"
      ? setupStatus.core?.[req.tool]?.status !== "ok"
      : setupStatus.stacks?.[req.tool]?.state !== "ready")
    .map((req) => req.tool);

  return missing.length === 0
    ? { state: "ready_now", missing, label: ONBOARD_TOUR_COPY.ready_now }
    : { state: "needs", missing, label: `${ONBOARD_TOUR_COPY.needs_prefix} ${missing.join(", ")}` };
}

export function renderOnboardTour(
  setupStatus: Record<string, any>,
  orientation: Record<string, any>,
): string {
  const targetId = String(orientation.envelope?.targetId ?? "unknown scan");
  const dataObjectCount = Array.isArray(orientation.dataMap?.dataObjects) ? orientation.dataMap.dataObjects.length : 0;
  const unknownCount = Number(orientation.dataMap?.totalUnknowns ?? 0);
  const lines = [
    ONBOARD_TOUR_COPY.greeting,
    "",
    `Current scan: ${targetId} (${dataObjectCount} data objects; ${unknownCount} explicit unknowns).`,
    "",
  ];

  for (const [index, capability] of ONBOARD_CAPABILITIES.entries()) {
    const readiness = capabilityReadiness(capability, setupStatus);
    lines.push(
      `${index + 1}. ${capability.name}`,
      `   ${capability.one_liner}`,
      `   readiness: ${readiness.label}`,
      `   maturity: ${capability.maturity}`,
      "",
    );
  }
  lines.push(ONBOARD_TOUR_COPY.pick);
  return lines.join("\n");
}

export function renderCapabilityEntry(
  id: OnboardCapabilityId,
  setupStatus: Record<string, any>,
): string {
  const capability = ONBOARD_CAPABILITIES.find((candidate) => candidate.id === id);
  if (!capability) throw new Error(`Unknown onboarding capability: ${id}`);
  const readiness = capabilityReadiness(capability, setupStatus);
  return [
    capability.name,
    capability.what_you_can_ask,
    `readiness: ${readiness.label}`,
    `maturity: ${capability.maturity}`,
    `entry action: ${capability.entry_action}`,
  ].join("\n");
}

export function renderAkashaExampleQuestions(): string {
  return [
    "Try these next:",
    ...AKASHA_EXAMPLE_QUESTIONS.map((question, index) => `${index + 1}. ${question}`),
  ].join("\n");
}

export function capabilitiesPayload(setupStatus: Record<string, any>): Record<string, unknown> {
  return {
    schemaVersion: "akasha.capabilities.v0",
    capabilities: ONBOARD_CAPABILITIES.map((capability) => ({
      id: capability.id,
      name: capability.name,
      one_liner: capability.one_liner,
      what_you_can_ask: capability.what_you_can_ask,
      maturity: capability.maturity,
      requires: capability.requires.map((requirement) => ({
        stack: requirement.stack,
        tool: requirement.tool,
        state: requirement.stack === "core"
          ? setupStatus.core?.[requirement.tool]?.status ?? "unknown"
          : setupStatus.stacks?.[requirement.tool]?.state ?? "unknown",
      })),
      entry_action: capability.entry_action,
      readiness: capabilityReadiness(capability, setupStatus),
    })),
    setup_status: setupStatus,
    canPresentAsCompleteGraph: false,
  };
}
