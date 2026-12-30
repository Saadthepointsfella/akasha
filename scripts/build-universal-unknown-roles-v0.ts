// Akasha Universal UnknownRole Builder v0.
//
// Deterministically classifies stop-points from existing scanned artifacts into the universal
// `unknownRole` enum and writes a SIDECAR: <target>/unknown-roles/unknown_roles.v0.ndjson.
//
// FRAMEWORK / ADAPTER-SPECIFIC EVIDENCE IS ALLOWED HERE (and only here, plus adapter mapping). The
// MCP ranker never reads adapter IDs, languages, framework names, method names, or code strings.
//
// This builder NEVER mutates verified artifacts, accepted DATA rays, or merged_substrate_rows. It
// only reads them and emits an additive role sidecar keyed by stable IDs.
//
// Sources -> roles:
//   - adapter dispatch unknowns (adapter-outputs/<adapter>/repo_*_unknowns.ndjson): DATA targets /
//     SQL/ORM gaps that did not become accepted DATA rays      -> data_relevant_gap
//   - data_ray_code_contexts rows that are NOT (enclosing_symbol AND codeContextSubstrateBacked):
//     an accepted/surfaced DATA ray with no proven enclosing symbol -> code_context_gap
//   - review/candidate DATA artifacts where present              -> data_relevant_gap
//
// Merged-substrate structural/external rows are intentionally NOT written here; the MCP reader
// derives those from neutral fields (derived_fallback), keeping the sidecar focused on the roles
// that genuinely require cross-artifact/adapter evidence.

import fs from "node:fs";
import path from "node:path";
import {
  UNKNOWN_ROLE_SCHEMA_VERSION, UNKNOWN_ROLE_SIDECAR_REL, UNKNOWN_ROLE_CAVEAT,
  unknownRoleRank, type UnknownRoleRow,
} from "./unknown-role-contract-v0";

type Json = Record<string, any>;
const ROOT = process.cwd();

function resolveTarget(t: string): string { return path.isAbsolute(t) ? t : path.join(ROOT, t); }
function readNdjson(fp: string): Json[] { if (!fs.existsSync(fp)) return []; const t = fs.readFileSync(fp, "utf8").trim(); return t ? t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []; }
function readJson(fp: string): Json | null { if (!fs.existsSync(fp)) return null; try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; } }
function toRepoPath(p: string): string { return path.relative(ROOT, p).replace(/\\/g, "/"); }
function targetIdOf(t: string): string { return path.basename(t.replace(/[\\/]+$/, "")); }

