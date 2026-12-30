const object = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const list = (value) => Array.isArray(value) ? value : [];
const number = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
const measuredCount = (value) => typeof value === "number" && Number.isFinite(value) ? value : null;
const displayCount = (value) => measuredCount(value) ?? "not measured";
const ids = (value) => Array.from(new Set((Array.isArray(value) ? value : typeof value === "string" ? value.split(/\s+/) : []).map(String).filter(Boolean)));
const text = (value, fallback = "") => typeof value === "string" && value ? value : fallback;

export const PLAN_ROLES = Object.freeze({ MUST_CHANGE: "MUST CHANGE", DO_NOT_TOUCH: "PROTECTED", UNKNOWN: "UNKNOWN", ALREADY_COMPLIANT: "ALREADY COMPLIANT" });

function projectionFrom(payload, inheritedPaths = []) {
  const direct = object(payload.mosaicProjection);
  if (direct.schemaVersion === 'akasha.ui_plan_projection.v2') return direct;
  const responsePaths = list(object(object(payload.responseDiet).dictionaries).paths);
  const pathTable = responsePaths.length ? responsePaths : inheritedPaths;
  const roleIds = { MUST_CHANGE: ids(direct.mustNodeIds), DO_NOT_TOUCH: ids(direct.dntNodeIds), UNKNOWN: ids(direct.unknownNodeIds), ALREADY_COMPLIANT: ids(direct.alreadyCompliantNodeIds) };
  const affected = ids(direct.affectedFileIds).concat(ids(direct.affectedPaths));
  const candidateEvidence = [];
  for (const candidate of list(payload.candidates)) {
    const role = String(candidate.state || "");
    const resolvedPath = candidate.path || pathTable[number(candidate.pathRef)] || null;
    const id = String(candidate.nodeId || candidate.fileId || resolvedPath || candidate.candidateId || "");
    if (id && roleIds[role]) roleIds[role].push(id);
    if (resolvedPath) affected.push(resolvedPath);
    else if (id && candidate.textualEditRequired === true) affected.push(id);
    candidateEvidence.push({ nodeId: candidate.nodeId || candidate.fileId || candidate.candidateId || null, candidateId: candidate.candidateId || null, role: candidate.role || candidate.state || null, operationState: candidate.operationState || candidate.renameState || candidate.contractState || candidate.callMigrationState || null, semanticReason: candidate.reason || candidate.semanticReason || null, canonicalTarget: candidate.canonicalTarget || payload.target || null, alternateIdentity: candidate.positiveDntEvidence || candidate.alternateIdentity || null, evidenceReferences: list(candidate.evidenceReferences), sourceLocation: candidate.sourceLocation || null, path: resolvedPath });
  }
  for (const step of list(payload.customSteps)) {
    const preview = object(step.preview); const child = projectionFrom(preview, pathTable);
    for (const role of Object.keys(roleIds)) roleIds[role].push(...child.roles[role]);
    affected.push(...child.affectedFiles);
    candidateEvidence.push(...child.candidateEvidence);
  }
  for (const role of Object.keys(roleIds)) roleIds[role] = Array.from(new Set(roleIds[role]));
  return { schemaVersion: "akasha.ui_plan_projection.v1", planId: payload.planId || null, patchPlanId: payload.patchPlanId || null, roles: roleIds, affectedFiles: Array.from(new Set(affected)), candidateEvidence };
}

function lifecycle(eventType, payload) {
  if (eventType === "OPERATION_REFUSED" || object(payload.executionReadiness).state === "REFUSED") return /execute/.test(payload.command || "") ? "EXECUTION_FAILED" : "PREVIEW_REFUSED";
  if (eventType === "OPERATION_EXECUTION_STARTED" || eventType === "OPERATION_PREFLIGHT_COMPLETE" || eventType === "OPERATION_TRANSACTION_STARTED") return "EXECUTING";
  if (eventType === "OPERATION_VALIDATION_STARTED" || eventType === "OPERATION_VALIDATION_STEP" || eventType === "OPERATION_VERIFYING") return "VALIDATING";
  if (eventType === "OPERATION_VERIFIED") return payload.status === "ROLLED_BACK" ? "ROLLED_BACK" : "VERIFIED";
  if (eventType === "OPERATION_FAILED") return /execute/.test(payload.command || "") ? "EXECUTION_FAILED" : "PREVIEW_FAILED";
  if (eventType === "OPERATION_ROLLED_BACK") return "ROLLED_BACK";
  if (eventType === "OPERATION_NO_OP" || payload.aggregateStatus === "NO_OP_ALREADY_COMPLIANT" || (payload.textualEdits === 0 && number(payload.mustChange) === 0)) return "NO_OP_ALREADY_COMPLIANT";
  return object(payload.executionReadiness).state === "REFUSED" ? "PREVIEW_REFUSED" : "PREVIEW_READY";
}

