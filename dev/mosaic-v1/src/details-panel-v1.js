const WILD_TIERS = new Set(["scip_rust", "scip_typescript", "scip_python", "python_ast"]);

const object = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const text = (value) => typeof value === "string" ? value : "";
const number = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
const list = (value) => Array.isArray(value) ? value : [];
const pathOf = (row) => text(row?.repo_relative_path) || text(row?.file) || text(row?.file_id);
const edgeWeight = (row) => number(row?.call_count);
const fmt = (value) => number(value).toLocaleString("en-US");

function distinctDegreeMaps(files, edges) {
  const incoming = new Map(files.map((row) => [text(row.file_id || row.id), new Set()]));
  const outgoing = new Map(files.map((row) => [text(row.file_id || row.id), new Set()]));
  for (const edge of edges) {
    const from = text(edge.from_file_id);
    const to = text(edge.to_file_id);
    if (!from || !to || from === to || !incoming.has(to) || !outgoing.has(from)) continue;
    incoming.get(to).add(from);
    outgoing.get(from).add(to);
  }
  return { incoming, outgoing };
}

/**
 * A current degree is accepted only when the carried values byte-agree with the
 * current builder's distinct-counterpart contract. This deliberately rejects
 * legacy packs whose baked zeroes coexist with cross-file CALLS rows.
 */
export function validateDegreeAccounting(pack) {
  const files = list(pack?.files);
  const edges = list(pack?.callsEdges);
  if (!pack?.sectionPresence?.["file-tiles"] || !pack?.sectionPresence?.["calls-edges"])
    return { available: false, accounting: null, mismatches: [], reason: "required pack sections are absent" };
  const { incoming, outgoing } = distinctDegreeMaps(files, edges);
  const mismatches = [];
  for (const file of files) {
    const id = text(file.file_id || file.id);
    const carriedIn = Number(file.incoming_degree);
    const carriedOut = Number(file.outgoing_degree);
    const expectedIn = incoming.get(id)?.size ?? 0;
    const expectedOut = outgoing.get(id)?.size ?? 0;
    if (!Number.isFinite(carriedIn) || !Number.isFinite(carriedOut) || carriedIn !== expectedIn || carriedOut !== expectedOut)
      mismatches.push({ file_id: id, carried_in: carriedIn, expected_in: expectedIn, carried_out: carriedOut, expected_out: expectedOut });
  }
  const hasPositiveWitness = files.some((file) => number(file.incoming_degree) > 0 || number(file.outgoing_degree) > 0);
  if (!hasPositiveWitness)
    return { available: false, accounting: null, mismatches: [], reason: "pack has no positive degree witness and no explicit degreeAccounting marker" };
  return mismatches.length
    ? { available: false, accounting: null, mismatches, reason: "pack degrees do not match distinct counterpart CALLS rows" }
    : { available: true, accounting: "distinct_counterpart_files", mismatches: [], reason: "validated against current CALLS rows" };
}

function rootTierChips(rootFacts) {
  return list(rootFacts?.languages)
    .map((row) => {
      const language = text(row.language);
      const carried = text(row.evidenceTier || row.tier);
      return { language, tier: language === "python" && carried === "ast" ? "python_ast" : carried };
    })
    .filter((row) => WILD_TIERS.has(row.tier));
}

function edgeTierChips(edge) {
  const tiers = Object.entries(object(edge?.tiers))
    .filter(([tier, count]) => WILD_TIERS.has(tier) && number(count) > 0)
    .map(([tier, count]) => ({ tier, count: number(count) }));
  if (!tiers.length && WILD_TIERS.has(text(edge?.dominant_tier))) tiers.push({ tier: text(edge.dominant_tier), count: edgeWeight(edge) });
  return tiers;
}

function abstentionFileId(row) {
  return text(row?.file_id) || text(row?.fileId);
}

function plainFamily(family, count) {
  const n = fmt(count);
  const sites = number(count) === 1 ? "site" : "sites";
  const labels = {
    LEAVES_REPO: `${n} ${sites} ${number(count) === 1 ? "leads" : "lead"} outside this repo`,
    NOT_FIRST_PARTY: `${n} ${sites} ${number(count) === 1 ? "targets" : "target"} non-first-party code`,
    IRREDUCIBLY_DYNAMIC: `${n} ${sites} ${number(count) === 1 ? "uses" : "use"} dynamic dispatch the scan could not resolve`,
    CALLER_UNNAMEABLE: `${n} ${sites} ${number(count) === 1 ? "has" : "have"} no stable caller identity`,
  };
  return labels[family] || `${n} unresolved sites in ${String(family || "other").toLowerCase().replaceAll("_", " ")}`;
}

