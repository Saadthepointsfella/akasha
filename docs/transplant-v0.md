# Akasha Transplant Slice Engine v0

A bounded, evidence-backed tool for extracting a code slice from a scanned
codebase. It walks the verified call graph (and optionally resolved
references) from a seed symbol, producing a manifest of included files,
frontier boundaries, and open questions.

**This is not a complete dependency graph. This is not a turnkey transplant.**

## What it does

- Takes a seed symbol (by ID or file+line) and walks the proven static call
  graph forward from that seed
- Collects all reachable symbols + their files as the "slice"
- Identifies frontier boundaries: external calls, abstained edges, unresolved
  references, data objects, reverse-in sites, unmodeled boundaries
- Produces a manifest with grab list, rewire list, and open questions
- Optionally copies files verbatim (no rewriting)

## What it does NOT do

- Create new evidence or verify new facts
- Traverse unresolved references or module-grain imports as closure edges
- Call resolved references "dependency truth" on TS/Rust
- Silently assign ambiguous source symbols
- Silently truncate (all caps are marked)
- Rewrite code in --emit-files
- Imply completeness or turnkey portability

## Per-stack honesty

| Stack | References | Resolution | Density | Mode |
|-------|-----------|------------|---------|------|
| Python | Typed (referenceKind) | Sparse | Calls-dominant | "reference reach partial and sparse; closure calls-dominant" |
| TypeScript | Untyped | Dense | Usage expansion | "references dense, kind unknown; usage expansion not dependency truth" |
| Rust | Untyped | Dense | Usage expansion | "references dense, kind unknown; usage expansion not dependency truth" |

## Traversal modes

- **calls_first** (default): Forward BFS over proven CALLS edges only
- **calls_plus_resolved_reference_usage**: Calls BFS + ONE hop over resolved
  references. References are usage evidence, not dependency truth (TS/Rust)

## CLI

```bash
# Create a session
pnpm akasha:transplant:v0 create --target <runRoot> --seed <symbolId>
pnpm akasha:transplant:v0 create --target <runRoot> --file <path> --line <n>

# Expand (add more symbols — agent judgment)
pnpm akasha:transplant:v0 expand --target <runRoot> --session <id> --ids <sym1,sym2>

# Exclude
pnpm akasha:transplant:v0 exclude --target <runRoot> --session <id> --ids <sym1>

# Decide on frontier
pnpm akasha:transplant:v0 decide --target <runRoot> --session <id> --frontier-id <id> --state marked_rewire

# Status
pnpm akasha:transplant:v0 status --target <runRoot> --session <id>

# Manifest
pnpm akasha:transplant:v0 manifest --target <runRoot> --session <id> --format markdown

# Emit files (verbatim copy)
pnpm akasha:transplant:v0 emit-files --target <runRoot> --session <id> --out <dir>
```

## MCP tools

Available through the dogfood MCP server registered by `pnpm akasha:claude:install`:

- `transplant_create` — Create a new slice session
- `transplant_expand` — Add symbols (agent judgment)
- `transplant_exclude` — Remove symbols (history preserved)
- `transplant_decide` — Decide frontier items
- `transplant_status` — Session status / list
- `transplant_manifest` — Generate manifest (JSON or markdown)

All tools carry the standard caveat and `canPresentAsCompleteGraph: false`.
The onboarding entry remains CLI-first for v1 because session discovery and validation UX are still usable-but-rough; MCP exposure does not raise that maturity verdict.

## Agent session loop

```
1. transplant_create(symbolId) → get sessionId, inspect frontier
2. For each interesting frontier item:
   - Use symbol_definition / who_calls / references to investigate
   - transplant_decide(frontierId, state, note)
3. If more symbols needed:
   - transplant_expand(sessionId, symbolIds, note)
4. When ready:
   - transplant_manifest(sessionId, "markdown")
5. Optional:
   - emit-files to copy verbatim
```

## Known blind spots

- Config/env reads not modeled
- Symbol-grain imports not closure edges (ride-along context only)
- Runtime behavior not modeled
- Module imports not closure edges
- Concurrency not supported (single-session-only)
- Table→DDL backing is `unknown_not_backed` unless artifacts back it
- No skill emission harness
- Behemoth streaming is synthetic-fixture-only (real oxc-scale not tested)

## Manifest format

`transplant_manifest.v0.json`:
- `metadata`: repo, commit, tier_header, walk_density_disclosure,
  unmodeled_declarations, canPresentAsCompleteGraph:false
- `grab_list`: per-file symbols, provenance mix, tier stamp, reverse-in count
- `data_objects`: table + ddl_backed (honest)
- `rewire_list`: marked_rewire + external boundaries
- `open_questions`: ALL undecided frontier (never dropped)
- `provenance_note`: verbatim attribution

## Emit-files warning

Files are copied verbatim. No imports, configs, environment reads, package
manifests, or runtime wiring are rewritten. Use the rewire list and open
questions before attempting to run the slice elsewhere.
