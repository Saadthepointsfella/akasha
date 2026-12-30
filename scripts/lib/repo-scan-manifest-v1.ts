import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { validateBuildMetadata } from "./build-metadata-v2.mjs";
import { terminalExitCode, type RepositoryTerminalState } from "./real-repo-scan-policy-v1";

export const REPO_SCAN_MANIFEST_FILE = "repo-scan-manifest.v0.json";
export const REPO_SCAN_MANIFEST_V1 = "akasha.repo_scan_manifest.v1" as const;
export const SUSPECT_EMPTY_CALLS_SYMBOL_THRESHOLD = 500;

export type ManifestFlag =
  | "LEGACY_UNSTAMPED"
  | "UNPINNED_SOURCE"
  | "UNBUNDLED_PIPELINE"
  | "SUSPECT_EMPTY_CALLS"
  | "MANIFEST_MISSING"
  | "MANIFEST_INVALID"
  | "SCAN_INCOMPLETE";

export type ScanManifestDiagnostic = {
  code: string;
  message: string;
  phase: string | null;
  artifact?: string;
  /** The lane that produced this diagnostic, when it came from the lane policy. */
  lane?: string;
  /** One line the user can act on, or null when nothing on their side changes the outcome. */
  nextStep?: string | null;
  /** Scan expectations v1: the check that found this gap and its evidence. */
  check?: string;
  evidence?: Record<string, unknown>;
};

export type ScanTerminalContract = {
  completionTier: "complete" | "incomplete";
  terminalState: RepositoryTerminalState;
  terminal: true;
  terminalExitCode: number;
  usableSubstrate: boolean;
  diagnostics: ScanManifestDiagnostic[];
};

export type ManifestDiagnosis = {
  schemaVersion: "akasha.repo_scan_manifest_diagnosis.v1";
  manifestPath: string;
  manifestSchemaVersion: string | null;
  citable: boolean;
  flags: ManifestFlag[];
  message: string;
  completionTier: "complete" | "incomplete" | null;
  terminalState: string | null;
  usableSubstrate: boolean | null;
  diagnostics: ScanManifestDiagnostic[];
};

export type PipelineVersion = {
  gitDescribe: string;
  bundleSha256: string;
  bundlePath: string;
  artifactKind: "cjs_bundle" | "typescript_dev_entry";
};

const slash = (value: string): string => value.replaceAll("\\", "/");

export function sha256File(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex").toUpperCase();
}

export function capturePipelineVersion(buildRoot: string, invokedEntry = process.argv[1]): PipelineVersion {
  const entry = path.resolve(invokedEntry || path.join(buildRoot, "scripts/run-akasha-repo-scan-v0.ts"));
  if (!fs.existsSync(entry)) throw new Error(`PIPELINE_ARTIFACT_MISSING: ${slash(entry)}`);
  const artifactKind = /\.cjs$/i.test(entry) ? "cjs_bundle" : "typescript_dev_entry";
  let gitDescribe: string | null = null;
  if (artifactKind === "cjs_bundle") {
    const metadataPath = path.join(path.dirname(entry), "akasha-build-metadata-v1.json");
    const metadata = fs.existsSync(metadataPath) ? JSON.parse(fs.readFileSync(metadataPath, "utf8")) : null;
    const recorded = metadata?.bundles?.[path.basename(entry)];
    const actual = sha256File(entry);
    if (metadata?.schemaVersion === "akasha.build_metadata.v2") validateBuildMetadata(metadata);
    if (!["akasha.build_metadata.v1", "akasha.build_metadata.v2"].includes(metadata?.schemaVersion) || typeof metadata?.gitDescribe !== "string" || recorded !== actual) {
      throw new Error(`PIPELINE_BUILD_METADATA_MISMATCH: ${slash(metadataPath)}`);
    }
    gitDescribe = metadata.gitDescribe;
  } else {
    // Trust only the executing product checkout for this read, not a global
    // wildcard/user Git configuration (the scan environment is intentionally clean).
    const describe = spawnSync("git", ["-c", `safe.directory=${path.resolve(buildRoot).replaceAll('\\','/')}`, "-C", buildRoot, "describe", "--always", "--dirty", "--broken"], { encoding: "utf8", windowsHide: true, shell: false });
    if (describe.status !== 0 || !String(describe.stdout).trim()) {
      throw new Error(`PIPELINE_GIT_DESCRIBE_FAILED: ${String(describe.stderr || "").trim()}`);
    }
    gitDescribe = String(describe.stdout).trim();
  }
  return {
    gitDescribe: gitDescribe!,
    bundleSha256: sha256File(entry),
    bundlePath: slash(entry),
    artifactKind,
  };
}

