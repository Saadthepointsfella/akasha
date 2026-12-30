# Akasha Mosaic — data contracts

Everything the renderer consumes, end to end. Written against the shipped renderer in
`Akasha Mosaic - Product.html` (July 2026). All of this is already implemented and enforced
in the renderer — this document describes it so the backend/main can be validated against it.

Naming note: wire formats are snake_case NDJSON/JSON row families; the in-browser adapted
pack (section 6) is camelCase. The adapter (`adaptRenderPack`) is the only place that mapping
happens.

---

## 1. Transport contract (HTTP)

### `GET /api/current` — the promoted-current envelope
```jsonc
{
  "ok": true,                          // false => renderer shows error card, renders NOTHING
  "repo_id": "sample-app",
  "scan_run_id": "sample-run-1",
  "commit_sha": "0000000...",
  "generated_at": "2026-06-14T20:40:10.218Z",
  "promoted_at": "2026-06-14T20:40:10.218Z",
  "renderState": "present",            // "present" | "absent_declared" | anything else = error
  "canPresentAsCompleteGraph": false,  // must be false
  "status": "succeeded",
  "currentPath": "topology/dogfood/repos/sample-app/current.json",
  "manifestUrl": "/artifacts/.../akasha-build-manifest.v0.json?scan_run_id=...",
  "error": { "reason": "..." }         // optional, shown when !ok
}
```
Renderer behavior (no exceptions):
- `ok:false` → error card, **no fallback data is ever rendered**.
- `renderState:"absent_declared"` → declared-absent card ("verified structure, no render-pack yet").
- `renderState:"present"` **requires** `manifestUrl`; missing → error card.
- Envelope fields feed the header (`repo`, `commit` short-sha 12, `scan`, `generated`, `renderState`).

### `GET /api/current/poll` — freshness probe
Polled every **5000 ms** (`POLL_MS` in `dev/mosaic-v1/src/akasha-map-renderer.v1.js`). Only needs `scan_run_id` and `promoted_at`.
Live key = `scan_run_id + "|" + promoted_at`; when it changes the renderer re-runs the full
`/api/current` load (teardown + re-render). Poll failure → error card (again, no stale data).

### Other boot modes
- `?demo=1` → synthetic pack, banner "Demo data…" (dev only).
- `?manifest=<url>` → manifest override, warning banner (dev only).
- `file://` → hard-blocked with instructions to use `http://127.0.0.1:8766/akasha-mosaic-isolated.html`.
- All layer fetches are cache-busted with `?scan_run_id=<key>` and `cache:"no-store"`.

---

## 2. Build manifest — `akasha.build_manifest.v0`
Fetched from `manifestUrl`. Fields the renderer reads:

```jsonc
{
  "schemaVersion": "akasha.build_manifest.v0",
  "claimSemantics": { "requiredBanner": "PARTIAL EXTRACTION", "canPresentAsCompleteGraph": false },
  "renderRows": {
    "canonicalRenderPack": "render_pack.v1.json",       // optional; if present, its `objects.*_ref` + top-level gate are used
    "fileTiles":            "render_file_tiles.ndjson",
    "moduleEdges":          "render_module_edges.ndjson",
    "dataObjects":          "render_data_stars.ndjson",
    "dataAttributes":       "render_data_attributes.ndjson",
    "dbInternalFunctions":  "render_db_internal_functions.ndjson",
    "dataRays":             "render_data_rays.ndjson",
    "coverageOverlay":      "render_coverage_overlay.json",
    "summary":              "render_pack_summary.json"
  },
  "facets": {                                            // ALL optional (renderer degrades gracefully)
    "controlScalability":      "...json",
    "credentialPrivilege":     "...json",
    "dataRayClientProvenance": "...json",
    "controlCoverage":         "...json",
    "functionPrivilegeContext":"...json",
    "reviewCandidates":        "...json",
    "securityPrimitives":      "...ndjson",
    "scalabilityPrimitives":   "...ndjson",
    "rpcRays":                 "...ndjson"
  }
}
```
All refs are resolved relative to the manifest URL. The six `renderRows` families +
`coverageOverlay` + `summary` are **required** (fetch failure = error card).

---

## 3. Required row families (NDJSON, one JSON object per line)

### 3.1 `render_file_tiles.ndjson`
```jsonc
{
  "render_kind": "file_tile",
  "file_id": "repo-render:file:…",       // primary id used everywhere
  "repo_relative_path": "apps/web/src/lib/data/customers.ts",
  "label": "customers.ts",               // optional; renderer falls back to basename
  "incoming_degree": 4,
  "outgoing_degree": 8,
  "importance_score": 0.7,               // 0..1; drives base z (min(6, score*5))
  "layout": { "x": 0.31, "y": -0.12, "layout_role": "repo_evidence_surface" },  // unit coords, renderer multiplies by 330
  "visual_role_hint": "repo_evidence_surface",
  "inventory_only": false,
  "isolation_reason": null,
  "partial_extraction_warning": "…",     // surfaced in the details panel
  "claim_safety_note": "…"
}
```

