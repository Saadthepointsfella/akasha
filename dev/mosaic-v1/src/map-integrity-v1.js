// Map integrity: the boot invariant suite (window.AK_INVARIANTS) plus the header-count check
// (pack rows = manifest rowCounts on the wire = populations drawn). Any failure is shown in the
// header and exposed as document.documentElement.dataset.akashaInvariants for headless checks:
// "pending" before the first invariant run, "pass", or "fail:<name>,<name>".
const COUNT_KEYS = ["tiles", "callEdges", "dataNodes", "rays"];

export function integrityVerdict({ invariants, pack, wire, drawn }) {
  const failed = invariants?.checks ? Object.keys(invariants.checks).filter((name) => invariants.checks[name]?.pass !== true) : [];
  const countsAgree = Boolean(pack && wire && drawn) && COUNT_KEYS.every((key) => pack[key] === wire[key] && wire[key] === drawn[key]);
  if (!countsAgree) failed.push("counts");
  if (failed.length) return { state: "fail", failed, attribute: `fail:${failed.join(",")}` };
  if (!invariants?.checks) return { state: "pending", failed: [], attribute: "pending" };
  return { state: "pass", failed: [], attribute: "pass" };
}

const TITLES = {
  pass: "Verified topology renderer active",
  pending: "Topology renderer active · invariant checks pending",
  fail: "Topology renderer degraded",
};

export function applyIntegrity(doc, verdict) {
  doc.documentElement.dataset.akashaInvariants = verdict.attribute;
  const status = doc.getElementById("st-complete");
  if (status) {
    if (verdict.state === "fail") {
      if (!String(status.textContent).startsWith("DEGRADED")) status.dataset.integrityBase = status.textContent;
      status.textContent = `DEGRADED · ${verdict.failed.join(", ")}`;
      status.title = `Map integrity check failed: ${verdict.failed.join(", ")}. The map may misrepresent the render pack; see the browser console for each failed check.`;
      if (status.style) status.style.color = "#ffb4ab";
    } else if (status.dataset.integrityBase != null) {
      status.textContent = status.dataset.integrityBase;
      delete status.dataset.integrityBase;
      status.title = "complete: false — canPresentAsCompleteGraph is false; this view can never present as a complete graph.";
      if (status.style) status.style.color = "";
    }
    status.dataset.integrity = verdict.state;
  }
  const label = doc.getElementById("ak-render-label");
  if (label) {
    const text = String(label.textContent).replace(/^DEGRADED \([^)]*\) · /, "");
    label.textContent = verdict.state === "fail" ? `DEGRADED (${verdict.failed.join(", ")}) · ${text}` : text;
  }
  const title = doc.getElementById("state-title");
  if (title) title.textContent = verdict.state === "fail" ? `${TITLES.fail}: ${verdict.failed.join(", ")}` : TITLES[verdict.state];
}

const fmt = (value) => Number(value ?? 0).toLocaleString("en-US");

// The details panel names every grain explicitly: the map's rows come from the render-pack
// manifest; the symbol-grain CALLS number is a different population and is labelled as such.
export function applyMapCounts(doc, pack, rootFacts) {
  const panel = doc.getElementById("details-panel");
  if (!panel || !pack) return;
  let block = doc.getElementById("dp-counts");
  if (!block) {
    block = doc.createElement("div");
    block.id = "dp-counts";
    const anchor = doc.getElementById("dp-unmodeled");
    if (anchor?.parentNode === panel) panel.insertBefore(block, anchor); else panel.appendChild(block);
  }
  const calls = rootFacts?.calls;
  const symbolLine = calls?.available === true
    ? `<div>${fmt(calls.callsSymbolEdges)} symbol call edges aggregate into the ${fmt(pack.callEdges)} file-pair call rows drawn.</div>`
    : "";
  block.innerHTML = `<div class="dp-h">map counts · render-pack manifest</div>`
    + `<div>${fmt(pack.tiles)} tiles · ${fmt(pack.callEdges)} call rows · ${fmt(pack.dataNodes)} data · ${fmt(pack.rays)} rays · ${fmt(pack.abstentionMarkers)} abstention rows</div>`
    + symbolLine;
}

// Scan expectations (render_pack_summary.json#expectations): what the scan's evidence census expected and did
// not find. Shown in the status row next to "not modeled" and exposed for headless checks as
// document.documentElement.dataset.akashaExpectations: "ok" | "gap:<codes>" | "unknown" (a pack without them).
export function expectationsAttribute(expectations) {
  return typeof expectations?.attribute === "string" ? expectations.attribute : "unknown";
}

export function applyExpectations(doc, expectations) {
  const attribute = expectationsAttribute(expectations);
  doc.documentElement.dataset.akashaExpectations = attribute;
  let node = doc.getElementById("st-expect");
  if (!node) {
    const anchor = doc.getElementById("st-unmodeled");
    if (!anchor?.parentNode) return attribute;
    const dot = doc.createElement("span");
    dot.className = "ak-hdot";
    dot.textContent = "·";
    node = doc.createElement("span");
    node.id = "st-expect";
    anchor.parentNode.insertBefore(dot, anchor.nextSibling);
    anchor.parentNode.insertBefore(node, dot.nextSibling ?? null);
  }
  const diagnostics = Array.isArray(expectations?.diagnostics) ? expectations.diagnostics : [];
  const state = attribute === "ok" ? "ok" : attribute === "unknown" ? "unknown" : "gap";
  node.dataset.expectations = state;
  if (state === "ok") {
    node.textContent = "expectations ok";
    node.title = "Every data schema, source file and requested lane the scan expected is on the map.";
    if (node.style) node.style.color = "";
  } else if (state === "unknown") {
    node.textContent = "expectations unknown";
    node.title = "This render pack predates expectation checks; rescan to check the map against the repository.";
    if (node.style) node.style.color = "#b88c48";
  } else {
    const count = diagnostics.length || attribute.slice(4).split(",").length;
    node.textContent = `${count} expectation gap${count === 1 ? "" : "s"}`;
    node.title = (diagnostics.length ? diagnostics : attribute.slice(4).split(",").map((code) => ({ code })))
      .map((row) => `${row.code}${row.message ? `: ${row.message}` : ""}${row.nextStep ? ` Next: ${row.nextStep}` : ""}`).join("\n");
    if (node.style) node.style.color = "#ffb4ab";
  }
  return attribute;
}

// Page boot contract: the page settles within UI_PAGE_SETTLE_TIMEOUT_MS or ends in a typed failure the header
// names and a headless check reads (dataset.akashaStartup = "error", dataset.akashaStartupReason = <code>).
export const UI_PAGE_SETTLE_TIMEOUT_MS = 60_000;

export function applyStartupFailure(doc, code, detail) {
  doc.documentElement.dataset.akashaStartup = "error";
  doc.documentElement.dataset.akashaStartupReason = code;
  const title = doc.getElementById("state-title");
  if (title) title.textContent = `${code}: ${detail}`;
  const label = doc.getElementById("ak-render-label");
  if (label) label.textContent = `${code} · ${detail}`;
  const status = doc.getElementById("st-complete");
  if (status) {
    status.title = `${code}: ${detail}. Reload the page; if it repeats, run akasha doctor --repo .`;
    if (status.style) status.style.color = "#ffb4ab";
  }
  return code;
}