export function normalizeSelectionTarget(selection) {
  const value = object(selection); const kind = text(value.kind).toLowerCase();
  if (kind === "file") return { status: "ACTIONABLE", target: { kind: "file", fileId: value.id, path: value.file || value.label, language: value.language || null } };
  if (kind === "symbol") return { status: "ACTIONABLE", target: { kind: "symbol", symbolId: value.id, canonicalSymbol: value.label, path: value.file || null, language: value.language || null } };
  return { status: "TARGET_NOT_STRUCTURALLY_ACTIONABLE", target: null };
}

export function normalizeOperationEvent(event, previous = null) {
  const payload = object(event.payload); const prior = object(previous); const closure = object(payload.semanticClosure); const aggregate = object(payload.aggregate); const readiness = object(payload.executionReadiness);
  const summary = payload.summary || prior.summary || null;
  const planCount = (key, legacy) => summary ? measuredCount(summary[key]) : measuredCount(legacy);
  const projection = payload.mosaicProjection || payload.candidates || payload.customSteps ? projectionFrom(payload) : prior.projection || projectionFrom({});
  const planId = payload.planId || event.planId || prior.planId || null, patchPlanId = payload.patchPlanId || event.patchPlanId || prior.patchPlanId || null, receiptId = payload.receiptId || event.receiptId || prior.receiptId || null;
  const custom = object(payload.customOperation); const steps = list(payload.customSteps).map((step) => { const preview = object(step.preview); const summary = object(preview.summary || preview.semanticClosure || step.candidateUniverseSummary); return { stepId: step.stepId || step.planId, displayName: step.displayName || step.stepId || step.planId, language: step.language || null, primitive: step.primitive || step.operation || null, target: object(preview.target).canonicalSymbol || object(preview.target).path || null, summary: preview.summary || null, candidateCount: measuredCount(summary.candidateCount), mustChange: measuredCount(summary.mustChange), doNotTouch: measuredCount(summary.doNotTouch), unknown: measuredCount(summary.unknown), readiness: object(preview.executionReadiness).state || "UNKNOWN", affectedFiles: list(preview.affectedFiles) }; });
  const commandKind = text(event.command || payload.command || prior.commandKind, "preview");
  // Execution receipts carry a broader semantic-closure membership summary.
  // Preserve the preview card's textual candidate partition unless a later
  // event explicitly supplies replacement card counts.
  const candidateCount = planCount("candidateCount", payload.candidateCount ?? aggregate.candidateCount ?? prior.candidateCount ?? closure.candidateCount);
  const mustChange = planCount("mustChange", payload.mustChange ?? aggregate.mustChange ?? prior.mustChange ?? closure.mustChange);
  const doNotTouch = planCount("doNotTouch", payload.doNotTouch ?? aggregate.doNotTouch ?? prior.doNotTouch ?? closure.doNotTouch);
  const unknown = planCount("unknown", payload.unknown ?? aggregate.unknown ?? prior.unknown ?? closure.unknown);
  const alreadyCompliant = planCount("alreadyCompliant", payload.alreadyCompliant ?? aggregate.alreadyCompliant ?? prior.alreadyCompliant);
  return {
    schemaVersion: "akasha.operation_card_view_model.v1", cardId: planId || patchPlanId || receiptId || prior.cardId || event.eventId,
    lifecycleState: lifecycle(event.type, { ...payload, command: event.command }), operation: payload.operation || prior.operation || (steps.length ? "CUSTOM OPERATION" : event.command), target: payload.target || prior.target || null,
    language: payload.language || prior.language || null, decisionSummary: object(payload.operationState).aggregate || payload.aggregateStatus || prior.decisionSummary || null,
    summary, candidateCount, mustChange, doNotTouch, unknown, alreadyCompliant, semanticNoText: planCount("semanticNoText", payload.semanticNoText ?? aggregate.semanticNoText ?? prior.semanticNoText),
    affectedFiles: list(payload.affectedFiles).length ? list(payload.affectedFiles) : prior.affectedFiles || [], rawRecipeCount: planCount("rawRecipes", payload.rawRecipeCount ?? aggregate.rawRecipes ?? prior.rawRecipeCount), pathActions: planCount("pathActions", payload.pathActions ?? aggregate.pathActions ?? prior.pathActions),
    semanticClosure: payload.semanticClosure || prior.semanticClosure || null, executionReadiness: payload.executionReadiness || prior.executionReadiness || null, validationPlan: payload.validationPlan || prior.validationPlan || null,
    planId, patchPlanId, receiptId, commandKind, customOperation: Object.keys(custom).length ? custom : prior.customOperation || null, steps: steps.length ? steps : prior.steps || [],
    refusalReasons: list(payload.refusalReasons).length ? list(payload.refusalReasons) : readiness.reason ? [readiness.reason] : prior.refusalReasons || [], receipt: ["OPERATION_VERIFIED", "OPERATION_ROLLED_BACK"].includes(event.type) ? payload : prior.receipt || null,
    projection, progress: [...list(prior.progress), ...(["OPERATION_EXECUTION_STARTED", "OPERATION_PREFLIGHT_COMPLETE", "OPERATION_TRANSACTION_STARTED", "OPERATION_VALIDATION_STARTED", "OPERATION_VALIDATION_STEP", "OPERATION_VERIFYING"].includes(event.type) ? [{ type: event.type, at: event.at, payload }] : [])].slice(-12),
    eventType: event.type, repositoryId: event.repositoryId, indexId: event.indexId, sessionId: event.sessionId, threadId: event.threadId,
    requestId: event.requestId || prior.requestId || event.eventId, lastSequence: event.sequence ?? prior.lastSequence ?? null,
  };
}

