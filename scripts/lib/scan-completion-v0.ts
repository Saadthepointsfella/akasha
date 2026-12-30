import fs from "node:fs";
import path from "node:path";
import { terminalExitCode, type RepositoryTerminalState } from "./real-repo-scan-policy-v1";

export const SCAN_COMPLETION_SCHEMA_VERSION = "akasha.scan_completion.v0" as const;
export const SCAN_COMPLETION_FILE = "scan-completion.v0.json" as const;
export const SCAN_COMPLETION_EVENTS_FILE = "scan-completion-events.v0.ndjson" as const;

export type ScanCompletionComponent = {
  pass: boolean;
  evidence: Record<string, unknown>;
};

export type ScanCompletionRecord = {
  schemaVersion: typeof SCAN_COMPLETION_SCHEMA_VERSION;
  event: "SCAN_COMPLETE" | "SCAN_INCOMPLETE";
  status: "COMPLETE" | "INCOMPLETE";
  evaluatedAt: string;
  runRoot: string;
  sourceCommit: string | null;
  predicate: "stamped && citable && renderPackReady";
  components: {
    stamped: ScanCompletionComponent;
    citable: ScanCompletionComponent;
    renderPackReady: ScanCompletionComponent;
  };
  failedComponents: Array<"stamped" | "citable" | "renderPackReady">;
  canAutoboot: boolean;
  canPresentAsCompleteGraph: false;
  terminalState: RepositoryTerminalState;
  completionTier: "complete" | "incomplete";
  terminalExitCode: number;
  usableSubstrate: boolean;
  diagnostics: Array<{ code: string; message: string; phase: string | null; artifact?: string }>;
};

const slash = (value: string): string => value.replaceAll("\\", "/");

function atomicWriteJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

export function completionRecordPath(runRoot: string): string {
  return path.join(path.resolve(runRoot), SCAN_COMPLETION_FILE);
}

export function readScanCompletion(runRoot: string): ScanCompletionRecord | null {
  try {
    const value = JSON.parse(fs.readFileSync(completionRecordPath(runRoot), "utf8"));
    return value?.schemaVersion === SCAN_COMPLETION_SCHEMA_VERSION ? value as ScanCompletionRecord : null;
  } catch {
    return null;
  }
}

/**
 * Evaluate the canonical completion predicate exactly once at the scanner's summary-last manifest boundary.
 * Lane criticality is resolved before this boundary and stamped in manifest.  Optional-lane degradation
 * therefore remains boot-ready as PARTIAL_READY; this function must not independently re-grade the scan.
 */
export function emitScanCompletion(input: {
  runRoot: string;
  manifest: Record<string, any>;
  substrateDegraded: boolean;
  evaluatedAt?: string;
  diagnostics?: Array<{ code: string; message: string; phase: string | null; artifact?: string }>;
}): ScanCompletionRecord {
  const runRoot = path.resolve(input.runRoot);
  const manifestPath = path.join(runRoot, "repo-scan-manifest.v0.json");
  const renderManifestPath = path.join(runRoot, "render-pack", "v1", "render_pack_manifest.v1.json");
  const pipeline = input.manifest?.pipelineVersion;
  const stampedPass = input.manifest?.schemaVersion === "akasha.repo_scan_manifest.v1"
    && typeof input.manifest?.sourceCommit === "string"
    && typeof input.manifest?.sourceDirty === "boolean"
    && typeof input.manifest?.capturedAt === "string"
    && typeof pipeline?.gitDescribe === "string"
    && typeof pipeline?.bundleSha256 === "string";
  const citablePass = input.manifest?.machineReadable?.citable === true;
  const renderArtifactPresent = fs.existsSync(renderManifestPath);
  const renderDeclaredReady = input.manifest?.renderPackProduced === true;
  const manifestTerminalState = String(input.manifest?.terminalState ?? (input.manifest?.completionTier === "incomplete" ? "INCOMPLETE" : "READY")) as RepositoryTerminalState;
  const readyTerminalState = ["READY", "PARTIAL_READY", "TOPOLOGY_ONLY_READY"].includes(manifestTerminalState);
  const renderPackReadyPass = renderArtifactPresent && renderDeclaredReady && readyTerminalState;
  const components: ScanCompletionRecord["components"] = {
    stamped: {
      pass: stampedPass,
      evidence: {
        manifestPath: slash(manifestPath),
        schemaVersion: input.manifest?.schemaVersion ?? null,
        sourceCommitPresent: typeof input.manifest?.sourceCommit === "string",
        sourceDirtyPresent: typeof input.manifest?.sourceDirty === "boolean",
        capturedAtPresent: typeof input.manifest?.capturedAt === "string",
        pipelineVersionPresent: typeof pipeline?.gitDescribe === "string" && typeof pipeline?.bundleSha256 === "string",
      },
    },
    citable: {
      pass: citablePass,
      evidence: {
        machineReadableCitable: input.manifest?.machineReadable?.citable ?? null,
        citationStatus: input.manifest?.machineReadable?.citationStatus ?? null,
        flags: input.manifest?.machineReadable?.flags ?? [],
      },
    },
    renderPackReady: {
      pass: renderPackReadyPass,
      evidence: {
        renderPackProduced: renderDeclaredReady,
        renderPackManifestPresent: renderArtifactPresent,
        renderPackManifestPath: slash(renderManifestPath),
        requestedTierSatisfied: readyTerminalState,
        repositoryTerminalState: manifestTerminalState,
        scannerExitDisposition: `EXIT_${terminalExitCode(manifestTerminalState)}_${manifestTerminalState}`,
      },
    },
  };
  const failedComponents = (Object.entries(components) as Array<[keyof typeof components, ScanCompletionComponent]>)
    .filter(([, component]) => !component.pass)
    .map(([name]) => name);
  const canonicalComplete = failedComponents.length === 0 && readyTerminalState && input.manifest?.completionTier !== "incomplete";
  const record: ScanCompletionRecord = {
    schemaVersion: SCAN_COMPLETION_SCHEMA_VERSION,
    event: canonicalComplete ? "SCAN_COMPLETE" : "SCAN_INCOMPLETE",
    status: canonicalComplete ? "COMPLETE" : "INCOMPLETE",
    evaluatedAt: input.evaluatedAt ?? new Date().toISOString(),
    runRoot: slash(runRoot),
    sourceCommit: typeof input.manifest?.sourceCommit === "string" ? input.manifest.sourceCommit : null,
    predicate: "stamped && citable && renderPackReady",
    components,
    failedComponents,
    canAutoboot: canonicalComplete,
    canPresentAsCompleteGraph: false,
    terminalState: manifestTerminalState,
    completionTier: canonicalComplete ? "complete" : "incomplete",
    terminalExitCode: terminalExitCode(manifestTerminalState),
    usableSubstrate: input.manifest?.usableSubstrate === true,
    diagnostics: input.diagnostics ?? input.manifest?.diagnostics ?? [],
  };
  atomicWriteJson(completionRecordPath(runRoot), record);
  fs.writeFileSync(path.join(runRoot, SCAN_COMPLETION_EVENTS_FILE), `${JSON.stringify(record)}\n`, "utf8");
  return record;
}
