# Historical F2 fixture — not active authority

These are exact pre-correction bytes. The old Rust logger module re-exported
`emit`; its positive-DNT expectation was invalid. RC4_RUST_F2_LOGGER_DNT_ORACLE_INVALID
is the erratum. Current Rust F2 uses the separately versioned V2 fixture: aliases
remain target members, and logger owns a genuinely distinct function definition.

The historical Custom Operation embeds internal engine authority and is not a
current public definition. Do not discover or execute it as an active scenario.
Historical results remain at their original scope and are not rewritten.
