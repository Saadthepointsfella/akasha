/**
 * Transplant Manifest v0 — structured deliverable from a transplant session.
 *
 * Produces transplant_manifest.v0.json + MANIFEST.md + optional --emit-files.
 * No files are rewritten. No synthesis. No completeness claims.
 */
import fs from "node:fs";
import path from "node:path";
import type { TransplantSession } from "./transplant-session-store-v0";
import { PROVENANCE_NOTE, TRANSPLANT_CAVEAT } from "./transplant-slice-registry-v0";

// ── Manifest JSON ──

export interface TransplantManifest {
  schemaVersion: "akasha.transplant_manifest.v0";
  metadata: {
    repo: string | null;
    commit: string | null;
    runRoot: string;
    sessionId: string;
    created_at: string;
    canPresentAsCompleteGraph: false;
    license: { status: string; paths: string[] };
    tier_header: Record<string, unknown>;
    walk_density_disclosure: string;
    unmodeled_declarations: readonly string[];
    data_closure: string;
    truncations: unknown[];
  };
  grab_list: Array<{
    file: string;
    fileId: string;
    symbols: string[];
    provenance_mix: { proven_static: number; agent_judgment: number };
    tier_stamp: { effectiveTier: string; precisionClass: string; trustedBuildModeUsed: boolean };
    reverse_in_count: number;
  }>;
  data_objects: Array<{
    table: string;
    ddl_file: string;
    ddl_backed: boolean;
  }>;
  rewire_list: Array<{
    kind: string;
    file: string;
    line: number | null;
    site: Record<string, unknown>;
    decision_state: string;
  }>;
  open_questions: Array<{
    frontierId: string;
    kind: string;
    file: string;
    line: number | null;
    site: Record<string, unknown>;
    decision_state: string;
  }>;
  provenance_note: string;
  caveat: string;
}

export function buildManifest(session: TransplantSession): TransplantManifest {
  const slice = session.slice;
  // Grab list from file members
  const grab_list = slice.file_members.map((f) => ({
    file: f.file,
    fileId: f.fileId,
    symbols: f.symbols_included,
    provenance_mix: f.provenance_mix,
    tier_stamp: f.tier_stamp,
    reverse_in_count: f.reverse_in_count,
  }));

  // Data objects from frontier
  const data_objects = slice.frontier
    .filter((f) => f.kind === "data_object")
    .map((f) => ({
      table: String((f.site as Record<string, unknown>).to_qualified_name ?? "unknown"),
      ddl_file: "unknown_not_backed",
      ddl_backed: false,
    }));

  // Rewire list: marked_rewire decisions + all external frontier
  const decisionMap = new Map(session.decisions.map((d) => [d.frontierId, d]));
  const rewire_list = slice.frontier
    .filter((f) => {
      const decision = decisionMap.get(f.frontierId);
      return (decision?.state === "marked_rewire") || f.kind === "external";
    })
    .map((f) => ({
      kind: f.kind,
      file: f.file,
      line: f.line,
      site: f.site,
      decision_state: decisionMap.get(f.frontierId)?.state ?? f.decision_state,
    }));

  // Open questions: ALL undecided frontier + excluded abstains + ambiguous rows
  const open_questions = slice.frontier
    .filter((f) => {
      const decision = decisionMap.get(f.frontierId);
      const state = decision?.state ?? f.decision_state;
      return state === "undecided" || state === "excluded";
    })
    .map((f) => ({
      frontierId: f.frontierId,
      kind: f.kind,
      file: f.file,
      line: f.line,
      site: f.site,
      decision_state: decisionMap.get(f.frontierId)?.state ?? f.decision_state,
    }));

  return {
    schemaVersion: "akasha.transplant_manifest.v0",
    metadata: {
      repo: session.repo,
      commit: session.commit,
      runRoot: session.runRoot,
      sessionId: session.sessionId,
      created_at: new Date().toISOString(),
      canPresentAsCompleteGraph: false,
      license: slice.license_check,
      tier_header: slice.tier_header as unknown as Record<string, unknown>,
      walk_density_disclosure: slice.walk_density_disclosure,
      unmodeled_declarations: slice.unmodeled_declarations,
      data_closure: slice.data_closure,
      truncations: slice.truncations,
    },
    grab_list,
    data_objects,
    rewire_list,
    open_questions,
    provenance_note: PROVENANCE_NOTE,
    caveat: TRANSPLANT_CAVEAT,
  };
}

// ── MANIFEST.md ──

