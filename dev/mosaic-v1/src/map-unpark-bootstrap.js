import { MosaicRenderer } from "./map-unpark-renderer.js";
import { createSingleFlightLoader, renderLoadKey } from "./load-single-flight.js";
import { installRuntimeIdentityGuard } from "./runtime-build-identity.js";
import { renderDetailsPanel } from "./details-panel-v1.js";
import { createOperationController } from "./operation-ui-v1.js";
import { applyExpectations, applyIntegrity, applyMapCounts, applyStartupFailure, integrityVerdict, UI_PAGE_SETTLE_TIMEOUT_MS } from "./map-integrity-v1.js";

const host = document.getElementById("cc");
let loadGeneration = 0;
let currentRootFacts = null;
let currentDiagnostics = null;
const runtimeIdentity = installRuntimeIdentityGuard();
const startupRoot = document.documentElement;
startupRoot.dataset.akashaStartup ||= "loading";
let uiBuildIdentity = null;

function text(id, value) {
  const node = document.getElementById(id);
  if (node) node.textContent = String(value);
}

async function loadUiBuildIdentity() {
  const response = await fetch("/api/ui/identity", { cache: "no-store" });
  if (!response.ok) throw new Error(`UI_BUILD_IDENTITY_UNAVAILABLE:${response.status}`);
  const identity = await response.json();
  if (identity.uiBuildId !== "akasha.ui.v1") throw new Error(`UI_BUILD_ID_MISMATCH:${identity.uiBuildId || "missing"}`);
  uiBuildIdentity = identity;
  startupRoot.dataset.akashaUiBuild = identity.uiBuildId;
  startupRoot.dataset.akashaUiManifestSha = identity.assetManifestSha256;
  window.__AKASHA_UI_BUILD__ = identity;
  const diagnostic = document.querySelector("#dev-drawer .dev-title span:last-child");
  if (diagnostic) {
    diagnostic.textContent = `${identity.uiBuildId} · ${identity.assetManifestSha256.slice(0, 12)}`;
    diagnostic.title = `canonical UI asset manifest ${identity.assetManifestSha256}`;
  }
  return identity;
}

function showSelection(selection) {
  renderDetailsPanel(document.getElementById("panel"), selection);
  if (selection?.type === "file" && selection.title) window.AkashaCards?.card(selection.title, { inPanel: true });
}