function listDispatchUnknownFiles(targetRoot: string): Array<{ adapterId: string; file: string }> {
  const out: Array<{ adapterId: string; file: string }> = [];
  const aoRoot = path.join(targetRoot, "adapter-outputs");
  if (!fs.existsSync(aoRoot)) return out;
  for (const dir of fs.readdirSync(aoRoot, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const adapterDir = path.join(aoRoot, dir.name);
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(adapterDir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      // Skip the scratch substrate copy used during dispatch; only top-level dispatch unknowns count.
      if (e.isFile() && /_unknowns\.ndjson$/.test(e.name) && e.name.startsWith("repo_")) {
        out.push({ adapterId: dir.name, file: path.join(adapterDir, e.name) });
      }
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

function listReviewCandidateFiles(targetRoot: string): string[] {
  // Optional: review/candidate DATA artifacts, where present (none required).
  const candidates: string[] = [];
  for (const rel of ["review-candidates", "data-inventory/review-candidates.ndjson"]) {
    const p = path.join(targetRoot, rel);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) candidates.push(p);
    else if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
      for (const e of fs.readdirSync(p)) if (e.endsWith(".ndjson")) candidates.push(path.join(p, e));
    }
  }
  return candidates.sort();
}

export function buildUnknownRoles(targetRootInput: string): { rows: UnknownRoleRow[]; distribution: Record<string, number>; sidecarPath: string } {
  const targetRoot = resolveTarget(targetRootInput);
  const targetId = targetIdOf(targetRoot);
  const rows: UnknownRoleRow[] = [];

  // (1) Adapter dispatch unknowns -> data_relevant_gap (framework evidence allowed here).
  for (const { adapterId, file } of listDispatchUnknownFiles(targetRoot)) {
    for (const u of readNdjson(file)) {
      const id = String(u.id || "");
      if (!id) continue;
      rows.push({
        schemaVersion: UNKNOWN_ROLE_SCHEMA_VERSION,
        targetId,
        unknownId: id,
        unknownRole: "data_relevant_gap",
        roleSource: "sidecar",
        roleEvidenceRefs: Array.from(new Set([id, ...(Array.isArray(u.evidenceRefs) ? u.evidenceRefs.map(String) : [])])),
        roleCaveats: [
          `DATA extraction gap (kind=${String(u.kind || "unknown")}): a DATA target reference did not become an accepted DATA ray; this does not imply no DATA access.`,
          "DATA target evidence remains structural; this role does not prove the target.",
          UNKNOWN_ROLE_CAVEAT,
        ],
        sourceArtifact: toRepoPath(file),
        sourceAdapterId: adapterId,
        file: u.source != null ? String(u.source) : null,
        range: null,
        origin: "dispatch_unknown",
        resolutionStateHint: "unresolved",
        relatedDataRayIds: [],
      });
    }
  }

  // (2) Review/candidate DATA artifacts (optional) -> data_relevant_gap.
  for (const file of listReviewCandidateFiles(targetRoot)) {
    for (const c of readNdjson(file)) {
      const id = String(c.id || c.candidateId || c.reviewId || "");
      if (!id) continue;
      rows.push({
        schemaVersion: UNKNOWN_ROLE_SCHEMA_VERSION,
        targetId, unknownId: id, unknownRole: "data_relevant_gap", roleSource: "sidecar",
        roleEvidenceRefs: [id], roleCaveats: ["DATA review/candidate requiring DATA proof.", UNKNOWN_ROLE_CAVEAT],
        sourceArtifact: toRepoPath(file), sourceAdapterId: null, file: c.source != null ? String(c.source) : null, range: null,
        origin: "dispatch_unknown", resolutionStateHint: "unresolved", relatedDataRayIds: [],
      });
    }
  }

  // (3) Code-context gaps: accepted/surfaced DATA ray with no proven enclosing symbol.
  const codeContexts = readNdjson(path.join(targetRoot, "render-pack/v1/data_ray_code_contexts.ndjson"));
  const ccArtifact = toRepoPath(path.join(targetRoot, "render-pack/v1/data_ray_code_contexts.ndjson"));
  for (const c of codeContexts) {
    const proven = c.codeContextLevel === "enclosing_symbol" && c.codeContextSubstrateBacked === true;
    if (proven) continue;
    const dataRayId = String(c.dataRayId || "");
    if (!dataRayId) continue;
    rows.push({
      schemaVersion: UNKNOWN_ROLE_SCHEMA_VERSION,
      targetId,
      unknownId: `code-context-gap:${targetId}:${dataRayId}`,
      unknownRole: "code_context_gap",
      roleSource: "sidecar",
      roleEvidenceRefs: Array.from(new Set([dataRayId, ...(Array.isArray(c.sourceLocationEvidenceRefs) ? c.sourceLocationEvidenceRefs.map(String) : [])])),
      roleCaveats: [
        "An accepted/surfaced DATA ray exists but no enclosing symbol/code context is proven; the DATA ray is unchanged and not unaccepted; the missing symbol is not inferred.",
        UNKNOWN_ROLE_CAVEAT,
      ],
      sourceArtifact: ccArtifact,
      sourceAdapterId: c.sourceAdapterId != null ? String(c.sourceAdapterId) : null,
      file: c.sourceFilePath != null ? String(c.sourceFilePath) : null,
      range: c.sourceLocation && typeof c.sourceLocation === "object" && Number.isFinite(Number(c.sourceLocation.startLine))
        ? { startLine: Number(c.sourceLocation.startLine), startColumn: Number(c.sourceLocation.startColumn || 1) }
        : null,
      origin: "code_context_gap",
      resolutionStateHint: "absent",
      relatedDataRayIds: [dataRayId],
    });
  }

  // (4) Detected-but-unmapped data surfaces -> data_relevant_gap (framework evidence allowed here).
  // A data framework/surface was DETECTED but produced 0 accepted DATA rays because its adapter was
  // skipped / fixture-bound / blocked / empty-after-attempt. The gap ledger must NOT report
  // data_relevant_gap:0 next to a detected data layer — emit one framework-level gap per unmapped
  // surface so an agent asking "what data is Akasha missing here?" is not told "nothing".
  const manifest = readJson(path.join(targetRoot, "repo-scan-manifest.v0.json"));
  const dc = manifest?.dataCoverage;
  if (dc && dc.isCleanSuccessEligible === false && Array.isArray(dc.unmappedDataSurfaces)) {
    for (const s of dc.unmappedDataSurfaces) {
      const adapterId = s.adapterId != null ? String(s.adapterId) : null;
      const key = adapterId || String(s.name);
      rows.push({
        schemaVersion: UNKNOWN_ROLE_SCHEMA_VERSION,
        targetId,
        unknownId: `detected-data-surface-unmapped:${targetId}:${key}`,
        unknownRole: "data_relevant_gap",
        roleSource: "sidecar",
        roleEvidenceRefs: Array.from(new Set((Array.isArray(s.evidenceRefs) ? s.evidenceRefs.map(String) : []))),
        roleCaveats: [
          `Detected data surface "${s.name}" (${s.surfaceKind}) was not mapped to DATA rays: adapter=${adapterId ?? "(none)"} disposition=${s.adapterDisposition}. ${String(s.reason || "")}`.trim(),
          "A detected-but-unmapped data surface is NOT evidence of no data layer; this gap marks coverage Akasha did not produce.",
          UNKNOWN_ROLE_CAVEAT,
        ],
        sourceArtifact: toRepoPath(path.join(targetRoot, "repo-scan-manifest.v0.json")),
        sourceAdapterId: adapterId,
        file: null,
        range: null,
        origin: "detected_data_surface_unmapped",
        resolutionStateHint: "unresolved",
        relatedDataRayIds: [],
      });
    }
  }

  // (5) Front-half coverage gaps -> data_relevant_gap (scoped). A detection-scope miss, a capped
  // enumeration, or accepted-ray files absent from the symbol substrate are first-class gaps so an
  // agent sees WHERE Akasha did not look before trusting what it found. Scoped, never bare absence.
  const fh = manifest?.frontHalfCoverage;
  if (fh && fh.cleanFrontHalfCoverage === false) {
    const fhArtifact = toRepoPath(path.join(targetRoot, "repo-scan-manifest.v0.json"));
    const pushFh = (unknownId: string, origin: NonNullable<UnknownRoleRow["origin"]>, reason: string, file: string | null, adapterId: string | null) => {
      rows.push({
        schemaVersion: UNKNOWN_ROLE_SCHEMA_VERSION, targetId, unknownId, unknownRole: "data_relevant_gap", roleSource: "sidecar",
        roleEvidenceRefs: [], roleCaveats: [reason, "Front-half coverage gap: this marks scope Akasha did not cover, not proven absence.", UNKNOWN_ROLE_CAVEAT],
        sourceArtifact: fhArtifact, sourceAdapterId: adapterId, file, range: null, origin, resolutionStateHint: "unresolved", relatedDataRayIds: [],
      });
    };
    for (const s of (fh.detectionScopes || [])) {
      if (s.scopeCompleteness === "partial" && s.absenceClaimAllowed === false) {
        pushFh(`front-half:detection-scope-partial:${targetId}:${s.adapter}`, "front_half_detection_scope_partial",
          `Detection for "${s.adapter}" (${s.surfaceKind}) checked only: ${(s.locationsChecked || []).join(", ")}. ${(s.notes || []).join(" ")} A non-detection here is NOT proven absence.`, null, s.adapter);
      }
    }
    if (fh.overall?.capHit) {
      pushFh(`front-half:enumeration-truncated:${targetId}`, "front_half_file_enumeration_truncated",
        `File enumeration was capped before full repo scan: ${(fh.overall.capDetails || []).map((c: any) => `${c.walker}(${c.kind}=${c.cap})`).join(", ")}. Some files may not have been scanned.`, null, null);
    }
    for (const lang of (fh.languages || [])) {
      for (const f of (lang.unexplainedCoverageGaps || []).slice(0, 50)) {
        pushFh(`front-half:ray-file-unmatched:${targetId}:${f}`, "front_half_ray_file_unmatched",
          `Accepted DATA ray file "${f}" is absent from the ${lang.language} symbol substrate with no explained exclusion (e.g. an unindexed workspace/edge-function source root).`, f, null);
      }
    }
  }

  // Deterministic order: role priority -> file -> unknownId.
  rows.sort((a, b) => {
    const r = unknownRoleRank(a.unknownRole) - unknownRoleRank(b.unknownRole);
    if (r !== 0) return r;
    const fa = String(a.file || ""), fb = String(b.file || "");
    if (fa !== fb) return fa < fb ? -1 : 1;
    return a.unknownId < b.unknownId ? -1 : a.unknownId > b.unknownId ? 1 : 0;
  });

  const distribution: Record<string, number> = { data_relevant_gap: 0, code_context_gap: 0, structural_gap: 0, external_or_noise: 0 };
  for (const r of rows) distribution[r.unknownRole] += 1;

  const sidecarPath = path.join(targetRoot, UNKNOWN_ROLE_SIDECAR_REL);
  fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
  fs.writeFileSync(sidecarPath, rows.length ? `${rows.map((r) => JSON.stringify(r)).join("\n")}\n` : "", "utf8");
  return { rows, distribution, sidecarPath };
}

function main(): void {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const i = argv.indexOf("--target");
  const target = i >= 0 ? argv[i + 1] : "";
  if (!target) throw new Error("Missing --target");
  const { rows, distribution, sidecarPath } = buildUnknownRoles(target);
  console.log(JSON.stringify({
    verdict: "UNIVERSAL_UNKNOWN_ROLES_EMITTED",
    target: toRepoPath(resolveTarget(target)),
    sidecar: toRepoPath(sidecarPath),
    totalRoles: rows.length,
    distribution,
  }, null, 2));
}

const invokedDirect = (() => { try { return Boolean(process.argv[1] && /build-universal-unknown-roles-v0.(ts|cjs|mjs)$/.test(process.argv[1])); } catch { return false; } })();
if (invokedDirect) main();