// Controller-owned state machine: lookups/replays cannot relabel frozen receipts.
export function createOperationEventStore() {
  const cards = new Map(), aliases = new Map(), seen = new Set(), sequences = new Map();
  const terminal = new Set(["VERIFIED", "ROLLED_BACK", "EXECUTION_FAILED", "PREVIEW_REFUSED", "PREVIEW_FAILED", "NO_OP_ALREADY_COMPLIANT", "STALE_PREVIEW"]);
  const keyFor = (event, id) => JSON.stringify([event.repositoryId, event.sessionId, event.threadId, id]);
  function receive(event) {
    if (!event?.eventId || !event.type?.startsWith("OPERATION_") || ["OPERATION_CAPABILITIES", "OPERATION_STREAM_DISCONNECTED"].includes(event.type)) return null;
    if (/^(?:verify|list-|explain-|get-|resolve-)/.test(event.command || "")) return null;
    const eventKey = keyFor(event, event.eventId);
    if (seen.has(eventKey)) return null;
    seen.add(eventKey);
    const streamKey = keyFor(event, "sequence");
    if (Number.isInteger(event.sequence)) {
      if (event.sequence <= (sequences.get(streamKey) || 0)) return null;
      sequences.set(streamKey, event.sequence);
    }
    const payload = object(event.payload), request = keyFor(event, event.requestId || event.eventId);
    const plan = payload.planId || payload.patchPlanId || event.planId || event.patchPlanId;
    const planKey = plan ? keyFor(event, plan) : null;
    // A new preview request is a new attempt even when deterministic plan IDs
    // repeat. Execute may only attach through that plan's existing preview.
    const preview = /^preview/.test(event.command || "");
    let key = aliases.get(request) || (!preview && planKey ? aliases.get(planKey) : null) || request;
    const previous = cards.get(key) || null;
    const next = normalizeOperationEvent(event, previous);
    if (previous) {
      if (terminal.has(previous.lifecycleState)) return null;
      if (previous.indexId !== event.indexId || previous.repositoryId !== event.repositoryId) return null;
      const allowed = {
        PREVIEW_PENDING: ["PREVIEW_READY", "PREVIEW_REFUSED", "PREVIEW_FAILED", "NO_OP_ALREADY_COMPLIANT"],
        PREVIEW_READY: ["EXECUTING"], EXECUTING: ["EXECUTING", "VALIDATING", "VERIFIED", "ROLLED_BACK", "EXECUTION_FAILED"],
        VALIDATING: ["VALIDATING", "VERIFIED", "ROLLED_BACK", "EXECUTION_FAILED"],
      };
      if (!(allowed[previous.lifecycleState] || []).includes(next.lifecycleState)) return null;
    } else if (!preview && !["EXECUTING", "VALIDATING", "VERIFIED", "ROLLED_BACK", "EXECUTION_FAILED"].includes(next.lifecycleState)) return null;
    next.cardId = previous?.cardId || event.requestId || event.eventId;
    cards.set(key, next); aliases.set(request, key); if (planKey) aliases.set(planKey, key);
    return next;
  }
  function stale() {
    for (const [key, value] of cards) if (!terminal.has(value.lifecycleState)) cards.set(key, { ...value, lifecycleState: "STALE_PREVIEW" });
    return [...cards.values()];
  }
  return { receive, stale, cards: () => [...cards.values()] };
}

