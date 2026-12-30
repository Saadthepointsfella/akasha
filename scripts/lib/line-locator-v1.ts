// Offset -> line/column for one file in O(log n) per lookup, after one O(n) pass.
// ts-morph's SourceFile.getLineAndColumnAtPos rescans the text from offset 0 on every call, so a builder that
// locates every row of a large file pays (rows x file size). This returns ts-morph's exact numbers:
// line = 1 + number of "\n" before pos; column = 1 + distance from the last "\n" or "\r" before pos.
export function lineLocator(text: string): (pos: number) => { line: number; column: number } {
  const newlines: number[] = [];
  const breaks: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10) { newlines.push(i); breaks.push(i); } else if (code === 13) breaks.push(i);
  }
  const before = (sorted: number[], pos: number): number => {
    let lo = 0, hi = sorted.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (sorted[mid]! < pos) lo = mid + 1; else hi = mid; }
    return lo;
  };
  return (pos: number) => {
    const k = before(breaks, pos);
    return { line: before(newlines, pos) + 1, column: pos - (k === 0 ? 0 : breaks[k - 1]! + 1) + 1 };
  };
}
