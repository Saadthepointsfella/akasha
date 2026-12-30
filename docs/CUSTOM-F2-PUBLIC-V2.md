# Public F2 composition contract v2

`akasha.custom_operation.v2` is a versioned data-only public composition. In the
RC.5 F2 checkpoint its steps are bounded API_CALL_PATTERN_MIGRATION operations;
other primitives are refused until their public composition compiler is wired.
The existing v1 format is historical/internal compatibility, not public F2
engineering authority. V2 never accepts engineContext, provider verdicts, recipe
definitions, candidate sites or executable validation commands.

V2 keeps the existing step anatomy and dependency limit. A step's intentTemplate
contains only migration: kind REORDER_POSITIONAL_2, two distinct oldRoles and the
same roles in reversed newRoles. Its target is PARAM_TARGET or STATIC_TARGET.
CANONICAL_TARGET values are `{kind: "SYMBOL", targetRef: "TARGET-..."}` from the
public resolver. Resolve every target against the current repository/index;
source-hash and Rust-load trust checks apply before native compilation.

The common runtime supplies resolved target records through a private transport
envelope that callers cannot populate. The Custom Operation compiler invokes the
same public F2 compiler as a single preview, then composes its internal subplans
into one PatchPlan/transaction. Semantic classifications and recipe authority
are not fields of the public definition. Definition hashes cover version,
previousId, identity and all engineering decisions; createdAt stays noncanonical.

V1 definitions are not silently restamped as V2. Create a new operation ID and
retain previousId; historical definitions are archived outside active discovery.