export function reconcilePlanProjection(projection, currentIds) {
  const available = new Set(Array.from(currentIds || []).map(String)); const requested = [], matched = [], unmatched = [];
  if (projection.schemaVersion === 'akasha.ui_plan_projection.v2') {
    for (const row of list(projection.candidateProjections)) if (row.projectable) { requested.push(row.projectionKey); (available.has(row.symbolNodeId || row.fileNodeId) ? matched : unmatched).push(row.projectionKey); }
    return {schemaVersion:'akasha.ui_plan_projection_reconciliation.v2',...projection.reconciliation,
      matchedSymbolProjections:matched.filter(key=>projection.candidateProjections.find(r=>r.projectionKey===key)?.symbolNodeId).length,
      matchedFileProjections:matched.filter(key=>!projection.candidateProjections.find(r=>r.projectionKey===key)?.symbolNodeId).length,
      projectedIdsRequested:projection.reconciliation.requestedCandidateProjections,projectedIdsMatched:matched.length,
      projectedIdsUnmatched:unmatched.length,matchedIds:matched,unmatchedIds:unmatched,unexplainedUnmatched:unmatched.length};
  }
  for (const role of Object.keys(PLAN_ROLES)) for (const id of ids(object(projection.roles)[role])) { requested.push(id); (available.has(id) ? matched : unmatched).push(id); }
  return { schemaVersion: "akasha.ui_plan_projection_reconciliation.v1", projectedIdsRequested: requested.length, projectedIdsMatched: matched.length, projectedIdsUnmatched: unmatched.length, matchedIds: Array.from(new Set(matched)), unmatchedIds: Array.from(new Set(unmatched)) };
}

function el(tag, className, value) { const node = document.createElement(tag); if (className) node.className = className; if (value != null) node.textContent = String(value); return node; }
function targetLabel(target) { const value = object(target); return value.canonicalSymbol || value.path || value.name || "repository operation"; }

