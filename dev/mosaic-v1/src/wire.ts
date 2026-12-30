export const ROOT_STATUS_VALUES = ["healthy", "degraded", "quarantined", "legacy", "suspect", "superseded"] as const;
export type RootStatus = typeof ROOT_STATUS_VALUES[number];

export type LanguageSummary = {
  language: string;
  evidenceTier: string | null;
  files: number;
  symbols: number;
  references: number;
  calls: number;
  callSites: number;
  unknowns: number;
  source: string;
  callsSource: "calls_summary" | "unavailable";
};

export type RootSummary = {
  id: string;
  runRoot: string;
  repoPath: string;
  capturedAt: string | null;
  sourceCommit: string | null;
  sourceDirty: boolean | null;
  citable: boolean;
  active: boolean;
  scanVerdict: string | null;
  manifestSchemaVersion: string | null;
  pipelineVersion: { gitDescribe: string; bundleSha256: string; artifactKind: string } | null;
  statusPrimary: RootStatus;
  statusFlags: RootStatus[];
  statusMessage: string;
  blockedTiers: Array<{ capabilityId: string; reason: string }>;
  supersession: { isSuperseded: boolean; supersededBy: string | null; at: string | null; reason: string | null };
  languages: LanguageSummary[];
  calls: {
    /** Symbol-grain CALLS edges; the map draws render.callsEdges file-pair rows. */
    callsSymbolEdges: number;
    provenSites: number;
    uniqueCallers: number;
    uniqueCallees: number;
    abstainedSites: number;
    byReason: Record<string, number>;
  };
  /** Read from the render-pack manifest section rowCounts. */
  render: { fileTiles: number; dataStars: number; dataRays: number; callsEdges: number; callsAbstentions: number };
  renderPackSha256: string | null;
  coverage: { canPresentAsCompleteGraph: boolean };
};

export type Staleness = {
  currentHead: string | null;
  manifestHead: string | null;
  aheadCount: number | null;
  dirtyCount: number | null;
  stale: boolean;
  reason: string;
};

export type WireClaim =
  | { kind: "spanned"; file: string; line: number }
  | { kind: "source_read"; file: string; line: number }
  | { kind: "evidence_ref_only"; evidenceRefId: string }
  | { kind: "typed_unknown"; reason: string }
  | { kind: string; file?: string; line?: number; evidenceRefId?: string; reason?: string };

export type RenderClaim = {
  badge: "PROVEN" | "TYPED_UNKNOWN" | "AGENT_INFERENCE" | "UNPARSED";
  text: string;
  reason: string | null;
  cite: { kind: "spanned"; file: string; line: number } | { kind: "evidence_ref_only"; evidenceRefId: string } | null;
};

export const CHAT_REASON_COPY: Readonly<Record<string, string>> = Object.freeze({
  documentation_not_indexed: "Documentation is outside this evidence map.",
  repository_scope_not_fully_covered: "This map covers only the indexed repository surfaces.",
  repository_purpose: "The evidence map does not prove the repository's purpose.",
  dynamic_dispatch: "Runtime dispatch prevents a static target.",
  migration_identity: "The migration target was not identified precisely.",
  file_not_indexed: "No indexed evidence was found for this file.",
  file_not_in_scan_source: "This file is outside the scanned source inventory.",
  file_span_only: "Evidence exists only at file-span grain.",
  incomplete_graph: "The evidence graph is incomplete at this point.",
  ambiguous_symbol: "More than one symbol matches this name.",
  unresolved_symbol: "The symbol identity could not be resolved.",
  no_proven_edge: "No proven edge was available for this claim.",
  protocol_output_not_recognized: "The agent response could not be structured safely.",
  uncited_inference: "This sentence is not backed by a substrate citation.",
  source_read: "Read from pinned source; not proven by the evidence graph.",
  candidate_evidence: "Candidate evidence; the runtime target is not proven.",
});

export function humanReasonCopy(reason: string | null | undefined): string {
  const key = String(reason ?? "unknown").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return CHAT_REASON_COPY[key] ?? "The evidence map could not resolve this claim.";
}

const statusPenalty = new Set<RootStatus>(["degraded", "quarantined", "legacy", "suspect"]);

