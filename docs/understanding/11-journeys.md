# Journeys

`akasha journeys [--from <file|function>] [--kind declared|handoff|test] [--tier <tier>] [--json]`, MCP `akasha_journeys`,
`GET /api/understand/journeys`. Stored at scan time in `understand/v1/journeys.json`.

All three surfaces return the same response:

- **By default:** a summary and the first 20 journeys in stable order. The summary has counts by
  receiving package and by ending, and the nested-handoff counts.
- **More:** `--page <n>` (`?page=`, `page`) returns the next 20, and `--all` (`?all=1`, `all`)
  returns every journey.
- **No journeys:** a typed `NO_JOURNEYS` with a code, never an empty list. The codes are:
  - `DEPENDENCIES_NOT_INSTALLED`, "dependencies not installed: handoff entries cannot be proven".
    It is set when calls receive functions but none resolves to an outside package.
  - `JOURNEYS_LANGUAGE_NOT_SUPPORTED`
  - `JOURNEYS_NONE_FOUND`
- **Notices:** they carry the same reason with any answer from that scan.

A journey starts at a real way into the code and follows proven function-level calls to the nearest
database write. If no write is reachable, it says where the trail stops and why. Each journey is
one proven path, not the flow.

## Entries

- **declared**:
  - A source file that a `package.json` script runs through a runner (`node`, `tsx`, `ts-node`,
    `bun`, `deno`, `vite-node`, …), or a `bin` target that is a source file. The entry is that file's
    module scope.
  - A callback registered with `test()`/`it()` (or `.only`, `.skip`, …) in a test file. Hooks and
    `describe` blocks are not tests.
  - Labelled "declared entry". Tests are hidden unless `--kind test`.
- **handoff**: a function handed, at module scope or through a decorator or attribute, to a symbol
  whose SCIP package is not one of the repo's own packages. Labelled "handed to <package>". It is
  not an entry when any of these holds (each is counted under `handoffNotEntry.<reason>`):
  - **resultBound**: the call's result is bound straight to a name the repo keeps
    (`const Button = forwardRef(fn)`, `static C: Lazy<T> = Lazy::new(f)`, `export default memo(fn)`).
    The package hands back a value the repo uses. Only a direct callee counts: a builder chain
    (`procedure.input(z).query(fn)`) is not a bound result.
  - **handedElsewhere**: the function is handed over somewhere else too (`#[instrument]` on a handler
    that `Handler::with_state(handler::<T>, s)` registers).
  - **reachedThroughTrait**: a decorated method the repo already reaches through its trait or
    interface (`#[instrument]` on a store method behind `Store#get()`).
  - **provenCaller**: an argument handoff whose function the repo also calls. A decorator or
    attribute stays an entry even then (a route handler that another handler calls).
- **derived handoff**: a named function handed to an outside package inside another function
  (`get(handler)` in a router builder) when an entry reaches that function over proven calls and
  links, and the result is not bound. Labelled "handed to <package> (<call>) in <function>"; the
  journey records `registeredIn` (the function and the handing line).

Never an entry:

- **A file with no proven caller.** Having no caller does not make a file an entry.
- **An inline function handed over inside another function** (`useMemo(fn)`, `match().with(fn)`,
  `$transaction(fn)`), and a named one whose holder no entry reaches. It becomes a labelled link
  from that function ("handed to <package> (<call>)"), and the walk follows it only when it
  reaches that function.
- **A callback passed to the language's own library** (`Array#map`). Treated the same way, as a
  link labelled "callback passed to map".

`nestedHandoffs` counts the functions handed over inside another function, and how many of those
sit in a function that no entry reaches. It also gives the top five receiving packages for those.
That count is how many ways in this rule might be missing.

### How the rule was chosen

Four candidate rules were scored against hand labels (REGISTERS, WRAPS, LAZY, OTHER) for every
receiving symbol with 5 or more handoffs on documenso (dependencies installed), rustical,
vaultwarden and axum_admin, with REGISTERS as the positive class. The labels were for
evaluation only; the engine has no library lists.

