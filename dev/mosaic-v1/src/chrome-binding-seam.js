/* CHROME-ADOPT-V0 binding seam. This file maps ui-api.v0.2 wire values into the
   immutable exported chrome. It owns no markup, CSS, or visual constants. */
(function (global) {
  "use strict";
  var roots = [];
  var activeRootId = null;
  var activeStaleness = null;
  var boundRoot = null;
  var adoptedHeader = typeof global.AK_HDR === "function" ? global.AK_HDR : null;
  var CHAT_REASON_COPY = {
    documentation_not_indexed: "Documentation is outside this evidence map.", repository_scope_not_fully_covered: "This map covers only the indexed repository surfaces.",
    repository_purpose: "The evidence map does not prove the repository's purpose.", dynamic_dispatch: "Runtime dispatch prevents a static target.",
    migration_identity: "The migration target was not identified precisely.", file_not_indexed: "No indexed evidence was found for this file.",
    file_not_in_scan_source: "This file is outside the scanned source inventory.", file_span_only: "Evidence exists only at file-span grain.",
    incomplete_graph: "The evidence graph is incomplete at this point.", ambiguous_symbol: "More than one symbol matches this name.",
    unresolved_symbol: "The symbol identity could not be resolved.", no_proven_edge: "No proven edge was available for this claim.",
    protocol_output_not_recognized: "The agent response could not be structured safely.", uncited_inference: "This sentence is not backed by a substrate citation.", external_callee: "The call goes into a dependency or the standard library, outside the scanned code.", unresolved_dynamic_dispatch: "The call is on a value whose type is not known statically.", unresolved_reference: "No resolver bound this call to a target.", caller_context_gap: "The call sits at module scope, outside any function.", non_callable_target: "The call names something that resolves to a non-function.", coverage_excluded: "The file is outside every semantic configuration.", claimed_proven_without_verb_warrant: "Claimed PROVEN, but no akasha tool or card returned this coordinate or artifact.", claimed_abstention_without_verb_warrant: "Claimed abstention, but no akasha tool or card returned this reason.", inference_inside_proven: "Split out of a proven claim: the evidence does not state this; it is the agent's inference.",
    source_read: "Read from pinned source; not proven by the evidence graph.", candidate_evidence: "Candidate evidence; the runtime target is not proven."
  };
  function reasonCopy(reason) { var key = String(reason || "unknown").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, ""); return CHAT_REASON_COPY[key] || "The evidence map could not resolve this claim."; }
  function normalizeSelection(selection) {
    var value = record(selection), rawKind = String(value.kind || "unknown").toLowerCase(), kind = rawKind === "data" ? "data_node" : rawKind;
    var allowed = { file: true, symbol: true, data_node: true, data_ray: true, district: true, district_arc: true, abstention: true, coverage: true, unknown: true };
    return value.id ? {
      id: String(value.id), kind: allowed[kind] ? kind : "unknown", label: String(value.label || value.id),
      file: typeof value.file === "string" && value.file ? value.file.replace(/\\/g, "/") : null,
      line: Number.isInteger(Number(value.line)) && Number(value.line) > 0 ? Number(value.line) : null,
      language: typeof value.language === "string" && value.language ? value.language : null,
      relatedFiles: Array.from(new Set((Array.isArray(value.relatedFiles) ? value.relatedFiles : []).map(String))).slice(0, 24),
      memberFiles: Array.from(new Set((Array.isArray(value.memberFiles) ? value.memberFiles : []).map(String))).slice(0, 24)
    } : null;
  }

  function record(value) { return value && typeof value === "object" ? value : {}; }
  function basename(value) { var parts = String(value || "").replace(/\\/g, "/").split("/").filter(Boolean); return parts[parts.length - 1] || "unknown repo"; }
  function numeric(value) { var number = Number(value); return Number.isFinite(number) ? number : 0; }
  function unavailableText() { return "UNAVAILABLE"; }
  function indexedFileCount(root) {
    var languages = Array.isArray(root && root.languages) ? root.languages : [];
    if (!languages.length || !languages.every(function (language) { return record(language.counts).available === true; })) return null;
    return languages.reduce(function (sum, language) { return sum + numeric(record(language.counts).files); }, 0);
  }
  function honestFileHeader(root) {
    var render = record(root && root.render), tiles = render.available === true ? numeric(render.fileTiles) : null, indexed = indexedFileCount(root);
    return (tiles == null ? unavailableText() : tiles) + " evidence tiles \u00b7 " + (indexed == null ? unavailableText() : indexed) + " indexed files";
  }
  function getJson(url) {
    return fetch(url, { cache: "no-store" }).then(function (response) {
      return response.json().catch(function () { return null; }).then(function (payload) {
        if (!response.ok) { var error = new Error(payload && payload.message ? payload.message : ("Akasha API " + response.status)); error.payload = payload; error.status = response.status; throw error; }
        return payload;
      });
    });
  }
  function postJson(url, body) {
    return fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) }).then(function (response) {
      return response.json().catch(function () { return null; }).then(function (payload) {
        if (!response.ok) { var error = new Error(payload && payload.message ? payload.message : ("Akasha API " + response.status)); error.payload = payload; error.status = response.status; throw error; }
        return payload;
      });
    });
  }
  function statusPenalty(root) {
    var bad = { degraded: true, quarantined: true, legacy: true, suspect: true };
    return (root.statusFlags || []).some(function (flag) { return bad[flag] === true; });
  }
  function chooseDefault(list) {
    var clean = list.filter(function (root) { return !statusPenalty(root); });
    var pool = clean.length ? clean : list.slice();
    pool.sort(function (a, b) { return String(b.capturedAt || "").localeCompare(String(a.capturedAt || "")) || String(b.id).localeCompare(String(a.id)); });
    return pool[0] || null;
  }
  function precisionClass(tier) {
    var value = String(tier || "").toLowerCase();
    if (!value || value === "absent" || value.indexOf("unavailable") >= 0 || value.indexOf("blocked") >= 0) return "unavailable";
    if (value.indexOf("scip") >= 0 || value.indexOf("semantic") >= 0 || value.indexOf("rust_analyzer") >= 0) return "precise";
    if (value === "ast" || value === "python_ast" || value === "typescript_syntax") return "syntax";
    return "search_based";
  }
  function packFor(root) {
    var calls = record(root.calls), callsAvailable = calls.available === true;
    var render = record(root.render), renderAvailable = render.available === true;
    var byReason = callsAvailable ? record(calls.byReason) : {};
    var stackTiers = {};
    (root.languages || []).forEach(function (language) {
      stackTiers[language.language] = { tier: language.evidenceTier || "unavailable", precisionClass: precisionClass(language.evidenceTier) };
    });
    return {
      summary: {
        repo_id: basename(root.repoPath), commit_sha: root.sourceCommit || "", generated_at: root.capturedAt || "",
        scan_run_id: root.id, file_tile_count: renderAvailable ? numeric(render.fileTiles) : null,
        files_inventoried: indexedFileCount(root),
        stack_tiers: stackTiers, canPresentAsCompleteGraph: record(root.coverage).canPresentAsCompleteGraph === true
      },
      envelope: { repo_id: basename(root.repoPath), commit_sha: root.sourceCommit || "", generated_at: root.capturedAt || "", scan_run_id: root.id, renderState: root.statusPrimary || "unknown" },
      provenance: { worktree_dirty: String(root.sourceDirty === true) },
      coverage: { canPresentAsCompleteGraph: record(root.coverage).canPresentAsCompleteGraph === true },
      coverageLedger: {
        sufficiency_status: record(root.coverage).canPresentAsCompleteGraph === true ? "complete" : "partial",
        available: callsAvailable,
        reason: callsAvailable ? null : (calls.reason || "calls_aggregate_unavailable"),
        unmodeled: callsAvailable ? Object.keys(byReason).sort().map(function (reason) { return { kind: "family_total", family: reason, count: numeric(byReason[reason]) }; }) : [{ kind: "unavailable", label: "typed abstention aggregate", note: calls.reason || "source artifact unavailable" }]
      },
      gate: { requiredBanner: record(root.coverage).canPresentAsCompleteGraph === true ? "COMPLETE GRAPH" : "PARTIAL EXTRACTION" }
    };
  }
  function mapRoot(root, staleness) {
    var calls = record(root.calls), render = record(root.render), callsAvailable = calls.available === true, renderAvailable = render.available === true;
    var indexedFiles = indexedFileCount(root), languageCountsAvailable = indexedFiles != null;
    var stale = staleness && staleness.aheadCount != null && staleness.dirtyCount != null
      ? { ahead: staleness.aheadCount, dirty: staleness.dirtyCount }
      : { ahead: "?", dirty: "?" };
    return {
      rootId: root.id, repo: basename(root.repoPath), commit: root.sourceCommit || "", generatedAt: root.capturedAt || "",
      degraded: root.statusPrimary !== "healthy", label: root.id + " · " + root.statusPrimary,
      counts: { available: renderAvailable && languageCountsAvailable && callsAvailable, files: renderAvailable ? numeric(render.fileTiles) : unavailableText(), filesInventoried: indexedFiles, dataObjects: renderAvailable ? numeric(render.dataStars) : unavailableText(), notModeled: callsAvailable ? numeric(calls.abstainedSites) : unavailableText() },
      stale: stale, __wire: root
    };
  }
  function setText(id, text) { var node = document.getElementById(id); if (node) node.textContent = text; }
  function bindRootFacts(root) {
    boundRoot = root;
    global.PACK = packFor(root);
    if (typeof global.AK_HDR === "function") global.AK_HDR(global.PACK);
    setText("prov-files", honestFileHeader(root));
    if (record(root.calls).available !== true) {
      setText("st-unmodeled", unavailableText() + " not modeled");
      var unavailable = document.getElementById("dp-unmodeled");
      if (unavailable) unavailable.innerHTML = '<div class="dp-h">coverage sufficiency Â· unavailable</div><div><b>UNAVAILABLE</b> Â· ' + String(record(root.calls).reason || "calls aggregate source is absent") + '</div><div style="margin-top:3px;color:#b88c48">Unavailable is not zero. This root cannot substantiate a not-modeled total.</div>';
    }
    setText("ak-render-label", String(root.statusPrimary || "unknown") + " / live");
    setText("env-mode", root.citable ? "CITABLE" : "NOT CITABLE");
    setText("env-repo", basename(root.repoPath));
    setText("env-commit", String(root.sourceCommit || "-").slice(0, 7));
    setText("env-scan", root.id);
    setText("env-generated", root.capturedAt || "-");
    setText("env-render", root.statusPrimary || "unknown");
    setText("env-complete", record(root.coverage).canPresentAsCompleteGraph === true ? "true" : "false");
    setText("banner", record(root.coverage).canPresentAsCompleteGraph === true ? "Complete graph presentation permitted by the current root." : "PARTIAL EXTRACTION · canPresentAsCompleteGraph:false");
    setText("coverage-banner", record(root.coverage).canPresentAsCompleteGraph === true ? "" : "PARTIAL EXTRACTION · canPresentAsCompleteGraph:false");
    setText("state-title", "No renderer attached");
    setText("state-message", "Live repository evidence is available in the header and repo agent.");
    setText("state-detail", record(root.calls).available === true ? numeric(record(root.calls).callsSymbolEdges).toLocaleString("en-US") + " symbol call edges · " + numeric(record(root.calls).abstainedSites).toLocaleString("en-US") + " typed unknowns" : "UNAVAILABLE symbol call edges · UNAVAILABLE typed unknowns");
    global.dispatchEvent(new CustomEvent("akasha:root-bound", { detail: { rootId: root.id, root: root } }));
  }
  function extractAnswer(raw) {
    var pieces = [];
    String(raw || "").split(/\r?\n/).filter(Boolean).forEach(function (line) {
      try { var row = JSON.parse(line), answer = row.answer || (row.result && row.result.answer); if (typeof answer === "string" && answer.trim()) pieces.push(answer.trim()); }
      catch (_) { if (line.trim()) pieces.push(line.trim()); }
    });
    return pieces.join("\n").trim();
  }
  function stripClaimMarkdown(value) {
    return String(value || "")
      .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/^\s{0,3}(?:#{1,6}\s+|[-+>]\s+|\d+[.)]\s+)/gm, "")
      .replace(/[`*~]+/g, "")
      .replace(/\s+/g, " ").trim();
  }
  function claimSentences(answer) {
    var rows = [];
    String(answer || "").split(/\r?\n/).forEach(function (line) {
      if (/^\s*(?:#{1,6}\s+|```)/.test(line)) return;
      var clean = stripClaimMarkdown(line); if (!clean) return;
      // A badge on a line of its own belongs to the line before it.
      if (/^(?:PROVEN\s+evidenceRef:[A-Za-z0-9_./:-]*[A-Za-z0-9_/-]\.?|PROVEN\s+[A-Za-z0-9_.@/\\-]+:\d+|CANDIDATE\s+[A-Za-z0-9_.@/\\-]+:\d+|TYPED_UNKNOWN\([^)]+\))$/i.test(clean) && rows.length) {
        rows[rows.length - 1] += " " + clean;
        return;
      }
      // A paragraph with one badge is one claim: the badge covers every sentence in it (an inference among them is
      // split out later). Only a paragraph carrying several badges is split into its sentences.
      var badges = clean.match(new RegExp(anyBadgePattern.source, "gi")) || [];
      if (badges.length <= 1) { rows.push(clean); return; }
      var parts = clean.split(/(?<=[.!?])\s+(?!(?:PROVEN|CANDIDATE|TYPED_UNKNOWN)\b)(?=[A-Z0-9])/);
      parts.forEach(function (part) { part = part.trim(); if (part) rows.push(part); });
    });
    return rows;
  }
  var provenPattern = /\bPROVEN\s+([A-Za-z0-9_.@/\\-]+):(\d+)\b/i;
  var provenEvidencePattern = /\bPROVEN\s+evidenceRef:([A-Za-z0-9_./:-]*[A-Za-z0-9_/-])/i;
  var candidatePattern = /\bCANDIDATE\s+([A-Za-z0-9_.@/\\-]+):(\d+)\b/i;
  var sourceReadPattern = /\bAGENT_INFERENCE\s+([A-Za-z0-9_.@/\\-]+):(\d+)\b/i;
  var typedPattern = /\bTYPED_UNKNOWN\(([^)]+)\)/i;
  var anyBadgePattern = /\b(?:PROVEN\s+(?:evidenceRef:[A-Za-z0-9_./:-]*[A-Za-z0-9_/-]|[A-Za-z0-9_.@/\\-]+:\d+)|CANDIDATE\s+[A-Za-z0-9_.@/\\-]+:\d+|AGENT_INFERENCE\s+[A-Za-z0-9_.@/\\-]+:\d+|TYPED_UNKNOWN\([^)]+\))/gi;
  function withoutBadge(sentence) { return stripClaimMarkdown(sentence.replace(anyBadgePattern, "").replace(/^\s*[—–:-]+\s*/, "").replace(/\s*[—–:-]+\s*$/, "")).replace(/\s*\(\s*[,;]?\s*\)/g, "").replace(/\s+([.,;])/g, "$1"); }
  // WARRANT GATE. Badges are verb-attested: the per-turn warrant ledger (written ONLY by akasha MCP verb
  // results, backend-side) decides what may render PROVEN or TYPED_UNKNOWN. The patterns below detect what
  // the AGENT ASSERTED; they never establish provenance. Narration cannot mint a badge.
  // A guess may not ride inside a PROVEN claim: a sentence of a PROVEN row that infers (likely, suggests, seems,
  // probably, my reading...) becomes its own AGENT_INFERENCE row, next to the proven sentences it was attached to.
  var inferencePattern = /\b(?:most likely|likely|probably|presumably|perhaps|maybe|suggests?|suggesting|seems?|appears? to|i think|i guess|a guess|my (?:reading|guess)|might|could be|may be)\b/i;
  function splitProvenInference(rows) {
    var out = [];
    rows.forEach(function (row) {
      if (row.badge !== "PROVEN" || !inferencePattern.test(row.text)) { out.push(row); return; }
      var parts = String(row.text).split(/(?<=[.!?])\s+(?=[A-Z`(])|,\s+(?:so|which|and this)\s+(?=(?:it\s+|that\s+)?(?:most likely|likely|probably|presumably|perhaps|maybe|suggests?|suggesting|seems?|appears?|might|could|may)\b)|,\s+so\s+|;\s+/);
      var proven = parts.filter(function (part) { return !inferencePattern.test(part); });
      var inferred = parts.filter(function (part) { return inferencePattern.test(part); });
      var sentence = function (text) { text = text.trim().replace(/\s*[,;]\s*$/, ""); return /[.!?]$/.test(text) ? text : text + "."; };
      if (proven.length) out.push(Object.assign({}, row, { text: sentence(proven.join(" ")) }));
      inferred.forEach(function (part) { part = sentence(part); out.push({ badge: "AGENT_INFERENCE", text: part.charAt(0).toUpperCase() + part.slice(1), reason: reasonCopy("inference_inside_proven") }); });
    });
    return out;
  }
  // The backend says what an answer was built from (answerSource); the agent's own "From the stored card only."
  // sentence is not a claim.
  global.AkashaChatClaims = { claimsFor: function (output, claims, warrant, meta) { return claimsFor(output, claims, warrant, meta); } };
  // The chat's backend: claude when it is available, else the first available one. Chat cost, the card-first
  // turn and the tool surface are measured on the claude CLI (docs/CHAT-COST.md); on codex a documenso turn
  // spent 18,791 tokens with no akasha tool call and no proven span.
  function chooseChatBackend(available) { return available.indexOf("claude") >= 0 ? "claude" : available[0] || null; }
  global.AkashaChatBackend = { choose: chooseChatBackend };
  var cardOnlyPattern = /^\s*From the stored card only\.?\s*$/i;
  var SOURCE_COPY = { card_only: "Built from akasha's stored card only; no tools were called.", card_and_tools: "Built from akasha's stored card plus tool calls.", tools_only: "Built from tool calls; no card was available.", no_evidence: "No card and no tool call backs this answer." };
  function claimsFor(output, claims, warrant, meta) {
    var answer = extractAnswer(output);
    var W = warrant && typeof warrant === "object" ? warrant : {};
    var provenWarrant = {}; (W.provenSpans || []).forEach(function (s2) { provenWarrant[String(s2).replace(/\\/g, "/").toLowerCase()] = 1; });
    var abstainWarrant = {}; (W.abstentions || []).forEach(function (s2) { abstainWarrant[String(s2).trim().toLowerCase()] = 1; });
    var hasWarrant = function (file, line) { return provenWarrant[String(file).replace(/\\/g, "/").toLowerCase() + ":" + line] === 1; };
    var evidence = claims.find(function (claim) { return claim.kind === "evidence_ref_only" && typeof claim.evidenceRefId === "string"; });
    var rows = claimSentences(answer.replace(/\s*From the stored card only\.?/gi, "")).filter(function (sentence) { return !cardOnlyPattern.test(stripClaimMarkdown(sentence)); }).map(function (sentence) {
      var typed = sentence.match(typedPattern);
      if (typed) {
        var typedReason = typed[1] || "unknown";
        if (!abstainWarrant[String(typedReason).trim().toLowerCase()]) {
          return { badge: "AGENT_INFERENCE", text: withoutBadge(sentence) || "Claimed abstention.", reason: reasonCopy("claimed_abstention_without_verb_warrant") };
        }
        return { badge: "TYPED_UNKNOWN", text: withoutBadge(sentence) || "The substrate could not resolve this claim.", reason: reasonCopy(typedReason), evidenceRefId: evidence && evidence.evidenceRefId };
      }
      var proven = sentence.match(provenPattern);
      if (proven) {
        var pf = proven[1].replace(/\\/g, "/"), pl = Number(proven[2]);
        if (!hasWarrant(pf, pl)) {
          return { badge: "AGENT_INFERENCE", text: withoutBadge(sentence) || "Claimed proven.", reason: reasonCopy("claimed_proven_without_verb_warrant"), cite: { file: pf, line: pl } };
        }
        return { badge: "PROVEN", text: withoutBadge(sentence) || "Proven substrate claim.", cite: { file: pf, line: pl } };
      }
      var provenEvidence = sentence.match(provenEvidencePattern);
      if (provenEvidence) {
        // The card the backend handed to this turn is an akasha read like a verb result (W.cards counts it).
        if (!(W.verbCalls > 0) && !(W.cards > 0)) return { badge: "AGENT_INFERENCE", text: withoutBadge(sentence) || "Claimed proven.", reason: reasonCopy("claimed_proven_without_verb_warrant"), evidenceRefId: provenEvidence[1] };
        return { badge: "PROVEN", text: withoutBadge(sentence) || "Proven artifact claim.", evidenceRefId: provenEvidence[1] };
      }
      var candidate = sentence.match(candidatePattern);
      if (candidate) return { badge: "AGENT_INFERENCE", text: withoutBadge(sentence) || "Candidate substrate claim.", reason: reasonCopy("candidate_evidence"), cite: { file: candidate[1].replace(/\\/g, "/"), line: Number(candidate[2]) } };
      var sourceRead = sentence.match(sourceReadPattern);
      if (sourceRead) return { badge: "AGENT_INFERENCE", text: withoutBadge(sentence) || "Source-read inference.", reason: reasonCopy("source_read"), cite: { file: sourceRead[1].replace(/\\/g, "/"), line: Number(sourceRead[2]) } };
      if (/\bPROVEN\b/i.test(sentence) && evidence) return { badge: "PROVEN", text: stripClaimMarkdown(sentence.replace(/\bPROVEN\b/ig, "")) || "Proven by evidence artifact.", reason: "evidence reference " + evidence.evidenceRefId + " (no source span)" };
      return { badge: "AGENT_INFERENCE", text: stripClaimMarkdown(sentence) || "Backend completed without a parseable answer.", reason: reasonCopy("uncited_inference") };
    });
    if (!rows.length) return [{ badge: "AGENT_INFERENCE", text: "Backend completed without a parseable answer.", reason: reasonCopy("protocol_output_not_recognized") }];
    // Uncited sentences stay where the agent wrote them: an opening sentence reads first, a closing offer last.
    rows = splitProvenInference(rows);
    var source = meta && SOURCE_COPY[meta.answerSource];
    if (source) rows.unshift({ badge: "SOURCE", text: source, reason: meta.card && meta.card.ref ? "card: " + meta.card.ref : "" });
    return rows;
  }
  function totalUsage(usage) {
    usage = record(usage);
    if (Number.isFinite(Number(usage.totalTokens))) return numeric(usage.totalTokens);
    return numeric(usage.inputTokens) + numeric(usage.outputTokens);
  }
  // The pinned chrome knows three badges; a SOURCE row (what the answer was built from) renders with the muted
  // inference style, so relabel its badge here rather than in the chrome.
  function labelSourceRows(root) {
    [].forEach.call((root || document).querySelectorAll('.claim[data-badge="SOURCE"]:not([data-source-row])'), function (row) {
      row.setAttribute("data-source-row", "true"); var badge = row.querySelector(".cl-badge"); if (badge) badge.textContent = "source";
    });
  }
  function quietReasonCards(root) {
    [].forEach.call((root || document).querySelectorAll(".cl-reason:not([data-quiet-reason])"), function (reason) {
      var copy = reason.textContent || "The evidence map could not resolve this claim.";
      var details = document.createElement("details"); details.className = "cl-why"; details.setAttribute("data-quiet-reason", "true");
      var summary = document.createElement("summary"); summary.textContent = "why";
      var body = document.createElement("span"); body.textContent = copy;
      details.appendChild(summary); details.appendChild(body); reason.replaceWith(details);
    });
  }
  function acceptEventSequence(lastSeen, value) {
    var sequence = Number(value);
    if (!Number.isFinite(sequence)) return { accepted: true, lastSeen: lastSeen };
    if (sequence <= lastSeen) return { accepted: false, lastSeen: lastSeen };
    return { accepted: true, lastSeen: sequence };
  }
  function eventStream(url, names, receive, transportError, options) {
    options = options || {};
    var lastSeen = Number.isFinite(Number(options.afterSeq)) ? Number(options.afterSeq) : 0;
    var source = new EventSource(url);
    function deliver(name, data) {
      if (options.turnScoped) {
        var gate = acceptEventSequence(lastSeen, data && data.seq);
        lastSeen = gate.lastSeen;
        if (!gate.accepted) return;
      }
      receive(name, data);
    }
    names.forEach(function (name) { source.addEventListener(name, function (event) { try { deliver(name, JSON.parse(event.data)); } catch (_) { deliver("protocol_unknown", { receivedType: name, raw: event.data }); } }); });
    source.onmessage = function (event) { try { var data = JSON.parse(event.data); deliver(typeof data.type === "string" ? data.type : "generic_unknown", data); } catch (_) { deliver("protocol_unknown", { raw: event.data }); } };
    source.onerror = transportError;
    return source;
  }

  var api = {
    getRoots: function () {
      return getJson("/api/roots").then(function (payload) {
        roots = payload.roots || []; activeRootId = payload.activeRootId || null;
        api.__defaultRootId = activeRootId;
        return roots.map(function (root) { return mapRoot(root, root.id === activeRootId ? activeStaleness : null); });
      });
    },
    defaultRootId: function () { return api.__defaultRootId || activeRootId || (roots[0] && roots[0].id) || null; },
    getRoot: function (rootId) {
      var selected = roots.find(function (root) { return root.id === rootId; });
      var read = selected && rootId !== activeRootId
        ? postJson("/api/root/activate", { rootId: rootId }).then(function () { activeRootId = rootId; api.__defaultRootId = rootId; return getJson("/api/root"); })
        : getJson("/api/root");
      return read.then(function (payload) {
        var root = payload.root || selected; if (!root) throw new Error("No active Akasha root");
        if (root.id === activeRootId) activeStaleness = payload.staleness || null;
        bindRootFacts(root);
        setTimeout(function () { var pending = document.getElementById("root-pending"); if (pending && root.id === activeRootId) pending.setAttribute("data-on", "false"); if (boundRoot && boundRoot.id === root.id) setText("prov-files", honestFileHeader(boundRoot)); }, 0);
        return mapRoot(root, root.id === activeRootId ? activeStaleness : null);
      });
    },
    getBackends: function () {
      return getJson("/api/backends").then(function (payload) {
        var backends = payload.backends || [];
        var available = backends.filter(function (backend) { return backend.available; }).map(function (backend) { return backend.id; });
        var unavailable = backends.find(function (backend) { return backend.state === "logged_out"; }) || backends.find(function (backend) { return backend.state === "not_installed"; }) || null;
        api.__activeBackend = chooseChatBackend(available);
        var missing = unavailable && unavailable.state === "logged_out"
          ? { title: unavailable.id + " installed, not logged in", body: unavailable.detail || "Authentication is required before chat can start.", steps: [unavailable.loginCommand || (unavailable.id + " login"), "Then choose re-check."], state: "logged_out" }
          : unavailable
            ? { title: unavailable.id + " not installed", body: unavailable.installCopy || "No supported repository-agent CLI is visible on PATH.", steps: [], state: "not_installed" }
            : null;
        if (!available.length && missing) setTimeout(function () {
          var panel = document.getElementById("chat-missing");
          if (!panel || document.getElementById("backend-recheck")) return;
          var button = document.createElement("button");
          button.id = "backend-recheck"; button.type = "button"; button.textContent = "re-check";
          button.addEventListener("click", function () { global.location.reload(); });
          panel.appendChild(button);
          var input = document.getElementById("chat-input");
          if (input) input.setAttribute("placeholder", missing.state === "logged_out" ? (unavailable.id + " installed, not logged in") : "repository agent not installed");
        }, 0);
        return { available: available, active: api.__activeBackend, missing_copy: missing }; // the label names the backend the chat uses
      });
    },
    getThreads: function () { return getJson("/api/threads").then(function (payload) { return Array.isArray(payload.threads) ? payload.threads : []; }); },
    normalizeOperationTarget: normalizeSelection,
    operationSession: function () { return getJson("/api/operations/session"); },
    operationEvents: function (threadId, callback) {
      var closed = false, source = null;
      getJson("/api/operations/session").then(function (session) {
        if (closed) return;
        var url = session.eventUrl + (threadId ? "&threadId=" + encodeURIComponent(threadId) : "");
        var names = ["OPERATION_CAPABILITIES", "OPERATION_INDEX_REFRESHED", "OPERATION_PREVIEW", "OPERATION_EXECUTION_STARTED", "OPERATION_PREFLIGHT_COMPLETE", "OPERATION_TRANSACTION_STARTED", "OPERATION_VALIDATION_STARTED", "OPERATION_VALIDATION_STEP", "OPERATION_VERIFYING", "OPERATION_VERIFIED", "OPERATION_REFUSED", "OPERATION_FAILED", "OPERATION_ROLLED_BACK", "OPERATION_NO_OP"];
        source = eventStream(url, names, callback, function () { if (!closed) callback("OPERATION_STREAM_DISCONNECTED", { sessionId: session.sessionId }); });
      }).catch(function (error) { if (!closed) callback("OPERATION_STREAM_DISCONNECTED", { message: String(error) }); });
      return { cancel: function () { closed = true; if (source) source.close(); } };
    },
    operationCapabilities: function (selection, threadId) { return postJson("/api/operations/capabilities", { rootId: activeRootId, threadId: threadId, selection: normalizeSelection(selection) }); },
    operationResolveTarget: function (target, threadId) { return postJson("/api/operations/resolve-target", { rootId: activeRootId, threadId: threadId, payload: { target: target } }); },
    operationTargetCapabilities: function (target, threadId) { return postJson("/api/operations/capabilities", { rootId: activeRootId, threadId: threadId, payload: { target: target } }); },
    operationPreview: function (payload, threadId) { return postJson("/api/operations/preview", { rootId: activeRootId, threadId: threadId, payload: payload }); },
    operationExecute: function (planId, threadId) { return postJson("/api/operations/execute", { rootId: activeRootId, threadId: threadId, id: planId }); },
    operationVerify: function (receiptId, threadId) { return postJson("/api/operations/verify", { rootId: activeRootId, threadId: threadId, id: receiptId, refresh: false }); },
    operationPreviewPatch: function (payload, threadId) { return postJson("/api/operations/preview-patch", { rootId: activeRootId, threadId: threadId, payload: payload }); },
    operationExecutePatch: function (patchPlanId, threadId) { return postJson("/api/operations/execute-patch", { rootId: activeRootId, threadId: threadId, id: patchPlanId }); },
    operationCustomList: function (threadId) { return getJson("/api/operations/custom?threadId=" + encodeURIComponent(threadId || "browser")); },
    operationCustomGet: function (id, threadId) { return postJson("/api/operations/custom-get", { rootId: activeRootId, threadId: threadId, id: id }); },
    operationCustomPreview: function (payload, threadId) { return postJson("/api/operations/custom-preview", { rootId: activeRootId, threadId: threadId, payload: payload }); },
    operationAuthorizeRustProjectLoad: function (payload, threadId) { return postJson("/api/operations/authorize-rust-project-load", { rootId: activeRootId, threadId: threadId, payload: payload }); },
    operationCustomExecute: function (patchPlanId, threadId) { return postJson("/api/operations/custom-execute", { rootId: activeRootId, threadId: threadId, id: patchPlanId }); },
    operationCustomVerify: function (receiptId, threadId) { return postJson("/api/operations/custom-verify", { rootId: activeRootId, threadId: threadId, id: receiptId, refresh: false }); },
    rescan: function (_rootId, callback) {
      var cancelled = false, source = null, terminal = false;
      function begin(request) { return postJson("/api/rescan", request).then(function (started) {
        if (cancelled) return;
        if (started.status === "confirmation_required") {
          var rows = started.preflight && started.preflight.forecast || [];
          var warnings = rows.filter(function (row) { return row.status === "DOWNGRADE"; }).map(function (row) { return row.language + ": " + row.currentTier + " -> " + row.forecastTier + "\n" + (row.blockedBy || []).join("\n") + "\nUnlock: " + (row.unlock || []).join(" | "); }).join("\n\n");
          var decision = global.prompt("Rescan would be WEAKER than the active root.\n\n" + warnings + "\n\nType proceed_weak, fix_tools_first, or abort.", "abort") || "abort";
          if (["proceed_weak", "fix_tools_first", "abort"].indexOf(decision) < 0) decision = "abort";
          return begin({ rootId: _rootId, decision: decision, decisionToken: started.preflight.decisionToken });
        }
        if (started.status === "fix_tools_first") { callback("error", { message: "Rescan stopped before scan work. Fix tools first: " + (started.unlock || []).join(" | ") }); return; }
        if (started.status === "aborted") { callback("error", { message: "Rescan aborted before scan work." }); return; }
        source = eventStream(started.eventUrl, ["started", "progress", "runtime_downgrade", "completed", "failed"], function (type, data) {
          if (terminal || cancelled) return;
          if (type === "progress") {
            var stage = [data.stage, data.event, data.line].filter(function (value) { return typeof value === "string" && value; }).join(" · ");
            setText("stale-text", "rescanning · " + (stage || "working"));
          } else if (type === "runtime_downgrade") {
            setText("stale-text", "runtime downgrade: " + (data.runtimeDowngrades || []).map(function (row) { return row.language + ":" + row.actualTier; }).join(", "));
          } else if (type === "completed") {
            terminal = true; source.close();
            getJson("/api/root").then(function (payload) {
              if (payload.root) { activeStaleness = payload.staleness || null; bindRootFacts(payload.root); callback("complete", { commit: payload.root.sourceCommit || "", stale: activeStaleness ? { ahead: activeStaleness.aheadCount, dirty: activeStaleness.dirtyCount } : { ahead: "?", dirty: "?" } }); }
              else callback("error", { message: "rescan completed without an active root" });
            });
          } else if (type === "failed") { terminal = true; source.close(); callback("error", { message: data.error || "rescan failed" }); }
        }, function () { if (!terminal && !cancelled) setText("stale-text", "rescan stream disconnected"); });
      }); }
      begin({ rootId: _rootId }).catch(function (error) { if (!cancelled) callback("error", { message: error && error.payload && error.payload.message ? error.payload.message : String(error) }); });
      return { cancel: function () { cancelled = true; if (source) source.close(); } };
    },
    chat: function (request, callback) {
      var cancelled = false, source = null, output = "", terminal = false;
      postJson("/api/chat", { backend: api.__activeBackend, message: request.message, selection: normalizeSelection(request.selection), threadId: request.threadId, rootId: activeRootId }).then(function (started) {
        if (cancelled) return;
        var turnCursor = Number(started.turnCursor);
        if (!Number.isInteger(turnCursor) || turnCursor < 0) throw new Error("chat response missing a valid turnCursor");
        source = eventStream(started.eventUrl, ["started", "revived", "output", "completed", "idle_timeout", "error"], function (type, data) {
          if (terminal || cancelled) return;
          if (type === "output" && typeof data.text === "string") output += data.text;
          else if (type === "completed") {
            terminal = true; source.close();
            callback("claims", { claims: claimsFor(output, Array.isArray(data.claims) ? data.claims : [], data.warrant, data), sequence: data.seq, turnCursor: turnCursor, output: output });
            var total = totalUsage(data.usage); if (total > 0) { var tokens = document.getElementById("chat-tokens"); if (tokens) tokens.hidden = false; callback("usage", { totalTokens: total }); }
            callback("done", {});
          } else if (type === "idle_timeout" || type === "error") { terminal = true; source.close(); callback("error", { message: data.error || type, retryable: type !== "idle_timeout" }); }
        }, function () { if (!terminal && !cancelled) callback("error", { message: "chat stream closed before completion", retryable: true }); }, { turnScoped: true, afterSeq: turnCursor });
      }).catch(function (error) { if (!cancelled) callback("error", { message: String(error), retryable: true }); });
      return { cancel: function () { cancelled = true; if (source) source.close(); } };
    },
    chatHistory: function (threadId, callback) {
      var cancelled = false, terminal = false, output = "", seenSequences = new Set();
      var url = "/api/chat/events?threadId=" + encodeURIComponent(threadId) + "&mode=history";
      var source = eventStream(url, ["started", "revived", "output", "completed", "idle_timeout", "error", "history_end"], function (type, data) {
        if (cancelled || terminal) return;
        var sequence = Number(data && data.seq);
        if (Number.isFinite(sequence) && type !== "history_end") {
          if (seenSequences.has(sequence)) return;
          seenSequences.add(sequence);
        }
        if (type === "output" && typeof data.text === "string") output += data.text;
        else if (type === "completed") {
          callback("history_claims", { claims: claimsFor(output, Array.isArray(data.claims) ? data.claims : [], data.warrant, data), sequence: data.seq, history: true });
          output = "";
        } else if (type === "history_end") { terminal = true; source.close(); callback("history_done", { throughSeq: data.throughSeq, replayedEvents: data.replayedEvents }); }
      }, function () { if (!terminal && !cancelled) callback("error", { message: "history stream closed before history_end", retryable: true }); });
      return { cancel: function () { cancelled = true; source.close(); } };
    }
  };
  if (adoptedHeader) global.AK_HDR = function (pack) { adoptedHeader(pack); if (boundRoot) setText("prov-files", honestFileHeader(boundRoot)); };
  global.AkashaApi = api;
  if (typeof document !== "undefined") document.addEventListener("DOMContentLoaded", function () {
    var tokens = document.getElementById("chat-tokens"); if (tokens) tokens.hidden = true;
    var fresh = document.getElementById("ct-new"); if (fresh) fresh.addEventListener("click", function () { if (tokens) tokens.hidden = true; });
    var canvas = document.getElementById("cc"); if (canvas) { canvas.textContent = "Loading verified render pack"; canvas.setAttribute("aria-label", "Akasha topology renderer loading"); }
    var files = document.getElementById("prov-files");
    if (files && typeof MutationObserver === "function") new MutationObserver(function () {
      if (!boundRoot) return;
      var honest = honestFileHeader(boundRoot);
      if (files.textContent !== honest) files.textContent = honest;
    }).observe(files, { childList: true, characterData: true, subtree: true });
    var threadList = document.getElementById("ct-list");
    if (threadList) threadList.addEventListener("click", function (event) {
      var row = event.target && event.target.closest ? event.target.closest(".ct-row") : null;
      if (!row) return;
      var threadId = row.getAttribute("data-thread");
      setTimeout(function () {
        var host = document.getElementById("chat-stream"); if (!host || !threadId) return;
        host.innerHTML = '<div class="cl-empty" data-history-label="true">loading history...</div>';
        api.chatHistory(threadId, function (kind, payload) {
          if (kind === "history_claims") {
            var loading = host.querySelector('[data-history-label="true"]'); if (loading) loading.remove();
            var group = document.createElement("div"); group.className = "cl-answer"; group.setAttribute("data-history", "true"); group.setAttribute("data-history-sequence", String(payload.sequence));
            var label = document.createElement("div"); label.className = "cl-empty"; label.textContent = "history"; group.appendChild(label);
            (payload.claims || []).forEach(function (claim) {
              var card = document.createElement("div"); var badge = claim.badge === "PROVEN" ? "cl-proven" : claim.badge === "TYPED_UNKNOWN" ? "cl-unknown" : "cl-inference";
              card.className = "claim " + badge; card.setAttribute("data-badge", claim.badge || "AGENT_INFERENCE");
              var badgeText = document.createElement("span"); badgeText.className = "cl-badge"; badgeText.textContent = claim.badge === "PROVEN" ? "proven" : claim.badge === "TYPED_UNKNOWN" ? "typed-unknown" : "agent inference"; card.appendChild(badgeText);
              var body = document.createElement("div"); body.className = "cl-body"; var text = document.createElement("div"); text.className = "cl-text"; text.textContent = claim.text || ""; body.appendChild(text);
              if (claim.reason) { var why = document.createElement("div"); why.className = "cl-reason"; why.textContent = claim.reason; body.appendChild(why); }
              if (claim.cite && claim.cite.file) { var cites = document.createElement("div"); cites.className = "cl-cites"; var cite = document.createElement("button"); cite.className = "cl-cite"; cite.type = "button"; cite.setAttribute("data-file", claim.cite.file); cite.title = claim.cite.file + ":" + claim.cite.line; cite.textContent = claim.cite.file.split(/[\\/]/).pop() + ":" + claim.cite.line; cites.appendChild(cite); body.appendChild(cites); }
              card.appendChild(body); group.appendChild(card);
            });
            host.appendChild(group);
          } else if (kind === "history_done" && !host.querySelector('[data-history="true"]')) host.innerHTML = '<div class="cl-empty">no history</div>';
          else if (kind === "error") host.innerHTML = '<div class="cl-empty">history unavailable</div>';
        });
      }, 0);
    });
    var chatStream = document.getElementById("chat-stream");
    if (chatStream && typeof MutationObserver === "function") {
      new MutationObserver(function () { quietReasonCards(chatStream); labelSourceRows(chatStream); }).observe(chatStream, { childList: true, subtree: true });
      quietReasonCards(chatStream); labelSourceRows(chatStream);
    }
  });
})(window);