export function diagnoseRepoScanManifest(runRoot: string): ManifestDiagnosis {
  const manifestPath = path.join(runRoot, REPO_SCAN_MANIFEST_FILE);
  const base = { schemaVersion: "akasha.repo_scan_manifest_diagnosis.v1" as const, manifestPath: slash(manifestPath) };
  if (!fs.existsSync(manifestPath)) {
    return { ...base, manifestSchemaVersion: null, citable: false, flags: ["MANIFEST_MISSING"], message: "No repo scan manifest is present.", completionTier: null, terminalState: null, usableSubstrate: null, diagnostics: [] };
  }
  let manifest: any;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")); }
  catch (error) {
    return { ...base, manifestSchemaVersion: null, citable: false, flags: ["MANIFEST_INVALID"], message: `Manifest JSON is invalid: ${String(error)}`, completionTier: null, terminalState: null, usableSubstrate: null, diagnostics: [] };
  }
  if (manifest?.schemaVersion === "akasha.repo_scan_manifest.v0") {
    return {
      ...base,
      manifestSchemaVersion: manifest.schemaVersion,
      citable: false,
      flags: ["LEGACY_UNSTAMPED"],
      message: "LEGACY_UNSTAMPED: v0 manifests lack mandatory source and pipeline stamps; this root is usable for exploration but not citable.",
      completionTier: null,
      terminalState: null,
      usableSubstrate: null,
      diagnostics: [],
    };
  }
  if (manifest?.schemaVersion !== REPO_SCAN_MANIFEST_V1) {
    return { ...base, manifestSchemaVersion: String(manifest?.schemaVersion ?? "unknown"), citable: false, flags: ["MANIFEST_INVALID"], message: "Unrecognized repo scan manifest schema.", completionTier: null, terminalState: null, usableSubstrate: null, diagnostics: [] };
  }
  const flags = Array.isArray(manifest?.machineReadable?.flags) ? manifest.machineReadable.flags.filter((flag: unknown): flag is ManifestFlag => typeof flag === "string") : [];
  const completionTier = manifest?.completionTier === "incomplete" ? "incomplete" : manifest?.completionTier === "complete" ? "complete" : null;
  const diagnostics = Array.isArray(manifest?.diagnostics)
    ? manifest.diagnostics.filter((row: unknown): row is ScanManifestDiagnostic => Boolean(row && typeof (row as any).code === "string" && typeof (row as any).message === "string"))
    : [];
  if (completionTier === "incomplete" && !flags.includes("SCAN_INCOMPLETE")) flags.push("SCAN_INCOMPLETE");
  const complete = typeof manifest.sourceCommit === "string" && manifest.sourceCommit.length > 0
    && typeof manifest.sourceDirty === "boolean"
    && typeof manifest.capturedAt === "string" && manifest.capturedAt.length > 0
    && typeof manifest?.pipelineVersion?.gitDescribe === "string"
    && /^[0-9A-F]{64}$/i.test(String(manifest?.pipelineVersion?.bundleSha256 ?? ""));
  // An incomplete terminal manifest is valid precisely because it records which stamps/phases did
  // not complete. Missing mandatory stamps are invalid only when a manifest claims completion.
  if (!complete && completionTier !== "incomplete" && !flags.includes("MANIFEST_INVALID")) flags.push("MANIFEST_INVALID");
  const citable = completionTier !== "incomplete" && complete && manifest.sourceDirty === false && manifest?.machineReadable?.citable === true && flags.length === 0;
  const diagnosticSummary = diagnostics.length
    ? diagnostics.map((row) => `${row.code}${row.phase ? ` at ${row.phase}` : ""}: ${row.message}`).join("; ")
    : "no diagnostic detail was recorded";
  return {
    ...base,
    manifestSchemaVersion: manifest.schemaVersion,
    citable,
    flags,
    message: citable
      ? "CITABLE: clean source and pipeline stamps are complete."
      : completionTier === "incomplete"
      ? `INCOMPLETE_SCAN: the scan ended incomplete (${diagnosticSummary}). The usable substrate may be explored, but its claims are not citable.`
      : `${flags.join(", ") || "NOT_CITABLE"}: manifest is explicitly non-citable.`,
    completionTier,
    terminalState: typeof manifest?.terminalState === "string" ? manifest.terminalState : null,
    usableSubstrate: typeof manifest?.usableSubstrate === "boolean" ? manifest.usableSubstrate : null,
    diagnostics,
  };
}