| Rule | Precision | Recall |
| --- | --- | --- |
| Before: module-scope handoff, no proven caller | 0.632 | 0.764 |
| ... and no other handoff of the function | 0.663 | 0.764 |
| ... plus nested handoffs whose holder an entry reaches | 0.457 | 0.923 |
| This rule (scored on the engine's own entries after rescanning the four repos) | 0.881 | 0.940 |

The first three rows were scored by an evaluation script over the same scans (778 positive rows on
the rescans). Known misses: zod `refine`/`transform` (a schema built by a chain, bound like a tRPC route),
inline handlers registered inside React components (konva `on`, `useHotkeys`), and handlers
registered inside a trait impl that the package calls (rustical's DAV `Service::call`).

## Walk (`scripts/lib/understand-journeys-v1.ts`)

- The walk runs breadth-first over proven call edges and the links above. It takes the shortest
  path to the nearest function whose body holds a write (create, update, delete, upsert). Ties go
  to the highest call count, then to path order.
- If no write is reachable, it follows the highest-count proven edge to a leaf, for at most 8 hops.
  The end is "trail stops here", with the most common abstention at that function as the reason.
- No node is visited twice, and the walk never bridges an unresolved call.
- The output is byte-identical for the same scan.

## Evidence it reads

| Piece | Where |
| --- | --- |
| Entry syntax | `language-substrate/<lang>/base/v1/language_entry_evidence.ndjson` (provider) |
| Receivers resolved against SCIP | `calls/v1/calls_entry_evidence.ndjson` (calls postpass) |
| Module-scope callees | `calls_abstains.ndjson` `resolvedCallee` on `caller_context_gap` rows (not counted as edges) |
| Writes | `render-pack/v1/data_ray_code_contexts.ndjson` `enclosingSymbolId` |

## Language support

| Language | Status | Why |
| --- | --- | --- |
| TypeScript/JS | supported when SCIP runs | ts-morph sees arguments, decorators and import bindings; SCIP proves calls and the receiving package |
| Rust | supported when SCIP runs (`scip_rust`) | tree-sitter-rust sees `fn main`, attributes and function arguments; rust-analyzer's SCIP resolves attribute macros to their crate |
| Python | not yet | the provider emits no entry evidence; write rays get no containing function. scip-python resolves an imported decorator to its package (`@router.post` to fastapi's `` `fastapi.routing`/APIRouter#post(). ``) once Akasha's preload splits package file lists on either separator; before that fix every such name was a `local` symbol on Windows |

## Tiers

Each entry carries a tier:

| Tier | Kind | Meaning |
| --- | --- | --- |
| `declared` | declared | A package.json target, `fn main` in a Cargo binary target, or a test (TypeScript `test()`/`it()`, Rust `#[test]`, `#[tokio::test]`, `#[rstest]`, ...) |
| `resolved` | handoff | The receiving call or attribute resolves in the index to a package or crate outside the repo |
| `by_import` | handoff (TypeScript) | The receiver did not resolve, but the function is handed straight to a binding imported from a bare package specifier that a package.json lists and that is not a workspace package. Labelled "handed to <package> (by import, not resolved)". A chain (`app.get(fn)`, `x().y(fn)`) stays unproven. Hidden unless asked for by name (`--tier by_import`): on documenso 123 of its 125 were `forwardRef`; the summary counts the hidden ones. |
| `attribute_unresolved` | handoff (Rust) | An attribute macro the index did not resolve. Labelled "handed to #[path] (attribute, crate not resolved)". The crate is never guessed. |

## Dependencies

A `resolved` handoff needs the receiving package to resolve, which means dependencies must be
installed (`node_modules`, Cargo registry). When nothing resolves, every surface says
`DEPENDENCIES_NOT_INSTALLED`, and TypeScript can still offer `by_import` journeys (`--tier by_import`). Writes inside
`prisma.$transaction(fn)` need the generated Prisma client. When those callbacks don't resolve,
the answer carries `PRISMA_CLIENT_NOT_GENERATED` with the number of writes involved. Akasha never
runs install or generate commands.

## The Rust syntax pass on tree-sitter

`scripts/lib/rust-syntax-tree-sitter-v1.ts` replaces the regex lexer. It runs web-tree-sitter
with the vendored `tree-sitter-rust.wasm`, which is pure WASM: the same code on every OS, with
no native build step and no Rust toolchain needed.

Macro arguments that are ordinary expressions (`format!`, `vec!`, `assert!`, `json!(...)`) are
re-parsed in place, so closures and calls inside them are seen. Macros with their own syntax keep
a scan for `name(`.

Kept for consumers: the adapter id `rust-lexical-substrate-v0` and the tiers `lexical_only` and
`rust_lexical`. Only `parserKind` changed, to `tree_sitter_rust`.

Differences from the regex pass, measured on rustical and vaultwarden:

- **Calls.** Rows that were not calls are gone:
  - `fn name(` definitions
  - attribute arguments (`#[instrument(skip(..))]`, `cfg(...)`)
  - tuple patterns (`Some(x) =>`, `if let Ok(..)`)
  - tuple struct declarations
  - text inside comments and strings

  Turbofish calls (`collect::<Vec<_>>()`) are new. All 428 proven call sites in rustical are still
  found (the row count went from 10,308 to 7,232).
- **Symbols.**
  - Gone: items inside comments and strings, and items inside `macro_rules!` and `quote!`
    templates, which exist only where the macro expands. Also gone: closures misread from `||`
    and from `|` in `matches!` patterns.
  - Corrected: functions are no longer marked `method` because an `impl Trait` in a return type
    looked like an impl block. `pub async fn` and `pub(crate) fn` are now `exported`.
- **Imports.** `pub use` is now included. Locations point at the `use` line itself: the old regex
  could start on the blank line before it, so most import ids changed.
- **Labels.** `callableEvidence` reads `parsed_rust_function_body` and `parsed_rust_closure`.