export function buildManifestMd(manifest: TransplantManifest): string {
  const lines: string[] = [];
  lines.push("# Transplant Manifest");
  lines.push("");
  lines.push(`Repo: ${manifest.metadata.repo ?? "unknown"}`);
  lines.push(`Commit: ${manifest.metadata.commit ?? "unknown"}`);
  lines.push(`Session: ${manifest.metadata.sessionId}`);
  lines.push(`Created: ${manifest.metadata.created_at}`);
  lines.push(`canPresentAsCompleteGraph: false`);
  lines.push("");
  lines.push("## Tier Disclosure");
  const th = manifest.metadata.tier_header as Record<string, unknown>;
  lines.push(`- Effective tier: ${th.effectiveTier}`);
  lines.push(`- Precision class: ${th.precisionClass}`);
  lines.push(`- Walk density: ${manifest.metadata.walk_density_disclosure}`);
  lines.push("");
  lines.push("## Included Files (grab list)");
  lines.push("");
  for (const g of manifest.grab_list) {
    lines.push(`- **${g.file}** (${g.symbols.length} symbols, ${g.provenance_mix.proven_static} proven, ${g.provenance_mix.agent_judgment} agent, reverse-in: ${g.reverse_in_count})`);
  }
  lines.push("");
  if (manifest.data_objects.length > 0) {
    lines.push("## Data Objects");
    lines.push("");
    for (const d of manifest.data_objects) {
      lines.push(`- ${d.table} (DDL backed: ${d.ddl_backed})`);
    }
    lines.push("");
  }
  if (manifest.rewire_list.length > 0) {
    lines.push("## Must Rewire");
    lines.push("");
    for (const r of manifest.rewire_list) {
      lines.push(`- [${r.kind}] ${r.file}${r.line ? `:${r.line}` : ""} — ${JSON.stringify(r.site)}`);
    }
    lines.push("");
  }
  lines.push("## Open Questions");
  lines.push("");
  if (manifest.open_questions.length === 0) {
    lines.push("(none)");
  } else {
    for (const q of manifest.open_questions) {
      lines.push(`- [${q.kind}] ${q.file}${q.line ? `:${q.line}` : ""} — ${q.decision_state} — ${JSON.stringify(q.site)}`);
    }
  }
  lines.push("");
  lines.push("## Unmodeled Declarations");
  lines.push("");
  for (const d of manifest.metadata.unmodeled_declarations) {
    lines.push(`- ${d}`);
  }
  lines.push("");
  lines.push("## Provenance Note");
  lines.push("");
  lines.push(manifest.provenance_note);
  lines.push("");
  return lines.join("\n");
}

// ── --emit-files ──

const REWIRE_HEADER =
  "These files were copied verbatim. No imports, configs, environment " +
  "reads, package manifests, or runtime wiring were rewritten. Use the " +
  "rewire list and open questions before attempting to run this slice " +
  "elsewhere.";

export function emitFiles(session: TransplantSession, outDir: string): { files: string[]; warnings: string[] } {
  const manifest = buildManifest(session);
  const manifestMd = buildManifestMd(manifest);
  const copied: string[] = [];
  const warnings: string[] = [];

  fs.mkdirSync(outDir, { recursive: true });

  // Find working tree for source files
  const scanManifest = fs.existsSync(path.join(session.runRoot, "repo-scan-manifest.v0.json"))
    ? JSON.parse(fs.readFileSync(path.join(session.runRoot, "repo-scan-manifest.v0.json"), "utf8")) as Record<string, unknown>
    : {};
  const workingTree = String((scanManifest as Record<string, any>).workingTreePath ?? "");

  for (const g of manifest.grab_list) {
    const srcPath = workingTree ? path.join(workingTree, g.file) : null;
    if (!srcPath || !fs.existsSync(srcPath)) {
      warnings.push(`Source not found: ${g.file} (working tree: ${workingTree || "unknown"})`);
      continue;
    }
    const destPath = path.join(outDir, g.file);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(srcPath, destPath);
    copied.push(g.file);
  }

  // Write manifest files
  fs.writeFileSync(path.join(outDir, "transplant_manifest.v0.json"), JSON.stringify(manifest, null, 2) + "\n");
  fs.writeFileSync(path.join(outDir, "MANIFEST.md"), manifestMd);
  fs.writeFileSync(path.join(outDir, "REWIRE.md"), `# Rewire List\n\n${REWIRE_HEADER}\n\n` +
    manifest.rewire_list.map((r) => `- [${r.kind}] ${r.file}${r.line ? `:${r.line}` : ""}`).join("\n") +
    "\n\n## Open Questions\n\n" +
    manifest.open_questions.map((q) => `- [${q.kind}] ${q.file}${q.line ? `:${q.line}` : ""} — ${q.decision_state}`).join("\n") +
    "\n");

  return { files: copied, warnings };
}