export function terminalContract(input: {
  complete?: boolean;
  state?: RepositoryTerminalState;
  usableSubstrate: boolean;
  diagnostics?: ScanManifestDiagnostic[];
}): ScanTerminalContract {
  const state: RepositoryTerminalState = input.state ?? (input.complete ? "READY" : "INCOMPLETE");
  const complete = state === "READY" || state === "PARTIAL_READY" || state === "TOPOLOGY_ONLY_READY";
  return {
    completionTier: complete ? "complete" : "incomplete",
    terminalState: state,
    terminal: true,
    terminalExitCode: terminalExitCode(state),
    usableSubstrate: input.usableSubstrate,
    diagnostics: input.diagnostics ?? [],
  };
}

/** The only product write door for terminal repo-scan manifests. */
export function writeTerminalRepoScanManifest(runRoot: string, manifest: Record<string, any>): string {
  if (manifest?.schemaVersion !== REPO_SCAN_MANIFEST_V1 || manifest?.terminal !== true
    || !["complete", "incomplete"].includes(String(manifest?.completionTier))
    || !["READY", "PARTIAL_READY", "TOPOLOGY_ONLY_READY", "INCOMPLETE", "FAILED", "TIMED_OUT", "CANCELLED", "FAILED_INTERRUPTED"].includes(String(manifest?.terminalState))
    || ![0, 2, 3, 124, 130].includes(Number(manifest?.terminalExitCode))) {
    throw new Error("SCAN_TERMINAL_MANIFEST_CONTRACT_INVALID");
  }
  const manifestPath = path.join(path.resolve(runRoot), REPO_SCAN_MANIFEST_FILE);
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  const temporary = `${manifestPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  fs.renameSync(temporary, manifestPath);
  return manifestPath;
}

export function inspectEmptyCallsHealth(runRoot: string, manifest?: any): {
  suspect: boolean;
  pythonSymbols: number;
  callsEdges: number | null;
  threshold: number;
  reason: string;
} {
  const pythonSymbols = Number(manifest?.pythonSubstrateSymbolCount ?? 0);
  const summaryPath = path.join(runRoot, "calls/v1/calls_summary.json");
  let callsEdges: number | null = null;
  try {
    const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
    callsEdges = Number(summary?.byLanguage?.python?.provenEdges ?? summary?.provenCallEdges ?? 0);
  } catch { /* absence is not silently interpreted as zero */ }
  const suspect = pythonSymbols >= SUSPECT_EMPTY_CALLS_SYMBOL_THRESHOLD && callsEdges === 0;
  return {
    suspect,
    pythonSymbols,
    callsEdges,
    threshold: SUSPECT_EMPTY_CALLS_SYMBOL_THRESHOLD,
    reason: suspect
      ? `SUSPECT_EMPTY_CALLS: Python substrate has ${pythonSymbols} symbols but zero proven call edges.`
      : callsEdges === null ? "Calls summary absent or unreadable; empty-calls test not applicable." : "Empty-calls invariant passed or remained below threshold.",
  };
}

export function finalizeRepoScanManifestV1(
  manifest: any,
  runRoot: string,
  source: { sourceCommit: string | null; sourceDirty: boolean; capturedAt: string },
  pipelineVersion: PipelineVersion,
): any {
  const result = {
    ...manifest,
    schemaVersion: REPO_SCAN_MANIFEST_V1,
    scanVerdict: manifest.scanVerdict ?? manifest.verdict,
    pipelineVersion,
    sourceCommit: source.sourceCommit,
    sourceDirty: source.sourceDirty,
    capturedAt: source.capturedAt,
  };
  const health = inspectEmptyCallsHealth(runRoot, result);
  const flags: ManifestFlag[] = [];
  if (result.completionTier === "incomplete") flags.push("SCAN_INCOMPLETE");
  if (!source.sourceCommit || source.sourceDirty) flags.push("UNPINNED_SOURCE");
  if (pipelineVersion.artifactKind !== "cjs_bundle") flags.push("UNBUNDLED_PIPELINE");
  if (health.suspect) flags.push("SUSPECT_EMPTY_CALLS");
  if (flags.includes("UNPINNED_SOURCE")) result.verdict = "UNPINNED_SOURCE";
  else if (flags.includes("SUSPECT_EMPTY_CALLS")) result.verdict = "SUSPECT_EMPTY_CALLS";
  const citationStatus = flags.includes("SCAN_INCOMPLETE") ? "INCOMPLETE_SCAN"
    : flags.includes("UNPINNED_SOURCE") ? "UNPINNED_SOURCE"
    : flags.includes("SUSPECT_EMPTY_CALLS") ? "SUSPECT_EMPTY_CALLS"
    : flags.includes("UNBUNDLED_PIPELINE") ? "UNBUNDLED_PIPELINE" : "CITABLE";
  result.machineReadable = { citable: flags.length === 0, flags, citationStatus, health };
  return result;
}