function fileModel(pack, rootFacts, file) {
  const id = text(file.file_id || file.id);
  const incident = list(pack.callsEdges).filter((edge) => text(edge.from_file_id) === id || text(edge.to_file_id) === id);
  const abstentions = list(pack.callsAbstentions).filter((row) => abstentionFileId(row) === id);
  const district = pack.sectionPresence?.districts
    ? list(pack.districts).find((row) => list(row.source_file_ids).includes(id))
    : null;
  const degree = pack.degreeAccounting || validateDegreeAccounting(pack);
  const degreeSentence = degree.available
    ? `called by ${fmt(file.incoming_degree)} files, calls ${fmt(file.outgoing_degree)}`
    : "degree unavailable on this pack version";
  const topEdges = incident.slice().sort((a, b) => edgeWeight(b) - edgeWeight(a) || text(a.edge_id).localeCompare(text(b.edge_id))).slice(0, 3).map((edge) => {
    const outbound = text(edge.from_file_id) === id;
    const counterpartId = outbound ? text(edge.to_file_id) : text(edge.from_file_id);
    const counterpart = list(pack.files).find((row) => text(row.file_id || row.id) === counterpartId);
    const pair = list(edge.sample_symbol_pairs)[0];
    return {
      direction: outbound ? "calls" : "called by",
      counterpart: pathOf(counterpart) || counterpartId,
      weight: edgeWeight(edge),
      pair: pair ? `${text(pair.callerName)} → ${text(pair.calleeName)}` : "",
      tier: text(pair?.tier),
    };
  });
  const fileRays = list(pack.rays).filter((row) => text(row.from_file_id) === id);
  const rayShelfAvailable = Boolean(pack.sectionPresence?.["data-rays"] && number(pack.summary?.data_ray_count) > 0);
  const rayGroups = [...new Set(fileRays.map((row) => text(row.source_adapter_id) || "adapter-unspecified"))].sort().map((adapter) => {
    const rows = fileRays.filter((row) => (text(row.source_adapter_id) || "adapter-unspecified") === adapter);
    return {
      adapter,
      count: rows.length,
      operations: [...new Set(rows.map((row) => text(row.operation_kind)).filter(Boolean))].sort(),
      bridgeTiers: [...new Set(rows.map((row) => text(row.bridge_tier || row.evidence_tier)).filter(Boolean))].sort(),
      objects: [...new Set(rows.map((row) => text(row.to_qualified_name || row.to_data_object_id)).filter(Boolean))].sort(),
    };
  });
  return {
    type: "file",
    title: pathOf(file),
    subtitle: "file",
    rootTiers: rootTierChips(rootFacts),
    deletionWarning: incident.length === 0,
    degreeSentence,
    degree: degree.available ? { available: true, incoming: number(file.incoming_degree), outgoing: number(file.outgoing_degree) } : { available: false },
    district: district ? text(district.path_prefix || district.label || district.district_id) : null,
    topEdges,
    abstentionSummary: abstentions.length ? {
      sites: abstentions.reduce((sum, row) => sum + number(row.count), 0),
      families: abstentions.map((row) => plainFamily(text(row.family), row.count)),
    } : null,
    dataAccess: rayShelfAvailable ? { rows: rayGroups, empty: rayGroups.length === 0 } : null,
  };
}

function abstentionModel(pack, rootFacts, row) {
  const fileId = abstentionFileId(row);
  const file = list(pack.files).find((item) => text(item.file_id || item.id) === fileId);
  const reasons = object(row.reasons);
  const samples = list(row.sample_sites || row.samples).slice(0, 3).map((sample) => ({
    line: Number.isFinite(Number(sample.line)) ? Number(sample.line) : null,
    calleeText: text(sample.calleeText || sample.callee_text) || "unresolved target",
    reason: text(sample.reason),
  }));
  return {
    type: "abstention",
    title: pathOf(file) || fileId || "unresolved call sites",
    subtitle: "typed abstention",
    rootTiers: rootTierChips(rootFacts),
    deletionWarning: true,
    totalCount: number(row.count),
    family: plainFamily(text(row.family), row.count),
    reasons: Object.entries(reasons).filter(([, count]) => number(count) > 0).map(([reason, count]) => ({ reason: reason.replaceAll("_", " "), count: number(count) })),
    samples,
  };
}

