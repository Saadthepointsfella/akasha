# Rust F2 public fixture V2

This versioned repair fixture migrates calls to `emit` from event-name/payload
argument order to payload/event-name order. Resolve the source target first,
then pass its targetRef and the bounded migration in `fixture.json` to preview.
No manifest row supplies semantic classifications or a list of change sites.

The source deliberately contains a re-export (`alias::emit`), calls in both
orders, and a separate function with the same terminal name (`logger::emit`).
Native definition identity must distinguish them. Qualification is not evidence
of non-membership. Counts, membership, state, and recipes are runtime outputs.

Toolchain: Rust 1.91.1, no dependencies, macros, build scripts, or generated
source. Run `cargo check --locked --offline` from a disposable checkout.

RC.4's `akasha-v1-demo/rust/events.rs` is historical and remains unchanged. Its
logger was a re-export of the target, so its claimed unrelated-logger DNT oracle
is invalid (`RC4_RUST_F2_LOGGER_DNT_ORACLE_INVALID`). This V2 is post-failure
conformance/repair evidence, not independent efficacy evidence. It does not
establish support for every Rust alias shape.
