// Understanding cards in Mosaic, inside the details panel: nothing opens on startup. Selecting a file adds its card
// to the panel (proven beside not proven); the header's "brief" button opens the repo card in the same panel.
// Reads /api/understand/*, which serves the cards the scan stored (no model, no rescan).
(function () {
  "use strict";
  var style = document.createElement("style");
  style.textContent = ".ak-card{margin:8px 0 10px;border:1px solid rgba(217,175,85,.28);border-radius:4px;padding:6px 8px;font:12px/1.45 var(--ak-font-mono,monospace);color:#e9dcc0}"
    + ".ak-card>summary{cursor:pointer;color:#f4d98a;font-size:11px;letter-spacing:.06em;text-transform:uppercase;list-style:none}.ak-card>summary::-webkit-details-marker{display:none}"
    + ".ak-card>summary::before{content:'\\25BE  '}.ak-card:not([open])>summary::before{content:'\\25B8  '}"
    + ".ak-card .what{margin:6px 0;color:#d8c7a2}.ak-card .cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:8px}"
    + ".ak-card h4{margin:0 0 3px;font-size:10px;letter-spacing:.06em;text-transform:uppercase}.ak-card .groups{margin-bottom:6px}.ak-card .groups h4{color:#f4d98a}.ak-card .proven h4{color:#9fd39a}.ak-card .open h4{color:#e8a86a}"
    + ".ak-card ul{margin:0;padding-left:13px}.ak-card li{margin:1px 0;word-break:break-word}.ak-card .meta{margin-top:5px;color:#9b8b6c;font-size:11px}.ak-card a{color:#f4d98a}"
    + "#ak-brief-toggle{margin-right:6px}"
    + "#ak-pick-hint{position:fixed;z-index:61;display:none;background:rgba(16,3,2,.95);border:1px solid rgba(217,175,85,.5);color:#f4d98a;font:11px var(--ak-font-mono,monospace);padding:3px 7px;border-radius:3px;pointer-events:none}";
  document.head.appendChild(style);
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); };
  var nb = function (n, dir) { return dir + " " + n.ref + " ×" + n.count + " (" + n.kinds.join("+") + ")"; };
  var panel = function () { return document.getElementById("panel"); };

  // Proven: semantic call links and accepted data. Not proven: syntax/partial links, unknowns, and what was cut.
  function split(card) {
    var proven = [], open = [];
    (card.inbound || []).forEach(function (n) { (n.tier === "proven" ? proven : open).push(nb(n, "←") + (n.tier === "proven" ? "" : " [" + n.tier + "]")); });
    (card.outbound || []).forEach(function (n) { (n.tier === "proven" ? proven : open).push(nb(n, "→") + (n.tier === "proven" ? "" : " [" + n.tier + "]")); });
    (card.data || []).forEach(function (d) { (d.tier === "proven" ? proven : open).push("data " + d.object + " (" + d.files + " file" + (d.files === 1 ? "" : "s") + ")"); });
    (card.entryPoints || []).forEach(function (f) { (f.tier === "proven" ? proven : open).push("entry " + f.text); });
    (card.unknowns || []).forEach(function (u) { open.push(u.count + " " + u.what); });
    var cut = Object.keys(card.cut || {}).filter(function (k) { return card.cut[k] > 0; }).map(function (k) { return card.cut[k] + " " + k; });
    if (cut.length) open.push("cut to fit " + card.budget + " tokens: " + cut.join(", "));
    return { proven: proven, open: open };
  }
  function section(result) {
    var el = document.createElement("details");
    el.className = "ak-card"; el.id = "ak-card"; el.open = true;
    if (!result || !result.card) {
      el.innerHTML = "<summary>Card</summary><p class=what>" + esc(result && (result.code || result.status)) + (result && result.nextStep ? " — " + esc(result.nextStep) : "") + "</p>";
      return el;
    }
    var c = result.card, s = split(c);
    var list = function (rows) { return rows.length ? "<ul>" + rows.map(function (r) { return "<li>" + esc(r) + "</li>"; }).join("") + "</ul>" : "<p class=meta>none</p>"; };
    var facts = (c.facts || []).slice(0, 24).map(function (f) { return f.text + (f.at && f.text.indexOf(f.at) !== 0 ? " @" + f.at : ""); });
    // The brief leads with its groups and the flows between them; data and entry points follow.
    var groupsFirst = c.level === "repo" && facts.length ? "<div class=groups><h4>Groups and flows</h4>" + list(facts) + "</div>" : "";
    el.innerHTML = "<summary>" + (c.level === "repo" ? "Repo brief" : "Card") + " · " + c.tokens + "/" + c.budget + " tokens</summary>"
      + "<p class=what>" + esc(c.what) + "</p>" + groupsFirst
      + "<div class=cols><div class=proven><h4>Proven</h4>" + list(s.proven) + "</div><div class=open><h4>Not proven / unknown</h4>" + list(s.open) + "</div></div>"
      + (facts.length && !groupsFirst ? "<p class=meta>" + esc(facts.join(" · ")) + "</p>" : "")
      + "<p class=meta>"
      + (c.parent ? "<a href=# data-card='" + esc(c.parent) + "'>↑ " + esc(c.parent === "repo" ? "repo brief" : c.parent) + "</a>" : "")
      + (result.groups ? (c.parent ? " · " : "") + "groups: " + result.groups.map(function (g) { return "<a href=# data-card='" + esc(g.id) + "'>" + esc(g.id) + "</a>"; }).join(", ") : "")
      + "</p>";
    [].forEach.call(el.querySelectorAll("a[data-card]"), function (a) { a.onclick = function (ev) { ev.preventDefault(); var ref = a.getAttribute("data-card"); if (ref === "repo") window.AkashaCards.brief(); else window.AkashaCards.card(ref); }; });
    return el;
  }
  // The details panel re-renders on every selection; the card goes right after its header.
  function mount(el) {
    var p = panel(); if (!p) return;
    var old = p.querySelector("#ak-card"); if (old) old.remove();
    var header = p.querySelector("header");
    if (header && header.nextSibling) p.insertBefore(el, header.nextSibling); else p.appendChild(el);
  }
  // For a card with no map selection behind it (the brief, a group), the panel shows only the card.
  function showAlone(el, title) {
    var p = panel(); if (!p) return;
    p.replaceChildren();
    var header = document.createElement("header"); header.className = "akdp-header";
    header.innerHTML = "<div class=panel-head><h3 class=panel-title>" + esc(title) + "</h3><button class=panel-close type=button aria-label='Close'>×</button></div>";
    header.querySelector("button").onclick = function () { p.classList.remove("show"); };
    p.appendChild(header); p.appendChild(el); p.classList.add("show");
  }
  var seq = 0;
  function load(url, alone, title) {
    var mine = ++seq;
    return fetch(url, { headers: { accept: "application/json" } }).then(function (r) { return r.json(); })
      .catch(function (e) { return { status: "UNAVAILABLE", code: String(e && e.message || e) }; })
      .then(function (j) { if (mine !== seq) return; var el = section(j); if (alone) showAlone(el, title); else mount(el); });
  }
  var hint = document.createElement("div"); hint.id = "ak-pick-hint"; document.body.appendChild(hint);
  var hintTimer = 0;
  window.AkashaCards = {
    brief: function () { return load("/api/understand/brief", true, "Repo brief"); },
    // A file selected on the map: its card joins the details panel. A group or symbol from a link: the card alone.
    card: function (ref, opts) { var inPanel = opts && opts.inPanel; return load("/api/understand/card?ref=" + encodeURIComponent(ref), !inPanel, inPanel ? null : ref); },
    pickHint: function (index, total, x, y, type) {
      var label = { file: "file tile", abstention_aggregate: "unresolved calls marker", abstention: "unresolved call", data: "data star", district: "group", coverage: "coverage overlay", coverage_veil: "file tile (coverage)", calls_edge: "call link" }[type] || type || "object";
      hint.textContent = (index + 1) + " of " + total + " here: " + label + " · click again for the next";
      hint.style.left = (x + 14) + "px"; hint.style.top = (y + 10) + "px"; hint.style.display = "block";
      clearTimeout(hintTimer); hintTimer = setTimeout(function () { hint.style.display = "none"; }, 2500);
    },
  };
  // The header's "brief" button, beside chat. Nothing opens on its own at startup.
  (function addBriefButton() {
    var chat = document.getElementById("chat-toggle");
    if (!chat) { if (document.readyState !== "complete") return setTimeout(addBriefButton, 300); return; }
    if (document.getElementById("ak-brief-toggle")) return;
    var b = document.createElement("button");
    b.id = "ak-brief-toggle"; b.type = "button"; b.className = chat.className; b.textContent = "brief";
    b.title = "Repo brief: groups, flows between them, data, entry points, unknowns";
    // The chat button is styled by its id; give "brief" the same look.
    var cs = getComputedStyle(chat);
    ["font", "color", "background", "border", "borderRadius", "padding", "height", "letterSpacing", "textTransform", "cursor", "lineHeight", "boxSizing"].forEach(function (k) { b.style[k] = cs[k]; });
    b.onclick = function () { var p = panel(); var s = p && p.querySelector("#ak-card summary"); if (p && p.classList.contains("show") && s && /Repo brief/.test(s.textContent)) p.classList.remove("show"); else window.AkashaCards.brief(); };
    chat.parentNode.insertBefore(b, chat);
  })();
})();
