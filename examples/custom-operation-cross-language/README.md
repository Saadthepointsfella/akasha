# Cross-language Custom Operation demo

This deterministic fixture demonstrates one repository-owned, data-only Custom Operation composed from three existing `API_CALL_PATTERN_MIGRATION` steps. It changes only direct `emit(event, payload)` members in TypeScript, Python, and Rust; already-compliant calls and same-terminal lookalikes are retained.

The definition contains canonical targets and bounded F2 shape policy. It contains no affected-file list, candidate list, raw recipe, byte coordinate, validation command, or executable script. Run the workflow from the repository root with `akasha init`, `akasha custom validate operation.json`, and `akasha custom preview operation.json --params params.json`.