export function createOperationController({ api, renderer }) {
  const store = createOperationEventStore(); let active = null, rootId = null, lastSelection = "", stream = null;
  const host = () => document.getElementById("chat-stream");
  let composer = null, composerTarget = null;
  function selectionComposer(selection) {
    composerTarget = null;
    composer?.remove(); composer = null;
    if (normalizeSelectionTarget(selection).status !== "ACTIONABLE" || !host()) return;
    const box = el("details", "ak-operation-card ak-op-composer"); composer = box;
    box.append(el("summary", "ak-op-title", "Preview a structural operation"));
    const path = selection.file || selection.label;
    box.append(el("p", "ak-op-target", path));
    const symbolLabel = el("label", "ak-op-field", "Symbol name (blank = file Move)");
    const symbol = el("input", "ak-op-input"); symbol.setAttribute("aria-label", "Operation symbol name"); symbolLabel.append(symbol);
    const resolve = el("button", "ak-op-action", "Resolve target"); resolve.type = "button";
    const status = el("p", "ak-op-facts", "Resolve the selected file or a symbol before previewing."); status.setAttribute("role", "status");
    const operationLabel = el("label", "ak-op-field", "Operation");
    const operation = el("select", "ak-op-input"); operation.setAttribute("aria-label", "Structural operation");
    for (const name of ["RENAME_SYMBOL", "MOVE_SYMBOL_OR_FILE", "CHANGE_CONTRACT_OR_SIGNATURE", "API_CALL_PATTERN_MIGRATION"]) { const option=el("option", "", name.replaceAll("_", " ")); option.value=name; operation.append(option); }
    operationLabel.append(operation);
    const policyLabel = el("label", "ak-op-field", "Engineering policy JSON (newName, destination, delta, or migration)");
    const policy = el("textarea", "ak-op-input"); policy.rows=5; policy.value="{}"; policy.setAttribute("aria-label", "Operation engineering policy"); policyLabel.append(policy);
    const preview = el("button", "ak-op-action", "Preview only"); preview.type="button"; preview.disabled=true;
    const message = (error) => { status.textContent=error?.payload?.message || error?.message || "Operation request refused."; };
    let resolutionGeneration=0;
    async function acceptTarget(result,generation) {
      const capabilities=await api.operationTargetCapabilities(result.target,"browser");
      if(composer!==box||generation!==resolutionGeneration)return;
      composerTarget=result.target;status.textContent=`${result.targetRef} · ${result.language} · ${result.displayName}`;
      renderer.setOperationCapabilities(capabilities);
      if(result.kind==="FILE")operation.value="MOVE_SYMBOL_OR_FILE";
      preview.disabled=false;
    }
    resolve.addEventListener("click", async () => {
      const generation=++resolutionGeneration;
      resolve.disabled=true; preview.disabled=true; composerTarget=null;
      try {
        const target=symbol.value.trim()?{kind:"SYMBOL_QUERY",path,symbolName:symbol.value.trim()}:{kind:"FILE",path};
        const result=await api.operationResolveTarget(target,"browser");
        if(composer!==box||generation!==resolutionGeneration)return;
        if(result.status!=="TARGET_RESOLVED"){
          status.textContent=result.status;
          for(const choice of list(result.choices)){
            const pick=el("button","ak-op-action",`${choice.displayName} · ${choice.location?.path}:${choice.location?.line1Based}`);pick.type="button";
            pick.addEventListener("click",()=>{if(generation===resolutionGeneration)acceptTarget(choice,generation).catch(message);});status.append(pick);
          }
          return;
        }
        await acceptTarget(result,generation);
      } catch(error){if(composer===box)message(error);} finally {resolve.disabled=false;}
    });
    symbol.addEventListener("input",()=>{resolutionGeneration++;composerTarget=null;preview.disabled=true;status.textContent="Resolve the changed symbol before previewing.";});
    preview.addEventListener("click",async()=>{
      if(!composerTarget)return;preview.disabled=true;
      try {
        const value=JSON.parse(policy.value);
        const keys={RENAME_SYMBOL:["newName"],MOVE_SYMBOL_OR_FILE:["destination"],CHANGE_CONTRACT_OR_SIGNATURE:["delta"],API_CALL_PATTERN_MIGRATION:["migration"]}[operation.value];
        if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).some(key=>!keys.includes(key)))throw new Error("Supply only the engineering policy named above; target and plan authority are server-bound.");
        await api.operationPreview({...value,operation:operation.value,target:composerTarget},"browser");
        status.textContent="Preview returned. Review its evidence before explicit execution approval.";
      } catch(error){message(error);} finally {preview.disabled=!composerTarget;}
    });
    const custom=el("details","ak-op-custom-composer");custom.append(el("summary","ak-op-title","Repository Custom Operation"));
    const customNameLabel=el("label","ak-op-field","Saved Custom Operation name");
    const customName=el("input","ak-op-input");customName.setAttribute("aria-label","Custom Operation name");customNameLabel.append(customName);
    const parametersLabel=el("label","ak-op-field","Tagged parameter values JSON (public targetRefs only)");
    const parameters=el("textarea","ak-op-input");parameters.rows=5;parameters.value="{}";parameters.setAttribute("aria-label","Custom Operation parameters");parametersLabel.append(parameters);
    const customPreview=el("button","ak-op-action","Preview Custom Operation only");customPreview.type="button";
    const customStatus=el("p","ak-op-facts");customStatus.setAttribute("role","status");
    let permissionBox=null;
    async function previewFrozenCustom(frozen) {
      try {
        const result=await api.operationCustomPreview(frozen,"browser");
        permissionBox?.remove();permissionBox=null;
        customStatus.textContent="Preview returned. Review all steps before approving the exact aggregate plan.";
        return result;
      } catch(error) {
        const refusal=error?.payload;
        if(refusal?.code!=="RUST_PROJECT_LOAD_AUTHORIZATION_REQUIRED"||!refusal?.authorizationState?.currentRepositoryIdentity)throw error;
        permissionBox?.remove();permissionBox=el("section","ak-op-approval");
        permissionBox.dataset.permissionState="RUST_PROJECT_LOAD_AUTHORIZATION_REQUIRED";
        permissionBox.append(el("b","ak-op-title","RUST PROJECT LOAD AUTHORIZATION REQUIRED"),
          el("p","ak-op-facts",refusal.message),
          el("p","ak-op-warning","This preview loads the current Rust project. Build scripts and procedural macros may execute. Approval applies only to this exact state."));
        const authorize=el("button","ak-op-action","AUTHORIZE CURRENT STATE");authorize.type="button";
        const cancel=el("button","ak-op-action","CANCEL");cancel.type="button";
        const expected=refusal.authorizationState.currentRepositoryIdentity;
        const retry=JSON.parse(JSON.stringify({...frozen,retryOfRequestId:refusal.requestId}));
        authorize.addEventListener("click",async()=>{
          authorize.disabled=true;cancel.disabled=true;
          try {
            const receipt=await api.operationAuthorizeRustProjectLoad({expectedRepositoryIdentity:expected,consent:true},"browser");
            customStatus.textContent=`${receipt.status} · ${receipt.authorizationId} · no project load during authorization`;
            const permissionReceipt=el("p","ak-op-facts",customStatus.textContent);
            permissionReceipt.dataset.permissionReceipt=receipt.authorizationId;
            permissionReceipt.setAttribute("role","status");
            custom.append(permissionReceipt);
            await previewFrozenCustom(retry);
          }catch(cause){customStatus.textContent=cause?.payload?.message||cause?.message||"Authorization refused.";}
        });
        cancel.addEventListener("click",()=>{permissionBox?.remove();permissionBox=null;customStatus.textContent="Rust project loading not authorized. Preview remains blocked.";});
        permissionBox.append(authorize,cancel);custom.append(permissionBox);
        customStatus.textContent="Explicit current-state permission required; no Rust project load performed.";
      }
    }
    customPreview.addEventListener("click",async()=>{
      customPreview.disabled=true;
      try{
        if(!customName.value.trim())throw new Error("Supply a saved repository Custom Operation name.");
        const parameterValues=JSON.parse(parameters.value);
        if(!parameterValues||typeof parameterValues!=="object"||Array.isArray(parameterValues))throw new Error("Supply a tagged parameter object.");
        await previewFrozenCustom(JSON.parse(JSON.stringify({name:customName.value.trim(),parameterValues})));
      }catch(error){customStatus.textContent=error?.payload?.message||error?.message||"Custom Operation refused.";}
      finally{customPreview.disabled=false;}
    });
    custom.append(customNameLabel,parametersLabel,customPreview,customStatus);
    box.append(symbolLabel,resolve,status,operationLabel,policyLabel,preview,custom);host().prepend(box);
  }
  function legend(model) {
    let node = document.getElementById("ak-plan-legend");
    if (!node) { node = el("div", "ak-plan-legend"); node.id = "ak-plan-legend"; document.getElementById("legend")?.append(node); }
    node.hidden = !model; node.replaceChildren(); if (!model) return;
    node.append(el("b", "", "OPERATION PLAN"));
    for (const role of Object.keys(PLAN_ROLES)) node.append(el("span", `ak-plan-legend-role role-${role.toLowerCase().replaceAll("_", "-")}`, `${PLAN_ROLES[role]} · ${ids(model.projection.roles[role]).length}`));
  }
  function showOnMap(model, step = null) {
    const projection = step ? { ...model.projection, affectedFiles: step.affectedFiles, stepId: step.stepId, roles: model.projection.roles } : model.projection;
    const result = renderer.setPlanProjection(projection, model); model.reconciliation = result; active = model; legend(model);
    const focus = (step?.affectedFiles || projection.affectedFiles || [])[0] || Object.values(projection.roles).flat()[0]; if (focus && !result.reason) renderer.focusFile(focus);
    render(model);
  }
  function clearPlan() { active = null; renderer.clearPlanProjection(); legend(null); }
  function count(label, value, role) { const n = el("span", `ak-op-count role-${role}`); n.append(el("b", "", value ?? "not measured"), document.createTextNode(` ${label}`)); return n; }
  function render(model) {
    let card = document.querySelector(`[data-operation-card="${CSS.escape(model.cardId)}"]`);
    if (!card) { card = el("article", "cl-card ak-operation-card"); card.dataset.operationCard = model.cardId; card.tabIndex = 0; host()?.append(card); }
    card.dataset.lifecycle = model.lifecycleState; card.replaceChildren();
    const head = el("div", "ak-op-head"); head.append(el("span", "ak-op-status", model.lifecycleState.replaceAll("_", " ")), el("b", "ak-op-title", String(model.operation || "operation").replaceAll("_", " ")));
    const meta = el("div", "ak-op-target", targetLabel(model.target)); if (model.language) meta.append(el("span", "ak-chip", model.language));
    const counts = el("div", "ak-op-counts"); counts.append(count("MUST", model.mustChange, "must"), count("PROTECTED", model.doNotTouch, "dnt"), count("UNKNOWN", model.unknown, "unknown"), count("COMPLIANT", model.alreadyCompliant, "compliant"));
    card.append(head, meta, counts);
    if (model.decisionSummary) card.append(el("p", "ak-op-decision", model.decisionSummary.replaceAll("_", " ")));
    if (model.affectedFiles.length) card.append(el("p", "ak-op-facts", `${model.candidateCount} candidates · ${model.affectedFiles.length} affected files · ${model.rawRecipeCount} recipes · ${model.pathActions} path actions`));
    if (model.reconciliation?.projectedIdsUnmatched) card.append(el("p", "ak-op-warning", `${model.reconciliation.projectedIdsUnmatched} projection IDs are not present in this index; backend counts remain authoritative.`));
    if (model.reconciliation?.reason === 'CURRENT_RENDER_PACK_IDENTITY_MISMATCH') card.append(el('p','ak-op-warning','This plan belongs to a different render pack. Refresh the map before displaying it.'));
    if (model.projection.reconciliation?.explicitlyNonprojectable) card.append(el('p','ak-op-warning',`${model.projection.reconciliation.explicitlyNonprojectable} candidates are explicitly not projectable in the current pack; backend counts remain authoritative.`));
    if (model.refusalReasons.length) card.append(el("p", "ak-op-refusal", `Execution refused · ${model.refusalReasons.join(" · ").replaceAll("_", " ")}`));
    if (model.steps.length) { const steps = el("div", "ak-op-steps"); for (const step of model.steps) { const row = el("details", "ak-op-step"); const summary = el("summary", "", `${step.displayName} · ${step.language || "?"} · ${String(step.primitive || "step").replaceAll("_", " ")}`); const body = el("div", "ak-op-step-body", `${step.candidateCount} candidates · ${step.mustChange} MUST · ${step.doNotTouch} protected · ${step.unknown} unknown · ${step.readiness}`); const focus = el("button", "ak-op-action", "focus step"); focus.type = "button"; focus.addEventListener("click", () => showOnMap(model, step)); body.append(focus); row.append(summary, body); steps.append(row); } card.append(steps); }
    if (model.progress.length && ["EXECUTING", "VALIDATING"].includes(model.lifecycleState)) { const progress = el("ol", "ak-op-progress"); for (const row of model.progress.slice(-5)) progress.append(el("li", "", row.type.replace("OPERATION_", "").replaceAll("_", " "))); card.append(progress); }
    if (model.receipt) { const receipt = object(model.receipt), validation = object(receipt.validationResult || receipt.validation); card.append(el("p", "ak-op-receipt", `${receipt.status || "UNKNOWN"} · ${displayCount(receipt.executedObligations)} obligations · ${Array.isArray(receipt.filesModified) ? receipt.filesModified.length : "not measured"} modified · protected ${displayCount(receipt.protectedMutations)} · out-of-scope ${displayCount(receipt.outOfScopeMutations)} · validation ${validation.status || "UNKNOWN"}`)); }
    const actions = el("div", "ak-op-actions"); const mapButton = el("button", "ak-op-action", model.unknown && model.lifecycleState === "PREVIEW_REFUSED" ? "SHOW UNKNOWNS ON MAP" : "SHOW ON MAP"); mapButton.type = "button"; mapButton.addEventListener("click", () => showOnMap(model)); actions.append(mapButton);
    const ready = object(model.executionReadiness).state === "READY" && model.lifecycleState === "PREVIEW_READY" && model.mustChange > 0;
    if (ready) { const execute = el("button", "ak-op-action ak-op-execute", "EXECUTE"); execute.type = "button"; execute.setAttribute("aria-label", `Execute ${model.operation}`); execute.addEventListener("click", () => {
      if(actions.querySelector("[data-approval-for]"))return;
      const planId=model.patchPlanId||model.planId;
      const approval=el("div","ak-op-approval");approval.dataset.approvalFor=planId;
      approval.append(el("p","",`Approve execution of ${planId}? This writes the previewed changes and runs validation.`));
      const confirm=el("button","ak-op-action ak-op-execute","Approve exact plan");confirm.type="button";
      const cancel=el("button","ak-op-action","Cancel");cancel.type="button";cancel.addEventListener("click",()=>approval.remove());
      confirm.addEventListener("click",async()=>{
        confirm.disabled=true;execute.disabled=true;
        try {
          if (model.commandKind.includes("custom") || model.customOperation || model.steps.length) await api.operationCustomExecute(model.patchPlanId, model.threadId);
          else if (model.patchPlanId || model.commandKind.includes("patch")) await api.operationExecutePatch(model.patchPlanId, model.threadId);
          else await api.operationExecute(model.planId, model.threadId);
        } catch(error){approval.append(el("p","ak-op-warning",error?.payload?.message||"Execution request refused. Refresh the plan before retrying."));execute.disabled=false;}
      });
      approval.append(confirm,cancel);actions.append(approval);
    }); actions.append(execute); }
    if (model.receipt && navigator.clipboard) { const copy = el("button", "ak-op-action", "COPY RECEIPT JSON"); copy.type = "button"; copy.addEventListener("click", () => navigator.clipboard.writeText(JSON.stringify(model.receipt, null, 2))); actions.append(copy); }
    const clear = el("button", "ak-op-action", "CLEAR PLAN"); clear.type = "button"; clear.addEventListener("click", clearPlan); actions.append(clear); card.append(actions);
  }
  function receive(type, event) {
    if(type==="OPERATION_INDEX_REFRESHED"){
      clearPlan();lastSelection="";selectionComposer(null);
      if(event.payload?.status==="READY"&&event.payload.rootId){
        api.getRoots().then(()=>api.getRoot(event.payload.rootId)).catch(()=>host()?.append(el("p","ak-op-warning","The operation receipt is retained; map refresh failed. Reload the current index.")));
      }else host()?.append(el("p","ak-op-warning","The operation receipt is retained; this map is stale. Refresh the index before another operation."));
      return;
    }
    // Capability broadcasts feed the selection drawer, not the operation-card
    // lifecycle. Rendering them as plans creates a misleading second zero-count
    // card beside the real preview.
    if (!type.startsWith("OPERATION_") || type === "OPERATION_STREAM_DISCONNECTED" || type === "OPERATION_CAPABILITIES") return;
    const model = store.receive(event); if (!model) return; render(model);
    if(type==="OPERATION_VERIFIED")clearPlan();
    if (type === "OPERATION_PREVIEW" || type === "OPERATION_NO_OP") showOnMap(model);
  }
  function selectionTick() {
    const selection = window.AK_MAP?.selection?.(); const normalized = normalizeSelectionTarget(selection); const key = JSON.stringify(normalized);
    if (key === lastSelection) return; lastSelection = key;
    renderer.syncSelection?.(selection);
    selectionComposer(selection);
    if (normalized.status !== "ACTIONABLE") { renderer.setOperationCapabilities({ status: normalized.status, target: null, capabilities: null }); return; }
    api.operationCapabilities(selection, "browser").then((result) => { if(lastSelection===key)renderer.setOperationCapabilities(result); }).catch((error) => { if(lastSelection===key)renderer.setOperationCapabilities({ status: "BLOCKED", message: String(error) }); });
  }
  stream = api.operationEvents(null, receive); const timer = setInterval(selectionTick, 500);
  window.addEventListener("akasha:root-bound", (event) => { const next = event.detail?.rootId || null; if (rootId && rootId !== next) { clearPlan(); store.stale().forEach(render); lastSelection=""; selectionComposer(null); } rootId = next; });
  return { receive, showOnMap, clearPlan, activePlan: () => active, cards: store.cards, dispose: () => { clearInterval(timer); stream?.cancel?.(); } };
}