function callEdgeModel(pack, rootFacts, edge) {
  const from = list(pack.files).find((row) => text(row.file_id || row.id) === text(edge.from_file_id));
  const to = list(pack.files).find((row) => text(row.file_id || row.id) === text(edge.to_file_id));
  return {
    type: "calls_edge",
    title: `${pathOf(from) || text(edge.from_file_id)} → ${pathOf(to) || text(edge.to_file_id)}`,
    fromPath: pathOf(from) || text(edge.from_file_id),
    toPath: pathOf(to) || text(edge.to_file_id),
    subtitle: "call edge",
    rootTiers: rootTierChips(rootFacts),
    edgeTiers: edgeTierChips(edge),
    deletionWarning: false,
    callCount: edgeWeight(edge),
    symbolPairCount: number(edge.symbol_pair_count),
    samples: list(edge.sample_symbol_pairs).slice(0, 5).map((pair) => ({ caller: text(pair.callerName), callee: text(pair.calleeName), tier: text(pair.tier) })),
  };
}

function dataModel(pack, rootFacts, star) {
  const id = text(star.data_object_id || star.id);
  const rays = list(pack.rays).filter((row) => text(row.to_data_object_id) === id);
  const filesById = new Map(list(pack.files).map((row) => [text(row.file_id || row.id), row]));
  const touching = [...new Set(rays.map((row) => text(row.from_file_id)).filter(Boolean))].sort().map((fileId) => {
    const rows = rays.filter((row) => text(row.from_file_id) === fileId);
    return {
      path: pathOf(filesById.get(fileId)) || fileId,
      operations: [...new Set(rows.map((row) => text(row.operation_kind)).filter(Boolean))].sort(),
      adapters: [...new Set(rows.map((row) => text(row.source_adapter_id)).filter(Boolean))].sort(),
    };
  });
  const allAttributesAvailable = Boolean(pack.sectionPresence?.["data-attributes"] && number(pack.summary?.data_attribute_count) > 0);
  const attributes = allAttributesAvailable
    ? list(pack.attributes).filter((row) => text(row.data_object_id || row.parent_data_object_id) === id).map((row) => ({
      name: text(row.name || row.attribute_name),
      rawType: text(row.raw_type),
      nullable: row.nullable,
      primaryKey: row.primary_key,
    }))
    : null;
  return {
    type: "data",
    title: text(star.qualified_name || star.label || star.data_object_id),
    subtitle: text(star.kind || "data object").replaceAll("_", " "),
    rootTiers: rootTierChips(rootFacts),
    deletionWarning: false,
    acceptedRayCount: rays.length,
    touching,
    attributes,
  };
}