function showDiagnostics(diagnostics, rootFacts) {
  const { pack, wire, drawn, deltas } = diagnostics;
  const callsAvailable = rootFacts?.calls?.available !== false;
  const callsLabel = callsAvailable ? `${pack.callEdges} calls` : "calls UNAVAILABLE";
  const counts = `${pack.tiles} tiles · ${callsLabel} · ${pack.dataNodes} data · ${pack.rays} rays`;
  text("projection-label", counts);
  text("ak-render-label", `${callsAvailable ? "pack=wire=drawn" : "available pack sections"} · ${counts}`);
  if (!diagnostics.rootId) text("state-title", "No renderer attached");
  text("state-detail", `${pack.tiles.toLocaleString("en-US")} code tiles · ${pack.callEdges.toLocaleString("en-US")} call rows · ${pack.dataNodes.toLocaleString("en-US")} data nodes`);
  if (!callsAvailable) {
    text("st-unmodeled", "UNAVAILABLE not modeled");
    const unavailable = document.getElementById("st-unmodeled");
    if (unavailable) unavailable.dataset.availability = "unavailable";
  } else {
    text("st-unmodeled", `${Number(rootFacts?.calls?.abstainedSites ?? 0).toLocaleString("en-US")} not modeled`);
    const available = document.getElementById("st-unmodeled");
    if (available) available.dataset.availability = "available";
  }
  const render = document.getElementById("env-render");
  if (render) {
    render.textContent = diagnostics.packHash.slice(0, 12);
    render.title = `render-pack SHA-256 ${diagnostics.packHash}`;
    render.dataset.packHash = diagnostics.packHash;
  }
  const exact = callsAvailable && ["tiles", "callEdges", "dataNodes", "rays"].every((key) =>
    pack[key] === wire[key] && wire[key] === drawn[key]
  );
  host.dataset.countsExact = callsAvailable ? String(exact) : "unavailable";
  host.dataset.packHash = diagnostics.packHash;
  host.dataset.positionHash = diagnostics.positionHash;
  host.dataset.packWireDelta = JSON.stringify(deltas.packVsWire);
  host.dataset.wireDrawnDelta = JSON.stringify(deltas.wireVsDrawn);
  host.dataset.sampledFps = diagnostics.sampledFps == null ? "pending" : String(diagnostics.sampledFps);
  host.dataset.loadMs = String(Math.round(diagnostics.loadMs));
  host.dataset.instancing = String(diagnostics.scale?.instancingActive === true);
  host.dataset.rasterRatio = diagnostics.scale?.rasterRatio == null ? "native" : String(diagnostics.scale.rasterRatio);
  host.dataset.renderFpsCap = diagnostics.scale?.renderFpsCap == null ? "uncapped" : String(diagnostics.scale.renderFpsCap);
  host.dataset.instanceGroups = String(diagnostics.scale?.instanceGroups?.length ?? 0);
  host.dataset.assemblyBridge = JSON.stringify(diagnostics.scale?.assemblyBridge ?? null);
  host.dataset.assemblyBridgeActive = String(diagnostics.scale?.assemblyBridge?.active ?? false);
  host.dataset.assemblyBridgeTime = String(diagnostics.scale?.assemblyBridge?.time ?? "unavailable");
  host.dataset.dataStarAlpha = JSON.stringify(diagnostics.scale?.dataStarAlpha ?? null);
  host.dataset.drawCalls = String(diagnostics.scale?.rendererInfo?.calls ?? diagnostics.scale?.lod?.actualDrawCalls ?? "unavailable");
  host.dataset.triangles = String(diagnostics.scale?.rendererInfo?.triangles ?? diagnostics.scale?.lod?.actualTriangles ?? "unavailable");
  host.dataset.gpuTextures = String(diagnostics.scale?.rendererInfo?.textures ?? "unavailable");
  host.dataset.qualityRung = String(diagnostics.scale?.quality?.rung ?? "unavailable");
  host.dataset.qualityMode = String(diagnostics.scale?.quality?.mode ?? "unavailable");
  host.dataset.liveResolution = JSON.stringify(diagnostics.scale?.quality?.liveResolution ?? null);
  host.dataset.measuredFps = String(diagnostics.scale?.fps?.average ?? diagnostics.sampledFps ?? "pending");
  host.dataset.p95FrameMs = String(diagnostics.scale?.fps?.p95FrameMs ?? "pending");
  host.dataset.hardwareRenderer = String(diagnostics.scale?.hardware?.renderer ?? "unavailable");
  host.dataset.hardwareVendor = String(diagnostics.scale?.hardware?.vendor ?? "unavailable");
  host.dataset.msaaSamples = String(diagnostics.scale?.hardware?.samples ?? "unavailable");
  host.dataset.loadStages = JSON.stringify(diagnostics.loadStages ?? null);
  host.dataset.layoutMode = String(diagnostics.layout?.mode ?? "compact");
  host.dataset.layoutSessionMode = String(diagnostics.layout?.sessionMode ?? "compact");
  host.dataset.bootSequence = JSON.stringify(diagnostics.layout?.boot ?? null);
  host.dataset.loadStartedAtMs = String(diagnostics.loadStartedAtMs ?? "unavailable");
  if (!host.dataset.mapReadyAtMs) host.dataset.mapReadyAtMs = String(performance.now());
  const navigation = performance.getEntriesByType("navigation")[0];
  const firstPaint = performance.getEntriesByName("first-contentful-paint")[0];
  const resources = performance.getEntriesByType("resource");
  host.dataset.navigationMetrics = JSON.stringify({
    firstPaintMs: firstPaint?.startTime ?? null,
    domInteractiveMs: navigation?.domInteractive ?? null,
    domContentLoadedMs: navigation?.domContentLoadedEventEnd ?? null,
    mapReadyMs: Number(host.dataset.mapReadyAtMs),
    transferBytes: resources.reduce((sum, row) => sum + (row.transferSize || 0), 0),
    encodedBytes: resources.reduce((sum, row) => sum + (row.encodedBodySize || 0), 0),
    decodedBytes: resources.reduce((sum, row) => sum + (row.decodedBodySize || 0), 0),
    resourceCount: resources.length,
    zeroTransferCount: resources.filter((row) => row.transferSize === 0).length,
  });
  host.setAttribute("aria-label", `Akasha partial topology map; ${counts}; pack hash ${diagnostics.packHash.slice(0, 12)}`);
  window.__AKASHA_MAP_UNPARK_DIAGNOSTICS__ = diagnostics;
  currentDiagnostics = diagnostics;
  applyMapCounts(document, pack, rootFacts);
  host.dataset.expectations = applyExpectations(document, diagnostics.expectations);
  if (diagnostics.rootId) publishIntegrity();
}