### 3.2 `render_module_edges.ndjson`
```jsonc
{ "edge_id": "…", "from_file_id": "…", "to_file_id": "…",
  "edge_kind": "imports", "evidence_tier": "static_import", "claim_safety_note": "…" }
```
Both endpoints must be present in file tiles (edges to missing tiles are ignored by
projection but fail the graph-index validator in sidecar mode).

### 3.3 `render_data_stars.ndjson`
```jsonc
{
  "render_kind": "data_star",                    // enforced
  "data_object_id": "…",
  "qualified_name": "public.customers",          // lowercase-compared for facet matching
  "object_kind": "table",                        // "table" | "view" | "function" (tints the star's inner ring)
  "label": "customers", "schema_name": "public",
  "accepted_ray_count": 3,
  "has_accepted_bridge_evidence": true,
  "no_bridge_evidence": false,
  "dark_star_state": "lit_accepted_bridge",      // anything else renders as dark/abstained star
  "not_unused_proof": true,                      // MUST be true — validator rejects otherwise
  "attribute_count": 6,
  "claim_safety_note": "…"
}
```
Position is **not** sent: stars are anchored by the renderer over the weighted centroid of
the file tiles whose accepted rays target them (`applyDataStarAnchors`), or parked on the
unanchored ring if no ray references them.

### 3.4 `render_data_rays.ndjson`
```jsonc
{
  "render_kind": "data_ray",                     // enforced
  "ray_id": "…",
  "from_file_id": "…", "from_file_ref": "apps/…", "from_reference_id": "…",
  "to_data_object_id": "…",                      // MUST exist in data stars — validator rejects orphans
  "to_qualified_name": "public.customers",
  "bridge_id": "…", "bridge_kind": "supabase_from",
  "operation_kind": "select",                    // create|insert|update|delete|upsert count as writes
  "evidence_tier": "accepted",
  "evidence_grain": "app_call_site",             // "app_call_site" | …; used for connectivity scoring
  "access_layer": "application",
  "runtime_access_claimed": false,               // MUST be false — validator rejects
  "data_lineage_claimed": false,                 // MUST be false — validator rejects
  "claim_safety_note": "…"
}
```

### 3.5 `render_data_attributes.ndjson`
```jsonc
{ "render_kind": "data_attribute", "ray_eligible": false,   // BOTH enforced (peer-star/ray leak guard)
  "attribute_id": "…", "parent_data_object_id": "…",
  "name": "customer_id", "data_type": "uuid", "primary_key": false, "nullable": false }
```

### 3.6 `render_db_internal_functions.ndjson`
```jsonc
{ "render_kind": "db_internal_function", "ray_eligible": false }  // BOTH enforced; plus id/name fields
```

### 3.7 `render_pack_summary.json`
```jsonc
{ "file_tile_count": 18, "data_star_count": 12, "data_ray_count": 34, … }
```
Counts **must equal** the actual row counts — the validator hard-fails on mismatch.

### 3.8 `render_coverage_overlay.json`
```jsonc
{ "dark_star_meaning": "no accepted bridge evidence under partial coverage", … }
```
That exact string is **required** by the validator.

### 3.9 Canonical pack top-level (when `renderRows.canonicalRenderPack` is used)
```jsonc
{ "requiredBanner": "PARTIAL EXTRACTION",        // exact string, enforced
  "canPresentAsCompleteGraph": false,            // enforced
  "forbiddenClaims": ["complete graph", "safe edit", "full blast radius", "unused/no references"],
  "absence_semantics": { "projection_not_source_of_truth": true, … },
  "source_truth": "…", "input_versions": { … },
  "objects": { "files_ref": "…", "module_edges_ref": "…", "data_stars_ref": "…",
               "data_attributes_ref": "…", "db_internal_functions_ref": "…", "data_rays_ref": "…" } }
```

---

## 4. Optional facet sidecars

All optional; a missing/failed facet renders as "evidence not loaded", never as an error.
Matching rules (as implemented):

| Sidecar | Shape (key rows) | Matched to |
|---|---|---|
| `securityPrimitives` (ndjson) | `{ target: { dataObjectId?, qualifiedDataObjectName?, fileRef? }, … }` | star by id or lowercase qualified name; file by ref |
| `scalabilityPrimitives` (ndjson) | `{ target: { dataObjectId?, table? }, … }` | star by id or lowercase `table` vs `qualified_name` |
| `rpcRays` (ndjson) | `{ from_file_ref, … }` | file by ref |
| `controlScalability` | `{ controlEvidence: [...], scalabilityEvidence: [...] }` | per-target evidence index |
| `credentialPrivilege` | per-file / per-object credential summaries (normal / privileged / mixed / unknown ray counts) | file id / data object id |
| `dataRayClientProvenance` | `{ counts: { acceptedDataRays… }, secretHandling: {…}, provenanceRows: [...] }` | diagnostics + panel |
| `controlCoverage` | `{ evidenceRows: [...] }` → per-object `{ controlEnablement, operations: { read/create/update/delete } }`, per-ray coverageState | object / ray |
| `functionPrivilegeContext` | `{ evidenceRows: [...] }` → `{ privilegeContext, callableKind, reviewSeverity }` | object / ray |
| `reviewCandidates` | `{ reviewCandidates: [...] }` → per-target `{ candidateCount, criticalCount, families, highestSeverity }` | file / object / ray |

