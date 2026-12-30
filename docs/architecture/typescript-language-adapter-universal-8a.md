# TypeScript Language Adapter Universal 8A

Universal 8A v0 is an accepted universal framework/entrypoint evidence layer.
It is a universal schema plus a recognizer registry, not a framework-agnostic
detector that supports every stack automatically. Promotion means its accepted
output directory is included in the zero-delta-protected baseline set, so future
unintended drift in the 8A universal artifacts fails the baseline comparator.

The architectural claim for v0 is: general by design, Next.js App Router proven
only.

## Inputs

8A v0 consumes accepted universal 6A evidence only. 6A provides route file nodes
and sanitized symbol identity metadata such as `symbol_display_name`,
`normalized_symbol_name`, `declaration_kind`, `source_file_ref`, and symbol
refs.

In the current accepted 6A run, export status is not proven. Fixture handlers
therefore remain:

- name-proven
- file-convention-proven
- export-unproven
- framework-convention-based

8A v0 must not silently upgrade these records to export-proven recognition.

## Recognizer Registry

Recognizers are framework-specific and labeled. Each recognizer declares:

- `id`
- `version`
- `framework`
- deterministic detection behavior
- deterministic recognition behavior

The v0 registry contains one recognizer:

- `nextjs-app-router-v0`

Adding another framework should mean adding another recognizer, not rewriting the
universal endpoint schema.

## Next.js App Router v0

The v0 recognizer supports this deterministic convention:

- file path matches `app/**/route.{ts,tsx,js,jsx}`
- the file contains a 6A symbol with normalized name `GET`, `POST`, `PUT`,
  `PATCH`, `DELETE`, `HEAD`, or `OPTIONS`
- route path is derived from the App Router route file path
- method is derived from the 6A symbol display/name metadata

The emitted graph evidence is:

- `node:route`
- `node:api_endpoint`
- `edge:handles`
- `edge:references` from endpoint to the handler symbol

The recognizer does not infer auth, authorization, tenant boundaries, payment
surface, webhook surface, tests, ownership, flow, or safe-edit readiness.

## Recognition Strength

Every endpoint carries `recognition_strength`.

Allowed values:

- `export_proven`
- `convention_only_name_proven`

The current v0 fixture output uses `convention_only_name_proven`. That means the
route file convention and HTTP-method-shaped symbol are deterministic, but
`export_status` is `unknown` and `export_proof_available` is `false`.

Endpoint records include:

- `recognition_strength: convention_only_name_proven`
- `export_status: unknown`
- `export_proof_available: false`
- `convention_basis: next_app_router_route_file_convention`
- `handler_derivation_basis: universal_6a_symbol_display_name`
- `export_status_basis: no_deterministic_export_signal_found`

`export_proven` is forbidden unless accepted 6A later captures deterministic
export status.

## Convention Limitation

Because export status is unknown, convention-only recognition cannot prove that
an HTTP-method-named symbol is actually exported. A non-exported local function
named `POST` inside a `route.ts` file could be a convention false positive.

8A v0 guards this limitation by counting HTTP-method-named symbols per route
file and per method. If multiple same-method symbols appear in a route file, the
adapter must flag the ambiguity or emit a diagnostic. It must not silently pick
one handler symbol.

This limitation disappears only when 6A captures deterministic export metadata
and the recognizer can emit `export_proven`.

## Abstention

Unsupported or unsafe cases are diagnostic-only and non-traversable. Examples:

- no HTTP-method-shaped symbol in a route file
- ambiguous route path derivation
- missing 6A symbol support
- export-proven recognition requested while export status is unknown
- ambiguous handler symbol identity
- unsupported framework entrypoint kind

Diagnostics are not endpoint graph evidence and must not be traversed as routes.

## Safety

8A v0 does not use AI inference, generated OpenAPI specs, Next build output, or
`.next` manifests. It does not emit raw source snippets, literals, secrets,
payloads, query bodies, policy bodies, or host-absolute paths.

Outputs are parallel universal artifacts under
`adapter-universal-evidence/alpha-slice-8a`. The accepted 8A artifact set is:

- `universal_framework_entrypoints_from_typescript_language_adapter.json`
- `universal_framework_entrypoints_diagnostics.json`
- `universal_framework_entrypoints_coverage_report.json`
- `universal_framework_entrypoints_validation_report.json`

Accepted legacy artifacts remain zero-delta.

## Reporting Counters

8A follows the canonical plural redaction counter convention used by accepted
universal adapters:

- `raw_source_violations_count`
- `literal_value_violations_count`
- `secret_like_violations_count`
- `payload_body_query_policy_violations_count`
- `absolute_path_violations_count`
- `redaction_violations_count`

Do not add singular aliases for these counters.