// Every invariant run and every diagnostics refresh re-derives one verdict; the header shows it.
function publishIntegrity() {
  if (!currentDiagnostics?.rootId) return null;
  const { pack, wire, drawn } = currentDiagnostics;
  const verdict = integrityVerdict({ invariants: window.AK_INVARIANTS?.last ?? null, pack, wire, drawn });
  applyIntegrity(document, verdict);
  host.dataset.integrity = verdict.attribute;
  window.__AKASHA_INTEGRITY__ = verdict;
  return verdict;
}
window.addEventListener("akasha:invariants", () => publishIntegrity());

const renderer = new MosaicRenderer(host, showSelection, (diagnostics) => showDiagnostics(diagnostics, currentRootFacts));
let operationController = null;
const renderLoads = createSingleFlightLoader((rootId, packHash, rootFacts) => renderer.load(rootId, packHash, rootFacts));
setInterval(() => renderer.refreshDiagnostics(), 500);

let startupHandoffComplete = false;
const STARTUP_FAILURE_DETAIL = {
  UI_PAGE_NOT_SETTLED: `the map did not settle within ${UI_PAGE_SETTLE_TIMEOUT_MS / 1000} s`,
  UI_BOOT_FAILED: "the page could not reach the Akasha UI server",
  UI_RENDER_PACK_UNAVAILABLE: "the render pack could not be loaded",
};
// Boot contract: a page that has not settled by the deadline ends in a typed failure instead of loading forever.
const settleDeadline = window.setTimeout(() => {
  if (!startupHandoffComplete && startupRoot.dataset.akashaStartup !== "settled") settleStartup("UI_PAGE_NOT_SETTLED", "error");
}, UI_PAGE_SETTLE_TIMEOUT_MS);
let startupHandoffTimer = 0;
let startupInterruptRequested = false;

host.addEventListener("pointerdown", () => {
  if (startupRoot.dataset.akashaStartup === "assembling") startupInterruptRequested = true;
}, { capture: true });

function setStartupState(state, reason) {
  startupRoot.dataset.akashaStartup = state;
  host.dataset.startupState = state;
  host.dataset.startupReason = reason;
  if (state === "error") applyStartupFailure(document, reason, STARTUP_FAILURE_DETAIL[reason] ?? reason);
  window.dispatchEvent(new CustomEvent("akasha:startup-state", { detail: { state, reason } }));
}

function settleStartup(reason, state = "settled") {
  window.clearTimeout(settleDeadline);
  if (startupHandoffTimer) window.clearTimeout(startupHandoffTimer);
  startupHandoffTimer = 0;
  startupHandoffComplete = true;
  // "settled" promises a known integrity verdict: run the invariant suite on the settled world if the
  // renderer has not yet (reduced motion, or settle observed before the renderer's post-assembly run).
  if (state === "settled" && window.AK_INVARIANTS && !window.AK_INVARIANTS.last) {
    try { window.AK_INVARIANTS.run(); } catch (error) { console.error("[invariant] suite crashed", error); }
  }
  publishIntegrity();
  setStartupState(state, reason);
}

