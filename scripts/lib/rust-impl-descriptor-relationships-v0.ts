// Rust-only: recover trait-implementation relationships from rust-analyzer SCIP symbol descriptors.
//
// WHY THIS EXISTS. rust-analyzer's SCIP output carries no SymbolInformation.relationship rows at all
// (measured on lemmy: 0 relationships across 18,878 SymbolInformation entries), so the generic
// relationship reader — which is correct, and does produce rows on Python indexes — has nothing to read
// and the Rust substrate proves zero `implements`. The relation is not missing from the index; the
// rust-analyzer symbol descriptor encodes it directly:
//
//     ...impls/site/impl#[Site][Crud]read().     two bracket groups => TRAIT impl:    Site implements Crud
//     ...impls/vote/impl#[VoteView]list_for_post()  one bracket group => INHERENT impl: no trait, no edge
//
// The descriptor is written by the compiler front end from a resolved type, so an edge read off it has
// the same warrant as a CALLS edge read off a resolved occurrence: compiler-proven, not inferred. This
// module derives nothing beyond what the descriptor literally states — no name matching, no heuristics.
// Anything the grammar does not state exactly becomes a typed abstention.
//
// SCOPE. This is rust-adapter-local by law: it is imported only by the Rust StackEngineProfile builder.
// Core stays framework-agnostic; a different language's profile that has real relationship rows keeps
// using the generic reader untouched.

export type RustImplDescriptor = { selfType: string; traitType: string | null; implPrefix: string };

export type RustImplEdge = {
  implementorType: string;   // full descriptor form, generics preserved: `ObjectId<T>`
  implementorName: string;   // base name for anchoring: ObjectId
  traitType: string;         // full descriptor form: `From<DbUrl>`
  traitName: string;         // base name: From
  path: string;
  line: number | null;
  lineSource: "impl_block_definition" | "earliest_member_definition" | null;
  anchorScipSymbol: string;
};

export type RustImplAbstention = {
  kind: "unnameable_impl_self_type" | "impl_line_unresolved";
  path: string;
  reason: string;
  scipSymbol: string;
};

// Parse `impl#[A][B]` out of a descriptor. Bracket contents are backtick-quoted by rust-analyzer
// whenever the name is not a bare identifier, and a quoted name MAY ITSELF CONTAIN `]` — for example
// `impl#[SensitiveString][`AsRef<[u8]>`]`. A naive [^\]]+ truncates that trait to "AsRef<[u8", so the
// scan is backtick-aware rather than regex-based.
export function parseRustImplDescriptor(scipSymbol: string): RustImplDescriptor | null {
  const at = scipSymbol.indexOf("impl#[");
  if (at < 0) return null;
  let p = at + "impl#".length;
  const groups: string[] = [];
  while (p < scipSymbol.length && scipSymbol[p] === "[") {
    p += 1;
    if (scipSymbol[p] === "`") {
      p += 1;
      const close = scipSymbol.indexOf("`", p);
      if (close < 0) return null;
      groups.push(scipSymbol.slice(p, close));
      p = close + 1;
      if (scipSymbol[p] !== "]") return null;
      p += 1;
    } else {
      const close = scipSymbol.indexOf("]", p);
      if (close < 0) return null;
      groups.push(scipSymbol.slice(p, close));
      p = close + 1;
    }
    if (groups.length === 2) break;
  }
  if (groups.length === 0) return null;
  return { selfType: groups[0]!, traitType: groups[1] ?? null, implPrefix: scipSymbol.slice(at, p) };
}

// Base name of a possibly-generic, possibly-pathed type expression: `either::Either<L, R>` -> Either.
export function rustTypeBaseName(t: string): string {
  let s = t.trim().replace(/^&\s*(?:'[A-Za-z_]\w*\s*)?(?:mut\s+)?/, "");
  let depth = 0, cut = s.length;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (c === "<") { if (depth === 0) cut = i; depth += 1; } else if (c === ">") depth -= 1;
  }
  s = s.slice(0, cut);
  const parts = s.split("::");
  return (parts[parts.length - 1] || s).trim();
}

/**
 * Derive IMPLEMENTS edges for one document.
 *
 * @param relativePath        document path, already repo-normalized
 * @param symbolInfoSymbols   every SymbolInformation.symbol in the document
 * @param definitionLineByScipSymbol  1-based line of each symbol's DEFINITION occurrence in this document
 */
export function rustImplEdgesForDocument(
  relativePath: string,
  symbolInfoSymbols: Iterable<string>,
  definitionLineByScipSymbol: ReadonlyMap<string, number>,
): { edges: RustImplEdge[]; abstentions: RustImplAbstention[] } {
  const all = Array.from(symbolInfoSymbols);
  const edges: RustImplEdge[] = [];
  const abstentions: RustImplAbstention[] = [];
  const seen = new Set<string>();

  for (const sym of all) {
    const d = parseRustImplDescriptor(sym);
    if (!d || !d.traitType) continue;                       // no impl descriptor, or inherent impl: no edge
    const key = `${d.selfType}\u0000${d.traitType}`;
    if (seen.has(key)) continue;
    seen.add(key);

    // rust-analyzer writes `_` when the self type has no nameable descriptor form (macro-generated
    // paths such as `comment_actions::table`). We cannot name the implementor, and several distinct
    // impls collapse onto the same `_`, so emitting an edge would be both unnamed and an undercount.
    if (d.selfType === "_" || d.traitType === "_") {
      abstentions.push({ kind: "unnameable_impl_self_type", path: relativePath, scipSymbol: sym,
        reason: "rust-analyzer emitted `_` for the impl self type or trait; the implementor cannot be named from the descriptor." });
      continue;
    }

    // Line resolution, labelled on every edge so an approximate line is never presented as the exact
    // one: prefer the impl block's own definition occurrence; otherwise take the earliest definition
    // among that impl's members, which is inside the block by construction.
    const anchor = all.find((x) => x.endsWith(d.implPrefix));
    let line = anchor ? definitionLineByScipSymbol.get(anchor) ?? null : null;
    let lineSource: RustImplEdge["lineSource"] = line !== null ? "impl_block_definition" : null;
    if (line === null) {
      let earliest: number | null = null;
      for (const [s, ln] of definitionLineByScipSymbol) {
        if (!s.includes(d.implPrefix)) continue;
        if (earliest === null || ln < earliest) earliest = ln;
      }
      if (earliest !== null) { line = earliest; lineSource = "earliest_member_definition"; }
    }
    if (line === null) {
      abstentions.push({ kind: "impl_line_unresolved", path: relativePath, scipSymbol: anchor ?? sym,
        reason: "No definition occurrence for the impl block or any of its members; the edge holds but carries no source line." });
    }

    edges.push({
      implementorType: d.selfType,
      implementorName: rustTypeBaseName(d.selfType),
      traitType: d.traitType,
      traitName: rustTypeBaseName(d.traitType),
      path: relativePath,
      line,
      lineSource,
      anchorScipSymbol: anchor ?? sym,
    });
  }

  return { edges, abstentions };
}

export const RUST_IMPL_DESCRIPTOR_CAVEAT =
  "Implements edge is read from the rust-analyzer SCIP symbol descriptor `impl#[SelfType][Trait]`, which the compiler front end writes from a resolved type. Direction is implementor to trait. Derive-generated impls are included and have no source impl block; the line is the impl block or its earliest member, labelled by lineSource.";