export function chooseDefaultRoot(roots: readonly RootSummary[]): RootSummary | null {
  const clean = roots.filter((root) => !root.statusFlags.some((flag) => statusPenalty.has(flag)));
  const pool = clean.length > 0 ? clean : [...roots];
  return pool.sort((a, b) =>
    String(b.capturedAt ?? "").localeCompare(String(a.capturedAt ?? "")) || b.id.localeCompare(a.id),
  )[0] ?? null;
}

export function tierGlyph(tier: string | null): "✓" | "~" | "✗" | "?" {
  const value = String(tier ?? "").toLowerCase();
  if (!value) return "?";
  if (value === "absent" || value.includes("unavailable") || value.includes("blocked")) return "✗";
  if (value.includes("scip") || value.includes("rust_analyzer") || value.includes("semantic")) return "✓";
  if (value.includes("ast") || value.includes("syntax") || value.includes("lexical")) return "~";
  return "?";
}

export function stalenessLabel(stale: Staleness | null): { state: "fresh" | "drifted" | "unknown"; text: string } {
  if (!stale || stale.currentHead == null || stale.dirtyCount == null) return { state: "unknown", text: "tree status unknown" };
  if (!stale.stale && stale.aheadCount === 0 && stale.dirtyCount === 0) return { state: "fresh", text: "tree in sync" };
  const ahead = stale.aheadCount == null ? "?" : String(stale.aheadCount);
  return { state: "drifted", text: `tree +${ahead} commits / ${stale.dirtyCount} dirty` };
}

export function firstTerminal(current: string | null, eventType: string): { terminal: string | null; accepted: boolean } {
  if (!new Set(["completed", "failed", "error", "idle_timeout"]).has(eventType)) return { terminal: current, accepted: true };
  if (current) return { terminal: current, accepted: false };
  return { terminal: eventType, accepted: true };
}

export function acceptEventSequence(lastSeen: number, value: unknown): { accepted: boolean; lastSeen: number } {
  const sequence = Number(value);
  if (!Number.isFinite(sequence)) return { accepted: true, lastSeen };
  if (sequence <= lastSeen) return { accepted: false, lastSeen };
  return { accepted: true, lastSeen: sequence };
}

export function outputAnswer(raw: string): string {
  const pieces: string[] = [];
  for (const line of raw.split(/\r?\n/).filter(Boolean)) {
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      const answer = row.answer ?? (typeof row.result === "object" && row.result ? (row.result as Record<string, unknown>).answer : null);
      if (typeof answer === "string" && answer.trim()) pieces.push(answer.trim());
    } catch {
      if (line.trim()) pieces.push(line.trim());
    }
  }
  return pieces.join("\n").trim();
}

export function stripClaimMarkdown(value: string): string {
  return value
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-+>]\s+|\d+[.)]\s+)/gm, "")
    .replace(/[`*~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function claimSentences(answer: string): string[] {
  const sentences: string[] = [];
  answer.split(/\r?\n/).forEach((line) => {
    if (/^\s*(?:#{1,6}\s+|```)/.test(line)) return;
    const clean = stripClaimMarkdown(line);
    if (!clean) return;
    if (/^(?:PROVEN\s+[A-Za-z0-9_.@/\\-]+:\d+|CANDIDATE\s+[A-Za-z0-9_.@/\\-]+:\d+|TYPED_UNKNOWN\([^)]+\))$/i.test(clean) && sentences.length) {
      sentences[sentences.length - 1] = `${sentences[sentences.length - 1]} ${clean}`;
      return;
    }
    const parts = clean.split(/(?<=[.!?])\s+(?!(?:PROVEN|CANDIDATE|TYPED_UNKNOWN)\b)(?=[A-Z0-9])/).map((part) => part.trim()).filter(Boolean);
    sentences.push(...parts);
  });
  return sentences;
}

