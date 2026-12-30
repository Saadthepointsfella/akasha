# Evidence Meta-Contract v0

Akasha now has several evidence-producing layers: the extractor, Graph Index,
SCIP projections, future DATA bridges, future security detectors, and future
call graph adapters. These layers do not prove the same things. Evidence
Meta-Contract v0 gives them a shared row shape for saying what was observed,
what was projected, what was inferred, what is still unknown, and what a consumer
may or must not claim.

This is a contract for future adapters. It does not migrate existing extraction,
graph, SCIP, DATA, security, or call graph artifacts.

## Evidence Classes

Akasha consumers must preserve the difference between these categories:

- Source fact: direct artifact/source fact, such as a file inventory row or a
  parsed/skipped state.
- Projection: a read-optimized or adapter-produced view over source truth.
- Derived value: a deterministic value computed from facts, such as degree.
- Inference: useful evidence with an inference step, such as a SCIP source owner
  inferred by preceding definition interval.

Inferred values may be useful context, but they must not be stored or consumed as
if they were stronger facts.

## EvidenceRowV0

`EvidenceRowV0` is the shared evidence row. It carries:

- `schema_version`
- evidence identity and source layer
- source artifact and source truth references
- `projection_not_source_of_truth`
- subject and relationship
- evidence tier and confidence
- limits and unknowns
- supported and forbidden claims
- evidence refs
- validation state

Every row must have evidence refs. Unknowns are first-class and must be listed in
`unknowns`, using an empty array only when none are known.

## Evidence Tiers

The v0 tier set is intentionally conservative:

- `source_fact`: direct source/artifact fact.
- `accepted_static_parse`: deterministic parser/resolver evidence from Akasha
  extraction, such as a resolved import.
- `accepted_static_index`: deterministic static index evidence from an external
  indexer when the relationship is directly present.
- `accepted_by_ast_containment`: forward-declared for future AST body-span
  containment. Current SCIP preceding-definition interval output may not use it.
- `inferred_static`: static evidence with an inference step.
- `candidate_static`: useful static evidence that is weak, ambiguous, partial, or
  not accepted.
- `observed_runtime`: explicit runtime-observed evidence from logs, traces, or
  tests.
- `candidate_runtime`: partial or weak runtime-like evidence.
- `human_asserted`: human-authored claim, not mechanically verified.
- `unknown`: known unknown or absence of evidence.

## Confidence

`EvidenceConfidence` is constrained to `high`, `medium`, `low`, or `unknown`.
It is descriptive only. Confidence never authorizes a claim by itself. Claim
authorization is computed from tier, relationship kind, limits, unknowns, and the
claim requirement policy.

## Limits

`EvidenceLimits` is the per-row claim boundary. It includes booleans for claims
such as complete graph, all references, runtime dependency, call proof, safe edit,
full blast radius, data lineage, and lexical containment. It also carries scope,
extraction, inference method, additional evidence requirements, and consumer
warnings.

Safe edit and full blast radius are blocked in v0.

## Unknowns

`EvidenceUnknown` records what remains unresolved, why it matters, and which
claims it blocks. Consumers must inspect unknowns before relying on absence.
Missing evidence is not proof of absence.

## Claim Requirement Policy

`ClaimRequirementPolicyV0` defines the required relationship kinds, allowed tiers,
required limits, and blocking unknown kinds for each claim. A built-in default
policy is provided as `DEFAULT_CLAIM_REQUIREMENT_POLICY_V0`.

The policy is explicit so consumers can audit why a claim was allowed or denied.
The computation must not be a hand-maintained static blocker list.

## Claim Gate

`computeClaimGateV0` accepts evidence rows, requested claims, and an optional
policy. It returns `ClaimGateResult` with:

- `can_claim`
- `must_not_claim`
- required warnings
- blocking unknowns
- strongest evidence tier by claim
- explanation codes
- evidence IDs used
- policy used

This makes the claim gate a function of present evidence and declared policy. If
a required evidence row is removed, the gate result changes.

## SCIP Edges Are Not Calls

Current SCIP symbol edges are static reference evidence. Source ownership is
inferred using a preceding-definition interval and lexical body containment is
not proven. They may support symbol-reference context with warnings. They must
not authorize runtime call, runtime dependency, safe edit, full blast radius, or
unused/no-reference claims.

## AST Containment

`accepted_by_ast_containment` is forward-declared. It is valid only when an
adapter has real AST/function/class body spans and can prove the occurrence is
inside the accepted body span. Current SCIP output does not satisfy this.

## Code-Data Rays

Code-data rays require explicit `reads_data`, `writes_data`, or `invokes_rpc`
evidence. File names, folders, labels, visual proximity, or string similarity are
not enough. Candidate string-literal evidence may be review context, but data
lineage requires accepted bridge evidence.

## Security Views

Security views need detector evidence. Candidate static security signals can be
review context for a possible control, but they are not security verdicts.

## Future Adapters

Future DATA, security, call graph, runtime trace, and context-reader adapters
should emit `EvidenceRowV0` rows before consumers make claims from their output.
They should set limits honestly, emit unknowns explicitly, and use
`computeClaimGateV0` to derive allowed claim language.
