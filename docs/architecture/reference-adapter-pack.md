# Reference Adapter Pack

The reference adapter pack is a descriptor-only scaffold for Phase 1 adapterization. It maps accepted v2 behavior to future adapter ownership without changing the current extraction path.

Descriptors have `status: "descriptor_only"`, `active_in_extraction_path: false`, and `no_op_confirmation: true`. They are public architecture metadata, not executable extraction code.

## Descriptors

| Descriptor | Kind | Future ownership |
| --- | --- | --- |
| `reference-typescript-language-v0` | `language` | Symbols, references, calls, function-local flow, exact call boundaries |
| `reference-next-framework-v0` | `framework` | Route, API endpoint, server action, middleware, and component classification |
| `reference-supabase-framework-v0` | `framework` | Migration, policy/reference, edge function, service-role, and anon client classification |
| `reference-supabase-provider-v0` | `provider` | Database read/write/update/delete/upsert/RPC/storage/provider effect behavior |
| `reference-stripe-provider-v0` | `provider` | Payment action, payment webhook, and idempotency-related behavior |
| `reference-twilio-provider-v0` | `provider` | SMS send, inbound event, status callback, and message identifier behavior |
| `reference-resend-provider-v0` | `provider` | Email send, email provider call, and email template reference behavior |
| `reference-jest-vitest-test-v0` | `test` | Test/spec discovery, fixtures, mocks, `tested_by`, and `covers` behavior |

## Slice Mapping

The first extraction target remains the language adapter because it owns the most reusable substrate: source discovery, symbol records, reference records, call boundaries, and local flow. Framework, provider, and test descriptors stay inactive until their turn in the adapterization sequence.

| Descriptor | Future owns slices |
| --- | --- |
| `reference-typescript-language-v0` | `alpha-slice-6a`, `alpha-slice-8b`, `alpha-slice-8c`, `alpha-slice-9a`, `alpha-slice-10a` |
| `reference-next-framework-v0` | `alpha-slice-8b`, `alpha-slice-8c`, `alpha-slice-8e`, `alpha-slice-8f` |
| `reference-supabase-framework-v0` | `alpha-slice-8a`, `alpha-slice-8e`, `alpha-slice-8f` |
| `reference-supabase-provider-v0` | `alpha-slice-8a`, `alpha-slice-8f`, `alpha-slice-9a` |
| `reference-stripe-provider-v0` | `alpha-slice-8e`, `alpha-slice-8f`, `alpha-slice-9a`, `alpha-slice-9b` |
| `reference-twilio-provider-v0` | `alpha-slice-8e`, `alpha-slice-8f`, `alpha-slice-9a` |
| `reference-resend-provider-v0` | `alpha-slice-8f`, `alpha-slice-9a` |
| `reference-jest-vitest-test-v0` | `alpha-slice-8d` |

## Constraints

Reference descriptors must not:

- run extraction
- select adapters
- wrap existing scripts
- rewrite artifacts
- alter evidence schemas
- change validation behavior
- introduce AI

The only accepted behavior change in this step is the creation of read-only comparison tooling and descriptor metadata.
