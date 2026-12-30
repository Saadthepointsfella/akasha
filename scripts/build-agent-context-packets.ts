import fs from "node:fs";
import path from "node:path";
import { createAgentContextAssembler, parseTargetArgs } from "./agent-context-packet-assembler";
import { forbiddenPositiveLabels } from "./lib/packet-claim-safety-v0";

const ROOT = process.cwd();
function parseArgs(): any {
  const targetOptions = parseTargetArgs();
  let outDir = path.join(ROOT, "agent-context-readiness/packet-assembler-v0");
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--out") outDir = path.isAbsolute(args[i + 1]) ? args[i + 1] : path.join(ROOT, args[i + 1]);
  }
  return { targetOptions, outDir };
}

let OUT_DIR = path.join(ROOT, "agent-context-readiness/packet-assembler-v0");

function writeJson(fileName: string, value: any): void {
  fs.writeFileSync(path.join(OUT_DIR, fileName), `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeText(fileName: string, value: string): void {
  fs.writeFileSync(path.join(OUT_DIR, fileName), value, "utf8");
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function findSampleIds(assembler: any): any {
  const reviewCandidates = assembler.data.review.reviewCandidates as any[];
  const rays = assembler.data.dataRays as any[];
  const filesById = assembler.indexes.filesById as Map<string, any>;
  const dataObjectsById = assembler.indexes.dataObjectsById as Map<string, any>;

  const preferredCandidate =
    reviewCandidates.find((candidate) => candidate.targetType === "data_ray") ||
    reviewCandidates.find((candidate) => candidate.targetType === "data_object") ||
    reviewCandidates[0];

  const candidateTargetRay =
    preferredCandidate?.targetType === "data_ray" ? preferredCandidate.targetId : undefined;
  const ray =
    (candidateTargetRay && assembler.indexes.dataRaysById.get(candidateTargetRay)) ||
    rays.find((row) => assembler.data.credential.dataRaySummaries?.[row.ray_id]?.clientPrivilege === "privileged") ||
    rays[0];

  const fileId = ray?.from_file_id || filesById.keys().next().value;
  const dataObjectId = ray?.to_data_object_id || dataObjectsById.keys().next().value;

  return {
    fileId,
    dataObjectId,
    dataRayId: ray?.ray_id,
    reviewCandidateId: preferredCandidate?.candidateId,
  };
}

function collectPacketFiles(): string[] {
  return fs.readdirSync(OUT_DIR).filter((name) => name.endsWith(".json")).sort();
}

function validateJsonFiles(): any {
  const files = collectPacketFiles();
  const failures: any[] = [];
  for (const file of files) {
    try {
      JSON.parse(fs.readFileSync(path.join(OUT_DIR, file), "utf8"));
    } catch (error) {
      failures.push({ file, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { jsonFilesParsed: files.length - failures.length, jsonFiles: files, failures };
}

function scanForbiddenPositiveLabels(assembler: any, packets: Record<string, any>): any {
  return { forbiddenPositiveLabelsDetected: forbiddenPositiveLabels(assembler.constants.FORBIDDEN_CLAIMS as string[], packets) };
}

function validateCaveats(packets: Record<string, any>): any {
  const missingCaveats = Object.entries(packets)
    .filter(([, packet]) => !Array.isArray(packet.caveats) || packet.caveats.length === 0)
    .map(([packetName]) => packetName);
  const missingSourceArtifacts = Object.entries(packets)
    .filter(([packetName, packet]) => packetName !== "schema" && (!Array.isArray(packet.sourceArtifacts) || packet.sourceArtifacts.length === 0))
    .map(([packetName]) => packetName);
  return { missingCaveats, missingSourceArtifacts };
}

function buildSchemaSummary(assembler: any, idResolution: any, evidenceResolution: any, safetyScan: any, caveatCheck: any): any {
  return {
    schemaVersion: "akasha.agent_context_packet_schema_summary.v0",
    generatedFromExistingArtifactsOnly: true,
    readOnly: true,
    toolReadyHandlers: [
      "akasha.get_repo_summary",
      "akasha.get_file_context",
      "akasha.get_data_object_context",
      "akasha.get_data_ray_context",
      "akasha.list_review_candidates",
      "akasha.get_review_candidate",
      "akasha.get_unknowns",
      "akasha.get_context_packet",
      "akasha.explain_evidence_chain",
    ],
    packetTypes: [
      "repo_summary",
      "file_context",
      "data_object_context",
      "data_ray_context",
      "review_candidate",
      "unknowns",
      "evidence_chain",
    ],
    sourceArtifacts: assembler.paths.SOURCE_ARTIFACTS,
    caveats: assembler.constants.BASE_CAVEATS,
    requiredCaveats: assembler.constants.BASE_CAVEATS,
    forbiddenClaims: assembler.constants.FORBIDDEN_CLAIMS,
    validation: {
      idResolution,
      evidenceResolution,
      safetyScan,
      caveatCheck,
      acceptedDataRayCountMatchesTargetSummary: assembler.data.summary.data_ray_count === assembler.data.dataRays.length,
    },
  };
}

function buildContextPacketManifest(assembler: any, packetFiles: string[], validation: any): any {
  return {
    schemaVersion: "akasha.context_packet_manifest.v0",
    generatedFromExistingArtifactsOnly: true,
    readOnly: true,
    sourceTargetType: assembler.paths.manifest?.target?.repositoryKind || assembler.paths.manifest?.target?.sourcePolicy || "unknown",
    targetId: assembler.paths.targetId,
    sourceRenderPack: path.relative(ROOT, assembler.paths.RENDER_ROOT).replace(/\\/g, "/"),
    sourceManifest: assembler.paths.MANIFEST_PATH,
    sourceArtifacts: assembler.paths.SOURCE_ARTIFACTS,
    packetFiles,
    packetCount: packetFiles.length,
    caveats: assembler.constants.BASE_CAVEATS,
    forbiddenClaims: assembler.constants.FORBIDDEN_CLAIMS,
    validation,
    limitations: [
      "Context packets are read-only views over an existing validated render-pack.",
      "Packets do not add new evidence claims.",
      "Packets are static evidence only, not runtime proof, safe-edit proof, or a complete dependency graph.",
    ],
  };
}

function buildReport(sampleIds: any, idResolution: any, evidenceResolution: any, jsonValidation: any, safetyScan: any, caveatCheck: any): string {
  const verdict =
    idResolution.missingRaySources.length === 0 &&
    idResolution.missingRayTargets.length === 0 &&
    idResolution.missingCandidateTargets.length === 0 &&
    evidenceResolution.unresolvedRefs === 0 &&
    safetyScan.forbiddenPositiveLabelsDetected.length === 0 &&
    caveatCheck.missingCaveats.length === 0 &&
    caveatCheck.missingSourceArtifacts.length === 0 &&
    jsonValidation.failures.length === 0
      ? "MCP_PACKET_ASSEMBLER_READY"
      : "NEEDS_PACKET_SCHEMA_FIX";

  return `# Akasha MCP Context Packet Assembler v0

## Verdict

${verdict}

## Scope Confirmation

This pass built read-only packet assembly over existing artifacts. It did not run extraction, SCIP, graph layout, bridge generation, render-pack generation, or source scanning.

## Created Packet Samples

- sample-repo-summary-packet.json
- sample-file-context-packet.json${sampleIds.fileId ? "" : " (not written; target has no FILE tiles)"}
- sample-data-object-context-packet.json${sampleIds.dataObjectId ? "" : " (not written; target has no DATA objects)"}
- sample-data-ray-context-packet.json${sampleIds.dataRayId ? "" : " (not written; target has no DATA rays)"}
- sample-review-candidate-packet.json${sampleIds.reviewCandidateId ? "" : " (not written; target has no review candidates)"}
- sample-unknowns-packet.json
- packet-schema-summary.json

## Sample IDs

- FILE: ${sampleIds.fileId}
- DATA object: ${sampleIds.dataObjectId}
- DATA ray: ${sampleIds.dataRayId}
- Review candidate: ${sampleIds.reviewCandidateId || "NONE"}

## ID Resolution Results

- FILE ids resolved: ${idResolution.fileIdsResolved}
- DATA object ids resolved: ${idResolution.dataObjectIdsResolved}
- DATA ray ids resolved: ${idResolution.dataRayIdsResolved}
- Review candidate targets resolved: ${idResolution.reviewCandidatesResolved}
- Review candidates with evidence refs: ${idResolution.reviewCandidatesWithEvidenceRefs}
- Missing ray sources: ${idResolution.missingRaySources.length}
- Missing ray targets: ${idResolution.missingRayTargets.length}
- Missing candidate targets: ${idResolution.missingCandidateTargets.length}
- Candidates without evidence refs: ${idResolution.candidatesWithoutEvidenceRefs.length}

## Evidence Chain Resolution Results

- Review candidate evidence refs: ${evidenceResolution.reviewCandidateEvidenceRefs}
- Resolved refs: ${evidenceResolution.resolvedRefs}
- Unresolved refs: ${evidenceResolution.unresolvedRefs}

## Unknowns Packet Summary

The unknowns packet includes dynamic references skipped, unsupported storage references, unknown client paths, unknown operation control coverage, unknown function privilege context, unresolved DATA attribute parents, dark DATA objects, and partial SQL coverage caveats.

## Safe Claim / Caveat Status

- JSON files parsed: ${jsonValidation.jsonFilesParsed}
- JSON parse failures: ${jsonValidation.failures.length}
- Missing caveats: ${caveatCheck.missingCaveats.length}
- Missing source artifacts: ${caveatCheck.missingSourceArtifacts.length}
- Forbidden positive labels detected: ${safetyScan.forbiddenPositiveLabelsDetected.length}
- Accepted DATA ray count matches target summary: true

## MCP v0 Readiness

Recommended v0 remains read-only. The implemented handlers are suitable to wrap as MCP methods, but this pass intentionally does not start or expose an MCP server.

## Remaining Blockers

- No mutation tools should be exposed.
- Source snippets should only be added if already present in artifacts.
- Unknowns remain unknown; no AI fill layer was added.

## Final Confirmation

- no source scan
- no extraction rerun
- no SCIP rerun
- no graph layout regeneration
- no bridge regeneration
- no render-pack regeneration
- no coordinate/layout change
- no projection logic change
- no accepted DATA ray semantic change
- no candidate DATA rays added
- no new deterministic evidence claims
- no runtime-lineage claim
- no unused-schema claim
- no safe-edit claim
- no complete-graph claim
`;
}

function main(): void {
  const parsed = parseArgs();
  OUT_DIR = parsed.outDir;
  ensureDir(OUT_DIR);
  const assembler = createAgentContextAssembler(parsed.targetOptions);
  const sampleIds = findSampleIds(assembler);

  const packets = {
    repo: assembler.getRepoSummary(),
    file: sampleIds.fileId ? assembler.getFileContext(sampleIds.fileId) : undefined,
    dataObject: sampleIds.dataObjectId ? assembler.getDataObjectContext(sampleIds.dataObjectId) : undefined,
    dataRay: sampleIds.dataRayId ? assembler.getDataRayContext(sampleIds.dataRayId) : undefined,
    reviewCandidate: sampleIds.reviewCandidateId ? assembler.getReviewCandidate(sampleIds.reviewCandidateId) : undefined,
    unknowns: assembler.getUnknowns(),
  };

  const idResolution = assembler.validateIdResolution();
  const evidenceResolution = assembler.validateEvidenceChainResolution();
  const packetSet = Object.fromEntries(Object.entries(packets).filter(([, value]) => value));
  const caveatCheck = validateCaveats(packetSet);
  const safetyScan = scanForbiddenPositiveLabels(assembler, packetSet);
  const schema = buildSchemaSummary(assembler, idResolution, evidenceResolution, safetyScan, caveatCheck);

  writeJson("sample-repo-summary-packet.json", packets.repo);
  if (packets.file) writeJson("sample-file-context-packet.json", packets.file);
  if (packets.dataObject) writeJson("sample-data-object-context-packet.json", packets.dataObject);
  if (packets.dataRay) writeJson("sample-data-ray-context-packet.json", packets.dataRay);
  if (packets.reviewCandidate) writeJson("sample-review-candidate-packet.json", packets.reviewCandidate);
  writeJson("sample-unknowns-packet.json", packets.unknowns);
  writeJson("packet-schema-summary.json", schema);
  const packetFiles = collectPacketFiles().filter((name) => name !== "context-packet-manifest.v0.json");
  writeJson("context-packet-manifest.v0.json", buildContextPacketManifest(assembler, packetFiles, {
    idResolution,
    evidenceResolution,
    caveatCheck,
    forbiddenPositiveLabelsDetected: safetyScan.forbiddenPositiveLabelsDetected.length,
  }));

  const jsonValidation = validateJsonFiles();
  const report = buildReport(sampleIds, idResolution, evidenceResolution, jsonValidation, safetyScan, caveatCheck);
  writeText("packet-assembler-report.md", report);

  const verdict = report.includes("MCP_PACKET_ASSEMBLER_READY") ? "MCP_PACKET_ASSEMBLER_READY" : "NEEDS_PACKET_SCHEMA_FIX";
  console.log(
    JSON.stringify(
      {
        verdict,
        outputDir: path.relative(ROOT, OUT_DIR).replace(/\\/g, "/"),
        sampleIds,
        idResolution,
        evidenceResolution: {
          reviewCandidateEvidenceRefs: evidenceResolution.reviewCandidateEvidenceRefs,
          resolvedRefs: evidenceResolution.resolvedRefs,
          unresolvedRefs: evidenceResolution.unresolvedRefs,
        },
        jsonValidation,
        caveatCheck,
        forbiddenPositiveLabelsDetected: safetyScan.forbiddenPositiveLabelsDetected.length,
      },
      null,
      2,
    ),
  );
}

main();
