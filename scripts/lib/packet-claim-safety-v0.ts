// Claim safety for context packets: every visible string is checked for a forbidden positive claim
// ("unused", "safe to edit", ...). A string that carries one of the negated forms below is a limitation,
// not a claim. The lists of forbidden claims and the claim-semantics block are not visible strings.

const NEGATED_FRAGMENTS = [
  "Not runtime lineage.",
  "Not safe-edit proof.",
  "Not a complete dependency graph.",
  "not a complete dependency graph",
  "does not mean unused",
  "do not infer",
  "Do not infer",
  "not a verdict",
  "not a confirmed gap",
  "not proof",
  "does not prove unused",
  "not determined",
  "not runtime",
  "not safe-edit",
  "not app-run behavior",
  // The caveat every merged language substrate (Python, Rust, TypeScript) writes.
  "No complete-graph, all-references, runtime-lineage, safe-edit, security, or unused-code claim.",
];

export type ForbiddenLabelHit = { packetName: string; path: string; term: string; value: string };

function visibleStrings(value: unknown, pathParts: string[] = []): Array<{ path: string; value: string }> {
  if (typeof value === "string") {
    const pathKey = pathParts.join(".");
    if (/forbiddenClaims|claimSemantics|forbiddenPositiveLabelScan|positiveLabelScan/.test(pathKey)) return [];
    return [{ path: pathKey, value }];
  }
  if (Array.isArray(value)) return value.flatMap((item, index) => visibleStrings(item, [...pathParts, String(index)]));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([key, item]) => visibleStrings(item, [...pathParts, key]));
  return [];
}

export function forbiddenPositiveLabels(forbidden: string[], packets: Record<string, unknown>): ForbiddenLabelHit[] {
  const hits: ForbiddenLabelHit[] = [];
  for (const [packetName, packet] of Object.entries(packets)) {
    for (const entry of visibleStrings(packet)) {
      const lower = entry.value.toLowerCase();
      for (const term of forbidden) {
        if (!lower.includes(term.toLowerCase())) continue;
        if (NEGATED_FRAGMENTS.some((fragment) => entry.value.includes(fragment))) continue;
        hits.push({ packetName, path: entry.path, term, value: entry.value });
      }
    }
  }
  return hits;
}
