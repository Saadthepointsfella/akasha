// Akasha SCIP Calls Serving v0 — neutral call-site classifier.
//
// Only references PROVEN to be invocations may become CALLS candidates. Invocation-ness is established
// by the language substrate's CALL rows (ts-morph CallExpression/NewExpression, Python ast.Call, Rust
// lexical call observation) — NOT by language_references (which include imports, type mentions, property
// mentions, and values-passed-by-name). This module maps a substrate call-row `callKind` to a neutral
// role and decides CALLS-candidacy. It is framework- and language-NEUTRAL: it keys only on the coarse
// call-kind vocabulary already emitted by the substrates, never on names or framework strings.

export type CallSiteRole =
  | "INVOCATION"
  | "METHOD_INVOCATION"
  | "CONSTRUCTOR_INVOCATION"
  | "MACRO_INVOCATION"
  | "NON_CALL_REFERENCE"
  | "IMPORT_REFERENCE"
  | "TYPE_REFERENCE"
  | "FIELD_OR_PROPERTY_REFERENCE"
  | "UNKNOWN_REFERENCE_ROLE";

// Coarse call-kind vocabulary emitted by the substrates:
//   TS base:  function_call | method_call | constructor_call | optional_call | unknown_call
//   Python:   function_call | constructor_call | method_call | unknown
//   Rust lex: (no callKind — lexical call observation; treated as INVOCATION-candidate only when a
//             resolved reference confirms a callable target, see the extractor)
export function callKindToRole(callKind: string | null | undefined): CallSiteRole {
  switch (String(callKind || "").toLowerCase()) {
    case "function_call": return "INVOCATION";
    case "method_call": return "METHOD_INVOCATION";
    case "optional_call": return "METHOD_INVOCATION";
    case "constructor_call": return "CONSTRUCTOR_INVOCATION";
    case "macro_call": return "MACRO_INVOCATION";
    case "unknown":
    case "unknown_call":
    default: return "UNKNOWN_REFERENCE_ROLE";
  }
}

// Roles that may become a CALLS edge (when a callee is also resolved). MACRO_INVOCATION is intentionally
// NOT a CALLS candidate in v0 (macro→callable target semantics are not safely supported).
const CALLS_CANDIDATE_ROLES: ReadonlySet<CallSiteRole> = new Set<CallSiteRole>([
  "INVOCATION", "METHOD_INVOCATION", "CONSTRUCTOR_INVOCATION",
]);

export function isCallsCandidateRole(role: CallSiteRole): boolean {
  return CALLS_CANDIDATE_ROLES.has(role);
}

// Reference-role classification (used when explaining WHY a non-call reference was skipped — never to
// PROMOTE a reference into a call). Keys on the substrate's referenceKind where present.
export function referenceKindToRole(referenceKind: string | null | undefined): CallSiteRole {
  switch (String(referenceKind || "").toLowerCase()) {
    case "call_target": return "INVOCATION"; // python marks the callee identifier of a call
    case "import":
    case "import_reference": return "IMPORT_REFERENCE";
    case "type":
    case "type_reference":
    case "annotation": return "TYPE_REFERENCE";
    case "attribute":
    case "property":
    case "field": return "FIELD_OR_PROPERTY_REFERENCE";
    case "decorator_reference":
    case "identifier": return "NON_CALL_REFERENCE";
    default: return "UNKNOWN_REFERENCE_ROLE";
  }
}

// Reason vocabulary for a CALLS abstain (typed honesty boundary, never a fabricated concrete edge).
export type CallsAbstainReason =
  | "unresolved_dynamic_dispatch"
  | "generic_type_dispatch"
  | "trait_object_dispatch"
  | "function_pointer_call"
  | "closure_variable_call"
  | "external_callee"
  | "unresolved_reference"
  | "unindexed_callee"
  | "non_callable_target"
  | "caller_context_gap"
  | "coverage_excluded"
  | "unknown_reference_role";

// Classify why a call-site with no statically-resolved concrete callee abstains. `resolutionState` is
// the substrate resolution of the callee reference/call; `role` is the call-site role. We do NOT claim
// to distinguish every dynamic-dispatch sub-kind from substrate alone — when only "unresolved" is known
// for a method/optional call, that is honestly `unresolved_dynamic_dispatch`; a bare unresolved function
// reference is `unresolved_reference`; an external resolution is `external_callee`.
export function classifyAbstainReason(input: {
  role: CallSiteRole;
  resolutionState: string | null | undefined;
  calleeFound: boolean;       // a resolved symbol id was produced
  calleeIsCallable: boolean | null; // null when the callee symbol could not be looked up (unindexed)
}): CallsAbstainReason {
  const rs = String(input.resolutionState || "").toLowerCase();
  if (input.calleeFound && input.calleeIsCallable === false) return "non_callable_target";
  if (input.calleeFound && input.calleeIsCallable === null) return "unindexed_callee";
  if (rs === "external") return "external_callee";
  if (rs === "ambiguous") return input.role === "METHOD_INVOCATION" ? "unresolved_dynamic_dispatch" : "unresolved_reference";
  // unresolved / missing:
  if (input.role === "METHOD_INVOCATION") return "unresolved_dynamic_dispatch";
  return "unresolved_reference";
}
