// Enclosing-function join for DATA rays: the narrowest callable defined in the ray's own file whose range holds
// the ray's span. Package names play no part: a symbol of a scoped workspace package (`npm @org/lib`) is the
// repo's own code, exactly like an unscoped one.
export function locationContains(range: any, loc: any): boolean {
  const startLine = Number(range?.startLine);
  const endLine = Number(range?.endLine);
  const rayLine = Number(loc?.startLine);
  if (!Number.isFinite(startLine) || !Number.isFinite(endLine) || !Number.isFinite(rayLine)) return false;
  if (startLine > rayLine || endLine < rayLine) return false;
  const rayColumn = Number(loc?.startColumn);
  if (Number.isFinite(rayColumn)) {
    const startColumn = Number(range?.startColumn);
    const endColumn = Number(range?.endColumn);
    if (rayLine === startLine && Number.isFinite(startColumn) && rayColumn < startColumn) return false;
    if (rayLine === endLine && Number.isFinite(endColumn) && rayColumn > endColumn) return false;
  }
  return true;
}

export function rangeSize(range: any): number {
  const startLine = Number(range?.startLine) || 0;
  const endLine = Number(range?.endLine) || startLine;
  const startColumn = Number(range?.startColumn) || 0;
  const endColumn = Number(range?.endColumn) || startColumn;
  return (endLine - startLine) * 100000 + (endColumn - startColumn);
}

export type EnclosingPick = { symbol?: any; ambiguous: boolean; diagnostics: string[] };

export function pickNarrowest(candidates: any[], noneDiagnostic: string): EnclosingPick {
  if (candidates.length === 0) return { ambiguous: false, diagnostics: [noneDiagnostic] };
  const sorted = [...candidates].sort((a: any, b: any) => rangeSize(a.sourceLocation) - rangeSize(b.sourceLocation));
  const best = sorted[0];
  const bestSize = rangeSize(best.sourceLocation);
  const ties = sorted.filter((candidate: any) => rangeSize(candidate.sourceLocation) === bestSize);
  if (ties.length > 1) return { ambiguous: true, diagnostics: [`ambiguous_enclosing_symbol_tie:${ties.map((symbol: any) => symbol.symbolId).join(",")}`] };
  return { symbol: best, ambiguous: false, diagnostics: [] };
}

const TS_CALLABLE_KINDS = new Set(["function", "method", "arrow_function", "class_or_member"]);

export function pickEnclosingTsSymbol(symbols: any[], sourceFilePath: string, sourceLocation: any): EnclosingPick {
  return pickNarrowest(symbols.filter((symbol: any) => symbol.path === sourceFilePath && symbol.symbolId
    && TS_CALLABLE_KINDS.has(String(symbol.symbolKind || "")) && locationContains(symbol.sourceLocation, sourceLocation)), "no_containing_typescript_symbol");
}
