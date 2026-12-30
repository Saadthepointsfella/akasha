# Stack Ingest Contract v0

This document is the normative, stack-neutral contract between a language base/semantic ingest and
the shared Akasha postpasses. Stack adapters may differ in parser and index format; they may not
differ in the meaning of the rows below. The JSON-schema bundle in
`schemas/language_substrate_contract.v0.schema.json` is the machine-readable companion.

## Callable-scope rows

Every base substrate MUST emit one `akasha.language_symbol.v0` row for every source-backed callable
scope it can prove, including:

- named functions and nested functions;
- methods and constructors;
- bound arrow/function expressions and anonymous callbacks;
- Python lambdas; and
- Rust functions, methods, and closures.

Each callable row MUST provide:

- a deterministic `symbolId` derived only from normalized source path, callable kind, stable
  source coordinates, and (when present) the stable source binding;
- `symbolKind` from the shared callable vocabulary (`function`, `method`, `constructor`,
  `arrow_function`, `lambda`, or `closure`);
- a complete `sourceLocation` spanning the callable scope, not merely its definition token;
- `callableScope: true`;
- `anonymous: true` only when the source provides no stable binding name; and
- provenance identifying the parser/index artifact that proves the scope and span.

An anonymous callable MUST have a deterministic display identity of the form
`<anonymous:ENCLOSING@LINE:COLUMN>`, where `ENCLOSING` is the nearest stable source binding or
`module`. Re-running the same adapter on byte-identical source MUST produce the same `symbolId` and
display identity. Adapters MUST NOT use traversal counters, wall-clock data, or random values in
either identity.

`sourceLocation` uses one-based lines and columns and is required for callable rows. An adapter may
also emit zero-based UTF-8 `byteRange: {start, end}` when its parser proves those offsets. When a
parser cannot prove a complete callable span, it MUST emit a typed unknown/abstain rather than a
truncated callable container.

## Caller attribution

For a proven call site, the shared calls postpass chooses the smallest source-backed callable span
that contains the call site. This is the nearest enclosing callable. Named and anonymous callables
participate in one containment set; a named outer scope MUST NOT outrank a smaller anonymous or
nested scope.

Every proven calls edge carries both:

- `callerSymbolId`: the nearest enclosing callable selected by containment; and
- `enclosingTopLevelSymbolId`: the named-only callable that the legacy attribution
  would have selected, or the same ID when no distinct outer named callable exists.

If the smallest containing callable is tied, unresolved, external, or lacks a complete span, the
postpass MUST emit a typed caller-context abstain. It MUST NOT break the tie by name, stack, or
repository-specific rules.

## Per-stack obligations

| Stack | Base proof source | Required callable coverage |
| --- | --- | --- |
| TypeScript/JavaScript | TypeScript AST / ts-morph | functions, methods, constructors, nested functions, bound arrows/function expressions, anonymous arrows/function expressions |
| Python | Python `ast` | functions, async functions, methods (including `__init__`), nested functions, lambdas |
| Rust | Rust parser/lexical base with balanced source spans | free/nested functions, impl/trait methods, closures; ambiguous or unbalanced spans abstain |

Semantic overlays may enrich identity and resolution, but merging MUST retain every proven base
callable scope and its full source span. A semantic definition-token range MUST NOT shrink a proven
base callable body range.

## Evidence grade

Callable containment is `proven` only when the adapter supplies an exact source-backed span and the
call site lies within it. Name matching, indentation guessing, repository-specific path rules, and
runtime-type speculation are not proof. Unresolved cases remain typed abstains with their reason.

## Semantic relationships

Semantic ingests emit `akasha.language_relationship.v0` rows with this direction and meaning:

- `sourceSymbolId` / `sourceScipSymbol` is the concrete implementor or overriding member;
- `targetSymbolId` / `targetScipSymbol` is the interface, trait, abstract/base symbol, or member it
  implements/overrides;
- `relationshipKind` is `implements` for type-level relationships and `overrides` for callable
  member relationships; and
- `provenance` identifies the exact semantic index relationship (or, for Rust producers that omit
  SCIP relationships, the resolved explicit `impl Trait for Type` source+SCIP join).

This direction is the SCIP direction: the `SymbolInformation` for the implementing symbol contains
a `Relationship.symbol` pointing at the declared/base symbol with `is_implementation=true`.
`is_reference`, when also present, is retained as evidence but is not required for an implementation
row. `is_type_definition` and `is_definition` are different relationships and MUST NOT be promoted
to implementation edges.

Each row MUST contain a deterministic `relationshipId`, `language`, `relationshipKind`, both raw
SCIP identities, `resolutionState`, and provenance. Local substrate IDs are included when both ends
resolve to emitted local symbols. A missing or external endpoint remains a relationship row but is
not eligible for a local dispatch edge.

Indexer absence is not negative evidence. If a producer emits no implementation relationships,
the stack summary MUST record a typed `semantic_relationships_absent` boundary. A stack adapter may
recover an explicit relationship only when source syntax names the relationship and SCIP resolves
both identities; name-only matching is forbidden.

## Dispatch-family calls

Dispatch expansion is a distinct evidence family. Given a proven call site whose statically-resolved
callee is a declared/base callable, the shared postpass may emit
`edgeKind: "dispatch_implements"` to each local callable whose relationship row proves it implements
that exact callee. These rows are never rewritten as direct `CALLS` edges and are served in a
separate flagged block. Missing relationships, unresolved endpoints, and dynamic receiver sets stay
typed abstains.