function operationEvidenceFor(id, context) {
  const plan = context?.plan?.projection || null, card = context?.plan?.card || null;
  if (!plan) return null;
  if (context?.plan?.reconciliation?.reason) return null;
  const resolvedRows = (context?.plan?.reconciliation?.resolvedFileRoles || []).filter((row) => String(row.fileId) === String(id));
  const roles = plan.roles || {};
  if (!resolvedRows.length) {
    for (const role of ["MUST_CHANGE", "DO_NOT_TOUCH", "UNKNOWN", "ALREADY_COMPLIANT"])
      if ((roles[role] || []).map(String).includes(String(id))) resolvedRows.push({ fileId: id, sourceId: id, role });
  }
  if (!resolvedRows.length) return null;
  const candidateRows = plan.schemaVersion === 'akasha.ui_plan_projection.v2'
    ? (plan.candidateProjections || []).filter(row => row.projectable && row.fileNodeId === id) : null;
  const participants = candidateRows ? candidateRows.map(row => {
    const evidence = (plan.candidateEvidence || []).find(e => e.candidateId === row.candidateId && (e.step?.stepIndex ?? e.step?.stepId ?? null) === (row.step?.stepIndex ?? row.step?.stepId ?? null)) || {};
    return {sourceId:row.candidateId,role:row.role,operationState:row.operationState,
      semanticReason:evidence.semanticReason || evidence.reason || null,
      alternateIdentity:evidence.alternateIdentity || evidence.positiveDntEvidence || null,
      evidenceReferences:evidence.evidenceReferences || [],affectedPath:row.path};
  }) : resolvedRows.map((resolved) => {
    const evidence = (plan.candidateEvidence || []).find((row) => String(row.nodeId) === String(resolved.sourceId) && row.role === resolved.role) || {};
    return {
      sourceId: resolved.sourceId,
      role: resolved.role,
      operationState: evidence.operationState || null,
      semanticReason: evidence.semanticReason || null,
      alternateIdentity: evidence.alternateIdentity || null,
      evidenceReferences: evidence.evidenceReferences || [],
      affectedPath: evidence.path || null,
    };
  });
  if (!participants.length) return null;
  const primary = participants[0];
  const step = (card?.steps || []).find((row) => (row.affectedFiles || []).includes(id)) || null;
  return { role: primary.role, participants, operation: card?.operation || null, lifecycleState: card?.lifecycleState || null, stepId: step?.stepId || null, language: step?.language || card?.language || null, primitive: step?.primitive || card?.operation || null, canonicalTarget: card?.target || null, recipeSummary: card?.rawRecipeCount ? `${card.rawRecipeCount} raw recipes in the authoritative plan` : null };
}

function withOperation(model, id, context) {
  if (!model) return null;
  return { ...model, operationEvidence: operationEvidenceFor(id, context), operationCapabilities: context?.capabilities || null };
}

export function buildDetailsModel(pack, rootFacts, selection, context = null) {
  const kind = text(selection?.kind);
  const id = text(selection?.id);
  if (kind === "calls_edge" || kind === "call_edge") {
    const edge = list(pack?.callsEdges).find((row) => text(row.edge_id) === id);
    return withOperation(edge ? callEdgeModel(pack, rootFacts, edge) : null, id, context);
  }
  if (kind.includes("abstention")) {
    const row = list(pack?.callsAbstentions).find((item) => text(item.id) === id);
    return withOperation(row ? abstentionModel(pack, rootFacts, row) : null, id, context);
  }
  if (kind === "data") {
    const star = list(pack?.data).find((row) => text(row.data_object_id || row.id) === id);
    return withOperation(star ? dataModel(pack, rootFacts, star) : null, id, context);
  }
  const file = list(pack?.files).find((row) => text(row.file_id || row.id) === id || pathOf(row) === text(selection?.label));
  return withOperation(file ? fileModel(pack, rootFacts, file) : null, id, context);
}

function node(tag, className, value) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value != null) element.textContent = String(value);
  return element;
}

function section(title, children, specific = true, variant = "evidence") {
  const host = node("section", `akdp-zone akdp-${variant} ak-details-section`);
  host.dataset.selectionSpecific = String(specific);
  host.append(node("p", "section-label ak-details-heading", title), ...children);
  return host;
}

function chips(rows, prefix = "") {
  const host = node("div", "chip-row ak-details-chips");
  for (const row of rows) {
    const label = row.language ? `${row.language} · ${row.tier}` : row.count != null ? `${row.tier} · ${fmt(row.count)}` : row.tier;
    const chip = node("span", "ak-chip ak-chip-muted", prefix ? `${prefix} · ${label}` : label);
    chip.dataset.tier = row.tier;
    host.append(chip);
  }
  return host;
}

function classificationChip(value, className = "") {
  return node("span", `ak-details-kind ${className}`.trim(), value);
}

function hero(value, copy, secondary = null) {
  const group = node("div", "akdp-hero-group");
  group.append(node("span", "akdp-hero", value), node("span", "akdp-hero-copy", copy));
  if (!secondary) return [group];
  const paired = node("div", "akdp-secondary-stat");
  paired.append(node("span", "akdp-count-badge", secondary.value), node("span", "akdp-secondary-label", secondary.label));
  return [group, paired];
}

function subhead(title, count = "") {
  const host = node("div", "akdp-subhead");
  host.append(node("span", "akdp-subhead-title", title));
  if (count) host.append(node("span", "akdp-subhead-count", count));
  return host;
}

