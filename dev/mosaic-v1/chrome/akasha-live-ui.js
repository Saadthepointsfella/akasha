/* Akasha live-UI chrome — chat bar, provenance badges, staleness line, root switcher.
   Talks only to window.AkashaApi (ui-api.v0.json). No backend knowledge here. */
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var MAX_VISIBLE_CLAIMS = 4;
  var api = window.AkashaApi;
  var S = {
    state: "ready",           // ready | thinking | missing | error
    threadId: "t-new",
    threadTitle: "new thread",
    tokens: {},               // threadId -> tokens
    selection: null,
    stream: null,
    rescan: null,
    root: null,
    roots: []
  };
  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function shortSha(s) { return String(s || "").slice(0, 7) || "-"; }

  /* ---------------- state machine ---------------- */
  function setState(next, payload) {
    S.state = next;
    var dock = $("chat-dock"); if (!dock) return;
    dock.setAttribute("data-state", next);
    var input = $("chat-input"), send = $("chat-send"), stop = $("chat-stop");
    var thinking = next === "thinking", blocked = next === "missing";
    input.disabled = thinking || blocked;
    send.hidden = thinking;
    stop.hidden = !thinking;
    send.disabled = blocked;
    input.placeholder = blocked ? "chat unavailable — no agent backend" : thinking ? "streaming…" : "ask about this repo…";
    $("chat-missing").hidden = !blocked;
    $("chat-error").hidden = next !== "error";
    if (next === "error" && payload) {
      $("chat-error").innerHTML = '<span class="ce-mark">error</span><span class="ce-msg">' + esc(payload.message) + '</span>' +
        (payload.retryable === false ? "" : '<button id="chat-retry" type="button">retry</button>');
      var r = $("chat-retry"); if (r) r.addEventListener("click", function () { setState("ready"); send_(S.lastMessage || ""); });
    }
  }

  /* ---------------- provenance badges ----------------
     The one law: PROVEN reads as evidence, AGENT_INFERENCE reads as opinion,
     and TYPED_UNKNOWN reads as a deliberate answer, never as a failure. */
  var BADGE = {
    PROVEN: { cls: "cl-proven", label: "proven" },
    TYPED_UNKNOWN: { cls: "cl-unknown", label: "typed-unknown" },
    AGENT_INFERENCE: { cls: "cl-inference", label: "agent inference" }
  };
  function compactPath(file) { var parts = String(file || "").replace(/\\/g, "/").split("/"); return parts[parts.length - 1] || file; }
  function renderClaim(c) {
    var b = BADGE[c.badge] || BADGE.AGENT_INFERENCE;
    var el = document.createElement("div");
    el.className = "claim " + b.cls;
    el.setAttribute("data-badge", c.badge);
    var cite = c.cite ? '<button class="cl-cite" type="button" data-file="' + esc(c.cite.file) + '" title="' + esc(c.cite.file) + ':' + esc(c.cite.line) + '">' + esc(compactPath(c.cite.file)) + ':' + esc(c.cite.line) + '</button>' : "";
    el.innerHTML =
      '<span class="cl-badge">' + esc(b.label) + '</span>' +
      '<div class="cl-body"><div class="cl-text">' + esc(c.text) + '</div>' +
      (c.reason ? '<div class="cl-reason">' + esc(c.reason) + '</div>' : "") +
      (cite ? '<div class="cl-cites">' + cite + '</div>' : "") + '</div>';
    return el;
  }
  function appendClaims(claims) {
    var host = $("chat-stream");
    var group = document.createElement("div"); group.className = "cl-answer"; group.setAttribute("data-claim-count", claims.length);
    claims.forEach(function (claim, index) { var card = renderClaim(claim); if (index >= MAX_VISIBLE_CLAIMS) { card.hidden = true; card.setAttribute("data-collapsed", "true"); } group.appendChild(card); });
    if (claims.length > MAX_VISIBLE_CLAIMS) {
      var toggle = document.createElement("button"); toggle.type = "button"; toggle.className = "cl-show-all"; toggle.textContent = "show all (" + claims.length + ")"; toggle.setAttribute("aria-expanded", "false");
      toggle.addEventListener("click", function () { var open = toggle.getAttribute("aria-expanded") === "true"; [].forEach.call(group.querySelectorAll('[data-collapsed="true"]'), function (card) { card.hidden = open; }); toggle.setAttribute("aria-expanded", open ? "false" : "true"); toggle.textContent = open ? "show all (" + claims.length + ")" : "show less"; });
      group.appendChild(toggle);
    }
    host.appendChild(group);
    host.scrollTop = host.scrollHeight;
  }
  function appendUser(text, selection) {
    var host = $("chat-stream"), el = document.createElement("div");
    el.className = "chat-you";
    el.innerHTML = '<span class="cy-mark">you</span><span>' + esc(text) + '</span>' +
      (selection ? '<span class="cy-ctx">about ' + esc(selection.label) + '</span>' : "");
    host.appendChild(el); host.scrollTop = host.scrollHeight;
  }

  /* ---------------- chat ---------------- */
  function send_(text) {
    if (!text || S.state === "thinking" || S.state === "missing") return;
    S.lastMessage = text;
    var cited = [];
    appendUser(text, S.selection);
    $("chat-input").value = "";
    setState("thinking");
    var note = document.createElement("div");
    note.className = "cl-streaming"; note.id = "cl-streaming";
    note.textContent = "reading the map…";
    $("chat-stream").appendChild(note);
    if (S.threadTitle === "new thread") { S.threadTitle = text.slice(0, 42); $("chat-thread-title").textContent = S.threadTitle; }
    S.stream = api.chat({ threadId: S.threadId, message: text, selection: S.selection || undefined }, function (ev, data) {
      var n = $("cl-streaming");
      if (ev === "claims") { if (n) n.remove(); appendClaims(data.claims || []); (data.claims || []).forEach(function (c) { if (c.cite) cited.push(c.cite.file); }); }
      else if (ev === "usage") {
        S.tokens[S.threadId] = (S.tokens[S.threadId] || 0) + (data.totalTokens || 0);
        $("chat-tokens").textContent = S.tokens[S.threadId].toLocaleString("en-US") + " tok";
      }
      else if (ev === "done") { if (n) n.remove(); setState("ready"); if (window.AK_MAP && window.AK_MAP.markCited) window.AK_MAP.markCited(cited); }
      else if (ev === "error") { if (n) n.remove(); setState("error", data); }
    });
  }

  /* ---------------- map interop ---------------- */
  function renderContextChip() {
    var chip = $("chat-context");
    if (!S.selection) { chip.hidden = true; chip.innerHTML = ""; return; }
    chip.hidden = false;
    chip.innerHTML = '<span>asking about: <b>' + esc(S.selection.label) + '</b></span><button id="ctx-clear" type="button" aria-label="clear selection context">&times;</button>';
    $("ctx-clear").addEventListener("click", function (e) { e.stopPropagation(); S.selection = null; S.selectionSticky = true; renderContextChip(); });
  }
  function pollSelection() {
    if (!window.AK_MAP || !window.AK_MAP.selection) return;
    var sel = window.AK_MAP.selection();
    var key = sel ? sel.id : null;
    if (key !== S.lastSelKey) {
      S.lastSelKey = key; S.selectionSticky = false;
      S.selection = sel; renderContextChip();
    }
  }

  /* ---------------- staleness + roots ---------------- */
  function renderStale() {
    var r = S.root; if (!r) return;
    var t = $("stale-text"), fresh = !r.stale || (!r.stale.ahead && !r.stale.dirty);
    t.innerHTML = 'map @ <b>' + esc(shortSha(r.commit)) + '</b>' +
      (fresh ? ' <span class="st-fresh">· tree in sync</span>'
        : ' <span class="st-drift">· tree +' + r.stale.ahead + ' commit' + (r.stale.ahead === 1 ? "" : "s") + ' / ' + r.stale.dirty + ' dirty</span>');
    $("rescan-btn").hidden = false;
    $("stale-line").setAttribute("data-stale", fresh ? "false" : "true");
  }
  function renderRoots() {
    var sw = $("root-switcher");
    if (!sw || S.roots.length < 2) { if (sw) sw.hidden = true; return; }
    sw.hidden = false;
    sw.innerHTML = S.roots.map(function (r) {
      return '<option value="' + esc(r.rootId) + '"' + (r.rootId === (S.root && S.root.rootId) ? " selected" : "") + '>' + esc(r.label) + '</option>';
    }).join("");
  }
  /* The provenance row must always describe ONE root. Switching roots rewrites the whole row and
     flags that the rendered map is still the previously loaded pack. */
  function applyRoot(r, loadedRootId) {
    S.root = r;
    if (typeof window.akSetProvRow === "function") {
      window.akSetProvRow({ repo_id: r.repo, commit_sha: r.commit, generated_at: r.generatedAt, scan_run_id: r.rootId, renderState: "present" }, null);
    }
    var f = $("prov-files"), c = r.counts || {};
    if (f && c.files) f.textContent = c.filesInventoried ? (c.files + "/" + c.filesInventoried + " files") : (c.files + " files");
    var pend = $("root-pending");
    if (pend) pend.setAttribute("data-on", (loadedRootId && r.rootId !== loadedRootId) ? "true" : "false");
    renderStale();
  }
  function startRescan() {
    if (S.rescan) return;
    document.body.classList.add("ak-rescanning");
    $("stale-line").setAttribute("data-rescanning", "true");
    $("rescan-btn").textContent = "cancel";
    S.rescan = api.rescan(S.root && S.root.rootId, function (ev, data) {
      if (ev === "progress") {
        $("stale-text").innerHTML = 'rescanning <b>' + data.pct + '%</b> · ' + esc(data.phase) +
          ' <span class="st-detail">' + esc(data.detail) + '</span>' +
          '<span class="st-bar"><i style="width:' + data.pct + '%"></i></span>';
      } else if (ev === "complete") {
        endRescan();
        S.root = Object.assign({}, S.root, { commit: data.commit, stale: data.stale });
        renderStale();
        $("stale-line").classList.add("st-swap");
        setTimeout(function () { $("stale-line").classList.remove("st-swap"); }, 1200);
        if (window.AK_HDR && window.PACK) window.AK_HDR(window.PACK);
      } else if (ev === "error") { endRescan(); $("stale-text").textContent = "rescan failed: " + data.message; }
    });
  }
  function endRescan() {
    if (S.rescan && S.rescan.cancel) S.rescan.cancel();
    S.rescan = null;
    document.body.classList.remove("ak-rescanning");
    $("stale-line").removeAttribute("data-rescanning");
    $("rescan-btn").textContent = "rescan";
    renderStale();
  }

  /* the dark-tray honesty note must never be sheared by the dock */
  function fitDarkTray() {
    var tray = $("dark-tray"), dock = $("chat-dock");
    if (!tray || !dock) return;
    var r = tray.getBoundingClientRect(), d = dock.getBoundingClientRect();
    // the dock is a left column now; only clamp if it actually sits under the tray
    var floorY = (d.left < r.right && d.top > r.top) ? d.top - 14 : innerHeight - 20;
    var room = Math.max(90, floorY - r.top);
    tray.style.maxHeight = room + "px";
  }

  /* ---------------- threads ---------------- */
  function renderThreads(list) {
    $("ct-list").innerHTML = list.map(function (t) {
      return '<button class="ct-row" type="button" data-thread="' + esc(t.threadId) + '"><span>' + esc(t.title) + '</span><i>' + t.tokens.toLocaleString("en-US") + ' tok</i></button>';
    }).join("");
    [].forEach.call(document.querySelectorAll(".ct-row"), function (b) {
      b.addEventListener("click", function () {
        S.threadId = b.getAttribute("data-thread");
        S.threadTitle = b.querySelector("span").textContent;
        $("chat-thread-title").textContent = S.threadTitle;
        $("chat-tokens").textContent = (S.tokens[S.threadId] || parseInt(b.querySelector("i").textContent.replace(/\D/g, ""), 10) || 0).toLocaleString("en-US") + " tok";
        $("chat-stream").innerHTML = '<div class="cl-empty">thread loaded — history arrives with the backend.</div>';
      });
    });
  }

  function applyBackends(backends) {
    $("chat-backend").textContent = backends.active ? ("backend " + backends.active) : "no backend";
    if (!backends.active) {
      var m = backends.missing_copy || {};
      $("chat-missing").innerHTML = '<div class="cm-title">' + esc(m.title || "No agent backend detected") + '</div>' +
        '<div class="cm-body">' + esc(m.body || "") + '</div>' +
        '<ol class="cm-steps">' + (m.steps || []).map(function (s) { return "<li>" + esc(s) + "</li>"; }).join("") + '</ol>';
      setState("missing");
    } else setState("ready");
  }

  /* ---------------- boot ---------------- */
  async function boot() {
    if (!$("chat-dock") || !api) return;
    $("chat-send").addEventListener("click", function () { send_($("chat-input").value.trim()); });
    $("chat-input").addEventListener("keydown", function (e) { if (e.key === "Enter") send_($("chat-input").value.trim()); });
    $("chat-stop").addEventListener("click", function () {
      if (S.stream && S.stream.cancel) S.stream.cancel();
      var n = $("cl-streaming"); if (n) n.remove();
      setState("ready");
    });
    $("chat-threads-toggle").addEventListener("click", function () {
      var p = $("chat-threads"), open = p.classList.toggle("open");
      $("chat-threads-toggle").setAttribute("aria-expanded", open ? "true" : "false");
    });
    $("chat-collapse").addEventListener("click", function () {
      var d = $("chat-dock"), c = d.classList.toggle("collapsed");
      $("chat-collapse").textContent = c ? "\u25b4" : "\u25be";
    });
    $("ct-new").addEventListener("click", function () {
      S.threadId = "t-" + Date.now(); S.threadTitle = "new thread";
      $("chat-thread-title").textContent = S.threadTitle;
      $("chat-tokens").textContent = "0 tok";
      $("chat-stream").innerHTML = "";
    });
    $("chat-stream").addEventListener("click", function (e) {
      var b = e.target.closest && e.target.closest(".cl-cite");
      if (!b || !window.AK_MAP || !window.AK_MAP.focusFile) return;
      var hit = window.AK_MAP.focusFile(b.getAttribute("data-file"));
      b.classList.toggle("miss", !hit);
    });
    $("rescan-btn").addEventListener("click", function () { S.rescan ? endRescan() : startRescan(); });
    $("root-switcher").addEventListener("change", async function (e) {
      applyRoot(await api.getRoot(e.target.value), S.loadedRootId);
    });

    applyBackends(await api.getBackends());

    S.roots = await api.getRoots();
    S.loadedRootId = api.defaultRootId();
    applyRoot(await api.getRoot(S.loadedRootId), S.loadedRootId);
    renderRoots();
    renderThreads(await api.getThreads());
    setInterval(pollSelection, 300);
    setInterval(fitDarkTray, 400); fitDarkTray();
    addEventListener("resize", fitDarkTray);

    window.AK_LIVE = { applyBackends: applyBackends, applyRoot: applyRoot, fitDarkTray: fitDarkTray, state: function () { return S.state; }, setState: setState, send: send_, startRescan: startRescan, endRescan: endRescan, root: function () { return S.root; } };
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
})();