function beginStartupHandoff() {
  if (startupHandoffComplete) return;
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
  const initial = renderer.startupState();
  if (reducedMotion) {
    settleStartup("reduced-motion");
    return;
  }
  if (!initial?.running) {
    settleStartup(initial?.played ? "already-settled" : "assembly-not-running");
    return;
  }
  setStartupState("assembling", "renderer-assembly-running");
  const poll = () => {
    const current = renderer.startupState();
    host.dataset.startupAssembly = JSON.stringify(current);
    if (!current?.running) {
      settleStartup(current?.played && !startupInterruptRequested ? "assembly-complete" : "assembly-interrupted");
      return;
    }
    startupHandoffTimer = window.setTimeout(poll, 80);
  };
  startupHandoffTimer = window.setTimeout(poll, 80);
}

function bindChromeControls() {
  for (const button of document.querySelectorAll("#views button[data-v]")) {
    button.addEventListener("click", () => {
      renderer.setCameraPreset(button.dataset.v);
      for (const peer of document.querySelectorAll("#views button[data-v]")) peer.classList.toggle("active", peer === button);
    });
  }
  document.getElementById("legend-btn")?.addEventListener("click", () => {
    document.getElementById("legend-drawer")?.classList.toggle("open");
  });
  document.getElementById("ld-close")?.addEventListener("click", () => {
    document.getElementById("legend-drawer")?.classList.remove("open");
  });
  document.getElementById("arch-search")?.addEventListener("change", (event) => renderer.setFilter(event.target.value));
  for (const button of document.querySelectorAll("#lens-bar button[data-lens]")) {
    button.addEventListener("click", () => {
      const active = button.getAttribute("aria-pressed") !== "true";
      button.setAttribute("aria-pressed", String(active));
      renderer.setLens(button.dataset.lens, active);
    });
  }
}

async function loadRoot(rootId, rootFacts = null) {
  if (!rootId) return;
  const generation = ++loadGeneration;
  currentRootFacts = rootFacts;
  if (!startupHandoffComplete) setStartupState("loading", "render-pack-loading");
  host.dataset.renderState = "loading";
  try {
    const packHash = rootFacts?.renderPackSha256 || null;
    const diagnostics = await renderLoads.run(renderLoadKey(rootId, packHash), rootId, packHash, rootFacts);
    if (generation !== loadGeneration) return;
    host.dataset.loadSingleFlight = JSON.stringify(renderLoads.snapshot());
    beginStartupHandoff();
    host.dataset.renderState = "ready";
    host.dataset.rootId = rootId;
    showDiagnostics(diagnostics, rootFacts);
    const params = new URLSearchParams(location.search);
    if (params.get("detailKind") && params.get("detailId"))
      renderer.selectDetails(params.get("detailKind"), params.get("detailId"));
  } catch (error) {
    if (generation !== loadGeneration) return;
    host.dataset.renderState = "error";
    host.dataset.renderError = String(error?.message || error);
    text("ak-render-label", "render pack unavailable");
    if (!startupHandoffComplete) settleStartup("UI_RENDER_PACK_UNAVAILABLE", "error");
    console.error("MAP_UNPARK_RENDER_FAILED", error);
  }
}

window.addEventListener("akasha:root-bound", (event) => loadRoot(event.detail?.rootId, event.detail?.root));

window.__AKASHA_MAP_UNPARK__ = {
  renderer,
  loadRoot,
  loadMetrics: () => renderLoads.snapshot(),
  diagnostics: () => window.__AKASHA_MAP_UNPARK_DIAGNOSTICS__ || null,
  selectDetails: (kind, id) => renderer.selectDetails(kind, id),
  runtimeIdentity,
  uiBuildIdentity: () => uiBuildIdentity,
  operationController: () => operationController,
};

async function boot() {
  host.replaceChildren();
  bindChromeControls();
  await loadUiBuildIdentity();
  const api = window.AkashaApi;
  if (!api) throw new Error("AKASHA_API_NOT_READY");
  if (!operationController) operationController = createOperationController({ api, renderer });
  const roots = await api.getRoots();
  const rootId = api.defaultRootId() || roots[0]?.rootId;
  const selected = roots.find((root) => root.rootId === rootId);
  await loadRoot(rootId, selected?.__wire || null);
}

function bootFailed(error) {
  if (!startupHandoffComplete) settleStartup("UI_BOOT_FAILED", "error");
  console.error("MAP_UNPARK_BOOT_FAILED", error);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => boot().catch(bootFailed), { once: true });
} else {
  boot().catch(bootFailed);
}