function tierSwatch(tier) {
  if (!tier) return null;
  const swatch = node("i", "akdp-tier-swatch");
  swatch.dataset.tier = tier;
  swatch.setAttribute("aria-label", tier);
  return swatch;
}

function evidenceRow({ badge = "", primary = "", value = "", meta = "", tier = "", load = "", operations = [], stackRight = false }) {
  const row = node("div", "akdp-evidence-row");
  if (stackRight) row.classList.add("akdp-evidence-row-stack-right");
  if (badge) row.append(node("span", "akdp-data-badge", badge));
  else if (tier) row.append(tierSwatch(tier));
  else row.append(node("span", "akdp-data-badge", "·"));
  row.append(node("span", "akdp-row-primary", primary));
  if (value) row.append(node("span", "akdp-row-value", value));
  else if (operations.length) {
    row.classList.add("akdp-evidence-row-ops");
    const operationList = node("span", "akdp-row-load");
    operationList.setAttribute("aria-label", `operations: ${operations.join(", ")}`);
    for (const operation of operations) operationList.append(node("span", "akdp-operation", operation));
    row.append(operationList);
  } else if (load) row.append(node("span", "akdp-row-load", load));
  if (meta || tier) {
    const metaNode = node("span", "akdp-row-meta");
    if (meta) metaNode.append(document.createTextNode(meta));
    if (tier) {
      if (meta) metaNode.append(document.createTextNode(" · "));
      metaNode.append(document.createTextNode(tier));
    }
    row.append(metaNode);
  }
  return row;
}

function amber(value, className = "") {
  const band = node("div", `akdp-zone akdp-amber ${className}`.trim(), value);
  band.dataset.selectionSpecific = "true";
  return band;
}

function unavailable(title, value, detail = "") {
  const host = node("section", "akdp-zone akdp-unavailable");
  host.dataset.selectionSpecific = "true";
  host.append(node("p", "akdp-unavailable-title", title), node("p", "akdp-unavailable-value", value));
  if (detail) host.append(node("p", "akdp-unavailable-note", detail));
  return host;
}

function moveLegacyBindingsOut(panel) {
  const compatibility = document.getElementById("renderer-compat");
  if (!compatibility || panel.dataset.detailsV1Mounted === "true") return;
  for (const child of [...panel.children]) compatibility.append(child);
  panel.dataset.detailsV1Mounted = "true";
}

