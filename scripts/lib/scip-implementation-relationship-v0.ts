// Shared interpretation for SCIP SymbolInformation.relationship implementation evidence.
// SCIP direction is concrete/overriding source -> declared/base target.

export type ImplementationRelationshipKind = "implements" | "overrides";
export type RelationshipResolutionState = "resolved" | "external" | "unresolved" | "ambiguous";

export function scipRelationshipKind(sourceScipSymbol: string, targetScipSymbol: string): ImplementationRelationshipKind {
  const callableDescriptor = /\([^)]*\)\.$/;
  return callableDescriptor.test(sourceScipSymbol) && callableDescriptor.test(targetScipSymbol) ? "overrides" : "implements";
}

function packageIdentity(scipSymbol: string): string | null {
  const parts = String(scipSymbol || "").trim().split(/\s+/);
  // SCIP symbols begin with: scheme package-manager package-name version descriptor.
  return parts.length >= 4 ? parts.slice(0, 3).join(" ") : null;
}

export function relationshipResolutionState(
  sourceScipSymbol: string,
  targetScipSymbol: string,
  sourceLocalIds: readonly string[],
  targetLocalIds: readonly string[],
): RelationshipResolutionState {
  if (sourceLocalIds.length !== 1 || targetLocalIds.length > 1) return "ambiguous";
  if (targetLocalIds.length === 1) return "resolved";
  const sourcePackage = packageIdentity(sourceScipSymbol);
  const targetPackage = packageIdentity(targetScipSymbol);
  return sourcePackage && targetPackage && sourcePackage !== targetPackage ? "external" : "unresolved";
}

export const SCIP_IMPLEMENTATION_CAVEAT =
  "SCIP SymbolInformation.relationship has is_implementation=true; direction is implementor to declared/base symbol.";
