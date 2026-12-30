const SHA256 = /^[A-F0-9]{64}$/;

export function normalizeAssetSha(value) {
  const normalized = String(value || "").replace(/^W\//, "").replace(/^"|"$/g, "").trim().toUpperCase();
  return SHA256.test(normalized) ? normalized : null;
}

export function rendererShaFromDocument(doc = document) {
  const script = Array.from(doc.scripts || []).find((node) => /(?:^|\/)akasha-map-renderer\.v1\.js(?:\?|$)/.test(String(node.src || "")));
  if (!script) return null;
  try { return normalizeAssetSha(new URL(script.src, doc.baseURI).searchParams.get("v")); }
  catch { return null; }
}

export function rendererShaFromResponse(response) {
  return normalizeAssetSha(response?.headers?.get?.("x-akasha-asset-sha256"))
    || normalizeAssetSha(response?.headers?.get?.("etag"));
}

export function runtimeIdentityVerdict(loadedSha, currentSha) {
  if (!loadedSha) return { status: "LOADED_SHA_MISSING", match: false, loadedSha: null, currentSha: currentSha || null };
  if (!currentSha) return { status: "SERVER_SHA_MISSING", match: false, loadedSha, currentSha: null };
  return { status: loadedSha === currentSha ? "CURRENT" : "STALE_CLIENT", match: loadedSha === currentSha, loadedSha, currentSha };
}

function ensureBanner(doc, win, verdict) {
  let banner = doc.getElementById("ak-stale-client-banner");
  if (!banner) {
    banner = doc.createElement("aside");
    banner.id = "ak-stale-client-banner";
    banner.setAttribute("role", "alert");
    banner.style.cssText = "position:fixed;inset:0 0 auto 0;z-index:2147483647;display:flex;align-items:center;justify-content:center;gap:16px;padding:10px 16px;background:#240000;color:#fff1d0;border-bottom:2px solid #d9af55;font:700 12px/1.3 'Space Mono',monospace;letter-spacing:.04em";
    const message = doc.createElement("span");
    message.dataset.role = "message";
    const reload = doc.createElement("button");
    reload.type = "button";
    reload.textContent = "reload current build";
    reload.style.cssText = "border:1px solid #d9af55;border-radius:999px;background:#4b0800;color:#fff1d0;padding:5px 12px;font:inherit;cursor:pointer";
    reload.addEventListener("click", () => {
      const target = new URL(win.location.href);
      target.searchParams.set("akashaReload", verdict.currentSha.slice(0, 12));
      win.location.replace(target.href);
    });
    banner.append(message, reload);
    doc.body.append(banner);
  }
  const message = banner.querySelector('[data-role="message"]');
  if (message) message.textContent = `STALE CLIENT — renderer ${verdict.loadedSha.slice(0, 12)}; server ${verdict.currentSha.slice(0, 12)}. Reload before trusting this view.`;
  banner.dataset.loadedSha = verdict.loadedSha;
  banner.dataset.currentSha = verdict.currentSha;
  banner.hidden = false;
  return banner;
}

export function installRuntimeIdentityGuard(options = {}) {
  const doc = options.document || document;
  const win = options.window || window;
  const fetchImpl = options.fetch || win.fetch.bind(win);
  const loadedSha = options.loadedSha || rendererShaFromDocument(doc);
  const state = { schema: "akasha.runtime_identity.v0", loadedSha, currentSha: null, status: "UNCHECKED", match: false, checkedAt: null, trigger: null, checks: 0 };
  let inFlight = null;

  const check = async (trigger = "manual") => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      state.checks++;
      state.trigger = trigger;
      try {
        const target = new URL("akasha-map-renderer.v1.js", win.location.href);
        target.searchParams.set("akasha-current", String(Date.now()));
        const response = await fetchImpl(target.href, { method: "HEAD", cache: "no-store" });
        const currentSha = rendererShaFromResponse(response);
        Object.assign(state, runtimeIdentityVerdict(loadedSha, currentSha), { checkedAt: new Date().toISOString() });
        if (state.status === "STALE_CLIENT") ensureBanner(doc, win, state);
      } catch (error) {
        Object.assign(state, { status: "CHECK_FAILED", match: false, checkedAt: new Date().toISOString(), error: String(error?.message || error) });
      }
      win.__AKASHA_RUNTIME_IDENTITY__ = { ...state };
      if (doc.documentElement?.dataset) doc.documentElement.dataset.akRuntimeIdentity = JSON.stringify(win.__AKASHA_RUNTIME_IDENTITY__);
      return { ...state };
    })().finally(() => { inFlight = null; });
    return inFlight;
  };

  const onInteraction = () => { void check("interaction"); };
  const onFocus = () => { void check("focus"); };
  const onVisibility = () => { if (!doc.hidden) void check("visibility"); };
  doc.addEventListener("pointerdown", onInteraction, true);
  doc.addEventListener("keydown", onInteraction, true);
  win.addEventListener("focus", onFocus);
  doc.addEventListener("visibilitychange", onVisibility);
  void check("boot");

  return {
    state,
    check,
    dispose() {
      doc.removeEventListener("pointerdown", onInteraction, true);
      doc.removeEventListener("keydown", onInteraction, true);
      win.removeEventListener("focus", onFocus);
      doc.removeEventListener("visibilitychange", onVisibility);
    },
  };
}