### Additive, inside the pack object itself
- `pack.abstentions?: AbstentionRow[]` — typed gap layer:
  `{ id, fileId, line?, category, disposition:"abstained", locationKind, reason, edgeId?, targetFileId?, symbolId? }`
- `pack.coverageLedger?: { sufficiency_status: "partial"|…, unmodeled: [...] }` — coverage banner + fingerprints.

---

## 5. Honesty gate (enforced, not advisory)

`validateRenderPack` throws (→ error card, nothing rendered) unless ALL of:
- `requiredBanner === "PARTIAL EXTRACTION"`, `canPresentAsCompleteGraph === false`
- summary counts match actual row counts (tiles, stars, rays)
- every star: `render_kind==="data_star"` and `not_unused_proof === true`
- every ray: `render_kind==="data_ray"`, `runtime_access_claimed === false`,
  `data_lineage_claimed === false`, target star exists
- attributes / db-internal rows: correct `render_kind` and `ray_eligible === false`
- coverage overlay: `dark_star_meaning === "no accepted bridge evidence under partial coverage"`

Semantics preserved in UI copy: dark star = "no accepted bridge evidence (not unused)";
arrangements are labeled "layout view, based on …"; per-panel claim-safety notes come from
the rows' `claim_safety_note` fields verbatim.

---

## 6. In-browser adapted pack (what `run(THREE, PACK)` consumes)

Produced by `adaptRenderPack`; useful if main ever wants to feed the renderer directly:

```jsonc
{
  "fallback": false, "source": "canonical_render_pack_v1",
  "files":     [{ "type":"file", "id", "ref", "label", "incomingDegree", "outgoingDegree",
                  "importance", "x", "y", "z", "layout_role", "isolation_reason",
                  "visual_role_hint", "partial_extraction_warning", "claim_safety_note", "inventory_only" }],
  "edges":     [{ "id", "sourceId", "targetId", "kind", "evidence_tier", "claim_safety_note" }],
  "data":      [{ "type":"data", "id", "qualified_name", "object_kind", "label", "schema_name",
                  "accepted_ray_count", "has_accepted_bridge_evidence", "no_bridge_evidence",
                  "dark_star_state", "not_unused_proof", "attribute_count", "claim_safety_note",
                  "x":0,"y":0,"z":0, "importance", "placementMode":"anchored-hover", "anchorFileIds":[] }],
  "dataEdges": [{ "id", "sourceId", "targetDataId", "from_file_ref", "to_qualified_name",
                  "bridge_id", "bridge_kind", "operation_kind", "evidence_tier", "evidence_grain",
                  "access_layer", "runtime_access_claimed", "data_lineage_claimed", "claim_safety_note" }],
  "attributes": [...], "dbInternal": [...],
  "securityPrimitives": [...], "scalabilityPrimitives": [...], "rpcRays": [...],
  "controlScalabilityFacets": {...}|null, "credentialPrivilegeFacets": {...}|null,
  "dataRayClientProvenance": {...}|null, "controlCoverageFacets": {...}|null,
  "functionPrivilegeFacets": {...}|null, "reviewCandidates": {...}|null,
  "summary": {...}, "coverage": {...}, "absence": {...},
  "gate": { "requiredBanner", "canPresentAsCompleteGraph", "forbiddenClaims" },
  "envelope": { /* the /api/current body, attached by the loader */ }
}
```

The render pack built from the in-tree fixtures (`fixtures/`) has exactly this shape.

---

## 7. Renderer-DERIVED fields — never send these

Computed in-browser; sending them has no effect (they are overwritten):
- projection: `q, r, x, y` (re-projected by the canonical mosaic), `canonicalQ/R/X/Y/Z`
- topology: `normalizedInDegree`, `normalizedOutDegree`, `normalizedBridgeCount`,
  `dataBridgeCount`, `topologyScore`, `relevance`
- classification: `visualClass` (focal | high | active | context | void),
  `evidenceState` (present | empty), `importanceState`
- ornament: `ornamentParams { rings, spokes, petals, brightness }`
- scene refs: `_m, _frame, _ornament, _spinOverlay`, and data `_sec/_scale/_attrCount/…`

### Visual encoding readout (for reviewers)
- `rings  = max(1, round(1 + normalizedInDegree * 5 * classFactor))`, drawn cap 6
- `spokes = max(0, round(normalizedOutDegree * 18 * classFactor))`, drawn cap 18
- `petals = max(0, round(normalizedBridgeCount * 16 * classFactor))`, drawn cap 16
- classFactor: focal 1.0 / high ≈ .9 / active ≈ .6 / context ≈ .3
- Channel split (enforced by `assertChannelSplit`): **SPACE** (size, z, glow, breath, spin)
  reads topology/importance only; **MATERIAL** (solid vs dashed, weight, fill, opacity floor)
  reads evidence state only. Position/spin never encode a security or completeness verdict.