export function renderDetailsPanel(panel, model) {
  if (!panel || !model) return false;
  moveLegacyBindingsOut(panel);
  panel.replaceChildren();
  panel.classList.add("ak-details-panel-v1");
  panel.dataset.selectionType = model.type;

  const header = node("header", "akdp-header");
  const head = node("div", "panel-head");
  head.append(node("h3", "panel-title", "Details"));
  const close = node("button", "panel-close", "×");
  close.type = "button";
  close.setAttribute("aria-label", "Close details");
  close.addEventListener("click", () => panel.classList.remove("show"));
  head.append(close);

  const identity = node("div", "akdp-identity");
  if (model.type === "calls_edge") {
    identity.append(
      node("div", "akdp-edge-endpoint", model.fromPath),
      (() => { const d = node("div", "akdp-direction"); d.append(node("span", "akdp-direction-mark", "↘"), document.createTextNode("calls")); return d; })(),
      node("div", "akdp-edge-endpoint", model.toPath),
    );
  } else {
    const title = node("div", "pname ak-details-title", model.title);
    title.title = model.title;
    identity.append(title);
  }
  identity.append(classificationChip(model.subtitle));
  if (model.type === "file" && model.district) identity.append(classificationChip(`district · ${model.district}`, "akdp-district-chip"));
  if (model.rootTiers?.length) identity.append(chips(model.rootTiers));
  if (model.edgeTiers?.length) identity.append(chips(model.edgeTiers, "edge"));
  header.append(head, identity);

  const content = [];
  if (model.deletionWarning) content.push(amber("Before deletion, verify unresolved and outside-repo callers.", "ak-deletion-warning"));

  if (model.type === "file") {
    const claims = model.degree?.available
      ? hero(fmt(model.degree.incoming), "files call this one", { value: fmt(model.degree.outgoing), label: "outbound files" })
      : hero("N/A", model.degreeSentence);
    if (model.topEdges.length) {
      claims.push(subhead("heaviest proven relations", `top ${model.topEdges.length}`));
      for (const edge of model.topEdges) {
        claims.push(evidenceRow({ badge: edge.direction === "calls" ? "→" : "←", primary: edge.counterpart, value: fmt(edge.weight), meta: edge.pair, tier: edge.tier }));
      }
    }
    content.push(section("Coupling", claims));
    if (model.abstentionSummary) content.push(amber(`${fmt(model.abstentionSummary.sites)} typed abstention sites · ${model.abstentionSummary.families.join("; ")}`, "akdp-summary-band"));
    if (model.dataAccess) {
      if (model.dataAccess.empty) {
        content.push(unavailable("Data access", "no accepted data rays in this scan", "partial extraction does not prove no data access"));
      } else {
        const groups = [];
        for (const group of model.dataAccess.rows) {
          groups.push(evidenceRow({ badge: group.adapter, primary: group.objects.join(", ") || "object unavailable", value: `${fmt(group.count)} rays`, meta: `${group.operations.join(", ") || "operation unspecified"} · ${group.bridgeTiers.join(", ") || "bridge tier unspecified"}`, stackRight: true }));
        }
        content.push(section("Data access", groups));
      }
    }
  } else if (model.type === "abstention") {
    const familyCopy = model.family.replace(new RegExp(`^${String(model.totalCount).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+`), "");
    const rows = hero(fmt(model.totalCount), familyCopy);
    if (model.reasons.length) {
      rows.push(subhead("reason counts"));
      for (const reason of model.reasons) rows.push(evidenceRow({ badge: fmt(reason.count), primary: reason.reason }));
    }
    if (model.samples.length) {
      rows.push(subhead("sample unresolved sites", `${model.samples.length} shown`));
      for (const sample of model.samples) rows.push(evidenceRow({ badge: sample.line == null ? "unavailable" : sample.line, primary: sample.calleeText, meta: sample.reason ? sample.reason.replaceAll("_", " ") : "" }));
    }
    content.push(section("Unresolved call evidence", rows));
    content.push(amber("typed abstention — deliberate refusal, not missing data."));
  } else if (model.type === "calls_edge") {
    const rows = hero(fmt(model.callCount), "resolved call sites", { value: fmt(model.symbolPairCount), label: "symbol pairs" });
    if (model.samples.length) {
      rows.push(subhead("sampled proven pairs (bounded)", `${model.samples.length} shown`));
      for (const sample of model.samples) rows.push(evidenceRow({ tier: sample.tier, primary: `${sample.caller} → ${sample.callee}` }));
    }
    content.push(section("Call count", rows));
  } else if (model.type === "data") {
    const rows = hero(fmt(model.acceptedRayCount), "accepted data rays");
    if (model.touching.length) {
      rows.push(subhead("touching files", `${model.touching.length} files`));
      for (const file of model.touching) rows.push(evidenceRow({ badge: file.adapters.join(", ") || "adapter", primary: file.path, operations: file.operations.length ? file.operations : ["operation unspecified"] }));
    }
    content.push(section("Accepted rays", rows));
    if (model.attributes == null) {
      content.push(unavailable("Attributes", "attributes unavailable"));
    } else if (model.attributes.length) {
      const attrs = [];
      for (const attr of model.attributes) attrs.push(evidenceRow({ badge: attr.primaryKey === true ? "PK" : "field", primary: attr.name, value: attr.rawType || "type unavailable", meta: attr.nullable === true ? "nullable" : attr.nullable === false ? "required" : "nullability unavailable" }));
      content.push(section("Attributes", attrs));
    } else {
      content.push(unavailable("Attributes", "no carried attributes for this object in this scan"));
    }
  }

  if (model.operationEvidence) {
    const op = model.operationEvidence, rows = [];
    for (const member of op.participants || []) {
      rows.push(evidenceRow({ badge: member.role === "DO_NOT_TOUCH" ? "DNT" : member.role, primary: member.operationState || op.lifecycleState || "operation member", meta: [op.stepId, op.language, op.primitive].filter(Boolean).join(" · ") }));
      if (member.semanticReason) rows.push(evidenceRow({ badge: "why", primary: member.semanticReason }));
      if (member.alternateIdentity) rows.push(evidenceRow({ badge: "alternate", primary: typeof member.alternateIdentity === "string" ? member.alternateIdentity : JSON.stringify(member.alternateIdentity) }));
      if (member.affectedPath) rows.push(evidenceRow({ badge: "path", primary: member.affectedPath }));
      for (const ref of list(member.evidenceReferences).slice(0, 4)) rows.push(evidenceRow({ badge: "evidence", primary: typeof ref === "string" ? ref : text(ref.evidenceRefId || ref.path || ref.id) }));
    }
    const canonical = object(op.canonicalTarget); if (canonical.canonicalSymbol || canonical.path) rows.push(evidenceRow({ badge: "target", primary: canonical.canonicalSymbol || canonical.path, meta: canonical.path && canonical.canonicalSymbol ? canonical.path : "" }));
    if (op.recipeSummary) rows.push(evidenceRow({ badge: "recipe", primary: op.recipeSummary }));
    content.push(section("Operation evidence", rows, true, op.role === "UNKNOWN" ? "amber" : "evidence"));
  }
  if (model.operationCapabilities?.status === "ACTIONABLE") {
    const result = object(model.operationCapabilities.capabilities), matrix = object(result.matrix), language = text(model.operationCapabilities.language || result.language).toLowerCase();
    const lane = object(result.targetCapabilities || matrix[language]); const labels = { rename: "Rename", move: "Move", contract: "Change Contract", migrateCalls: "Migrate Calls" };
    const rows = Object.keys(labels).map((key) => evidenceRow({ badge: text(object(lane[key]).state, "UNSUPPORTED"), primary: labels[key], meta: text(object(lane[key]).reason) }));
    content.push(section("Operation capabilities", rows, true, "quiet"));
  } else if (model.operationCapabilities?.status === "TARGET_NOT_STRUCTURALLY_ACTIONABLE") {
    content.push(unavailable("Operation capabilities", "TARGET NOT STRUCTURALLY ACTIONABLE"));
  }

  const limits = node("details", "akdp-zone akdp-quiet akdp-disclosure ak-details-honesty");
  limits.append(
    node("summary", "", "partial extraction — absence is not proof of absence"),
    node("p", "", "This panel reports only facts carried by the active render pack. CALLS pairs and abstention sites are bounded samples, not source-span citations; adapter shelves appear only when their producing section exists."),
  );
  content.push(limits);
  const body = node("div", "akdp-body");
  body.append(...content);
  panel.append(header, body);
  panel.classList.add("show");

  const specificChars = [...panel.querySelectorAll('[data-selection-specific="true"]')].reduce((sum, item) => sum + (item.innerText || item.textContent || "").length, 0)
    + (model.title?.length || 0) + (model.subtitle?.length || 0)
    + (panel.querySelector(".ak-deletion-warning")?.innerText?.length || 0);
  const totalChars = (panel.innerText || panel.textContent || "").length;
  panel.dataset.selectionSpecificChars = String(specificChars);
  panel.dataset.totalTextChars = String(totalChars);
  panel.dataset.selectionSpecificRatio = totalChars ? (specificChars / totalChars).toFixed(3) : "1.000";
  return true;
}

export function panelTextForTest(model) {
  const common = "partial extraction — absence is not proof of absence";
  if (model.type === "file") return [model.title, model.degreeSentence, model.district, ...model.topEdges.map((edge) => `${edge.direction} ${edge.counterpart} ${edge.weight}`), model.dataAccess?.empty ? "no accepted data rays in this scan" : "", common].filter(Boolean).join("\n");
  if (model.type === "abstention") return [model.title, model.family, ...model.reasons.map((row) => `${row.count} ${row.reason}`), ...model.samples.map((row) => `${row.line} ${row.calleeText}`), common].join("\n");
  if (model.type === "calls_edge") return [model.title, `${model.callCount} proven calls`, ...model.samples.map((row) => `${row.caller} ${row.callee} ${row.tier}`), common].join("\n");
  return [model.title, `${model.acceptedRayCount} accepted data rays`, ...(model.attributes || []).map((row) => row.name), model.attributes == null ? "attributes unavailable" : "", common].filter(Boolean).join("\n");
}

export { WILD_TIERS };