const provenPattern = /\bPROVEN\s+([A-Za-z0-9_.@/\\-]+):(\d+)\b/i;
const provenEvidencePattern = /\bPROVEN\s+evidenceRef:([A-Za-z0-9_./:-]+)\b/i;
const candidatePattern = /\bCANDIDATE\s+([A-Za-z0-9_.@/\\-]+):(\d+)\b/i;
const sourceReadPattern = /\bAGENT_INFERENCE\s+([A-Za-z0-9_.@/\\-]+):(\d+)\b/i;
const typedPattern = /\bTYPED_UNKNOWN\(([^)]+)\)/i;
const anyBadgePattern = /\b(?:PROVEN\s+(?:evidenceRef:[A-Za-z0-9_./:-]+|[A-Za-z0-9_.@/\\-]+:\d+)|CANDIDATE\s+[A-Za-z0-9_.@/\\-]+:\d+|AGENT_INFERENCE\s+[A-Za-z0-9_.@/\\-]+:\d+|TYPED_UNKNOWN\([^)]+\))/gi;

function withoutBadge(sentence: string): string {
  return stripClaimMarkdown(sentence.replace(anyBadgePattern, "").replace(/^\s*[—–:-]+\s*/, "").replace(/\s*[—–:-]+\s*$/, "")).trim();
}

export function claimsForCompletion(rawOutput: string, claims: readonly WireClaim[]): RenderClaim[] {
  const answer = outputAnswer(rawOutput);
  const evidence = claims.find((claim) => claim.kind === "evidence_ref_only" && "evidenceRefId" in claim && typeof claim.evidenceRefId === "string");
  const structuredUnknowns = claims.filter((claim) => claim.kind === "typed_unknown" && "reason" in claim && typeof claim.reason === "string");
  const rows = claimSentences(answer).map((sentence): RenderClaim => {
    const typed = sentence.match(typedPattern);
    if (typed) return {
      badge: "TYPED_UNKNOWN",
      text: withoutBadge(sentence) || "The substrate could not resolve this claim.",
      reason: humanReasonCopy(typed[1]),
      cite: evidence && "evidenceRefId" in evidence ? { kind: "evidence_ref_only", evidenceRefId: String(evidence.evidenceRefId) } : null,
    };
    const proven = sentence.match(provenPattern);
    if (proven) return { badge: "PROVEN", text: withoutBadge(sentence) || "Proven substrate claim.", reason: null, cite: { kind: "spanned", file: proven[1]!.replaceAll("\\", "/"), line: Number(proven[2]) } };
    const provenEvidence = sentence.match(provenEvidencePattern);
    if (provenEvidence) return { badge: "PROVEN", text: withoutBadge(sentence) || "Proven artifact claim.", reason: null, cite: { kind: "evidence_ref_only", evidenceRefId: provenEvidence[1]! } };
    const candidate = sentence.match(candidatePattern);
    if (candidate) return { badge: "AGENT_INFERENCE", text: withoutBadge(sentence) || "Candidate substrate claim.", reason: humanReasonCopy("candidate_evidence"), cite: { kind: "spanned", file: candidate[1]!.replaceAll("\\", "/"), line: Number(candidate[2]) } };
    const sourceRead = sentence.match(sourceReadPattern);
    if (sourceRead) return { badge: "AGENT_INFERENCE", text: withoutBadge(sentence) || "Source-read inference.", reason: humanReasonCopy("source_read"), cite: { kind: "spanned", file: sourceRead[1]!.replaceAll("\\", "/"), line: Number(sourceRead[2]) } };
    if (/\bPROVEN\b/i.test(sentence) && evidence && "evidenceRefId" in evidence) return { badge: "PROVEN", text: stripClaimMarkdown(sentence.replace(/\bPROVEN\b/ig, "")) || "Proven by evidence artifact.", reason: null, cite: { kind: "evidence_ref_only", evidenceRefId: String(evidence.evidenceRefId) } };
    return { badge: "AGENT_INFERENCE", text: stripClaimMarkdown(sentence) || "The backend completed without a parseable answer.", reason: humanReasonCopy("uncited_inference"), cite: null };
  });
  if (!rows.length) return [{ badge: "AGENT_INFERENCE", text: "The backend completed without a parseable answer.", reason: humanReasonCopy("protocol_output_not_recognized"), cite: null }];
  const residue = rows.filter((row) => row.badge === "AGENT_INFERENCE" && row.reason === humanReasonCopy("uncited_inference"));
  const structured = rows.filter((row) => !residue.includes(row));
  if (residue.length) structured.push({ badge: "AGENT_INFERENCE", text: residue.map((row) => row.text).join(" "), reason: humanReasonCopy("uncited_inference"), cite: null });
  return structured;
}
