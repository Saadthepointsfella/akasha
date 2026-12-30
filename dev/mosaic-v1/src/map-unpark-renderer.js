import { buildDetailsModel, validateDegreeAccounting } from "./details-panel-v1.js";
import { reconcilePlanProjection } from "./operation-ui-v1.js";

const object = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const rows = (value) => Array.isArray(value) ? value.map(object) : Array.isArray(object(value).rows) ? object(value).rows.map(object) : [];
const str = (row, ...keys) => { for (const key of keys)
    if (typeof row[key] === "string")
        return row[key]; return ""; };
const num = (row, key) => Number.isFinite(Number(row[key])) ? Number(row[key]) : 0;
const diff = (a, b) => ({ tiles: a.tiles - b.tiles, callEdges: a.callEdges - b.callEdges, dataNodes: a.dataNodes - b.dataNodes, rays: a.rays - b.rays, abstentionMarkers: a.abstentionMarkers - b.abstentionMarkers });
const layerCount = (envelope, name, fallback) => envelope.layers[name]?.rowCount ?? fallback;
export function assertPackIdentity(rootId, expected, actual) {
    if (!/^[A-F0-9]{64}$/.test(actual))
        throw new Error(`ORIGIN_PACK_HASH_INVALID:${rootId}:${actual}`);
    if (expected && expected !== actual)
        throw new Error(`ORIGIN_PACK_HASH_MISMATCH:${rootId}:${expected}:${actual}`);
}
function parseNdjson(raw, name) {
    return raw.split(/\r?\n/).filter((line) => line.trim()).map((line, index) => {
        try {
            return object(JSON.parse(line));
        }
        catch (cause) {
            throw new Error(`RENDER_PACK_NDJSON_INVALID:${name}:${index + 1}:${String(cause)}`);
        }
    });
}
async function fetchJson(url) {
    const response = await fetch(url, { cache: "no-store" });
    const payload = await response.json().catch(() => null);
    if (!response.ok)
        throw new Error(`RENDER_PACK_HTTP:${response.status}:${url}`);
    return payload;
}
async function fetchLayer(envelope, name) {
    const started = performance.now();
    const meta = envelope.layers[name];
    if (!meta)
        return { value: name.endsWith("edges") || name.includes("attributes") ? [] : {}, timing: { name, fetchMs: 0, parseMs: 0, bytes: 0, absent: true } };
    const response = await fetch(meta.url, { cache: "force-cache" });
    if (!response.ok)
        throw new Error(`RENDER_PACK_LAYER_HTTP:${name}:${response.status}`);
    const body = await response.text();
    const fetched = performance.now();
    if (new TextEncoder().encode(body).byteLength !== meta.bytes)
        throw new Error(`RENDER_PACK_LAYER_BYTES:${name}`);
    const parsed = meta.mediaType.includes("ndjson") ? parseNdjson(body, name) : JSON.parse(body);
    const parsedAt = performance.now();
    const count = meta.mediaType.includes("ndjson") ? parsed.length : rows(parsed).length;
    if (meta.rowCount != null && count !== meta.rowCount)
        throw new Error(`RENDER_PACK_LAYER_COUNT:${name}:${meta.rowCount}:${count}`);
    return { value: parsed, timing: { name, fetchMs: fetched - started, parseMs: parsedAt - fetched, bytes: meta.bytes, absent: false } };
}
const COMPAT_IDS = [
    "ak-render-label", "arch-search", "banner", "btn-presence", "chip-iceberg", "chip-partial", "chip-stack-tiers", "coverage-meter", "dark-tray", "details-panel", "dev-change", "dev-drawer", "dev-hud", "dev-invariants", "dev-mode", "dev-swatch", "dev-toggle", "dev-vocab", "dp-complete", "dp-coverage-host", "dp-dirty", "dp-envelope", "dp-tiers", "dp-unmodeled", "env-commit", "env-complete", "env-dirty", "env-generated", "env-mode", "env-render", "env-repo", "env-scan", "envelope", "gap-tip", "h-sub", "h-title", "hint", "hud-stack", "ld-close", "left-diagnostics", "legend-btn", "legend-coverage", "legend-coverage-unmodeled", "legend-drawer", "lens-bar", "lens-hint", "ms-camera", "ms-info", "ms-lens", "ms-shape", "p-chip-primary", "p-chip-secondary", "p-conn", "p-conn-note", "p-control-client", "p-control-policy", "p-control-trigger", "p-coverage-create", "p-coverage-delete", "p-coverage-enablement", "p-coverage-operation", "p-coverage-operation-state", "p-coverage-rays-found", "p-coverage-rays-not-found", "p-coverage-rays-unknown", "p-coverage-read", "p-coverage-update", "p-cred-method", "p-cred-normal", "p-cred-privileged", "p-cred-rays", "p-cred-secret", "p-cred-unknown", "p-ext", "p-func-priv-caller", "p-func-priv-context", "p-func-priv-owner", "p-func-priv-rays", "p-func-priv-source", "p-func-priv-unknown", "p-in", "p-iso", "p-kind", "p-name", "p-neighbors", "p-note", "p-out", "p-review-count", "p-review-critical", "p-review-plain", "p-review-strong", "p-review-top", "p-scalability", "p-scale-index", "p-scale-refs", "p-scale-review", "p-scip", "p-security", "p-threads", "pg-close", "presence-grid", "projection", "projection-label", "prov-generated", "sel-delete-warn", "st-complete", "st-dirty", "st-tiers", "st-unmodeled", "state-card", "state-detail", "state-message", "state-title", "t-client", "t-control", "t-data-rays", "t-ext", "t-files", "t-grid", "t-motion", "t-rays", "t-review", "t-scale", "t-stars", "views"
];
function ensureCompatibilityDom(host) {
    let mount = document.getElementById("cc");
    if (!mount) {
        mount = document.createElement("div");
        mount.id = "cc";
        mount.className = "verbatim-renderer-mount";
        host.append(mount);
    }
    let compatibility = document.getElementById("renderer-compat");
    if (!compatibility) {
        compatibility = document.createElement("div");
        compatibility.id = "renderer-compat";
        compatibility.hidden = true;
        document.body.append(compatibility);
    }
    const canvasIds = new Set(["proof-legend", "coverage-legend", "gap-legend", "dev-swatch"]);
    for (const id of COMPAT_IDS) {
        const compatId = `akv-${id}`;
        if (document.getElementById(compatId))
            continue;
        const node = document.createElement(canvasIds.has(id) ? "canvas" : id.startsWith("btn-") || id.endsWith("-btn") ? "button" : "div");
        node.id = compatId;
        if (node instanceof HTMLCanvasElement) {
            node.width = 500;
            node.height = 40;
        }
        compatibility.append(node);
    }
    for (const id of ["views", "lens-bar", "hud", "legend-coverage-unmodeled"])
        if (!document.getElementById(id)) {
            const node = document.createElement("div");
            node.id = id;
            compatibility.append(node);
        }
    const views = document.getElementById("views");
    if (views && !views.children.length)
        for (const name of ["free", "iso", "low", "side", "top"]) {
            const button = document.createElement("button");
            button.dataset.v = name;
            button.textContent = name;
            views.append(button);
        }
}
function positionHash(rowsIn) {
    const input = rowsIn.slice().sort((a, b) => a.id.localeCompare(b.id)).map((row) => `${row.id}|${row.file}|${row.x.toFixed(6)}|${row.y.toFixed(6)}|${row.z.toFixed(6)}`).join("\n");
    let hash = 2166136261;
    for (const char of input) {
        hash ^= char.charCodeAt(0);
        hash = Math.imul(hash, 16777619);
    }
    return `fnv1a32:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}
export class MosaicRenderer {
    #host;
    #onSelect;
    #onDiagnostics;
    #rootId = "";
    #pack = null;
    #rootFacts = null;
    #diagnostics = null;
    #api = null;
    #sessionLayoutMode = "compact";
    #operationContext = null;
    #operationCapabilities = null;
    #lastSelection = null;
    #pointerHandler = null;
    #selectionKey = "";
    #fpsFrame = 0;
    constructor(host, onSelect, onDiagnostics) {
        this.#host = host;
        this.#onSelect = onSelect;
        this.#onDiagnostics = onDiagnostics;
        ensureCompatibilityDom(host);
    }
    async load(rootId, expectedPackHash = null, rootFacts = null) {
        const started = performance.now();
        const discoveryStarted = performance.now();
        const raw = object(await fetchJson(`/api/render-pack?rootId=${encodeURIComponent(rootId)}`));
        const discoveryMs = performance.now() - discoveryStarted;
        if (raw.schemaVersion !== "akasha.ui.render_pack.v0.2")
            throw new Error(`RENDER_PACK_WIRE_SCHEMA:${String(raw.schemaVersion)}`);
        const envelope = raw;
        assertPackIdentity(rootId, expectedPackHash, envelope.manifestSha256);
        if (envelope.canPresentAsCompleteGraph !== false)
            throw new Error("RENDER_PACK_COMPLETENESS_OVERCLAIM");
        const names = ["file-tiles", "calls-edges", "data-stars", "data-rays", "calls-abstentions", "coverage-overlay", "coverage-ledger", "data-attributes", "module-edges", "districts", "summary"];
        const layerResults = await Promise.all(names.map(async (name) => [name, await fetchLayer(envelope, name)]));
        const loaded = Object.fromEntries(layerResults.map(([name, result]) => [name, result.value]));
        const layerTimings = layerResults.map(([, result]) => result.timing);
        const adaptStarted = performance.now();
        const files = rows(loaded["file-tiles"]).map((row) => ({ ...row, id: str(row, "file_id"), type: "file" }));
        const calls = rows(loaded["calls-edges"]);
        const data = rows(loaded["data-stars"]).map((row) => ({ ...row, id: str(row, "data_object_id"), type: "data" }));
        const rays = rows(loaded["data-rays"]);
        const abstentions = rows(loaded["calls-abstentions"]).map((row, index) => ({ ...row, id: str(row, "id") || `calls-abstention:${index}`, disposition: "abstained", category: str(row, "family") || "OTHER", locationKind: "aggregate" }));
        const attributes = rows(loaded["data-attributes"]);
        const moduleEdges = rows(loaded["module-edges"]);
        const coverageLedgerRaw = object(loaded["coverage-ledger"]);
        const abstentionFamilies = abstentions.reduce((out, row) => {
            const family = str(row, "family", "category") || "OTHER";
            out[family] = (out[family] || 0) + num(row, "count");
            return out;
        }, {});
        const coverageLedger = {
            ...coverageLedgerRaw,
            unmodeled: Object.keys(abstentionFamilies).sort().map((family) => ({ kind: "family_total", family, count: abstentionFamilies[family] }))
                .concat((Array.isArray(coverageLedgerRaw.unmodeled) ? coverageLedgerRaw.unmodeled : []).filter((row) => row?.count == null).map((row) => ({ kind: "surface", label: str(row, "category") || "unmodeled surface", note: str(row, "note") }))),
        };
        const summary = object(loaded["coverage-overlay"]);
        const fileIds = new Set(files.map((row) => str(row, "id")));
        const dataIds = new Set(data.map((row) => str(row, "id")));
        const missingCallEndpoints = calls.filter((row) => !fileIds.has(str(row, "from_file_id")) || !fileIds.has(str(row, "to_file_id"))).length;
        const missingRayEndpoints = rays.filter((row) => !fileIds.has(str(row, "from_file_id")) || !dataIds.has(str(row, "to_data_object_id"))).length;
        const pack = {
            files, callsEdges: calls, data, rays, callsAbstentions: abstentions, attributes, moduleEdges,
            symbols: [], symbolEdges: [], coverageLedger, districts: rows(loaded.districts), security: [], scalability: [],
            summary: {
                repo_id: rootId, scan_run_id: rootId, commit_sha: envelope.sourceCommit, generated_at: new Date().toISOString(), source_kind: "live_scan",
                file_tile_count: files.length, calls_edge_count: calls.length, data_star_count: data.length, data_ray_count: rays.length,
                data_attribute_count: attributes.length, module_edge_count: moduleEdges.length, symbol_count: 0, symbol_edge_count: 0, files_inventoried: files.length,
                stack_tiers: object(object(summary.counts).stack_tiers),
            },
            sectionPresence: Object.fromEntries(names.map((name) => [name, Boolean(envelope.layers[name])])),
        };
        pack.degreeAccounting = validateDegreeAccounting(pack);
        const adaptMs = performance.now() - adaptStarted;
        if (this.#rootId && this.#rootId !== rootId) { this.#operationContext = null; this.#operationCapabilities = null; this.#lastSelection = null; }
        this.#rootId = rootId;
        this.#pack = pack;
        this.#rootFacts = rootFacts;
        const currentMode = this.#api?.arrangement?.();
        if (currentMode === "flow" || currentMode === "compact")
            this.#sessionLayoutMode = currentMode;
        window.AK_VISUAL_RESTORE?.dispose();
        this.#api = window.AK_VISUAL_RESTORE?.render(pack, { initialArrangement: this.#sessionLayoutMode });
        await this.#api?.whenFirstFrame?.();
        this.#selectionKey = "";
        this.#bindSelection();
        const packCounts = { tiles: files.length, callEdges: calls.length, dataNodes: data.length, rays: rays.length, abstentionMarkers: abstentions.length };
        const wireCounts = { tiles: layerCount(envelope, "file-tiles", files.length), callEdges: layerCount(envelope, "calls-edges", calls.length), dataNodes: layerCount(envelope, "data-stars", data.length), rays: layerCount(envelope, "data-rays", rays.length), abstentionMarkers: abstentions.length };
        const populations = this.#api?.populationDiagnostics?.() ?? { accepted: { ...packCounts }, visible: { ...packCounts }, census: {} };
        const positions = this.#api?.positionRows?.() ?? [];
        const scale = this.#api?.scaleDiagnostics?.() ?? {};
        const diagnostics = {
            rootId, sourceCommit: envelope.sourceCommit, packHash: envelope.manifestSha256, pack: packCounts, wire: wireCounts, drawn: populations.accepted, visible: populations.visible,
            deltas: { packVsWire: diff(packCounts, wireCounts), wireVsDrawn: diff(wireCounts, populations.accepted) },
            missingLanguageRows: files.filter((row) => !str(row, "lang", "language")).length, missingCallEndpoints, missingRayEndpoints,
            // The scan's expectation gaps travel in the render pack summary, beside the counts.
            expectations: object(loaded.summary).expectations ?? null,
            canPresentAsCompleteGraph: false, lod: envelope.lod, loadStartedAtMs: started, loadMs: performance.now() - started, firstFrameMs: scale?.build?.firstFrameAtMs ?? null, sampledFps: null, positionHash: positionHash(positions), scale,
            loadStages: { discoveryMs, layers: layerTimings, adaptMs, renderer: scale?.build ?? null, wrapper: window.__AKASHA_RENDER_WRAPPER_TIMING__ ?? null },
            layout: { mode: this.#api?.arrangement?.() ?? this.#sessionLayoutMode, sessionMode: this.#sessionLayoutMode, boot: this.#api?.bootSequenceDiagnostics?.() ?? null },
        };
        this.#diagnostics = diagnostics;
        window.__AKASHA_MOSAIC_V1_DIAGNOSTICS__ = diagnostics;
        this.#sampleFps(diagnostics);
        this.#onDiagnostics(diagnostics);
        return diagnostics;
    }
    dispose() { window.AK_VISUAL_RESTORE?.dispose(); if (this.#pointerHandler)
        this.#host.removeEventListener("pointerup", this.#pointerHandler); }
    focusFile(file) { return Boolean(this.#api?.focusFile?.(file)); }
    setCameraPreset(preset) { this.#api?.setView?.(preset === "reset" ? "free" : preset === "north" ? "low" : preset === "east" ? "side" : preset); }
    setArrangement(mode) { this.#api?.setArrangement?.(mode); return this.#api?.arrangement?.() ?? null; }
    arrangement() { return this.#api?.arrangement?.() ?? this.#sessionLayoutMode; }
    setCallsVisible(visible) { return this.#api?.setCallsVisible?.(visible) ?? false; }
    setPlanProjection(projection, card = null) {
        const expected = projection.schemaVersion === 'akasha.ui_plan_projection.v2' ? projection.packIdentity?.manifestSha256 : null;
        const mismatch = expected && expected !== this.#diagnostics?.packHash;
        if (mismatch) this.#api?.clearPlanProjection?.();
        const reconciliation = mismatch
            ? { ...reconcilePlanProjection(projection, []), reason: 'CURRENT_RENDER_PACK_IDENTITY_MISMATCH' }
            : this.#api?.setPlanProjection?.(projection) ?? { ...reconcilePlanProjection(projection, []), reason: 'RENDERER_NOT_READY' };
        this.#operationContext = { projection, card, reconciliation };
        this.#refreshSelectedDetails();
        return reconciliation;
    }
    clearPlanProjection() { this.#api?.clearPlanProjection?.(); this.#operationContext = null; this.#refreshSelectedDetails(); }
    setOperationCapabilities(value) { this.#operationCapabilities = value; this.#refreshSelectedDetails(); return value; }
    startupState() {
        const assembly = this.#api?.bootSequenceDiagnostics?.()?.assembly;
        if (!assembly)
            return null;
        return {
            running: assembly.running === true,
            played: assembly.played === true,
            durationSeconds: Number(assembly.durationSeconds) || 0,
        };
    }
    refreshDiagnostics() { if (!this.#diagnostics)
        return null; this.#diagnostics.scale = this.#api?.scaleDiagnostics?.() ?? this.#diagnostics.scale; this.#onDiagnostics(this.#diagnostics); return this.#diagnostics; }
    setLens(lens, enabled) { const id = lens === "unknowns" ? "gap-legend" : "coverage-banner"; const node = document.getElementById(id); if (node)
        node.toggleAttribute("data-lens-active", enabled); }
    setFilter(value) { if (!value.trim())
        return; const files = this.#pack?.files ?? []; const match = files.find((row) => str(row, "repo_relative_path").toLowerCase().includes(value.toLowerCase())); if (match)
        this.#api?.focusFile(str(match, "repo_relative_path")); }
    selectDetails(kind, id) {
        const selection = { kind, id }; this.#lastSelection = selection;
        const model = buildDetailsModel(this.#pack, this.#rootFacts, selection, { plan: this.#operationContext, capabilities: this.#operationCapabilities });
        if (!model)
            return null;
        this.#onSelect(model);
        return model;
    }
    syncSelection(selected = this.#api?.selection()) {
        const key = selected ? `${selected.kind}:${selected.id}` : "";
        if (key === this.#selectionKey) return;
        this.#selectionKey = key;
        this.#operationCapabilities = null;
        if (!selected) {
            this.#lastSelection = null;
            document.getElementById("panel")?.classList.remove("show");
            return;
        }
        const kind = selected.kind === "call_edge" ? "calls_edge" : selected.kind;
        const file = (this.#pack?.files ?? []).find((row) => str(row,"id") === selected.id || str(row,"repo_relative_path") === selected.label);
        const filePath = file ? str(file,"repo_relative_path") : null;
        if (filePath) this.#api?.markCited([filePath]);
        this.#lastSelection = { ...selected, kind };
        this.#refreshSelectedDetails();
    }
    #bindSelection() {
        if (this.#pointerHandler)
            this.#host.removeEventListener("pointerup", this.#pointerHandler);
        this.#pointerHandler = () => setTimeout(() => {
            const selected = this.#api?.selection();
            this.syncSelection(selected);
        }, 0);
        this.#host.addEventListener("pointerup", this.#pointerHandler);
    }
    #refreshSelectedDetails() {
        if (!this.#lastSelection || !this.#pack)
            return;
        const model = buildDetailsModel(this.#pack, this.#rootFacts, this.#lastSelection, { plan: this.#operationContext, capabilities: this.#operationCapabilities });
        if (model)
            this.#onSelect(model);
    }
    #sampleFps(diagnostics) {
        const start = performance.now();
        let frames = 0;
        const tick = () => { frames++; if (performance.now() - start < 1200) {
            this.#fpsFrame = requestAnimationFrame(tick);
            return;
        } diagnostics.sampledFps = Math.round(frames * 1000 / (performance.now() - start)); diagnostics.scale = this.#api?.scaleDiagnostics() ?? diagnostics.scale; window.__AKASHA_MOSAIC_V1_DIAGNOSTICS__ = diagnostics; this.#onDiagnostics(diagnostics); };
        cancelAnimationFrame(this.#fpsFrame);
        this.#fpsFrame = requestAnimationFrame(tick);
    }
}
//# sourceMappingURL=visual-restore-renderer.js.map
