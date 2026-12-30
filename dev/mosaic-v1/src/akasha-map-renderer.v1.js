(function(){
var CURRENT_ENDPOINT="/api/current";
window.AK_LENS=window.AK_LENS||{kind:false,security:true,scalability:false,crud:true,attributes:false};
// ===== AK_TIER_MATERIALS — THE tier-styling authority (contract §2 + annex A1). =====
// Two-level ladder: tier -> precision class -> material. Plus the small data-ray ladder.
// ALL tier strings, dash ratios, and material decisions live HERE. Consumers use the
// helpers (classFor / materialFor / rayMaterialFor / threeLineMaterial / dashArrayFor)
// and never touch the tables directly. Unknown input at any level -> "unavailable" +
// a "[honesty] unknown tier" warn. Never invent a material.
window.AK_TIER_MATERIALS=(function(){
  var CLASSES={
    precise:         {swatch:"line",dash:null,   opacityMul:1,  label:"precise"},
    partial_precise: {swatch:"line",dash:"6 2",  opacityMul:1,  label:"partial-precise"},   // long-dash ~6:2; material only — weight stays SPACE
    syntax:          {swatch:"line",dash:"3 2",  opacityMul:.85,label:"parser-resolved"},   // a syntax parser resolved it; no compiler proof
    search_based:    {swatch:"line",dash:"1 2",  opacityMul:.7, label:"search-based"},      // fine dotted ~1:2
    unavailable:     {swatch:"symbol",symbol:"\u2205",noLine:true,label:"absent"},           // no line; consumers render their notch/gap treatment
    ai_guided_static:{swatch:"line",dash:"5 3 1 3",opacityMul:.45,color:"#6b7a8c",label:"AI-guided",specOnly:true} // ghost: LEGEND/SPEC ONLY — no consumer draws it, no mock row feeds it
  };
  var TIER_TO_CLASS={
    proven:"precise",partial:"partial_precise",syntax:"syntax",search:"search_based",
    scip_rust:"precise",rust_semantic_scip:"precise",rust_semantic_rust_analyzer:"precise",
    rust_semantic_partial:"partial_precise",
    lexical_only:"search_based",
    scip_python:"precise",python_ast:"syntax",ast:"syntax",
    scip_typescript:"precise",typescript_syntax:"syntax",
    absent:"unavailable" // declared absence is on-ladder (no warn); unknown strings still warn
  };
  // Data-ray ladder (separate small vocabulary). Aliases map legacy/adapter tier spellings in.
  var RAY_LADDER={accepted_static_parse:{dash:null,opacityMul:1},candidate_static:{dash:"1 2",opacityMul:.7},unknown:null /* gap-notch: no full line */};
  var RAY_ALIASES={accepted_static_sql:"accepted_static_parse",accepted_static_orm:"accepted_static_parse",accepted_static:"accepted_static_parse",accepted:"accepted_static_parse"};
  function warnUnknown(kind,v){console.warn("[honesty] unknown tier "+v+(kind?" ("+kind+")":""));}
  function classFor(tier){if(TIER_TO_CLASS.hasOwnProperty(tier))return TIER_TO_CLASS[tier];warnUnknown("tier",tier);return "unavailable";}
  function materialFor(cls){if(CLASSES.hasOwnProperty(cls))return CLASSES[cls];warnUnknown("class",cls);return CLASSES.unavailable;}
  function rayMaterialFor(evidenceTier){
    var t=RAY_ALIASES.hasOwnProperty(evidenceTier)?RAY_ALIASES[evidenceTier]:evidenceTier;
    if(RAY_LADDER.hasOwnProperty(t))return RAY_LADDER[t];
    warnUnknown("ray",evidenceTier);return RAY_LADDER.unknown;
  }
  function dashArrayFor(spec){return spec&&spec.dash?spec.dash.split(" ").map(Number):null;}
  // Single THREE material factory — the only place line materials are constructed from the ladder.
  function threeLineMaterial(spec,THREE,color,baseOpacity){
    if(!spec||spec.noLine)return null;
    var col=spec.color!=null?spec.color:color,op=baseOpacity*(spec.opacityMul!=null?spec.opacityMul:1);
    if(!spec.dash)return new THREE.LineBasicMaterial({color:col,transparent:true,opacity:op});
    var d=dashArrayFor(spec);
    return new THREE.LineDashedMaterial({color:col,dashSize:d[0],gapSize:d[1],transparent:true,opacity:op});
  }
  return {classFor:classFor,materialFor:materialFor,rayMaterialFor:rayMaterialFor,threeLineMaterial:threeLineMaterial,dashArrayFor:dashArrayFor,palette:{giltPrimary:0xd9af55,giltAccent:0xf4d98a,giltPeak:0xffdc88,giltDim:0x9c7327},
    // E9: import-kind seam signatures (separate small vocabulary, same authority): static continuous · reexport double-line · dynamic long-dash
    importSeamFor:function(kind){return ({static:{},reexport:{double:true},dynamic_static_target:{dash:"6 2"}})[kind]||{};},
    classNames:["precise","partial_precise","syntax","search_based","unavailable","ai_guided_static"]};
})();
var POLL_ENDPOINT="/api/current/poll";
var POLL_MS=5000;
var activeScene=null;
var lastLiveKey=null;
var livePollTimer=null;
function $(id){return document.getElementById(id==="cc"?id:"akv-"+id)||document.getElementById(id);}
function boot(){ if(location.protocol==="file:") return showFileProtocolBlocked(); if(!window.THREE) return setTimeout(boot,50); startLoad(); }
function fetchJson(path,optional){return fetch(path,{cache:"no-store"}).then(function(r){if(!r.ok) throw new Error(path+" "+r.status); return r.json();}).catch(function(e){if(optional)return null; throw e;});}
async function fetchJsonBody(path){
  var r=await fetch(path,{cache:"no-store"}),text=await r.text(),body=null;
  try{body=JSON.parse(text);}catch(e){throw new Error(path+" "+r.status+" "+String(text||"").slice(0,160));}
  if(!r.ok&&body&&typeof body==="object"){body.httpStatus=r.status;return body;}
  if(!r.ok)throw new Error(path+" "+r.status);
  return body;
}
function fetchText(path,optional){return fetch(path,{cache:"no-store"}).then(function(r){if(!r.ok) throw new Error(path+" "+r.status); return r.text();}).catch(function(e){if(optional)return ""; throw e;});}
function parseNdjson(text,path){return String(text||"").split(/\r?\n/).filter(Boolean).map(function(line,i){try{return JSON.parse(line);}catch(e){throw new Error("Invalid NDJSON in "+path+" line "+(i+1)+": "+e.message);}});}
function queryParam(name){return new URLSearchParams(location.search).get(name);}
function packDir(path){return new URL(".",path).href;}
function packRef(base,ref){return new URL(ref,base).href;}
function absoluteUrl(path){return new URL(path,location.origin).href;}
function cacheBust(path,key){var u=new URL(path,location.origin);u.searchParams.set("scan_run_id",key||String(Date.now()));return u.href;}
function shortSha(v){return v?String(v).slice(0,12):"-";}
function liveKey(env){return String(env&&env.scan_run_id||"")+"|"+String(env&&env.promoted_at||"");}
function initDiagnostics(packUrl){var d={mode:"loading",visual_ready:false,fallback_active:false,protocol:location.protocol,pack_url:packUrl,layer_urls:{},layer_statuses:{},layer_row_counts:{},errors:[],summary_counts:{},coverage_overlay_loaded:false,instructions_if_file_protocol:"Start the local server with `akasha ui` and open the URL it prints at startup"};window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__=d;return d;}
function showFileProtocolBlocked(){
  var msg="The code map cannot load from file://. Start the local server with `akasha ui` and open the URL it prints at startup";
  window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__={mode:"file_protocol_blocked",visual_ready:false,fallback_active:false,protocol:location.protocol,canonical_load_attempted:false,pack_url:null,layer_urls:{},layer_statuses:{},layer_row_counts:{},errors:[msg],summary_counts:{},coverage_overlay_loaded:false,instructions_if_file_protocol:msg};
  $("h-title").textContent="Akasha Globe blocked on file://";
  $("h-sub").textContent="Run `akasha ui` and open the URL it prints at startup. Do not open the HTML file directly.";
  $("banner").className="warn";$("banner").textContent=msg;
  $("hint").textContent="Start local server: cmd /c pnpm render:serve";
}
async function fetchJsonDiag(url,label,diag){try{var r=await fetch(url,{cache:"no-store"});diag.layer_statuses[label]={url:url,status:r.status,ok:r.ok};if(!r.ok)throw new Error(label+" "+url+" HTTP "+r.status);return await r.json();}catch(e){diag.layer_statuses[label]={url:url,status:null,ok:false,error:String(e&&e.message||e)};throw e;}}
async function fetchJsonOptionalDiag(url,label,diag){if(!url){diag.layer_statuses[label]={url:null,status:null,ok:false,optional:true,unavailable:true};return null;}try{var r=await fetch(url,{cache:"no-store"});diag.layer_statuses[label]={url:url,status:r.status,ok:r.ok,optional:true};if(!r.ok)return null;return await r.json();}catch(e){diag.layer_statuses[label]={url:url,status:null,ok:false,optional:true,error:String(e&&e.message||e)};return null;}}
async function fetchTextDiag(url,label,diag){try{var r=await fetch(url,{cache:"no-store"});diag.layer_statuses[label]={url:url,status:r.status,ok:r.ok};if(!r.ok)throw new Error(label+" "+url+" HTTP "+r.status);return await r.text();}catch(e){diag.layer_statuses[label]={url:url,status:null,ok:false,error:String(e&&e.message||e)};throw e;}}
function basename(ref){var parts=String(ref||"").split("/");return parts[parts.length-1]||ref||"—";}
function setEnvelope(env,mode,manifest){
  env=env||{};
  $("env-mode").textContent=mode||"-";
  $("env-repo").textContent=env.repo_id||"-";
  $("env-commit").textContent=shortSha(env.commit_sha);
  $("env-scan").textContent=env.scan_run_id||"-";
  $("env-generated").textContent=env.generated_at||"-";
  $("env-render").textContent=env.renderState||"-";
  $("env-complete").textContent="false";
  $("ak-render-label").textContent=mode||"-";
  if(typeof akSetProvRow==="function")akSetProvRow(env,null);
  document.title="Akasha Globe"+(env.repo_id?" - "+env.repo_id:"");
  if(manifest)$("state-detail").textContent=manifest;
}
/* ===== header-compress-v0: two thin rows + details panel ===== */
function akEsc(s){return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}
var AK_TIER_GLYPH={precise:"\u2713",syntax:"\u2248",search_based:"~",unavailable:"\u2717"};
var AK_TIER_TIERNAME={precise:"precise",syntax:"parser-resolved",search_based:"search-based",unavailable:"absent"};
var AK_TIER_SHORT={rust:"rust",typescript:"ts",python:"py",sql:"sql"};
function akShortSha7(s){s=String(s||"");return (s&&s!=="-")?s.slice(0,7):"-";}
function akShortDate(s){var m=String(s||"").match(/^(\d{4}-\d{2}-\d{2})/);return m?m[1]:(s?String(s):"-");}
function akUnmodeledTotal(pack){
  var cl=pack&&pack.coverageLedger,rows=(cl&&Array.isArray(cl.unmodeled))?cl.unmodeled:[];
  return rows.reduce(function(a,r){return a+((r&&r.kind==="family_total")?Number(r.count||0):0);},0);
}
function akSetProvRow(env,pack){
  var f=$("prov-files");if(!f)return;
  env=env||{};
  var s=(pack&&pack.summary)||{},n=s.file_tile_count||(pack&&pack.files&&pack.files.length)||0,inv=s.files_inventoried;
  if(pack)f.textContent=(n+" evidence tiles \u00b7 "+(inv!=null?inv:"UNAVAILABLE")+" indexed files");
  $("prov-repo").textContent=env.repo_id||"-";
  var full=env.commit_sha||"",c=$("prov-commit");
  c.textContent=full?akShortSha7(full):"-";
  c.title=full?("commit "+full+" \u00b7 click for full sha"):"commit unavailable";
  c.setAttribute("data-full",full);
  var g=$("prov-generated");
  g.textContent=akShortDate(env.generated_at);
  g.title="generated "+(env.generated_at||"-")+" \u00b7 scan "+(env.scan_run_id||"-")+" \u00b7 render "+(env.renderState||"-");
}
function akRenderTiers(tiers){
  var el=$("st-tiers");if(!el)return;
  var keys=tiers?Object.keys(tiers):[];
  if(!keys.length){el.innerHTML='<span style="opacity:.6">tiers unavailable</span>';return;}
  el.innerHTML=keys.map(function(k){
    var x=tiers[k]||{},cls=x.precisionClass||"unavailable";
    var title=k+" \u00b7 tier "+(x.tier||"unknown")+" \u00b7 "+(AK_TIER_TIERNAME[cls]||cls);
    return '<span class="ak-tier" title="'+akEsc(title)+'"><b>'+akEsc(AK_TIER_SHORT[k]||k)+'</b><i>'+(AK_TIER_GLYPH[cls]||"?")+'</i></span>';
  }).join(" ");
}
function akRenderDetails(p){
  var s=p.summary||{},cl=p.coverageLedger||{},prov=p.provenance||{};
  var e=$("dp-complete");
  if(e)e.innerHTML='<div class="dp-h">completeness</div>complete: <b>false</b> \u00b7 canPresentAsCompleteGraph: <b>false</b> \u00b7 required banner <b>'+akEsc((p.gate&&p.gate.requiredBanner)||"PARTIAL EXTRACTION")+'</b>. This view can never present as a complete graph.';
  var u=$("dp-unmodeled");
  if(u){
    var rows=Array.isArray(cl.unmodeled)?cl.unmodeled:[],total=akUnmodeledTotal(p);
    var items=rows.map(function(r){
      if(!r||!r.kind)return "";
      if(r.kind==="family_total")return '<div>'+akEsc(r.family)+' \u00b7 <b>'+Number(r.count||0).toLocaleString("en-US")+'</b> not modeled</div>';
      return '<div>not modeled: <b>'+akEsc(r.label||"")+'</b>'+(r.note?' \u2014 '+akEsc(r.note):'')+'</div>';
    }).join("");
    u.innerHTML='<div class="dp-h">coverage sufficiency \u00b7 '+akEsc(cl.sufficiency_status||"unknown")+'</div>'+items+
      '<div style="margin-top:3px;color:#b88c48">Unmodeled means this view abstains \u2014 not proof of absence. Total not modeled: <b>'+total.toLocaleString("en-US")+'</b>.</div>';
  }
  var t=$("dp-tiers");
  if(t){var ti=s.stack_tiers||{},ks=Object.keys(ti);
    t.innerHTML='<div class="dp-h">proof tier per language</div>'+(ks.length?ks.map(function(k){var x=ti[k]||{};
      return '<div>'+akEsc(k)+' \u00b7 tier <b>'+akEsc(x.tier||"unknown")+'</b> \u00b7 '+akEsc(AK_TIER_TIERNAME[x.precisionClass]||x.precisionClass||"unknown")+'</div>';}).join(""):'<div>no stack tiers declared</div>');}
  var d=$("dp-dirty");
  if(d){var dirty=String(prov.worktree_dirty)==="true";
    d.style.display=dirty?"block":"none";
    d.innerHTML=dirty?'<div class="dp-h">provenance</div>\u26a0 uncommitted at scan \u2014 the worktree had uncommitted changes when this run was scanned; they are not in this map.':"";}
}
function akRenderHeader(p){
  p=p||{};var s=p.summary||{},c=p.coverage||{},prov=p.provenance||{};
  akSetProvRow(p.envelope||{repo_id:s.repo_id,commit_sha:s.commit_sha,generated_at:s.generated_at,scan_run_id:s.scan_run_id},p);
  var complete=(c.canPresentAsCompleteGraph===true)||(s.canPresentAsCompleteGraph===true),sc=$("st-complete");
  if(sc){sc.textContent=complete?"check details":"partial map";
    sc.title="complete: false \u2014 canPresentAsCompleteGraph is false; this view can never present as a complete graph.";}
  akRenderTiers(window.AK_E1&&window.AK_E1.show===false?null:s.stack_tiers);
  var total=akUnmodeledTotal(p),un=$("st-unmodeled");
  if(un){un.textContent=total.toLocaleString("en-US")+" not modeled";
    un.title="live sum of coverage-ledger family_total rows \u2014 what this view abstains from modeling";}
  var d=$("st-dirty");
  if(d){var dirty=String(prov.worktree_dirty)==="true";
    d.style.display=dirty?"inline-flex":"none";
    d.innerHTML=dirty?'<span class="ak-hdot">\u00b7</span><span>\u26a0 uncommitted</span>':"";
    d.title=dirty?"worktree dirty at scan \u2014 uncommitted changes are not in this map":"";}
  akRenderDetails(p);
}
window.AK_HDR=akRenderHeader;window.akSetProvRow=akSetProvRow;
function akInitHeader(){
  var dp=$("details-panel");if(!dp)return;
  var env=$("envelope"),eh=$("dp-envelope");if(env&&eh&&env.parentNode!==eh)eh.appendChild(env);
  var cov=$("coverage-banner"),ch=$("dp-coverage-host");if(cov&&ch&&cov.parentNode!==ch)ch.appendChild(cov);
  var ban=$("banner"),drawer=$("legend-drawer");
  if(ban&&drawer&&ban.parentNode!==drawer)drawer.insertBefore(ban,drawer.querySelector("#hud"));
  var btn=$("details-btn");
  if(btn)btn.addEventListener("click",function(){
    var open=dp.hasAttribute("hidden");
    if(open)dp.removeAttribute("hidden");else dp.setAttribute("hidden","");
    btn.setAttribute("aria-expanded",open?"true":"false");
  });
  var c=$("prov-commit");
  if(c)c.addEventListener("click",function(){
    var full=c.getAttribute("data-full")||"";if(!full)return;
    var expanded=c.getAttribute("data-expanded")==="1";
    c.textContent=expanded?akShortSha7(full):full;
    c.setAttribute("data-expanded",expanded?"0":"1");
  });
  var panel=$("panel"),warn=$("sel-delete-warn");
  if(panel&&warn){
    var sync=function(){var on=panel.classList.contains("show");warn.style.display=on?"block":"none";warn.setAttribute("data-active",on?"true":"false");};
    new MutationObserver(sync).observe(panel,{attributes:true,attributeFilter:["class"]});
    sync();
  }
}
// Shell chrome is owned by mosaic-v1. The renderer keeps the original header code for
// provenance, but never mounts it into the live shell.
/* ===== layout-swap-v0 ===== */
function akInitLayout(){
  var strip=$("map-strip");if(!strip)return;
  var views=$("views"),proj=$("projection"),lens=$("lens-bar"),diag=$("left-diagnostics");
  if(views)$("ms-camera").appendChild(views);
  if(proj)$("ms-shape").insertBefore(proj,$("ms-info"));
  if(lens)$("ms-lens").appendChild(lens);
  if(diag&&$("hud-stack"))$("hud-stack").insertBefore(diag,$("legend-btn"));
  // the map-shape honesty line stays verbatim in #projection-label; the strip shows it on hover/focus,
  // and mirrors it into a title attribute so it is reachable without hover too.
  var lab=$("projection-label");
  if(lab){
    var mirror=function(){var s=$("ms-shape");if(s)s.setAttribute("title",lab.textContent||"");};
    mirror();new MutationObserver(mirror).observe(lab,{childList:true,characterData:true,subtree:true});
    var info=$("ms-info");
    if(info)info.addEventListener("click",function(){var s=$("ms-shape");s.setAttribute("data-open",s.getAttribute("data-open")==="true"?"false":"true");});
  }
  var vb=$("strip-variant");
  if(vb)vb.addEventListener("click",function(){
    var drawer=strip.classList.toggle("as-drawer");
    strip.classList.remove("closed");
    vb.textContent=drawer?"strip":"drawer";
  });
  // resizable chat column (map never below 55% of the shell)
  var rz=$("chat-resize");
  if(rz)rz.addEventListener("pointerdown",function(e){
    e.preventDefault();rz.setPointerCapture(e.pointerId);
    var move=function(ev){
      var w=Math.max(320,Math.min(ev.clientX,Math.round(innerWidth*0.45),520));
      document.documentElement.style.setProperty("--ak-chat-w",w+"px");
    };
    var up=function(){rz.removeEventListener("pointermove",move);rz.removeEventListener("pointerup",up);};
    rz.addEventListener("pointermove",move);rz.addEventListener("pointerup",up);
  });
  var narrow=function(){document.body.classList.toggle("narrow",innerWidth<1100);};
  narrow();addEventListener("resize",narrow);
  var ct=$("chat-toggle");
  if(ct)ct.addEventListener("click",function(){
    var on=document.body.classList.toggle("chat-open");
    ct.setAttribute("aria-expanded",on?"true":"false");
  });
}
// Shell layout is owned by mosaic-v1; only the renderer closure is mounted here.
function showState(kind,message,detail){
  var card=$("state-card");
  card.className="show"+(kind==="error"?" warn":"");
  $("state-title").textContent=kind==="absent_declared"?"Render-pack absent by design":kind==="error"?"Current error":kind;
  $("state-message").textContent=message;
  $("state-detail").textContent=detail||"";
}
function hideState(){var card=$("state-card");card.className="";$("state-message").textContent="";$("state-detail").textContent="";}
function teardownScene(){
  if(activeScene&&typeof activeScene.dispose==="function")activeScene.dispose();
  activeScene=null;
  var cc=$("cc");while(cc&&cc.firstChild)cc.removeChild(cc.firstChild);
  if($("panel"))$("panel").classList.remove("show");
}
function envelopeFromPack(pack){return pack&&pack.envelope?pack.envelope:{repo_id:null,scan_run_id:null,commit_sha:null,generated_at:null,renderState:pack&&pack.demo?"demo":"present",canPresentAsCompleteGraph:false};}
// Envelope honesty: the source chip derives from the PACK (summary.source_kind), never from a caller-supplied label.
function sourceKindLabel(pack){var sk=pack&&pack.summary&&pack.summary.source_kind;return sk==="demo_pack"?"DEMO PACK":sk==="live_scan"?"LIVE CURRENT":"SOURCE UNKNOWN";}
// Summary count equality (contract §5.8): a declared calls_edge_count must match actual calls_edges rows (0 when the family is absent).
function validateSummaryCounts(pack){var s=pack&&pack.summary||{};if(s.calls_edge_count!=null){var actual=(pack.callsEdges&&pack.callsEdges.length)||0;if(s.calls_edge_count!==actual)throw new Error("summary.calls_edge_count "+s.calls_edge_count+" does not match calls_edges row count "+actual);}}
// Calls-edge honesty checks (contract §1) — run for EVERY pack path in renderPack.
// E4: abstention aggregates — disposition literal "abstained" is ENFORCED (validation error);
// orphan fileIds and unknown families are SOFT (skip/reclass + warn at render, annex A3).
function validateCallsAbstentions(pack){
  var rows=pack&&pack.callsAbstentions;if(!rows||!rows.length)return;
  var bad=rows.filter(function(r){return !r||r.disposition!=="abstained";});
  if(bad.length)throw new Error("abstention aggregate disposition must be the literal 'abstained' ("+bad.length+" row(s) violate)");
}
function validateCallsEdges(pack){
  var rows=pack&&pack.callsEdges;if(!rows||!rows.length)return;
  var tileIds={};(pack.files||[]).forEach(function(f){tileIds[f.id]=1;});
  var errors=[];
  rows.forEach(function(r){
    if(r.render_kind!=="calls_edge")errors.push("invalid calls edge row kind: "+r.id);
    if(!tileIds[r.sourceId]||!tileIds[r.targetId])errors.push("calls edge endpoint missing tile: "+r.id);
    if(r.runtime_access_claimed!==false)errors.push("calls edge overclaim flag: "+r.id);
  });
  if(errors.length)throw new Error(errors.slice(0,6).join("; "));
}
// E5: coverage ledger — "complete" is NOT a legal sufficiency_status (hard validation error).
function validateCoverageLedger(pack){
  var cl=pack&&pack.coverageLedger;if(!cl)return;
  if(cl.sufficiency_status==="complete")throw new Error("coverageLedger.sufficiency_status 'complete' is not a legal claim — this view can never present as complete");
  if(cl.sufficiency_status!=null&&cl.sufficiency_status!=="partial"&&cl.sufficiency_status!=="unknown")throw new Error("coverageLedger.sufficiency_status must be 'partial' or 'unknown' (got '"+cl.sufficiency_status+"')");
}
// E9/E10: symbols + symbol edges + module edges honesty checks — run for EVERY pack path.
function validateSymbolFamilies(pack){
  var errors=[],s=pack&&pack.summary||{};
  var tileIds={};(pack.files||[]).forEach(function(f){tileIds[f.id]=1;});
  var symById={};
  (pack.symbols||[]).forEach(function(r){
    if(r.render_kind!=="symbol")errors.push("invalid symbol row kind: "+r.id);
    if(!tileIds[r.fileId])errors.push("symbol orphan file: "+r.id);
    symById[r.id]=r;
  });
  var pairSums={};
  (pack.symbolEdges||[]).forEach(function(e){
    if(e.render_kind!=="symbol_edge")errors.push("invalid symbol edge kind: "+e.id);
    if(e.runtime_access_claimed!==false)errors.push("symbol edge overclaim flag: "+e.id);
    var a=symById[e.fromSymbolId],b=symById[e.toSymbolId];
    if(!a||!b){errors.push("symbol edge endpoint missing: "+e.id);return;}
    if(a.fileId!==b.fileId){var k=a.fileId+">"+b.fileId;pairSums[k]=(pairSums[k]||0)+(e.callCount||0);}
  });
  // Cross-grain reconciliation (§1b): symbol-edge sums per file pair may never exceed the calls_edge
  // count for that pair. Applies ONLY when the calls family is declared — with callsEdges absent
  // (required-if-declared), there is nothing to reconcile against and dependent grains degrade cleanly. [E6 fix]
  var callsByPair={};(pack.callsEdges||[]).forEach(function(r){callsByPair[r.sourceId+">"+r.targetId]=(callsByPair[r.sourceId+">"+r.targetId]||0)+(r.callCount||0);});
  if((pack.callsEdges||[]).length)Object.keys(pairSums).forEach(function(k){var cap=callsByPair[k]||0;if(pairSums[k]>cap)errors.push("cross-grain contradiction: symbol-edge sum "+pairSums[k]+" exceeds calls_edge count "+cap+" for pair "+k);});
  (pack.edges||[]).forEach(function(e){
    if(e.render_kind&&e.render_kind!=="module_edge")errors.push("invalid module edge kind: "+e.id);
    if(!tileIds[e.sourceId]||!tileIds[e.targetId])errors.push("module edge endpoint missing tile: "+e.id);
  });
  // §5.8 count equality extends to all three families
  if(s.symbol_count!=null&&s.symbol_count!==((pack.symbols&&pack.symbols.length)||0))errors.push("summary.symbol_count "+s.symbol_count+" != rows "+((pack.symbols&&pack.symbols.length)||0));
  if(s.symbol_edge_count!=null&&s.symbol_edge_count!==((pack.symbolEdges&&pack.symbolEdges.length)||0))errors.push("summary.symbol_edge_count "+s.symbol_edge_count+" != rows "+((pack.symbolEdges&&pack.symbolEdges.length)||0));
  if(s.module_edge_count!=null&&s.module_edge_count!==((pack.edges&&pack.edges.length)||0))errors.push("summary.module_edge_count "+s.module_edge_count+" != rows "+((pack.edges&&pack.edges.length)||0));
  if(errors.length)throw new Error(errors.slice(0,6).join("; "));
}
// E6: the gate itself is validated on EVERY pack path — a tampered banner never renders.
function validateGate(pack){
  var g=pack&&pack.gate||{};
  if(g.requiredBanner!=="PARTIAL EXTRACTION")throw new Error("gate banner tamper: requiredBanner must be the literal 'PARTIAL EXTRACTION' (got '"+g.requiredBanner+"')");
  if(g.canPresentAsCompleteGraph!==false)throw new Error("gate tamper: canPresentAsCompleteGraph must be false");
}
function renderPack(pack,manifest,runtimeOptions){
  validateGate(pack);
  validateSummaryCounts(pack);
  validateCallsEdges(pack);
  validateCallsAbstentions(pack);
  validateCoverageLedger(pack);
  validateSymbolFamilies(pack);
  teardownScene();
  hideState();
  setEnvelope(envelopeFromPack(pack),sourceKindLabel(pack),manifest);
  activeScene=run(window.THREE,pack,runtimeOptions||{});
}
function renderCurrentError(current,reason){
  teardownScene();
  var env=current||{renderState:"error",canPresentAsCompleteGraph:false};
  setEnvelope(env,"error");
  $("h-title").textContent="Akasha Globe cannot render current";
  $("h-sub").textContent="No stale render-pack or demo data is shown.";
  $("banner").className="warn";$("banner").textContent="Current load failed. No fallback data is rendered.";
  showState("error","The promoted current could not be rendered.",reason||"Unknown current error.");
  window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__={mode:"current_error",visual_ready:false,fallback_active:false,protocol:location.protocol,pack_url:null,layer_urls:{},layer_statuses:{current:{url:CURRENT_ENDPOINT,ok:false}},layer_row_counts:{},errors:[reason||"current error"],summary_counts:{},coverage_overlay_loaded:false};
}
async function loadLiveCurrent(){
  var current;
  try{
    current=await fetchJsonBody(CURRENT_ENDPOINT);
  }catch(e){
    renderCurrentError({renderState:"error",canPresentAsCompleteGraph:false},CURRENT_ENDPOINT+" - "+String(e&&e.message||e));
    return;
  }
  lastLiveKey=liveKey(current);
  setEnvelope(current,"loading current");
  if(!current.ok){
    renderCurrentError(current,(current.currentPath||CURRENT_ENDPOINT)+" - "+(current.error&&current.error.reason||"current not renderable"));
    return;
  }
  if(current.renderState==="absent_declared"){
    teardownScene();
    $("h-title").textContent="Akasha Globe - "+(current.repo_id||"current");
    $("h-sub").textContent="This promoted run has no render-pack to draw.";
    $("banner").className="";
    $("banner").textContent="Current run is verified, but render-pack is absent by design.";
    showState("absent_declared","This run has verified structure, but no DATA render-pack yet. Render-pack is absent by design.","repo_id "+(current.repo_id||"-")+"; commit "+shortSha(current.commit_sha)+"; scan "+(current.scan_run_id||"-")+"; generated_at "+(current.generated_at||"-")+"; renderState "+current.renderState+"; canPresentAsCompleteGraph:false");
    window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__={mode:"absent_declared",visual_ready:false,fallback_active:false,protocol:location.protocol,pack_url:null,layer_urls:{},layer_statuses:{current:{url:CURRENT_ENDPOINT,ok:true}},layer_row_counts:{},errors:[],summary_counts:{},coverage_overlay_loaded:false};
    return;
  }
  if(current.renderState!=="present"||!current.manifestUrl){
    renderCurrentError(current,(current.currentPath||CURRENT_ENDPOINT)+" - manifestUrl missing for renderState "+current.renderState);
    return;
  }
  try{
    var pack=await loadRenderPack(current.manifestUrl,current.scan_run_id||current.promoted_at||"current");
    pack.envelope=current;
    renderPack(pack);
  }catch(e){
    renderCurrentError(current,current.manifestUrl+" - "+String(e&&e.message||e));
  }
}
async function pollCurrent(){
  try{
    var freshness=await fetchJsonBody(POLL_ENDPOINT);
    var nextKey=liveKey(freshness);
    if(nextKey!==lastLiveKey)await loadLiveCurrent();
  }catch(e){
    renderCurrentError({renderState:"error",canPresentAsCompleteGraph:false},POLL_ENDPOINT+" - "+String(e&&e.message||e));
  }
}
async function startLoad(){
  var demo=queryParam("demo")==="1",manifest=queryParam("manifest");
  if(demo){
    if(livePollTimer)clearInterval(livePollTimer);
    var demoPack=buildSyntheticPack("explicit ?demo=1");
    demoPack.demo=true;
    renderPack(demoPack);
    $("banner").className="warn";$("banner").textContent="Demo data. This does not represent a scanned repo.";
    return;
  }
  if(manifest){
    if(livePollTimer)clearInterval(livePollTimer);
    try{
      var manifestHref=absoluteUrl(manifest);
      var pack=await loadRenderPack(manifestHref,"override");
      pack.envelope={repo_id:"manifest override",scan_run_id:"-",commit_sha:"-",generated_at:"-",renderState:"present",canPresentAsCompleteGraph:false};
      renderPack(pack,manifestHref);
      $("banner").className="warn";$("banner").textContent="Manifest override active. This is not the promoted current pointer.";
    }catch(e){renderCurrentError({renderState:"error",canPresentAsCompleteGraph:false},"manifest override - "+String(e&&e.message||e));}
    return;
  }
  await loadLiveCurrent();
  livePollTimer=setInterval(pollCurrent,POLL_MS);
}
function edgeArray(sidecar){return Array.isArray(sidecar&&sidecar.edges)?sidecar.edges:[];}
function nodeArray(sidecar,graphIndex){if(Array.isArray(sidecar&&sidecar.nodes))return sidecar.nodes; if(graphIndex&&graphIndex.by_file_id)return Object.keys(graphIndex.by_file_id).map(function(k){return graphIndex.by_file_id[k];}); return [];}
function buildSyntheticPack(error){
  var files=[],edges=[]; for(var i=0;i<80;i++){files.push({id:"demo_"+i,ref:"demo/file_"+i+".ts",label:"file_"+i+".ts",incomingDegree:i%17,outgoingDegree:(i*3)%9,importance:(i%17)/17,x:Math.cos(i)*180,y:Math.sin(i*2)*140,z:0,isolation_reason:"fallback_demo"});}
  for(var j=0;j<120;j++)edges.push({id:"demo_edge_"+j,sourceId:"demo_"+(j%80),targetId:"demo_"+((j*7)%80),kind:"imports",resolutionReason:"synthetic fallback"});
  return {fallback:true,error:String(error&&error.message||error),files:files,edges:edges,externals:[],data:[],dataEdges:[],summary:{source_kind:"demo_pack",graph_node_count:files.length,graph_edge_count:edges.length,inventory_only_file_count:0,requiredBanner:"FALLBACK DEMO",canPresentAsCompleteGraph:false},absence:{missing_edge_does_not_mean:"fallback demo has no source-truth meaning"},gate:{requiredBanner:"FALLBACK DEMO",canPresentAsCompleteGraph:false,forbiddenClaims:["complete graph","safe edit","full blast radius","unused/no references"]},scip:null,delta:null};
}
function validateInputs(graphIndex,sidecar,layout,summary,absence){
  var errors=[],nodes=nodeArray(sidecar,graphIndex),edges=edgeArray(sidecar),layoutRows=Array.isArray(layout&&layout.nodes)?layout.nodes:[],layoutById={};
  layoutRows.forEach(function(n){layoutById[n.file_id]=n;});
  if(!nodes.length)errors.push("graph nodes missing");
  if(!edges.length)errors.push("graph edges missing");
  if(!summary.requiredBanner)errors.push("requiredBanner missing");
  if(summary.canPresentAsCompleteGraph===true)errors.push("canPresentAsCompleteGraph true without gate support");
  var nodeIds={}; nodes.forEach(function(n){nodeIds[n.file_id||n.id]=1;});
  nodes.forEach(function(n){var id=n.file_id||n.id;if(!layoutById[id])errors.push("layout node missing for "+id);});
  edges.forEach(function(e){if(!nodeIds[e.sourceId]||!nodeIds[e.targetId])errors.push("edge endpoint missing "+e.id);});
  if(summary.inventory_only_file_count>0 && nodes.length!==summary.graph_node_count)errors.push("inventory-only file count cannot be mixed into rendered nodes");
  if(!absence || absence.projection_not_source_of_truth!==true)errors.push("absence semantics missing projection_not_source_of_truth");
  if(errors.length)throw new Error(errors.slice(0,8).join("; "));
}
function adaptPack(graphIndex,sidecar,layout,summary,absence,scip,delta){
  validateInputs(graphIndex,sidecar,layout,summary,absence);
  var nodes=nodeArray(sidecar,graphIndex),edges=edgeArray(sidecar),layoutById={},incoming={},outgoing={},maxIn=1;
  layout.nodes.forEach(function(n){layoutById[n.file_id]=n;});
  edges.forEach(function(e){incoming[e.targetId]=(incoming[e.targetId]||0)+1;outgoing[e.sourceId]=(outgoing[e.sourceId]||0)+1;});
  Object.keys(incoming).forEach(function(k){maxIn=Math.max(maxIn,incoming[k]);});
  var files=nodes.map(function(n){
    var id=n.file_id||n.id,lay=layoutById[id],inc=lay.incoming_degree!=null?lay.incoming_degree:(incoming[id]||0),out=lay.outgoing_degree!=null?lay.outgoing_degree:(outgoing[id]||0);
    return {id:id,ref:n.repo_relative_path||n.ref,label:basename(n.repo_relative_path||n.ref),language:n.language,kind:n.kind,incomingDegree:inc,outgoingDegree:out,importance:inc/maxIn,x:lay.x*330,y:lay.y*330,z:Math.min(6,inc/maxIn*5),layout_role:lay.layout_role,isolation_reason:n.isolation_reason||lay.isolation_reason,selected_for_parse:n.selected_for_parse,parsed:n.parsed,skipped:n.skipped,failed:n.failed,warningFlags:{isolation_is_unused_proof:n.isolation_is_unused_proof,isolation_is_safe_delete_proof:n.isolation_is_safe_delete_proof}};
  });
  return {fallback:false,files:files,edges:edges,externals:[],data:[],dataEdges:[],summary:summary,absence:absence,gate:{requiredBanner:summary.requiredBanner,canPresentAsCompleteGraph:summary.canPresentAsCompleteGraph,forbiddenClaims:(graphIndex.forbiddenClaims||sidecar.forbiddenClaims||[])},provenance:sidecar.provenance||layout.provenance||{},scip:scip,delta:delta,layoutNodeCount:layout.nodes.length};
}
function validateRenderPack(top,l){
  var s=l.summary||{},c=l.coverage||{},errors=[];
  if(top.requiredBanner!=="PARTIAL EXTRACTION")errors.push("requiredBanner missing");
  if(top.canPresentAsCompleteGraph!==false)errors.push("canPresentAsCompleteGraph must be false");
  if(l.files.length!==s.file_tile_count)errors.push("file tile count mismatch");
  if(l.dataStars.length!==s.data_star_count)errors.push("database marker count mismatch");
  if(l.dataRays.length!==s.data_ray_count)errors.push("code-use line count mismatch");
  if(s.calls_edge_count!=null&&s.calls_edge_count!==((l.callsEdges&&l.callsEdges.length)||0))errors.push("calls edge count mismatch: summary declares "+s.calls_edge_count+", rows "+((l.callsEdges&&l.callsEdges.length)||0));
  if(l.callsEdges&&l.callsEdges.length){var tileIds2={};l.files.forEach(function(f){tileIds2[f.file_id]=1;});l.callsEdges.forEach(function(r){if(r.render_kind!=="calls_edge")errors.push("invalid calls edge row kind");if(!tileIds2[r.from_file_id]||!tileIds2[r.to_file_id])errors.push("calls edge endpoint missing tile "+r.edge_id);if(r.runtime_access_claimed!==false)errors.push("calls edge overclaim flag "+r.edge_id);});}
  if(l.callsAbstentions&&l.callsAbstentions.some(function(r){return !r||r.disposition!=="abstained";}))errors.push("abstention aggregate disposition must be 'abstained'");
  if(l.coverageLedger&&(l.coverageLedger.sufficiency_status==="complete"||(l.coverageLedger.sufficiency_status!=null&&l.coverageLedger.sufficiency_status!=="partial"&&l.coverageLedger.sufficiency_status!=="unknown")))errors.push("coverageLedger.sufficiency_status must be 'partial' or 'unknown' — 'complete' is not a legal claim");
  if(l.dataAttributes.some(function(r){return r.render_kind!=="data_attribute"||r.ray_eligible!==false;}))errors.push("DATA attribute peer-star/ray leak");
  if(l.dbInternal.some(function(r){return r.render_kind!=="db_internal_function"||r.ray_eligible!==false;}))errors.push("DB-internal peer-star/ray leak");
  var starIds={};l.dataStars.forEach(function(star){if(star.render_kind!=="data_star")errors.push("invalid database marker row"); if(star.not_unused_proof!==true)errors.push("database marker missing delete-warning flag"); starIds[star.data_object_id]=1;});
  l.dataRays.forEach(function(ray){if(ray.render_kind!=="data_ray")errors.push("invalid code-use line row"); if(ray.runtime_access_claimed!==false||ray.data_lineage_claimed!==false)errors.push("code-use line overclaim flag"); if(!starIds[ray.to_data_object_id])errors.push("code-use line target missing marker");});
  if(c.dark_star_meaning!=="no accepted bridge evidence under partial coverage")errors.push("dim marker meaning missing");
  if(errors.length)throw new Error(errors.slice(0,8).join("; "));
}
function placeDataStars(rows){
  return rows.map(function(r){var litState=r.dark_star_state==="lit_accepted_bridge";return {type:"data",id:r.data_object_id,qualified_name:r.qualified_name,object_kind:r.object_kind,label:r.label,schema_name:r.schema_name,accepted_ray_count:r.accepted_ray_count,has_accepted_bridge_evidence:r.has_accepted_bridge_evidence,no_bridge_evidence:r.no_bridge_evidence,dark_star_state:r.dark_star_state,not_unused_proof:r.not_unused_proof,attribute_count:r.attribute_count,claim_safety_note:r.claim_safety_note,x:0,y:0,z:0,importance:litState?1:.16,placementMode:"anchored-hover",anchorFileIds:[]};});
}
// The single CALLS-row producer for both pack loaders. The channel split (evidenceState /
// importanceState) is stamped here, so the boot invariant run sees it before any lazy build.
function adaptCallsEdgeRow(r){var callCount=r.call_count||0,symbolPairCount=r.symbol_pair_count||0;return {render_kind:r.render_kind,id:r.edge_id,sourceId:r.from_file_id,targetId:r.to_file_id,callCount:callCount,symbolPairCount:symbolPairCount,dominantTier:r.dominant_tier,tiers:r.tiers||{},samplePairs:r.sample_symbol_pairs||[],runtime_access_claimed:r.runtime_access_claimed,claim_safety_note:r.claim_safety_note,evidenceState:"present",importanceState:{callCount:callCount,symbolPairCount:symbolPairCount}};}
function adaptRenderPack(top,layers,base){
  var files=layers.files.map(function(r){var lay=r.layout||{},x=typeof lay.x==="number"?lay.x*330:0,y=typeof lay.y==="number"?lay.y*330:0,inc=r.incoming_degree||0,out=r.outgoing_degree||0;return {type:"file",id:r.file_id,ref:r.repo_relative_path,label:r.label||basename(r.repo_relative_path),incomingDegree:inc,outgoingDegree:out,importance:r.importance_score||0,x:x,y:y,z:Math.min(6,(r.importance_score||0)*5),layout_role:lay.layout_role,isolation_reason:r.isolation_reason,visual_role_hint:r.visual_role_hint,partial_extraction_warning:r.partial_extraction_warning,claim_safety_note:r.claim_safety_note,inventory_only:r.inventory_only};});
  var edges=layers.edges.map(function(e){return {id:e.edge_id,sourceId:e.from_file_id,targetId:e.to_file_id,kind:e.edge_kind,evidence_tier:e.evidence_tier,claim_safety_note:e.claim_safety_note};});
  var dataStars=placeDataStars(layers.dataStars),dataRays=layers.dataRays.map(function(r){return {id:r.ray_id,sourceId:r.from_file_id,targetDataId:r.to_data_object_id,from_file_ref:r.from_file_ref,from_reference_id:r.from_reference_id,to_qualified_name:r.to_qualified_name,bridge_id:r.bridge_id,bridge_kind:r.bridge_kind,operation_kind:r.operation_kind,evidence_tier:r.evidence_tier,evidence_grain:r.evidence_grain,access_layer:r.access_layer,runtime_access_claimed:r.runtime_access_claimed,data_lineage_claimed:r.data_lineage_claimed,claim_safety_note:r.claim_safety_note};});
  var callsEdges=(layers.callsEdges||[]).map(adaptCallsEdgeRow);
  var callsAbstentions2=layers.callsAbstentions||null;
  var symbolsAdapted=(layers.symbols||[]).map(function(s){return {render_kind:s.render_kind,id:s.symbol_id,fileId:s.file_id,name:s.name,kind:s.kind,exported:!!s.exported,line:s.line,loc:s.loc||1,inDegree:s.in_degree||0,outDegree:s.out_degree||0,proofTier:s.proof_tier};});
  var symbolEdgesAdapted=(layers.symbolEdges||[]).map(function(e){return {render_kind:e.render_kind,id:e.edge_id,fromSymbolId:e.from_symbol_id,toSymbolId:e.to_symbol_id,callCount:e.call_count||0,tier:e.tier,relation:e.relation||"calls",runtime_access_claimed:e.runtime_access_claimed};});
  return {fallback:false,fallbackActive:false,source:"canonical_render_pack_v1",renderPackPath:top.renderPackPath||base,files:files,edges:edges,callsEdges:callsEdges,symbols:symbolsAdapted,symbolEdges:symbolEdgesAdapted,callsAbstentions:layers.callsAbstentions||null,coverageLedger:layers.coverageLedger||null,externals:[],data:dataStars,dataEdges:dataRays,attributes:layers.dataAttributes,dbInternal:layers.dbInternal,controlScalabilityFacets:layers.facets||null,credentialPrivilegeFacets:layers.credentialFacets||null,dataRayClientProvenance:layers.clientProvenance||null,controlCoverageFacets:layers.controlCoverageFacets||null,functionPrivilegeFacets:layers.functionPrivilegeFacets||null,reviewCandidates:layers.reviewCandidates||null,securityPrimitives:layers.securityPrimitives||[],rpcRays:layers.rpcRays||[],scalabilityPrimitives:layers.scalabilityPrimitives||[],summary:layers.summary,coverage:layers.coverage,absence:top.absence_semantics||{},gate:{requiredBanner:top.requiredBanner,canPresentAsCompleteGraph:top.canPresentAsCompleteGraph,forbiddenClaims:top.forbiddenClaims||[]},provenance:{source_truth:top.source_truth,input_versions:top.input_versions},base:base};
}
async function loadRenderPack(manifestInput,cacheKey){
  var manifestPath=cacheBust(manifestInput,cacheKey),diag=initDiagnostics(manifestPath),manifest=await fetchJsonDiag(manifestPath,"build_manifest",diag),base=packDir(manifestPath),rows=manifest.renderRows||{},facetRefs=manifest.facets||{};
  var top=null,objects={};
  if(rows.canonicalRenderPack){
    var packPath=cacheBust(packRef(base,rows.canonicalRenderPack),cacheKey);
    top=await fetchJsonDiag(packPath,"render_pack",diag);
    objects=top.objects||{};
    top.renderPackPath=packPath;
  }else{
    top={requiredBanner:(manifest.claimSemantics&&manifest.claimSemantics.requiredBanner)||"PARTIAL EXTRACTION",canPresentAsCompleteGraph:false,forbiddenClaims:[],source_truth:"manifest_rows",input_versions:{manifest:manifest.schemaVersion},renderPackPath:manifestPath};
  }
  var refs={files:rows.fileTiles||objects.files_ref||"render_file_tiles.ndjson",moduleEdges:rows.moduleEdges||objects.module_edges_ref||"render_module_edges.ndjson",dataStars:rows.dataObjects||objects.data_stars_ref||"render_data_stars.ndjson",dataAttributes:rows.dataAttributes||objects.data_attributes_ref||"render_data_attributes.ndjson",dbInternal:rows.dbInternalFunctions||objects.db_internal_functions_ref||"render_db_internal_functions.ndjson",dataRays:rows.dataRays||objects.data_rays_ref||"render_data_rays.ndjson"};
    var urls={files:cacheBust(packRef(base,refs.files),cacheKey),moduleEdges:cacheBust(packRef(base,refs.moduleEdges),cacheKey),dataStars:cacheBust(packRef(base,refs.dataStars),cacheKey),dataAttributes:cacheBust(packRef(base,refs.dataAttributes),cacheKey),dbInternal:cacheBust(packRef(base,refs.dbInternal),cacheKey),dataRays:cacheBust(packRef(base,refs.dataRays),cacheKey),coverage:cacheBust(packRef(base,rows.coverageOverlay||"render_coverage_overlay.json"),cacheKey),summary:cacheBust(packRef(base,rows.summary||"render_pack_summary.json"),cacheKey),facets:facetRefs.controlScalability?cacheBust(packRef(base,facetRefs.controlScalability),cacheKey):null,credentialFacets:facetRefs.credentialPrivilege?cacheBust(packRef(base,facetRefs.credentialPrivilege),cacheKey):null,clientProvenance:facetRefs.dataRayClientProvenance?cacheBust(packRef(base,facetRefs.dataRayClientProvenance),cacheKey):null,callsAbstentions:facetRefs.callsAbstentions?cacheBust(packRef(base,facetRefs.callsAbstentions),cacheKey):null,coverageLedgerFacet:facetRefs.coverageLedger?cacheBust(packRef(base,facetRefs.coverageLedger),cacheKey):null,controlCoverageFacets:facetRefs.controlCoverage?cacheBust(packRef(base,facetRefs.controlCoverage),cacheKey):null,functionPrivilegeFacets:facetRefs.functionPrivilegeContext?cacheBust(packRef(base,facetRefs.functionPrivilegeContext),cacheKey):null,reviewCandidates:facetRefs.reviewCandidates?cacheBust(packRef(base,facetRefs.reviewCandidates),cacheKey):null,securityPrimitives:facetRefs.securityPrimitives?cacheBust(packRef(base,facetRefs.securityPrimitives),cacheKey):null,rpcRays:cacheBust(packRef(base,facetRefs.rpcRays||"../../adapter-outputs/supabase-postgres/repo_supabase_rpc_rays.ndjson"),cacheKey),scalabilityPrimitives:facetRefs.scalabilityPrimitives?cacheBust(packRef(base,facetRefs.scalabilityPrimitives),cacheKey):null};
  diag.layer_urls=urls;
  // E3: calls edges are REQUIRED-IF-DECLARED — key present + fetch fails => error card; key absent => feature silently off.
  var callsUrl=rows.callsEdges?cacheBust(packRef(base,rows.callsEdges),cacheKey):null;
  var symbolsUrl=rows.symbols?cacheBust(packRef(base,rows.symbols),cacheKey):null,symbolEdgesUrl=rows.symbolEdges?cacheBust(packRef(base,rows.symbolEdges),cacheKey):null;
    var loaded=await Promise.all([fetchTextDiag(urls.files,"file_tiles",diag),fetchTextDiag(urls.moduleEdges,"module_edges",diag),fetchTextDiag(urls.dataStars,"data_stars",diag),fetchTextDiag(urls.dataAttributes,"data_attributes",diag),fetchTextDiag(urls.dbInternal,"db_internal_functions",diag),fetchTextDiag(urls.dataRays,"data_rays",diag),fetchJsonDiag(urls.coverage,"coverage_overlay",diag),fetchJsonDiag(urls.summary,"summary",diag),fetchJsonOptionalDiag(urls.facets,"control_scalability_facets",diag),fetchJsonOptionalDiag(urls.credentialFacets,"credential_privilege_facets",diag),fetchJsonOptionalDiag(urls.clientProvenance,"data_ray_client_provenance",diag),fetchJsonOptionalDiag(urls.controlCoverageFacets,"control_coverage_facets",diag),fetchJsonOptionalDiag(urls.functionPrivilegeFacets,"function_privilege_facets",diag),fetchJsonOptionalDiag(urls.reviewCandidates,"review_candidates",diag),urls.securityPrimitives?fetchTextDiag(urls.securityPrimitives,"security_primitives",diag):Promise.resolve(""),fetch(urls.rpcRays,{cache:"no-store"}).then(function(r){return r.ok?r.text():"";}).catch(function(){return "";}),urls.scalabilityPrimitives?fetchTextDiag(urls.scalabilityPrimitives,"scalability_primitives",diag):Promise.resolve(""),callsUrl?fetchTextDiag(callsUrl,"calls_edges",diag):Promise.resolve(null),fetchJsonOptionalDiag(urls.callsAbstentions,"calls_abstentions",diag),fetchJsonOptionalDiag(urls.coverageLedgerFacet,"coverage_ledger",diag),symbolsUrl?fetchTextDiag(symbolsUrl,"symbols",diag):Promise.resolve(null),symbolEdgesUrl?fetchTextDiag(symbolEdgesUrl,"symbol_edges",diag):Promise.resolve(null)]);
    var layers={files:parseNdjson(loaded[0],refs.files),edges:parseNdjson(loaded[1],refs.moduleEdges),dataStars:parseNdjson(loaded[2],refs.dataStars),dataAttributes:parseNdjson(loaded[3],refs.dataAttributes),dbInternal:parseNdjson(loaded[4],refs.dbInternal),dataRays:parseNdjson(loaded[5],refs.dataRays),coverage:loaded[6],summary:loaded[7],facets:loaded[8],credentialFacets:loaded[9],clientProvenance:loaded[10],controlCoverageFacets:loaded[11],functionPrivilegeFacets:loaded[12],reviewCandidates:loaded[13],securityPrimitives:loaded[14]?parseNdjson(loaded[14],"render_security_primitives.ndjson"):[],rpcRays:loaded[15]?parseNdjson(loaded[15],"repo_supabase_rpc_rays.ndjson"):[],scalabilityPrimitives:loaded[16]?parseNdjson(loaded[16],"render_scalability_primitives.ndjson"):[],callsEdges:loaded[17]!=null?parseNdjson(loaded[17],rows.callsEdges):null,callsAbstentions:(loaded[18]&&Array.isArray(loaded[18].rows))?loaded[18].rows:null,coverageLedger:loaded[19]||null,symbols:loaded[20]!=null?parseNdjson(loaded[20],rows.symbols):null,symbolEdges:loaded[21]!=null?parseNdjson(loaded[21],rows.symbolEdges):null};
  validateRenderPack(top,layers);
    diag.mode="canonical";diag.visual_ready=true;diag.fallback_active=false;diag.layer_row_counts={file_tiles:layers.files.length,module_edges:layers.edges.length,data_stars:layers.dataStars.length,data_attributes:layers.dataAttributes.length,db_internal_functions:layers.dbInternal.length,data_rays:layers.dataRays.length,control_evidence:layers.facets&&layers.facets.controlEvidence?layers.facets.controlEvidence.length:0,scalability_evidence:layers.facets&&layers.facets.scalabilityEvidence?layers.facets.scalabilityEvidence.length:0,credential_evidence:layers.credentialFacets&&layers.credentialFacets.credentialEvidence?layers.credentialFacets.credentialEvidence.length:0,client_provenance_rows:layers.clientProvenance&&layers.clientProvenance.provenanceRows?layers.clientProvenance.provenanceRows.length:0,control_coverage_evidence:layers.controlCoverageFacets&&layers.controlCoverageFacets.evidenceRows?layers.controlCoverageFacets.evidenceRows.length:0,function_privilege_evidence:layers.functionPrivilegeFacets&&layers.functionPrivilegeFacets.evidenceRows?layers.functionPrivilegeFacets.evidenceRows.length:0,review_candidates:layers.reviewCandidates&&layers.reviewCandidates.reviewCandidates?layers.reviewCandidates.reviewCandidates.length:0};diag.summary_counts=layers.summary;diag.coverage_overlay_loaded=!!layers.coverage;diag.control_scalability_facets_loaded=!!layers.facets;diag.credential_privilege_facets_loaded=!!layers.credentialFacets;diag.data_ray_client_provenance_loaded=!!layers.clientProvenance;diag.control_coverage_facets_loaded=!!layers.controlCoverageFacets;diag.function_privilege_facets_loaded=!!layers.functionPrivilegeFacets;diag.review_candidates_loaded=!!layers.reviewCandidates;
  return adaptRenderPack(top,layers,base);
}
async function loadPack(){
  throw new Error("loadPack is disabled; use live current, manifest override, or explicit demo mode");
}
function run(THREE,PACK,runtimeOptions){
  runtimeOptions=runtimeOptions||{};
  var stopped=false;
  var buildStarted=performance.now(),buildStages=[],buildDetail={textureAndMaterialMs:0,geometryAndMeshMs:0},firstFrameResolve;
  var firstFramePromise=new Promise(function(resolve){firstFrameResolve=resolve;});
  function timedBuildStage(name,fn){var started=performance.now(),value=fn();buildStages.push({name:name,ms:performance.now()-started});return value;}
  function webglAvailable(){if(new URLSearchParams(location.search).get("akashaNoWebgl")==="1")return false;try{var probe=document.createElement("canvas");return !!(probe.getContext("webgl2")||probe.getContext("webgl")||probe.getContext("experimental-webgl"));}catch(e){return false;}}
  if(!webglAvailable()){
    var floorHost=$("cc");if(floorHost){floorHost.innerHTML="";var unavailable=document.createElement("div");unavailable.id="ak-webgl-unavailable";unavailable.setAttribute("role","status");unavailable.style.cssText="position:absolute;inset:0;display:grid;place-items:center;color:#d9af55;font:600 13px/1.4 system-ui;letter-spacing:.08em;text-transform:uppercase;background:radial-gradient(circle at 50% 45%,rgba(68,2,0,.7),rgba(10,1,1,.96))";unavailable.textContent="3d unavailable on this device";floorHost.appendChild(unavailable);}
    window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__=Object.assign(window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__||{},{visual_ready:false,webgl_unavailable:true,hardwareFloor:"dashboard_and_chat_remain_available"});
    window.AK_MAP={hardwareFloor:true,scaleDiagnostics:function(){return {webglAvailable:false,quality:{rung:"unavailable"}};},populationDiagnostics:function(){return {accepted:{tiles:(PACK.files||[]).length},visible:{tiles:0}};}};
    return {dispose:function(){window.AK_MAP=null;}};
  }
  /*
    HONESTY CHANNEL SPLIT

    SPACE CHANNEL:
      Reads topology / importance / projection role only.
      May control:
        - tile size / scale
        - z-height / baseZ
        - halo radius
        - glow intensity
        - breath amplitude
        - spin speed
        - centrality / placement output from projection

    MATERIAL CHANNEL:
      Reads evidence state only.
      May control:
        - rim solid vs dashed
        - rim line weight
        - fill solid vs hollow
        - opacity floor
        - material stability / shimmer

    Interaction state:
      May control visibility, selection emphasis, hover/search focus.
      Must not change the evidence meaning of the material.

    Rule:
      material reads evidence;
      space reads importance;
      never crossed.
  */
  function evidenceStateForFileTile(tile){return tile.visualClass==="void"?"empty":"present";}
  function importanceStateForFileTile(tile){return tile.visualClass||"context";}
  function evidenceStateForDataStar(star){return star.dark_star_state==="lit_accepted_bridge"?"accepted":"abstained";}
  function importanceStateForDataStar(star){return {acceptedRayCount:star.accepted_ray_count||0,anchorCount:(star.anchorFileIds||[]).length,rayCount:star.ray_count||0};}
  function evidenceStateForRay(ray){return String(ray.evidence_tier||"").includes("accepted")?"accepted":"weaker";}
  function materialKeyForEvidence(ev){switch(ev){case"present":return"material.present";case"empty":return"material.empty";case"accepted":return"material.accepted";case"abstained":return"material.abstained";case"weaker":return"material.weaker";default:console.warn("[honesty] unknown evidence state",ev);return"material.unknown";}}
  function assertChannelSplit(item){if(!item.evidenceState)console.warn("[honesty] render item missing evidenceState",item);if(!item.importanceState)console.warn("[honesty] render item missing importanceState",item);}
  // DEV ONLY — A/B between the new channel-split materials and the legacy mixed ones. Press D.
  window.AK_HONESTY=window.AK_HONESTY||{mode:"new"};
  // Reference fixtures are deliberately absent from the shipping renderer.
  window.AKASHA_DEMO={fileTiles:[],stars:[],abstentions:[],proofTierRays:[],coverageFingerprints:[]};
  var SELECTED_THREAD_DRAW_CAP=40;
  var SELECTED_DATA_RAY_DRAW_CAP=80;
  var LOD_OVERVIEW_DISTANCE=420,LOD_MID_DISTANCE=180,LOD_CLOSE_DISTANCE=70,LOD_ORNAMENT_CAP_OVERVIEW=18,LOD_ORNAMENT_CAP_MID=180,FILLER_BUDGET_FAR=0,FILLER_BUDGET_MID=0,FILLER_BUDGET_CLOSE=0;
  var MOSAIC_CELL_DIAGONAL=24,MOSAIC_CELL_SIDE=MOSAIC_CELL_DIAGONAL/Math.sqrt(2),MOSAIC_FRAME_INSET_TEXELS=7,MOSAIC_FACE_SCALE=(256-MOSAIC_FRAME_INSET_TEXELS*2)/256,MOSAIC_FACE_RADIUS=MOSAIC_CELL_DIAGONAL*.5*MOSAIC_FACE_SCALE,MOSAIC_GROUT_CORRIDOR=MOSAIC_CELL_DIAGONAL-MOSAIC_FACE_RADIUS*2;
  var AKASHA_MOTION_V1={enabled:true,reducedMotion:false,tileBreath:{enabled:true,contextAmplitude:.18,activeAmplitude:.45,highAmplitude:.75,focalAmplitude:1,speedMin:.18,speedMax:.42},ornamentSpin:{enabled:true,visualClasses:["context","active","high","focal"],contextSpeed:.004,activeSpeed:.010,highSpeed:.016,focalSpeed:.022},contextOrnamentPulse:{enabled:false,opacityAmplitude:.05,speedMin:.12,speedMax:.22},dataStarHover:{enabled:true,amplitude:1.5,focusedAmplitude:2.5,speedMin:.35,speedMax:.65,glowPulse:true},rayShimmer:{enabled:true,opacityAmplitude:.12,speed:.7}};
  AKASHA_MOTION_V1.reducedMotion=!!(window.matchMedia&&window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  var W_DIRECT_EDGE=1.00,W_REVERSE_EDGE=0.90,W_SHARED_DATA_BRIDGE=0.70,W_SAME_DIRECTORY=0.35,W_TOPOLOGY_PRIOR=0.25;
  var MOSAIC=timedBuildStage("canonical-projection",function(){return canonicalMosaicProjection(PACK);});
  PACK.files=MOSAIC.files;
  // Position authority: layout algorithms write positions once here. Render subsystems may keep
  // their optimized mesh/proxy reads, but every committed layout invalidates them centrally.
  var positionByFileId=Object.create(null),positionFileIndex=Object.create(null),positionMotionReasons={"boot-assembly-pending":1},positionMotionSerial=0;
  // Pack-lifetime index, not a second semantic authority. Records alias the pack rows.
  (PACK.files||[]).forEach(function(f){positionFileIndex[f.id]=f;positionByFileId[f.id]=f;});
  var positionPerformance={frameUpdates:0,commitRefreshes:0,positionWrites:0,lastBulkMs:0};
  var fullRenderDiagnostics=queryParam("mosaicDiagnostics")==="1"||runtimeOptions.diagnosticsMode==="full";
  function positionMotionSnapshot(){var reasons=Object.keys(positionMotionReasons).sort();return{active:reasons.length>0,reasons:reasons,serial:positionMotionSerial,policy:"all_position_authority_motion_gates_position_dependents"};}
  function syncPositionMotionGate(){var state=positionMotionSnapshot();if(callsVeins&&typeof callsVeins.setPositionMotionActive==="function")callsVeins.setPositionMotionActive(state.active,state);window.__AKASHA_POSITION_MOTION__=state;return state;}
  function beginPositionMotion(reason){reason=String(reason||"position-authority");if(!positionMotionReasons[reason]){positionMotionReasons[reason]=1;positionMotionSerial++;}return syncPositionMotionGate();}
  function endPositionMotion(reason){reason=String(reason||"position-authority");if(positionMotionReasons[reason]){delete positionMotionReasons[reason];positionMotionSerial++;}return syncPositionMotionGate();}
  function positionMotionActive(){return Object.keys(positionMotionReasons).length>0;}
  function positionFile(fileId){return positionFileIndex[fileId]||null;}
  function getPosition(fileId){
    var p=positionByFileId[fileId],f=p?null:positionFile(fileId);
    return p?{x:p.x,y:p.y,z:p.z}:{x:f&&f.x||0,y:f&&f.y||0,z:f&&f.z||0};
  }
  function invalidatePositionDependents(kind){
    updateFileDisplayMeshes();
    if(kind!=="frame"){
      positionPerformance.commitRefreshes++;
      applyDataStarAnchors(PACK);updateDataVisualPositions();refreshMotionBaseState();
      if(typeof renderAbstentions==="function")renderAbstentions();
      if(typeof rebuildCallsEdges==="function")rebuildCallsEdges();
      if(typeof e9BuildSeams==="function")e9BuildSeams();
      if(typeof e8BuildFrieze==="function")e8BuildFrieze();
      if(callsVeins&&typeof callsVeins.rebuild==="function")callsVeins.rebuild();
      if(selectedKind==="file"&&selectedId&&typeof showSelectedThreads==="function")showSelectedThreads(selectedId);
      var di=typeof updateVisibleDataRaysForSelection==="function"?updateVisibleDataRaysForSelection():null;if(di&&typeof setDataRayBanner==="function")setDataRayBanner(di);
      if(typeof updateZoomBounds==="function")updateZoomBounds(true);
      if(typeof applyLodAndCulling==="function")applyLodAndCulling();
    }
    if(typeof invalidateRender==="function")invalidateRender(kind==="frame"?120:900);
  }
  function setLayoutPositions(rows,options){
    options=options||{};
    var started=performance.now();
    if(options.kind==="frame"&&!positionMotionReasons["position-authority-frame"])beginPositionMotion("position-authority-frame");
    (rows||[]).forEach(function(row){var f=positionFile(row.fileId||row.id);if(!f)return;var z=row.z==null?(f.z||0):row.z;f.x=row.x;f.y=row.y;f.z=z;positionPerformance.positionWrites++;});
    positionPerformance.lastBulkMs=performance.now()-started;
    if(options.invalidate!==false)invalidatePositionDependents(options.kind||"commit");
    if(options.kind==="commit")endPositionMotion("position-authority-frame");
  }
  setLayoutPositions((PACK.files||[]).map(function(f){return {fileId:f.id,x:f.x,y:f.y,z:f.z||0};}),{invalidate:false});
  window.__AKASHA_POSITION_AUTHORITY__={getPosition:getPosition,setLayoutPositions:setLayoutPositions,beginMotion:beginPositionMotion,endMotion:endPositionMotion,motion:positionMotionSnapshot,snapshot:function(){return (PACK.files||[]).map(function(f){var p=getPosition(f.id);return {fileId:f.id,x:p.x,y:p.y,z:p.z};});}};
  var projectionModeRequested="compact",projectionDiagnostics=null;
  function mb(a){return function(){a|=0;a=a+0x6D2B79F5|0;var t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296};}
  function stableHash(){var s=Array.prototype.join.call(arguments,"|"),h=2166136261;for(var i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619);}return h>>>0;}
  function stableUnit(){return stableHash.apply(null,arguments)/4294967295;}
  function lerp(a,b,t){return a+(b-a)*t;}
  function motionSeed(){var d=window.__AKASHA_PROJECTION_DIAGNOSTICS__;return d&&d.layoutSeed||"motion-unprojected";}
  function clamp01(v){return Math.max(0,Math.min(1,v||0));}
  function familyLabel(f){return ({compact:"Compact",basin:"Centered",spine:"Long",archipelago:"Islands",fan:"Fan",terrace:"Steps",nebula:"Sparse"})[f]||String(f||"-");}
  function objectKindLabel(kind){return kind==="function"?"function":kind==="view"?"view":kind==="table"?"table":"database object";}
  function foundStatusLabel(hasNone){return hasNone?"no code found using this yet":"used by code";}
  function fileStatusLabel(reason){return ({has_proven_calls:"linked by proven static calls",calls_abstained_only:"no proven links; unresolved call sites exist",calls_not_modeled:"no calls modeled for this file",only_external:"uses outside packages only",no_references:"no file links found",only_unresolved:"some imports were not matched",mixed_unresolved_external:"outside packages and unmatched imports"})[reason]||String(reason||"-").replace(/_/g," ");}
  function codeUseKindLabel(kind){return ({code_invokes_rpc_function:"code calls this function",code_reads_table_or_view:"code reads this table or view",code_writes_table_or_view:"code writes to this table or view"})[kind]||String(kind||"code uses this").replace(/^code /,"code ").replace(/_/g," ");}
  function deleteWarning(){return "If something isn't linked here, it might still be used. This only shows links it can find in the code. Do not use this as a deletion decision.";}
  function codeUseWarning(){return "This reads the code as written. It can't see what happens when the app runs.";}
  var facetEvidenceById=null,facetBadgeTextureCache={};
  function facetSidecar(){return PACK.controlScalabilityFacets||null;}
  function buildFacetEvidenceIndex(){
    if(facetEvidenceById)return facetEvidenceById;
    facetEvidenceById={};
    var sidecar=facetSidecar();
    if(!sidecar)return facetEvidenceById;
    (sidecar.controlEvidence||[]).forEach(function(e){facetEvidenceById[e.evidenceId]=e;});
    (sidecar.scalabilityEvidence||[]).forEach(function(e){facetEvidenceById[e.evidenceId]=e;});
    return facetEvidenceById;
  }
  function emptyFacetSummary(targetType,id){return {targetType:targetType,targetId:id,control:{foundCount:0,notFoundCount:0,unknownCount:0,ambiguousCount:0,strongReviewCount:0,kinds:[]},scalability:{foundCount:0,notFoundCount:0,unknownCount:0,reviewCount:0,strongReviewCount:0,kinds:[]},evidenceIds:[]};}
  function facetSummary(targetType,id){
    var sidecar=facetSidecar(),key=targetType+":"+id;
    return sidecar&&sidecar.targetSummaries&&sidecar.targetSummaries[key]?sidecar.targetSummaries[key]:emptyFacetSummary(targetType,id);
  }
  function facetRows(summary,family,kinds){
    var index=buildFacetEvidenceIndex(),kindSet={};
    (kinds||[]).forEach(function(k){kindSet[k]=1;});
    return (summary.evidenceIds||[]).map(function(id){return index[id];}).filter(function(e){return e&&(!family||e.family===family)&&(!kinds||kindSet[e.kind]);});
  }
  function stateCounts(rows){
    var out={found:0,not_found:0,unknown:0,ambiguous:0,review:0,strong_review:0};
    rows.forEach(function(e){out[e.state]=(out[e.state]||0)+1;if(e.reviewSeverity==="review")out.review++;if(e.reviewSeverity==="strong_review")out.strong_review++;});
    return out;
  }
  function stateSummaryLabel(rows,kindLabel){
    if(!facetSidecar())return "evidence unavailable";
    var c=stateCounts(rows),parts=[];
    if(c.found)parts.push("found "+c.found);
    if(c.not_found)parts.push("not found "+c.not_found);
    if(c.unknown)parts.push("unknown "+c.unknown);
    if(c.ambiguous)parts.push("ambiguous "+c.ambiguous);
    return parts.length?parts.join(" / "):(kindLabel?kindLabel+" unavailable":"unavailable");
  }
  function firstClientLabel(summary){
    var rows=facetRows(summary,"control_presence",["privileged_client_reference","normal_client_reference","unknown_client_reference"]);
    if(!facetSidecar())return "evidence unavailable";
    if(rows.some(function(e){return e.kind==="privileged_client_reference"&&e.state==="found";}))return "privileged client reference found";
    if(rows.some(function(e){return e.kind==="normal_client_reference"&&e.state==="found";}))return "normal client reference found";
    if(rows.length)return "client type unknown";
    return "client evidence unavailable";
  }
  function securityKindLabel(k){return ({row_access_policy_defined:"row access policy definition",row_access_enabled:"row access enabled",auth_identity_reference:"auth identity reference",access_guard_reference:"access guard reference",elevated_client_usage:"elevated client usage",definer_context:"definer context"})[k]||k;}
  function escHtml(s){return String(s==null?"":s).replace(/[&<>"]/g,function(c){return ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;"})[c];});}
  // Render ONLY emitted security primitives + compact detection-absence summaries. Never a verdict,
  // never an "unavailable" row. Absence is shown as "not detected in scanned sources", scoped.
  function scalabilityKindLabel(k){return ({data_access_in_loop:"data access inside loop",filtered_column_index_not_detected_in_scanned_sources:"filtered column index not detected in scanned sources"})[k]||k;}
  // Render ONLY emitted scalability primitives. Static shapes; never a performance/N+1/bottleneck verdict.
  function renderScalabilityPresence(targetType,id){
    var el=$("p-scalability"); if(!el) return;
    var prims=PACK.scalabilityPrimitives||[],match=[],ref=null,qn=null;
    if(targetType==="data"||targetType==="data_object"){
      var node=(PACK.data||[]).filter(function(d){return d.id===id;})[0]; qn=node?String(node.qualified_name||"").toLowerCase():null;
      match=prims.filter(function(p){return p.target&&p.target.table&&qn&&String(p.target.table).toLowerCase()===qn;});
    } else if(targetType==="file"){
      var f=fileById[id]; ref=f?f.ref:null;
      match=prims.filter(function(p){return ref&&p.target&&(p.target.fileId===ref);});
    } else { el.innerHTML='<div class="note">Select a table or file to see scalability presence evidence.</div>'; return; }
    var loops=match.filter(function(p){return p.kind==="data_access_in_loop";}),noidx=match.filter(function(p){return p.kind==="filtered_column_index_not_detected_in_scanned_sources";});
    var html="";
    if(loops.length){
      html+='<p class="section-label" style="opacity:.7">Data access inside loop: present</p>';
      loops.forEach(function(p){var ev=(p.evidence?escHtml(p.evidence.file)+":"+(p.evidence.startLine||"?"):"")+" — "+escHtml(p.loopConstruct||"loop");
        html+='<div class="row"><span>'+escHtml(String((p.target&&p.target.table)||"data access"))+'</span><span title="'+ev+'">'+ev+'</span></div>';});
      html+='<div class="note">Structural shape only — not a runtime performance verdict.</div>';
    }
    if(noidx.length){
      html+='<p class="section-label" style="opacity:.7">Filtered column index not detected in scanned sources</p>';
      noidx.forEach(function(p){var t=p.target||{};var ev=p.evidence?escHtml(p.evidence.file)+":"+(p.evidence.startLine||"?"):"";
        html+='<div class="row"><span>'+escHtml(String(t.table||""))+'.'+escHtml(String(t.column||""))+'</span><span title="'+ev+'">'+ev+'</span></div>';});
      html+='<div class="note">Scanned: supabase/migrations; patterns: CREATE INDEX, PRIMARY KEY, UNIQUE, composite left-prefix. Not detected is not proof of absence; not a performance verdict.</div>';
    }
    if(!loops.length&&!noidx.length) html='<div class="note">No scalability primitives emitted for this node.</div>';
    el.innerHTML=html;
  }
  function renderSecurityPresence(targetType,id){
    var el=$("p-security"); if(!el) return;
    var prims=PACK.securityPrimitives||[],match=[],ref=null,qn=null;
    if(targetType==="data_object"){
      var node=(PACK.data||[]).filter(function(d){return d.id===id;})[0]; qn=node?String(node.qualified_name||"").toLowerCase():null;
      match=prims.filter(function(p){return p.target&&p.target.qualifiedDataObjectName&&qn&&String(p.target.qualifiedDataObjectName).toLowerCase()===qn;});
    } else if(targetType==="file"){
      var f=fileById[id]; ref=f?f.ref:null;
      match=prims.filter(function(p){return ref&&((p.evidence&&p.evidence.file===ref)||(p.target&&p.target.fileId===ref));});
    } else { el.innerHTML='<div class="note">Select a table, function, or file to see security presence evidence.</div>'; return; }
    var present=match.filter(function(p){return p.status==="present";}),absent=match.filter(function(p){return p.kind==="no_detected_row_access_primitive";});
    var html="";
    if(present.length){
      html+='<p class="section-label" style="opacity:.7">Security primitives detected</p>';
      present.forEach(function(p){
        var ev=p.evidence?escHtml(p.evidence.file)+(p.evidence.startLine?":"+p.evidence.startLine:""):"&mdash;";
        var extra=p.kind==="elevated_client_usage"?" (value redacted)":"";
        html+='<div class="row"><span>'+escHtml(securityKindLabel(p.kind))+': present</span><span title="'+ev+'">'+ev+extra+'</span></div>';
      });
    }
    absent.forEach(function(p){
      var sc=p.detectionScope||{};
      html+='<div class="note">No row-access primitive detected in scanned migration sources for '+escHtml((p.target&&p.target.qualifiedDataObjectName)||"this table")+'. Detection scope: '+escHtml((sc.sourcesScanned||[]).join(", "))+'; patterns checked: '+escHtml((sc.patternsChecked||[]).join(", "))+'. Not detected is not proof of absence.</div>';
    });
    if(!present.length&&!absent.length) html='<div class="note">No security-shaped primitive detected for this selection in scanned sources. Not detected is not proof of absence.</div>';
    el.innerHTML=html;
  }
  function updateFacetPanel(targetType,id,staticRefs){
    var summary=facetSummary(targetType,id);
    if($("p-control-policy"))$("p-control-policy").textContent=stateSummaryLabel(facetRows(summary,"control_presence",["policy_defined"]),"control artifact evidence");
    if($("p-control-trigger"))$("p-control-trigger").textContent=stateSummaryLabel(facetRows(summary,"control_presence",["trigger_defined"]),"trigger evidence");
    if($("p-control-client"))$("p-control-client").textContent=firstClientLabel(summary);
    if($("p-scale-index"))$("p-scale-index").textContent=stateSummaryLabel(facetRows(summary,"scalability_pressure",["index_present","index_not_found","index_unknown"]),"index evidence");
    if($("p-scale-refs"))$("p-scale-refs").textContent=String(staticRefs==null?"-":staticRefs);
    if($("p-scale-review")){
      var reviewRows=facetRows(summary,"scalability_pressure");
      var review=reviewRows.filter(function(e){return e.reviewSeverity==="review"||e.reviewSeverity==="strong_review";}).length||((summary.scalability&&((summary.scalability.reviewCount||0)+(summary.scalability.strongReviewCount||0)))||0);
      $("p-scale-review").textContent=review?("review flag "+review):"none found";
    }
  }
  function controlScalabilityCaveat(){return "Static evidence only. Review flags are not runtime security or performance verdicts.";}
  function credentialSidecar(){return PACK.credentialPrivilegeFacets||null;}
  function emptyCredentialFileSummary(id){return {fileId:id,acceptedDataRayCount:0,normalRayCount:0,privilegedRayCount:0,unknownRayCount:0,mixedRayCount:0,publicPrefixedPrivilegedRayCount:0,literalPrivilegedRayCount:0,usesNormalClientEvidence:false,usesPrivilegedClientEvidence:false,usesUnknownClientEvidence:false,reviewSeverity:"info",evidenceIds:[]};}
  function emptyCredentialDataSummary(id){return {dataObjectId:id,incomingRayCount:0,normalRayCount:0,privilegedRayCount:0,unknownRayCount:0,mixedRayCount:0,publicPrefixedPrivilegedRayCount:0,literalPrivilegedRayCount:0,touchedByNormalClientEvidence:false,touchedByPrivilegedClientEvidence:false,touchedByUnknownClientEvidence:false,reviewSeverity:"info",evidenceIds:[]};}
  function emptyCredentialRaySummary(id){return {dataRayId:id,sourceFileId:"",targetDataObjectId:"",clientPrivilege:"unknown",evidenceIds:[],safeLabel:"Client type unknown",reviewSeverity:"review",caveat:"Client type could not be determined from accepted static evidence.",classificationMethod:"unknown_expression",credentialReference:{referenceKind:"unknown_expression",valueCaptured:false}};}
  function credentialSummary(targetType,id){
    var sidecar=credentialSidecar();
    if(targetType==="file")return sidecar&&sidecar.fileSummaries&&sidecar.fileSummaries[id]?sidecar.fileSummaries[id]:emptyCredentialFileSummary(id);
    if(targetType==="data_object")return sidecar&&sidecar.dataObjectSummaries&&sidecar.dataObjectSummaries[id]?sidecar.dataObjectSummaries[id]:emptyCredentialDataSummary(id);
    return sidecar&&sidecar.dataRaySummaries&&sidecar.dataRaySummaries[id]?sidecar.dataRaySummaries[id]:emptyCredentialRaySummary(id);
  }
  function credentialPrivilegeLabel(value){return value==="normal"?"normal":value==="privileged"?"privileged":value==="mixed"?"mixed":"unknown";}
  function credentialMethodLabel(method){return ({env_var_name:"env var name",identifier_name:"identifier name",imported_symbol:"imported symbol",new_key_prefix:"key prefix",legacy_jwt_role_claim:"JWT role",direct_literal_classification:"literal classification",bounded_symbol_propagation:"symbol propagation",unknown_expression:"unknown"})[method]||"unknown";}
  function updateCredentialPanel(targetType,id){
    var s=credentialSummary(targetType,id),isRay=targetType==="data_ray";
    if($("p-cred-rays"))$("p-cred-rays").textContent=String(isRay?1:(s.acceptedDataRayCount!=null?s.acceptedDataRayCount:s.incomingRayCount||0));
    if($("p-cred-normal"))$("p-cred-normal").textContent=String(isRay?(s.clientPrivilege==="normal"?1:0):(s.normalRayCount||0));
    if($("p-cred-privileged"))$("p-cred-privileged").textContent=String(isRay?(s.clientPrivilege==="privileged"?1:0):(s.privilegedRayCount||0));
    if($("p-cred-unknown"))$("p-cred-unknown").textContent=String(isRay?(s.clientPrivilege==="unknown"?1:0):(s.unknownRayCount||0));
    if($("p-cred-method"))$("p-cred-method").textContent=isRay?credentialMethodLabel(s.classificationMethod):((s.publicPrefixedPrivilegedRayCount||0)>0?"public-prefixed privileged":((s.privilegedRayCount||0)>0?"privileged evidence":((s.unknownRayCount||0)>0?"unknown":"none found")));
    if($("p-cred-secret"))$("p-cred-secret").textContent="false";
  }
  function credentialPanelCaveat(targetType,id){
    var s=credentialSummary(targetType,id);
    if((s.publicPrefixedPrivilegedRayCount||0)>0||s.safeLabel==="Public-prefixed privileged credential reference found")return "Public-prefixed privileged credential evidence found. Static evidence only. Review immediately.";
    if((s.privilegedRayCount||0)>0||s.clientPrivilege==="privileged")return "Privileged client reference found. DATA-side controls may not apply on this static path. Review required.";
    if((s.unknownRayCount||0)>0||s.clientPrivilege==="unknown")return "Client type could not be determined from accepted static evidence.";
    return "Normal client evidence found. This is not runtime access proof.";
  }
  function reviewCandidateSidecar(){return PACK.reviewCandidates||null;}
  function emptyReviewSummary(targetType,id){return {targetType:targetType,targetId:id,candidateCount:0,criticalCount:0,strongReviewCount:0,reviewCount:0,families:[],candidateIds:[],highestSeverity:"info"};}
  function reviewSummary(targetType,id){
    var sidecar=reviewCandidateSidecar(),summaries=sidecar&&sidecar.targetSummaries||{};
    if(targetType==="file")return summaries.files&&summaries.files[id]?summaries.files[id]:emptyReviewSummary(targetType,id);
    if(targetType==="data_object")return summaries.dataObjects&&summaries.dataObjects[id]?summaries.dataObjects[id]:emptyReviewSummary(targetType,id);
    if(targetType==="data_ray")return summaries.dataRays&&summaries.dataRays[id]?summaries.dataRays[id]:emptyReviewSummary(targetType,id);
    if(targetType==="function")return summaries.functions&&summaries.functions[id]?summaries.functions[id]:emptyReviewSummary(targetType,id);
    return emptyReviewSummary(targetType,id);
  }
  function reviewCandidateById(id){
    var sidecar=reviewCandidateSidecar();if(!sidecar)return null;
    if(!sidecar._candidateById){sidecar._candidateById={};(sidecar.reviewCandidates||[]).forEach(function(c){sidecar._candidateById[c.candidateId]=c;});}
    return sidecar._candidateById[id]||null;
  }
  function reviewFamilyLabel(family){
    return ({
      privileged_client_path_review:"privileged client path",
      privileged_with_unknown_control_review:"blind-spot review candidate",
      normal_with_unknown_control_review:"blind-spot review candidate",
      owner_elevated_callable_review:"owner/elevated function context",
      mixed_credential_paths_review:"mixed client paths",
      unknown_control_coverage_review:"unknown evidence review candidate",
      high_reference_unknown_control_review:"blind-spot review candidate"
    })[family]||String(family||"-").replace(/_/g," ");
  }
  function updateReviewCandidatePanel(targetType,id){
    var s=reviewSummary(targetType,id),top=(s.candidateIds||[]).map(reviewCandidateById).filter(Boolean)[0];
    if($("p-review-count"))$("p-review-count").textContent=String(s.candidateCount||0);
    if($("p-review-critical"))$("p-review-critical").textContent=String(s.criticalCount||0);
    if($("p-review-strong"))$("p-review-strong").textContent=String(s.strongReviewCount||0);
    if($("p-review-plain"))$("p-review-plain").textContent=String(s.reviewCount||0);
    if($("p-review-top"))$("p-review-top").textContent=top?(top.weakestInputState==="unknown"?"Blind-spot review candidate":reviewFamilyLabel(top.family)):"none";
  }
  function reviewCandidateCaveat(){return "Review candidates join existing static evidence only. If a candidate includes unknown evidence, it flags an area Akasha could not fully determine, not a confirmed absent control.";}
  function forbiddenReviewCandidateLabels(sidecar){
    var forbidden=["secure","unsafe","exposed","protected","vulnerable","safe to remove","complete graph","full blast radius","runtime lineage","unused","dead schema","will not scale","scales well","bottleneck proven","missing control","unprotected"],found={};
    if(!sidecar)return [];
    function check(text){var low=String(text||"").toLowerCase();forbidden.forEach(function(term){if(low.indexOf(term)>=0)found[term]=1;});}
    (sidecar.reviewCandidates||[]).forEach(function(c){check(c.safeLabel);check(c.caveat);});
    return Object.keys(found).sort();
  }
  function updateReviewCandidateDiagnostics(){
    var sidecar=reviewCandidateSidecar(),counts=sidecar&&sidecar.counts||{},d={sidecarLoaded:!!sidecar,generatedFromExistingSidecarsOnly:!!(sidecar&&sidecar.generatedFromExistingSidecarsOnly),reviewCandidates:counts.reviewCandidates||0,criticalReviewCandidates:counts.criticalReviewCandidates||0,strongReviewCandidates:counts.strongReviewCandidates||0,reviewSeverityCandidates:counts.reviewSeverityCandidates||0,unknownInputCandidates:counts.unknownInputCandidates||0,candidatesSeverityCappedByUnknown:counts.candidatesSeverityCappedByUnknown||0,candidatesSeverityCappedByAmbiguous:counts.candidatesSeverityCappedByAmbiguous||0,candidatesByFamily:counts.candidatesByFamily||{},createdFromExistingSidecarsOnly:!!(sidecar&&sidecar.generatedFromExistingSidecarsOnly),acceptedDataRayCountUnchanged:!!counts.acceptedDataRayCountUnchanged,reviewOverlayVisible:showReviewOverlay,forbiddenLabelsDetected:forbiddenReviewCandidateLabels(sidecar)};
    window.__AKASHA_REVIEW_CANDIDATE_DIAGNOSTICS__=d;
    if(window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__)window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__.review_candidate_diagnostics=d;
    return d;
  }
  function forbiddenFacetLabels(sidecar){
    var forbidden=["protected","unprotected","secure","unsafe","exposed","not exposed","vulnerable","safe to remove","safe edit","complete graph","full blast radius","runtime lineage","unused","dead schema","will not scale","scales well","bottleneck proven"],found={};
    if(!sidecar)return [];
    function check(text){var low=String(text||"").toLowerCase();forbidden.forEach(function(term){if(low.indexOf(term)>=0)found[term]=1;});}
    (sidecar.controlEvidence||[]).forEach(function(e){check(e.safeLabel);check(e.caveat);});
    (sidecar.scalabilityEvidence||[]).forEach(function(e){check(e.safeLabel);check(e.caveat);});
    return Object.keys(found).sort();
  }
  function updateControlScalabilityDiagnostics(){
    var sidecar=facetSidecar(),counts=sidecar&&sidecar.counts||{},d={sidecarLoaded:!!sidecar,generatedFromExistingArtifactsOnly:!!(sidecar&&sidecar.generatedFromExistingArtifactsOnly),controlEvidenceRows:counts.controlEvidenceRows||0,scalabilityEvidenceRows:counts.scalabilityEvidenceRows||0,targetSummaryCount:sidecar&&sidecar.targetSummaries?Object.keys(sidecar.targetSummaries).length:0,dataObjectsWithPolicyEvidence:counts.dataObjectsWithPolicyEvidence||0,dataObjectsWithNoPolicyEvidenceFound:counts.dataObjectsWithNoPolicyEvidenceFound||0,dataObjectsWithPolicyEvidenceUnknown:counts.dataObjectsWithPolicyEvidenceUnknown||0,dataObjectsWithIndexEvidence:counts.dataObjectsWithIndexEvidence||0,dataObjectsWithNoIndexEvidenceFound:counts.dataObjectsWithNoIndexEvidenceFound||0,dataObjectsWithIndexEvidenceUnknown:counts.dataObjectsWithIndexEvidenceUnknown||0,dataRaysWithKnownClientType:counts.dataRaysWithKnownClientType||0,dataRaysWithUnknownClientType:counts.dataRaysWithUnknownClientType||0,filesWithControlReviewFlags:counts.filesWithControlReviewFlags||0,filesWithScalabilityReviewFlags:counts.filesWithScalabilityReviewFlags||0,coverageBasis:sidecar&&sidecar.coverageBasis||{},unknownCounts:{policy:counts.dataObjectsWithPolicyEvidenceUnknown||0,index:counts.dataObjectsWithIndexEvidenceUnknown||0,clientType:counts.dataRaysWithUnknownClientType||0},forbiddenLabelsDetected:forbiddenFacetLabels(sidecar)};
    window.__AKASHA_CONTROL_SCALABILITY_DIAGNOSTICS__=d;
    if(window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__)window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__.control_scalability_diagnostics=d;
    return d;
  }
  function forbiddenCredentialLabels(sidecar){
    var forbidden=["exposed","protected","secure","unsafe","vulnerable","open","closed","reachable at runtime","admin can access","anon can access","safe","leaked","compromised"],found={};
    if(!sidecar)return [];
    function check(text){var low=String(text||"").toLowerCase();forbidden.forEach(function(term){if(low.indexOf(term)>=0)found[term]=1;});}
    (sidecar.credentialEvidence||[]).forEach(function(e){check(e.safeLabel);check(e.caveat);});
    Object.keys(sidecar.dataRaySummaries||{}).forEach(function(id){var s=sidecar.dataRaySummaries[id];check(s.safeLabel);check(s.caveat);});
    return Object.keys(found).sort();
  }
  function updateCredentialPrivilegeDiagnostics(){
    var sidecar=credentialSidecar(),counts=sidecar&&sidecar.counts||{},unknowns=sidecar&&sidecar.unknowns||{},secret=sidecar&&sidecar.secretHandling||{},d={sidecarLoaded:!!sidecar,adapter:sidecar&&sidecar.adapter&&sidecar.adapter.name||"credential_privilege_adapter.v1",rendererFrameworkAgnostic:!!(sidecar&&sidecar.adapter&&sidecar.adapter.rendererFrameworkAgnostic),credentialEvidenceRows:counts.credentialEvidenceRows||0,acceptedDataRaysAnnotated:counts.acceptedDataRaysAnnotated||0,dataRaysNormalClient:counts.dataRaysNormalClient||0,dataRaysPrivilegedClient:counts.dataRaysPrivilegedClient||0,dataRaysUnknownClient:counts.dataRaysUnknownClient||0,dataRaysMixedClient:counts.dataRaysMixedClient||0,dataRaysClassifiedByNewKeyPrefix:counts.dataRaysClassifiedByNewKeyPrefix||0,dataRaysClassifiedByLegacyJwtRole:counts.dataRaysClassifiedByLegacyJwtRole||0,dataRaysWithLiteralPrivilegedKey:counts.dataRaysWithLiteralPrivilegedKey||0,dataRaysWithPublicPrefixedPrivilegedKey:counts.dataRaysWithPublicPrefixedPrivilegedKey||0,dataObjectsTouchedByPrivilegedClientEvidence:counts.dataObjectsTouchedByPrivilegedClientEvidence||0,filesUsingPrivilegedClientEvidence:counts.filesUsingPrivilegedClientEvidence||0,unresolvedClientSymbols:unknowns.unresolvedClientSymbols||0,dynamicClientConstructions:unknowns.dynamicClientConstructions||0,untracedImportedClients:unknowns.untracedImportedClients||0,unclassifiedLiteralKeys:unknowns.unclassifiedLiteralKeys||0,secretValuesCaptured:!!secret.secretValuesCaptured,literalValuesPersisted:!!secret.literalValuesPersisted,jwtPayloadsPersisted:!!secret.jwtPayloadsPersisted,forbiddenLabelsDetected:forbiddenCredentialLabels(sidecar)};
    window.__AKASHA_CREDENTIAL_PRIVILEGE_DIAGNOSTICS__=d;
    if(window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__)window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__.credential_privilege_diagnostics=d;
    return d;
  }
  function updateDataRayClientProvenanceDiagnostics(){
    var sidecar=PACK.dataRayClientProvenance||null,counts=sidecar&&sidecar.counts||{},secret=sidecar&&sidecar.secretHandling||{},d={sidecarLoaded:!!sidecar,acceptedDataRaysInput:counts.acceptedDataRaysInput||0,raysWithReceiverCaptured:counts.raysWithReceiverCaptured||0,raysWithReceiverSymbolResolved:counts.raysWithReceiverSymbolResolved||0,raysLinkedToCreateClient:counts.raysLinkedToCreateClient||0,raysClassifiedNormal:counts.raysClassifiedNormal||0,raysClassifiedPrivileged:counts.raysClassifiedPrivileged||0,raysClassifiedMixed:counts.raysClassifiedMixed||0,raysClassifiedUnknown:counts.raysClassifiedUnknown||0,raysWithPublicPrefixedPrivileged:counts.raysWithPublicPrefixedPrivileged||0,literalKeysClassifiedInMemory:counts.literalKeysClassifiedInMemory||0,secretValuesCaptured:!!secret.secretValuesCaptured,literalValuesPersisted:!!secret.literalValuesPersisted,jwtPayloadsPersisted:!!secret.jwtPayloadsPersisted};
    window.__AKASHA_DATA_RAY_CLIENT_PROVENANCE_DIAGNOSTICS__=d;
    if(window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__)window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__.data_ray_client_provenance_diagnostics=d;
    return d;
  }
  function controlCoverageSidecar(){return PACK.controlCoverageFacets||null;}
  function emptyControlCoverageObjectSummary(id){return {targetId:id,targetType:"data_object",controlEnablement:"control_unknown",operations:{read:"control_unknown",create:"control_unknown",update:"control_unknown",delete:"control_unknown",execute:"control_unknown",unknown:"control_unknown"},policyCount:0,policyEvidenceIds:[],evidenceIds:[]};}
  function emptyControlCoverageRaySummary(id){return {targetId:id,targetType:"data_ray",operation:"unknown",coverageState:"control_unknown",evidenceIds:[]};}
  function emptyControlCoverageFileSummary(id){return {targetId:id,targetType:"file",acceptedDataRayCount:0,coverageFoundCount:0,coverageNotFoundCount:0,coverageUnknownCount:0,evidenceIds:[]};}
  function controlCoverageSummary(targetType,id){
    var sidecar=controlCoverageSidecar(),summaries=sidecar&&sidecar.targetSummaries||{};
    if(targetType==="file")return summaries.files&&summaries.files[id]?summaries.files[id]:emptyControlCoverageFileSummary(id);
    if(targetType==="data_object")return summaries.dataObjects&&summaries.dataObjects[id]?summaries.dataObjects[id]:emptyControlCoverageObjectSummary(id);
    return summaries.dataRays&&summaries.dataRays[id]?summaries.dataRays[id]:emptyControlCoverageRaySummary(id);
  }
  function controlCoverageStateLabel(state){
    return state==="control_found"?"found":state==="control_not_found"?"no control artifact found":state==="control_ambiguous"?"ambiguous":"unknown";
  }
  function updateControlCoveragePanel(targetType,id){
    renderSecurityPresence(targetType,id); // neutral security PRESENCE evidence (replaces verdict coverage rows)
    renderScalabilityPresence(targetType,id); // neutral scalability PRESENCE evidence (static shapes, never a perf verdict)
    var s=controlCoverageSummary(targetType,id),isObject=targetType==="data_object",isRay=targetType==="data_ray",ops=s.operations||{};
    if($("p-coverage-enablement"))$("p-coverage-enablement").textContent=isObject?controlCoverageStateLabel(s.controlEnablement):"-";
    if($("p-coverage-read"))$("p-coverage-read").textContent=isObject?controlCoverageStateLabel(ops.read):"-";
    if($("p-coverage-create"))$("p-coverage-create").textContent=isObject?controlCoverageStateLabel(ops.create):"-";
    if($("p-coverage-update"))$("p-coverage-update").textContent=isObject?controlCoverageStateLabel(ops.update):"-";
    if($("p-coverage-delete"))$("p-coverage-delete").textContent=isObject?controlCoverageStateLabel(ops.delete):"-";
    if($("p-coverage-operation"))$("p-coverage-operation").textContent=isRay?String(s.operation||"unknown"):"-";
    if($("p-coverage-operation-state"))$("p-coverage-operation-state").textContent=isRay?controlCoverageStateLabel(s.coverageState):"-";
    if($("p-coverage-rays-found"))$("p-coverage-rays-found").textContent=targetType==="file"?String(s.coverageFoundCount||0):"-";
    if($("p-coverage-rays-unknown"))$("p-coverage-rays-unknown").textContent=targetType==="file"?String(s.coverageUnknownCount||0):"-";
    if($("p-coverage-rays-not-found"))$("p-coverage-rays-not-found").textContent=targetType==="file"?String(s.coverageNotFoundCount||0):"-";
  }
  function forbiddenControlCoverageLabels(sidecar){
    var forbidden=["protected","unprotected","secure","unsafe","exposed","not exposed","vulnerable","safe to remove","safe edit","complete graph","full blast radius","runtime lineage","unused","dead schema"],found={};
    if(!sidecar)return [];
    function check(text){var low=String(text||"").toLowerCase();forbidden.forEach(function(term){if(low.indexOf(term)>=0)found[term]=1;});}
    (sidecar.evidenceRows||[]).forEach(function(e){check(e.safeLabel);check(e.caveat);});
    return Object.keys(found).sort();
  }
  function stackLeakageControlCoverageLabels(sidecar){
    var adapterTerms=["rls","policy","using","with check","select","insert","postgres","supabase"],found={};
    if(!sidecar)return [];
    function check(text){var low=String(text||"").toLowerCase();adapterTerms.forEach(function(term){if(low.indexOf(term)>=0)found[term]=1;});}
    (sidecar.evidenceRows||[]).forEach(function(e){check(e.safeLabel);check(e.caveat);});
    return Object.keys(found).sort();
  }
  function updateControlCoverageDiagnostics(){
    var sidecar=controlCoverageSidecar(),counts=sidecar&&sidecar.counts||{},d={sidecarLoaded:!!sidecar,generatedFromExistingArtifactsOnly:!!(sidecar&&sidecar.generatedFromExistingArtifactsOnly),adapter:sidecar&&sidecar.adapter&&sidecar.adapter.name||"unavailable",rendererFrameworkAgnostic:!!(sidecar&&sidecar.adapter&&sidecar.adapter.rendererFrameworkAgnostic),controlCoverageEvidenceRows:counts.controlCoverageEvidenceRows||0,dataObjectsWithControlEnablementFound:counts.dataObjectsWithControlEnablementFound||0,dataObjectsWithControlEnablementUnknown:counts.dataObjectsWithControlEnablementUnknown||0,dataRaysWithOperationCoverageFound:counts.dataRaysWithOperationCoverageFound||0,dataRaysWithOperationCoverageUnknown:counts.dataRaysWithOperationCoverageUnknown||0,dataRaysWithOperationCoverageNotFound:counts.dataRaysWithOperationCoverageNotFound||0,coverageBasis:sidecar&&sidecar.coverageBasis||{},unknownVsNotFound:sidecar&&sidecar.unknownVsNotFound||{},forbiddenLabelsDetected:forbiddenControlCoverageLabels(sidecar),stackLeakageDetected:stackLeakageControlCoverageLabels(sidecar)};
    window.__AKASHA_CONTROL_COVERAGE_DIAGNOSTICS__=d;
    if(window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__)window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__.control_coverage_diagnostics=d;
    return d;
  }
  function functionPrivilegeSidecar(){return PACK.functionPrivilegeFacets||null;}
  function emptyFunctionPrivilegeObjectSummary(id){return {targetId:id,targetType:"data_object",privilegeContext:"unknown",callableKind:"unknown",reviewSeverity:"review",evidenceIds:[],safeLabel:"Function privilege context unknown",caveat:"Static callable privilege evidence only. Not runtime authorization proof."};}
  function emptyFunctionPrivilegeRaySummary(id){return {targetId:id,targetType:"data_ray",targetDataObjectId:"",privilegeContext:"unknown",reviewSeverity:"review",evidenceIds:[],safeLabel:"Function privilege context unknown",caveat:"Static callable privilege evidence only. Not runtime authorization proof."};}
  function emptyFunctionPrivilegeFileSummary(id){return {targetId:id,targetType:"file",acceptedRpcRayCount:0,ownerContextRayCount:0,callerContextRayCount:0,unknownContextRayCount:0,ambiguousContextRayCount:0,evidenceIds:[],caveat:"Static callable privilege evidence only. Not runtime authorization proof."};}
  function functionPrivilegeSummary(targetType,id){
    var sidecar=functionPrivilegeSidecar(),summaries=sidecar&&sidecar.targetSummaries||{};
    if(targetType==="file")return summaries.files&&summaries.files[id]?summaries.files[id]:emptyFunctionPrivilegeFileSummary(id);
    if(targetType==="data_ray")return summaries.dataRays&&summaries.dataRays[id]?summaries.dataRays[id]:emptyFunctionPrivilegeRaySummary(id);
    return summaries.dataObjects&&summaries.dataObjects[id]?summaries.dataObjects[id]:emptyFunctionPrivilegeObjectSummary(id);
  }
  function privilegeContextLabel(value){return value==="owner"||value==="elevated"?"owner/elevated":value==="caller"||value==="normal"?"caller":value==="ambiguous"?"ambiguous":"unknown";}
  function updateFunctionPrivilegePanel(targetType,id){
    var s=functionPrivilegeSummary(targetType,id),isFile=targetType==="file",isRay=targetType==="data_ray",isData=targetType==="data_object";
    if($("p-func-priv-context"))$("p-func-priv-context").textContent=(isRay||isData)?privilegeContextLabel(s.privilegeContext):"-";
    if($("p-func-priv-source"))$("p-func-priv-source").textContent=(isRay||isData)?(functionPrivilegeSidecar()?"adapter provenance":"unavailable"):"-";
    if($("p-func-priv-rays"))$("p-func-priv-rays").textContent=isFile?String(s.acceptedRpcRayCount||0):(isRay?"1":"-");
    if($("p-func-priv-owner"))$("p-func-priv-owner").textContent=isFile?String(s.ownerContextRayCount||0):(s.privilegeContext==="owner"||s.privilegeContext==="elevated"?"1":"0");
    if($("p-func-priv-caller"))$("p-func-priv-caller").textContent=isFile?String(s.callerContextRayCount||0):(s.privilegeContext==="caller"||s.privilegeContext==="normal"?"1":"0");
    if($("p-func-priv-unknown"))$("p-func-priv-unknown").textContent=isFile?String(s.unknownContextRayCount||0):(s.privilegeContext==="unknown"?"1":"0");
  }
  function forbiddenFunctionPrivilegeLabels(sidecar){
    var forbidden=["vulnerable","exploit","unsafe","secure","bypasses security","protected","exposed","safe to remove","safe edit","complete graph","full blast radius","runtime lineage"],found={};
    if(!sidecar)return [];
    function check(text){var low=String(text||"").toLowerCase();forbidden.forEach(function(term){if(low.indexOf(term)>=0)found[term]=1;});}
    (sidecar.evidenceRows||[]).forEach(function(e){check(e.safeLabel);check(e.caveat);});
    return Object.keys(found).sort();
  }
  function stackLeakageFunctionPrivilegeLabels(sidecar){
    var adapterTerms=["security definer","security invoker","postgres","supabase"],found={};
    if(!sidecar)return [];
    function check(text){var low=String(text||"").toLowerCase();adapterTerms.forEach(function(term){if(low.indexOf(term)>=0)found[term]=1;});}
    (sidecar.evidenceRows||[]).forEach(function(e){check(e.safeLabel);check(e.caveat);});
    return Object.keys(found).sort();
  }
  function updateFunctionPrivilegeDiagnostics(){
    var sidecar=functionPrivilegeSidecar(),counts=sidecar&&sidecar.counts||{},unknowns=sidecar&&sidecar.unknowns||{},d={sidecarLoaded:!!sidecar,generatedFromExistingArtifactsOnly:!!(sidecar&&sidecar.generatedFromExistingArtifactsOnly),adapter:sidecar&&sidecar.adapter&&sidecar.adapter.name||"unavailable",rendererFrameworkAgnostic:!!(sidecar&&sidecar.adapter&&sidecar.adapter.rendererFrameworkAgnostic),functionPrivilegeEvidenceRows:counts.functionPrivilegeEvidenceRows||0,functionsWithOwnerContext:counts.functionsWithOwnerContext||0,functionsWithCallerContext:counts.functionsWithCallerContext||0,functionsWithUnknownContext:counts.functionsWithUnknownContext||0,rpcRaysJoined:counts.rpcRaysJoined||0,rpcRaysToOwnerContextFunctions:counts.rpcRaysToOwnerContextFunctions||0,filesTouchingOwnerContextFunctions:counts.filesTouchingOwnerContextFunctions||0,unknowns:unknowns,forbiddenLabelsDetected:forbiddenFunctionPrivilegeLabels(sidecar),stackLeakageDetected:stackLeakageFunctionPrivilegeLabels(sidecar)};
    window.__AKASHA_FUNCTION_PRIVILEGE_CONTEXT_DIAGNOSTICS__=d;
    if(window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__)window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__.function_privilege_context_diagnostics=d;
    return d;
  }
  function fileDir(ref){var p=String(ref||""),i=p.lastIndexOf("/");return i>=0?p.slice(0,i):"";}
  function pathDepth(ref){return String(ref||"").split("/").filter(Boolean).length;}
  function pathRoot(ref){return String(ref||"").split("/").filter(Boolean)[0]||"";}
  function axialDistance(a,b){var dq=a.q-b.q,dr=a.r-b.r;return Math.max(Math.abs(dq),Math.abs(dr),Math.abs(dq+dr));}
  function latticeToWorld(q,r){return {x:(q-r)*MOSAIC_CELL_DIAGONAL/2,y:(q+r)*MOSAIC_CELL_DIAGONAL/2};}
  function mean(a){return a.length?a.reduce(function(x,y){return x+y;},0)/a.length:0;}
  function variance(a){var m=mean(a);return a.length?mean(a.map(function(v){return Math.pow(v-m,2);})):0;}
  function entropy(sizes){var total=sizes.reduce(function(a,b){return a+b;},0)||1;return sizes.reduce(function(e,s){var p=s/total;return p>0?e-p*Math.log(p):e;},0);}
  function ringCells(radius){if(radius===0)return[{q:0,r:0}];var dirs=[[1,0],[0,1],[-1,1],[-1,0],[0,-1],[1,-1]],q=radius,r=0,cells=[];for(var d=0;d<dirs.length;d++){for(var i=0;i<radius;i++){cells.push({q:q,r:r});q+=dirs[d][0];r+=dirs[d][1];}}return cells;}
  function spiralCells(maxRadius){var cells=[];for(var r=0;r<=maxRadius;r++)cells=cells.concat(ringCells(r));return cells;}
  function normalizedCounts(values){var max=1;Object.keys(values).forEach(function(k){max=Math.max(max,values[k]||0);});var out={};Object.keys(values).forEach(function(k){out[k]=(values[k]||0)/max;});return out;}
  function visualClassFor(file,seedId){
    if(file.id===seedId)return"focal";
    if(file.topologyScore>=.68||file.dataBridgeCount>=18)return"high";
    if(file.topologyScore>=.34||file.dataBridgeCount>0||file.incomingDegree+file.outgoingDegree>2)return"active";
    return"context";
  }
  function ornamentFor(file,visualClass){
    var cls={focal:[1,1,1],high:[.88,.92,.92],active:[.55,.65,.68],context:[.22,.28,.34],void:[.08,.13,.22]}[visualClass]||[.22,.28,.34],h=stableHash("ornament",file.id,file.q,file.r);
    return {rings:Math.max(1,Math.round(1+file.normalizedInDegree*5*cls[0])),spokes:Math.max(0,Math.round(file.normalizedOutDegree*18*cls[1])),petals:Math.max(0,Math.round(file.normalizedBridgeCount*16*cls[1])),brightness:clamp01(.24+(file.topologyScore*.64+file.relevance*.28)*cls[1]+(h%11)/220),opacity:Math.max(cls[2],visualClass==="context" ? .36 : visualClass==="active" ? .58 : visualClass==="high" ? .84 : visualClass==="focal" ? .96 : .22),zOffset:Math.round((file.topologyScore*7+file.relevance*4)*10)/10};
  }
  function canonicalMosaicProjection(pack){
    var files=(pack.files||[]).slice().sort(function(a,b){return String(a.id).localeCompare(String(b.id))||String(a.ref).localeCompare(String(b.ref));}),fileIds={},incoming={},outgoing={},bridgeCounts={},dataTargets={},outEdges={},inEdges={},dirs={};
    files.forEach(function(f){fileIds[f.id]=1;incoming[f.id]=f.incomingDegree||0;outgoing[f.id]=f.outgoingDegree||0;bridgeCounts[f.id]=0;dataTargets[f.id]={};dirs[f.id]=fileDir(f.ref);outEdges[f.id]={};inEdges[f.id]={};});
    (pack.edges||[]).forEach(function(e){if(fileIds[e.sourceId]&&fileIds[e.targetId]){outEdges[e.sourceId][e.targetId]=1;inEdges[e.targetId][e.sourceId]=1;}});
    (pack.dataEdges||[]).forEach(function(r){if(fileIds[r.sourceId]&&r.targetDataId){bridgeCounts[r.sourceId]=(bridgeCounts[r.sourceId]||0)+1;dataTargets[r.sourceId][r.targetDataId]=1;}});
    var normIn=normalizedCounts(incoming),normOut=normalizedCounts(outgoing),normBridge=normalizedCounts(bridgeCounts);
    files.forEach(function(f){f.normalizedInDegree=normIn[f.id]||0;f.normalizedOutDegree=normOut[f.id]||0;f.normalizedBridgeCount=normBridge[f.id]||0;f.dataBridgeCount=bridgeCounts[f.id]||0;f.topologyScore=f.normalizedInDegree+f.normalizedOutDegree+f.normalizedBridgeCount;});
    files.sort(function(a,b){return b.topologyScore-a.topologyScore||String(a.id).localeCompare(String(b.id))||String(a.ref).localeCompare(String(b.ref));});
    var seed=files[0],seedId=seed?seed.id:null,placed={},placedList=[],unplaced={},relationById={},openRadius=Math.ceil(Math.sqrt(files.length))*3,openCells=spiralCells(openRadius),openCellIndex={};
    openCells.forEach(function(c,i){openCellIndex[c.q+","+c.r]=i;});
    files.forEach(function(f){unplaced[f.id]=f;});
    function sharedDataCount(a,b){var A=dataTargets[a]||{},B=dataTargets[b]||{},n=0;Object.keys(A).forEach(function(k){if(B[k])n++;});return n;}
    function adjacency(a,b){if(!a||!b||a.id===b.id)return 0;return W_DIRECT_EDGE*(outEdges[a.id][b.id]?1:0)+W_REVERSE_EDGE*(outEdges[b.id][a.id]?1:0)+W_SHARED_DATA_BRIDGE*sharedDataCount(a.id,b.id)+W_SAME_DIRECTORY*(dirs[a.id]&&dirs[a.id]===dirs[b.id]?1:0)+W_TOPOLOGY_PRIOR*(b.topologyScore/3);}
    function addPlacedRelation(placedFile,candidate){var rel=relationById[candidate.id]||(relationById[candidate.id]={file:null,max:-1,sum:0}),score=adjacency(placedFile,candidate);rel.sum+=score;if(score>rel.max||score===rel.max&&String(placedFile.id).localeCompare(String(rel.file&&rel.file.id||""))<0){rel.max=score;rel.file=placedFile;}}
    function refreshRelations(placedFile){Object.keys(unplaced).forEach(function(id){addPlacedRelation(placedFile,unplaced[id]);});}
    function bestCandidate(){var best=null,bestRel=null;Object.keys(unplaced).forEach(function(id){var c=unplaced[id],rel=relationById[id],cmp=best?rel.max-bestRel.max||rel.sum-bestRel.sum||c.topologyScore-best.topologyScore||-String(c.id).localeCompare(String(best.id)):1;if(cmp>0){best=c;bestRel=rel;}});return {file:best,rel:bestRel};}
    function neighborScore(cell,candidate){var dirs6=[[1,0],[0,1],[-1,1],[-1,0],[0,-1],[1,-1]],score=0;dirs6.forEach(function(d){var n=placed[(cell.q+d[0])+","+(cell.r+d[1])];if(n)score+=adjacency(n,candidate);});return score;}
    function localDensity(cell){var dirs6=[[1,0],[0,1],[-1,1],[-1,0],[0,-1],[1,-1]],n=0;dirs6.forEach(function(d){if(placed[(cell.q+d[0])+","+(cell.r+d[1])])n++;});return n;}
    function lexGreater(a,b){for(var i=0;i<a.length;i++){if(a[i]!==b[i])return a[i]>b[i];}return false;}
    function nearestOpenCells(anchor){var origin=anchor||{q:0,r:0};for(var radius=0;radius<=openRadius*2;radius++){var ring=[];for(var dq=-radius;dq<=radius;dq++){var rMin=Math.max(-radius,-dq-radius),rMax=Math.min(radius,-dq+radius);for(var dr=rMin;dr<=rMax;dr++){if(Math.max(Math.abs(dq),Math.abs(dr),Math.abs(dq+dr))!==radius)continue;var c={q:dq+origin.q,r:dr+origin.r},key=c.q+","+c.r;if(openCellIndex[key]!=null&&!placed[key])ring.push(c);}}if(ring.length)return ring.sort(function(a,b){return openCellIndex[a.q+","+a.r]-openCellIndex[b.q+","+b.r];});}return [];}
    function bestOpenCell(candidate,anchor){var best=null,bestScore=null;nearestOpenCells(anchor).forEach(function(c){var ring=anchor?axialDistance(c,anchor):axialDistance(c,{q:0,r:0}),ns=neighborScore(c,candidate),density=Math.abs(localDensity(c)-3),hash=stableHash("cell",candidate.id,c.q,c.r)/4294967295,score=[-ring,ns,-density,-Math.abs(c.q)-Math.abs(c.r),-hash];if(!bestScore||lexGreater(score,bestScore)){best=c;bestScore=score;}});return best;}
    if(seed){seed.q=0;seed.r=0;placed["0,0"]=seed;placedList.push(seed);delete unplaced[seed.id];refreshRelations(seed);}
    while(Object.keys(unplaced).length){var pick=bestCandidate(),anchor=pick.rel&&pick.rel.file?pick.rel.file:{q:0,r:0},cell=bestOpenCell(pick.file,anchor);pick.file.q=cell.q;pick.file.r=cell.r;placed[cell.q+","+cell.r]=pick.file;placedList.push(pick.file);delete unplaced[pick.file.id];delete relationById[pick.file.id];refreshRelations(pick.file);}
    var maxRing=0;placedList.forEach(function(f){var w=latticeToWorld(f.q,f.r),vc=visualClassFor(f,seedId);f.fileId=f.id;f.x=w.x;f.y=w.y;f.visualClass=vc;f.relevance=f.id===seedId?1:f.topologyScore/3;f.ornamentParams=ornamentFor(f,vc);f.z=f.ornamentParams.zOffset;maxRing=Math.max(maxRing,axialDistance(f,{q:0,r:0}));});
    placedList.forEach(function(f){f.canonicalQ=f.q;f.canonicalR=f.r;f.canonicalX=f.x;f.canonicalY=f.y;f.canonicalZ=f.z;});
    var voidTiles=[];spiralCells(maxRing+1).forEach(function(c){if(!placed[c.q+","+c.r]){var w=latticeToWorld(c.q,c.r),h=stableHash("void",seedId,c.q,c.r);voidTiles.push({fileId:null,q:c.q,r:c.r,x:w.x,y:w.y,z:-1-(h%5)*.15,visualClass:"void",ornamentParams:{rings:1+(h%2),spokes:0,petals:0,brightness:.16+(h%7)/180,opacity:.24,zOffset:-1},hash:h});}});
    if(window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__)window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__.canonical_mosaic={seed_file_id:seedId,weights:{W_DIRECT_EDGE:W_DIRECT_EDGE,W_REVERSE_EDGE:W_REVERSE_EDGE,W_SHARED_DATA_BRIDGE:W_SHARED_DATA_BRIDGE,W_SAME_DIRECTORY:W_SAME_DIRECTORY,W_TOPOLOGY_PRIOR:W_TOPOLOGY_PRIOR},file_tiles:placedList.length,void_tiles:voidTiles.length};
    return {files:placedList,voidTiles:voidTiles,seedFileId:seedId,maxRing:maxRing};
  }
  function connectedComponents(files,edges){
    var ids={},adj={},seen={},out=[];files.forEach(function(f){ids[f.id]=1;adj[f.id]=[];});
    edges.forEach(function(e){if(ids[e.sourceId]&&ids[e.targetId]){adj[e.sourceId].push(e.targetId);adj[e.targetId].push(e.sourceId);}});
    files.forEach(function(f){if(seen[f.id])return;var q=[f.id],comp=[];seen[f.id]=1;while(q.length){var id=q.shift();comp.push(id);(adj[id]||[]).forEach(function(n){if(!seen[n]){seen[n]=1;q.push(n);}});}out.push(comp);});
    return out.sort(function(a,b){return b.length-a.length||String(a[0]).localeCompare(String(b[0]));});
  }
  // Viewer-only connectivity signal derived from VERIFIED DATA rays (file -> data object).
  // This is NOT a module/import edge and is never written back as one — it is layout evidence
  // for the "import-sparse but data-connected" case. Prefers application call-site rays
  // (evidence_grain==="app_call_site") and excludes pure DDL/migration declaration rays so a
  // migration file does not artificially glue the whole app together. Falls back to all
  // file->data rays only when no ray carries grain. General: no framework/table-name logic.
  function computeDataBridgeConnectivity(pack){
    var files=pack.files||[],rays=pack.dataEdges||[],fileIds={},n=files.length||1;
    files.forEach(function(f){fileIds[f.id]=1;});
    var grainAvailable=rays.some(function(r){return r.evidence_grain==="app_call_site"||r.access_layer==="application";});
    var fileToData={};
    rays.forEach(function(r){
      if(!r.sourceId||!r.targetDataId||!fileIds[r.sourceId])return;
      var isApp=r.evidence_grain==="app_call_site"||r.access_layer==="application";
      if(grainAvailable&&!isApp)return; // grain present -> app call-site rays only (excludes DDL)
      (fileToData[r.sourceId]||(fileToData[r.sourceId]={}))[r.targetDataId]=1;
    });
    var fids=Object.keys(fileToData),connected={},edgeCount=0;
    for(var i=0;i<fids.length;i++){for(var j=i+1;j<fids.length;j++){
      var A=fileToData[fids[i]],B=fileToData[fids[j]],shared=false,k;
      for(k in A){if(B[k]){shared=true;break;}}
      if(shared){edgeCount++;connected[fids[i]]=1;connected[fids[j]]=1;}
    }}
    var dataConnectedFileCount=Object.keys(connected).length,avgDataBridgeDegree=2*edgeCount/n,dataBridgeCoverage=dataConnectedFileCount/n;
    var score=Math.max(clamp01(avgDataBridgeDegree/4),dataBridgeCoverage);
    return {dataBridgeConnectivityScore:score,dataConnectedFileCount:dataConnectedFileCount,dataBridgeEdgeCount:edgeCount,avgDataBridgeDegree:avgDataBridgeDegree,dataBridgeCoverage:dataBridgeCoverage,dataBridgeGrainAvailable:grainAvailable};
  }
  function computeRepoVisualFingerprint(pack){
    var files=pack.files||[],edges=pack.edges||[],rays=pack.dataEdges||[],n=files.length||1,deg={},dirs={},roots={},depths=[],totalDeg=0,maxDeg=0,intra=0,bridged={};
    files.forEach(function(f){deg[f.id]=(f.incomingDegree||0)+(f.outgoingDegree||0);dirs[f.id]=fileDir(f.ref);roots[pathRoot(f.ref)]=1;depths.push(pathDepth(f.ref));totalDeg+=deg[f.id];maxDeg=Math.max(maxDeg,deg[f.id]);});
    edges.forEach(function(e){if(dirs[e.sourceId]&&dirs[e.sourceId]===dirs[e.targetId])intra++;});
    rays.forEach(function(r){if(r.sourceId)bridged[r.sourceId]=1;});
    var comps=connectedComponents(files,edges),sizes=comps.map(function(c){return c.length;}),degreeVals=Object.keys(deg).map(function(k){return deg[k];}).sort(function(a,b){return b-a;}),top10=degreeVals.slice(0,10).reduce(function(a,b){return a+b;},0),avgDegree=totalDeg/n,hub=top10/Math.max(1,totalDeg),central=maxDeg/Math.max(1,totalDeg),modularity=intra/Math.max(1,edges.length),dirBreadth=Object.keys(dirs).filter(Boolean).length/n,breadth=Object.keys(roots).length/Math.max(1,n),degree12=degreeVals.filter(function(v){return v===1||v===2;}).length/n,sparsity=1-clamp01(avgDegree/6),chain=clamp01(degree12*.62+(1-hub)*.2+(1-modularity)*.18);
    // Effective connectivity = best of module-import structure OR verified data-bridge structure.
    // A repo with zero module edges but strong file->table access (e.g. data-layer apps) is NOT
    // truly sparse; the old module-only sparsity wrongly classified it as nebula/scatter.
    var db=computeDataBridgeConnectivity(pack);
    var moduleConnectivityScore=clamp01(avgDegree/6),moduleOnlySparsityScore=1-moduleConnectivityScore;
    var effectiveConnectivityScore=Math.max(moduleConnectivityScore,db.dataBridgeConnectivityScore),effectiveSparsityScore=1-effectiveConnectivityScore;
    return {representedFileCount:files.length,inventoriedFileCount:(pack.coverage&&pack.coverage.files_inventoried)||undefined,moduleEdgeCount:edges.length,avgDegree:avgDegree,maxDegree:maxDeg,hubConcentration:hub,connectedComponentCount:comps.length,modularityScore:modularity,componentSizeEntropy:entropy(sizes),pathDepthMean:mean(depths),pathDepthVariance:variance(depths),directoryBreadthScore:dirBreadth,bridgeDensity:rays.length/Math.max(1,n),bridgedFileRatio:Object.keys(bridged).length/Math.max(1,n),dataObjectCount:(pack.data||[]).length,dataRayCount:rays.length,coverageRatio:pack.coverage&&pack.coverage.files_inventoried?files.length/pack.coverage.files_inventoried:undefined,partialExtraction:true,centralizationScore:central,chaininessScore:chain,breadthScore:breadth,sparsityScore:sparsity,moduleOnlySparsityScore:moduleOnlySparsityScore,moduleConnectivityScore:moduleConnectivityScore,dataBridgeConnectivityScore:db.dataBridgeConnectivityScore,effectiveConnectivityScore:effectiveConnectivityScore,effectiveSparsityScore:effectiveSparsityScore,dataConnectedFileCount:db.dataConnectedFileCount,dataBridgeEdgeCount:db.dataBridgeEdgeCount,avgDataBridgeDegree:db.avgDataBridgeDegree,dataBridgeCoverage:db.dataBridgeCoverage,dataBridgeGrainAvailable:db.dataBridgeGrainAvailable};
  }
  function chooseProjectionFamily(fp){
    // Sparse only when BOTH module-import AND verified data-bridge connectivity are weak.
    if(fp.partialExtraction&&fp.effectiveSparsityScore>.65)return"nebula";
    // Import-sparse but data-connected: the module-edge-derived family metrics below
    // (components / modularity / centralization / chaininess) are degenerate when there are
    // ~no module edges, so route to compact, which preserves the canonical shared-data +
    // same-directory clustering instead of scattering each file as a singleton component.
    if(fp.moduleConnectivityScore<.15&&fp.dataBridgeConnectivityScore>=.35)return"compact";
    if(fp.modularityScore>.62||fp.connectedComponentCount>=4)return"archipelago";
    if(fp.centralizationScore>.18||fp.hubConcentration>.42)return"basin";
    if(fp.pathDepthMean>5.5&&fp.pathDepthVariance>2)return"terrace";
    if(fp.breadthScore>.55||fp.directoryBreadthScore>.28)return"fan";
    if(fp.chaininessScore>.5)return"spine";
    return"compact";
  }
  function projectionBounds(files){var xs=files.map(function(f){return f.x;}),ys=files.map(function(f){return f.y;});return {xMin:Math.min.apply(null,xs),xMax:Math.max.apply(null,xs),yMin:Math.min.apply(null,ys),yMax:Math.max.apply(null,ys)};}
  function projectTilesByFamily(pack,modeRequested){
    var fp=computeRepoVisualFingerprint(pack),family=modeRequested==="auto"?chooseProjectionFamily(fp):modeRequested,seed=stableHash("projection",family,fp.representedFileCount,fp.moduleEdgeCount,fp.dataRayCount),files=(pack.files||[]),comps=connectedComponents(files,pack.edges||[]),compById={};
    comps.forEach(function(c,i){c.forEach(function(id){compById[id]=i;});});
    var roots={},rootList=[];files.forEach(function(f){var r=pathRoot(f.ref);if(!roots[r]){roots[r]=rootList.length;rootList.push(r);}});
    files.forEach(function(f,idx){
      var cq=f.canonicalQ!=null?f.canonicalQ:f.q,cr=f.canonicalR!=null?f.canonicalR:f.r,q=cq,r=cr,z=f.canonicalZ||0,depth=pathDepth(f.ref),rootIndex=roots[pathRoot(f.ref)]||0,h=(stableHash("proj-file",family,f.id,seed)%1000)/1000,comp=compById[f.id]||0;
      if(family==="basin"){var dist=axialDistance({q:cq,r:cr},{q:0,r:0}),ang=h*6.283,rad=(dist*.82+2.5*(1-clamp01(f.topologyScore/3)))*1.15;q=Math.round(Math.cos(ang)*rad);r=Math.round(Math.sin(ang)*rad);z+=clamp01(f.topologyScore/3)*8-dist*.08;}
      else if(family==="spine"){var order=idx-Math.floor(files.length/2),side=(stableHash("spine",f.id)%2?1:-1),off=Math.min(9,Math.abs(cr)+Math.abs(cq)%5);q=Math.round(order/3);r=side*Math.round(off+(depth%3));z+=Math.max(0,4-Math.abs(r)*.25);}
      else if(family==="archipelago"){var ca=comp/Math.max(1,comps.length)*6.283+(seed%31)/100,rad=comp===0?0:Math.ceil(Math.sqrt(comps[comp].length))*8+comp*3,oq=Math.round(Math.cos(ca)*rad),or=Math.round(Math.sin(ca)*rad);q=cq+oq;r=cr+or;z+=comp===0?2:0;}
      else if(family==="fan"){var lane=rootIndex-(rootList.length-1)/2,spread=Math.max(3,depth);q=depth*2+Math.round((cq%3));r=Math.round(lane*3+cr*.35+spread*.45);z+=depth*.28;}
      else if(family==="terrace"){var layer=depth,qoff=idx%Math.max(8,Math.ceil(Math.sqrt(files.length)));q=Math.round(qoff-Math.ceil(Math.sqrt(files.length))/2+cq*.22);r=layer*3+Math.round(cr*.18);z+=layer*.65;}
      else if(family==="nebula"){var island=compById[f.id]||0,ang=(stableHash("nebula",island,seed)%1000)/1000*6.283,rad=island===0?0:12+island*5;q=Math.round(cq*1.25+Math.cos(ang)*rad+(h-.5)*4);r=Math.round(cr*1.25+Math.sin(ang)*rad+(h-.5)*4);z+=clamp01(f.normalizedBridgeCount||0)*5;}
      var w=latticeToWorld(q,r);f.displayQ=q;f.displayR=r;f.displayX=w.x;f.displayY=w.y;f.displayZ=z;f.projectionFamily=family;
      setLayoutPositions([{fileId:f.id,x:w.x,y:w.y,z:z}],{invalidate:false});
    });
    // Honest layout basis: name WHICH connectivity drove the choice. Never imply import edges
    // exist when module edges are 0 — say "data-bridge connectivity" in that case.
    var layoutBasis=family==="nebula"?"no connectivity (sparse)":(fp.moduleConnectivityScore>=fp.dataBridgeConnectivityScore&&fp.moduleConnectivityScore>0?"module/import connectivity":(fp.dataBridgeConnectivityScore>0?"data-bridge connectivity":"directory/path structure"));
    var bounds=projectionBounds(files),diagnostics={modeRequested:modeRequested,familyResolved:family,layoutBasis:layoutBasis,moduleEdgeCount:fp.moduleEdgeCount,layoutSeed:String(seed),fingerprint:fp,projectedTileCount:files.length,projectionBounds:bounds,islandCount:family==="archipelago"?comps.length:0,voidRatio:0,familyParams:{families:["compact","basin","spine","archipelago","fan","terrace","nebula"]}};
    window.__AKASHA_PROJECTION_DIAGNOSTICS__=diagnostics;
    if(window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__)window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__.projection_diagnostics=diagnostics;
    return diagnostics;
  }
  projectionDiagnostics=projectTilesByFamily(PACK,projectionModeRequested);
  function applyDataStarAnchors(pack){
    var fileMap={},rayGroups={},anchorGroups={},anchored=0,unanchored=0;
    (pack.files||[]).forEach(function(f){fileMap[f.id]=f;});
    (pack.dataEdges||[]).forEach(function(r){if(fileMap[r.sourceId]&&r.targetDataId)(rayGroups[r.targetDataId]||(rayGroups[r.targetDataId]=[])).push(r);});
    (pack.data||[]).forEach(function(d){
      var rays=rayGroups[d.id]||[],weights={},total=0,sx=0,sy=0,sz=0,ids=[];
      rays.forEach(function(r){var f=fileMap[r.sourceId];if(!f)return;weights[f.id]=(weights[f.id]||0)+1;});
      Object.keys(weights).sort().forEach(function(id){var f=fileMap[id],w=weights[id];ids.push(id);total+=w;sx+=f.x*w;sy+=f.y*w;sz+=(f.z||0)*w;});
      if(total>0){
        d.anchorFileIds=ids;d.anchorX=sx/total;d.anchorY=sy/total;d.surfaceZ=sz/total;d.anchorZ=sz/total+16;d.placementMode="anchored-hover";anchored++;
        var key=Math.round(d.anchorX/26)+","+Math.round(d.anchorY/26);(anchorGroups[key]||(anchorGroups[key]=[])).push(d);
      }else{
        d.anchorFileIds=[];d.anchorX=0;d.anchorY=0;d.anchorZ=-999;d.placementMode="hidden-unanchored";unanchored++;
      }
    });
    Object.keys(anchorGroups).forEach(function(key){
      anchorGroups[key].sort(function(a,b){return String(a.id).localeCompare(String(b.id));}).forEach(function(d,i,arr){
        var off={x:0,y:0};if(i>0){var ring=Math.ceil(i/6),slot=(i-1)%6,ang=slot/6*6.283+((stableHash("data-anchor",d.id,key)%17)/17)*.5+ring*.4,rad=38+(ring-1)*30;off={x:Math.cos(ang)*rad,y:Math.sin(ang)*rad};}
        d.localOffsetX=off.x;d.localOffsetY=off.y;d.finalX=d.anchorX+off.x;d.finalY=d.anchorY+off.y;d.finalZ=d.anchorZ+(i%4)*3;d.x=d.finalX;d.y=d.finalY;d.z=d.finalZ-sky.position.z;d.footprintX=d.finalX;d.footprintY=d.finalY;d.footprintZ=(d.surfaceZ||0)+.55;
      });
    });
    window.__AKASHA_DATA_STAR_ANCHOR_DIAGNOSTICS__={dataStarPlacementMode:"anchored-hover",anchoredDataStars:anchored,unanchoredDataStars:unanchored,anchorGroups:Object.keys(anchorGroups).length,maxAnchorGroupSize:Object.keys(anchorGroups).reduce(function(m,k){return Math.max(m,anchorGroups[k].length);},0),orbitLayoutActive:false};
    if(window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__)window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__.data_star_anchor_diagnostics=window.__AKASHA_DATA_STAR_ANCHOR_DIAGNOSTICS__;
  }
  var rnd=mb(20260528),cc=$("cc"),scene=new THREE.Scene(); scene.fog=new THREE.FogExp2(0x2a0604,0.0011); // AMBIENT BUDGET: fog carries the depth attenuation (~0.6 at far edge) for tiles + arcs; stars/markers opt out via fog:false
  var camera=new THREE.PerspectiveCamera(55,innerWidth/innerHeight,0.1,4000),scaleRasterRatio=Math.min(devicePixelRatio||1,2),renderer=new THREE.WebGLRenderer({alpha:true,antialias:true,powerPreference:"high-performance"});
  renderer.outputEncoding=THREE.sRGBEncoding; // r134: explicit, deterministic color contract
  renderer.setSize(innerWidth,innerHeight); renderer.setPixelRatio(scaleRasterRatio); cc.appendChild(renderer.domElement);
  renderer.domElement.style.touchAction="none";renderer.domElement.style.cursor="grab";
  renderer.domElement.addEventListener("contextmenu",function(e){e.preventDefault();});
  var controls=null,maxZoomOutDistance=900;if(THREE.OrbitControls){controls=new THREE.OrbitControls(camera,renderer.domElement);controls.enableDamping=true;controls.dampingFactor=.08;controls.rotateSpeed=.75;controls.zoomSpeed=1.25;controls.panSpeed=.9;controls.enablePan=true;controls.screenSpacePanning=true;controls.minDistance=20;controls.maxDistance=maxZoomOutDistance;controls.target.set(0,0,20);}
  var qualityMode="auto",qualityRung="full",qualityLodBias=0,qualitySamples=[],qualityLastChange=performance.now(),qualityStableWindows=0,qualityChip=null,qualityPickerOptions={},qualityLastDecisionMetric="initial native DPR",qualityWindowEligibility="paused: entrance",qualityLastRenderCause="initial",qualityEligibleLastRenderedAt=0,qualitySamplingBlockedUntil=0,qualityAssemblyActive=false,qualityDecisionLog=[],qualityLifecycleLog=[],renderInvalidated=true,renderMotionUntil=performance.now()+22000,renderedFrameTimes=[],lastRenderedAt=0,idleRenderSkips=0,renderedFrameCount=0,motionKeepaliveFrameSkips=0,lastMotionKeepaliveRender=-Infinity,lastMotionKeepaliveDiag=-Infinity,lastMotionRegistryRefresh=-Infinity,motionRegistryLayers=[],pointerInteractionActive=false,lastMotionFrameAt=-Infinity,motionFrameUpdates=0,lastInteractionActive=false;
  function qualityRatio(rung){return rung==="potato"?.66:rung==="standard"?Math.max(.85,Math.min((devicePixelRatio||1)*.85,1.5)):Math.min(devicePixelRatio||1,2);}
  // QUALITY_POLICY_V2_BEGIN: pure window policy, shared by runtime and replay tests.
  var QUALITY_POLICY={windowSize:90,cooldownMs:3000,pressureWindows:2,healthyWindows:3,quietMs:8000,probeIntervalMs:15000,probeFrames:30,probeTimeoutMs:2000};
  function qualityDecisionForWindow(rung,p95,avg,upgradeStreak,downgradeStreak){
    var pressure=(rung==="full"&&avg>22)||(rung==="standard"&&avg>30),healthy=(rung==="potato"&&avg<20&&p95<24)||(rung==="standard"&&avg<18&&p95<22);
    var down=pressure?(downgradeStreak||0)+1:0,up=healthy?(upgradeStreak||0)+1:0,next=rung,reason=null;
    if(down>=QUALITY_POLICY.pressureWindows){next=rung==="full"?"standard":"potato";reason="sustained_average_pressure";}
    else if(up>=QUALITY_POLICY.healthyWindows){next=rung==="potato"?"standard":"full";reason="active_recovery";}
    return {next:next,upgradeStreak:up,downgradeStreak:down,reason:reason,tailLatencyMs:p95,jankPressure:p95>(rung==="standard"?38:28)};
  }
  function qualityProbeHealthy(target,avg,p95){return target==="full"?avg<22&&p95<28:avg<30&&p95<38;}
  // QUALITY_POLICY_V2_END
  var qualityPressureWindows=0,qualityAvgFrameMs=0,qualityP95FrameMs=0,qualityJankPressure=false,qualityLastEligibleAt=performance.now(),qualityLastProbeAt=-Infinity,qualityProbe=null,qualityProbeState="idle",qualityProbeLog=[];
  var qualityMaintenanceActive=false,qualityMaintenanceInvalidations=0;
  function invalidateRender(ms){
    // Settled-frame maintenance submits its changes in this frame; it is not a
    // new animation. Repeated empty tint/selection refresh must not extend the
    // active clock forever and starve a quiet recovery probe.
    if(qualityMaintenanceActive){qualityMaintenanceInvalidations++;renderInvalidated=true;return;}
    if(qualityProbe)cancelQualityProbe("scene_invalidated");renderInvalidated=true;if(ms)renderMotionUntil=Math.max(renderMotionUntil,performance.now()+ms);
  }
  function writeChanged(object,key,value){if(object[key]!==value)object[key]=value;}
  function updateQualityChip(){
    if(!qualityChip)return;
    var selected=qualityMode==="auto"?"auto":qualityMode,label=(qualityMode==="auto"?"Auto / "+qualityRung:qualityMode[0].toUpperCase()+qualityMode.slice(1))+" · "+scaleRasterRatio.toFixed(2)+"x";
    Object.keys(qualityPickerOptions).forEach(function(key){writeChanged(qualityPickerOptions[key],"textContent",key===selected?label:key==="auto"?"Auto":key[0].toUpperCase()+key.slice(1));});
    writeChanged(qualityChip,"value",selected);
    writeChanged(qualityChip,"title","last decision: "+qualityLastDecisionMetric+" · window "+qualityWindowEligibility+" · samples "+qualitySamples.length+"/90");
    writeChanged(qualityChip.dataset,"windowEligible",String(qualityWindowEligibility==="eligible"));
    writeChanged(qualityChip.dataset,"sampleCount",String(qualitySamples.length));
    writeChanged(qualityChip.dataset,"lastDecisionMetric",qualityLastDecisionMetric);
    writeChanged(qualityChip.dataset,"lastRenderCause",qualityLastRenderCause);
    writeChanged(qualityChip.dataset,"pressureWindowCount",String(qualityPressureWindows));
    writeChanged(qualityChip.dataset,"upgradeStreak",String(qualityStableWindows));
    writeChanged(qualityChip.dataset,"tailLatencyMs",String(qualityP95FrameMs));
    writeChanged(qualityChip.dataset,"jankPressure",String(qualityJankPressure));
    writeChanged(qualityChip.dataset,"probeState",qualityProbeState);
  }
  function clearQualityWindows(now){qualitySamples=[];qualityStableWindows=0;qualityPressureWindows=0;qualityEligibleLastRenderedAt=0;qualityLastEligibleAt=now;}
  function resetQualitySampling(reason,holdMs){cancelQualityProbe(reason);clearQualityWindows(performance.now());qualityWindowEligibility="paused: "+reason;qualitySamplingBlockedUntil=Math.max(qualitySamplingBlockedUntil,performance.now()+(holdMs||0));qualityLifecycleLog.push({at:performance.now(),reason:reason,holdMs:holdMs||0});if(qualityLifecycleLog.length>64)qualityLifecycleLog.shift();updateQualityChip();}
  function applyQualityRatio(rung){scaleRasterRatio=qualityRatio(rung);renderer.setPixelRatio(scaleRasterRatio);renderer.setSize(innerWidth,innerHeight,false);}
  function setQualityRung(rung,reason){
    if(rung!=="potato"&&rung!=="standard"&&rung!=="full")return;
    cancelQualityProbe("mode_or_rung_change");
    var priorRung=qualityRung,oldRatio=qualityRatio(priorRung),now=performance.now(),evidence={avgFrameMs:qualityAvgFrameMs,p95FrameMs:qualityP95FrameMs,eligibleSamples:qualitySamples.length,downgradeStreak:qualityPressureWindows,upgradeStreak:qualityStableWindows};
    qualityRung=rung;qualityLodBias=rung==="potato"?1:0;applyQualityRatio(rung);qualityLastChange=now;clearQualityWindows(now);
    gridG.visible=rung!=="potato";scene.fog.density=rung==="full"?.0011:.0007;qualityLastDecisionMetric=reason||qualityLastDecisionMetric;
    qualityDecisionLog.push({at:now,from:priorRung,to:rung,oldPixelRatio:oldRatio,pixelRatio:scaleRasterRatio,mode:qualityMode,reason:qualityLastDecisionMetric,evidence:evidence,framebuffer:[renderer.domElement.width,renderer.domElement.height]});if(qualityDecisionLog.length>64)qualityDecisionLog.shift();updateQualityChip();invalidateRender(1200);
  }
  function installQualityChip(){var host=document.getElementById("ms-lens")||document.getElementById("map-strip")||$("ms-lens");if(!host)return;var prior=document.getElementById("ak-quality-rung");if(prior)prior.remove();qualityChip=document.createElement("select");qualityChip.id="ak-quality-rung";qualityChip.setAttribute("aria-label","Map quality mode");[{value:"auto",label:"Auto"},{value:"full",label:"Full"},{value:"standard",label:"Standard"},{value:"potato",label:"Potato"}].forEach(function(row){var option=document.createElement("option");option.value=row.value;option.textContent=row.label;qualityPickerOptions[row.value]=option;qualityChip.appendChild(option);});qualityChip.addEventListener("change",function(){qualityMode=qualityChip.value;setQualityRung(qualityMode==="auto"?qualityRung:qualityMode,qualityMode==="auto"?"auto resumed":"manual hard pin");});host.appendChild(qualityChip);setQualityRung("full","initial native DPR");}
  function tuneQuality(now){
    if(qualityMode!=="auto"||qualityProbe||qualityWindowEligibility!=="eligible"||qualitySamples.length<QUALITY_POLICY.windowSize||now-qualityLastChange<QUALITY_POLICY.cooldownMs)return;
    var sorted=qualitySamples.slice().sort(function(a,b){return a-b;}),p95=sorted[Math.floor(sorted.length*.95)]||0,avg=qualitySamples.reduce(function(a,b){return a+b;},0)/qualitySamples.length,decision=qualityDecisionForWindow(qualityRung,p95,avg,qualityStableWindows,qualityPressureWindows);
    qualityAvgFrameMs=avg;qualityP95FrameMs=p95;qualityJankPressure=decision.jankPressure;qualityStableWindows=decision.upgradeStreak;qualityPressureWindows=decision.downgradeStreak;
    if(decision.next!==qualityRung)setQualityRung(decision.next,decision.reason);else{qualitySamples=[];updateQualityChip();}
  }
  function qualityTelemetry(){return{qualityMode:qualityMode,qualityTier:qualityRung,pixelRatio:scaleRasterRatio,avgFrameMs:qualityAvgFrameMs,p95FrameMs:qualityP95FrameMs,tailLatencyMs:qualityP95FrameMs,jankPressure:qualityJankPressure,eligibleSamples:qualitySamples.length,downgradeStreak:qualityPressureWindows,pressureWindowCount:qualityPressureWindows,upgradeStreak:qualityStableWindows,cooldownRemaining:Math.max(0,QUALITY_POLICY.cooldownMs-(performance.now()-qualityLastChange)),lastTransitionAt:qualityLastChange,lastProbeAt:isFinite(qualityLastProbeAt)?qualityLastProbeAt:null,lastTransitionReason:qualityLastDecisionMetric,probeState:qualityProbeState,probeFrames:qualityProbe?qualityProbe.samples.length:0,probeTarget:qualityProbe?qualityProbe.target:null,lastEligibleAt:qualityLastEligibleAt,decisionLog:qualityDecisionLog.slice(),probeLog:qualityProbeLog.slice()};}
  function finishQualityProbe(success,reason){
    if(!qualityProbe)return;
    var p=qualityProbe,now=performance.now(),sorted=p.samples.slice().sort(function(a,b){return a-b;}),avg=p.samples.length?p.samples.reduce(function(a,b){return a+b;},0)/p.samples.length:0,p95=sorted[Math.floor(sorted.length*.95)]||0;
    qualityProbe=null;qualityProbeState=reason;qualityLastProbeAt=now;
    qualityProbeLog.push({at:now,startedAt:p.startedAt,from:p.from,target:p.target,reason:reason,frames:p.samples.length,avgFrameMs:avg,p95FrameMs:p95,positionCommitsBefore:p.positionCommits,positionCommitsAfter:positionPerformance.commitRefreshes,flowState:flowPreparationState});if(qualityProbeLog.length>32)qualityProbeLog.shift();
    if(success){qualityAvgFrameMs=avg;qualityP95FrameMs=p95;qualityJankPressure=p95>(p.target==="standard"?38:28);setQualityRung(p.target,"idle_probe_recovery");}
    else{applyQualityRatio(p.from);qualityLastChange=now;qualityLastDecisionMetric=reason;clearQualityWindows(now);renderInvalidated=true;updateQualityChip();}
  }
  function cancelQualityProbe(reason){if(qualityProbe)finishQualityProbe(false,"idle_probe_cancelled:"+reason);}
  function qualityProbeBlocked(now,interaction,assembly){return document.hidden||assembly||now<qualitySamplingBlockedUntil||interaction||positionMotionActive()||flowPreparationState==="computing"||!!akActivePlan||fullRenderDiagnostics||!!(callsVeins&&callsVeins.hasMotion());}
  function maybeQualityProbe(now,interaction,assembly){
    var blocked=qualityProbeBlocked(now,interaction,assembly);
    if(qualityProbe){if(blocked)cancelQualityProbe("lifecycle_or_work");else if(now-qualityProbe.startedAt>=QUALITY_POLICY.probeTimeoutMs)finishQualityProbe(false,"idle_probe_failed");return;}
    if(qualityMode!=="auto"||qualityRung==="full"||blocked||now-qualityLastChange<QUALITY_POLICY.cooldownMs||now-qualityLastEligibleAt<QUALITY_POLICY.quietMs||now-qualityLastProbeAt<QUALITY_POLICY.probeIntervalMs)return;
    qualityLastProbeAt=now;qualityProbeState="running";qualityProbe={from:qualityRung,target:qualityRung==="potato"?"standard":"full",startedAt:now,lastAt:0,samples:[],positionCommits:positionPerformance.commitRefreshes};clearQualityWindows(now);
    // Probe only framebuffer capacity: keep the settled geometry/LOD and freeze auxiliary rebuilds.
    applyQualityRatio(qualityProbe.target);renderInvalidated=true;updateQualityChip();
  }
  function sampleQualityProbe(now){if(!qualityProbe)return;var p=qualityProbe;if(p.lastAt){var dt=now-p.lastAt;if(dt>=250){finishQualityProbe(false,"idle_probe_failed");return;}p.samples.push(dt);}p.lastAt=now;if(p.samples.length>=QUALITY_POLICY.probeFrames){var sorted=p.samples.slice().sort(function(a,b){return a-b;}),avg=p.samples.reduce(function(a,b){return a+b;},0)/p.samples.length;finishQualityProbe(qualityProbeHealthy(p.target,avg,sorted[Math.floor(sorted.length*.95)]),qualityProbeHealthy(p.target,avg,sorted[Math.floor(sorted.length*.95)])?"idle_probe_recovery":"idle_probe_failed");}}
  if(controls)controls.addEventListener("change",function(){invalidateRender(900);});
  var AK_COLORS={giltPrimary:0xd9af55,giltAccent:0xf4d98a,giltDim:0x9c7327,oxblood:0x440200,oxbloodDeep:0x2a0604,oxbloodLow:0x2a0100,oxbloodHigh:0x5d222c,tamasVoid:0x0a0101,rayGold:0xc9943f};
  var DIM=new THREE.Color(AK_COLORS.giltDim),RAY=new THREE.Color(AK_COLORS.rayGold),GILT=new THREE.Color(AK_COLORS.giltPrimary);
  var sys=new THREE.Group(),floor=new THREE.Group(),gridG=new THREE.Group(),rayG=new THREE.Group(),dataRayG=new THREE.Group(),sky=new THREE.Group(),dataCueG=new THREE.Group(),facetG=new THREE.Group(),extG=new THREE.Group();scene.add(sys);sys.add(floor);floor.add(gridG);sys.add(dataRayG);sys.add(rayG);sys.add(sky);sys.add(dataCueG);sys.add(facetG);sys.add(extG);sky.position.z=70;
  installQualityChip();
  var fileMeshes=[],fileOrnaments=[],fileSpinOverlays=[],starMeshes=[],dataFootprints=[],dataGlows=[],dataTethers=[],dataRayLines=[],facetBadges=[],fileById={},dataById={},meshById={},starById={},selectedId=null,selectedKind=null,allThreads=false,showAllDataRays=false,showControlOverlay=false,showScalabilityOverlay=false,showClientOverlay=false,showReviewOverlay=false,motionEnabled=AKASHA_MOTION_V1.enabled,visibleDataRays=[],hiddenDataRayCount=0,dataRayDrawMode="data_rays_hidden_until_selection",textureCache={},innerTextureCache={},innerMaterialCache={},materialCache={},bodyMaterialCache={},starTextureCache={},footprintTextureCache={},glowTextureCache={},generatedTextureCount=0,filePlaneGeometry=new THREE.PlaneGeometry(MOSAIC_CELL_SIDE,MOSAIC_CELL_SIDE),fileBodyGeometry=new THREE.PlaneGeometry(MOSAIC_CELL_SIDE*MOSAIC_FACE_SCALE,MOSAIC_CELL_SIDE*MOSAIC_FACE_SCALE),innerOrnamentGeometry=new THREE.PlaneGeometry(MOSAIC_CELL_SIDE*.72,MOSAIC_CELL_SIDE*.72),backgroundPlane=null,lastLodLevel=-1,lastPerfUpdate=0,lastMotionDiagUpdate=0,lastScaleMotionUpdate=-Infinity,lastScaleInstanceSync=-Infinity,lastScaleAuxUpdate=-Infinity,lastScaleRender=-Infinity,scaleInstancingActive=(PACK.files||[]).length>34,scaleInstanceGroups=[],scaleAnnotationGroups=[],scaleAnnotationPick=[],scaleAtlasTextures=[];
  var motionTiles=[],motionOrnaments=[],motionContextPulses=[],motionStars=[],motionRays=[],callsVeins=null,submittedBodyPositions={};
  var raysByFileId={},raysByDataObjectId={},rayById={},rpcByFileRef={};
  applyDataStarAnchors(PACK);
  updateHud(PACK);
  function tileState(n){if(n.visualClass==="void")return"tamas";if(n.visualClass==="context")return"avyakta";return"vyakta";}
  function frameTex(n){
    if(window.AK_HONESTY&&AK_HONESTY.mode==="old")return frameTex_old(n);
    // MATERIAL CHANNEL: evidence only. present = solid rim, full weight; empty = dashed, dim.
    var ev=evidenceStateForFileTile(n),empty=ev==="empty",callsOnly=n.visual_role_hint==="calls_evidence_surface",cache=frameTex._c||(frameTex._c={}),key=ev+(callsOnly?"|calls":"");if(cache[key])return cache[key];
    var c=document.createElement("canvas");c.width=c.height=256;var x=c.getContext("2d"),cx=128,cy=128;x.clearRect(0,0,256,256);
    function openRect(x0,y0,x1,y1,gap){x.beginPath();x.moveTo(x0+gap,y0);x.lineTo(x1-gap,y0);x.moveTo(x1,y0+gap);x.lineTo(x1,y1-gap);x.moveTo(x1-gap,y1);x.lineTo(x0+gap,y1);x.moveTo(x0,y1-gap);x.lineTo(x0,y0+gap);x.stroke();}
    if(empty){
      x.strokeStyle="rgba(156,115,39,.34)";x.lineWidth=1.6;x.setLineDash([5,9]);x.strokeRect(7,7,242,242);
      x.save();x.translate(cx,cy);x.rotate(Math.PI/4);x.strokeStyle="rgba(156,115,39,.30)";x.lineWidth=1.6;x.strokeRect(-91,-91,182,182);x.restore();x.setLineDash([]);
    }else if(callsOnly){
      // E3 annex C3: calls-only tile — OPEN-CORNER frame variant. Same gold, weight, opacity
      // as normal present frames; corners open, greek-key omitted. Distinction without demotion.
      x.strokeStyle="rgba(217,175,85,.92)";x.lineWidth=3;openRect(7,7,249,249,26);
      x.save();x.translate(cx,cy);x.rotate(Math.PI/4);x.lineWidth=2.8;openRect(-91,-91,91,91,20);x.restore();
    }else{
      x.strokeStyle="rgba(217,175,85,.92)";x.lineWidth=3;x.strokeRect(7,7,242,242);
      x.save();x.translate(cx,cy);x.rotate(Math.PI/4);x.strokeStyle="rgba(217,175,85,.92)";x.lineWidth=2.8;x.strokeRect(-91,-91,182,182);x.restore();
    }
    var tex=new THREE.CanvasTexture(c);tex.anisotropy=renderer.capabilities.getMaxAnisotropy();cache[key]=tex;return tex;
  }
  function frameMaterial(n){if(window.AK_HONESTY&&AK_HONESTY.mode==="old")return frameMaterial_old(n);var ev=evidenceStateForFileTile(n),callsOnly=n.visual_role_hint==="calls_evidence_surface",key=ev+(callsOnly?"|calls":""),op=ev==="empty"?.4:1,cache=frameMaterial._c||(frameMaterial._c={});if(cache[key])return cache[key];return cache[key]=new THREE.MeshBasicMaterial({map:frameTex(n),transparent:true,opacity:op,side:THREE.DoubleSide,depthWrite:false});}
  function fileTex(n){
    if(window.AK_HONESTY&&AK_HONESTY.mode==="old")return fileTex_old(n);
    // MATERIAL CHANNEL: evidence only. Mandala content (rings/spokes/petals) is per-file
    // structure, not importance. Styling (dash/weight/alpha/fill) keys on evidence alone.
    var p=n.ornamentParams||{},ev=evidenceStateForFileTile(n),empty=ev==="empty";
    var rings=Math.min(6,p.rings||0),spokes=Math.min(18,p.spokes||0),petals=Math.min(16,p.petals||0);
    var spins=!empty;
    var key=empty?"empty":((spins?"present-spin|":"present|")+rings+"|"+spokes+"|"+petals);if(textureCache[key])return textureCache[key];
    var c=document.createElement("canvas");c.width=c.height=256;var x=c.getContext("2d"),cx=128,cy=128,maxR=118;x.clearRect(0,0,256,256);
    if(empty){
      // empty lattice cell in the CURRENT projection (not proof no structure exists here):
      // dashed, hollow, dim, steady, and visibly distinct from placed tiles.
      x.strokeStyle="rgba(156,115,39,.40)";x.lineWidth=1.6;x.setLineDash([5,9]);x.beginPath();x.arc(cx,cy,maxR,0,6.283);x.stroke();x.setLineDash([]);
      var tex0=new THREE.CanvasTexture(c);tex0.anisotropy=renderer.capabilities.getMaxAnisotropy();textureCache[key]=tex0;generatedTextureCount++;return tex0;
    }
    // present: every placed tile gets the SAME solid, full-alpha, filled material treatment.
    x.strokeStyle="rgba(217,175,85,.95)";x.lineWidth=3;x.beginPath();x.arc(cx,cy,maxR,0,6.283);x.stroke();
    x.strokeStyle="rgba(156,115,39,.85)";x.lineWidth=1.4;for(var i=0;i<Math.max(1,rings);i++){var rr=30+i*18;if(rr<maxR){x.beginPath();x.arc(cx,cy,rr,0,6.283);x.stroke();}}
    // Spin-eligible tiles: rotation-visible parts (spokes/petals) live ONLY on the rotating
    // _spinOverlay; the static ornament keeps just the rotation-invariant frame + rings,
    // otherwise the same mandala renders twice (once static here, once spinning above).
    if(!spins){
    x.strokeStyle="rgba(156,115,39,.8)";x.lineWidth=1.2;for(var s=0;s<Math.max(1,spokes);s++){var a=s/Math.max(1,spokes)*6.283;x.beginPath();x.moveTo(cx+Math.cos(a)*10,cy+Math.sin(a)*10);x.lineTo(cx+Math.cos(a)*maxR,cy+Math.sin(a)*maxR);x.stroke();}
    x.strokeStyle="rgba(217,175,85,.92)";x.lineWidth=1.6;var petalCount=Math.max(3,petals);for(var pet=0;pet<petalCount;pet++){var pa=pet/petalCount*6.283;x.save();x.translate(cx,cy);x.rotate(pa);x.beginPath();x.moveTo(0,20);x.quadraticCurveTo(20,50,0,Math.min(98,maxR-10));x.quadraticCurveTo(-20,50,0,20);x.stroke();x.restore();}
    }
    x.fillStyle="#f4d98a";x.beginPath();x.arc(cx,cy,6,0,6.283);x.fill();
    for(var boss=0;boss<4;boss++){var ba=boss*Math.PI/2;x.beginPath();x.arc(cx+Math.cos(ba)*maxR,cy+Math.sin(ba)*maxR,3.5,0,6.283);x.fill();}
    x.fillStyle="#f4d98a";x.beginPath();x.moveTo(cx,cy-maxR-2);x.lineTo(cx-8,cy-maxR+15);x.lineTo(cx+8,cy-maxR+15);x.closePath();x.fill();x.strokeStyle="#fff6dd";x.lineWidth=1.4;x.stroke();
    var tex=new THREE.CanvasTexture(c);tex.anisotropy=renderer.capabilities.getMaxAnisotropy();textureCache[key]=tex;generatedTextureCount++;return tex;
  }
  function innerOrnamentTex(n){
    // The rotating overlay is the ONLY mandala on spin tiles: EXACT encoded rings/spokes/petals
    // (same caps as fileTex — counts unbucketed). Visual density comes from deterministic echo
    // hairlines per element (index-derived offsets, no Math.random). 512px canvas for crispness.
    var p=n.ornamentParams||{},vc=n.visualClass||"context",rings=Math.min(6,p.rings||0),spokes=Math.min(18,p.spokes||0),petals=Math.min(16,p.petals||0),key="inner|"+vc+"|"+rings+"|"+spokes+"|"+petals;if(innerTextureCache[key])return innerTextureCache[key];
    var c=document.createElement("canvas"),x;c.width=c.height=512;x=c.getContext("2d");x.scale(2,2);var cx=128,cy=128,maxR=106,full=vc==="focal"||vc==="high";x.clearRect(0,0,256,256);
    // Enlarge the whole mandala so its outer circle lands at 124/128 of the texture — combined
    // with mesh scale 1.32 (on the .72 geometry) the bounding circle coincides with the static
    // ornament's outer circle (118/128 of the full tile plane), tangent to the frame's inner edge.
    var kk=124/106;x.translate(cx,cy);x.scale(kk,kk);x.translate(-cx,-cy);
    x.strokeStyle=full?"rgba(244,190,92,.92)":"rgba(226,164,66,.82)";x.lineWidth=full?2.6:1.9;x.beginPath();x.arc(cx,cy,maxR,0,6.283);x.stroke();
    x.strokeStyle="rgba(194,128,40,.66)";x.lineWidth=1.2;for(var i=0;i<Math.max(1,rings);i++){var rr=28+i*16;if(rr<maxR){x.beginPath();x.arc(cx,cy,rr,0,6.283);x.stroke();}}
    var spokeN=Math.max(1,spokes),echoSpoke="rgba(226,164,66,.34)";
    for(var s=0;s<spokeN;s++){var a=s/spokeN*6.283;
      x.strokeStyle="rgba(226,164,66,.84)";x.lineWidth=1.55;x.beginPath();x.moveTo(cx+Math.cos(a)*13,cy+Math.sin(a)*13);x.lineTo(cx+Math.cos(a)*maxR,cy+Math.sin(a)*maxR);x.stroke();
      for(var e=0;e<2;e++){var off=(e===0?1:-1)*(.014+((s*7+e*3)%3)*.005),ae=a+off;x.strokeStyle=echoSpoke;x.lineWidth=.7;x.beginPath();x.moveTo(cx+Math.cos(ae)*16,cy+Math.sin(ae)*16);x.lineTo(cx+Math.cos(ae)*(maxR-4),cy+Math.sin(ae)*(maxR-4));x.stroke();}}
    var petalCount=Math.max(3,petals),mainPetal=full?"rgba(244,190,92,.90)":"rgba(226,164,66,.82)",echoPetal=full?"rgba(244,190,92,.38)":"rgba(226,164,66,.34)";
    for(var pet=0;pet<petalCount;pet++){var pa=pet/petalCount*6.283;
      x.save();x.translate(cx,cy);x.rotate(pa);x.strokeStyle=mainPetal;x.lineWidth=2.5;x.beginPath();x.moveTo(0,20);x.quadraticCurveTo(18,48,0,92);x.quadraticCurveTo(-18,48,0,20);x.stroke();x.restore();
      for(var pe=0;pe<2;pe++){var poff=(pe===0?1:-1)*(.020+((pet*5+pe*2)%3)*.008),ps=.90+((pet*3+pe)%3)*.05;
        x.save();x.translate(cx,cy);x.rotate(pa+poff);x.scale(ps,ps);x.strokeStyle=echoPetal;x.lineWidth=1.4;x.beginPath();x.moveTo(0,20);x.quadraticCurveTo(18,48,0,92);x.quadraticCurveTo(-18,48,0,20);x.stroke();x.restore();}}
    x.fillStyle=full?"rgba(244,190,92,.94)":"rgba(226,164,66,.88)";x.beginPath();x.arc(cx,cy,5,0,6.283);x.fill();
    var tex=new THREE.CanvasTexture(c);tex.anisotropy=renderer.capabilities.getMaxAnisotropy();innerTextureCache[key]=tex;generatedTextureCount++;return tex;
  }
  function innerOrnamentMaterial(n){var op=n.visualClass==="focal"?.88:n.visualClass==="high"?.78:.68,key=(n.visualClass||"context")+"|"+op+"|"+(n.ornamentParams&&JSON.stringify(n.ornamentParams)||"");if(innerMaterialCache[key])return innerMaterialCache[key];innerMaterialCache[key]=new THREE.MeshBasicMaterial({map:innerOrnamentTex(n),transparent:true,opacity:op,side:THREE.DoubleSide,depthWrite:false});return innerMaterialCache[key];}
  function ornamentMaterial(n){
    if(window.AK_HONESTY&&AK_HONESTY.mode==="old")return ornamentMaterial_old(n);
    // MATERIAL CHANNEL: opacity floor keys on evidence only (present = full, empty = low).
    var p=n.ornamentParams||{},ev=evidenceStateForFileTile(n),spins=ev!=="empty",key=ev+"|"+(spins?"spin":"stat")+"|"+(p.rings||0)+"|"+(p.spokes||0)+"|"+(p.petals||0);if(materialCache[key])return materialCache[key];
    var op=ev==="empty" ? .4 : 1;
    materialCache[key]=new THREE.MeshBasicMaterial({map:fileTex(n),transparent:true,opacity:op,side:THREE.DoubleSide,depthWrite:false});return materialCache[key];
  }
  function bodyMaterial(n){
    if(window.AK_HONESTY&&AK_HONESTY.mode==="old")return bodyMaterial_old(n);
    // MATERIAL CHANNEL: backing color + opacity key on evidence only. Every placed tile is
    // equally solid; importance is expressed in SPACE (z-height, breath, spin), never here.
    var ev=evidenceStateForFileTile(n),key=ev;if(bodyMaterialCache[key])return bodyMaterialCache[key];
    var color=ev==="empty"?0x160202:AK_COLORS.oxblood;
    var opacity=ev==="empty" ? .42 : 1;
    bodyMaterialCache[key]=new THREE.MeshBasicMaterial({color:color,transparent:opacity<1,opacity:opacity,side:THREE.DoubleSide});
    return bodyMaterialCache[key];
  }
  // ---- LEGACY (OLD) material path: importance mixed into material. Kept ONLY for the dev A/B. ----
  function frameTex_old(n){
    var vc=n.visualClass||"context",voided=vc==="void",context=vc==="context",full=vc==="focal"||vc==="high",cache=frameTex._c||(frameTex._c={}),key="old|"+vc;if(cache[key])return cache[key];
    var c=document.createElement("canvas");c.width=c.height=256;var x=c.getContext("2d"),cx=128,cy=128;x.clearRect(0,0,256,256);
    x.strokeStyle=voided?"rgba(156,115,39,.38)":(full?"rgba(244,217,138,.98)":(vc==="active"?"rgba(217,175,85,.82)":"rgba(156,115,39,.62)"));x.lineWidth=full?4:context?2:3;x.strokeRect(7,7,242,242);
    x.save();x.translate(cx,cy);x.rotate(Math.PI/4);x.strokeStyle=voided?"rgba(156,115,39,.34)":(full?"rgba(244,217,138,.98)":(vc==="active"?"rgba(217,175,85,.82)":"rgba(156,115,39,.58)"));x.lineWidth=full?3.4:context?2:2.8;x.strokeRect(-91,-91,182,182);x.restore();
    var tex=new THREE.CanvasTexture(c);tex.anisotropy=renderer.capabilities.getMaxAnisotropy();cache[key]=tex;return tex;
  }
  function frameMaterial_old(n){var vc=n.visualClass||"context",op=vc==="void"?.48:vc==="context"?.86:vc==="active"?.94:1,cache=frameMaterial._c||(frameMaterial._c={}),k="old|"+vc;if(cache[k])return cache[k];return cache[k]=new THREE.MeshBasicMaterial({map:frameTex(n),transparent:true,opacity:op,side:THREE.DoubleSide,depthWrite:false});}
  function fileTex_old(n){
    var p=n.ornamentParams||{},vc=n.visualClass||"context",ringBucket=Math.min(6,p.rings||0),spokeBucket=Math.min(6,Math.ceil((p.spokes||0)/3)),petalBucket=Math.min(6,Math.ceil((p.petals||0)/3)),brightBucket=Math.round((p.brightness||0)*8),key="old|"+vc+"|"+ringBucket+"|"+spokeBucket+"|"+petalBucket+"|"+brightBucket;if(textureCache[key])return textureCache[key];
    var c=document.createElement("canvas");c.width=c.height=256;var x=c.getContext("2d"),cx=128,cy=128,voided=vc==="void",context=vc==="context",full=vc==="focal"||vc==="high";
    x.clearRect(0,0,256,256);
    var mainAlpha=voided ? .38 : context ? .56 : vc==="active" ? .78 : .98,dimAlpha=voided ? .34 : context ? .48 : vc==="active" ? .72 : .94;
    var maxR=full?126:(vc==="active"?121:(context?112:96));
    x.strokeStyle=full?"rgba(244,217,138,1)":(vc==="active"?"rgba(217,175,85,.84)":"rgba(156,115,39,.62)");x.lineWidth=full?4:(vc==="active"?3:2);x.setLineDash(voided?[5,9]:(context?[5,7]:[]));x.beginPath();x.arc(cx,cy,maxR,0,6.283);x.stroke();x.setLineDash([]);
    x.strokeStyle="rgba(156,115,39,"+dimAlpha+")";x.lineWidth=context?1.2:1.6;for(var i=0;i<Math.max(1,ringBucket);i++){var rr=30+i*(full?20:17);if(rr<maxR){x.beginPath();x.arc(cx,cy,rr,0,6.283);x.stroke();}}
    x.strokeStyle="rgba(156,115,39,"+dimAlpha+")";x.lineWidth=context?1:1.4;x.setLineDash(context||voided?[2,6]:[1,3]);for(var s=0;s<spokeBucket*3;s++){var a=s/Math.max(1,spokeBucket*3)*6.283;x.beginPath();x.moveTo(cx+Math.cos(a)*10,cy+Math.sin(a)*10);x.lineTo(cx+Math.cos(a)*maxR,cy+Math.sin(a)*maxR);x.stroke();}
    x.setLineDash([]);x.strokeStyle=full?"rgba(244,217,138,.92)":"rgba(217,175,85,"+mainAlpha+")";x.lineWidth=full?2:1.5;var petalCount=Math.max(context?3:0,petalBucket*3);for(var pet=0;pet<petalCount;pet++){var pa=pet/Math.max(1,petalCount)*6.283;x.save();x.translate(cx,cy);x.rotate(pa);x.beginPath();x.moveTo(0,20);x.quadraticCurveTo(20,50,0,Math.min(98,maxR-10));x.quadraticCurveTo(-20,50,0,20);x.stroke();x.restore();}
    x.fillStyle=full?"#f4d98a":(vc==="active"?"rgba(217,175,85,.9)":"rgba(156,115,39,.78)");x.beginPath();x.arc(cx,cy,full?7:5,0,6.283);if(!voided)x.fill();if(full||vc==="active"){for(var boss=0;boss<4;boss++){var ba=boss*Math.PI/2;x.beginPath();x.arc(cx+Math.cos(ba)*maxR,cy+Math.sin(ba)*maxR,full?4:3,0,6.283);x.fill();}}
    if(!voided){x.fillStyle=full?"#f4d98a":(vc==="active"?"rgba(244,217,138,.95)":"rgba(217,175,85,.92)");x.beginPath();x.moveTo(cx,cy-maxR-2);x.lineTo(cx-8,cy-maxR+15);x.lineTo(cx+8,cy-maxR+15);x.closePath();x.fill();x.strokeStyle=full?"#fff6dd":"rgba(244,217,138,.8)";x.lineWidth=1.4;x.stroke();}
    var tex=new THREE.CanvasTexture(c);tex.anisotropy=renderer.capabilities.getMaxAnisotropy();textureCache[key]=tex;generatedTextureCount++;return tex;
  }
  function ornamentMaterial_old(n){
    var p=n.ornamentParams||{},key="old|"+(n.visualClass||"context")+"|"+(p.rings||0)+"|"+(p.spokes||0)+"|"+(p.petals||0)+"|"+Math.round((p.brightness||0)*20);if(materialCache[key])return materialCache[key];
    var vc=n.visualClass||"context",op=vc==="void" ? .48 : vc==="context" ? .86 : vc==="active" ? .94 : 1;
    materialCache[key]=new THREE.MeshBasicMaterial({map:fileTex(n),transparent:true,opacity:op,side:THREE.DoubleSide,depthWrite:false});return materialCache[key];
  }
  function bodyMaterial_old(n){
    var vc=n.visualClass||"context",key="old|"+vc;if(bodyMaterialCache[key])return bodyMaterialCache[key];
    var color=vc==="focal"||vc==="high"?AK_COLORS.oxbloodHigh:vc==="void"?0x160202:vc==="context"?AK_COLORS.oxbloodDeep:AK_COLORS.oxblood;
    var opacity=vc==="void" ? .48 : vc==="context" ? .86 : vc==="active" ? .94 : 1;
    bodyMaterialCache[key]=new THREE.MeshBasicMaterial({color:color,transparent:opacity<1,opacity:opacity,side:THREE.DoubleSide});
    return bodyMaterialCache[key];
  }
  function reskinFileTiles(){
    (PACK.files||[]).forEach(function(n){if(n._m)n._m.material=bodyMaterial(n);if(n._frame)n._frame.material=frameMaterial(n);if(n._ornament)n._ornament.material=ornamentMaterial(n);});
  }
  // ===== VOID LATTICE PASS (restored) — proven-empty cells inside maxRing+1. Honesty invariant:
  // empty must be distinguishable from unrendered. Dashed sub-planes, the existing "empty" materials,
  // non-pickable, and fog-exempt (quietest population — must never attenuate to invisible).
  var voidMeshes=[],voidCellCount=0;
  function placeVoidTile(v){
    v.evidenceState="empty";v.importanceState="void";assertChannelSplit(v);
    // "empty = dashed+hollow": frame + ornament sub-planes only — NO body backing (hollow).
    // Same dashed "empty" textures, but at a findability floor: the .4 shared-empty opacity lands
    // at ~.13 effective over the dark ground (invisible). Voids get their own material at .85 →
    // ~.29 effective — still the quietest population, never invisible. Fog-exempt.
    if(!placeVoidTile._fm){placeVoidTile._fm=new THREE.MeshBasicMaterial({map:frameTex(v),transparent:true,opacity:.85,side:THREE.DoubleSide,depthWrite:false,fog:false});placeVoidTile._om=new THREE.MeshBasicMaterial({map:fileTex(v),transparent:true,opacity:.85,side:THREE.DoubleSide,depthWrite:false,fog:false});}
    [[placeVoidTile._fm,.05,1],[placeVoidTile._om,.08,2]].forEach(function(spec){
      var m=new THREE.Mesh(filePlaneGeometry,spec[0]);m.rotation.z=Math.PI/4;m.position.set(v.x,v.y,(v.z||0)+spec[1]);m.renderOrder=spec[2];m.raycast=function(){};m.userData=v;floor.add(m);voidMeshes.push(m);
    });
  }
  function buildScaleVoidInstances(rows){
    if(!scaleInstancingActive||!rows.length)return;if(!placeVoidTile._fm){var sample=rows[0];placeVoidTile._fm=new THREE.MeshBasicMaterial({map:frameTex(sample),transparent:true,opacity:.85,side:THREE.DoubleSide,depthWrite:false,fog:false});placeVoidTile._om=new THREE.MeshBasicMaterial({map:fileTex(sample),transparent:true,opacity:.85,side:THREE.DoubleSide,depthWrite:false,fog:false});}voidCellCount=rows.length;var dummy=new THREE.Object3D();[["void-frame",placeVoidTile._fm,.05,1],["void-ornament",placeVoidTile._om,.08,2]].forEach(function(spec){var inst=new THREE.InstancedMesh(filePlaneGeometry,spec[1],rows.length);inst.name="akasha-instanced-"+spec[0];inst.frustumCulled=true;inst.renderOrder=spec[3];inst.raycast=function(){};rows.forEach(function(v,i){dummy.position.set(v.x,v.y,(v.z||0)+spec[2]);dummy.rotation.set(0,0,Math.PI/4);dummy.scale.set(1,1,1);dummy.updateMatrix();inst.setMatrixAt(i,dummy.matrix);});inst.instanceMatrix.needsUpdate=true;if(inst.computeBoundingSphere)inst.computeBoundingSphere();inst.userData={type:"scale_instance_group",layer:spec[0],tier:"void",rowCount:rows.length};floor.add(inst);voidMeshes.push(inst);scaleInstanceGroups.push({mesh:inst,items:[],dummy:dummy,layer:spec[0],tier:"void",count:rows.length,static:true});});window.__AKASHA_VOID_BATCH_DIAGNOSTICS__={sourceMeshes:rows.length*2,voidCells:rows.length,drawGroups:2};
  }
  /*
    PR2 - TYPED ABSTENTION / GAP LAYER  (additive; distinct from dark stars and void cells)
    Schema (optional, additive): pack.abstentions?: AbstentionRow[]
      { id, fileId, line?, category, disposition:"abstained", locationKind, reason,
        edgeId?, targetFileId?, symbolId?, demo? }
    A typed abstention = "Akasha tried to resolve a relation and explicitly abstained, for a reason".
    Three separate darknesses are preserved: empty/void lattice; dark data star (no accepted
    bridge); typed abstention (located proof failure). GLYPH keys on category only; MATERIAL keys
    on disposition only; PLACEMENT keys on fileId/locationKind/category-offset only.
  */
  var ABSTENTION_GLYPHS={IRREDUCIBLY_DYNAMIC:1,NOT_FIRST_PARTY:1,LEAVES_REPO:1,CALLER_UNNAMEABLE:1,OTHER:1};
  var ABSTENTION_ANGLE={IRREDUCIBLY_DYNAMIC:0,NOT_FIRST_PARTY:1.2566,LEAVES_REPO:2.5132,CALLER_UNNAMEABLE:3.7699,OTHER:5.0265};
  var ABSTENTION_LABEL={IRREDUCIBLY_DYNAMIC:"Irreducibly dynamic",NOT_FIRST_PARTY:"Not first-party",LEAVES_REPO:"Leaves repo",CALLER_UNNAMEABLE:"Caller unnameable",OTHER:"Other abstention"};
  // WHY-family vocabulary (annex A2) — the closed set. Unknown family -> OTHER + honesty warn (§5.2).
  function abstentionFamily(fam){if(ABSTENTION_GLYPHS[fam])return fam;var w=abstentionFamily._w||(abstentionFamily._w={});if(!w[fam]){w[fam]=1;console.warn("[honesty] unknown abstention family "+fam+" -> OTHER");}return "OTHER";}
  var gapTexCache={},gapMarkers=[],gapMarkerG=new THREE.Group();floor.add(gapMarkerG);
  window.AK_GAPS=window.AK_GAPS||{showDemo:false}; // E4: demo fixtures demoted — dev HUD + [G] only
  // Dev-only: the large circular data-anchor footprint rings are non-rendered by default.
  // Anchor math (footprintX/Y/Z, centroid/spread) is unchanged; only the mesh visibility is gated.
  window.AK_DEV=window.AK_DEV||{showDataAnchorFootprints:false};
  function gapTex(category){
    // MATERIAL CHANNEL: abstained family only - dark, hollow, dashed/broken, steady. No star glyph.
    if(gapTexCache[category])return gapTexCache[category];
    var c=document.createElement("canvas");c.width=c.height=128;var x=c.getContext("2d");x.translate(64,64);
    x.strokeStyle="rgba(190,146,78,.95)";x.lineWidth=4;x.lineCap="round";x.lineJoin="round";
    function dash(on){x.setLineDash(on?[7,7]:[]);}
    if(category==="IRREDUCIBLY_DYNAMIC"){ // fork
      dash(true);x.beginPath();x.moveTo(0,42);x.lineTo(0,-4);x.stroke();dash(false);
      x.beginPath();x.moveTo(0,-4);x.lineTo(-22,-30);x.moveTo(0,-4);x.lineTo(22,-30);x.stroke();
      x.beginPath();x.moveTo(-22,-30);x.lineTo(-12,-28);x.moveTo(-22,-30);x.lineTo(-24,-40);x.stroke();
      x.beginPath();x.moveTo(22,-30);x.lineTo(12,-28);x.moveTo(22,-30);x.lineTo(24,-40);x.stroke();
    }else if(category==="NOT_FIRST_PARTY"){ // broken thread
      dash(true);x.beginPath();x.moveTo(-36,36);x.lineTo(-8,8);x.stroke();x.beginPath();x.moveTo(8,-8);x.lineTo(36,-36);x.stroke();dash(false);
      x.beginPath();x.arc(-8,8,4.5,0,6.283);x.stroke();x.beginPath();x.arc(8,-8,4.5,0,6.283);x.stroke();
    }else if(category==="LEAVES_REPO"){ // escape
      dash(false);x.beginPath();x.arc(-10,0,40,-1.25,1.25);x.stroke();
      dash(true);x.beginPath();x.moveTo(-30,0);x.lineTo(46,0);x.stroke();dash(false);
      x.beginPath();x.moveTo(46,0);x.lineTo(35,-8);x.moveTo(46,0);x.lineTo(35,8);x.stroke();
    }else if(category==="CALLER_UNNAMEABLE"){ // socket
      dash(false);x.beginPath();x.arc(0,0,30,0,6.283);x.stroke();
      x.beginPath();x.moveTo(-21,-21);x.lineTo(21,21);x.stroke();
    }else if(category==="OTHER"){ // crescent
      dash(true);x.beginPath();x.arc(0,4,30,.55,2*Math.PI-.55,false);x.stroke();dash(false);
      var a2=2*Math.PI-.55;x.beginPath();x.arc(Math.cos(a2)*30,4+Math.sin(a2)*30,4,0,6.283);x.stroke();
    }
    var tex=new THREE.CanvasTexture(c);tex.anisotropy=renderer.capabilities.getMaxAnisotropy();gapTexCache[category]=tex;return tex;
  }
  function assertAbstentionRow(row){
    if(!row||!row.id)console.warn("[abstention] missing id",row);
    if(!row||!row.fileId||!fileById[row.fileId])console.warn("[abstention] missing or unknown fileId",row);
    if(!row||row.disposition!=="abstained")console.warn("[abstention] disposition must be abstained",row);
    if(!row||!ABSTENTION_GLYPHS[row.category])console.warn("[abstention] unknown category",row);
    if(!row||!row.reason)console.warn("[abstention] missing reason",row);
  }
  function clearGapMarkers(){clearScaleAnnotationInstances("gap");gapMarkers.forEach(function(m){gapMarkerG.remove(m);if(m.material)m.material.dispose&&m.material.dispose();});gapMarkers=[];}
  function renderAbstentions(){
    clearGapMarkers();
    var real=Array.isArray(PACK.abstentions)?PACK.abstentions:[];
    var hudShown=$("dev-hud")&&$("dev-hud").classList.contains("show");
    var demo=(hudShown&&window.AK_GAPS.showDemo&&window.AKASHA_DEMO&&Array.isArray(window.AKASHA_DEMO.abstentions))?window.AKASHA_DEMO.abstentions:[];
    var rows=real.concat(demo);
    var perTile={};
    rows.forEach(function(row){
      assertAbstentionRow(row);
      if(!row||row.disposition!=="abstained"||!ABSTENTION_GLYPHS[row.category])return; // skip invalid safely
      var f=fileById[row.fileId];if(!f)return;
      var k=perTile[row.fileId]||0;perTile[row.fileId]=k+1;
      var ang=(ABSTENTION_ANGLE[row.category]||0)+k*0.55;
      var rad=MOSAIC_CELL_SIDE*0.92+(row.locationKind==="edge"?5:0);
      var mx=f.x+Math.cos(ang)*rad,my=f.y+Math.sin(ang)*rad,mz=(f.z||0)+1.4;
      var sp=new THREE.Sprite(new THREE.SpriteMaterial({map:gapTex(row.category),transparent:true,opacity:.4,depthWrite:false,fog:false})); // AMBIENT BUDGET: dark annotations — findable, silent (full on select)
      sp.position.set(mx,my,mz);sp.scale.set(8.5,8.5,1);
      sp.userData={type:"abstention",row:row,akRestOpacity:.4};
      gapMarkerG.add(sp);gapMarkers.push(sp);
    });
    // ===== E4 — ABSTENTION AGGREGATES (contract §3.1, annex A3/C2). Real why-family data,
    // SAME marker path/population as PR2 (no parallel system). One marker per file×family.
    window.__AK_ABST_CENSUS={computed:0,placed:0,skipped:0};
    (Array.isArray(PACK.callsAbstentions)?PACK.callsAbstentions:[]).forEach(function(row){
      window.__AK_ABST_CENSUS.computed++;
      if(row.symbol_id&&window.__E9&&window.__E9.l2.indexOf(row.fileId)>=0){window.__AK_ABST_CENSUS.placed++;return;} // anchored to its tessera while that tile is in L2 (drawn by the L2 group)
      var f=fileById[row.fileId];
      if(!f){window.__AK_ABST_CENSUS.skipped++;console.warn("[honesty] abstention aggregate skipped — unknown fileId "+row.fileId);return;} // annex A3 soft path
      var fam=abstentionFamily(row.family);
      if(!row.id)row.id=row.fileId+"|"+fam;
      var ang=ABSTENTION_ANGLE[fam],rad=MOSAIC_CELL_SIDE*0.92;
      // Magnitude -> SIZE ONLY (annex C2): log curve, 1.0x at count 1 -> ~2.2x at ~2000.
      // Material identical at every count — abstained family never brightens with size.
      var s=8.5*(1+1.2*Math.log(Math.max(1,row.count||1))/Math.log(2000));
      var sp=new THREE.Sprite(new THREE.SpriteMaterial({map:gapTex(fam),transparent:true,opacity:.4,depthWrite:false,fog:false}));
      sp.position.set(f.x+Math.cos(ang)*rad,f.y+Math.sin(ang)*rad,(f.z||0)+1.4);sp.scale.set(s,s,1);
      sp.userData={type:"abstention_aggregate",row:row,family:fam,akRestOpacity:.4};
      gapMarkerG.add(sp);gapMarkers.push(sp);
      window.__AK_ABST_CENSUS.placed++;
    });
    scheduleScaleAnnotationRebuild();
  }
  function inspectAbstentionAggregate(u){
    var row=u.row,fam=u.family||abstentionFamily(row.family);selectedId=row.id;selectedKind="abstention";clearThreads();
    promoteAnnotation(function(m){return m.userData&&m.userData.row&&(m.userData.row.id===row.id);});
    var f=fileById[row.fileId]||{};
    $("p-name").textContent=ABSTENTION_LABEL[fam]+" \u00b7 "+(row.count||0)+" call sites";
    $("p-kind").textContent="ABSTENTION AGGREGATE \u00b7 "+fam;
    setPanelChips("ABSTAINED","");
    if($("p-conn"))$("p-conn").innerHTML="";
    var reasons=row.reasons||{},reasonHtml=Object.keys(reasons).map(function(k){return '<div>'+escHtml(k)+': <b>'+reasons[k]+'</b></div>';}).join("");
    var samples=(row.sample_sites||[]).slice(0,3).map(function(s2){return '<div>line '+s2.line+': <b>'+escHtml(s2.calleeText||"")+'</b></div>';}).join("");
    if($("p-conn-note"))$("p-conn-note").innerHTML=
      '<div>family: <b>'+escHtml(fam)+'</b> \u00b7 count: <b>'+(row.count||0)+'</b></div>'+
      '<div>file: '+escHtml(f.ref||row.fileRef||row.fileId)+'</div>'+
      (reasonHtml?'<div style="margin-top:6px">reasons:</div>'+reasonHtml:'')+
      (samples?'<div style="margin-top:6px">sample sites:</div>'+samples:'')+
      '<div style="margin-top:6px;color:var(--ak-text-muted)">'+escHtml(row.claim_safety_note||"")+'</div>'+
      '<div style="margin-top:8px;color:#b88c48">Akasha abstained \u2014 not proof of absence.</div>';
    $("panel").classList.add("show");
  }
  function inspectAbstention(u){
    var row=u.row||u;selectedId=row.id;selectedKind="abstention";clearThreads();
    promoteAnnotation(function(m){return m.userData&&m.userData.row&&(m.userData.row.id===row.id);});
    var f=fileById[row.fileId]||{},path=f.ref||row.fileId;
    $("p-name").textContent=ABSTENTION_LABEL[row.category]||row.category;
    $("p-kind").textContent="ABSTENTION - "+(row.locationKind||"file").toUpperCase();
    setPanelChips("ABSTAINED",row.demo?"DEMO FIXTURE":"");
    if($("p-conn"))$("p-conn").innerHTML="";
    if($("p-conn-note"))$("p-conn-note").innerHTML=
      (row.demo?'<div style="color:#e0975a;font-weight:700;margin-bottom:6px">DEMO FIXTURE \u2014 not from render pack</div>':'')+
      '<div>category: <b>'+escHtml(row.category)+'</b></div>'+
      '<div>file: '+escHtml(path)+'</div>'+
      (row.line?'<div>line: '+row.line+'</div>':'')+
      '<div>location: '+escHtml(row.locationKind||"file")+'</div>'+
      '<div style="margin-top:6px;color:var(--ak-text-muted)">'+escHtml(row.reason||"")+'</div>'+
      '<div style="margin-top:8px;color:#b88c48">Akasha abstained \u2014 not proof of absence.</div>';
    $("panel").classList.add("show");
  }
  function renderGapLegend(){
    var cv=$("gap-legend");if(!cv)return;var ctx=cv.getContext("2d");ctx.clearRect(0,0,cv.width,cv.height);
    var cats=[["IRREDUCIBLY_DYNAMIC","irreducibly dynamic"],["NOT_FIRST_PARTY","not first-party"],["LEAVES_REPO","leaves repo"],["CALLER_UNNAMEABLE","caller unnameable"],["OTHER","other"]];
    var cw=cv.width/cats.length;
    cats.forEach(function(c,i){var tex=gapTex(c[0]);if(tex&&tex.image)ctx.drawImage(tex.image,i*cw+cw/2-13,1,26,26);ctx.fillStyle="rgba(211,194,179,.82)";ctx.font="8px monospace";ctx.textAlign="center";ctx.fillText(c[1],i*cw+cw/2,38);ctx.textAlign="left";});
  }
  // ---- PR3 demo proof-tier rays (dev-only, [T]) ----
  window.AK_DEMO_PROOF=window.AK_DEMO_PROOF||{show:false};
  var proofDemoG=new THREE.Group();sys.add(proofDemoG);var proofDemoLines=[];
  function clearProofDemo(){while(proofDemoG.children.length){var c=proofDemoG.children.pop();if(c.geometry)c.geometry.dispose();if(c.material&&c.material.dispose)c.material.dispose();}proofDemoLines=[];}
  function drawDemoProofTierRays(){
    clearProofDemo();
    var hudShown=$("dev-hud")&&$("dev-hud").classList.contains("show");
    if(!(hudShown&&window.AK_DEMO_PROOF.show))return;
    var rows=(window.AKASHA_DEMO&&window.AKASHA_DEMO.proofTierRays)||[];
    rows.forEach(function(r){
      var a=meshById[r.sourceId],b=starById[r.targetDataId];if(!a||!b)return;
      var mat=rayMaterial(r);
      if(!mat){ // absent/abstained -> gap marker only, no line
        var f=fileById[r.sourceId];if(!f)return;
        var sp=new THREE.Sprite(new THREE.SpriteMaterial({map:gapTex("OTHER"),transparent:true,opacity:.5,depthWrite:false}));
        sp.position.set(f.x+Math.cos(5.4)*MOSAIC_CELL_SIDE*0.92,f.y+Math.sin(5.4)*MOSAIC_CELL_SIDE*0.92,(f.z||0)+1.4);sp.scale.set(8.5,8.5,1);
        sp.userData={type:"proof_ray",row:r};proofDemoG.add(sp);proofDemoLines.push(sp);return;
      }
      var sw=worldPointFor(a),tw=worldPointFor(b);
      var geo=new THREE.BufferGeometry().setFromPoints([toGroupLocal(proofDemoG,sw),toGroupLocal(proofDemoG,tw)]);
      var line=new THREE.Line(geo,mat);if(mat.type==="LineDashedMaterial")line.computeLineDistances();
      line.userData={type:"proof_ray",row:r};proofDemoG.add(line);proofDemoLines.push(line);
    });
  }
  function proofTierPanelLine(r){
    if(r.namespace==="ai_inferred"||r.verified===false)
      return '<div style="margin-top:8px;color:#8a93a8;line-height:1.6">namespace: <b>ai_inferred</b><br>verified: <b>false</b><br><b style="color:#aab4c6">UNVERIFIED \u2014 not part of Akasha verified substrate</b></div>';
    var op=r.operation_kind||"(unspecified)";
    var disp=r.disposition||(String(r.evidence_tier||"").indexOf("accepted")>=0?"accepted":"accepted");
    var tier=r.proof_tier?r.proof_tier:"not provided by pack; using legacy accepted/weaker styling";
    return '<div style="margin-top:8px;color:rgba(211,194,179,.82);line-height:1.6">disposition: <b>'+escHtml(disp)+'</b><br>proof_tier: <b>'+escHtml(tier)+'</b><br>operation: <b>'+escHtml(op)+'</b></div>';
  }
  function inspectProofTierRay(r){
    selectedId=r.id;selectedKind="data_ray";
    var src=fileById[r.sourceId]||{},tname=(dataById[r.targetDataId]||{}).qualified_name||r.targetDataId;
    $("p-name").textContent=(src.ref||r.sourceId)+" \u2192 "+tname;
    $("p-kind").textContent=(r.namespace==="ai_inferred")?"AI-INFERRED EDGE":"CODE USE \u00b7 PROOF TIER";
    setPanelChips(r.namespace==="ai_inferred"?"UNVERIFIED":"DEMO PROOF-TIER",r.demo?"DEMO FIXTURE":"");
    if($("p-conn"))$("p-conn").innerHTML="";
    if($("p-conn-note"))$("p-conn-note").innerHTML='<div style="color:#e0975a;font-weight:700;margin-bottom:6px">DEMO FIXTURE \u2014 not from render pack</div>'+proofTierPanelLine(r)+(r.proof_tier==="absent"?'<div style="margin-top:6px;color:#b88c48">absent: no line drawn \u2014 gap marker only.</div>':'');
    $("panel").classList.add("show");
  }
  function renderProofLegend(){
    // The five precision-class materials, drawn straight from AK_TIER_MATERIALS — no local styling.
    var cv=$("proof-legend");if(!cv)return;var ctx=cv.getContext("2d");ctx.clearRect(0,0,cv.width,cv.height);
    var names=AK_TIER_MATERIALS.classNames,cols=names.length,cw=cv.width/cols,y=14;
    ctx.lineCap="round";
    names.forEach(function(cls,i){
      var m=AK_TIER_MATERIALS.materialFor(cls),x0=i*cw+8,x1=i*cw+cw-8,mid=(x0+x1)/2;
      if(m.swatch==="symbol"){ctx.fillStyle="rgba(156,115,39,.7)";ctx.font="12px monospace";ctx.textAlign="center";ctx.fillText(m.symbol,mid,y+4);ctx.font="7px monospace";ctx.fillText("no line",mid,y-8);}
      else{var d=AK_TIER_MATERIALS.dashArrayFor(m);ctx.setLineDash(d?d.map(function(v){return v*1.6;}):[]);ctx.strokeStyle=m.color||"#d9af55";ctx.globalAlpha=m.opacityMul!=null?Math.max(.45,m.opacityMul):1;ctx.lineWidth=cls==="precise"?2.6:1.6;ctx.beginPath();ctx.moveTo(x0,y);ctx.lineTo(x1,y);ctx.stroke();ctx.setLineDash([]);ctx.globalAlpha=1;}
      ctx.fillStyle=cls==="ai_guided_static"?"#8a93a8":"rgba(211,194,179,.82)";ctx.font="8px monospace";ctx.textAlign="center";
      if(cls==="ai_guided_static"){ctx.fillText("AI-guided",mid,30);ctx.font="6.5px monospace";ctx.fillText("(spec only \u2014 no data feeds this yet)",mid,38);}
      else ctx.fillText(m.label,mid,34);
      ctx.textAlign="left";
    });
  }
  // ===== PR4 - COVERAGE LEDGER OVERLAY (third channel: veil + boundary warning + fingerprint glyph). =====
  // Coverage NEVER changes tile fill/rim/opacity/proof material. Overlay-only, above tile + below selection focus.
  window.AK_COV=window.AK_COV||{showDemo:false};
  var COV_SEVERITY={safe_as_direct_context:0,partial:1,unsafe_as_complete:2,requires_manual_flow_review:3};
  var COV_STATUS_LABEL={safe_as_direct_context:"Safe as direct context",partial:"Partial coverage",unsafe_as_complete:"Unsafe as complete graph",requires_manual_flow_review:"Requires manual flow review"};
  var COV_CAT_ANGLE={control_flow_guard:0.5,framework_invocation:1.5,decorator_interceptor:2.5,runtime_dispatch:3.5,reflection:4.5,unknown_coverage_gap:5.5};
  var COV_CAT_LABEL={control_flow_guard:"Control-flow guard",framework_invocation:"Framework invocation",decorator_interceptor:"Decorator / interceptor",runtime_dispatch:"Runtime dispatch",reflection:"Reflection",unknown_coverage_gap:"Unknown coverage gap"};
  var coverageG=new THREE.Group();floor.add(coverageG);var coverageObjs=[],covVeilCache={},covGlyphCache={};
  function covGlyphTex(cat){
    if(covGlyphCache[cat])return covGlyphCache[cat];
    var c=document.createElement("canvas");c.width=c.height=96;var x=c.getContext("2d"),cx=48,cy=48;x.clearRect(0,0,96,96);
    x.strokeStyle="#cdbfa0";x.lineWidth=3.2;x.lineCap="round";x.lineJoin="round";x.fillStyle="rgba(205,191,160,.18)";
    if(cat==="control_flow_guard"){x.beginPath();x.moveTo(26,30);x.lineTo(26,66);x.moveTo(70,30);x.lineTo(70,66);x.stroke();x.beginPath();x.moveTo(48,34);x.lineTo(34,52);x.moveTo(48,34);x.lineTo(62,52);x.stroke();}
    else if(cat==="framework_invocation"){x.beginPath();x.moveTo(24,70);x.lineTo(24,46);x.arc(48,46,24,Math.PI,0);x.lineTo(72,70);x.stroke();x.beginPath();x.moveTo(48,40);x.lineTo(48,64);x.moveTo(48,64);x.lineTo(41,57);x.moveTo(48,64);x.lineTo(55,57);x.stroke();}
    else if(cat==="decorator_interceptor"){x.beginPath();x.moveTo(34,26);x.lineTo(24,26);x.lineTo(24,70);x.lineTo(34,70);x.moveTo(62,26);x.lineTo(72,26);x.lineTo(72,70);x.lineTo(62,70);x.stroke();x.beginPath();x.arc(48,48,6,0,6.283);x.fillStyle="#cdbfa0";x.fill();}
    else if(cat==="runtime_dispatch"){x.beginPath();x.moveTo(48,72);x.lineTo(48,52);x.stroke();x.beginPath();x.moveTo(48,52);x.lineTo(30,30);x.moveTo(48,52);x.lineTo(66,30);x.moveTo(48,52);x.lineTo(48,26);x.stroke();x.setLineDash([3,4]);x.beginPath();x.arc(30,28,5,0,6.283);x.arc(66,28,5,0,6.283);x.stroke();x.setLineDash([]);}
    else if(cat==="reflection"){x.beginPath();x.ellipse(48,48,16,26,0,0,6.283);x.stroke();x.beginPath();x.moveTo(48,24);x.lineTo(48,72);x.stroke();x.globalAlpha=.4;x.beginPath();x.moveTo(40,36);x.lineTo(40,60);x.stroke();x.globalAlpha=1;}
    else{x.beginPath();x.arc(48,48,22,0.5,6.283);x.stroke();x.font="bold 34px monospace";x.fillStyle="#cdbfa0";x.textAlign="center";x.fillText("?",48,60);x.textAlign="left";}
    var t=new THREE.CanvasTexture(c);t.anisotropy=renderer.capabilities.getMaxAnisotropy();covGlyphCache[cat]=t;return t;
  }
  function covVeilTex(status){
    if(covVeilCache[status])return covVeilCache[status];
    var c=document.createElement("canvas");c.width=c.height=128;var x=c.getContext("2d");x.clearRect(0,0,128,128);
    if(status==="partial"){x.strokeStyle="rgba(217,175,85,.32)";x.lineWidth=2;for(var i=-128;i<128;i+=14){x.beginPath();x.moveTo(i,0);x.lineTo(i+128,128);x.stroke();}}
    else if(status==="unsafe_as_complete"){x.strokeStyle="rgba(224,140,90,.5)";x.lineWidth=4;for(var j=-128;j<128;j+=16){x.beginPath();x.moveTo(j,0);x.lineTo(j+128,128);x.stroke();}}
    var t=new THREE.CanvasTexture(c);t.anisotropy=renderer.capabilities.getMaxAnisotropy();covVeilCache[status]=t;return t;
  }
  function clearCoverage(){clearScaleAnnotationInstances("coverage");while(coverageG.children.length){var c=coverageG.children.pop();if(c.geometry&&c.geometry.dispose)c.geometry.dispose();if(c.material&&c.material.dispose)c.material.dispose();}coverageObjs=[];}
  function visibleCoverageFingerprints(){
    var real=(PACK.coverageLedger&&Array.isArray(PACK.coverageLedger.unmodeled))?PACK.coverageLedger.unmodeled.filter(function(r){return r&&r.fileId&&!r.kind;}):[]; // E5: kind rows are view-level, never per-tile
    var hudShown=$("dev-hud")&&$("dev-hud").classList.contains("show");
    var demo=(hudShown&&window.AK_COV.showDemo&&window.AKASHA_DEMO)?(window.AKASHA_DEMO.coverageFingerprints||[]):[];
    return real.concat(demo);
  }
  function assertCoverageRow(row){
    if(!row||!row.id)console.warn("[coverage] missing id",row);
    if(row&&row.fileId&&!fileById[row.fileId])console.warn("[coverage] unknown fileId",row);
    if(row&&!row.reason)console.warn("[coverage] missing reason",row);
  }
  function renderCoverage(){
    clearCoverage();
    updateCoverageBanner(); // E5: banner is view-level — must update even with zero per-tile fingerprints
    var rows=visibleCoverageFingerprints();if(!rows.length)return;
    var perTile={},maxSev={},inspectionSegments=[];
    rows.forEach(function(row){if(!row||!row.fileId||!fileById[row.fileId])return;var s=COV_SEVERITY[row.sufficiency_status]!=null?COV_SEVERITY[row.sufficiency_status]:1;if(maxSev[row.fileId]==null||s>maxSev[row.fileId]){maxSev[row.fileId]=s;}});
    // per-tile veils driven by MAX severity of anchored fingerprints (never top-level status)
    Object.keys(maxSev).forEach(function(fid){
      var f=fileById[fid],sev=maxSev[fid];if(!f)return;
      if(sev===1||sev===2){var status=sev===1?"partial":"unsafe_as_complete";var m=new THREE.Mesh(filePlaneGeometry,new THREE.MeshBasicMaterial({map:covVeilTex(status),transparent:true,opacity:1,depthWrite:false}));m.rotation.z=Math.PI/4;m.position.set(f.x,f.y,(f.z||0)+.22);m.renderOrder=3;m.userData={type:"coverage_veil",fileId:fid};coverageG.add(m);coverageObjs.push(m);}
      else if(sev===3){ // segmented/dashed inspection ring (distinct from solid selection ring)
        var seg=24,rad=MOSAIC_CELL_DIAGONAL*0.62;for(var i=0;i<seg;i++){if(i%2)continue;var a0=i/seg*6.283,a1=(i+1)/seg*6.283,prev=null;for(var t2=0;t2<=6;t2++){var a=a0+(a1-a0)*t2/6,point=new THREE.Vector3(f.x+Math.cos(a)*rad,f.y+Math.sin(a)*rad,(f.z||0)+.3);if(prev)inspectionSegments.push(prev,point);prev=point;}}
      }
    });
    if(inspectionSegments.length){var ringGeometry=new THREE.BufferGeometry().setFromPoints(inspectionSegments),ringMaterial=new THREE.LineBasicMaterial({color:0x6b4a2a,transparent:true,opacity:.92}),ringLines=new THREE.LineSegments(ringGeometry,ringMaterial);ringLines.userData={type:"coverage_veil_batch",fileIds:Object.keys(maxSev).filter(function(id){return maxSev[id]===3;})};coverageG.add(ringLines);coverageObjs.push(ringLines);}
    // fingerprint glyphs orbit the owning tile rim
    rows.forEach(function(row){
      assertCoverageRow(row);
      if(!row||!row.fileId||!fileById[row.fileId])return;
      var f=fileById[row.fileId],cat=COV_CAT_ANGLE[row.category]!=null?row.category:"unknown_coverage_gap";
      var k=perTile[row.fileId]||0;perTile[row.fileId]=k+1;
      var ang=(COV_CAT_ANGLE[cat]||0)+k*0.5,rad=MOSAIC_CELL_SIDE*0.7;
      var sp=new THREE.Sprite(new THREE.SpriteMaterial({map:covGlyphTex(cat),transparent:true,opacity:.92,depthWrite:false}));
      sp.position.set(f.x+Math.cos(ang)*rad,f.y+Math.sin(ang)*rad,(f.z||0)+.5);sp.scale.set(7.5,7.5,1);
      sp.userData={type:"coverage",row:row,akRestOpacity:.92};coverageG.add(sp);coverageObjs.push(sp);
    });
    updateCoverageBanner();
    scheduleScaleAnnotationRebuild();
  }
  function updateCoverageBanner(){
    var el=$("coverage-banner");if(!el)return;
    var cl=PACK.coverageLedger,hudShown=$("dev-hud")&&$("dev-hud").classList.contains("show");
    var status=cl&&cl.sufficiency_status;
    if(!status&&hudShown&&window.AK_COV.showDemo){status="partial";} // demo view-level status
    if(!status){el.style.display="none";return;}
    el.style.display="block";
    // E5: family_total + surface rows feed this view-level line — aggregate counts and
    // "not modeled" labels only; NO scene objects for them (§5.7 absence semantics).
    var extras="";
    (cl&&Array.isArray(cl.unmodeled)?cl.unmodeled:[]).forEach(function(r){
      if(!r||!r.kind)return;
      if(r.kind==="family_total"){var fam=abstentionFamily(r.family);extras+=' \u00b7 <span>'+escHtml(fam)+' \u00b7 '+escHtml(Number(r.count||0).toLocaleString("en-US"))+' not modeled</span>';}
      else if(r.kind==="surface"){extras+=' \u00b7 <span'+(r.note?' title="'+escHtml(r.note)+'"':'')+'>not modeled: '+escHtml(r.label||"")+'</span>';}
    });
    el.innerHTML='<b>coverage sufficiency:</b> '+escHtml(COV_STATUS_LABEL[status]||status)+(window.AK_COV.showDemo&&!(cl&&cl.sufficiency_status)?' <span style="opacity:.6">(demo)</span>':'')+' \u00b7 <span style="opacity:.7">what this view does not structurally model</span>'+extras;
    // notes verbatim in the legend drawer's coverage group
    var lg=$("legend-coverage");
    if(lg){var host=lg.querySelector("#legend-coverage-unmodeled");
      if(!host){host=document.createElement("div");host.id="legend-coverage-unmodeled";host.style.cssText="margin-top:4px;color:rgba(211,194,179,.75);line-height:1.5";lg.appendChild(host);}
      var items=(cl&&Array.isArray(cl.unmodeled)?cl.unmodeled:[]).map(function(r){
        if(!r||!r.kind)return "";
        if(r.kind==="family_total")return '<div>'+escHtml(abstentionFamily(r.family))+' \u00b7 <b>'+escHtml(Number(r.count||0).toLocaleString("en-US"))+'</b> not modeled</div>';
        return '<div>not modeled: <b>'+escHtml(r.label||"")+'</b>'+(r.note?' \u2014 '+escHtml(r.note):'')+'</div>';
      }).join("");
      host.innerHTML=items?items+'<div style="margin-top:2px;color:#b88c48">Unmodeled means this view abstains \u2014 not proof of absence.</div>':"";
    }
  }
  function inspectCoverage(u){
    var row=u.row||u;selectedId=row.id;selectedKind="coverage";if(typeof clearThreads==="function")clearThreads();
    var f=fileById[row.fileId]||{},path=f.ref||row.fileId;
    $("p-name").textContent=COV_CAT_LABEL[row.category]||row.category;
    $("p-kind").textContent="COVERAGE FINGERPRINT";
    if(typeof setPanelChips==="function")setPanelChips(COV_STATUS_LABEL[row.sufficiency_status]||"COVERAGE",row.demo?"DEMO FIXTURE":"");
    if($("p-conn"))$("p-conn").innerHTML="";
    var html=(row.demo?'<div style="color:#e0975a;font-weight:700;margin-bottom:6px">DEMO FIXTURE \u2014 not from render pack</div>':'')+
      '<div style="color:rgba(211,194,179,.85);line-height:1.6">category: <b>'+escHtml(row.category)+'</b><br>file: '+escHtml(path)+(row.line?'<br>line: <b>'+row.line+'</b>':'')+'<br>sufficiency_status: <b>'+escHtml(row.sufficiency_status||"(unspecified)")+'</b><br>reason: '+escHtml(row.reason||"")+'</div>'+
      '<div style="margin-top:8px;color:#d9af55">Coverage warning \u2014 this view may not model this behavior completely.</div>';
    if($("p-conn-note"))$("p-conn-note").innerHTML=html;
    $("panel").classList.add("show");
  }
  function renderCoverageLegend(){
    var cv=$("coverage-legend");if(!cv)return;var ctx=cv.getContext("2d");ctx.clearRect(0,0,cv.width,cv.height);
    var cats=["control_flow_guard","framework_invocation","decorator_interceptor","runtime_dispatch","reflection"],labs=["guard","entry gate","wrapper","fork smoke","mirror"];
    var cw=cv.width/cats.length;cats.forEach(function(c,i){var tex=covGlyphTex(c);if(tex&&tex.image)ctx.drawImage(tex.image,i*cw+cw/2-13,1,26,26);ctx.fillStyle="rgba(211,194,179,.82)";ctx.font="8px monospace";ctx.textAlign="center";ctx.fillText(labs[i],i*cw+cw/2,38);ctx.textAlign="left";});
  }
  function tileBreathAmplitude(vc){return vc==="focal"?AKASHA_MOTION_V1.tileBreath.focalAmplitude:vc==="high"?AKASHA_MOTION_V1.tileBreath.highAmplitude:vc==="active"?AKASHA_MOTION_V1.tileBreath.activeAmplitude:vc==="context"?AKASHA_MOTION_V1.tileBreath.contextAmplitude:.04;}
  function spinSpeed(vc){return vc==="context"?AKASHA_MOTION_V1.ornamentSpin.contextSpeed:vc==="focal"?AKASHA_MOTION_V1.ornamentSpin.focalSpeed:vc==="high"?AKASHA_MOTION_V1.ornamentSpin.highSpeed:AKASHA_MOTION_V1.ornamentSpin.activeSpeed;}
  function fileMotionState(n,target,kind,baseZ){
    var seed=motionSeed(),u=stableUnit(seed,n.id,n.displayQ||n.q,n.displayR||n.r,kind),phase=stableUnit(seed,n.id,kind,"phase")*6.283,speed=lerp(AKASHA_MOTION_V1.tileBreath.speedMin,AKASHA_MOTION_V1.tileBreath.speedMax,u),vc=n.visualClass||"context";
    return {objectId:n.id,target:target,kind:kind,baseZ:baseZ,phase:phase,speed:speed,amplitude:tileBreathAmplitude(vc),baseRotation:target.rotation.z,direction:stableHash(seed,n.id,"spin-direction")%2?1:-1,spinSpeed:spinSpeed(vc),visualClass:vc};
  }
  function placeFile(n){
    n.evidenceState=evidenceStateForFileTile(n);n.importanceState=importanceStateForFileTile(n);assertChannelSplit(n);
    var materialStarted=performance.now(),bodyMat=bodyMaterial(n);buildDetail.textureAndMaterialMs+=performance.now()-materialStarted;var meshStarted=performance.now();
    // The opaque face stops at the authored 7/256 frame inset. Frames and ornaments retain the
    // full plane; this physical inset is the grout corridor consumed by the under-tile vein pass.
    var body=new THREE.Mesh(fileBodyGeometry,bodyMat);body.rotation.z=Math.PI/4;body.position.set(n.x,n.y,n.z||0);body.userData=n;body.renderOrder=0;floor.add(body);
    buildDetail.geometryAndMeshMs+=performance.now()-meshStarted;materialStarted=performance.now();var frameMat=frameMaterial(n);buildDetail.textureAndMaterialMs+=performance.now()-materialStarted;meshStarted=performance.now();
    var frame=new THREE.Mesh(filePlaneGeometry,frameMat);frame.rotation.z=Math.PI/4;frame.position.set(n.x,n.y,(n.z||0)+.05);frame.userData=n;frame.renderOrder=1;frame.material.depthTest=false;frame.raycast=function(){};floor.add(frame);n._frame=frame;
    buildDetail.geometryAndMeshMs+=performance.now()-meshStarted;materialStarted=performance.now();var ornamentMat=ornamentMaterial(n);buildDetail.textureAndMaterialMs+=performance.now()-materialStarted;meshStarted=performance.now();
    var ornament=new THREE.Mesh(filePlaneGeometry,ornamentMat);ornament.rotation.z=Math.PI/4;ornament.position.set(n.x,n.y,(n.z||0)+.08);ornament.userData=n;ornament.renderOrder=2;ornament.material.depthTest=false;floor.add(ornament);
    buildDetail.geometryAndMeshMs+=performance.now()-meshStarted;
    materialStarted=performance.now();var overlayMat=innerOrnamentMaterial(n);buildDetail.textureAndMaterialMs+=performance.now()-materialStarted;meshStarted=performance.now();var overlay=new THREE.Mesh(innerOrnamentGeometry,overlayMat);overlay.rotation.z=Math.PI/4;overlay.scale.set(1.32,1.32,1);overlay.position.set(n.x,n.y,(n.z||0)+.18);overlay.userData=n;overlay.raycast=function(){};overlay.renderOrder=3;overlay.material.depthTest=false;floor.add(overlay);n._spinOverlay=overlay;fileSpinOverlays.push(overlay);motionOrnaments.push(fileMotionState(n,overlay,"ornament-spin",(n.z||0)+.18));buildDetail.geometryAndMeshMs+=performance.now()-meshStarted;
    n._m=body;n._ornament=ornament;fileMeshes.push(body);fileOrnaments.push(ornament);fileById[n.id]=n;meshById[n.id]=body;
    motionTiles.push(fileMotionState(n,ornament,"tile-breath",(n.z||0)+.08));
  }
  function scaleProofClass(n){return String(n.proofTier||n.tier||n.evidenceState||evidenceStateForFileTile(n)||"unknown");}
  function buildTextureAtlas(meshRows){
    var seen={},entries=[];
    meshRows.forEach(function(row){var map=row.mesh&&row.mesh.material&&row.mesh.material.map;if(!map||seen[map.uuid])return;seen[map.uuid]={map:map};entries.push(seen[map.uuid]);});
    if(!entries.length)return null;
    var cell=256,cols=Math.ceil(Math.sqrt(entries.length)),rows=Math.ceil(entries.length/cols),canvas=document.createElement("canvas");canvas.width=cols*cell;canvas.height=rows*cell;var ctx=canvas.getContext("2d");
    entries.forEach(function(entry,i){var x=(i%cols)*cell,y=Math.floor(i/cols)*cell,img=entry.map.image;if(img)ctx.drawImage(img,x,y,cell,cell);entry.rect=[x/canvas.width,y/canvas.height,cell/canvas.width,cell/canvas.height];});
    var tex=new THREE.CanvasTexture(canvas);tex.anisotropy=renderer.capabilities.getMaxAnisotropy();tex.needsUpdate=true;scaleAtlasTextures.push(tex);generatedTextureCount++;return {texture:tex,byUuid:seen,count:entries.length,size:[canvas.width,canvas.height]};
  }
  function atlasMaterial(base,atlas){
    var mat=base.clone();mat.map=atlas.texture;mat.needsUpdate=true;mat.onBeforeCompile=function(shader){
      shader.vertexShader=shader.vertexShader.replace("#include <common>","#include <common>\nattribute vec4 akAtlasRect;\nvarying vec4 vAkAtlasRect;").replace("#include <uv_vertex>","#include <uv_vertex>\nvAkAtlasRect=akAtlasRect;\n#ifdef USE_MAP\nvUv=vUv*akAtlasRect.zw+akAtlasRect.xy;\n#endif");
    };mat.customProgramCacheKey=function(){return "akasha-atlas-v1";};return mat;
  }
  var scaleAssemblyBridge={active:false,settled:true,updates:0,lastTime:18,lastGain:1,channelNames:["position_z","opacity","ornament_texture_reveal"],attributeNames:["akAssemblyStart"],uniformNames:["akAssemblyTime","akAssemblyGain","akAssemblyActive"]};
  function addScaleAssemblyAttributes(geometry,items){
    var starts=new Float32Array(items.length),selectionContext=new Float32Array(items.length),hopTint=new Float32Array(items.length),N=(PACK.files||[]).length||1;
    items.forEach(function(item,i){var order=item.node&&item.node._asmOrder!=null?item.node._asmOrder:i;starts[i]=2+order*(4.8/N);selectionContext[i]=1;hopTint[i]=0;});
    geometry.setAttribute("akAssemblyStart",new THREE.InstancedBufferAttribute(starts,1));
    geometry.setAttribute("akSelectionContext",new THREE.InstancedBufferAttribute(selectionContext,1));
    geometry.setAttribute("akHopTint",new THREE.InstancedBufferAttribute(hopTint,1));
    return geometry;
  }
  function scaleAssemblyMaterial(base,layer){
    var mat=base.clone(),priorCompile=base.onBeforeCompile,priorKey=base.customProgramCacheKey,mode=layer==="ornament"?2:layer==="spin"?3:layer==="frame"?1:0;
    var bridge={time:{value:18},gain:{value:1},active:{value:0},hopColor:{value:new THREE.Color(AK_TIER_MATERIALS.palette.giltAccent)},layer:layer,settledTransparent:!!base.transparent,settledDepthWrite:base.depthWrite!==false,passState:"assembly_transparent"};
    mat.transparent=true;mat.userData=Object.assign({},base.userData||{},{akAssemblyBridge:bridge});
    mat.onBeforeCompile=function(shader){
      if(priorCompile)priorCompile.call(mat,shader);
      shader.uniforms.akAssemblyTime=bridge.time;shader.uniforms.akAssemblyGain=bridge.gain;shader.uniforms.akAssemblyActive=bridge.active;shader.uniforms.akHopAccent=bridge.hopColor;
      shader.vertexShader=shader.vertexShader
        .replace("#include <common>","#include <common>\nattribute float akAssemblyStart;\nattribute float akSelectionContext;\nattribute float akHopTint;\nuniform float akAssemblyTime;\nuniform float akAssemblyGain;\nuniform float akAssemblyActive;\nvarying float vAkAssemblyOpacity;\nvarying float vAkAssemblyEtch;\nvarying float vAkSelectionContext;\nvarying float vAkHopTint;\nvarying vec2 vAkAssemblyLocalUv;")
        .replace("#include <begin_vertex>","#include <begin_vertex>\nfloat akTileP=clamp((akAssemblyTime-akAssemblyStart)/1.2,0.0,1.0);\nfloat akEase=1.0-pow(1.0-akTileP,3.0);\nfloat akDz=(1.0-akEase)*-30.0;\nfloat akOpacity=clamp(akTileP*3.0,0.0,1.0);\nfloat akEtch=1.0;\nif("+mode.toFixed(1)+">1.5){float akOrnamentP=clamp((akAssemblyTime-(akAssemblyStart+1.6))/2.2,0.0,1.0);akOpacity=clamp(akOrnamentP*4.0,0.0,1.0);akEtch=akOrnamentP;}\nif("+mode.toFixed(1)+">2.5){akOpacity=clamp((akAssemblyTime-(akAssemblyStart+3.8))/.4,0.0,1.0);akEtch=1.0;}\ntransformed.z+=mix(0.0,akDz,akAssemblyActive);\nvAkAssemblyOpacity=mix(1.0,akOpacity*akAssemblyGain,akAssemblyActive);\nvAkAssemblyEtch=mix(1.0,akEtch,akAssemblyActive);\nvAkSelectionContext=akSelectionContext;\nvAkHopTint=akHopTint;\nvAkAssemblyLocalUv=uv;");
      shader.fragmentShader=shader.fragmentShader
        .replace("#include <common>","#include <common>\nuniform vec3 akHopAccent;\nvarying float vAkAssemblyOpacity;\nvarying float vAkAssemblyEtch;\nvarying float vAkSelectionContext;\nvarying float vAkHopTint;\nvarying vec2 vAkAssemblyLocalUv;\nfloat akAssemblyRevealMask(vec2 uv,float progress){if(progress>=.9999)return 1.0;if(progress<=.0001)return 0.0;vec2 p=uv-vec2(.5);float a=atan(p.y,p.x)+1.57079632679;if(a<0.0)a+=6.28318530718;return step(a/6.28318530718,progress);}")
        .replace("#include <map_fragment>","#include <map_fragment>\nif("+mode.toFixed(1)+">1.5)diffuseColor.rgb=mix(diffuseColor.rgb,akHopAccent,clamp(vAkHopTint,0.0,1.0));")
        .replace("#include <alphatest_fragment>","diffuseColor.a*=vAkAssemblyOpacity;\nif("+mode.toFixed(1)+">1.5)diffuseColor.a*=vAkSelectionContext;\nif("+mode.toFixed(1)+">1.5&&"+mode.toFixed(1)+"<2.5)diffuseColor.a*=akAssemblyRevealMask(vAkAssemblyLocalUv,vAkAssemblyEtch);\n#include <alphatest_fragment>");
    };
    mat.customProgramCacheKey=function(){return (priorKey?priorKey.call(base):"")+"|akasha-assembly-bridge-v0-hop-tint|"+layer;};
    return mat;
  }
  function currentScaleAssemblyState(){
    var dur=ASM&&ASM.dur||18;if(!ASM||!ASM.running)return {active:0,time:dur,gain:1,state:"settled"};
    var now=asmNow(),time=dur,gain=1,sp=AKASHA_MOTION_V1.assembly.speed||1;
    if(ASM.state==="hold")time=dur;
    else if(ASM.state==="dissolve"){time=dur;gain=1-asmClamp((now-ASM.disStart)/1.5);}
    else time=ASM.fast?ASM.fastFrom+(now-ASM.fastStart)*ASM.fastRate:(now-ASM.t0)*sp;
    return {active:1,time:Math.max(0,Math.min(dur,time)),gain:gain,state:ASM.state};
  }
  function syncScaleAssemblyBridge(force){
    if(!scaleInstancingActive)return;var state=currentScaleAssemblyState();
    if(!force&&!state.active&&scaleAssemblyBridge.settled)return;
    syncAnnotationAssemblyOpacity(!!state.active);
    scaleInstanceGroups.forEach(function(group){var bridge=group.bridge;if(!bridge)return;bridge.time.value=state.time;bridge.gain.value=state.gain;bridge.active.value=state.active;var material=group.mesh.material,transparent=state.active?true:bridge.settledTransparent,depthWrite=bridge.settledDepthWrite;if(material.transparent!==transparent||material.depthWrite!==depthWrite){material.transparent=transparent;material.depthWrite=depthWrite;material.needsUpdate=true;}bridge.passState=state.active?"assembly_transparent":transparent?"settled_transparent":"settled_opaque";});
    scaleAssemblyBridge.active=!!state.active;scaleAssemblyBridge.settled=!state.active;scaleAssemblyBridge.lastTime=state.time;scaleAssemblyBridge.lastGain=state.gain;scaleAssemblyBridge.updates++;
    window.__AKASHA_ASSEMBLY_BRIDGE_DIAGNOSTICS__={schema:"akasha.mosaic_assembly_bridge.v0",active:scaleAssemblyBridge.active,settled:scaleAssemblyBridge.settled,time:state.time,gain:state.gain,state:state.state,updates:scaleAssemblyBridge.updates,instanceGroups:scaleInstanceGroups.filter(function(group){return !!group.bridge;}).length,opaqueBodyGroups:scaleInstanceGroups.filter(function(group){return group.layer==="body"&&group.bridge&&group.bridge.passState==="settled_opaque";}).length,transparentBodyGroups:scaleInstanceGroups.filter(function(group){return group.layer==="body"&&group.bridge&&group.bridge.passState!=="settled_opaque";}).length,channels:scaleAssemblyBridge.channelNames.slice(),attributes:scaleAssemblyBridge.attributeNames.slice(),uniforms:scaleAssemblyBridge.uniformNames.slice(),cpuShape:"shared-uniform-per-instance-static-delay",postSettleUpdates:0};
    if(fullRenderDiagnostics)renderer.domElement.dataset.akAssemblyBridge=JSON.stringify(window.__AKASHA_ASSEMBLY_BRIDGE_DIAGNOSTICS__);
  }
  function buildScaleInstances(){
    if(!scaleInstancingActive)return;
    var buckets={},dummy=new THREE.Object3D(),ornamentRows=[];
    function add(layer,mesh,node){var tier=scaleProofClass(node),key=layer+"|"+tier+"|"+mesh.geometry.uuid+"|"+mesh.material.uuid;(buckets[key]=buckets[key]||{layer:layer,tier:tier,geometry:mesh.geometry,material:mesh.material,items:[]}).items.push({proxy:mesh,node:node});floor.remove(mesh);mesh.updateMatrixWorld(true);}
    (PACK.files||[]).forEach(function(n,i){n._asmOrder=i;add("body",n._m,n);add("frame",n._frame,n);ornamentRows.push({layer:"ornament",mesh:n._ornament,node:n});if(n._spinOverlay)ornamentRows.push({layer:"spin",mesh:n._spinOverlay,node:n});});
    var atlas=buildTextureAtlas(ornamentRows),atlasBuckets={};
    ornamentRows.forEach(function(row){var mesh=row.mesh,node=row.node,tier=scaleProofClass(node),key=row.layer+"|"+tier+"|"+String(mesh.material.opacity);(atlasBuckets[key]=atlasBuckets[key]||{layer:row.layer,tier:tier,geometry:mesh.geometry,material:mesh.material,items:[]}).items.push({proxy:mesh,node:node,atlasRect:atlas.byUuid[mesh.material.map.uuid].rect});floor.remove(mesh);mesh.updateMatrixWorld(true);});
    Object.keys(buckets).sort().forEach(function(key){var b=buckets[key],geo=addScaleAssemblyAttributes(b.geometry.clone(),b.items),mat=scaleAssemblyMaterial(b.material,b.layer),inst=new THREE.InstancedMesh(geo,mat,b.items.length);inst.name="akasha-instanced-"+b.layer+"-"+b.tier;inst.frustumCulled=true;inst.renderOrder=b.layer==="body"?0:1;inst.userData={type:"scale_instance_group",layer:b.layer,tier:b.tier,rows:b.items.map(function(x){return x.node;})};floor.add(inst);scaleInstanceGroups.push({mesh:inst,items:b.items,dummy:dummy,layer:b.layer,tier:b.tier,bridge:mat.userData.akAssemblyBridge});});
    Object.keys(atlasBuckets).sort().forEach(function(key){var b=atlasBuckets[key],geo=b.geometry.clone(),rects=new Float32Array(b.items.length*4);b.items.forEach(function(it,i){rects.set(it.atlasRect,i*4);});geo.setAttribute("akAtlasRect",new THREE.InstancedBufferAttribute(rects,4));addScaleAssemblyAttributes(geo,b.items);var mat=scaleAssemblyMaterial(atlasMaterial(b.material,atlas),b.layer),inst=new THREE.InstancedMesh(geo,mat,b.items.length);inst.name="akasha-atlas-"+b.layer+"-"+b.tier;inst.frustumCulled=true;inst.renderOrder=b.layer==="ornament"?2:3;inst.userData={type:"scale_instance_group",layer:b.layer,tier:b.tier,rows:b.items.map(function(x){return x.node;})};floor.add(inst);scaleInstanceGroups.push({mesh:inst,items:b.items,dummy:dummy,layer:b.layer,tier:b.tier,atlas:true,bridge:mat.userData.akAssemblyBridge});});
    window.__AKASHA_ATLAS_DIAGNOSTICS__={sourceTextures:atlas.count,atlasTextures:1,atlasSize:atlas.size,tierGroups:Object.keys(atlasBuckets).length,tiers:Object.keys(atlasBuckets).map(function(k){return atlasBuckets[k].tier;}).filter(function(v,i,a){return a.indexOf(v)===i;}).sort()};
    syncScaleInstances(true);
  }
  var scaleAnnotationRebuildTimer=null;
  function clearScaleAnnotationInstances(kind){
    scaleAnnotationGroups=scaleAnnotationGroups.filter(function(group){if(kind&&group.kind!==kind)return true;group.parent.remove(group.mesh);if(group.mesh.geometry)group.mesh.geometry.dispose();if(group.mesh.material)group.mesh.material.dispose();return false;});
    scaleAnnotationPick=scaleAnnotationGroups.map(function(group){return group.mesh;});
  }
  // The boot assembly animates proxy opacity (assemblyFrame). Instanced annotation groups bucket on the
  // resting opacity and follow the fade only while the assembly runs, so a rebuild that lands mid-fade
  // can never freeze markers at the transient value.
  function annotationRestOpacity(proxy){var u=proxy.userData||{};return u.akRestOpacity!=null?u.akRestOpacity:proxy.material.opacity;}
  function syncAnnotationAssemblyOpacity(active){scaleAnnotationGroups.forEach(function(group){var lead=group.items[0]&&group.items[0].proxy;group.mesh.material.opacity=active&&lead?lead.material.opacity:group.restOpacity;});}
  function scheduleScaleAnnotationRebuild(){if(!scaleInstancingActive)return;if(scaleAnnotationRebuildTimer)clearTimeout(scaleAnnotationRebuildTimer);scaleAnnotationRebuildTimer=setTimeout(rebuildScaleAnnotationInstances,0);}
  function rebuildScaleAnnotationInstances(){
    if(!scaleInstancingActive)return;clearScaleAnnotationInstances();
    var rows=[];gapMarkers.forEach(function(proxy){rows.push({kind:"gap",parent:gapMarkerG,proxy:proxy});});coverageObjs.filter(function(o){return o.type==="Sprite";}).forEach(function(proxy){rows.push({kind:"coverage",parent:coverageG,proxy:proxy});});
    var buckets={};rows.forEach(function(row){var p=row.proxy,map=p.material&&p.material.map;if(!map)return;var rest=annotationRestOpacity(p),key=row.kind+"|"+map.uuid+"|"+String(rest);(buckets[key]=buckets[key]||{kind:row.kind,parent:row.parent,map:map,opacity:rest,items:[]}).items.push(row);row.parent.remove(p);});
    Object.keys(buckets).sort().forEach(function(key){var b=buckets[key],geo=new THREE.PlaneGeometry(1,1),mat=new THREE.MeshBasicMaterial({map:b.map,transparent:true,opacity:b.opacity,depthWrite:false,depthTest:true,fog:false,side:THREE.DoubleSide}),inst=new THREE.InstancedMesh(geo,mat,b.items.length),dummy=new THREE.Object3D();inst.name="akasha-instanced-annotation-"+b.kind;inst.renderOrder=4;inst.frustumCulled=true;inst.userData={type:"scale_annotation_group",kind:b.kind,rows:b.items.map(function(x){return x.proxy.userData;})};b.parent.add(inst);var group={mesh:inst,items:b.items,dummy:dummy,kind:b.kind,parent:b.parent,restOpacity:b.opacity};scaleAnnotationGroups.push(group);scaleAnnotationPick.push(inst);});
    syncAnnotationAssemblyOpacity(!!currentScaleAssemblyState().active);syncScaleAnnotations(true);window.__AKASHA_ANNOTATION_BATCH_DIAGNOSTICS__={sourceSprites:rows.length,drawGroups:scaleAnnotationGroups.length,gapGroups:scaleAnnotationGroups.filter(function(g){return g.kind==="gap";}).length,coverageGroups:scaleAnnotationGroups.filter(function(g){return g.kind==="coverage";}).length};
  }
  function syncScaleAnnotations(rebound){if(!scaleInstancingActive)return;scaleAnnotationGroups.forEach(function(group){group.items.forEach(function(item,i){var p=item.proxy;group.dummy.position.copy(p.position);group.dummy.quaternion.copy(camera.quaternion);group.dummy.scale.copy(p.scale);if(p.visible===false)group.dummy.scale.set(0,0,0);group.dummy.updateMatrix();group.mesh.setMatrixAt(i,group.dummy.matrix);});group.mesh.instanceMatrix.needsUpdate=true;if(rebound&&group.mesh.computeBoundingSphere)group.mesh.computeBoundingSphere();});}
  function scaleFilePickObjects(){
    return scaleInstancingActive?scaleInstanceGroups.filter(function(group){return group.layer==="body";}).map(function(group){return group.mesh;}):fileMeshes;
  }
  function scaleHitUserData(hit){
    var data=hit&&hit.object&&hit.object.userData||{};
    if(data.type==="scale_instance_group"&&hit.instanceId!=null&&data.rows&&data.rows[hit.instanceId])return data.rows[hit.instanceId];
    if(data.type==="scale_annotation_group"&&hit.instanceId!=null&&data.rows&&data.rows[hit.instanceId])return data.rows[hit.instanceId];
    return data;
  }
  function syncScaleInstances(rebound,motionFrame){
    var syncNow=performance.now();if(!rebound&&!motionFrame&&syncNow-lastScaleInstanceSync<80)return;lastScaleInstanceSync=syncNow;
    if(!scaleInstancingActive){(PACK.files||[]).forEach(function(node){var p=node._m&&node._m.position;if(!p)return;var id=String(node.id),row=submittedBodyPositions[id]||(submittedBodyPositions[id]={x:0,y:0,z:0});row.x=p.x;row.y=p.y;row.z=p.z;});if(callsVeins&&typeof callsVeins.syncSubmittedTileMatrices==="function")callsVeins.syncSubmittedTileMatrices(submittedBodyPositions);return;}
    scaleInstanceGroups.forEach(function(group){group.items.forEach(function(item,i){var p=item.proxy;group.dummy.position.copy(p.position);if(scaleAssemblyBridge.active&&ASM&&ASM.running){var baseZ=item.node&&item.node.z||0;group.dummy.position.z=baseZ+(group.layer==="frame"?.05:group.layer==="ornament"?.08:group.layer==="spin"?.18:0);}group.dummy.rotation.copy(p.rotation);group.dummy.scale.copy(p.scale);if(p.visible===false)group.dummy.scale.set(0,0,0);group.dummy.updateMatrix();group.mesh.setMatrixAt(i,group.dummy.matrix);if(group.layer==="body"){var id=String(item.node&&item.node.id||""),row=submittedBodyPositions[id]||(submittedBodyPositions[id]={x:0,y:0,z:0});row.x=group.dummy.position.x;row.y=group.dummy.position.y;row.z=group.dummy.position.z;}p.updateMatrixWorld(true);});group.mesh.instanceMatrix.needsUpdate=true;if(rebound&&group.mesh.computeBoundingSphere)group.mesh.computeBoundingSphere();});if(callsVeins&&typeof callsVeins.syncSubmittedTileMatrices==="function")callsVeins.syncSubmittedTileMatrices(submittedBodyPositions);if(!motionFrame)syncScaleAnnotations(rebound);
  }
  var callsSelectionContext={focusId:null,memberIds:{},dim:.6};
  function setCallsSelectionContext(focusId,memberIds,dim){
    var members={};(memberIds||[]).forEach(function(id){members[String(id)]=1;});callsSelectionContext={focusId:focusId||null,memberIds:members,dim:Number(dim==null?.6:dim)};
    scaleInstanceGroups.forEach(function(group){if(group.layer!=="ornament"&&group.layer!=="spin")return;var attr=group.mesh.geometry.getAttribute("akSelectionContext");if(!attr)return;group.items.forEach(function(item,i){attr.setX(i,!callsSelectionContext.focusId||members[String(item.node&&item.node.id||"")]?1:callsSelectionContext.dim);});attr.needsUpdate=true;});
    if(!scaleInstancingActive)(PACK.files||[]).forEach(function(n){[n._ornament,n._spinOverlay,n._callsRing].forEach(function(mesh){if(!mesh||!mesh.material)return;if(mesh.userData.akSelectionBaseOpacity==null)mesh.userData.akSelectionBaseOpacity=Number(mesh.material.opacity);mesh.material.opacity=mesh.userData.akSelectionBaseOpacity*(!callsSelectionContext.focusId||members[String(n.id)]?1:callsSelectionContext.dim);});});
    window.__AKASHA_SELECTION_CONTEXT_DIAGNOSTICS__={focusId:callsSelectionContext.focusId,memberCount:Object.keys(members).length,dim:callsSelectionContext.dim,submitted:scaleInstanceGroups.filter(function(g){return g.layer==="ornament"||g.layer==="spin";}).slice(0,4).map(function(group){var attr=group.mesh.geometry.getAttribute("akSelectionContext");return{group:group.mesh.name,layer:group.layer,samples:Array.from({length:Math.min(3,attr?attr.count:0)},function(_,i){return Number(attr.getX(i));})};})};
    renderer.domElement.dataset.akSelectionContext=JSON.stringify(window.__AKASHA_SELECTION_CONTEXT_DIAGNOSTICS__);
    invalidateRender(260);
  }
  var callsHopTint={members:{},lodBlend:0,hopAlpha:{1:1,2:.62,3:.38}};
  function setCallsHopTint(hopByFile,lodBlend,hopAlpha){
    var members={},blend=Math.max(0,Math.min(1,Number(lodBlend)||0)),alphas=hopAlpha||callsHopTint.hopAlpha;
    Object.keys(hopByFile||{}).forEach(function(id){var hop=Number(hopByFile[id]);if(hop>=1&&hop<=3)members[String(id)]=hop;});
    callsHopTint={members:members,lodBlend:blend,hopAlpha:{1:Number(alphas[1]||1),2:Number(alphas[2]||.62),3:Number(alphas[3]||.38)}};
    scaleInstanceGroups.forEach(function(group){if(group.layer!=="ornament"&&group.layer!=="spin")return;var attr=group.mesh.geometry.getAttribute("akHopTint");if(!attr)return;group.items.forEach(function(item,i){var hop=members[String(item.node&&item.node.id||"")]||0;attr.setX(i,hop?callsHopTint.hopAlpha[hop]*blend:0);});attr.needsUpdate=true;});
    if(!scaleInstancingActive)(PACK.files||[]).forEach(function(n){[n._ornament,n._spinOverlay].forEach(function(mesh){if(!mesh||!mesh.material||!mesh.material.color)return;if(mesh.userData.akHopTintBaseColor==null)mesh.userData.akHopTintBaseColor=mesh.material.color.getHex();var base=new THREE.Color(mesh.userData.akHopTintBaseColor),hop=members[String(n.id)]||0,gain=hop?callsHopTint.hopAlpha[hop]*blend:0;mesh.material.color.copy(base).lerp(new THREE.Color(AK_TIER_MATERIALS.palette.giltAccent),gain);});});
    var samples={1:[],2:[],3:[]};scaleInstanceGroups.filter(function(group){return group.layer==="ornament"||group.layer==="spin";}).forEach(function(group){var attr=group.mesh.geometry.getAttribute("akHopTint");if(!attr)return;group.items.forEach(function(item,i){var id=String(item.node&&item.node.id||""),hop=members[id]||0;if(hop&&samples[hop].length<5)samples[hop].push({id:id,group:group.mesh.name,layer:group.layer,submittedTint:Number(attr.getX(i))});});});
    window.__AKASHA_HOP_TINT_DIAGNOSTICS__={schema:"akasha.mosaic_hop_tint.v0",lodBlend:blend,memberCount:Object.keys(members).length,hopCounts:{1:Object.keys(members).filter(function(id){return members[id]===1;}).length,2:Object.keys(members).filter(function(id){return members[id]===2;}).length,3:Object.keys(members).filter(function(id){return members[id]===3;}).length},samples:samples,representation:blend>.998?"ornament_tint":blend<.002?"corner_ticks":"tick_tint_crossfade",breakpoints:{mid:LOD_MID_DISTANCE,far:LOD_OVERVIEW_DISTANCE}};
    renderer.domElement.dataset.akHopTint=JSON.stringify(window.__AKASHA_HOP_TINT_DIAGNOSTICS__);
    invalidateRender(260);
  }
  function submittedSpinSamples(limit){
    var samples=[],matrix=new THREE.Matrix4(),projected=new THREE.Vector3();scaleInstanceGroups.filter(function(group){return group.layer==="spin";}).forEach(function(group){group.items.forEach(function(item,i){if(samples.length>=limit)return;group.mesh.getMatrixAt(i,matrix);var e=matrix.elements,scale=Math.sqrt(e[0]*e[0]+e[1]*e[1]+e[2]*e[2]),visible=group.mesh.visible!==false&&scale>0;if(!visible)return;projected.set(e[12],e[13],e[14]).project(camera);var visualClass=item.node&&item.node.visualClass||"context";samples.push({id:item.node&&item.node.id||item.proxy&&item.proxy.userData&&item.proxy.userData.id||"unknown",visualClass:visualClass,spinSpeed:spinSpeed(visualClass),rotation:Number(Math.atan2(e[1],e[0])),scale:Number(scale),visible:true,group:group.mesh.name,tier:group.tier||"unknown",screen:{x:Number((projected.x*.5+.5)*renderer.domElement.clientWidth),y:Number((-.5*projected.y+.5)*renderer.domElement.clientHeight)},submittedAt:lastScaleInstanceSync});});});return samples;
  }
  function submittedSpinSamplesByClass(){var seen={};submittedSpinSamples((PACK.files||[]).length).forEach(function(sample){if(!seen[sample.visualClass])seen[sample.visualClass]=sample;});return seen;}
  function submittedStarSamples(limit){
    return motionStars.filter(function(s){return s.star&&s.star.visible!==false;}).slice(0,limit).map(function(s){return {id:s.objectId,rotation:Number(s.star.material.rotation||0),starOrder:s.star.renderOrder,glowOrder:s.glow&&s.glow.renderOrder,depthTest:s.star.material.depthTest!==false,depthWrite:s.star.material.depthWrite!==false,starOpacity:Number(s.star.material.opacity),glowOpacity:s.glow&&s.glow.material?Number(s.glow.material.opacity):null,submittedAt:lastMotionFrameAt};});
  }
  function buildBackgroundSurface(ext){var size=Math.max(420,ext*MOSAIC_CELL_DIAGONAL*2.8),geo=new THREE.PlaneGeometry(size,size),mat=new THREE.MeshBasicMaterial({color:AK_COLORS.oxbloodDeep,transparent:true,opacity:.55,side:THREE.DoubleSide,depthWrite:false});backgroundPlane=new THREE.Mesh(geo,mat);backgroundPlane.position.z=-2.4;backgroundPlane.renderOrder=-2;floor.add(backgroundPlane);}
  function updateFileDisplayMeshes(){
    (PACK.files||[]).forEach(function(n){if(n._m)n._m.position.set(n.x,n.y,n.z||0);if(n._frame)n._frame.position.set(n.x,n.y,(n.z||0)+.05);if(n._ornament)n._ornament.position.set(n.x,n.y,(n.z||0)+.08);if(n._spinOverlay)n._spinOverlay.position.set(n.x,n.y,(n.z||0)+.18);});
    refreshMotionBaseState();
  }
  function computeDataDerived(){
    var sec={},scl={},attrC={},pk={},wr={},rd={};
    (PACK.securityPrimitives||[]).forEach(function(p){var t=p.target||{},id=t.dataObjectId,qn=t.qualifiedDataObjectName;if(id)sec[id]=(sec[id]||0)+1;else if(qn)sec["qn:"+String(qn).toLowerCase()]=(sec["qn:"+String(qn).toLowerCase()]||0)+1;});
    (PACK.scalabilityPrimitives||[]).forEach(function(p){var t=p.target||{},id=t.dataObjectId,qn=t.table;if(id)scl[id]=(scl[id]||0)+1;else if(qn)scl["qn:"+String(qn).toLowerCase()]=(scl["qn:"+String(qn).toLowerCase()]||0)+1;});
    (PACK.attributes||[]).forEach(function(a){var id=a.parent_data_object_id;if(!id)return;attrC[id]=(attrC[id]||0)+1;if(a.primary_key)pk[id]=(pk[id]||0)+1;});
    (PACK.dataEdges||[]).forEach(function(r){var id=r.targetDataId,op=r.operation_kind||"";if(!id)return;if(op==="create"||op==="insert"||op==="update"||op==="delete"||op==="upsert")wr[id]=(wr[id]||0)+1;else rd[id]=(rd[id]||0)+1;});
    (PACK.data||[]).forEach(function(n){var qk="qn:"+String(n.qualified_name||"").toLowerCase();n._sec=sec[n.id]||sec[qk]||0;n._scale=scl[n.id]||scl[qk]||0;n._attrCount=attrC[n.id]||n.attribute_count||0;n._pk=pk[n.id]||0;n._write=wr[n.id]||0;n._read=rd[n.id]||0;});
  }
  function starTex(n,lit){
    var kind=n.object_kind||"table",L=window.AK_LENS,ward=L.security?Math.max(0,Math.min(8,n._sec||0)):0,attrB=L.attributes?Math.min(18,n._attrCount||0):0,pkn=L.attributes?(n._pk||0):0,scl=L.scalability?(n._scale||0):0,kn=L.kind?kind:"table";
    var key=(lit?"l":"d")+"|"+kn+"|w"+ward+"|a"+attrB+"|p"+pkn+"|s"+(scl>0?1:0);if(starTextureCache[key])return starTextureCache[key];
    var c=document.createElement("canvas"),x;c.width=c.height=160;x=c.getContext("2d");x.clearRect(0,0,160,160);x.translate(80,80);
    var col=lit?"rgba(217,175,85,.95)":"rgba(156,115,39,.55)",brt=lit?"rgba(244,217,138,1)":"rgba(156,115,39,.75)",R=54;
    // bhupura gate frame (square earth-precinct)
    x.lineWidth=lit?3:2;x.strokeStyle=col;if(!lit)x.setLineDash([5,6]);x.strokeRect(-R,-R,R*2,R*2);x.setLineDash([]);
    for(var s=0;s<4;s++){x.save();x.rotate(s*Math.PI/2);x.beginPath();x.moveTo(-11,-R);x.lineTo(-11,-R+14);x.lineTo(-4,-R+14);x.lineTo(-4,-R+6);x.lineTo(4,-R+6);x.lineTo(4,-R+14);x.lineTo(11,-R+14);x.lineTo(11,-R);x.lineWidth=lit?3:2;x.strokeStyle=col;x.stroke();x.restore();}
    // attribute cog: column ticks (LENS.attributes) — pk longer/brighter, every 3rd nullable dashed
    if(attrB>0){for(var ai=0;ai<attrB;ai++){var aa=ai/attrB*6.283-Math.PI/2,isPk=ai<pkn,nul=ai%3===2,len=isPk?26:16,r0=R-1;x.strokeStyle=isPk?brt:col;x.lineWidth=isPk?5:3;if(nul)x.setLineDash([3,3]);x.beginPath();x.moveTo(Math.cos(aa)*r0,Math.sin(aa)*r0);x.lineTo(Math.cos(aa)*(r0+len),Math.sin(aa)*(r0+len));x.stroke();x.setLineDash([]);x.fillStyle=isPk?brt:col;x.beginPath();x.arc(Math.cos(aa)*(r0+len+4),Math.sin(aa)*(r0+len+4),isPk?3.5:2.4,0,6.283);x.fill();}}
    // security ward polygon (LENS.security)
    if(ward>2){x.strokeStyle=lit?"rgba(244,217,138,1)":"rgba(156,115,39,.8)";x.lineWidth=lit?5:3;x.beginPath();for(var wj=0;wj<=ward;wj++){var wa=wj/ward*6.283-Math.PI/2,wr=44;wj?x.lineTo(Math.cos(wa)*wr,Math.sin(wa)*wr):x.moveTo(Math.cos(wa)*wr,Math.sin(wa)*wr);}x.closePath();x.stroke();x.fillStyle="rgba(217,175,85,.14)";x.fill();for(var wd=0;wd<ward;wd++){var wda=wd/ward*6.283-Math.PI/2;x.fillStyle=brt;x.beginPath();x.arc(Math.cos(wda)*44,Math.sin(wda)*44,4,0,6.283);x.fill();}}
    // object_kind silhouette
    if(lit){var g=x.createRadialGradient(0,0,2,0,0,42);g.addColorStop(0,"rgba(244,217,138,.5)");g.addColorStop(1,"rgba(217,175,85,0)");x.fillStyle=g;x.beginPath();x.arc(0,0,42,0,6.283);x.fill();}
    if(kn==="function"){x.strokeStyle=lit?"rgba(140,210,190,.95)":"rgba(156,115,39,.7)";x.lineWidth=lit?2.6:1.8;for(var gi=0;gi<12;gi++){var ga=gi/12*6.283;x.beginPath();x.moveTo(Math.cos(ga)*22,Math.sin(ga)*22);x.lineTo(Math.cos(ga)*34,Math.sin(ga)*34);x.stroke();}x.beginPath();x.arc(0,0,22,0,6.283);x.stroke();}
    else if(kn==="view"){x.strokeStyle=lit?"rgba(210,175,120,.95)":"rgba(156,115,39,.7)";x.lineWidth=lit?2.6:1.8;x.beginPath();x.arc(0,0,36,0,6.283);x.stroke();x.beginPath();x.arc(0,0,24,0,6.283);x.stroke();x.beginPath();x.arc(0,0,12,0,6.283);x.stroke();}
    else{x.beginPath();for(var i=0;i<16;i++){var r=i%2===0?38:15,a=i/16*6.283-Math.PI/2;x.lineTo(Math.cos(a)*r,Math.sin(a)*r);}x.closePath();x.fillStyle=lit?"rgba(217,175,85,.30)":"rgba(80,45,28,.34)";x.fill();x.lineWidth=lit?2.4:1.8;x.strokeStyle=brt;x.stroke();x.strokeStyle=col;x.lineWidth=lit?1.6:1.2;x.beginPath();x.arc(0,0,11,0,6.283);x.stroke();}
    // bindu
    x.beginPath();x.arc(0,0,lit?5:4,0,6.283);x.fillStyle=brt;x.fill();
    // scalability flag (LENS.scalability)
    if(scl>0){x.strokeStyle="rgba(224,140,90,1)";x.lineWidth=4;x.beginPath();x.moveTo(42,-42);x.lineTo(42,-72);x.stroke();x.fillStyle="rgba(224,140,90,1)";x.beginPath();x.moveTo(42,-72);x.lineTo(70,-65);x.lineTo(42,-58);x.closePath();x.fill();x.fillStyle="#1a0000";x.font="bold 13px monospace";x.fillText("!",49,-62);}
    var tex=new THREE.CanvasTexture(c);tex.anisotropy=renderer.capabilities.getMaxAnisotropy();starTextureCache[key]=tex;return tex;
  }
  window.__akRelensStars=function(){
    (PACK.data||[]).forEach(function(n){var sp=starById[n.id];if(!sp)return;var lit=n.dark_star_state==="lit_accepted_bridge";sp.material.map=starTex(n,lit);sp.material.needsUpdate=true;
      var gi=(PACK.data||[]).indexOf(n),glow=dataGlows[gi];if(glow){if(window.AK_LENS.crud&&lit){glow.material.color.setHex(n._write>0?0xe0975a:0x9fb6c8);}else{glow.material.color.setHex(0xffffff);}glow.material.needsUpdate=true;}});
  };
  function footprintTex(lit){
    var key=lit?"lit":"dark";if(footprintTextureCache[key])return footprintTextureCache[key];
    var c=document.createElement("canvas"),x;c.width=c.height=128;x=c.getContext("2d");var g=x.createRadialGradient(64,64,8,64,64,60);
    g.addColorStop(0,lit?"rgba(244,217,138,.22)":"rgba(156,115,39,.14)");g.addColorStop(.42,lit?"rgba(217,175,85,.13)":"rgba(80,45,28,.10)");g.addColorStop(1,"rgba(0,0,0,0)");
    x.fillStyle=g;x.fillRect(0,0,128,128);x.strokeStyle=lit?"rgba(217,175,85,.32)":"rgba(156,115,39,.20)";x.lineWidth=2;x.beginPath();x.arc(64,64,38,0,6.283);x.stroke();
    var tex=new THREE.CanvasTexture(c);tex.anisotropy=renderer.capabilities.getMaxAnisotropy();footprintTextureCache[key]=tex;return tex;
  }
  function glowTex(lit){
    var key=lit?"lit":"dark";if(glowTextureCache[key])return glowTextureCache[key];
    var c=document.createElement("canvas"),x;c.width=c.height=128;x=c.getContext("2d");var g=x.createRadialGradient(64,64,4,64,64,58);
    g.addColorStop(0,lit?"rgba(244,217,138,.38)":"rgba(156,115,39,.22)");g.addColorStop(.38,lit?"rgba(217,175,85,.18)":"rgba(156,115,39,.10)");g.addColorStop(1,"rgba(0,0,0,0)");
    x.fillStyle=g;x.fillRect(0,0,128,128);var tex=new THREE.CanvasTexture(c);tex.anisotropy=renderer.capabilities.getMaxAnisotropy();glowTextureCache[key]=tex;return tex;
  }
  function dataStarImportanceScale(n){
    // SPACE CHANNEL: size reads importance (connectivity) only, never evidence.
    var imp=importanceStateForDataStar(n),w=Math.max(imp.acceptedRayCount,imp.rayCount,imp.anchorCount,(n._read||0)+(n._write||0),0);
    return 10+Math.min(6,w*.9);
  }
  function placeDataStar(n){
    var lit=n.dark_star_state==="lit_accepted_bridge",foot=new THREE.Sprite(new THREE.SpriteMaterial({map:footprintTex(lit),transparent:true,opacity:lit ? .18 : .10,depthTest:true,depthWrite:false,fog:false})),glow=new THREE.Sprite(new THREE.SpriteMaterial({map:glowTex(lit),transparent:true,opacity:lit ? .11 : .06,depthTest:true,depthWrite:false,blending:THREE.AdditiveBlending,fog:false})),sp=new THREE.Sprite(new THREE.SpriteMaterial({map:starTex(n,lit),transparent:true,opacity:(lit ? .55 : .45),depthTest:true,depthWrite:false,fog:false})); // AMBIENT BUDGET: stars = quiet constellation (glow 40%, sprite ~.55); fog:false — stars keep the band, no depth attenuation
    var ssz=dataStarImportanceScale(n);
    foot.position.set(n.footprintX||n.x,n.footprintY||n.y,n.footprintZ||0);foot.scale.set(ssz*1.15,ssz*1.15,1);foot.renderOrder=4;foot.userData=n;foot.visible=false;dataCueG.add(foot);
    glow.position.set(n.x,n.y,n.z);glow.scale.set(ssz*1.05,ssz*1.05,1);glow.renderOrder=5;glow.userData=n;sky.add(glow); // halo radius 70% of former 1.5
    sp.position.set(n.x,n.y,n.z);sp.scale.set(ssz,ssz,1);sp.renderOrder=6;sp.userData=n;sky.add(sp);
    var tetherGeo=new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(n.footprintX||n.x,n.footprintY||n.y,n.footprintZ||0),new THREE.Vector3(n.x,n.y,(n.finalZ||n.z)-.8)]);
    var tether=new THREE.Line(tetherGeo,new THREE.LineBasicMaterial({color:lit?0xd9af55:0x9c7327,transparent:true,opacity:lit ? .22 : .12,fog:false}));
    tether.renderOrder=4;tether.userData=n;dataCueG.add(tether);
    starMeshes.push(sp);dataFootprints.push(foot);dataGlows.push(glow);dataTethers.push(tether);dataById[n.id]=n;starById[n.id]=sp;
    n.evidenceState=evidenceStateForDataStar(n);n.importanceState=importanceStateForDataStar(n);assertChannelSplit(n);
    var seed=motionSeed(),impW=Math.max(0,(n._read||0)+(n._write||0),(n.accepted_ray_count||0)),litAmp=AKASHA_MOTION_V1.dataStarHover.amplitude*(.55+.45*Math.min(1,impW/5)),phase=stableUnit(seed,n.id,"data-star-hover")*6.283,speed=lerp(AKASHA_MOTION_V1.dataStarHover.speedMin,AKASHA_MOTION_V1.dataStarHover.speedMax,stableUnit(seed,n.id,"data-star-speed"));
    motionStars.push({objectId:n.id,star:sp,glow:glow,footprint:foot,tether:tether,baseLocalZ:n.z,baseWorldZ:(n.finalZ||n.z+sky.position.z),phase:phase,speed:speed,amplitude:litAmp,baseStarOpacity:lit ? .55 : .45,baseGlowOpacity:lit ? .22 : .10,baseFootprintOpacity:lit ? .34 : .18,baseTetherOpacity:lit ? .24 : .10,lodStarOpacity:lit ? .55 : .45,lodGlowOpacity:lit ? .22 : .10,lodFootprintOpacity:lit ? .34 : .18,lodTetherOpacity:0,starSearchFactor:1,glowSearchFactor:1});
  }
  function updateTetherGeometry(tether,n){
    if(!tether)return;if(tether.geometry)tether.geometry.dispose();
    tether.geometry=new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(n.footprintX||n.x,n.footprintY||n.y,n.footprintZ||0),new THREE.Vector3(n.x,n.y,(n.finalZ||n.z)-.8)]);
  }
  function updateDataVisualPositions(){
    (PACK.data||[]).forEach(function(n,i){var star=starMeshes[i],foot=dataFootprints[i],glow=dataGlows[i],tether=dataTethers[i];if(foot)foot.position.set(n.footprintX||n.x,n.footprintY||n.y,n.footprintZ||0);if(glow)glow.position.set(n.x,n.y,n.z);if(star)star.position.set(n.x,n.y,n.z);updateTetherGeometry(tether,n);});
    refreshMotionBaseState();
  }
  function refreshMotionBaseState(){
    motionTiles.forEach(function(s){var n=fileById[s.objectId];if(!n)return;s.baseZ=(n.z||0)+.08;s.target.position.x=n.x;s.target.position.y=n.y;s.amplitude=tileBreathAmplitude(n.visualClass||"context");});
    motionOrnaments.forEach(function(s){var n=fileById[s.objectId];if(!n)return;s.baseZ=(n.z||0)+.18;s.target.position.x=n.x;s.target.position.y=n.y;s.baseRotation=Math.PI/4;s.target.rotation.z=s.baseRotation;s.amplitude=tileBreathAmplitude(n.visualClass||"context");});
    motionStars.forEach(function(s){var n=dataById[s.objectId];if(!n)return;s.baseLocalZ=n.z;s.baseWorldZ=n.finalZ||n.z+sky.position.z;if(s.star){s.star.position.x=n.x;s.star.position.y=n.y;}if(s.glow){s.glow.position.x=n.x;s.glow.position.y=n.y;}});
  }
  function setTetherAnimatedEndpoint(tether,z){
    if(!tether||!tether.geometry||!tether.geometry.attributes||!tether.geometry.attributes.position)return;
    var p=tether.geometry.attributes.position;p.setZ(1,z-.8);p.needsUpdate=true;
  }
  function motionActive(){return motionEnabled&&!AKASHA_MOTION_V1.reducedMotion;}
  function visibleAuthoredMotionLayers(now){
    if(now-lastMotionRegistryRefresh<250)return motionRegistryLayers;
    lastMotionRegistryRefresh=now;
    if(!motionActive()){motionRegistryLayers=[];return motionRegistryLayers;}
    var layers=[];
    if(AKASHA_MOTION_V1.tileBreath.enabled&&motionTiles.some(function(s){return s.target&&s.target.visible!==false;}))layers.push("tile_breath");
    if(AKASHA_MOTION_V1.ornamentSpin.enabled&&motionOrnaments.some(function(s){return s.target&&s.target.visible!==false;}))layers.push("ornament_spin");
    if(AKASHA_MOTION_V1.dataStarHover.enabled&&motionStars.some(function(s){return s.star&&s.star.visible!==false;}))layers.push("data_star_hover_glow");
    if(AKASHA_MOTION_V1.rayShimmer.enabled&&(dataRayLines.some(function(line){return line.visible!==false;})||rayG.children.some(function(line){return line.visible!==false;})))layers.push("ray_shimmer");
    motionRegistryLayers=layers;return motionRegistryLayers;
  }
  function motionKeepaliveCadenceMs(){return qualityRung==="potato"?100:80;}
  function steadyMotionKeepalive(now,interactionActive){
    var layers=visibleAuthoredMotionLayers(now),cadence=motionKeepaliveCadenceMs(),restDue=!interactionActive&&layers.length>0&&now-lastMotionKeepaliveRender>=cadence,frameDue=!!interactionActive&&layers.length>0||restDue;
    if(frameDue)lastMotionKeepaliveRender=now;else if(layers.length)motionKeepaliveFrameSkips++;
    if(fullRenderDiagnostics&&(frameDue||now-lastMotionKeepaliveDiag>=250)){lastMotionKeepaliveDiag=now;window.__AKASHA_MOTION_KEEPALIVE_DIAGNOSTICS__={schema:"akasha.mosaic_motion_keepalive.v1",registeredLayers:layers,active:layers.length>0,cadenceMode:interactionActive?"render_frame":"rest_keepalive",cadenceMs:cadence,due:frameDue,restDue:restDue,interactionComposes:!!interactionActive,interactionYield:false,clockSource:"absolute_time_continuous_during_interaction",lastRenderAt:lastMotionKeepaliveRender,lastMotionFrameAt:lastMotionFrameAt,motionFrameUpdates:motionFrameUpdates,renderedFrames:renderedFrameCount,throttledFrameSkips:motionKeepaliveFrameSkips,lodSpinRule:"all ornament kinds remain registered; potato may reduce visible spin overlays only through LOD",assemblySeparate:!!(ASM&&ASM.running),submittedSpinSamples:submittedSpinSamples(3),submittedSpinSamplesByClass:submittedSpinSamplesByClass(),submittedStarSamples:submittedStarSamples(3)};renderer.domElement.dataset.akMotionKeepalive=JSON.stringify(window.__AKASHA_MOTION_KEEPALIVE_DIAGNOSTICS__);}
    return frameDue;
  }
  function assemblyOwnsDataStarAlpha(){return !!(ASM&&ASM.running);}
  function resetMotion(){
    motionTiles.forEach(function(s){var n=fileById[s.objectId],z=(n&&n.z)||0;if(n){if(n._m)n._m.position.z=z;if(n._frame)n._frame.position.z=z+.05;if(n._ornament)n._ornament.position.z=z+.08;if(n._callsRing)n._callsRing.position.z=z+.10;if(n._spinOverlay)n._spinOverlay.position.z=z+.18;}s.target.rotation.z=s.baseRotation;});
    motionOrnaments.forEach(function(s){s.target.rotation.z=s.baseRotation;});
    var assemblyOwnsAlpha=assemblyOwnsDataStarAlpha();motionStars.forEach(function(s){if(s.star){s.star.position.z=s.baseLocalZ;if(!assemblyOwnsAlpha)s.star.material.opacity=s.lodStarOpacity;s.star.material.rotation=s.phase||0;}if(s.glow){s.glow.position.z=s.baseLocalZ;if(!assemblyOwnsAlpha)s.glow.material.opacity=s.lodGlowOpacity;}if(!assemblyOwnsAlpha&&s.footprint&&s.footprint.material)s.footprint.material.opacity=s.lodFootprintOpacity;if(s.tether){if(!assemblyOwnsAlpha&&s.tether.material)s.tether.material.opacity=s.lodTetherOpacity;setTetherAnimatedEndpoint(s.tether,s.baseWorldZ);}});
    dataRayLines.forEach(function(line){if(line.material&&line.userData)line.material.opacity=line.userData._baseOpacity!=null?line.userData._baseOpacity:line.material.opacity;});
    rayG.children.forEach(function(line){if(line.material&&line.userData)line.material.opacity=line.userData._baseOpacity!=null?line.userData._baseOpacity:line.material.opacity;});
  }
  function applyMotion(t){
    lastScaleMotionUpdate=t;lastMotionFrameAt=performance.now();motionFrameUpdates++;
    if(!motionActive()){resetMotion();return;}
    if(AKASHA_MOTION_V1.tileBreath.enabled)motionTiles.forEach(function(s){var b=s.amplitude*Math.sin(t*s.speed+s.phase),n=fileById[s.objectId],z=(n&&n.z)||0;if(n){if(n._m)n._m.position.z=z+b;if(n._frame)n._frame.position.z=z+.05+b;if(n._ornament)n._ornament.position.z=z+.08+b;if(n._callsRing)n._callsRing.position.z=z+.10+b;if(n._spinOverlay)n._spinOverlay.position.z=z+.18+b;}s.target.rotation.z=s.baseRotation;});
    if(AKASHA_MOTION_V1.ornamentSpin.enabled)motionOrnaments.forEach(function(s){s.target.rotation.z=s.baseRotation+s.direction*t*s.spinSpeed*38+s.phase*.08;});
    if(AKASHA_MOTION_V1.dataStarHover.enabled){var assemblyOwnsAlpha=assemblyOwnsDataStarAlpha();motionStars.forEach(function(s){var selectedData=selectedKind==="data"&&selectedId===s.objectId,amp=selectedData?AKASHA_MOTION_V1.dataStarHover.focusedAmplitude:s.amplitude,bob=amp*Math.sin(t*s.speed+s.phase),pulse=.5+.5*Math.sin(t*(s.speed*.85)+s.phase);if(s.star){s.star.position.z=s.baseLocalZ+bob;if(!assemblyOwnsAlpha)s.star.material.opacity=s.lodStarOpacity+(s.lodStarOpacity>.3?.05:.025)*pulse;s.star.material.rotation=s.phase+t*(selectedData?3.3:.96)*(s.lodStarOpacity>.3?1:.5);}if(s.glow){s.glow.position.z=s.baseLocalZ+bob;if(!assemblyOwnsAlpha)s.glow.material.opacity=s.lodGlowOpacity+(s.lodGlowOpacity>.16?.08:.035)*pulse;}if(!assemblyOwnsAlpha&&s.footprint&&s.footprint.material)s.footprint.material.opacity=s.lodFootprintOpacity+(s.lodFootprintOpacity>.13?.025:.012)*pulse;setTetherAnimatedEndpoint(s.tether,s.baseWorldZ+bob);});}
    if(AKASHA_MOTION_V1.rayShimmer.enabled){dataRayLines.forEach(function(line){var base=line.userData&&line.userData._baseOpacity!=null?line.userData._baseOpacity:line.material.opacity,phase=line.userData&&line.userData._motionPhase||0,amp=showAllDataRays?.018:AKASHA_MOTION_V1.rayShimmer.opacityAmplitude;if(line.material)line.material.opacity=Math.max(.02,base+amp*Math.sin(t*AKASHA_MOTION_V1.rayShimmer.speed+phase));});rayG.children.forEach(function(line){var base=line.userData&&line.userData._baseOpacity!=null?line.userData._baseOpacity:line.material&&line.material.opacity||0,phase=line.userData&&line.userData._motionPhase||0;if(line.material)line.material.opacity=Math.max(.02,base+.08*Math.sin(t*.55+phase));});}
    if(performance.now()-lastMotionDiagUpdate>600){updateMotionDiagnostics();lastMotionDiagUpdate=performance.now();}
  }
  function updateMotionDiagnostics(){
    var classes={context:0,active:0,high:0,focal:0,void:0};motionTiles.forEach(function(s){classes[s.visualClass]=(classes[s.visualClass]||0)+1;});
    var d={enabled:motionEnabled,reducedMotion:AKASHA_MOTION_V1.reducedMotion,animatedFileTiles:motionActive()?motionTiles.length:0,animatedOrnaments:motionActive()?motionOrnaments.length:0,animatedContextPulseTiles:motionActive()?motionContextPulses.length:0,animatedDataStars:motionActive()?motionStars.length:0,animatedRays:motionActive()?dataRayLines.length+rayG.children.length:0,usesStableHash:true,mathRandomDetectedInMotionPath:false,frameAllocationsAvoided:true,stableHitboxesEnabled:true,countsByVisualClass:classes,spinPolicy:"all_ornament_kinds",spinVisualClasses:AKASHA_MOTION_V1.ornamentSpin.visualClasses.slice(),spinRates:{context:AKASHA_MOTION_V1.ornamentSpin.contextSpeed,active:AKASHA_MOTION_V1.ornamentSpin.activeSpeed,high:AKASHA_MOTION_V1.ornamentSpin.highSpeed,focal:AKASHA_MOTION_V1.ornamentSpin.focalSpeed},contextRateRatio:AKASHA_MOTION_V1.ornamentSpin.contextSpeed/AKASHA_MOTION_V1.ornamentSpin.activeSpeed,contextTilesUseRotatingOverlays:true};
    window.__AKASHA_MOTION_DIAGNOSTICS__=d;if(window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__)window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__.motion_diagnostics=d;return d;
  }
  function facetBadgeTex(kind){
    if(facetBadgeTextureCache[kind])return facetBadgeTextureCache[kind];
    var c=document.createElement("canvas"),x;c.width=c.height=96;x=c.getContext("2d");x.clearRect(0,0,96,96);x.translate(48,48);
    if(kind==="control"){x.fillStyle="rgba(217,175,85,.72)";x.strokeStyle="rgba(244,217,138,.9)";x.lineWidth=5;x.beginPath();x.arc(0,0,22,0,6.283);x.fill();x.stroke();x.strokeStyle="rgba(42,6,4,.95)";x.lineWidth=4;x.beginPath();x.moveTo(-10,0);x.lineTo(-2,9);x.lineTo(13,-11);x.stroke();}
    else if(kind==="scale"){x.fillStyle="rgba(199,154,58,.55)";x.strokeStyle="rgba(244,217,138,.82)";x.lineWidth=4;x.beginPath();x.moveTo(0,-28);x.lineTo(26,16);x.lineTo(-26,16);x.closePath();x.fill();x.stroke();}
    else if(kind==="review"){x.fillStyle="rgba(255,180,171,.28)";x.strokeStyle="rgba(244,217,138,.88)";x.lineWidth=4;x.beginPath();x.moveTo(0,-28);x.lineTo(25,25);x.lineTo(-25,25);x.closePath();x.fill();x.stroke();x.fillStyle="rgba(244,217,138,.90)";x.fillRect(-3,-10,6,19);x.fillRect(-3,14,6,6);}
    else{x.fillStyle="rgba(156,115,39,.50)";x.strokeStyle="rgba(217,175,85,.70)";x.lineWidth=4;x.beginPath();x.arc(0,0,18,0,6.283);x.fill();x.stroke();x.fillStyle="rgba(249,237,210,.75)";x.fillRect(-4,-4,8,8);}
    var tex=new THREE.CanvasTexture(c);facetBadgeTextureCache[kind]=tex;return tex;
  }
  function clearFacetBadges(){while(facetG.children.length){var c=facetG.children.pop();facetG.remove(c);if(c.material)c.material.dispose();}facetBadges=[];}
  function addFacetBadge(kind,node,x,y,z,scale){
    var sp=new THREE.Sprite(new THREE.SpriteMaterial({map:facetBadgeTex(kind),transparent:true,opacity:.82,depthWrite:false}));
    sp.position.set(x,y,z);sp.scale.set(scale,scale,1);sp.userData={type:"facet_badge",facetKind:kind,targetId:node&&node.id};sp.visible=false;facetG.add(sp);facetBadges.push(sp);return sp;
  }
  function placeFacetBadges(){
    clearFacetBadges();
    var sidecar=facetSidecar();if(!sidecar)return;
    (PACK.data||[]).forEach(function(d){
      var s=facetSummary("data_object",d.id),z=(d.finalZ||d.z+sky.position.z||42)+7;
      if((s.control&&((s.control.foundCount||0)+(s.control.unknownCount||0)+(s.control.notFoundCount||0)))>0)addFacetBadge("control",d,d.x+8,d.y+5,z,7.5);
      if((s.scalability&&((s.scalability.foundCount||0)+(s.scalability.reviewCount||0)+(s.scalability.unknownCount||0)))>0)addFacetBadge("scale",d,d.x-8,d.y+5,z,7.5);
      if((raysByDataObjectId[d.id]||[]).length)addFacetBadge("client",d,d.x,d.y-8,z,6.5);
      if((reviewSummary("data_object",d.id).candidateCount||0)>0)addFacetBadge("review",d,d.x+8,d.y-8,z+3,7.5);
    });
    (PACK.files||[]).forEach(function(f){
      var s=facetSummary("file",f.id),z=(f.z||0)+5;
      if(s.control&&s.control.foundCount>0)addFacetBadge("control",f,f.x+6,f.y+6,z,5.5);
      if(s.scalability&&((s.scalability.reviewCount||0)+(s.scalability.strongReviewCount||0))>0)addFacetBadge("scale",f,f.x-6,f.y+6,z,5.5);
      if((reviewSummary("file",f.id).candidateCount||0)>0)addFacetBadge("review",f,f.x,f.y-7,z+2,6);
    });
  }
  function updateFacetBadgeVisibility(){
    facetG.visible=showControlOverlay||showScalabilityOverlay||showClientOverlay||showReviewOverlay;
    facetBadges.forEach(function(b){var k=b.userData&&b.userData.facetKind;b.visible=(k==="control"&&showControlOverlay)||(k==="scale"&&showScalabilityOverlay)||(k==="client"&&showClientOverlay)||(k==="review"&&showReviewOverlay);});
  }
  // PR3 - PROOF-TIER MATERIAL LADDER (material only). Axes kept separate:
  //   disposition = accepted|abstained (line existence)  proof_tier = how derived (texture/weight/opacity)
  //   operation = read|write|rpc (hue, unchanged).  ai_inferred is OFF the ladder (ghost, unverified).
  function rayOperationHue(r){var op=r.operation_kind||"",isWrite=(op==="create"||op==="insert"||op==="update"||op==="delete"||op==="upsert"),isRpc=r.bridge_kind==="code_invokes_rpc_function";return {col:isRpc?0x8cc2be:(isWrite?0xe0975a:0x9fb6c8),baseOp:showAllDataRays?(isWrite?.14:.1):(isWrite?.62:.44)};}
  function rayMaterial(r){
    var h=rayOperationHue(r),col=h.col,baseOp=h.baseOp;
    if(r.disposition==="abstained"||r.proof_tier==="absent")return null; // no line; PR2 gap marker carries it
    // SINGLE styling path: proof_tier rows go tier->class->material; otherwise the data-ray ladder. No inline material decisions.
    var spec=r.proof_tier?AK_TIER_MATERIALS.materialFor(AK_TIER_MATERIALS.classFor(r.proof_tier)):AK_TIER_MATERIALS.rayMaterialFor(r.evidence_tier);
    return AK_TIER_MATERIALS.threeLineMaterial(spec,THREE,col,baseOp); // null spec -> gap-notch (no full line)
  }
  function dataRayLine(r){
    var a=meshById[r.sourceId],b=starById[r.targetDataId];if(!a||!b)return null;
    var sourceWorld=worldPointFor(a),targetWorld=worldPointFor(b);
    var geo=new THREE.BufferGeometry().setFromPoints([toGroupLocal(dataRayG,sourceWorld),toGroupLocal(dataRayG,targetWorld)]);
    var mat=rayMaterial(r);if(!mat){if(geo.dispose)geo.dispose();return null;} // absent/abstained -> no line
    var line=new THREE.Line(geo,mat);if(mat.type==="LineDashedMaterial")line.computeLineDistances();line.userData=r;r._baseOpacity=mat.opacity;r._motionPhase=stableUnit(motionSeed(),r.id||r.from_reference_id||r.sourceId,"data-ray-shimmer")*6.283;dataRayG.add(line);dataRayLines.push(line);return line;
  }
  function worldPointFor(obj){obj.updateWorldMatrix(true,false);return obj.getWorldPosition(new THREE.Vector3());}
  function toGroupLocal(group,worldPoint){group.updateWorldMatrix(true,false);return group.worldToLocal(worldPoint.clone());}
  function clearDataRays(){while(dataRayG.children.length){var c=dataRayG.children.pop();dataRayG.remove(c);if(c.geometry)c.geometry.dispose();if(c.material)c.material.dispose();}dataRayLines=[];}
  function addToIndex(map,key,ray){if(!key)return;(map[key]||(map[key]=[])).push(ray);}
  function buildDataRayIndexes(){(PACK.dataEdges||[]).forEach(function(r){rayById[r.id]=r;addToIndex(raysByFileId,r.sourceId,r);addToIndex(raysByDataObjectId,r.targetDataId,r);});(PACK.rpcRays||[]).forEach(function(r){if(r.source_file_ref)addToIndex(rpcByFileRef,r.source_file_ref,r);});}
  // Node-type-honest connectivity. DATA-access topology is what Akasha proves; import/module edges
  // are a SEPARATE graph (empty for repo-scan targets) and are labeled, never conflated.
  function connMetric(label,value){return '<div class="metric"><span>'+escHtml(label)+'</span><span>'+escHtml(String(value))+'</span></div>';}
  function renderConnectivity(kind,node){
    var grid=$("p-conn"),note=$("p-conn-note"); if(!grid) return; var html="",noteHtml="";
    var moduleExtracted=(PACK.edges||[]).length>0;
    if(kind==="data"){
      var inRays=raysByDataObjectId[node.id]||[]; var srcFiles={}; inRays.forEach(function(r){if(r.from_file_ref)srcFiles[r.from_file_ref]=1;});
      html=connMetric("Data references",inRays.length)+connMetric("Source files",Object.keys(srcFiles).length);
      noteHtml="Data object (sink): accessed by code; it does not access code. No outgoing accessor role.";
    } else if(kind==="file"){
      var outRays=raysByFileId[node.id]||[]; var tables={}; outRays.forEach(function(r){if(r.targetDataId)tables[r.targetDataId]=1;});
      var rpc=rpcByFileRef[node.ref]||[]; var fns={}; rpc.forEach(function(r){if(r.target_function_name)fns[r.target_function_name]=1;});
      html=connMetric("Data references",outRays.length)+connMetric("Tables touched",Object.keys(tables).length)+connMetric("DB functions called",Object.keys(fns).length);
      noteHtml=moduleExtracted?("Imports: "+(PACK.edges||[]).length+" proven module edges shown (ground seams; "+(PACK.edges||[]).filter(function(e2){return e2.sourceId===node.id||e2.targetId===node.id;}).length+" touching this file). Never a completeness claim."):"Imports: not extracted (module/import graph not built for this run). Data-access topology above is the proven signal.";
    } else { grid.innerHTML=""; if(note)note.textContent=""; return; }
    grid.innerHTML=html; if(note)note.textContent=noteHtml;
  }
  function dataRayEndpointAlignmentSample(){
    var sum=0,max=0,count=0;
    dataRayLines.slice(0,10).forEach(function(line){
      var r=line.userData,b=starById[r.targetDataId];if(!b||!line.geometry||!line.geometry.attributes||!line.geometry.attributes.position)return;
      line.updateWorldMatrix(true,false);b.updateWorldMatrix(true,false);
      var p=line.geometry.attributes.position,endpoint=new THREE.Vector3(p.getX(1),p.getY(1),p.getZ(1)),lineWorld=line.localToWorld(endpoint),starWorld=b.getWorldPosition(new THREE.Vector3()),dist=lineWorld.distanceTo(starWorld);
      sum+=dist;max=Math.max(max,dist);count++;
    });
    return {sampled_data_rays:count,average_data_ray_target_distance_after_fix:count?sum/count:0,max_data_ray_target_distance_after_fix:max};
  }
  function updateDrawDiagnostics(){
    var align=dataRayEndpointAlignmentSample();
    var d={mode:dataRayDrawMode,showAllDataRays:showAllDataRays,data_rays_loaded:(PACK.dataEdges||[]).length,data_rays_drawn:dataRayLines.length,data_rays_drawn_by_default:selectedKind?null:dataRayLines.length,visible_data_rays:visibleDataRays.length,selected_visible_data_rays:visibleDataRays.length,hidden_data_rays:hiddenDataRayCount,selectedNodeId:selectedId,selectedKind:selectedKind,cap:SELECTED_DATA_RAY_DRAW_CAP,data_ray_endpoint_alignment_checked:true,sampled_data_rays:align.sampled_data_rays,average_data_ray_target_distance_after_fix:align.average_data_ray_target_distance_after_fix,max_data_ray_target_distance_after_fix:align.max_data_ray_target_distance_after_fix,coordinate_space_fix:"world_to_dataRayG_local"};
    window.__AKASHA_RENDER_DRAW_DIAGNOSTICS__=d;
    if(window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__){window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__.draw_diagnostics=d;}
    return d;
  }
  function setDataRayBanner(info){
    if(PACK.fallback)return;
    if(showAllDataRays){$("banner").className="warn";$("banner").textContent="Debug mode: showing all "+info.drawn+" code-use lines. This is intentionally noisy and is not the normal view.";return;}
    if(info.mode==="data_rays_hidden_until_selection"){$("banner").className="";$("banner").textContent="Showing all "+(PACK.files||[]).length+" code files. This reads the code as written - it can't see what happens when the app runs. Select a file, table, or function to show the code places it can find.";return;}
    if(info.hidden>0){$("banner").className="warn";$("banner").textContent="Selection has "+info.total+" found code-use lines; showing "+info.drawn+" and hiding "+info.hidden+" so the map stays readable.";return;}
    $("banner").className="";$("banner").textContent="Selection: showing "+info.drawn+" places in the code that use this. "+codeUseWarning()+" "+deleteWarning();
  }
  function drawDataRays(rays,mode,total){
    clearDataRays();
    visibleDataRays=rays.slice();
    hiddenDataRayCount=Math.max(0,(total==null?rays.length:total)-rays.length);
    dataRayDrawMode=mode;
    visibleDataRays.forEach(dataRayLine);
    updateDrawDiagnostics();
    return {mode:mode,total:total==null?rays.length:total,drawn:dataRayLines.length,hidden:hiddenDataRayCount};
  }
  function updateVisibleDataRaysForSelection(){
    var rays=[],mode="data_rays_hidden_until_selection",total=0;
    if(showAllDataRays){rays=(PACK.dataEdges||[]);mode="diagnostic_all_data_rays";total=rays.length;return drawDataRays(rays,mode,total);}
    if(selectedKind==="file"&&selectedId){rays=raysByFileId[selectedId]||[];mode="selected_file_data_rays";total=rays.length;return drawDataRays(rays.slice(0,SELECTED_DATA_RAY_DRAW_CAP),mode,total);}
    if(selectedKind==="data"&&selectedId){rays=raysByDataObjectId[selectedId]||[];mode="selected_data_star_incoming_rays";total=rays.length;return drawDataRays(rays.slice(0,SELECTED_DATA_RAY_DRAW_CAP),mode,total);}
    if(selectedKind==="data_ray"&&selectedId&&rayById[selectedId]){rays=[rayById[selectedId]];mode="selected_single_data_ray";total=1;return drawDataRays(rays,mode,total);}
    return drawDataRays([],"data_rays_hidden_until_selection",0);
  }
  function buildGrid(ext){var mat=new THREE.LineBasicMaterial({color:DIM,opacity:.035,transparent:true}),pts=[];for(var q=-ext;q<=ext;q++){for(var r=-ext;r<=ext;r++){if(axialDistance({q:q,r:r},{q:0,r:0})>ext)continue;var a=latticeToWorld(q,r),b=latticeToWorld(q+1,r),c=latticeToWorld(q,r+1);pts.push(new THREE.Vector3(a.x,a.y,-1.35),new THREE.Vector3(b.x,b.y,-1.35),new THREE.Vector3(a.x,a.y,-1.35),new THREE.Vector3(c.x,c.y,-1.35));}}gridG.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts),mat));}
  function focusFileSet(){
    var set={};if(selectedKind==="file"&&selectedId){set[selectedId]=1;visibleEdgesFor(selectedId).slice(0,SELECTED_THREAD_DRAW_CAP).forEach(function(e){set[e.sourceId]=1;set[e.targetId]=1;});}
    if(selectedKind==="data"&&selectedId){(raysByDataObjectId[selectedId]||[]).slice(0,SELECTED_DATA_RAY_DRAW_CAP).forEach(function(r){set[r.sourceId]=1;});}
    if(selectedKind==="data_ray"&&selectedId&&rayById[selectedId])set[rayById[selectedId].sourceId]=1;
    return set;
  }
  function projectedInView(obj,margin){
    obj.updateWorldMatrix(true,false);var p=obj.getWorldPosition(new THREE.Vector3()).project(camera);
    return p.z>-1&&p.z<1&&p.x>-1-margin&&p.x<1+margin&&p.y>-1-margin&&p.y<1+margin;
  }
  function currentLodLevel(){
    var target=controls?controls.target:nav.target,dist=camera.position.distanceTo(target);
    var level=selectedId?3:dist>LOD_OVERVIEW_DISTANCE?0:dist>LOD_MID_DISTANCE?1:dist>LOD_CLOSE_DISTANCE?2:3;
    return Math.max(0,level-qualityLodBias);
  }
  function applyLodAndCulling(){
    if(window.__E8&&(window.__E8.level===0||window.__E8.folding))return; // L0 owns its own presentation
    // E9: zoom-threshold L2 — deep zoom on a selected tile resolves it; zooming out folds it back
    if(window.__E9&&window.__E9.zoomAuto&&ASM&&!ASM.running&&ASM.played){ // only after this renderer instance has initialized its assembly state
      var tgt0=controls?controls.target:nav.target,dist0=camera.position.distanceTo(tgt0);
      if(dist0<26&&selectedKind==="file"&&selectedId&&fileById[selectedId]&&window.__E9.l2.indexOf(selectedId)<0)e9EnterL2(fileById[selectedId]);
      else if(window.__E9.l2.length&&dist0>Math.max(64,(window.__E9.entryDist||0)*1.6))e9ExitAll();
    }
    var lod=currentLodLevel(),focus=focusFileSet(),visibleOrnaments=0,visibleFiles=0,referenceScale=fileOrnaments.length<=34,assemblyOwnsAlpha=assemblyOwnsDataStarAlpha(),lodTarget=controls?controls.target:nav.target,lodDistance=camera.position.distanceTo(lodTarget);
    if(callsVeins)callsVeins.setLodDistance(lodDistance);
    fileOrnaments.forEach(function(o){var n=o.userData||{},body=n._m,inView=projectedInView(body,.32),showBase=referenceScale||inView,showFull=showBase;if(inView)visibleFiles++;o.visible=showBase;if(n._spinOverlay)n._spinOverlay.visible=showFull;if(showBase)visibleOrnaments++;});
    fileMeshes.forEach(function(m){m.visible=true;var n=m.userData||{};if(n._frame)n._frame.visible=true;});
    starMeshes.forEach(function(s,i){var d=s.userData||{},lit=d.dark_star_state==="lit_accepted_bridge",anchored=d.placementMode==="anchored-hover"&&d.anchorFileIds&&d.anchorFileIds.length>0,selectedData=selectedKind==="data"&&selectedId===d.id,focusHit=(d.anchorFileIds||[]).some(function(id){return !!focus[id];}),show=anchored&&(lit||selectedData||focusHit),showConnector=selectedData||focusHit||(selectedKind==="data_ray"&&rayById[selectedId]&&rayById[selectedId].targetDataId===d.id),starOpacity=(window.__E7&&window.__E7.mode&&!window.__E7.memberStars[d.id])?.45:(selectedData?(lit ? .92 : .45):(lit ? .55 : .45)),glowOpacity=(window.__E7&&window.__E7.mode&&!window.__E7.memberStars[d.id])?(lit ? .10 : .05):(selectedData?(lit ? .55 : .26):(lit ? .22 : .10)),footprintOpacity=lit ? .34 : .18,tetherOpacity=showConnector ? (lit ? .24 : .10) : 0,ms=motionStars[i];if(ms){starOpacity*=ms.starSearchFactor;glowOpacity*=ms.glowSearchFactor;}s.visible=show;var showFoot=show&&!!(window.AK_DEV&&window.AK_DEV.showDataAnchorFootprints)&&!!($("dev-hud")&&$("dev-hud").classList.contains("show"));if(dataFootprints[i])dataFootprints[i].visible=showFoot;if(dataGlows[i])dataGlows[i].visible=show;if(dataTethers[i])dataTethers[i].visible=show&&showConnector;if(ms){ms.lodStarOpacity=starOpacity;ms.lodGlowOpacity=glowOpacity;ms.lodFootprintOpacity=footprintOpacity;ms.lodTetherOpacity=tetherOpacity;}if(!assemblyOwnsAlpha){if(s.material)s.material.opacity=starOpacity;if(dataGlows[i]&&dataGlows[i].material)dataGlows[i].material.opacity=glowOpacity;if(dataFootprints[i]&&dataFootprints[i].material)dataFootprints[i].material.opacity=footprintOpacity;if(dataTethers[i]&&dataTethers[i].material)dataTethers[i].material.opacity=tetherOpacity;}});
    window.__AKASHA_DATA_STAR_ALPHA_OWNERSHIP__={owner:assemblyOwnsAlpha?"assembly":"steady_state",assemblyRunning:assemblyOwnsAlpha,dataStars:motionStars.length,starGlowPairs:motionStars.filter(function(s){return !!s.star&&!!s.glow;}).length,baseOpacityImmutable:true,lodWritesDeferred:assemblyOwnsAlpha};
    window.__AKASHA_DATA_STAR_PASS_DIAGNOSTICS__=[{row:14,name:"diesel.instance_actions",control:"on_field"},{row:36,name:"diesel.post",control:"on_field"},{row:42,name:"diesel.received_activity",control:"fringe"}].map(function(sample){var s=motionStars.filter(function(item){return String(item.objectId||"").endsWith(":"+sample.name);})[0],p=s&&s.star?s.star.getWorldPosition(new THREE.Vector3()).project(camera):null;return {row:sample.row,name:sample.name,control:sample.control,id:s&&s.objectId||null,visible:!!(s&&s.star&&s.star.visible),starOrder:s&&s.star?s.star.renderOrder:null,glowOrder:s&&s.glow?s.glow.renderOrder:null,depthTest:!!(s&&s.star&&s.star.material.depthTest),depthWrite:!!(s&&s.star&&s.star.material.depthWrite),starOpacity:s&&s.star?Number(s.star.material.opacity):null,glowOpacity:s&&s.glow?Number(s.glow.material.opacity):null,screen:p?{x:(p.x*.5+.5)*renderer.domElement.clientWidth,y:(-p.y*.5+.5)*renderer.domElement.clientHeight,z:p.z}:null};});
    if(fullRenderDiagnostics)renderer.domElement.dataset.akStarPass=JSON.stringify(window.__AKASHA_DATA_STAR_PASS_DIAGNOSTICS__);
    updateFacetBadgeVisibility();
    if(backgroundPlane)backgroundPlane.visible=true;
    lastLodLevel=lod;
    return updatePerfDiagnostics(lod,visibleFiles,visibleOrnaments);
  }
  function updatePerfDiagnostics(lod,visibleFiles,visibleOrnaments){
    var visibleFacetBadges=facetBadges.filter(function(s){return s.visible;}).length;
    var acceptedCalls=typeof callsRenderedRows==="number"?callsRenderedRows:0,callsVisible=!!(callsG&&callsG.visible);
    var actual=renderer.info&&renderer.info.render?renderer.info.render:{calls:0,triangles:0,lines:0,points:0};
    var d={lodLevel:lod,visibleFileTiles:visibleFiles,acceptedFileBodies:fileMeshes.length,renderedFileBodies:fileMeshes.filter(function(m){return m.visible;}).length,acceptedFileFrames:(PACK.files||[]).filter(function(n){return !!n._frame;}).length,renderedFileFrames:(PACK.files||[]).filter(function(n){return !!n._frame&&n._frame.visible!==false;}).length,acceptedFileOrnaments:fileOrnaments.length,renderedFileOrnaments:visibleOrnaments,culledFileOrnaments:Math.max(0,fileOrnaments.length-visibleOrnaments),ornamentSelection:fileOrnaments.length<=34?"reference-scale full-detail":"all ornament kinds remain registered; potato may reduce visible spin overlays only through LOD",referenceScaleInert:fileOrnaments.length<=34,renderedFillerCells:0,acceptedCallEdges:acceptedCalls,renderedCallEdges:callsVisible?acceptedCalls:0,acceptedDataStars:starMeshes.length,renderedDataStars:starMeshes.filter(function(s){return s.visible;}).length,renderedDataFootprints:dataFootprints.filter(function(s){return s.visible;}).length,renderedDataTethers:dataTethers.filter(function(s){return s.visible;}).length,acceptedDataRays:(PACK.dataEdges||[]).length,renderedDataRays:dataRayLines.length,renderedFacetBadges:visibleFacetBadges,controlOverlayVisible:showControlOverlay,scalabilityOverlayVisible:showScalabilityOverlay,clientTypeOverlayVisible:showClientOverlay,reviewCandidateOverlayVisible:showReviewOverlay,textureCacheSize:Object.keys(textureCache).length,actualDrawCalls:actual.calls,actualTriangles:actual.triangles,actualLines:actual.lines,actualPoints:actual.points,drawCallEstimatorRetired:true,atlas:window.__AKASHA_ATLAS_DIAGNOSTICS__||null,annotationBatch:window.__AKASHA_ANNOTATION_BATCH_DIAGNOSTICS__||null,dataStarPlacementMode:"anchored-hover",dataHoverCues:"footprint+glow_default,tether_on_selection",orbitLayoutActive:false,maxZoomOutDistance:maxZoomOutDistance};
    if(fullRenderDiagnostics&&qualityChip){var ft=renderedFrameTimes.slice(-90),fav=ft.length?ft.reduce(function(a,b){return a+b;},0)/ft.length:0,fs=ft.slice().sort(function(a,b){return a-b;});qualityChip.dataset.drawCalls=String(actual.calls);qualityChip.dataset.triangles=String(actual.triangles);qualityChip.dataset.measuredFps=String(fav?1000/fav:0);qualityChip.dataset.p95FrameMs=String(fs.length?fs[Math.floor(fs.length*.95)]:0);qualityChip.dataset.rung=qualityRung;qualityChip.dataset.mode=qualityMode;qualityChip.dataset.rasterRatio=String(scaleRasterRatio);qualityChip.dataset.idleRenderSkips=String(idleRenderSkips);updateQualityChip();}
    window.__AKASHA_RENDER_PERF_DIAGNOSTICS__=d;
    if(window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__)window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__.perf_diagnostics=d;
    return d;
  }
  function placeExt(i,n,total){var rad=410,ang=i/Math.max(1,total)*6.283,sp=new THREE.Sprite(new THREE.SpriteMaterial({color:0xc08a52,transparent:true,opacity:.45}));sp.position.set(Math.cos(ang)*rad,Math.sin(ang)*rad*.78,-4);sp.scale.set(10,10,1);sp.userData=n;extG.add(sp);}
  function threadLine(e,diagnostic){
    var a=meshById[e.sourceId],b=meshById[e.targetId];if(!a||!b)return null;
    var geo=new THREE.BufferGeometry().setFromPoints([a.position.clone(),b.position.clone()]);
    var mat=new THREE.LineBasicMaterial({color:diagnostic?DIM:RAY,transparent:true,opacity:diagnostic ? .12 : .72});
    var line=new THREE.Line(geo,mat);line.userData=e;e._baseOpacity=mat.opacity;e._motionPhase=stableUnit(motionSeed(),e.id||e.sourceId,e.targetId,"thread-shimmer")*6.283;rayG.add(line);return line;
  }
  function clearThreads(){while(rayG.children.length){var c=rayG.children.pop();rayG.remove(c);if(c.geometry)c.geometry.dispose();if(c.material)c.material.dispose();}}
  function edgeNeighborImportance(e,id){var other=e.sourceId===id?e.targetId:e.sourceId;return fileById[other]?fileById[other].importance||0:0;}
  function visibleEdgesFor(id){return PACK.edges.filter(function(e){return e.sourceId===id||e.targetId===id;}).sort(function(a,b){return edgeNeighborImportance(b,id)-edgeNeighborImportance(a,id)||String(a.id||"").localeCompare(String(b.id||""))||String(a.sourceRef||"").localeCompare(String(b.sourceRef||""))||String(a.targetRef||"").localeCompare(String(b.targetRef||""));});}
  function showSelectedThreads(id){clearThreads();var edges=visibleEdgesFor(id),drawn=edges.slice(0,SELECTED_THREAD_DRAW_CAP);drawn.forEach(function(e){threadLine(e,false);});if(edges.length>drawn.length){$("banner").className="warn";$("banner").textContent="Selected file has "+edges.length+" file-to-file links; showing the top "+drawn.length+". "+(edges.length-drawn.length)+" more are listed in Details.";}return {total:edges.length,drawn:drawn.length,capped:edges.length>drawn.length};}
  function showAllThreads(){clearThreads();PACK.edges.forEach(function(e){threadLine(e,true);});$("banner").className="warn";$("banner").textContent="Debug mode: showing all "+PACK.edges.length+" file-to-file links. This is intentionally noisy and is not the normal view.";}
  function updateProjectionLabel(){
    var d=window.__AKASHA_PROJECTION_DIAGNOSTICS__;if(!$("projection-label")||!d)return;
    var basis=d.modeRequested==="auto"&&d.layoutBasis&&d.familyResolved!=="nebula"?", based on "+d.layoutBasis:"";
    $("projection-label").textContent=(d.modeRequested==="auto"?"Auto -> "+familyLabel(d.familyResolved):familyLabel(d.familyResolved))+basis;
  }
  // ---- Arrangement layer: re-place the 18 file tiles in data-driven layouts; stars re-anchor via applyDataStarAnchors ----
  function arrDir(f){var p=String(f.ref||"");if(p.indexOf("supabase/migrations")>=0)return "migrations";if(p.indexOf("supabase/functions")>=0)return "functions";if(p.indexOf("apps/mobile")>=0)return "mobile";if(p.indexOf("apps/web")>=0)return "web";return "other";}
  function arrEdgesByFile(){var m={};(PACK.dataEdges||[]).forEach(function(r){(m[r.sourceId]||(m[r.sourceId]=[])).push(r.targetDataId);});return m;}
  function computeArrangementTargets(name){
    var FILES=PACK.files,N=FILES.length,TAU=6.28318,GA=2.39996;
    var ranked=FILES.slice().sort(function(a,b){return (b.topologyScore||0)-(a.topologyScore||0);});ranked.forEach(function(f,i){f._rank=i;});
    var edgesByFile=arrEdgesByFile();
    function setT(f,x,y,z){f._tx=x;f._ty=y;f._tz=z;}
    if(name==="flow"){
      if(!window.AkashaFlowLayout||typeof window.AkashaFlowLayout.computeFlowLayout!=="function")throw new Error("FLOW_LAYOUT_RUNTIME_MISSING");
      var flow=preparedFlowTargets;if(!flow)throw new Error("FLOW_TARGETS_NOT_READY");
      flow.rows.forEach(function(row){var f=fileById[row.fileId]||FILES.filter(function(x){return x.id===row.fileId;})[0];if(f)setT(f,row.x,row.y,row.z);});
      window.__AKASHA_FLOW_LAYOUT_DIAGNOSTICS__=flow.diagnostics;
      window.__AKASHA_FLOW_LAYOUT_ROWS__=flow.rows;
    }else if(name==="rose"){
      ranked.forEach(function(f,i){if(i===0){setT(f,0,0,12);return;}if(i<=6){var idx=i-1,ang=idx/6*TAU+0.3;setT(f,Math.cos(ang)*52,Math.sin(ang)*52,6);return;}var idx2=i-7,cnt2=Math.max(1,N-7),ang2=idx2/cnt2*TAU+0.9;setT(f,Math.cos(ang2)*100,Math.sin(ang2)*100,0);});
    }else if(name==="spiral"){
      ranked.forEach(function(f,i){var ang=i*GA,r=20*Math.sqrt(i);setT(f,Math.cos(ang)*r,Math.sin(ang)*r,Math.max(0,9-i*0.5));});
    }else if(name==="islands"){
      var groups={};FILES.forEach(function(f){var k=arrDir(f);(groups[k]||(groups[k]=[])).push(f);});var keys=Object.keys(groups).sort(),G=keys.length;
      keys.forEach(function(k,gi){var members=groups[k].sort(function(a,b){return (b.topologyScore||0)-(a.topologyScore||0);}),ga=gi/G*TAU-Math.PI/2,gcx=Math.cos(ga)*102,gcy=Math.sin(ga)*102;members.forEach(function(f,j){if(j===0){setT(f,gcx,gcy,4);return;}var la=j*GA,lr=10*Math.sqrt(j);setT(f,gcx+Math.cos(la)*lr,gcy+Math.sin(la)*lr,0);});});
    }else if(name==="orrery"){
      var prim={};FILES.forEach(function(f){var ts=edgesByFile[f.id]||[],cnt={},best=null,bn=0;ts.forEach(function(t){cnt[t]=(cnt[t]||0)+1;if(cnt[t]>bn){bn=cnt[t];best=t;}});prim[f.id]=best;});
      var groups={},unbound=[];FILES.forEach(function(f){var p=prim[f.id];if(!p){unbound.push(f);return;}(groups[p]||(groups[p]=[])).push(f);});var keys=Object.keys(groups).sort(),G=keys.length;
      keys.forEach(function(k,gi){var members=groups[k].sort(function(a,b){return (b.topologyScore||0)-(a.topologyScore||0);}),ga=gi/G*TAU-Math.PI/2,gcx=Math.cos(ga)*108,gcy=Math.sin(ga)*108;members.forEach(function(f,j){var la=j/Math.max(1,members.length)*TAU,lr=members.length>1?26:0;setT(f,gcx+Math.cos(la)*lr,gcy+Math.sin(la)*lr,0);});});
      unbound.forEach(function(f,j){var a=j/Math.max(1,unbound.length)*TAU;setT(f,Math.cos(a)*14,Math.sin(a)*14,2);});
    }else if(name==="strata"){
      var order={mobile:3,web:2,functions:1,migrations:0,other:2},bands={};FILES.forEach(function(f){var k=arrDir(f);(bands[k]||(bands[k]=[])).push(f);});
      Object.keys(bands).forEach(function(k){var arr=bands[k].sort(function(a,b){return (b.topologyScore||0)-(a.topologyScore||0);}),cnt=arr.length,y=((order[k]!=null?order[k]:2)-1.5)*48;arr.forEach(function(f,k2){setT(f,(k2-(cnt-1)/2)*38,y,(order[k]||0)*3);});});
    }else{FILES.forEach(function(f){setT(f,f.canonicalX,f.canonicalY,f.canonicalZ||0);});}
  }
  var arrTween=null,currentArrangement="compact";
  var preparedFlowTargets=null,flowPreparation=null,arrangementRequestSerial=0,flowPreparationState="not_started";
  function prepareFlowTargets(){
    if(flowPreparation)return flowPreparation;
    flowPreparationState="computing";
    flowPreparation=window.AkashaFlowLayout.prepareTargets(PACK.files,PACK.callsEdges||[],PACK.districts||[],{envelope:PACK.envelope||null,renderPackPath:PACK.renderPackPath||PACK.base||null,summary:PACK.summary||null}).then(function(result){preparedFlowTargets=result;flowPreparationState="ready";return result;},function(error){flowPreparationState="failed";flowPreparation=null;throw error;});
    return flowPreparation;
  }
  var ARRANGEMENT_DURATION_MS=800;
  // One allocation per pack. Tween frames only mutate these rows and pack positions.
  var arrangementRows=(PACK.files||[]).map(function(f){return{fileId:f.id,x:f.x,y:f.y,z:f.z||0};});
  var ARR_LABEL={compact:"Compact mosaic",flow:"Flow-aligned",rose:"Rose window",orrery:"Orrery",islands:"Islands (by folder)",spiral:"Spiral (by importance)",strata:"Strata (by layer)"};
  var ARR_BASIS={compact:"shared-data + same-directory clustering",flow:"position = call coupling \u00b7 peripheral tiles have no proven calls",rose:"connectivity rank, hub at center",orrery:"grouped by most-used table",islands:"grouped by source folder",spiral:"golden-angle by importance rank",strata:"architectural layer, mobile to migrations"};
  function setArrangement(name){
    var request=++arrangementRequestSerial;
    if(name==="flow"&&!preparedFlowTargets){
      if($("projection-label"))$("projection-label").textContent="Preparing Flow layout — map remains interactive.";
      return prepareFlowTargets().then(function(){if(request===arrangementRequestSerial)setArrangement(name);},function(error){if(request===arrangementRequestSerial&&$("projection-label"))$("projection-label").textContent="Flow layout unavailable: "+error.message;});
    }
    if(!ARR_LABEL[name])name="compact";var outgoing=currentArrangement;currentArrangement=name;
    beginPositionMotion("layout-transition");
    computeArrangementTargets(name);
    var maxTravel=0;PACK.files.forEach(function(f){f._sx=f.x;f._sy=f.y;f._sz=f.z||0;f._arrTravel=Math.hypot(f._tx-f._sx,f._ty-f._sy,f._tz-f._sz);maxTravel=Math.max(maxTravel,f._arrTravel);});
    arrTween={t:0,startTime:performance.now(),durationMs:ARRANGEMENT_DURATION_MS,slow:name==="flow"||outgoing==="flow",maxTravel:maxTravel};
    if(!callsVeins){selectedId=null;selectedKind=null;if($("panel"))$("panel").classList.remove("show");}
    allThreads=false;clearThreads();var di=updateVisibleDataRaysForSelection();setDataRayBanner(di);
    if($("projection-label"))$("projection-label").textContent=name==="compact"?"Compact mosaic \u2014 layout view, adjacency optimized for related files. Proximity suggests, edges prove.":name==="flow"?"Flow-aligned \u2014 "+ARR_BASIS.flow:ARR_LABEL[name]+" \u2014 layout view, based on "+ARR_BASIS[name];
    if($("projection-mode"))$("projection-mode").value=name;
  }
  function stepArrangementTween(now){
    if(!arrTween)return;
    arrTween.t=Math.max(0,Math.min(1,(now-arrTween.startTime)/arrTween.durationMs));
    for(var i=0;i<PACK.files.length;i++){var f=PACK.files[i],row=arrangementRows[i],delay=arrTween.slow&&arrTween.maxTravel?0.34*Math.min(1,f._arrTravel/arrTween.maxTravel):0,localT=Math.max(0,Math.min(1,(arrTween.t-delay)/(1-delay))),e=localT<.5?2*localT*localT:1-Math.pow(-2*localT+2,2)/2;row.x=lerp(f._sx,f._tx,e);row.y=lerp(f._sy,f._ty,e);row.z=lerp(f._sz,f._tz,e);}
    positionPerformance.frameUpdates++;
    setLayoutPositions(arrangementRows,{kind:"frame"});
    if(arrTween.t>=1){arrTween=null;invalidatePositionDependents("commit");endPositionMotion("position-authority-frame");endPositionMotion("layout-transition");}
  }
  function setInitialArrangement(name){
    if(!ARR_LABEL[name]||name==="compact")return;
    if(name==="flow"&&!preparedFlowTargets){setArrangement(name);return;}
    currentArrangement=name;
    computeArrangementTargets(name);
    setLayoutPositions(PACK.files.map(function(f){return {fileId:f.id,x:f._tx,y:f._ty,z:f._tz};}),{kind:"commit"});
    if($("projection-label"))$("projection-label").textContent=name==="flow"?"Flow-aligned \u2014 "+ARR_BASIS.flow:ARR_LABEL[name]+" \u2014 layout view, based on "+ARR_BASIS[name];
    if($("projection-mode"))$("projection-mode").value=name;
  }
  function updateProjectionMode(mode){
    projectionModeRequested=mode||"auto";projectionDiagnostics=projectTilesByFamily(PACK,projectionModeRequested);
    updateFileDisplayMeshes();applyDataStarAnchors(PACK);updateDataVisualPositions();
    placeFacetBadges();updateFacetBadgeVisibility();
    var dataInfo=updateVisibleDataRaysForSelection();setDataRayBanner(dataInfo);
    if(allThreads)showAllThreads();else{clearThreads();if(selectedKind==="file"&&selectedId)showSelectedThreads(selectedId);}
    updateZoomBounds(true);
    applyLodAndCulling();updateProjectionLabel();updateHud(PACK);
  }
  function updateHud(p){
    var s=p.summary||{},c=p.coverage||{},prov=p.provenance||{},dirty=prov.worktree_dirty!=null?String(prov.worktree_dirty):"true",fileCount=s.file_tile_count||s.graph_node_count||p.files.length,edgeCount=s.module_edge_count||s.graph_edge_count||p.edges.length,invOnly=c.inventory_only_files_excluded||s.inventory_only_file_count||0;
    var proj=window.__AKASHA_PROJECTION_DIAGNOSTICS__,projText=proj?(" - map shape "+(proj.modeRequested==="auto"?"auto -> "+familyLabel(proj.familyResolved):familyLabel(proj.familyResolved))):"";
    $("h-title").textContent=p.demo?"Akasha demo":"Akasha Globe"+projText;
    $("h-sub").textContent=(p.fallback?("Demo: "+p.error):("All "+fileCount+" code files shown. "+(s.files_inventoried?s.files_inventoried+" total files were counted, but most are config, data, and assets - not code. ":"Config, data, and asset files are not code and are not shown. ")+(c.bridged_data_objects||0)+" of "+(s.data_star_count||0)+" tables and functions are linked to code that uses them. "+deleteWarning()));
    $("banner").className=p.fallback?"warn":"";
    $("banner").textContent=p.demo?"Demo data. This does not represent a scanned repo.":"Showing all "+fileCount+" code files. This reads the code as written - it can't see what happens when the app runs.";
  }
  function inspect(n){
    selectedId=n.id;allThreads=false;$("t-rays").classList.add("off");var shown=showSelectedThreads(n.id),neighbors=visibleEdgesFor(n.id).slice(0,12);
    $("p-name").textContent=n.ref;$("p-kind").textContent="CODE FILE - "+(n.language||"unknown");$("p-in").textContent=n.incomingDegree;$("p-out").textContent=n.outgoingDegree;$("p-threads").textContent=shown.drawn+" / "+shown.total;$("p-iso").textContent=fileStatusLabel(n.isolation_reason);
    $("p-ext").textContent="Outside packages are not shown in this view.";
    $("p-scip").textContent=PACK.scip&&PACK.scip.rows?("symbols "+PACK.scip.rows.symbol_rows+" · uses "+PACK.scip.rows.occurrence_rows+" · file links "+PACK.scip.rows.symbol_edge_rows):"summary unavailable";
    $("p-note").textContent=codeUseWarning()+" "+deleteWarning();
    $("p-neighbors").innerHTML=neighbors.map(function(e){var other=e.sourceId===n.id?e.targetRef:e.sourceRef;return "<li>"+(e.sourceId===n.id?"uses file: ":"used by file: ")+String(other||"unknown")+"</li>";}).join("");
    $("panel").classList.add("show");
  }
  function attrsFor(id){return (PACK.attributes||[]).filter(function(a){return a.parent_data_object_id===id;});}
  function dbFor(id){return (PACK.dbInternal||[]).filter(function(a){return a.parent_data_object_id===id;});}
  function inspectFile(n){
    selectedId=n.id;selectedKind="file";allThreads=false;$("t-rays").classList.add("off");var shown=showSelectedThreads(n.id),neighbors=visibleEdgesFor(n.id).slice(0,12),dataRays=raysByFileId[n.id]||[],dataShown=updateVisibleDataRaysForSelection();setDataRayBanner(dataShown);
    $("p-name").textContent=n.ref;$("p-kind").textContent="CODE FILE";$("p-in").textContent=n.incomingDegree;$("p-out").textContent=n.outgoingDegree;$("p-threads").textContent=shown.drawn+" / "+shown.total+" file links, "+dataShown.drawn+" / "+dataShown.total+" code-use lines";$("p-iso").textContent=fileStatusLabel(n.isolation_reason);
    $("p-ext").textContent="Outside packages are not shown in this view.";$("p-scip").textContent="current map only";
    $("p-note").textContent=codeUseWarning()+" "+deleteWarning();
    $("p-neighbors").innerHTML=dataRays.slice(0,8).map(function(r){return "<li>accesses table: "+escHtml(String(r.to_qualified_name))+" - "+codeUseKindLabel(r.bridge_kind)+(r.evidence_grain?" ["+escHtml(r.evidence_grain)+"]":(r.evidence_tier?" ["+escHtml(r.evidence_tier)+"]":""))+"</li>";}).concat((rpcByFileRef[n.ref]||[]).slice(0,6).map(function(r){return "<li>calls DB function: "+escHtml(String(r.target_function_name))+" [rpc_function_call]</li>";})).concat(neighbors.slice(0,6).map(function(e){var other=e.sourceId===n.id?e.targetId:e.sourceId;return "<li>"+(e.sourceId===n.id?"imports file: ":"imported by file: ")+escHtml(String(fileById[other]?fileById[other].ref:other))+"</li>";})).join("");
    $("panel").classList.add("show");
    if(callsVeins)callsVeins.select(n.id);
  }
  function inspectData(n){
    selectedId=n.id;selectedKind="data";clearThreads();var attrs=attrsFor(n.id),db=dbFor(n.id),rays=raysByDataObjectId[n.id]||[],dataShown=updateVisibleDataRaysForSelection();setDataRayBanner(dataShown);
    $("p-name").textContent=n.qualified_name;$("p-kind").textContent=objectKindLabel(n.object_kind).toUpperCase();$("p-in").textContent=rays.length;$("p-out").textContent="0";$("p-threads").textContent=foundStatusLabel(n.no_bridge_evidence)+"; "+dataShown.drawn+" / "+dataShown.total+" code-use lines";$("p-iso").textContent=foundStatusLabel(n.no_bridge_evidence);
    $("p-ext").textContent="parts of a table "+attrs.length;$("p-scip").textContent="runs inside the database "+db.length;
    $("p-note").textContent=n.no_bridge_evidence?"Dim = nothing in the code was found using it yet. Not the same as unused. "+deleteWarning():codeUseWarning()+" "+deleteWarning();
    $("p-neighbors").innerHTML=attrs.slice(0,8).map(function(a){return "<li>part of table: "+a.qualified_name+" ("+a.object_kind+")</li>";}).concat(db.slice(0,6).map(function(d){return "<li>runs inside the database: "+d.qualified_name+" - not called from app code.</li>";})).concat(rays.slice(0,8).map(function(r){return "<li>referenced by: "+escHtml(r.from_file_ref)+(r.evidence_grain?" ["+escHtml(r.evidence_grain)+"]":(r.evidence_tier?" ["+escHtml(r.evidence_tier)+"]":""))+"</li>";})).join("");
    $("panel").classList.add("show");
  }
  function inspectDataRay(r){
    selectedId=r.id;selectedKind="data_ray";clearThreads();var dataShown=updateVisibleDataRaysForSelection();setDataRayBanner(dataShown);$("p-name").textContent=r.from_file_ref+" -> "+r.to_qualified_name;$("p-kind").textContent="CODE USE";$("p-in").textContent=r.from_file_ref;$("p-out").textContent=r.to_qualified_name;$("p-threads").textContent=codeUseKindLabel(r.bridge_kind);$("p-iso").textContent=r.evidence_tier;$("p-ext").textContent="seen while the app runs: "+String(r.runtime_access_claimed);$("p-scip").textContent="app-run chain shown: "+String(r.data_lineage_claimed);$("p-note").textContent=codeUseWarning()+" "+deleteWarning();$("p-neighbors").innerHTML="<li>from file: "+r.from_file_ref+"</li><li>to table/function: "+r.to_qualified_name+"</li>";$("panel").classList.add("show");
  }
  // Stack-tier header line (annex C5). Materials come ONLY from AK_TIER_MATERIALS — no dash ratios or material choices inline here.
  function renderStackTierChip(tiers){
    var el=$("chip-stack-tiers");if(!el)return;
    if(!tiers||typeof tiers!=="object"||!Object.keys(tiers).length){el.style.display="none";el.innerHTML="";return;}
    var NAMES={rust:"Rust",typescript:"TS",python:"Python"};
    var parts=Object.keys(tiers).map(function(k){
      var cls=(tiers[k]&&tiers[k].precisionClass)||"unavailable",m=window.AK_TIER_MATERIALS.materialFor(cls);
      var name=NAMES[k]||(k.charAt(0).toUpperCase()+k.slice(1));
      var swatch=m.swatch==="symbol"?'<span style="color:rgba(217,175,85,.85);font-size:12px;line-height:1">'+m.symbol+'</span>'
        :'<svg width="18" height="6" viewBox="0 0 18 6" style="display:inline-block;flex:0 0 auto"><line x1="1" y1="3" x2="17" y2="3" stroke="#d9af55" stroke-width="2"'+(m.dash?' stroke-dasharray="'+m.dash+'"':'')+'></line></svg>';
      return '<span style="display:inline-flex;align-items:center;gap:4px">'+escHtml(name)+' '+swatch+' '+escHtml(m.label)+'</span>';
    });
    el.innerHTML=parts.join('<span style="opacity:.5">&nbsp;\u00b7&nbsp;</span>');
    el.style.display="inline-flex";
  }
  function updateHud(p){
    var s=p.summary||{},c=p.coverage||{},fileCount=s.file_tile_count||s.graph_node_count||p.files.length,edgeCount=s.module_edge_count||s.graph_edge_count||p.edges.length,invOnly=c.inventory_only_files_excluded||s.inventory_only_file_count||0;
    var proj=window.__AKASHA_PROJECTION_DIAGNOSTICS__,projText=proj?(" - map shape "+(proj.modeRequested==="auto"?"auto -> "+familyLabel(proj.familyResolved):familyLabel(proj.familyResolved))):"";
    $("h-title").textContent=p.demo?"Akasha demo":"Akasha Globe"+projText;
    $("h-sub").textContent=p.fallback?("Demo: "+p.error):("All "+fileCount+" code files shown. "+(s.files_inventoried?s.files_inventoried+" total files were counted, but most are config, data, and assets - not code. ":"Config, data, and asset files are not code and are not shown. ")+(c.bridged_data_objects||0)+" of "+(s.data_star_count||0)+" tables and functions are linked to code that uses them. "+deleteWarning());
    renderStackTierChip(window.AK_E1&&window.AK_E1.show===false?null:s.stack_tiers);
    if(window.AK_HDR)window.AK_HDR(p);
    $("banner").className=p.fallback?"warn":"";
    $("banner").textContent=p.demo?"Demo data. This does not represent a scanned repo.":"Showing all "+fileCount+" code files. This reads the code as written - it can't see what happens when the app runs.";
    if(window.AK_HDR)window.AK_HDR(p);
    populateAdditions(p);
  }
  function populateAdditions(p){
    var s=p.summary||{},c=p.coverage||{};
    var cm=$("coverage-meter");
    if(cm){
      var cells=[
        [(s.files_inventoried?(s.file_tile_count||p.files.length)+" / "+s.files_inventoried:String(s.file_tile_count||p.files.length)),"files mapped"],
        [(c.bridged_data_objects||0)+" / "+(s.data_star_count||(p.data||[]).length),"tables lit"],
        [String(s.data_ray_count||(p.dataEdges||[]).length),"code\u2192data rays"],
        [String((p.securityPrimitives||[]).length),"security shapes"],
        [String((p.scalabilityPrimitives||[]).length),"scale flags"],
        [String((p.attributes||[]).length),"columns"]
      ];
      cm.innerHTML=cells.map(function(c2){return '<div class="cm"><b>'+c2[0]+'</b><span>'+c2[1]+'</span></div>';}).join('');
      var ic=$("chip-iceberg");if(ic){ic.textContent=s.files_inventoried?((s.file_tile_count||p.files.length)+" / "+s.files_inventoried+" FILES"):((s.file_tile_count||p.files.length)+" FILES SCANNED");ic.style.display="inline-flex";}
    }
    var dt=$("dark-tray");
    if(dt){
      var dark=(p.data||[]).filter(function(d){return d.no_bridge_evidence||d.dark_star_state!=="lit_accepted_bridge";});
      if(!dark.length){dt.classList.add("hide");}
      else{
        dt.innerHTML='<div class="dt-h"><span>No code access detected</span><span>'+dark.length+'</span></div>'+
          dark.map(function(d){return '<div class="dt-row"><span style="color:var(--ak-gold-dim)">\u25c7</span><span>'+escHtml(d.qualified_name)+'</span></div>';}).join('')+
          '<div class="dt-note">Shown, not hidden. \u201cNo access detected\u201d under partial coverage \u2014 not unused, not safe to delete.</div>';
        if(!window.__darkTrayInt){window.__darkTrayInt=setInterval(function(){var panel=$("panel");if(panel)dt.classList.toggle("hide",panel.classList.contains("show"));},350);}
        dt.classList.remove("hide");
      }
    }
    var prov=p.provenance||{},env=$("envelope"),old=document.getElementById("env-dirty");if(old)old.remove();
    if(env&&String(prov.worktree_dirty)==="true"){var d=document.createElement("span");d.id="env-dirty";d.className="ak-env-field";d.style.borderColor="rgba(224,140,90,.6)";d.style.color="#e8a878";d.innerHTML="\u26a0 uncommitted at scan";env.appendChild(d);}
  }
  function setPanelChips(primary,secondary){
    if($("p-chip-primary"))$("p-chip-primary").textContent=primary;
    if($("p-chip-secondary"))$("p-chip-secondary").textContent=secondary;
  }
  function inspectFile(n){
    selectedId=n.id;selectedKind="file";allThreads=false;$("t-rays").classList.add("off");var shown=showSelectedThreads(n.id),neighbors=visibleEdgesFor(n.id).slice(0,12),dataRays=raysByFileId[n.id]||[],dataShown=updateVisibleDataRaysForSelection();setDataRayBanner(dataShown);
    $("p-name").textContent=n.ref;$("p-kind").textContent="CODE FILE";setPanelChips("FILE","SELECTED AREA");renderConnectivity("file",n);$("p-threads").textContent=shown.drawn+" / "+shown.total+" file links, "+dataShown.drawn+" / "+dataShown.total+" code-use lines";$("p-iso").textContent=fileStatusLabel(n.isolation_reason);
    $("p-ext").textContent="Outside packages are not shown in this view.";$("p-scip").textContent="current map only";
    updateFacetPanel("file",n.id,dataRays.length+" accepted code-use lines; fan-in "+(n.incomingDegree||0)+", fan-out "+(n.outgoingDegree||0));
    updateCredentialPanel("file",n.id);
    updateControlCoveragePanel("file",n.id);
    updateFunctionPrivilegePanel("file",n.id);
    updateReviewCandidatePanel("file",n.id);
    $("p-note").textContent=codeUseWarning()+" "+deleteWarning()+" "+controlScalabilityCaveat()+" "+credentialPanelCaveat("file",n.id)+" "+reviewCandidateCaveat();
    $("p-neighbors").innerHTML=dataRays.slice(0,8).map(function(r){return "<li>accesses table: "+escHtml(String(r.to_qualified_name))+" - "+codeUseKindLabel(r.bridge_kind)+(r.evidence_grain?" ["+escHtml(r.evidence_grain)+"]":(r.evidence_tier?" ["+escHtml(r.evidence_tier)+"]":""))+"</li>";}).concat((rpcByFileRef[n.ref]||[]).slice(0,6).map(function(r){return "<li>calls DB function: "+escHtml(String(r.target_function_name))+" [rpc_function_call]</li>";})).concat(neighbors.slice(0,6).map(function(e){var other=e.sourceId===n.id?e.targetId:e.sourceId;return "<li>"+(e.sourceId===n.id?"imports file: ":"imported by file: ")+escHtml(String(fileById[other]?fileById[other].ref:other))+"</li>";})).join("");
    $("panel").classList.add("show");
    if(callsVeins)callsVeins.select(n.id);
  }
  function inspectData(n){
    selectedId=n.id;selectedKind="data";clearThreads();var attrs=attrsFor(n.id),db=dbFor(n.id),rays=raysByDataObjectId[n.id]||[],dataShown=updateVisibleDataRaysForSelection();setDataRayBanner(dataShown);
    $("p-name").textContent=n.qualified_name;$("p-kind").textContent=objectKindLabel(n.object_kind).toUpperCase();setPanelChips(n.no_bridge_evidence?"NO CODE FOUND YET":"USED BY CODE",n.no_bridge_evidence?"NOT THE SAME AS UNUSED":"SELECTED AREA");renderConnectivity("data",n);$("p-threads").textContent=foundStatusLabel(n.no_bridge_evidence)+"; "+dataShown.drawn+" / "+dataShown.total+" code-use lines";$("p-iso").textContent=foundStatusLabel(n.no_bridge_evidence);
    $("p-ext").textContent="parts of a table "+attrs.length;$("p-scip").textContent="runs inside the database "+db.length;
    updateFacetPanel("data_object",n.id,rays.length+" accepted incoming code-use lines");
    updateCredentialPanel("data_object",n.id);
    updateControlCoveragePanel("data_object",n.id);
    updateFunctionPrivilegePanel("data_object",n.id);
    updateReviewCandidatePanel("data_object",n.id);
    $("p-note").textContent=(n.no_bridge_evidence?"Dim = nothing in the code was found using it yet. Not the same as unused. "+deleteWarning():codeUseWarning()+" "+deleteWarning())+" "+controlScalabilityCaveat()+" "+credentialPanelCaveat("data_object",n.id)+" "+reviewCandidateCaveat();
    $("p-neighbors").innerHTML=attrs.slice(0,8).map(function(a){return "<li>part of table: "+a.qualified_name+" ("+a.object_kind+")</li>";}).concat(db.slice(0,6).map(function(d){return "<li>runs inside the database: "+d.qualified_name+" - not called from app code.</li>";})).concat(rays.slice(0,8).map(function(r){return "<li>referenced by: "+escHtml(r.from_file_ref)+(r.evidence_grain?" ["+escHtml(r.evidence_grain)+"]":(r.evidence_tier?" ["+escHtml(r.evidence_tier)+"]":""))+"</li>";})).join("");
    $("panel").classList.add("show");
  }
  function inspectDataRay(r){
    selectedId=r.id;selectedKind="data_ray";clearThreads();var dataShown=updateVisibleDataRaysForSelection(),cred=credentialSummary("data_ray",r.id);setDataRayBanner(dataShown);$("p-name").textContent=r.from_file_ref+" -> "+r.to_qualified_name;$("p-kind").textContent="CODE USE";setPanelChips("FOUND IN CODE","DO NOT DELETE FROM THIS");renderConnectivity("data_ray",r);$("p-threads").textContent=codeUseKindLabel(r.bridge_kind);$("p-iso").textContent=r.evidence_tier;$("p-ext").textContent="client evidence: "+credentialPrivilegeLabel(cred.clientPrivilege);$("p-scip").textContent="accepted static code-use link";updateFacetPanel("data_ray",r.id,"1 accepted code-use line");updateCredentialPanel("data_ray",r.id);updateControlCoveragePanel("data_ray",r.id);updateFunctionPrivilegePanel("data_ray",r.id);updateReviewCandidatePanel("data_ray",r.id);$("p-note").textContent=codeUseWarning()+" "+deleteWarning()+" "+controlScalabilityCaveat()+" "+credentialPanelCaveat("data_ray",r.id)+" "+reviewCandidateCaveat();$("p-neighbors").innerHTML="<li>from file: "+r.from_file_ref+"</li><li>to table/function: "+r.to_qualified_name+"</li>";var __pn=$("p-conn-note");if(__pn)__pn.innerHTML+=proofTierPanelLine(r);$("panel").classList.add("show");
  }
  function updateProjectionLabel(){
    var d=window.__AKASHA_PROJECTION_DIAGNOSTICS__;if(!$("projection-label")||!d)return;
    var basis=d.modeRequested==="auto"&&d.layoutBasis&&d.familyResolved!=="nebula"?", based on "+d.layoutBasis:"";
    var txt=(d.modeRequested==="auto"?"Auto -> "+familyLabel(d.familyResolved):familyLabel(d.familyResolved))+basis;
    if(d.familyResolved==="compact")txt="Compact mosaic \u2014 layout view, adjacency optimized for related files. Proximity suggests, edges prove.";
    $("projection-label").textContent=txt;
  }
  function inspect(n){if(n&&n.type==="abstention")return inspectAbstention(n);if(n&&n.type==="data")return inspectData(n);return inspectFile(n);}
  var ext=(MOSAIC.maxRing||Math.ceil(Math.sqrt(PACK.files.length)))+1;
  timedBuildStage("background-and-grid",function(){buildBackgroundSurface(ext);buildGrid(ext);});
  timedBuildStage("tile-textures-and-proxies",function(){PACK.files.forEach(placeFile);});
  timedBuildStage("instance-and-atlas-assembly",function(){buildScaleInstances();if(scaleInstancingActive)buildScaleVoidInstances(MOSAIC.voidTiles||[]);else (MOSAIC.voidTiles||[]).forEach(placeVoidTile);if(!scaleInstancingActive)voidCellCount=voidMeshes.length/2;});
  timedBuildStage("data-nodes",function(){computeDataDerived();(PACK.data||[]).forEach(placeDataStar);});
  timedBuildStage("abstention-and-coverage",function(){renderAbstentions();renderGapLegend();renderCoverage();});
  timedBuildStage("rays-facets-and-externals",function(){buildDataRayIndexes();placeFacetBadges();updateFacetBadgeVisibility();updateVisibleDataRaysForSelection();PACK.externals.forEach(function(e,i){placeExt(i,e,PACK.externals.length);});});
  if(window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__){window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__.runtime_counts={file_tiles:fileMeshes.length,void_tiles_available:(MOSAIC.voidTiles||[]).length,void_tiles_rendered:voidCellCount,abstention_aggregates:window.__AK_ABST_CENSUS||null,calls_edges:(PACK.callsEdges||[]).length,calls_rows_rendered:callsRenderedRows,calls_self_rings:callsSelfRings,calls_bracket_rows:callsBracketRows,calls_arcs_placed:callsArcs.length,module_edges:PACK.edges.length,data_stars:starMeshes.length,data_attributes:(PACK.attributes||[]).length,db_internal_functions:(PACK.dbInternal||[]).length,data_rays:(PACK.dataEdges||[]).length,data_rays_drawn:dataRayLines.length};window.__AKASHA_RENDER_LOAD_DIAGNOSTICS__.fallback_active=!!PACK.fallback;}
  console.log("Akasha generated mandala texture count:",generatedTextureCount,"bucketed from",PACK.files.length,"files");
  $("h-sub").textContent=$("h-sub").textContent+" - generated tile textures: "+generatedTextureCount;
  var pc=800,pg=new THREE.BufferGeometry(),pos=new Float32Array(pc*3);for(var p=0;p<pc*3;p+=3){pos[p]=(rnd()-.5)*700;pos[p+1]=(rnd()-.5)*580;pos[p+2]=(rnd()-.5)*180+40;}pg.setAttribute("position",new THREE.BufferAttribute(pos,3));var psys=new THREE.Points(pg,new THREE.PointsMaterial({color:GILT,size:.35,transparent:true,opacity:.18,blending:THREE.AdditiveBlending}));scene.add(psys);
  function projectedMapRadius(){
    var b=projectionBounds(PACK.files||[]),spanX=Math.max(1,b.xMax-b.xMin),spanY=Math.max(1,b.yMax-b.yMin);
    return Math.sqrt(spanX*spanX+spanY*spanY)/2+MOSAIC_CELL_DIAGONAL*3;
  }
  function computeMaxZoomOutDistance(){
    var b=projectionBounds(PACK.files||[]),spanX=Math.max(1,b.xMax-b.xMin),spanY=Math.max(1,b.yMax-b.yMin),aspect=Math.max(.75,camera.aspect||innerWidth/Math.max(1,innerHeight)),fitSpan=Math.max(spanY,spanX/aspect),fovRad=(camera.fov||60)*Math.PI/180,fitDistance=fitSpan/(2*Math.tan(fovRad/2));
    return Math.max(180,Math.min(1200,fitDistance*1.32+MOSAIC_CELL_DIAGONAL*5));
  }
  function updateZoomBounds(clampCurrent){
    maxZoomOutDistance=computeMaxZoomOutDistance();
    if(controls){controls.maxDistance=maxZoomOutDistance;if(clampCurrent&&camera.position.distanceTo(controls.target)>maxZoomOutDistance){var dir=camera.position.clone().sub(controls.target).normalize();camera.position.copy(controls.target).addScaledVector(dir,maxZoomOutDistance);controls.update();}}
    if(nav&&clampCurrent&&nav.distance>maxZoomOutDistance){nav.distance=maxZoomOutDistance;applyNav();}
    if(window.__AKASHA_RENDER_PERF_DIAGNOSTICS__)window.__AKASHA_RENDER_PERF_DIAGNOSTICS__.maxZoomOutDistance=maxZoomOutDistance;
    if(window.__AKASHA_UI_TRANSPLANT_DIAGNOSTICS__)window.__AKASHA_UI_TRANSPLANT_DIAGNOSTICS__.maxZoomOutDistance=maxZoomOutDistance;
    return maxZoomOutDistance;
  }
  var PRESETS={free:[26,-40,74],iso:[60,-78,80],low:[0,-120,40],side:[150,0,50],top:[0,-1,180]},TGT=new THREE.Vector3(0,18,6),animTo=null,animFrom=null,animT=0;
  function setView(name){var p=PRESETS[name]||PRESETS.free;animFrom=camera.position.clone();animTo=new THREE.Vector3(p[0],p[1],p[2]);animT=0;document.querySelectorAll("#views button").forEach(function(b){b.classList.toggle("active",b.dataset.v===name);});}
  document.querySelectorAll("#views button").forEach(function(b){b.addEventListener("click",function(){setView(b.dataset.v);});});camera.position.set(26,-40,74);if(controls){controls.target.copy(TGT);controls.update();}camera.lookAt(TGT);
  var nav={target:TGT.clone(),distance:camera.position.distanceTo(TGT),yaw:0,pitch:.55,drag:false,button:0,lastX:0,lastY:0};
  function syncNavFromCamera(){var dx=camera.position.x-nav.target.x,dy=camera.position.y-nav.target.y,dz=camera.position.z-nav.target.z;nav.distance=Math.max(20,Math.sqrt(dx*dx+dy*dy+dz*dz));nav.yaw=Math.atan2(dx,dy);nav.pitch=Math.asin(Math.max(-.98,Math.min(.98,dz/nav.distance)));}
  function applyNav(){nav.pitch=Math.max(-1.35,Math.min(1.35,nav.pitch));nav.distance=Math.max(20,Math.min(maxZoomOutDistance,nav.distance));var cp=Math.cos(nav.pitch);camera.position.set(nav.target.x+Math.sin(nav.yaw)*cp*nav.distance,nav.target.y+Math.cos(nav.yaw)*cp*nav.distance,nav.target.z+Math.sin(nav.pitch)*nav.distance);camera.lookAt(nav.target);}
  syncNavFromCamera();
  updateZoomBounds(true);
  if(!controls){
    renderer.domElement.addEventListener("pointerdown",function(e){nav.drag=true;nav.button=e.button;nav.lastX=e.clientX;nav.lastY=e.clientY;renderer.domElement.setPointerCapture(e.pointerId);renderer.domElement.style.cursor="grabbing";});
    renderer.domElement.addEventListener("pointermove",function(e){if(!nav.drag)return;var dx=e.clientX-nav.lastX,dy=e.clientY-nav.lastY;nav.lastX=e.clientX;nav.lastY=e.clientY;if(nav.button===2||nav.button===1){var right=new THREE.Vector3();var up=new THREE.Vector3();camera.updateMatrixWorld();right.setFromMatrixColumn(camera.matrix,0);up.setFromMatrixColumn(camera.matrix,1);var scale=nav.distance*.0018;nav.target.addScaledVector(right,-dx*scale);nav.target.addScaledVector(up,dy*scale);}else{nav.yaw-=dx*.006;nav.pitch+=dy*.006;}applyNav();});
    renderer.domElement.addEventListener("pointerup",function(e){nav.drag=false;renderer.domElement.releasePointerCapture(e.pointerId);renderer.domElement.style.cursor="grab";});
    renderer.domElement.addEventListener("wheel",function(e){e.preventDefault();nav.distance*=Math.exp(e.deltaY*.0012);applyNav();},{passive:false});
  }
  var rc=new THREE.Raycaster(),ptr=new THREE.Vector2(),down=null;rc.params.Line.threshold=4;renderer.domElement.addEventListener("pointerdown",function(e){down={x:e.clientX,y:e.clientY};});renderer.domElement.addEventListener("pointerup",function(e){if(!down)return;var moved=Math.abs(e.clientX-down.x)+Math.abs(e.clientY-down.y);down=null;if(moved>6)return;ptr.x=e.clientX/innerWidth*2-1;ptr.y=-(e.clientY/innerHeight)*2+1;rc.setFromCamera(ptr,camera);if(window.__E8&&window.__E8.folding)return;if(window.__E8&&window.__E8.level===0){var l0hits=rc.intersectObjects(window.__E8.l0Pick||[],false).filter(function(h){return h.object.visible;});var l0ud=l0hits.length?(l0hits[0].object.userData||{}):null;if(e.shiftKey&&window.__E8.selDistrict&&l0ud&&l0ud.type==="district"&&l0ud.district.id!==window.__E8.selDistrict.id){e8DistrictTrace(window.__E8.selDistrict,l0ud.district);return;}if(window.__E8.nbhd&&!(l0ud&&l0ud.type==="district"&&l0ud.district===window.__E8.nbhd))e8L0Exit();if(!l0ud)return;if(l0ud.type==="district"){window.__E8.selDistrict=l0ud.district;e8ExitL0(l0ud.district);return;}if(l0ud.type==="district_arc"){inspectDistrictArc(l0ud.row);return;}if(l0ud.type==="district_gap"){inspectDistrictGap(l0ud.row);return;}if(l0ud.type==="data"){inspectData(l0ud);return;}return;}var hits=rc.intersectObjects(coverageObjs.concat(proofDemoLines).concat(gapMarkers).concat(window.__E9?window.__E9.pick:[]).concat(fileMeshes).concat(starMeshes).concat(e8LabelPicks()).concat(callsG.visible?callsPickObjs:[]),false);hits=akCyclePick(hits,e);var topUd=hits.length?(hits[0].object.userData||{}):null;if(e.shiftKey&&selectedKind==="file"&&selectedId&&topUd&&topUd.type==="file"&&topUd.id&&topUd.id!==selectedId){e7Trace(selectedId,topUd.id);return;}if(window.__E7&&window.__E7.mode&&!(window.__E7.mode==="neighborhood"&&topUd&&topUd.id===window.__E7.focusId))e7Exit();if(hits.length){var ud=hits[0].object.userData||{};if(ud.type==="coverage")inspectCoverage(ud);else if(ud.type==="symbol")inspectSymbol(ud.row);else if(ud.type==="symbol_edge")inspectSymbolEdge(ud.row);else if(ud.type==="module_edge")inspectModuleEdge(ud.row);else if(ud.type==="coverage_veil"){if(fileById[ud.fileId])inspect(fileById[ud.fileId]);}else if(ud.type==="proof_ray")inspectProofTierRay(ud.row);else if(ud.type==="calls_edge")inspectCallsEdge(ud.row);else if(ud.type==="abstention_aggregate")inspectAbstentionAggregate(ud);else if(ud.type==="district")inspectDistrict(ud.district);else if(ud.type==="abstention")inspectAbstention(ud);else inspect(ud);return;}var rayHits=rc.intersectObjects(dataRayLines,false);if(rayHits.length)inspectDataRay(rayHits[0].object.userData);});
  // Click-through: stars, markers and overlays sit on top of tiles. A second click on the same spot selects the next
  // object in that stack, so a tile under a star or marker stays selectable.
  var akPickCycle=null;
  function akCyclePick(hits,e){
    var stack=[],seen={};
    hits.forEach(function(h){var u=h.object.userData||{};var k=(u.type||"obj")+":"+(u.id||u.fileId||(u.row&&u.row.id)||(u.district&&u.district.id)||h.object.uuid);if(!seen[k]){seen[k]=1;stack.push({k:k,h:h});}});
    if(stack.length<2){akPickCycle=null;return hits;}
    var sig=stack.map(function(s){return s.k;}).join("|"),now=performance.now();
    var i=akPickCycle&&akPickCycle.sig===sig&&now-akPickCycle.t<4000?(akPickCycle.i+1)%stack.length:0;
    akPickCycle={sig:sig,i:i,t:now};
    if(window.AkashaCards&&window.AkashaCards.pickHint)window.AkashaCards.pickHint(i,stack.length,e.clientX,e.clientY,(stack[i].h.object.userData||{}).type);
    return [stack[i].h].concat(hits.filter(function(h){return h!==stack[i].h;}));
  }
  // E4: hover numeral for abstention aggregates (hover = tooltip only — no scene brightening beyond the hovered marker).
  (function(){
    var tip=document.createElement("div");tip.id="gap-tip";tip.style.cssText="position:fixed;display:none;z-index:60;background:rgba(16,3,2,.95);border:1px solid rgba(217,175,85,.5);color:#f4d98a;font-family:var(--ak-font-mono);font-size:11px;padding:3px 7px;pointer-events:none;border-radius:3px";document.body.appendChild(tip);
    var hovered=null,last=0;
    renderer.domElement.addEventListener("pointermove",function(e){
      var now=performance.now();if(now-last<80)return;last=now;
      ptr.x=e.clientX/innerWidth*2-1;ptr.y=-(e.clientY/innerHeight)*2+1;rc.setFromCamera(ptr,camera);
      var hits=rc.intersectObjects(gapMarkers,false),h=hits.length?hits[0].object:null;
      if(h&&h.userData.type!=="abstention_aggregate")h=hits.length>1&&hits[1].object.userData.type==="abstention_aggregate"?hits[1].object:h;
      if(hovered&&hovered!==h){var sel=hovered.userData.row&&hovered.userData.row.id===selectedId;hovered.material.opacity=sel?1:.4;hovered=null;tip.style.display="none";}
      if(h){hovered=h;h.material.opacity=1;var r=h.userData.row||{};
        tip.textContent=h.userData.type==="abstention_aggregate"?((r.count||0)+" \u00b7 "+(ABSTENTION_LABEL[h.userData.family]||"")):(ABSTENTION_LABEL[r.category]||r.category||"abstention");
        tip.style.left=(e.clientX+14)+"px";tip.style.top=(e.clientY+10)+"px";tip.style.display="block";}
    });
  })();
  function tog(id,g){var b=$(id);b.addEventListener("click",function(){if(id==="t-rays"){allThreads=!allThreads;b.classList.toggle("off",!allThreads);if(allThreads)showAllThreads();else{if(selectedId&&selectedKind==="file")showSelectedThreads(selectedId);else clearThreads();updateHud(PACK);setDataRayBanner({mode:dataRayDrawMode,total:visibleDataRays.length+hiddenDataRayCount,drawn:dataRayLines.length,hidden:hiddenDataRayCount});}return;}if(id==="t-data-rays"){showAllDataRays=!showAllDataRays;b.classList.toggle("off",!showAllDataRays);var info=updateVisibleDataRaysForSelection();setDataRayBanner(info);return;}if(id==="t-control"){showControlOverlay=!showControlOverlay;b.classList.toggle("off",!showControlOverlay);updateFacetBadgeVisibility();updateControlScalabilityDiagnostics();return;}if(id==="t-scale"){showScalabilityOverlay=!showScalabilityOverlay;b.classList.toggle("off",!showScalabilityOverlay);updateFacetBadgeVisibility();updateControlScalabilityDiagnostics();return;}if(id==="t-client"){showClientOverlay=!showClientOverlay;b.classList.toggle("off",!showClientOverlay);updateFacetBadgeVisibility();updateCredentialPrivilegeDiagnostics();return;}if(id==="t-review"){showReviewOverlay=!showReviewOverlay;b.classList.toggle("off",!showReviewOverlay);updateFacetBadgeVisibility();updateReviewCandidateDiagnostics();return;}if(id==="t-motion"){motionEnabled=!motionEnabled;b.classList.toggle("off",!motionEnabled);if(!motionEnabled)resetMotion();updateMotionDiagnostics();return;}g.visible=!g.visible;b.classList.toggle("off",!g.visible);});}
  tog("t-files",floor);tog("t-stars",sky);tog("t-ext",extG);tog("t-grid",gridG);tog("t-rays",rayG);tog("t-data-rays",dataRayG);tog("t-control",facetG);tog("t-scale",facetG);tog("t-client",facetG);tog("t-review",facetG);tog("t-motion",floor);
  if($("t-motion"))$("t-motion").classList.toggle("off",!motionEnabled||AKASHA_MOTION_V1.reducedMotion);
  if($("dev-toggle")){$("dev-toggle").addEventListener("click",function(){if($("dev-drawer"))$("dev-drawer").classList.toggle("show");});}
  if($("left-diagnostics")){$("left-diagnostics").addEventListener("click",function(){if($("dev-drawer"))$("dev-drawer").classList.toggle("show");});}
  if($("projection-mode")){var projectionSelect=$("projection-mode"),flowOption=[].filter.call(projectionSelect.options,function(o){return o.value==="flow";})[0];if(!flowOption){flowOption=document.createElement("option");flowOption.value="flow";flowOption.textContent="Flow-aligned";projectionSelect.insertBefore(flowOption,projectionSelect.options[1]||null);}projectionSelect.value=projectionModeRequested;projectionSelect.addEventListener("change",function(e){var v=e.target.value;if(v==="l0"){e8EnterL0();}else if(window.__E8&&window.__E8.level===0){e8ExitL0(null,function(){setArrangement(v);});}else{setArrangement(v);}});}
  setInitialArrangement(runtimeOptions.initialArrangement);
  // --- Lens bar ---
  [].forEach.call(document.querySelectorAll("#lens-bar button"),function(b){var k0=b.getAttribute("data-lens");b.classList.toggle("on",!!window.AK_LENS[k0]);b.addEventListener("click",function(){var k=b.getAttribute("data-lens");window.AK_LENS[k]=!window.AK_LENS[k];b.classList.toggle("on",window.AK_LENS[k]);if(window.__akRelensStars)window.__akRelensStars();updateLensHint();});});
  updateLensHint();
  function updateLensHint(){var L=window.AK_LENS,on=[];if(L.security)on.push("ward = security shapes");if(L.attributes)on.push("ticks = columns (long=PK)");if(L.crud)on.push("halo: blue=read warm=write");if(L.scalability)on.push("flag = no index detected");var el=$("lens-hint");if(el)el.textContent=on.length?("\u00b7 "+on.join(" \u00b7 ")):"";}
  // --- Search (dim non-matches) ---
  function applySearchDim(term){
    term=String(term||"").trim().toLowerCase();var on=term.length>0;
    fileOrnaments.forEach(function(o){var n=o.userData||{},match=!on||String(n.ref||"").toLowerCase().indexOf(term)>=0,f=match?1:.1;
      [o,n._m,n._frame,n._spinOverlay].forEach(function(m){if(m&&m.material){if(m.__baseOp==null)m.__baseOp=m.material.opacity;m.material.transparent=true;m.material.opacity=m.__baseOp*f;}});});
    motionStars.forEach(function(s){var n=dataById[s.objectId]||{},match=!on||String(n.qualified_name||"").toLowerCase().indexOf(term)>=0;s.starSearchFactor=match?1:.08;s.glowSearchFactor=match?1:.06;});
    applyLodAndCulling();invalidateRender(200);
  }
  if($("arch-search")){$("arch-search").addEventListener("input",function(e){applySearchDim(e.target.value);});}
  // --- Presence grid ---
  function buildPresenceGrid(){
    var el=$("presence-grid");if(!el)return;
    var byFile={};(PACK.dataEdges||[]).forEach(function(r){(byFile[r.sourceId]||(byFile[r.sourceId]=[])).push(r);});
    var files=Object.keys(byFile).map(function(id){return {id:id,n:(fileById[id]||{}),c:byFile[id].length};}).sort(function(a,b){return b.c-a.c;}).slice(0,9);
    var tables=(PACK.data||[]).filter(function(d){return d.dark_star_state==="lit_accepted_bridge";});
    var cellMap={};(PACK.dataEdges||[]).forEach(function(r){var op=r.operation_kind||"",w=(op==="create"||op==="insert"||op==="update"||op==="delete"||op==="upsert");var k=r.sourceId+"|"+r.targetDataId;if(!cellMap[k]||w)cellMap[k]=w?"w":"r";});
    var html='<div class="pg-h"><span>Presence grid \u00b7 file \u00d7 table (as written)</span><button id="pg-close"><span class="material-symbols-outlined" style="font-size:16px">close</span></button></div>';
    html+='<table><tr><td></td>'+files.map(function(f){return '<td class="collab"><span>'+escHtml(basename(f.n.ref||f.id))+'</span></td>';}).join('')+'</tr>';
    tables.forEach(function(t){html+='<tr><td class="rowlab">'+escHtml(String(t.qualified_name||"").replace(/^public\./,''))+'</td>'+files.map(function(f){var v=cellMap[f.id+"|"+t.id];return '<td>'+(v?'<span class="dot" style="background:'+(v==="w"?"#e0975a":"#d9af55")+'"></span>':'')+'</td>';}).join('')+'</tr>';});
    html+='</table>';
    var s=PACK.summary||{},c=PACK.coverage||{};
    html+='<div id="iceberg"><b style="color:var(--ak-gold-bright)">'+(s.file_tile_count||PACK.files.length)+'</b> code files mapped'+(s.files_inventoried?' \u00b7 <b style="color:#9fb6c8">'+s.files_inventoried+'</b> files counted in repo. Most are config, data, and assets with no code\u2192data references \u2014 shown small to keep the partial-extraction honest.':' \u00b7 non-code files (config, data, assets) are not counted in this view.')+'</div>';
    el.innerHTML=html;
    var cl=$("pg-close");if(cl)cl.addEventListener("click",function(){el.classList.remove("show");if($("btn-presence"))$("btn-presence").classList.remove("on");});
  }
  buildPresenceGrid();
  if($("btn-presence")){$("btn-presence").addEventListener("click",function(){var el=$("presence-grid");if(!el)return;el.classList.toggle("show");$("btn-presence").classList.toggle("on",el.classList.contains("show"));});}
  // --- DEV HUD: A/B material channel toggle + visible changelog + namespaced demo swatches ---
  function devSetMode(m){window.AK_HONESTY.mode=m;reskinFileTiles();renderDevHud();}
  function devSwatch(ctx,tex,x,y,sz,label){if(tex&&tex.image)ctx.drawImage(tex.image,x,y,sz,sz);ctx.fillStyle="rgba(211,194,179,.85)";ctx.font="9px monospace";ctx.textAlign="center";ctx.fillText(label,x+sz/2,y+sz+11);ctx.textAlign="left";}
  function renderDevSwatches(){
    var cv=$("dev-swatch");if(!cv)return;var ctx=cv.getContext("2d");ctx.clearRect(0,0,cv.width,cv.height);
    var D=window.AKASHA_DEMO,sz=58,y=6,x=8;
    (D.fileTiles||[]).forEach(function(t){devSwatch(ctx,fileTex(t),x,y,sz,t.label||"");x+=sz+10;});
    (D.stars||[]).forEach(function(s){var lit=s.dark_star_state==="lit_accepted_bridge";devSwatch(ctx,starTex(s,lit),x,y,sz,s.label||"");x+=sz+10;});
    var ry=y+sz+30;
    // Ray-ladder swatches drawn from AK_TIER_MATERIALS.rayMaterialFor — no local dash decisions.
    var raySolid=AK_TIER_MATERIALS.rayMaterialFor("accepted_static_parse"),rayDot=AK_TIER_MATERIALS.rayMaterialFor("candidate_static");
    ctx.strokeStyle="#9fb6c8";ctx.lineWidth=2;ctx.setLineDash(AK_TIER_MATERIALS.dashArrayFor(raySolid)||[]);ctx.beginPath();ctx.moveTo(12,ry);ctx.lineTo(120,ry);ctx.stroke();
    ctx.strokeStyle="#9c7327";ctx.setLineDash((AK_TIER_MATERIALS.dashArrayFor(rayDot)||[]).map(function(v){return v*2.5;}));ctx.beginPath();ctx.moveTo(232,ry);ctx.lineTo(340,ry);ctx.stroke();ctx.setLineDash([]);
    ctx.fillStyle="rgba(211,194,179,.85)";ctx.font="9px monospace";ctx.fillText("ray accepted (solid)",12,ry+15);ctx.fillText("ray candidate (dotted)",232,ry+15);
  }
  var AK_STAGES=[
    {n:"0",name:"Baseline",sub:"pre-refactor",honesty:"old",gaps:false,delta:"importance leaks into material; no abstention layer"},
    {n:"1",name:"PR1 channel split",sub:"importance\u2192space, evidence\u2192material",honesty:"new",gaps:false,delta:"material reads evidence only \u2014 focal & context tiles equally present"},
    {n:"2",name:"PR2 typed abstentions",sub:"located proof failures",honesty:"new",gaps:true,delta:"+ gap markers by WHY family (irreducibly-dynamic / not-first-party / leaves-repo / caller-unnameable / other), distinct from dark stars & void"},
    {n:"3",name:"PR3 proof-tier ladder",sub:"how edges were derived",honesty:"new",gaps:true,proof:true,delta:"precise solid / partial-precise long-dash / search-based dotted / absent gap-only \u2014 class materials from AK_TIER_MATERIALS"},
    {n:"4",name:"PR4 coverage overlay",sub:"modeled-boundary warnings",honesty:"new",gaps:true,proof:true,coverage:true,delta:"partial hatch / unsafe stripe / manual-review ring veils — boundary warning, not weaker presence"},
    {n:"5",name:"E1 stack tiers + envelope honesty",sub:"summary contract additions",honesty:"new",gaps:true,proof:true,coverage:true,e1:true,delta:"+ stack-tier header chip (precision materials from AK_TIER_MATERIALS); source chip derives from pack (DEMO PACK, never assumed LIVE); files chip drops the fabricated denominator"},
    {n:"6",name:"E2 tier ladder — single styling path",sub:"AK_TIER_MATERIALS is the authority",honesty:"new",gaps:true,proof:true,coverage:true,e1:true,delta:"tier\u2192class\u2192material tables + ray ladder + aliases live ONLY in the constant (classFor/materialFor/rayMaterialFor); unknown tier \u2192 unavailable + honesty warn; [T] demo rays dev-only; ghost class legend-only. Plumbing — product pixels unchanged"},
    {n:"7",name:"E3 calls edges (complete)",sub:"arcs · self-rings · \u2205 notches · open-corner frames · selection",honesty:"new",gaps:true,proof:true,coverage:true,e1:true,calls:true,delta:"+ gilt call arcs (weight=log call_count SPACE, material=dominant_tier MATERIAL, ambient \u22640.25 — approved); same-file \u2192 static inner ring; unavailable \u2192 bracket notches, no line; calls-only tiles \u2192 open corners, no demotion. Selection live: file-select promotes own arcs .85 / dims others \u22640.12; arc-select full + endpoint rims; no hover-brighten"},
    {n:"8",name:"Ambient budget + void lattice restore",sub:"scene-wide attention hierarchy",honesty:"new",gaps:true,proof:true,coverage:true,e1:true,calls:true,delta:"stars \u2192 quiet constellation (sprite .55/.45 floor, glow 40%, halo 70%, full on select); markers + notches rest .40, promote on select; fog .0011 carries depth attenuation for tiles + arcs only; RESTORED: 137 dashed-hollow proven-empty void cells (creation lost in the original refactor — empty \u2260 unrendered)"},
    {n:"9",name:"E4 abstention aggregates",sub:"real WHY-family data in the gap-marker path",honesty:"new",gaps:true,proof:true,coverage:true,e1:true,calls:true,delta:"+ facets.callsAbstentions (optional; absent/failed = evidence not loaded, never an error) \u2192 one marker per file\u00d7family in the SAME PR2 path; size = log(count) 1.0\u2192~2.2\u00d7, material never brightens; hover shows the exact count; WHY vocabulary replaces PR2 categories everywhere; demo fixtures demoted to dev [G]"},
    {n:"10",name:"E5 coverage ledger facet",sub:"view-level sufficiency + unmodeled surface",honesty:"new",gaps:true,proof:true,coverage:true,e1:true,calls:true,delta:"+ facets.coverageLedger (optional; absent = evidence not loaded, never an error) \u2192 sufficiency banner ('complete' is an ILLEGAL claim — hard validation error) + family totals (unknown family \u2192 OTHER + warn) + 'not modeled' surfaces with notes verbatim in the legend drawer. View-level only — zero new scene objects; PR4 per-tile veils untouched"},
    {n:"11",name:"E7 graph interaction grammar",sub:"proximity is layout · edges are evidence",honesty:"new",gaps:true,proof:true,coverage:true,e1:true,calls:true,delta:"+ [/] search with fly-to · double-click neighborhood mode (membership from proven edge rows ONLY — adjacent tiles without an edge recede) · shift-click trace (BFS over proven edges, \u22646 hops; no path = the absence message, nothing drawn) · 350ms hover counts from pack rows · drag-reposition with CUSTOM LAYOUT chip + reset (session-local, never persisted) · compact view labeled: proximity suggests, edges prove"},
    {n:"12",name:"E8 districts + repo LOD",sub:"directory hierarchy as mosaic districts",honesty:"new",gaps:true,proof:true,coverage:true,e1:true,calls:true,delta:"+ frieze borders around district member tiles AT THEIR REAL positions (non-contiguous districts = multiple patches — the scatter is information; tiles never moved) · L0 repo overview: one composite super-tile per district (log member-count scale, aggregate ornament, deterministic placement), aggregate arcs/gap markers, stars tethered to district centroids, own void fringe · single representation: L0 disposed on exit · every aggregate labeled: counts are sums, evidence detail at file level"},
    {n:"13",name:"E9/E10 symbol grain + seams + all edges",sub:"the full code graph, in mosaic vocabulary",honesty:"new",gaps:true,proof:true,coverage:true,e1:true,calls:true,delta:"+ L2 tesserae (double-click a selected tile or deep-zoom: symbols as sub-diamonds — shape=kind, ring=visibility, size=log loc SPACE, material=proof tier MATERIAL; mandala cross-fades, never both full) · symbol edges incl. lineage threads (inherits/implements corner motif); cross-grain validator: symbol sums may never exceed calls counts · import SEAMS on the ground plane (imports are substrate, calls surface, data sky; static/reexport/dynamic signatures) · ALL EDGES toggle with deterministic hand-rolled bundling (ink moves, nodes never)"},
    {n:"14",name:"E6 closing QA + invariant lock",sub:"nothing regresses silently",honesty:"new",gaps:true,proof:true,coverage:true,e1:true,calls:true,delta:"+ AK_CENSUS_BASELINE pinned per population (drift = console.error, updates are deliberate edits) · AK_INVARIANTS.run() standing suite [I]: gate / channel split / single representation / four darknesses / census / determinism / grep gates / opacity floors — runs at boot and every LOD transition · gate banner now validated on every pack path · degradation matrix + validator gauntlet live-fired (one cross-grain-vs-absent-family defect found and fixed) · legend finalized"}
  ];
  window.AK_STAGE=(typeof window.AK_STAGE==="number")?window.AK_STAGE:AK_STAGES.length-1;
  // E1 stage layer: toggles the stack-tier chip + envelope-honesty chips between pre-E1 and E1 states.
  function applyE1Stage(){
    var on=!(window.AK_E1&&window.AK_E1.show===false),s=PACK.summary||{};
    renderStackTierChip(on?s.stack_tiers:null);
    var src=on?sourceKindLabel(PACK):"live current";
    if($("env-mode"))$("env-mode").textContent=src;if($("ak-render-label"))$("ak-render-label").textContent=on?src:"Live current";
    if(window.AK_HDR)window.AK_HDR(PACK);
    var ic=$("chip-iceberg"),n=s.file_tile_count||PACK.files.length;
    if(ic)ic.textContent=on?(s.files_inventoried?n+" / "+s.files_inventoried+" FILES":n+" FILES SCANNED"):(n+" / "+((PACK.coverage&&PACK.coverage.files_inventoried)||"?")+" files");
  }
  function devSetStage(i){
    if(window.__asmInterrupt)window.__asmInterrupt(true);
    window.AK_STAGE=Math.max(0,Math.min(AK_STAGES.length-1,i));var s=AK_STAGES[window.AK_STAGE];
    window.AK_HONESTY.mode=s.honesty;window.AK_GAPS.showDemo=s.gaps;window.AK_DEMO_PROOF.show=!!s.proof;window.AK_COV.showDemo=!!s.coverage;window.AK_E1={show:!!s.e1};window.AK_CALLS.show=!!s.calls;
    reskinFileTiles();$("dev-hud").classList.add("show");renderAbstentions();drawDemoProofTierRays();renderCoverage();applyE1Stage();updateCallsVisibility();renderDevHud();
  }
  function renderDevHud(){
    var hud=$("dev-hud");if(!hud)return;var cur=window.AK_STAGE,s=AK_STAGES[cur];
    $("dev-mode").innerHTML='<span id="dev-prev" style="cursor:pointer;padding:0 4px">&#9664;</span>Stage '+s.n+'/'+(AK_STAGES.length-1)+' \u00b7 <b style="color:#7fbf8a">'+s.name+'</b><span id="dev-next" style="cursor:pointer;padding:0 4px">&#9654;</span><span style="opacity:.5">'+s.sub+'</span>';
    $("dev-change").innerHTML=AK_STAGES.map(function(st,i){var on=i<=cur,active=i===cur;return '<div style="color:'+(active?"#f4d98a":(on?"rgba(211,194,179,.8)":"rgba(211,194,179,.3)"))+'">'+(on?"\u2713":"\u00b7")+" "+st.name+(active?" \u2014 "+st.delta:"")+'</div>';}).join("");
    $("dev-vocab").innerHTML=['<b style="color:#d9af55">present</b> solid rim+fill (any placed file)','<b style="color:#9c7327">empty</b> dashed+hollow (empty lattice cell)','<b style="color:#f4d98a">accepted</b> solid star \u00b7 <b style="color:#9c7327">abstained</b> dashed star','<b style="color:#b88c48">abstention</b> WHY families: irreducibly-dynamic fork / not-first-party broken-thread / leaves-repo escape / caller-unnameable socket / other crescent · size = log(count), material never brightens · [G] demo fixtures (dev)','<b style="color:#d9af55">PR3 proof tier</b> precise solid / partial-precise long-dash / search-based dotted / absent gap-only / AI-guided ghost (spec only) &middot; [T] demo proof rays (dev)','<b style="color:#d9af55">PR4 coverage</b> partial hatch / unsafe stripe / manual-review ring · [C] demo coverage','<b style="color:#d9af55">PR6 assembly</b> boot builds proven, reveals dark · [A] loop mode','<b style="color:#d9af55">E3 calls arcs</b> gilt arcs + self-rings + \u2205 notches · [E] show · select file/arc to promote'].join("<br>");
    renderDevSwatches();
    var p=$("dev-prev"),nx=$("dev-next");if(p)p.onclick=function(){devSetStage(window.AK_STAGE-1);};if(nx)nx.onclick=function(){devSetStage(window.AK_STAGE+1);};
  }
  document.addEventListener("keydown",function(e){
    if(e.target&&/^(input|textarea|select)$/i.test(e.target.tagName))return;
    var k=(e.key||"").toLowerCase();
    if(k==="escape"){if(window.__E8&&window.__E8.level===0){e8L0Exit();}if(window.__E9&&window.__E9.l2.length)e9ExitAll();e7Exit();e7SearchClose();return;}
    if(k==="/"){e.preventDefault();e7SearchOpen();return;}
    if(k==="d"){var sh=$("dev-hud").classList.toggle("show");if(sh)devSetStage(window.AK_STAGE);else{renderAbstentions();drawDemoProofTierRays();renderCoverage();}updateCallsVisibility();}
    else if(k==="h"){$("dev-hud").classList.toggle("show");renderAbstentions();drawDemoProofTierRays();renderCoverage();updateCallsVisibility();}
    else if(k===","||e.key==="ArrowLeft"){devSetStage(window.AK_STAGE-1);}
    else if(k==="."||e.key==="ArrowRight"){devSetStage(window.AK_STAGE+1);}
    else if((k==="0"||k==="1")&&!($("dev-hud")&&$("dev-hud").classList.contains("show"))){if(k==="0")e8EnterL0();else if(window.__E8&&window.__E8.level===0)e8ExitL0();}
    else if(k==="0"||k==="1"||k==="2"||k==="3"||k==="4"||k==="5"||k==="6"||k==="7"||k==="8"||k==="9"){devSetStage(parseInt(k,10));}
    else if(k==="t"){if($("dev-hud")&&$("dev-hud").classList.contains("show")){window.AK_DEMO_PROOF.show=!window.AK_DEMO_PROOF.show;drawDemoProofTierRays();renderDevHud();}}
    else if(k==="e"){if($("dev-hud")&&$("dev-hud").classList.contains("show")){window.AK_CALLS.show=!window.AK_CALLS.show;updateCallsVisibility();renderDevHud();}}
    else if(k==="i"){if($("dev-hud")&&$("dev-hud").classList.contains("show")){var resI=AK_INVARIANTS.run();console.log("[invariants]",resI);}}
    else if(k==="c"){window.AK_COV.showDemo=!window.AK_COV.showDemo;renderCoverage();renderDevHud();}
    else if(k==="l"){toggleLegendDrawer();}
    else if(k==="a"){if($("dev-hud")&&$("dev-hud").classList.contains("show")){var lm=AKASHA_MOTION_V1.assembly&&AKASHA_MOTION_V1.assembly.mode==="loop"?"once":"loop";AKASHA_MOTION_V1.assembly.mode=lm;if(lm==="loop"){if(typeof assemblyRestart==="function"&&!ASM.running)assemblyRestart();}else if(typeof assemblyInterrupt==="function"&&ASM.running){assemblyInterrupt();}renderDevHud();}}
    else if(k==="g"){window.AK_GAPS.showDemo=!window.AK_GAPS.showDemo;renderAbstentions();renderDevHud();}
  });
  function toggleLegendDrawer(force){var d=$("legend-drawer");if(!d)return;var open=force!=null?force:!d.classList.contains("open");d.classList.toggle("open",open);var b=$("legend-btn");if(b)b.classList.toggle("on",open);}
  if($("legend-btn"))$("legend-btn").addEventListener("click",function(){toggleLegendDrawer();});
  if($("ld-close"))$("ld-close").addEventListener("click",function(){toggleLegendDrawer(false);});
  renderDevHud();
  renderProofLegend();
  renderCoverageLegend();
  updateProjectionLabel();
  updateControlScalabilityDiagnostics();updateCredentialPrivilegeDiagnostics();updateDataRayClientProvenanceDiagnostics();updateControlCoverageDiagnostics();updateFunctionPrivilegeDiagnostics();updateReviewCandidateDiagnostics();
  window.__AKASHA_UI_TRANSPLANT_DIAGNOSTICS__={shellMounted:!!$("akasha-shell"),prototypeTokensLoaded:true,canvasMountPreserved:!!$("cc"),inspectorBoundToLiveSelection:!!$("panel"),projectionControlsBound:!!$("projection-mode"),cameraControlsBound:document.querySelectorAll("#views button").length===5,diagnosticsDrawerMounted:!!$("dev-drawer"),partialExtractionVisible:!!$("chip-partial"),forbiddenLabelsDetected:[].concat((window.__AKASHA_CONTROL_SCALABILITY_DIAGNOSTICS__&&window.__AKASHA_CONTROL_SCALABILITY_DIAGNOSTICS__.forbiddenLabelsDetected)||[], (window.__AKASHA_CREDENTIAL_PRIVILEGE_DIAGNOSTICS__&&window.__AKASHA_CREDENTIAL_PRIVILEGE_DIAGNOSTICS__.forbiddenLabelsDetected)||[], (window.__AKASHA_CONTROL_COVERAGE_DIAGNOSTICS__&&window.__AKASHA_CONTROL_COVERAGE_DIAGNOSTICS__.forbiddenLabelsDetected)||[], (window.__AKASHA_FUNCTION_PRIVILEGE_CONTEXT_DIAGNOSTICS__&&window.__AKASHA_FUNCTION_PRIVILEGE_CONTEXT_DIAGNOSTICS__.forbiddenLabelsDetected)||[], (window.__AKASHA_REVIEW_CANDIDATE_DIAGNOSTICS__&&window.__AKASHA_REVIEW_CANDIDATE_DIAGNOSTICS__.forbiddenLabelsDetected)||[])};
  applyLodAndCulling();updateMotionDiagnostics();scene.traverse(function(o){o.frustumCulled=false;});
  // ===== PR6 - ASSEMBLY LOOP: the extraction, performed. Build the proven; reveal the dark. =====
  // Replays the canonical placement order (PACK.files IS placedList, seed first). End state is
  // pixel-identical to static boot. Verified elements BUILD (rise/etch/draw); dark elements REVEAL
  // ===== E3 — CALLS EDGES: arcs (annex B1–B4), self-rings (C1), bracket notches (C4). =====
  // Dev-gated behind [E] until checkpoint approval. Materials come ONLY from AK_TIER_MATERIALS.
  // Arcs are persistent single-representation objects: assembly modulates drawRange/opacity on
  // these same lines; loop mode reuses, never re-creates.
  window.AK_CALLS=window.AK_CALLS||{show:false};
  var callsG=new THREE.Group();callsG.visible=false;sys.add(callsG);
  if(window.AkashaCallsVeinRenderer){callsVeins=window.AkashaCallsVeinRenderer.mount({THREE:THREE,pack:PACK,floor:floor,camera:camera,controls:controls,nav:nav,getPosition:getPosition,getSubmittedBodyPosition:function(id){return submittedBodyPositions[String(id)]||null;},setTileContext:setCallsSelectionContext,setHopTint:setCallsHopTint,renderer:renderer,lodMid:LOD_MID_DISTANCE,lodFar:LOD_OVERVIEW_DISTANCE,groundRenderOrder:-2,opaqueTileRenderOrder:0,tileDiagonal:MOSAIC_CELL_DIAGONAL,tileBodyRadius:MOSAIC_FACE_RADIUS,groutCorridor:MOSAIC_GROUT_CORRIDOR,groutZ:-.015,invalidateRender:invalidateRender,enabled:queryParam("veins")!=="0",routesEnabled:queryParam("veinRoutes")!=="0",positionMotionActive:positionMotionActive(),positionMotionState:positionMotionSnapshot()});syncPositionMotionGate();}
  var callsArcs=[],callsPickObjs=[],callsBuilt=false,callsRenderedRows=(PACK.callsEdges||[]).length,callsSelfRings=0,callsBracketRows=0,CALLS_AMBIENT=.25,CALLS_TILE_W=MOSAIC_CELL_DIAGONAL;
  function callsHash(s){s=String(s);var h=0;for(var i=0;i<s.length;i++)h=(h*31+s.charCodeAt(i))>>>0;return h;}
  function callsWeight(c){return Math.max(1,Math.min(4,1+Math.log(Math.max(1,c))/Math.log(40)*3));} // SPACE: call_count, log-scaled, floor 1 ceiling 4
  function callsStrands(w){return w<1.8?1:(w<3?2:3);}
  function buildSelfRing(r,spec){
    // Annex C1: same-file row = thin inner ring on the STATIC ornament layer (non-rotating),
    // radius ~0.92 of the mandala outer bounding circle. Mandala channels untouched.
    var n=fileById[r.sourceId];if(!n)return;
    var w=callsWeight(r.callCount),c=document.createElement("canvas");c.width=c.height=256;var x=c.getContext("2d");
    var d=AK_TIER_MATERIALS.dashArrayFor(spec);x.setLineDash(d?d.map(function(v){return v*3;}):[]);
    x.strokeStyle="#9c7327";x.globalAlpha=.9*(spec.opacityMul!=null?spec.opacityMul:1);x.lineWidth=w*1.5;
    x.beginPath();x.arc(128,128,108.5,0,6.283);x.stroke();
    var tex=new THREE.CanvasTexture(c);tex.anisotropy=renderer.capabilities.getMaxAnisotropy();
    var mesh=new THREE.Mesh(filePlaneGeometry,new THREE.MeshBasicMaterial({map:tex,transparent:true,opacity:1,depthWrite:false,depthTest:false}));
    mesh.rotation.z=Math.PI/4;mesh.position.set(n.x,n.y,(n.z||0)+.10);mesh.renderOrder=2;mesh.userData={type:"calls_edge",row:r};
    callsG.add(mesh);callsPickObjs.push(mesh);n._callsRing=mesh;
  }
  function bracketTex(){
    if(bracketTex._t)return bracketTex._t;
    var c=document.createElement("canvas");c.width=c.height=96;var x=c.getContext("2d");
    x.strokeStyle="rgba(156,115,39,.9)";x.lineWidth=6;x.lineCap="round";x.setLineDash([7,7]); // abstained material family: dashed, dim
    x.beginPath();x.moveTo(60,18);x.lineTo(34,18);x.lineTo(34,78);x.lineTo(60,78);x.stroke();
    bracketTex._t=new THREE.CanvasTexture(c);return bracketTex._t;
  }
  var bracketGeo=null;
  function buildBracketNotches(r,a,b){
    // Annex C4: unavailable tier — NO line; open-bracket notch on each endpoint's frame rim,
    // oriented toward the other endpoint. Selectable; opens the arc details panel.
    if(!bracketGeo)bracketGeo=new THREE.PlaneGeometry(4.4,4.4);
    [[a,b],[b,a]].forEach(function(pair){
      var n=pair[0],o=pair[1],ang=Math.atan2(o.y-n.y,o.x-n.x);
      var m=new THREE.Mesh(bracketGeo,new THREE.MeshBasicMaterial({map:bracketTex(),transparent:true,opacity:.4,depthWrite:false,depthTest:false,fog:false})); // ambient .4; full on select
      m.position.set(n.x+Math.cos(ang)*MOSAIC_CELL_SIDE*1.02,n.y+Math.sin(ang)*MOSAIC_CELL_SIDE*1.02,(n.z||0)+1.0);
      m.rotation.z=ang; // bracket art opens toward +x -> toward the other endpoint
      m.renderOrder=3;m.userData={type:"calls_edge",row:r};callsG.add(m);callsPickObjs.push(m);
    });
  }
  function buildCallsEdges(){
    if(callsBuilt)return;callsBuilt=true;callsRenderedRows=0;callsSelfRings=0;callsBracketRows=0;
    var rows=(PACK.callsEdges||[]).slice().sort(function(a,b){return String(a.id).localeCompare(String(b.id));});
    rows.forEach(function(r){
      assertChannelSplit(r); // stamped by adaptCallsEdgeRow at load
      var cls=AK_TIER_MATERIALS.classFor(r.dominantTier),spec=AK_TIER_MATERIALS.materialFor(cls);
      if(r.sourceId===r.targetId){if(fileById[r.sourceId]){buildSelfRing(r,spec);callsRenderedRows++;callsSelfRings++;}return;}
      var a=fileById[r.sourceId],b=fileById[r.targetId];if(!a||!b)return;
      if(spec.noLine){buildBracketNotches(r,a,b);callsRenderedRows++;callsBracketRows++;return;}
      var aw=toGroupLocal(callsG,worldPointFor(meshById[r.sourceId])),bw=toGroupLocal(callsG,worldPointFor(meshById[r.targetId]));
      aw.z+=1.0;bw.z+=1.0; // tile-top
      var dx=bw.x-aw.x,dy=bw.y-aw.y,dist=Math.max(1,Math.hypot(dx,dy)),px=-dy/dist,py=dx/dist;
      var side=(callsHash(r.id)%2?1:-1),bow=dist*.10*side,apex=CALLS_TILE_W*.15; // low arc: apex <=0.15x tile-width above tile-top
      var c1=new THREE.Vector3(aw.x+dx/3+px*bow,aw.y+dy/3+py*bow,Math.max(aw.z,bw.z)+apex);
      var c2=new THREE.Vector3(aw.x+dx*2/3+px*bow,aw.y+dy*2/3+py*bow,Math.max(aw.z,bw.z)+apex);
      var pts=new THREE.CubicBezierCurve3(aw,c1,c2,bw).getPoints(48);
      var w=callsWeight(r.callCount),strands=callsStrands(w),spread=.22*w,rec={row:r,lines:[],weight:w};
      for(var k=0;k<strands;k++){
        var off=strands===1?0:(k/(strands-1)-.5)*2;
        var spts=pts.map(function(p,i){var t=i/(pts.length-1);var s=spread*off*(1-t);return new THREE.Vector3(p.x+px*s,p.y+py*s,p.z);}); // taper: wide at caller -> narrow at callee, no arrowheads
        var geo=new THREE.BufferGeometry().setFromPoints(spts);
        var mat=AK_TIER_MATERIALS.threeLineMaterial(spec,THREE,0x9c7327,CALLS_AMBIENT); // gilt register only; never CRUD hues
        var line=new THREE.Line(geo,mat);if(mat.type==="LineDashedMaterial")line.computeLineDistances();
        line.__baseOp=mat.opacity;line.__opMul=spec.opacityMul!=null?spec.opacityMul:1;
        line.userData={type:"calls_edge",row:r};line.renderOrder=1;callsG.add(line);rec.lines.push(line);callsPickObjs.push(line);
      }
      callsArcs.push(rec);
      callsRenderedRows++;
    });
  }
  // Cost follows use: the ALL EDGES register is hidden by default, so geometry is built lazily.
  // ===== E3 Part 8 — SELECTION BEHAVIOR (annex B3). Runs per-frame (cheap; N arcs) so every
  // selection path stays consistent. NO hover-brightening — selection only. Assembly owns
  // arc opacity while running; this resumes after.
  function makeCallsRim(){var R=MOSAIC_CELL_DIAGONAL*.58,g=new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(R,0,0),new THREE.Vector3(0,R,0),new THREE.Vector3(-R,0,0),new THREE.Vector3(0,-R,0)]);var m=new THREE.LineLoop(g,new THREE.LineBasicMaterial({color:0xf4d98a,transparent:true,opacity:.55}));m.visible=false;m.raycast=function(){};floor.add(m);return m;}
  var callsRims=[makeCallsRim(),makeCallsRim()];
  function updateCallsSelection(){
    if(ASM.running){if(window.__E7&&window.__E7.mode)e7Exit();return;}
    var E=window.__E7;
    if(E&&E.mode){ // E7: neighborhood/trace own the arc register — membership from proven edge rows ONLY
      callsArcs.forEach(function(rec){var own=!!E.memberEdgeIds["c:"+rec.row.id];rec.lines.forEach(function(l){l.material.opacity=own?(E.mode==="trace"?1:.85)*l.__opMul:Math.max(.08,l.__baseOp*.35);});});
      callsRims[0].visible=false;callsRims[1].visible=false;return;
    }
    var fileSel=selectedKind==="file"?selectedId:null,arcSel=selectedKind==="calls_edge"?selectedId:null,rimRow=null;
    callsArcs.forEach(function(rec){
      var own=arcSel?rec.row.id===arcSel:(fileSel&&(rec.row.sourceId===fileSel||rec.row.targetId===fileSel));
      if(own&&arcSel)rimRow=rec.row;
      rec.lines.forEach(function(l){
        var op=window.AK_ALL_EDGES&&window.AK_ALL_EDGES.on?Math.max(.5*l.__opMul,l.__baseOp):l.__baseOp; // ALL EDGES: readable ~.5
        if(arcSel)op=own?Math.min(1,l.__opMul):op;            // arc-select: that arc full, rest ambient
        else if(fileSel)op=own?.85*l.__opMul:Math.min(.12,l.__baseOp); // file-select: promote own, dim others
        l.material.opacity=op;
      });
    });
    var a=rimRow&&fileById[rimRow.sourceId],b=rimRow&&fileById[rimRow.targetId];
    callsRims[0].visible=!!(a&&callsG.visible);if(a){callsRims[0].position.set(a.x,a.y,(a.z||0)+.3);}
    callsRims[1].visible=!!(b&&b!==a&&callsG.visible);if(b){callsRims[1].position.set(b.x,b.y,(b.z||0)+.3);}
  }
  // AMBIENT BUDGET: annotations (gap markers + \u2205 notches) rest at .4 and promote to full only while selected.
  function promoteAnnotation(match){
    gapMarkers.forEach(function(m){m.userData.akRestOpacity=m.material.opacity=match&&match(m)?1:.4;});
    callsPickObjs.forEach(function(o){if(o.geometry===bracketGeo&&o.material)o.material.opacity=match&&match(o)?1:.4;});
  }
  function updateCallsVisibility(){var hud=$("dev-hud")&&$("dev-hud").classList.contains("show"),want=(!!(hud&&window.AK_CALLS.show)||!!(window.AK_ALL_EDGES&&window.AK_ALL_EDGES.on))&&!(window.__E8&&window.__E8.level===0);if(want&&!callsBuilt)buildCallsEdges();callsG.visible=want;invalidateRender(700);}
  function tierSwatchHtml(cls){var m=AK_TIER_MATERIALS.materialFor(cls);return m.swatch==="symbol"?'<span style="color:#9c7327;font-size:12px">'+m.symbol+'</span>':'<svg width="26" height="6" viewBox="0 0 26 6" style="vertical-align:middle"><line x1="1" y1="3" x2="25" y2="3" stroke="'+(m.color||"#d9af55")+'" stroke-width="2"'+(m.dash?' stroke-dasharray="'+m.dash+'"':'')+'></line></svg>';}
  function inspectCallsEdge(r){
    // Annex C6 field order: from -> to · call_count · symbol_pair_count · per-tier breakdown · sample pairs · claim_safety_note VERBATIM.
    selectedId=r.id;selectedKind="calls_edge";clearThreads();
    promoteAnnotation(function(m){return m.userData&&m.userData.row===r;});
    var a=fileById[r.sourceId]||{},b=fileById[r.targetId]||{};
    $("p-name").textContent=(a.ref||r.sourceId)+" \u2192 "+(b.ref||r.targetId);
    $("p-kind").textContent=r.sourceId===r.targetId?"CALLS \u00b7 SAME FILE":"CALLS EDGE";
    setPanelChips("STATIC CALLS",r.dominantTier?String(r.dominantTier).toUpperCase():"");
    if($("p-conn"))$("p-conn").innerHTML="";
    $("p-ext").textContent="calls: "+(r.callCount||0);
    $("p-scip").textContent="symbol pairs: "+(r.symbolPairCount||0);
    var tiers=r.tiers||{},tierHtml=Object.keys(tiers).map(function(t){return "<li>"+escHtml(t)+": "+tiers[t]+" "+tierSwatchHtml(AK_TIER_MATERIALS.classFor(t))+"</li>";}).join("");
    var pairHtml=(r.samplePairs||[]).slice(0,6).map(function(p){var tier=p.tier?" <span style=\"color:rgba(211,194,179,.5)\">["+escHtml(p.tier)+"]</span>":"";return "<li>"+escHtml(p.callerName||"caller name unavailable")+" \u2192 "+escHtml(p.calleeName||"callee name unavailable")+tier+"</li>";}).join("");
    $("p-neighbors").innerHTML=tierHtml+(pairHtml?'<li style="margin-top:4px;color:rgba(211,194,179,.55)">sample symbol pairs:</li>'+pairHtml:"");
    $("p-note").textContent=r.claim_safety_note||"";
    $("panel").classList.add("show");
  }
  // ===== E7 — GRAPH INTERACTION GRAMMAR =====
  // PROXIMITY IS LAYOUT. EDGES ARE EVIDENCE. Every highlight, trace, and count below derives
  // from proven edge rows (calls arcs, data rays, module edges) — NEVER lattice adjacency.
  // Adjacent tiles that share no edge row recede like everything else. Search/tooltips/chips
  // are DOM; no new scene populations.
  var E7={mode:null,focusId:null,memberFiles:{},memberStars:{},memberEdgeIds:{},dragging:null,customLayout:false};
  window.__E7=E7;
  function e7Edges(){ // proven edge rows only
    var out=[];
    (PACK.callsEdges||[]).forEach(function(r){if(r.sourceId!==r.targetId)out.push({a:r.sourceId,b:r.targetId,kind:"calls",row:r,id:"c:"+r.id});});
    (PACK.dataEdges||[]).forEach(function(r){out.push({a:r.sourceId,b:r.targetDataId,kind:"ray",row:r,id:"r:"+r.id});});
    (PACK.edges||[]).forEach(function(r){out.push({a:r.sourceId,b:r.targetId,kind:"import",row:r,id:"m:"+r.id});});
    return out;
  }
  // --- chips (DOM) ---
  var e7ChipHost=document.createElement("div");e7ChipHost.id="e7-chips";e7ChipHost.style.cssText="position:fixed;left:50%;transform:translateX(-50%);bottom:52px;z-index:55;display:flex;flex-direction:column;gap:8px;align-items:center;pointer-events:none";document.body.appendChild(e7ChipHost);
  var e7ChipTimers={};
  function e7Chip(id,html,persistent,ttl){
    var el=document.getElementById("e7-chip-"+id);
    if(!el){el=document.createElement("div");el.id="e7-chip-"+id;el.style.cssText="pointer-events:auto;background:rgba(16,3,2,.94);border:1px solid rgba(217,175,85,.55);color:#e8d5b8;font-family:var(--ak-font-mono);font-size:11px;letter-spacing:.03em;padding:6px 12px;border-radius:999px;max-width:80vw;text-align:center";e7ChipHost.appendChild(el);}
    el.innerHTML=html;
    if(e7ChipTimers[id])clearTimeout(e7ChipTimers[id]);
    if(!persistent)e7ChipTimers[id]=setTimeout(function(){e7ChipHide(id);},ttl||6000);
  }
  function e7ChipHide(id){var el=document.getElementById("e7-chip-"+id);if(el)el.remove();if(e7ChipTimers[id]){clearTimeout(e7ChipTimers[id]);delete e7ChipTimers[id];}}
  // --- recede machinery: shared tile materials get cached receded CLONES (never mutate the shared originals) ---
  var e7RecededCache={};
  function e7Receded(mat){var k=mat.uuid;if(!e7RecededCache[k]){var c=mat.clone();c.transparent=true;c.opacity=Math.max(.2,(mat.opacity!=null?mat.opacity:1)*.25);e7RecededCache[k]=c;}return e7RecededCache[k];} // tiles floor ~0.25, never invisible
  function e7ApplyRecede(){
    (PACK.files||[]).forEach(function(n){
      var member=!E7.mode||E7.memberFiles[n.id];
      if(n._m)n._m.material=member?bodyMaterial(n):e7Receded(bodyMaterial(n));
      if(n._frame)n._frame.material=member?frameMaterial(n):e7Receded(frameMaterial(n));
      if(n._ornament)n._ornament.material=member?ornamentMaterial(n):e7Receded(ornamentMaterial(n));
      if(n._spinOverlay){if(n._spinOverlay.__e7Base==null)n._spinOverlay.__e7Base=n._spinOverlay.material.opacity;n._spinOverlay.material.opacity=member?n._spinOverlay.__e7Base:Math.max(.2,n._spinOverlay.__e7Base*.3);}
      if(n._callsRing){if(n._callsRing.__e7Base==null)n._callsRing.__e7Base=n._callsRing.material.opacity;n._callsRing.material.opacity=member?n._callsRing.__e7Base:.25;}
    });
    gapMarkerG.children.forEach(function(m){var r=m.userData&&m.userData.row,owner=r&&r.fileId,member=!E7.mode||(owner&&E7.memberFiles[owner]);if(m.material)m.material.opacity=member?.4:.35;}); // marker floor .35 holds
  }
  function e7Exit(){
    if(!E7.mode&&!document.getElementById("e7-chip-nbhd")&&!document.getElementById("e7-chip-trace"))return;
    E7.mode=null;E7.focusId=null;E7.memberFiles={};E7.memberStars={};E7.memberEdgeIds={};
    e7ApplyRecede();e7ChipHide("nbhd");e7ChipHide("trace");
  }
  // --- Part 2: NEIGHBORHOOD MODE (double-click a tile; edge-row membership ONLY) ---
  function e7Neighborhood(n){
    E7.mode="neighborhood";E7.focusId=n.id;E7.memberFiles={};E7.memberStars={};E7.memberEdgeIds={};
    E7.memberFiles[n.id]=1;
    e7Edges().forEach(function(ed){if(ed.a===n.id||ed.b===n.id){E7.memberEdgeIds[ed.id]=1;[ed.a,ed.b].forEach(function(x){if(fileById[x])E7.memberFiles[x]=1;else if(dataById[x])E7.memberStars[x]=1;});}});
    inspectFile(n); // existing selection path: panel opens, rays promote
    e7ApplyRecede();
    e7Chip("nbhd","NEIGHBORHOOD: "+escHtml(n.ref)+" \u2014 showing proven edges only. Nearby tiles without a drawn edge are not proven related.",true);
  }
  renderer.domElement.addEventListener("dblclick",function(e){
    ptr.x=e.clientX/innerWidth*2-1;ptr.y=-(e.clientY/innerHeight)*2+1;rc.setFromCamera(ptr,camera);
    if(window.__E8&&window.__E8.level===0){var sh=rc.intersectObjects(window.__E8.l0Pick||[],false).filter(function(h){return h.object.visible;});if(sh.length&&sh[0].object.userData.type==="district")e8DistrictNeighborhood(sh[0].object.userData.district);return;}
    var lh=rc.intersectObjects(e8LabelPicks(),false);if(lh.length&&lh[0].object.userData.type==="district"){e8EnterL0();return;} // double-click a district label collapses to L0
    var th=rc.intersectObjects(window.__E9?window.__E9.pick:[],false).filter(function(h){return h.object.visible&&h.object.userData.type==="symbol";});
    if(th.length){e9SymbolNeighborhood(th[0].object.userData.row);return;} // symbol-grain neighborhood inside L2
    var hits=rc.intersectObjects(fileMeshes,false);
    if(!hits.length)return;
    var n=hits[0].object.userData;
    if(selectedKind==="file"&&selectedId===n.id){e9EnterL2(n);return;} // double-click while already selected -> resolve to tesserae
    e7Neighborhood(n);
  });
  // --- Part 3: TRACE MODE (shift-click; BFS over proven edges, cap 6 hops) ---
  function e7HopLabel(ed){
    if(ed.kind==="calls")return "calls, "+(ed.row.callCount||0)+" ("+String(ed.row.dominantTier||"")+")";
    if(ed.kind==="ray")return (ed.row.operation_kind||"uses")+"s "+(ed.row.to_qualified_name||"")+" ("+String(ed.row.evidence_tier||"")+")";
    return "imports ("+String(ed.row.evidence_tier||"static")+")";
  }
  function e7Name(id){return fileById[id]?fileById[id].ref:(dataById[id]?dataById[id].qualified_name:id);}
  function e7Trace(fromId,toId){
    var adj={};e7Edges().forEach(function(ed){(adj[ed.a]=adj[ed.a]||[]).push(ed);(adj[ed.b]=adj[ed.b]||[]).push(ed);});
    var prev={},prevEdge={},depth={},seen={};seen[fromId]=1;depth[fromId]=0;var queue=[fromId],found=false;
    while(queue.length){var cur=queue.shift();if(cur===toId){found=true;break;}if(depth[cur]>=6)continue;
      (adj[cur]||[]).forEach(function(ed){var nxt=ed.a===cur?ed.b:ed.a;if(seen[nxt])return;seen[nxt]=1;depth[nxt]=depth[cur]+1;prev[nxt]=cur;prevEdge[nxt]=ed;queue.push(nxt);});}
    if(!found){ // no lattice fallback, no silent cap extension — the absence wording, nothing drawn
      e7Chip("trace","No path within 6 hops over proven edges. Path over proven edges only \u2014 absence of a path is not proof of no relationship.",false,7000);return;}
    var hops=[],node=toId;while(node!==fromId){hops.unshift({edge:prevEdge[node],from:prev[node],to:node});node=prev[node];}
    E7.mode="trace";E7.focusId=null;E7.memberFiles={};E7.memberStars={};E7.memberEdgeIds={};
    var rayRows=[];
    hops.forEach(function(h){E7.memberEdgeIds[h.edge.id]=1;[h.from,h.to].forEach(function(x){if(fileById[x])E7.memberFiles[x]=1;else if(dataById[x])E7.memberStars[x]=1;});if(h.edge.kind==="ray")rayRows.push(h.edge.row);});
    clearThreads();hops.forEach(function(h){if(h.edge.kind==="import")threadLine(h.edge.row,false);});
    drawDataRays(rayRows,"trace_path",rayRows.length); // ray hops promoted via the existing ray path
    e7ApplyRecede();
    selectedId=null;selectedKind=null;
    $("p-name").textContent=e7Name(fromId)+" \u2192 "+e7Name(toId);
    $("p-kind").textContent="TRACE \u00b7 "+hops.length+" hop"+(hops.length===1?"":"s");
    setPanelChips("PROVEN PATH","");
    if($("p-conn"))$("p-conn").innerHTML="";
    if($("p-conn-note"))$("p-conn-note").innerHTML=hops.map(function(h){return '<div>'+escHtml(e7Name(h.from))+' \u2192 '+escHtml(e7Name(h.to))+' <span style="color:rgba(217,175,85,.8)">('+escHtml(e7HopLabel(h.edge))+')</span></div>';}).join("")+'<div style="margin-top:8px;color:#b88c48">Path over proven edges only \u2014 absence of a path is not proof of no relationship.</div>';
    $("panel").classList.add("show");
    e7Chip("trace","TRACE: "+escHtml(e7Name(fromId))+" \u2192 "+escHtml(e7Name(toId))+" \u00b7 "+hops.length+" proven hop"+(hops.length===1?"":"s"),true);
    if(callsVeins&&typeof callsVeins.selectPair==="function")callsVeins.selectPair(fromId,toId);
  }
  // --- Part 4: HOVER COUNTS (350ms; numbers from pack rows, not scene objects; arcs stay inert) ---
  (function(){
    var tip=document.createElement("div");tip.id="e7-tip";tip.style.cssText="position:fixed;display:none;z-index:60;background:rgba(16,3,2,.95);border:1px solid rgba(217,175,85,.5);color:#e8d5b8;font-family:var(--ak-font-mono);font-size:11px;padding:4px 8px;pointer-events:none;border-radius:3px;max-width:420px";document.body.appendChild(tip);
    var timer=null;
    renderer.domElement.addEventListener("pointermove",function(e){
      if(timer)clearTimeout(timer);tip.style.display="none";
      if(E7.dragging||down||positionMotionActive()){if(callsVeins)callsVeins.hover(null);return;}
      timer=setTimeout(function(){
        if(positionMotionActive()){if(callsVeins)callsVeins.hover(null);return;}
        ptr.x=e.clientX/innerWidth*2-1;ptr.y=-(e.clientY/innerHeight)*2+1;rc.setFromCamera(ptr,camera);
        var hits=rc.intersectObjects(fileMeshes.concat(starMeshes).concat(window.__E9?window.__E9.pick.filter(function(o){return o.userData&&o.userData.type==="symbol";}):[]),false);if(!hits.length)return;
        var d=hits[0].object.userData||{};if(!hits[0].object.visible)return;if(callsVeins)callsVeins.hover(d.type==="file"?d.id:null);
        var txt;
        if(d.type==="symbol"){var sr=d.row;txt=sr.name+" \u00b7 "+sr.kind+(sr.exported?" \u00b7 exported":" \u00b7 private")+" \u00b7 in "+sr.inDegree+" / out "+sr.outDegree+" \u00b7 "+sr.loc+" loc \u00b7 "+sr.proofTier;}
        else if(d.type==="data"){txt=d.qualified_name+" \u00b7 "+objectKindLabel(d.object_kind)+" \u00b7 accepted bridges: "+(d.accepted_ray_count||0)+" \u00b7 "+(d.dark_star_state==="lit_accepted_bridge"?"lit":"dark");}
        else{var fams={};(PACK.callsAbstentions||[]).forEach(function(r){if(r.fileId===d.id&&fileById[r.fileId])fams[abstentionFamily(r.family)]=1;});
          txt=d.ref+" \u00b7 in "+(d.incomingDegree||0)+" / out "+(d.outgoingDegree||0)+" \u00b7 data refs "+((raysByFileId[d.id]||[]).length)+(Object.keys(fams).length?" \u00b7 gaps: "+Object.keys(fams).join(", "):"");}
        tip.textContent=txt;tip.style.left=Math.min(innerWidth-320,e.clientX+14)+"px";tip.style.top=(e.clientY+12)+"px";tip.style.display="block";
      },350);
    });
    renderer.domElement.addEventListener("pointerleave",function(){if(timer)clearTimeout(timer);tip.style.display="none";if(callsVeins)callsVeins.hover(null);});
  })();
  // --- Part 1: SEARCH + FLY-TO ---
  var e7SearchEl=null,e7SearchIdx=null,e7SearchSel=0;
  function e7FlyTo(x,y,z,frameDist){var curT=controls?controls.target:nav.target;TGT.set(x,y,z);animFrom=camera.position.clone();var dir=camera.position.clone().sub(curT);var dist=frameDist||Math.max(45,Math.min(90,dir.length()*.55));animTo=new THREE.Vector3(x,y,z).addScaledVector(dir.normalize(),dist);animT=0;}
  function e7BuildIndex(){
    var idx=[];
    (PACK.files||[]).forEach(function(n){idx.push({label:n.ref,badge:"file",pos:function(){return [n.x,n.y,n.z||0];},act:function(){inspectFile(n);}});});
    (PACK.data||[]).forEach(function(n){idx.push({label:n.qualified_name,badge:objectKindLabel(n.object_kind),pos:function(){return [n.x,n.y,n.z||10];},act:function(){inspectData(n);}});});
    (PACK.symbols||[]).forEach(function(s){var f=fileById[s.fileId];if(!f)return;idx.push({label:s.name+" \u00b7 "+f.ref,badge:s.kind,pos:function(){return [f.x,f.y,(f.z||0)];},act:function(){inspectFile(f);e9EnterL2(f);setTimeout(function(){inspectSymbol(s);if(s._tessera)s._tessera.material.opacity=1;},750);}});});
    (PACK.callsAbstentions||[]).forEach(function(r){var f=fileById[r.fileId];if(!f)return;var fam=abstentionFamily(r.family);idx.push({label:ABSTENTION_LABEL[fam]+" \u00b7 "+(f.ref||r.fileRef),badge:"gap",pos:function(){return [f.x,f.y,(f.z||0)+1.4];},act:function(){inspectAbstentionAggregate({row:r,family:fam});}});});
    return idx;
  }
  function e7SearchOpen(){
    if(!e7SearchEl){
      e7SearchEl=document.createElement("div");e7SearchEl.id="e7-search";
      e7SearchEl.style.cssText="position:fixed;left:50%;top:96px;transform:translateX(-50%);z-index:70;width:380px;background:rgba(16,3,2,.96);border:1px solid rgba(217,175,85,.55);border-radius:8px;padding:10px;font-family:var(--ak-font-mono)";
      e7SearchEl.innerHTML='<input id="e7-search-input" type="text" placeholder="search files, tables, gaps\u2026" autocomplete="off" style="width:100%;box-sizing:border-box;background:rgba(94,52,23,.25);border:1px solid rgba(217,175,85,.4);border-radius:5px;color:#f4d98a;font-family:inherit;font-size:13px;padding:7px 10px;outline:none"><div id="e7-search-results" style="margin-top:6px;max-height:280px;overflow:auto"></div>';
      document.body.appendChild(e7SearchEl);
      var inp=e7SearchEl.querySelector("#e7-search-input");
      inp.addEventListener("keydown",function(ev){
        var items=e7SearchHits();
        if(ev.key==="Escape"){e7SearchClose();ev.stopPropagation();}
        else if(ev.key==="ArrowDown"){e7SearchSel=Math.min(items.length-1,e7SearchSel+1);e7SearchRender();ev.preventDefault();}
        else if(ev.key==="ArrowUp"){e7SearchSel=Math.max(0,e7SearchSel-1);e7SearchRender();ev.preventDefault();}
        else if(ev.key==="Enter"){if(items[e7SearchSel])e7SearchPick(items[e7SearchSel]);ev.preventDefault();}
      });
      inp.addEventListener("input",function(){e7SearchSel=0;e7SearchRender();});
    }
    e7SearchIdx=e7BuildIndex();e7SearchSel=0;
    e7SearchEl.style.display="block";var inp2=e7SearchEl.querySelector("#e7-search-input");inp2.value="";inp2.focus();e7SearchRender();
  }
  function e7SearchClose(){if(e7SearchEl)e7SearchEl.style.display="none";}
  function e7SearchHits(){
    var q=(e7SearchEl.querySelector("#e7-search-input").value||"").toLowerCase().trim();
    if(!q)return [];
    return e7SearchIdx.filter(function(it){return it.label.toLowerCase().indexOf(q)>=0;}).slice(0,8);
  }
  function e7SearchRender(){
    var host=e7SearchEl.querySelector("#e7-search-results"),items=e7SearchHits(),q=(e7SearchEl.querySelector("#e7-search-input").value||"").trim();
    if(!q){host.innerHTML='<div style="color:rgba(211,194,179,.5);font-size:11px;padding:4px 2px">type to search this pack</div>';return;}
    if(!items.length){host.innerHTML='<div style="color:rgba(211,194,179,.6);font-size:11px;padding:4px 2px">no match in this pack</div>';return;}
    host.innerHTML=items.map(function(it,i){return '<div class="e7-hit" data-i="'+i+'" style="display:flex;align-items:center;gap:8px;padding:5px 6px;border-radius:4px;cursor:pointer;font-size:12px;color:#e8d5b8;'+(i===e7SearchSel?'background:rgba(217,175,85,.16)':'')+'"><span style="flex:0 0 auto;font-size:9px;letter-spacing:.08em;text-transform:uppercase;border:1px solid rgba(217,175,85,.45);border-radius:999px;padding:1px 7px;color:#d9af55">'+escHtml(it.badge)+'</span><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'+escHtml(it.label)+'</span></div>';}).join("");
    [].forEach.call(host.querySelectorAll(".e7-hit"),function(el){el.addEventListener("pointerup",function(){e7SearchPick(items[+el.dataset.i]);});});
  }
  function e7SearchPick(it){
    e7SearchClose();
    var go=function(){var p=it.pos();e7FlyTo(p[0],p[1],p[2]);it.act();}; // existing selection path fires
    if(window.__E8&&window.__E8.level===0)e8ExitL0(null,go); // file results auto-expand back to L1
    else go();
  }
  // --- Part 5: DRAG-REPOSITION (session-local layout view; evidence unchanged) ---
  (function(){
    var plane=new THREE.Plane(new THREE.Vector3(0,0,1),0),hitPt=new THREE.Vector3(),off={x:0,y:0},lastRebuild=0;
    function moveTileMeshes(n){if(n._m)n._m.position.set(n.x,n.y,n.z||0);if(n._frame)n._frame.position.set(n.x,n.y,(n.z||0)+.05);if(n._ornament)n._ornament.position.set(n.x,n.y,(n.z||0)+.08);if(n._spinOverlay)n._spinOverlay.position.set(n.x,n.y,(n.z||0)+.18);if(n._callsRing)n._callsRing.position.set(n.x,n.y,(n.z||0)+.10);}
    function rebuildAttached(){renderAbstentions();rebuildCallsEdges();e9BuildSeams();if(selectedKind==="file"&&selectedId){showSelectedThreads(selectedId);}var di=updateVisibleDataRaysForSelection();if(di)setDataRayBanner(di);if(E7.mode)e7ApplyRecede();}
    function customChip(){E7.customLayout=true;e7Chip("layout",'CUSTOM LAYOUT \u2014 positions manually adjusted. Layout is a view; evidence unchanged. <button id="e7-reset-layout" style="margin-left:8px;background:rgba(94,52,23,.5);border:1px solid rgba(217,175,85,.5);color:#f4d98a;font-family:inherit;font-size:10px;border-radius:999px;padding:2px 9px;cursor:pointer">reset layout</button>',true);
      var btn=document.getElementById("e7-reset-layout");if(btn)btn.onclick=e7ResetLayout;}
    window.e7ResetLayout=function(){
      var moved=(PACK.files||[]).filter(function(n){return n._cx!=null&&(n.x!==n._cx||n.y!==n._cy);});
      var t0=performance.now(),starts=moved.map(function(n){return {n:n,x:n.x,y:n.y};});
      var iv=setInterval(function(){var p=Math.min(1,(performance.now()-t0)/600),e=p<.5?2*p*p:1-Math.pow(-2*p+2,2)/2;
        setLayoutPositions(starts.map(function(s){return {fileId:s.n.id,x:s.x+(s.n._cx-s.x)*e,y:s.y+(s.n._cy-s.y)*e,z:s.n.z||0};}),{kind:"frame"});
        if(p>=1){clearInterval(iv);endPositionMotion("position-authority-frame");rebuildAttached();if(typeof refreshMotionBaseState==="function")refreshMotionBaseState();E7.customLayout=false;e7ChipHide("layout");}},16);
    };
    document.addEventListener("pointerdown",function(e){
      if(e.target!==renderer.domElement||e.button!==0||ASM.running)return;
      if(window.__E8&&(window.__E8.level!==1||window.__E8.folding))return; // drag-reposition is an L1 gesture
      ptr.x=e.clientX/innerWidth*2-1;ptr.y=-(e.clientY/innerHeight)*2+1;rc.setFromCamera(ptr,camera);
      var hits=rc.intersectObjects(fileMeshes,false);if(!hits.length)return; // empty ground = camera, as today
      var n=hits[0].object.userData;
      if(n._cx==null){n._cx=n.x;n._cy=n.y;} // canonical position, captured once, session-local
      plane.constant=-(n.z||0);rc.ray.intersectPlane(plane,hitPt);if(!hitPt)return;
      off.x=n.x-hitPt.x;off.y=n.y-hitPt.y;
      // Capture phase: swallow the pointerdown before OrbitControls sees it. If it enters a rotate
      // state it never receives its own pointerup (we disable it mid-gesture), and re-enabling
      // leaves the camera glued to the cursor. Only pointerdown is stopped — click-to-select still
      // works because we set `down` here ourselves.
      e.stopPropagation();
      down={x:e.clientX,y:e.clientY};
      E7.dragging={n:n,moved:false};
      if(controls)controls.enabled=false;else nav.drag=false;
    },true);
    renderer.domElement.addEventListener("pointermove",function(e){
      if(!E7.dragging)return;
      ptr.x=e.clientX/innerWidth*2-1;ptr.y=-(e.clientY/innerHeight)*2+1;rc.setFromCamera(ptr,camera);
      plane.constant=-(E7.dragging.n.z||0);if(!rc.ray.intersectPlane(plane,hitPt))return;
      var n=E7.dragging.n,nx=hitPt.x+off.x,ny=hitPt.y+off.y;
      if(!E7.dragging.moved&&Math.hypot(nx-n.x,ny-n.y)<.6)return;
      if(!E7.dragging.moved){E7.dragging.moved=true;customChip();}
      setLayoutPositions([{fileId:n.id,x:nx,y:ny,z:n.z||0}],{kind:"frame"});
      var now=performance.now();if(now-lastRebuild>90){lastRebuild=now;rebuildAttached();}
    });
    addEventListener("pointerup",function(){
      if(!E7.dragging)return;
      var wasMoved=E7.dragging.moved;E7.dragging=null;
      if(controls){controls.enabled=true;if(controls.state!=null)controls.state=-1;} // -1 = NONE: never resume a swallowed rotate
      else nav.drag=false;
      if(wasMoved){endPositionMotion("position-authority-frame");rebuildAttached();if(typeof refreshMotionBaseState==="function")refreshMotionBaseState();}
    });
  })();
  function rebuildCallsEdges(){
    if(ASM.running||!callsBuilt)return;
    while(callsG.children.length){var c=callsG.children.pop();
      if(c.geometry&&c.geometry!==filePlaneGeometry&&c.geometry!==bracketGeo)c.geometry.dispose();
      if(c.material){if(c.material.map&&c.material.map!==bracketTex._t)c.material.map.dispose();c.material.dispose();}}
    callsArcs.length=0;callsPickObjs.length=0;callsBuilt=false;
    (PACK.files||[]).forEach(function(n){delete n._callsRing;});
    buildCallsEdges();
    updateCallsVisibility();
  }
  // ===== E8 — DISTRICTS + REPO-LEVEL LOD =====
  // District identity, membership, and counts come from the carried render-pack rows.
  // L1 = the file mosaic (unchanged; frieze borders are additive and follow the tiles'
  // REAL positions — non-contiguous districts render as multiple patches; tiles are NEVER
  // moved to fake contiguity, the scatter is information). L0 = collapsed repo view:
  // one composite super-tile per district, deterministic placement, aggregate arcs/gaps.
  // SINGLE REPRESENTATION: L0 is built on entry and fully disposed on exit.
  var E8={level:1,folding:false,districts:null,l0G:null,l0Pick:[],l0Nodes:[],placementOrder:[],starHome:null,nbhd:null,selDistrict:null,friezeG:null,labelPicks:[]};
  window.__E8=E8;
  function e8LabelPicks(){return E8.labelPicks;}
  function e8Districts(){
    if(E8.districts)return E8.districts;
    var list=(PACK.districts||[]).map(function(row){
      var ids={},files=(row.sourceFileIds||[]).map(function(id){ids[id]=1;return fileById[id];}).filter(Boolean);
      return {id:row.id,name:row.name,type:"district",files:files,memberIds:ids,inSum:row.incomingCallCount||0,outSum:row.outgoingCallCount||0,internalCallCount:row.internalCallCount||0,abstainedSiteCount:row.abstainedSiteCount||0,bridgeSum:0,gapTotals:{}};
    }).sort(function(a,b){return String(a.name).localeCompare(String(b.name));});
    list.forEach(function(d){
      (PACK.dataEdges||[]).forEach(function(r){if(d.memberIds[r.sourceId])d.bridgeSum++;});
      (PACK.callsAbstentions||[]).forEach(function(r){if(d.memberIds[r.fileId]){var fam=abstentionFamily(r.family);d.gapTotals[fam]=(d.gapTotals[fam]||0)+(r.count||0);}});
    });
    // normalized aggregates -> same encoding approach as ornamentFor, over districts
    var nIn=normalizedCounts(list.reduce(function(o,d){o[d.id]=d.inSum;return o;},{})),nOut=normalizedCounts(list.reduce(function(o,d){o[d.id]=d.outSum;return o;},{})),nBr=normalizedCounts(list.reduce(function(o,d){o[d.id]=d.bridgeSum;return o;},{}));
    list.forEach(function(d){d.normalizedInDegree=nIn[d.id]||0;d.normalizedOutDegree=nOut[d.id]||0;d.normalizedBridgeCount=nBr[d.id]||0;d.dataBridgeCount=d.bridgeSum;d.incomingDegree=d.inSum;d.outgoingDegree=d.outSum;d.topologyScore=d.normalizedInDegree+d.normalizedOutDegree+d.normalizedBridgeCount;d.relevance=d.topologyScore/3;d.importance=Math.min(1,d.topologyScore/3);});
    E8.districts=list;return list;
  }
  function e8DistrictArcRows(){
    var agg={};
    e8Districts();
    var byFile={};E8.districts.forEach(function(d){Object.keys(d.memberIds).forEach(function(id){byFile[id]=d;});});
    (PACK.callsEdges||[]).forEach(function(r){
      var a=byFile[r.sourceId],b=byFile[r.targetId];if(!a||!b||a===b)return;
      var k=a.id+">"+b.id,rec=agg[k]=agg[k]||{id:"darc:"+k,from:a,to:b,callSum:0,pairSum:0,tiers:{},rows:0};
      rec.callSum+=r.callCount||0;rec.pairSum+=r.symbolPairCount||0;rec.rows++;
      Object.keys(r.tiers||{}).forEach(function(t){rec.tiers[t]=(rec.tiers[t]||0)+r.tiers[t];});
      if(!Object.keys(r.tiers||{}).length&&r.dominantTier)rec.tiers[r.dominantTier]=(rec.tiers[r.dominantTier]||0)+(r.callCount||0);
    });
    return Object.keys(agg).sort().map(function(k){var rec=agg[k];var dom=null,max=-1;Object.keys(rec.tiers).sort().forEach(function(t){if(rec.tiers[t]>max){max=rec.tiers[t];dom=t;}});rec.dominantTier=dom||"absent";return rec;});
  }
  // ---- Part 1: frieze borders at L1 (additive; patches follow real scatter) ----
  function e8Patches(d){
    var cell=MOSAIC_CELL_DIAGONAL*.85,linked=d.files.map(function(f){return {f:f,patch:-1};}); // ~1.2x lattice pitch: true adjacency only — scatter renders as separate patches
    var patches=[],pi=0;
    linked.forEach(function(a){
      if(a.patch>=0)return;a.patch=pi;var q=[a];
      while(q.length){var cur=q.pop();linked.forEach(function(b){if(b.patch<0&&Math.hypot(b.f.x-cur.f.x,b.f.y-cur.f.y)<cell){b.patch=pi;q.push(b);}});}
      pi++;
    });
    for(var i=0;i<pi;i++)patches.push(linked.filter(function(l){return l.patch===i;}).map(function(l){return l.f;}));
    return patches.sort(function(a,b){return b.length-a.length;});
  }
  function e8Hull(pts){ // monotone chain over padded tile corners
    var P=[];pts.forEach(function(f){var pad=MOSAIC_CELL_DIAGONAL*.62;[[pad,0],[-pad,0],[0,pad],[0,-pad]].forEach(function(o){P.push([f.x+o[0],f.y+o[1]]);});});
    P.sort(function(a,b){return a[0]-b[0]||a[1]-b[1];});
    function cross(o,a,b){return (a[0]-o[0])*(b[1]-o[1])-(a[1]-o[1])*(b[0]-o[0]);}
    var lo=[],hi=[];
    P.forEach(function(p){while(lo.length>=2&&cross(lo[lo.length-2],lo[lo.length-1],p)<=0)lo.pop();lo.push(p);});
    P.slice().reverse().forEach(function(p){while(hi.length>=2&&cross(hi[hi.length-2],hi[hi.length-1],p)<=0)hi.pop();hi.push(p);});
    return lo.slice(0,-1).concat(hi.slice(0,-1));
  }
  function e8TextSprite(text,big){
    var c=document.createElement("canvas");c.width=512;c.height=128;var x=c.getContext("2d");
    x.font=(big?42:34)+"px monospace";x.textAlign="center";x.textBaseline="middle";
    var w=x.measureText(text).width+44;
    x.fillStyle="rgba(22,4,3,.88)";x.strokeStyle="rgba(156,115,39,.75)";x.lineWidth=3;
    x.beginPath();x.roundRect((256-w/2),34,w,60,30);x.fill();x.stroke();
    x.fillStyle="#d9af55";x.fillText(text,256,65);
    var tex=new THREE.CanvasTexture(c);tex.anisotropy=renderer.capabilities.getMaxAnisotropy();
    var sp=new THREE.Sprite(new THREE.SpriteMaterial({map:tex,transparent:true,opacity:.9,depthWrite:false,fog:false}));
    sp.scale.set(big?26:15,(big?26:15)/4,1);return sp;
  }
  function e8BuildFrieze(){
    if(E8.friezeG){floor.remove(E8.friezeG);}
    E8.friezeG=new THREE.Group();E8.labelPicks=[];
    var mat=new THREE.LineBasicMaterial({color:0x9c7327,transparent:true,opacity:.14}); // quiet: below arc ambient .25
    e8Districts().forEach(function(d){
      var patches=e8Patches(d);d._patches=patches;
      patches.forEach(function(patch,pIdx){
        var hull=e8Hull(patch);if(hull.length<3)return;
        var pts=hull.map(function(p){return new THREE.Vector3(p[0],p[1],-.9);});pts.push(pts[0].clone());
        var line=new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts),mat);
        line.raycast=function(){}; // borders non-pickable
        E8.friezeG.add(line);
        var cx=mean(patch.map(function(f){return f.x;})),cy=mean(patch.map(function(f){return f.y;}));
        var maxY=Math.max.apply(null,patch.map(function(f){return f.y;}));
        var sp=e8TextSprite(pIdx===0?d.name:(d.name+" \u00b7"),pIdx===0); // name on largest patch, linked markers on the others
        sp.position.set(cx,maxY+MOSAIC_CELL_DIAGONAL*.95,2.2);
        sp.userData={type:"district",district:d}; // label chip is the pickable part
        E8.friezeG.add(sp);E8.labelPicks.push(sp);
      });
    });
    floor.add(E8.friezeG);
  }
  var E8_AGG_NOTE="district aggregate \u2014 per-file detail at file level";
  function inspectDistrict(d){
    if(window.AkashaCards&&d&&d.name)window.AkashaCards.card(d.name==="(root)"?"(root)":d.name);
    selectedId=d.id;selectedKind="district";clearThreads();drawDataRays([],"data_rays_hidden_until_selection",0);
    $("p-name").textContent=d.name;
    $("p-kind").textContent="DISTRICT \u00b7 "+d.files.length+" files";
    setPanelChips("DISTRICT AGGREGATE","");
    if($("p-conn"))$("p-conn").innerHTML="";
    var gaps=Object.keys(d.gapTotals).sort().map(function(f){return '<div>'+escHtml(f)+': <b>'+d.gapTotals[f]+'</b></div>';}).join("")||'<div>none recorded</div>';
    var cov=(PACK.coverageLedger&&PACK.coverageLedger.sufficiency_status)||"evidence not loaded";
    if($("p-conn-note"))$("p-conn-note").innerHTML='<div>aggregate degrees: in <b>'+d.inSum+'</b> \u00b7 out <b>'+d.outSum+'</b> \u00b7 data refs <b>'+d.bridgeSum+'</b></div><div style="margin-top:6px">gap-family totals:</div>'+gaps+'<div style="margin-top:6px">worst member coverage: <b>'+escHtml(cov)+'</b> (no per-file coverage rows in this pack; view-level status shown)</div><div style="margin-top:8px;color:#b88c48">'+E8_AGG_NOTE+'</div>';
    $("p-note").textContent="Counts are sums over member files. Never read a district sum as a file-level fact.";
    $("panel").classList.add("show");
  }
  function inspectDistrictArc(rec){
    selectedId=rec.id;selectedKind="district_arc";
    $("p-name").textContent=rec.from.name+" \u2192 "+rec.to.name;
    $("p-kind").textContent="DISTRICT CALLS \u00b7 AGGREGATE";
    setPanelChips("STATIC CALLS \u00b7 SUM",String(rec.dominantTier||"").toUpperCase());
    if($("p-conn"))$("p-conn").innerHTML="";
    $("p-ext").textContent="calls (sum): "+rec.callSum;$("p-scip").textContent="symbol pairs (sum): "+rec.pairSum+" \u00b7 edge rows: "+rec.rows;
    $("p-neighbors").innerHTML=Object.keys(rec.tiers).sort().map(function(t){return "<li>"+escHtml(t)+": "+rec.tiers[t]+" "+tierSwatchHtml(AK_TIER_MATERIALS.classFor(t))+"</li>";}).join("");
    if($("p-conn-note"))$("p-conn-note").innerHTML='<div style="color:#b88c48">'+E8_AGG_NOTE+'</div>';
    $("p-note").textContent="Aggregated static call evidence. Not runtime proof; sums across member files.";
    $("panel").classList.add("show");
  }
  function inspectDistrictGap(row){
    selectedId=row.id;selectedKind="district_gap";
    $("p-name").textContent=ABSTENTION_LABEL[row.family]+" \u00b7 "+row.count+" call sites (sum)";
    $("p-kind").textContent="ABSTENTION AGGREGATE \u00b7 DISTRICT "+row.district.name;
    setPanelChips("ABSTAINED \u00b7 SUM","");
    if($("p-conn"))$("p-conn").innerHTML="";
    if($("p-conn-note"))$("p-conn-note").innerHTML='<div>family: <b>'+escHtml(row.family)+'</b> \u00b7 summed count: <b>'+row.count+'</b> across '+row.fileCount+' file(s)</div><div style="margin-top:8px;color:#b88c48">'+E8_AGG_NOTE+'</div><div style="margin-top:4px;color:#b88c48">Akasha abstained \u2014 not proof of absence.</div>';
    $("panel").classList.add("show");
  }
  // ---- Part 2: L0 collapsed view ----
  var E8_PITCH=MOSAIC_CELL_DIAGONAL*3.1;
  function e8PlaceDistricts(){
    var list=e8Districts().slice().sort(function(a,b){return (b.topologyScore-a.topologyScore)||String(a.name).localeCompare(String(b.name));});
    var arcs=e8DistrictArcRows(),w={};
    arcs.forEach(function(r){var k1=r.from.id+"|"+r.to.id,k2=r.to.id+"|"+r.from.id;w[k1]=(w[k1]||0)+r.callSum;w[k2]=(w[k2]||0)+r.callSum;});
    var cells=spiralCells(4),used={},placed=[];
    E8.placementOrder=[];
    list.forEach(function(d,i){
      var best=null,bestScore=Infinity;
      cells.forEach(function(c){
        var key=c.q+","+c.r;if(used[key])return;
        var p=latticeToWorld(c.q,c.r),px=p.x*3.1,py=p.y*3.1;
        var score=i===0?(Math.abs(px)+Math.abs(py)):placed.reduce(function(s,pd){var wt=w[d.id+"|"+pd.id]||0;return s+(wt>0?wt*Math.hypot(px-pd._l0x,py-pd._l0y):0);},0)+Math.hypot(px,py)*.01;
        if(score<bestScore-1e-9){bestScore=score;best={c:c,x:px,y:py};}
      });
      used[best.c.q+","+best.c.r]=1;d.q=best.c.q;d.r=best.c.r;d._l0x=best.x;d._l0y=best.y;placed.push(d);
      E8.placementOrder.push(d.name+"@("+best.c.q+","+best.c.r+")");
    });
  }
  function e8SetL1Visible(v){
    if(!v&&window.__E9)e9ExitAll(true);
    if(window.__E9&&window.__E9.seamG)window.__E9.seamG.visible=v;
    (PACK.files||[]).forEach(function(n){[n._m,n._frame,n._ornament,n._spinOverlay,n._callsRing].forEach(function(m){if(m)m.visible=v;});});
    voidMeshes.forEach(function(m){m.visible=v;});
    gapMarkerG.visible=v;if(E8.friezeG)E8.friezeG.visible=v;
    if(v)updateCallsVisibility();else callsG.visible=false;
    if(v){updateFileDisplayMeshes();(PACK.files||[]).forEach(function(n){if(n._m)n._m.scale.set(1,1,1);if(n._frame)n._frame.scale.set(1,1,1);if(n._ornament)n._ornament.scale.set(1,1,1);if(n._spinOverlay)n._spinOverlay.scale.set(1.32,1.32,1);if(n._callsRing)n._callsRing.scale.set(1,1,1);});}
  }
  function e8BuildL0(){
    e8DisposeL0();
    e8PlaceDistricts();
    var g=new THREE.Group();E8.l0G=g;sys.add(g);E8.l0Pick=[];E8.l0Nodes=[];
    var seedId=e8Districts().slice().sort(function(a,b){return (b.topologyScore-a.topologyScore)||String(a.name).localeCompare(String(b.name));})[0].id;
    E8.districts.forEach(function(d){
      var vc=visualClassFor(d,seedId);d.visualClass=vc;d.ornamentParams=ornamentFor(d,vc); // rings/spokes/petals from summed-degree buckets, same normalization approach
      d.evidenceState="present";d.importanceState=importanceStateForFileTile(d);
      d.x=d._l0x;d.y=d._l0y;d.z=Math.min(6,(d.importance||0)*5);
      var s=2.1*(1+Math.log(Math.max(1,d.files.length))/Math.log(30)); // scale by log member-count
      d._l0s=s;
      var body=new THREE.Mesh(filePlaneGeometry,bodyMaterial(d));body.rotation.z=Math.PI/4;body.scale.set(s,s,1);body.position.set(d.x,d.y,d.z);body.userData={type:"district",district:d,id:d.id};g.add(body);E8.l0Pick.push(body);d._l0m=body;
      var frame=new THREE.Mesh(filePlaneGeometry,frameMaterial(d));frame.rotation.z=Math.PI/4;frame.scale.set(s,s,1);frame.position.set(d.x,d.y,d.z+.05);frame.material.depthTest=false;frame.renderOrder=1;frame.raycast=function(){};g.add(frame);
      var orn=new THREE.Mesh(filePlaneGeometry,ornamentMaterial(d));orn.rotation.z=Math.PI/4;orn.scale.set(s,s,1);orn.position.set(d.x,d.y,d.z+.08);orn.material.depthTest=false;orn.renderOrder=2;orn.raycast=function(){};g.add(orn);
      var lbl=e8TextSprite(d.name+" \u00b7 "+d.files.length+" files",true);lbl.position.set(d.x,d.y+E8_PITCH*.42,d.z+3);lbl.userData={type:"district",district:d,id:d.id};g.add(lbl);E8.l0Pick.push(lbl);
      // district gap markers: one per district x family, summed counts, log scale as usual
      var fams=Object.keys(d.gapTotals).sort();
      fams.forEach(function(fam){
        var count=d.gapTotals[fam],ang=ABSTENTION_ANGLE[fam],rad=MOSAIC_CELL_SIDE*.92*s;
        var sz=8.5*(1+1.2*Math.log(Math.max(1,count))/Math.log(2000));
        var sp=new THREE.Sprite(new THREE.SpriteMaterial({map:gapTex(fam),transparent:true,opacity:.4,depthWrite:false,fog:false}));
        sp.position.set(d.x+Math.cos(ang)*rad,d.y+Math.sin(ang)*rad,d.z+1.4);sp.scale.set(sz,sz,1);
        sp.userData={type:"district_gap",row:{id:"dgap:"+d.id+"|"+fam,family:fam,count:count,district:d,fileCount:Object.keys(d.memberIds).length}};
        g.add(sp);E8.l0Pick.push(sp);
      });
      E8.l0Nodes.push(d);
    });
    // aggregate district arcs (tier ladder materials; ambient <=.25)
    var byId={};E8.districts.forEach(function(d){byId[d.id]=d;});
    E8.l0Arcs=[];
    e8DistrictArcRows().forEach(function(rec){
      var a=byId[rec.from.id],b=byId[rec.to.id];
      var spec=AK_TIER_MATERIALS.materialFor(AK_TIER_MATERIALS.classFor(rec.dominantTier));
      if(spec.noLine)return;
      var az=a.z+2,bz=b.z+2,dx=b.x-a.x,dy=b.y-a.y,dist=Math.max(1,Math.hypot(dx,dy)),px=-dy/dist,py=dx/dist;
      var side=(callsHash(rec.id)%2?1:-1),bow=dist*.1*side,apex=E8_PITCH*.12;
      var c1=new THREE.Vector3(a.x+dx/3+px*bow,a.y+dy/3+py*bow,Math.max(az,bz)+apex),c2=new THREE.Vector3(a.x+dx*2/3+px*bow,a.y+dy*2/3+py*bow,Math.max(az,bz)+apex);
      var pts=new THREE.CubicBezierCurve3(new THREE.Vector3(a.x,a.y,az),c1,c2,new THREE.Vector3(b.x,b.y,bz)).getPoints(48);
      var mat=AK_TIER_MATERIALS.threeLineMaterial(spec,THREE,0x9c7327,CALLS_AMBIENT);
      var line=new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts),mat);
      if(mat.type==="LineDashedMaterial")line.computeLineDistances();
      line.userData={type:"district_arc",row:rec};g.add(line);E8.l0Pick.push(line);E8.l0Arcs.push({rec:rec,line:line,baseOp:mat.opacity});
    });
    // stars: tether to the centroid of their referencing district(s)
    if(!E8.starHome)E8.starHome=starMeshes.map(function(s){return s.position.clone();});
    var starDistricts={};
    (PACK.dataEdges||[]).forEach(function(r){var d=null;E8.districts.forEach(function(dd){if(dd.memberIds[r.sourceId])d=dd;});if(d)(starDistricts[r.targetDataId]=starDistricts[r.targetDataId]||[]).push(d);});
    starMeshes.forEach(function(s,i){
      var ds=starDistricts[s.userData.id];if(!ds||!ds.length)return;
      var cx=mean(ds.map(function(d){return d.x;})),cy=mean(ds.map(function(d){return d.y;}));
      s.position.x=cx;s.position.y=cy;if(dataGlows[i]){dataGlows[i].position.x=cx;dataGlows[i].position.y=cy;}
      var uniq={};ds.forEach(function(d){uniq[d.id]=d;});
      Object.keys(uniq).forEach(function(k){var d=uniq[k];
        var tl=new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(cx,cy,s.position.z-1),new THREE.Vector3(d.x,d.y,d.z+1)]),new THREE.LineBasicMaterial({color:0xd9af55,transparent:true,opacity:.14,fog:false}));
        tl.raycast=function(){};g.add(tl);});
    });
    starMeshes.forEach(function(s){E8.l0Pick.push(s);});
    // L0 void fringe: proven-empty cells around the placed districts (same dashed hollow vocabulary)
    var usedCells={};E8.districts.forEach(function(d){usedCells[d.q+","+d.r]=1;});
    // E9: aggregate district seams (imports as substrate, summed, flat, low)
    (function(){
      var byFile={};E8.districts.forEach(function(dd){Object.keys(dd.memberIds).forEach(function(id){byFile[id]=dd;});});
      var agg={};(PACK.edges||[]).forEach(function(e){var a=byFile[e.sourceId],b=byFile[e.targetId];if(!a||!b||a===b)return;var k=a.id+">"+b.id;agg[k]=agg[k]||{from:a,to:b,count:0};agg[k].count++;});
      Object.keys(agg).sort().forEach(function(k){var r=agg[k];
        var mat=new THREE.LineBasicMaterial({color:0x9c7327,transparent:true,opacity:.15});
        var line=new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(r.from.x,r.from.y,-1.15),new THREE.Vector3(r.to.x,r.to.y,-1.15)]),mat);
        line.raycast=function(){};g.add(line);
      });
    })();
    var maxR=Math.max.apply(null,E8.districts.map(function(d){return axialDistance({q:d.q,r:d.r},{q:0,r:0});}));
    spiralCells(maxR+1).forEach(function(c){
      if(usedCells[c.q+","+c.r])return;
      var p=latticeToWorld(c.q,c.r);
      [[placeVoidTile._fm,.05,1],[placeVoidTile._om,.08,2]].forEach(function(spec){
        var m=new THREE.Mesh(filePlaneGeometry,spec[0]);m.rotation.z=Math.PI/4;m.scale.set(2.4,2.4,1);m.position.set(p.x*3.1,p.y*3.1,-1+spec[1]);m.renderOrder=spec[2];m.raycast=function(){};g.add(m);
      });
    });
  }
  function e8DisposeL0(){
    if(!E8.l0G)return;
    var kill=[];E8.l0G.traverse(function(o){if(o!==E8.l0G)kill.push(o);});
    kill.forEach(function(o){
      if(o.geometry&&o.geometry!==filePlaneGeometry)o.geometry.dispose();
      if(o.material&&o.material.map&&o.type==="Sprite"&&o.material.map!==gapTex._c&&!o.userData.type!==false){/* label textures are per-sprite */}
      if(o.type==="Sprite"&&o.material&&o.userData&&o.userData.type==="district"){o.material.map.dispose();o.material.dispose();}
      else if(o.type==="Line"&&o.material)o.material.dispose();
      else if(o.type==="Sprite"&&o.material&&o.userData&&o.userData.type==="district_gap")o.material.dispose();
    });
    sys.remove(E8.l0G);E8.l0G=null;E8.l0Pick=[];E8.l0Arcs=[];E8.nbhd=null;E8.selDistrict=null;
    if(E8.starHome)starMeshes.forEach(function(s,i){s.position.copy(E8.starHome[i]);if(dataGlows[i]){dataGlows[i].position.x=s.position.x;dataGlows[i].position.y=s.position.y;}});
  }
  function e8Fold(dir,cb){ // dir 1 = fold to centroids, -1 = unfold back
    var reduced=AKASHA_MOTION_V1.reducedMotion,dur=reduced?1:700,t0=performance.now();
    e8Districts();
    var cent={};E8.districts.forEach(function(d){cent[d.name]=[mean(d.files.map(function(f){return f.x;})),mean(d.files.map(function(f){return f.y;}))];});
    var iv=setInterval(function(){
      var p=Math.min(1,(performance.now()-t0)/dur),e=p<.5?2*p*p:1-Math.pow(-2*p+2,2)/2;
      var k=dir===1?e:1-e;
      E8.districts.forEach(function(d){var c=cent[d.name];d.files.forEach(function(f){
        var x=f.x+(c[0]-f.x)*k,y=f.y+(c[1]-f.y)*k,sc=1-k*.72;
        [[f._m,0,1],[f._frame,.05,1],[f._ornament,.08,1],[f._spinOverlay,.18,1.32],[f._callsRing,.10,1]].forEach(function(sp){var m=sp[0];if(!m)return;m.position.set(x,y,(f.z||0)+sp[1]);m.scale.set(sp[2]*sc,sp[2]*sc,1);});
      });});
      if(p>=1){clearInterval(iv);cb();if(window.AK_INVARIANTS)AK_INVARIANTS.run();}
    },16);
  }
  function e8EnterL0(){
    if(E8.level===0||E8.folding)return;
    if(ASM.running)assemblyInterrupt(true);
    e7Exit();selectedId=null;selectedKind=null;if($("panel"))$("panel").classList.remove("show");clearThreads();drawDataRays([],"data_rays_hidden_until_selection",0);
    E8.folding=true;
    callsG.visible=false;gapMarkerG.visible=false;
    e8Fold(1,function(){
      e8SetL1Visible(false);
      e8BuildL0();
      E8.level=0;E8.folding=false;
      e7Chip("l0","REPO OVERVIEW \u2014 district aggregates. Counts are sums; evidence detail at file level.",true);
      if($("projection-label"))$("projection-label").textContent="Repo overview (L0) \u2014 district aggregates. Counts are sums; evidence detail at file level.";
      if($("projection-mode"))$("projection-mode").value="l0";
      updateZoomBounds(true);
    });
  }
  function e8ExitL0(district,cb){
    if(E8.level===1||E8.folding)return;
    E8.folding=true;
    e8DisposeL0();e7ChipHide("l0");e7ChipHide("l0nbhd");e7ChipHide("l0trace");
    e8SetL1Visible(true);
    // start collapsed, unfold out
    e8Fold(-1,function(){
      updateFileDisplayMeshes();
      E8.level=1;E8.folding=false;
      updateProjectionLabel();
      if($("projection-mode"))$("projection-mode").value=currentArrangement||"compact";
      if(district){ // frame the district's tiles
        var xs=district.files.map(function(f){return f.x;}),ys=district.files.map(function(f){return f.y;});
        var cx=mean(xs),cy=mean(ys),spread=Math.max(30,Math.max.apply(null,xs)-Math.min.apply(null,xs),Math.max.apply(null,ys)-Math.min.apply(null,ys));
        e7FlyTo(cx,cy,4,Math.max(60,spread*1.7));
        inspectDistrict(district);
      }
      if(cb)cb();
      applyLodAndCulling();
    });
    // pre-position meshes at centroids so the unfold starts collapsed
    e8Districts().forEach(function(d){var cx=mean(d.files.map(function(f){return f.x;})),cy=mean(d.files.map(function(f){return f.y;}));d.files.forEach(function(f){[[f._m,0],[f._frame,.05],[f._ornament,.08],[f._spinOverlay,.18],[f._callsRing,.10]].forEach(function(sp){if(sp[0])sp[0].position.set(cx,cy,(f.z||0)+sp[1]);});});});
  }
  // ---- E7 grammar at district grain (L0) ----
  function e8L0Recede(memberIds){
    E8.districts.forEach(function(d){
      var member=!memberIds||memberIds[d.id];
      if(d._l0m)d._l0m.material=member?bodyMaterial(d):e7Receded(bodyMaterial(d));
    });
    E8.l0Arcs.forEach(function(a){var own=!memberIds||(memberIds[a.rec.from.id]&&memberIds[a.rec.to.id]&&(E8.nbhd?(a.rec.from===E8.nbhd||a.rec.to===E8.nbhd):true));a.line.material.opacity=memberIds?(own?.85:Math.max(.08,a.baseOp*.35)):a.baseOp;});
  }
  function e8L0Exit(){E8.nbhd=null;e8L0Recede(null);e7ChipHide("l0nbhd");e7ChipHide("l0trace");}
  function e8DistrictNeighborhood(d){
    E8.nbhd=d;var members={};members[d.id]=1;
    e8DistrictArcRows().forEach(function(r){if(r.from===d||r.to===d){members[r.from.id]=1;members[r.to.id]=1;}});
    e8L0Recede(members);inspectDistrict(d);
    e7Chip("l0nbhd","NEIGHBORHOOD (DISTRICT AGGREGATE): "+escHtml(d.name)+" \u2014 proven aggregate edges only; sums, not file-level facts.",true);
  }
  function e8DistrictTrace(a,b){
    var rows=e8DistrictArcRows(),adj={};
    rows.forEach(function(r){(adj[r.from.id]=adj[r.from.id]||[]).push(r);(adj[r.to.id]=adj[r.to.id]||[]).push(r);});
    var prev={},prevE={},seen={};seen[a.id]=1;var q=[a.id],found=false;
    while(q.length){var cur=q.shift();if(cur===b.id){found=true;break;}(adj[cur]||[]).forEach(function(r){var nxt=r.from.id===cur?r.to.id:r.from.id;if(seen[nxt])return;seen[nxt]=1;prev[nxt]=cur;prevE[nxt]=r;q.push(nxt);});}
    if(!found){e7Chip("l0trace","No path over district-aggregate edges. Absence of a path is not proof of no relationship.",false,7000);return;}
    var members={},node=b.id;members[b.id]=1;var hopCount=0;
    while(node!==a.id){members[prev[node]]=1;prevE[node]._onPath=true;hopCount++;node=prev[node];}
    E8.nbhd=null;
    E8.districts.forEach(function(d){if(d._l0m)d._l0m.material=members[d.id]?bodyMaterial(d):e7Receded(bodyMaterial(d));});
    E8.l0Arcs.forEach(function(x){x.line.material.opacity=x.rec._onPath?1:Math.max(.08,x.baseOp*.35);delete x.rec._onPath;});
    e7Chip("l0trace","TRACE (DISTRICT AGGREGATE): "+escHtml(a.name)+" \u2192 "+escHtml(b.name)+" \u00b7 "+hopCount+" hop(s) \u2014 aggregates; evidence detail at file level.",true);
  }
  e8BuildFrieze();
  // ===== E9/E10 — SYMBOL GRAIN (L2), IMPORT SEAMS, FULL-EDGE VIEW =====
  // Three heights, three meanings: imports are SUBSTRATE (ground seams), calls are SURFACE
  // (arcs), data is SKY (rays). Symbols render as tesserae inside their tile at L2.
  // Single representation: mandala ornament and tessera field cross-fade, never both full.
  var E9={l2:[],pick:[],groups:{},crossG:null,seamG:null,zoomAuto:true};
  window.__E9=E9;
  window.AK_ALL_EDGES=window.AK_ALL_EDGES||{on:false};
  var symbolsByFile={},symbolById={},symEdgesBySymbol={},symEdgesByFile={};
  (PACK.symbols||[]).forEach(function(s){s.evidenceState="present";s.importanceState={loc:s.loc,inDegree:s.inDegree,outDegree:s.outDegree};symbolById[s.id]=s;(symbolsByFile[s.fileId]=symbolsByFile[s.fileId]||[]).push(s);});
  (PACK.symbolEdges||[]).forEach(function(e){var a=symbolById[e.fromSymbolId],b=symbolById[e.toSymbolId];if(!a||!b)return;(symEdgesBySymbol[a.id]=symEdgesBySymbol[a.id]||[]).push(e);(symEdgesBySymbol[b.id]=symEdgesBySymbol[b.id]||[]).push(e);var fk=a.fileId===b.fileId?a.fileId:null;if(fk)(symEdgesByFile[fk]=symEdgesByFile[fk]||[]).push(e);});
  // ---- tessera textures: SHAPE = kind (SPACE-neutral), MATERIAL = proof tier via the ladder ----
  function tesseraTex(kind,cls){
    var key=kind+"|"+cls,c;tesseraTex._c=tesseraTex._c||{};if(tesseraTex._c[key])return tesseraTex._c[key];
    c=document.createElement("canvas");c.width=c.height=96;var x=c.getContext("2d"),m=AK_TIER_MATERIALS.materialFor(cls);
    var d=AK_TIER_MATERIALS.dashArrayFor(m);x.setLineDash(d?d.map(function(v){return v*2.2;}):[]);
    x.strokeStyle=m.color||"#d9af55";x.globalAlpha=m.opacityMul!=null?Math.max(.55,m.opacityMul):1;x.lineWidth=5;x.lineJoin="round";
    x.fillStyle="rgba(94,52,23,.30)";
    x.beginPath();
    if(kind==="function"){x.moveTo(48,10);x.lineTo(86,48);x.lineTo(48,86);x.lineTo(10,48);x.closePath();} // diamond
    else if(kind==="class"){x.rect(14,14,68,68);} // square
    else if(kind==="type"){x.moveTo(48,12);x.lineTo(86,82);x.lineTo(10,82);x.closePath();} // triangle
    else{x.arc(48,48,28,0,6.283);} // constant/other: small circle
    x.fill();x.stroke();
    var tex=new THREE.CanvasTexture(c);tex.anisotropy=renderer.capabilities.getMaxAnisotropy();tesseraTex._c[key]=tex;return tex;
  }
  function lineageTex(){if(lineageTex._t)return lineageTex._t;var c=document.createElement("canvas");c.width=c.height=48;var x=c.getContext("2d");x.strokeStyle="#f4d98a";x.lineWidth=4;x.strokeRect(8,8,14,14);x.strokeRect(22,22,14,14);lineageTex._t=new THREE.CanvasTexture(c);return lineageTex._t;}
  function tesseraSize(loc){return Math.max(2.0,Math.min(4.6,2.0+1.9*Math.log(Math.max(1,loc))/Math.log(400)));} // SPACE: log(loc), floored/ceilinged
  function e9SymbolWorld(s){
    var n=fileById[s.fileId];if(!n)return null;
    var list=(symbolsByFile[s.fileId]||[]).slice().sort(function(a,b){return String(a.id).localeCompare(String(b.id));});
    var ringR={outer:MOSAIC_CELL_DIAGONAL*.34,inner:MOSAIC_CELL_DIAGONAL*.185};
    var ring=list.filter(function(x){return x.exported===s.exported;}),idx=ring.indexOf(s);
    var ang=idx/Math.max(1,ring.length)*6.283+(s.exported?0:.5);
    var r=s.exported?ringR.outer:ringR.inner; // POSITION ENCODES VISIBILITY: exported outer, private inner
    return {x:n.x+Math.cos(ang)*r,y:n.y+Math.sin(ang)*r,z:(n.z||0)+.26};
  }
  function e9CrossRebuild(){
    if(E9.crossG){var kk=[];E9.crossG.traverse(function(o){if(o!==E9.crossG)kk.push(o);});kk.forEach(function(o){if(o.geometry)o.geometry.dispose();if(o.material)o.material.dispose();});floor.remove(E9.crossG);E9.crossG=null;}
    if(E9.l2.length<2)return;
    E9.crossG=new THREE.Group();floor.add(E9.crossG);
    var expanded={};E9.l2.forEach(function(id){expanded[id]=1;});
    (PACK.symbolEdges||[]).forEach(function(e){
      var a=symbolById[e.fromSymbolId],b=symbolById[e.toSymbolId];
      if(!a||!b||a.fileId===b.fileId||!expanded[a.fileId]||!expanded[b.fileId])return; // cross-file symbol edges render ONLY when both tiles are in L2
      var pa=e9SymbolWorld(a),pb=e9SymbolWorld(b);
      var spec=AK_TIER_MATERIALS.materialFor(AK_TIER_MATERIALS.classFor(e.tier));if(spec.noLine)return;
      var mat=AK_TIER_MATERIALS.threeLineMaterial(spec,THREE,0xd9af55,Math.min(.8,.35+.15*Math.log(1+e.callCount)));
      var line=new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(pa.x,pa.y,pa.z+.6),new THREE.Vector3(pb.x,pb.y,pb.z+.6)]),mat);
      if(mat.type==="LineDashedMaterial")line.computeLineDistances();
      line.userData={type:"symbol_edge",row:e};E9.crossG.add(line);E9.pick.push(line);
    });
  }
  function e9EnterL2(n,instant){
    if(!symbolsByFile[n.id]||!symbolsByFile[n.id].length){e7Chip("nol2","No symbol rows for "+escHtml(n.ref||n.id)+" \u2014 symbol grain not extracted for this file. Not proof of absence.",false,6000);return;}
    if(E9.groups[n.id])return;
    if(E9.l2.length>=2)e9ExitL2(fileById[E9.l2[0]],true); // two tiles max expanded at once
    var g=new THREE.Group();floor.add(g);E9.groups[n.id]={g:g,meshes:[]};E9.l2.push(n.id);
    E9.entryDist=camera.position.distanceTo(controls?controls.target:nav.target); // zoom-out exit is relative to where you entered
    // per-tile ornament fade needs a per-tile material clone (the cache is shared)
    if(n._ornament&&!n._ornament.__e9Orig){n._ornament.__e9Orig=n._ornament.material;n._ornament.material=n._ornament.material.clone();}
    if(n._spinOverlay&&n._spinOverlay.__e9Base==null)n._spinOverlay.__e9Base=n._spinOverlay.material.opacity;
    var items=[];
    (symbolsByFile[n.id]||[]).forEach(function(s){
      var p=e9SymbolWorld(s),cls=AK_TIER_MATERIALS.classFor(s.proofTier),sz=tesseraSize(s.loc);
      var m=new THREE.Mesh(new THREE.PlaneGeometry(1,1),new THREE.MeshBasicMaterial({map:tesseraTex(s.kind,cls),transparent:true,opacity:0,depthWrite:false,depthTest:false}));
      m.position.set(p.x,p.y,p.z);m.scale.set(.01,.01,1);m.renderOrder=4;m.userData={type:"symbol",row:s,id:s.id};
      g.add(m);E9.pick.push(m);items.push({m:m,sz:sz});s._tessera=m;
    });
    // intra-file threads: tier material, weight (opacity) by log call_count; lineage motif on inherits/implements
    (symEdgesByFile[n.id]||[]).forEach(function(e){
      var a=symbolById[e.fromSymbolId],b=symbolById[e.toSymbolId],pa=e9SymbolWorld(a),pb=e9SymbolWorld(b);
      var spec=AK_TIER_MATERIALS.materialFor(AK_TIER_MATERIALS.classFor(e.tier));if(spec.noLine)return;
      var mat=AK_TIER_MATERIALS.threeLineMaterial(spec,THREE,0xd9af55,Math.min(.75,.3+.14*Math.log(1+e.callCount)));
      var line=new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(pa.x,pa.y,pa.z+.4),new THREE.Vector3(pb.x,pb.y,pb.z+.4)]),mat);
      if(mat.type==="LineDashedMaterial")line.computeLineDistances();
      line.userData={type:"symbol_edge",row:e};g.add(line);E9.pick.push(line);
      if(e.relation==='inherits'||e.relation==='implements'){ // the LINEAGE THREAD's shared corner motif
        [pa,pb].forEach(function(p){var sp=new THREE.Sprite(new THREE.SpriteMaterial({map:lineageTex(),transparent:true,opacity:.85,depthWrite:false}));sp.position.set(p.x+1.6,p.y+1.6,p.z+.7);sp.scale.set(2.2,2.2,1);sp.raycast=function(){};g.add(sp);});
      }
    });
    // symbol-anchored abstention markers orbit their tessera at reduced scale
    (PACK.callsAbstentions||[]).forEach(function(r){
      if(r.fileId!==n.id||!r.symbol_id||!symbolById[r.symbol_id])return;
      var p=e9SymbolWorld(symbolById[r.symbol_id]),fam=abstentionFamily(r.family);
      var sz=.5*8.5*(1+1.2*Math.log(Math.max(1,r.count||1))/Math.log(2000));
      var sp=new THREE.Sprite(new THREE.SpriteMaterial({map:gapTex(fam),transparent:true,opacity:.4,depthWrite:false,fog:false}));
      sp.position.set(p.x+3.2,p.y+3.2,p.z+.8);sp.scale.set(sz,sz,1);
      sp.userData={type:"abstention_aggregate",row:r,family:fam};g.add(sp);E9.pick.push(sp);
    });
    renderAbstentions(); // rim markers re-evaluate (symbol-anchored rows move off the rim while in L2)
    var reduced=AKASHA_MOTION_V1.reducedMotion||instant,dur=reduced?1:650,t0=performance.now();
    var iv=setInterval(function(){
      if(!E9.groups[n.id]||!n._ornament||!n._ornament.__e9Orig){clearInterval(iv);return;} // an exit raced this fold — bail cleanly
      var p=Math.min(1,(performance.now()-t0)/dur),e=p<.5?2*p*p:1-Math.pow(-2*p+2,2)/2;
      if(n._ornament)n._ornament.material.opacity=(n._ornament.__e9Orig.opacity!=null?n._ornament.__e9Orig.opacity:1)*(1-e); // mandala fades OUT as tesserae resolve — never both full
      if(n._spinOverlay)n._spinOverlay.material.opacity=n._spinOverlay.__e9Base*(1-e);
      items.forEach(function(it){it.m.material.opacity=e;it.m.scale.set(it.sz*e,it.sz*e,1);});
      if(p>=1)clearInterval(iv);
    },16);
    e9CrossRebuild();
    if(window.AK_INVARIANTS)setTimeout(function(){AK_INVARIANTS.run();},750);
  }
  function e9ExitL2(n,instant){
    if(!n||!E9.groups[n.id])return;
    var rec=E9.groups[n.id];delete E9.groups[n.id];E9.l2=E9.l2.filter(function(id){return id!==n.id;});
    function finish(){
      var kill=[];rec.g.traverse(function(o){if(o!==rec.g)kill.push(o);});
      kill.forEach(function(o){if(o.geometry&&(o.geometry.type==="PlaneGeometry"||o.type==="Line"))o.geometry.dispose();if(o.material)o.material.dispose();});
      floor.remove(rec.g);
      E9.pick=E9.pick.filter(function(o){return kill.indexOf(o)<0;});
      if(n._ornament&&n._ornament.__e9Orig){n._ornament.material.dispose();n._ornament.material=n._ornament.__e9Orig;delete n._ornament.__e9Orig;}
      if(n._spinOverlay&&n._spinOverlay.__e9Base!=null){n._spinOverlay.material.opacity=n._spinOverlay.__e9Base;delete n._spinOverlay.__e9Base;}
      (symbolsByFile[n.id]||[]).forEach(function(s){delete s._tessera;});
      renderAbstentions();e9CrossRebuild();
      if(window.AK_INVARIANTS)AK_INVARIANTS.run();
    }
    if(AKASHA_MOTION_V1.reducedMotion||instant){finish();return;} // synchronous — rapid toggles can never race the disposal
    var dur=500,t0=performance.now();
    var iv=setInterval(function(){
      var p=Math.min(1,(performance.now()-t0)/dur),e=1-p;
      rec.g.traverse(function(o){if(o.material)o.material.opacity=Math.min(o.material.opacity,e);});
      if(n._ornament&&n._ornament.__e9Orig)n._ornament.material.opacity=(n._ornament.__e9Orig.opacity!=null?n._ornament.__e9Orig.opacity:1)*p;
      if(n._spinOverlay&&n._spinOverlay.__e9Base!=null)n._spinOverlay.material.opacity=n._spinOverlay.__e9Base*p;
      if(p>=1){clearInterval(iv);finish();}
    },16);
  }
  function e9ExitAll(instant){E9.l2.slice().forEach(function(id){e9ExitL2(fileById[id],instant);});}
  function inspectSymbol(s){
    selectedId=s.id;selectedKind="symbol";
    $("p-name").textContent=s.name;
    $("p-kind").textContent="SYMBOL \u00b7 "+s.kind.toUpperCase()+(s.exported?" \u00b7 EXPORTED (outer ring)":" \u00b7 PRIVATE (inner ring)");
    setPanelChips(String(s.proofTier||"").toUpperCase(),s.exported?"EXPORTED":"PRIVATE");
    if($("p-conn"))$("p-conn").innerHTML="";
    $("p-ext").textContent="line "+s.line+" \u00b7 "+s.loc+" loc";
    $("p-scip").textContent="in "+s.inDegree+" / out "+s.outDegree+" (proven symbol calls)";
    var edges=(symEdgesBySymbol[s.id]||[]).map(function(e){var o=symbolById[e.fromSymbolId===s.id?e.toSymbolId:e.fromSymbolId];return "<li>"+escHtml(e.relation)+" "+(e.fromSymbolId===s.id?"\u2192 ":"\u2190 ")+escHtml(o?o.name:"?")+" ("+e.callCount+") "+tierSwatchHtml(AK_TIER_MATERIALS.classFor(e.tier))+"</li>";}).join("");
    $("p-neighbors").innerHTML=edges||"<li>no proven symbol edges</li>";
    var abst=(PACK.callsAbstentions||[]).filter(function(r){return r.symbol_id===s.id;}).map(function(r){return '<div>'+escHtml(abstentionFamily(r.family))+' \u00b7 '+r.count+' abstained call sites</div>';}).join("");
    if($("p-conn-note"))$("p-conn-note").innerHTML=abst+'<div style="margin-top:6px;color:rgba(211,194,179,.6)">Ring position encodes visibility: exported symbols sit on the outer ring, private on inner rings.</div>';
    $("p-note").textContent="Proven symbol evidence only. Absence of a symbol or edge is not proof it does not exist.";
    $("panel").classList.add("show");
  }
  // ---- Part 4: import SEAMS at L1 (substrate: flat grout lines at void depth) ----
  function e9BuildSeams(){
    if(E9.seamG){var kk=[];E9.seamG.traverse(function(o){if(o!==E9.seamG)kk.push(o);});kk.forEach(function(o){if(o.geometry)o.geometry.dispose();if(o.material)o.material.dispose();});floor.remove(E9.seamG);}
    E9.seamG=new THREE.Group();floor.add(E9.seamG);E9.seams=[];
    (PACK.edges||[]).forEach(function(e){
      var a=fileById[e.sourceId],b=fileById[e.targetId];if(!a||!b)return;
      var spec=AK_TIER_MATERIALS.materialFor(AK_TIER_MATERIALS.classFor(e.tier||e.evidence_tier));if(spec.noLine)return;
      var z=-1.15; // void-cell depth: imports are substrate, never elevated
      function seamLine(off){
        var dx=b.x-a.x,dy=b.y-a.y,d=Math.max(1,Math.hypot(dx,dy)),px=-dy/d*off,py=dx/d*off;
        var mat=AK_TIER_MATERIALS.threeLineMaterial(spec,THREE,0x9c7327,.15);
        var sig=AK_TIER_MATERIALS.importSeamFor(e.import_kind);
        if(sig.dash&&mat.type!=="LineDashedMaterial"){var d2=AK_TIER_MATERIALS.dashArrayFor(sig);mat.dispose();mat=new THREE.LineDashedMaterial({color:0x9c7327,dashSize:d2[0],gapSize:d2[1],transparent:true,opacity:.15});} // the long-dash signature, from the constant
        var line=new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(a.x+px,a.y+py,z),new THREE.Vector3(b.x+px,b.y+py,z)]),mat);
        if(mat.type==="LineDashedMaterial")line.computeLineDistances();
        line.userData={type:"module_edge",row:e};E9.seamG.add(line);E9.seams.push({line:line,row:e,baseOp:.15});return line;
      }
      e.evidenceState="present";e.importanceState={importKind:e.import_kind};assertChannelSplit(e);
      seamLine(0);
      if(AK_TIER_MATERIALS.importSeamFor(e.import_kind).double)seamLine(.9); // double-line signature
    });
  }
  function e9SeamAmbient(){
    var E=window.__E7;
    E9.seams.forEach(function(s){
      var op=window.AK_ALL_EDGES.on?.5:s.baseOp;
      if(E&&E.mode){var own=E.memberEdgeIds["m:"+s.row.id];op=own?.7:Math.max(.1,s.baseOp*.7);} // floor .1
      else if(selectedKind==="file"&&selectedId&&(s.row.sourceId===selectedId||s.row.targetId===selectedId))op=.6;
      s.line.material.opacity=op;
    });
  }
  // ---- Part 5: FULL-EDGE VIEW with deterministic hand-rolled bundling (arcs only; ink moves, nodes never) ----
  function e9Bundle(){
    var lines=[];callsArcs.forEach(function(rec){rec.lines.forEach(function(l){lines.push(l);});});
    if(!lines.length)return;
    var edges=lines.map(function(l){
      var p=l.geometry.getAttribute("position"),pts=[];
      if(!l.__origPos)l.__origPos=p.array.slice();
      for(var i=0;i<p.count;i++)pts.push(new THREE.Vector3().fromBufferAttribute(p,i));
      return {l:l,pts:pts,a:pts[0].clone(),b:pts[pts.length-1].clone()};
    });
    function compat(e1,e2){ // Holten-style compatibility: angle x scale x position
      var v1=e1.b.clone().sub(e1.a),v2=e2.b.clone().sub(e2.a),l1=v1.length(),l2=v2.length();
      if(l1<1||l2<1)return 0;
      var ca=Math.abs(v1.dot(v2)/(l1*l2));
      var lavg=(l1+l2)/2,cs=2/(lavg/Math.min(l1,l2)+Math.max(l1,l2)/lavg);
      var m1=e1.a.clone().add(e1.b).multiplyScalar(.5),m2=e2.a.clone().add(e2.b).multiplyScalar(.5);
      var cp=lavg/(lavg+m1.distanceTo(m2));
      return ca*cs*cp;
    }
    var C=edges.map(function(e1){return edges.map(function(e2){return e1===e2?0:compat(e1,e2);});});
    var K=.6,ITER=48; // fixed iteration count, zero randomness => deterministic
    for(var it=0;it<ITER;it++){
      var step=.28*(1-it/ITER);
      edges.forEach(function(e,ei){
        for(var i=1;i<e.pts.length-1;i++){
          var p=e.pts[i],f=new THREE.Vector3();
          f.add(e.pts[i-1].clone().sub(p).multiplyScalar(K));f.add(e.pts[i+1].clone().sub(p).multiplyScalar(K)); // spring
          edges.forEach(function(o,oi){var c=C[ei][oi];if(c<.45)return;var q=o.pts[Math.min(o.pts.length-1,i)];var d=q.clone().sub(p),dist=Math.max(2,d.length());f.add(d.multiplyScalar(c/dist));});
          p.addScaledVector(f,step);
        }
      });
    }
    edges.forEach(function(e){
      var p=e.l.geometry.getAttribute("position");
      e.pts.forEach(function(pt,i){p.setXYZ(i,pt.x,pt.y,pt.z);});
      p.needsUpdate=true;if(e.l.material.type==="LineDashedMaterial")e.l.computeLineDistances();
    });
  }
  function e9BundleRestore(){
    callsArcs.forEach(function(rec){rec.lines.forEach(function(l){
      if(!l.__origPos)return;var p=l.geometry.getAttribute("position");p.array.set(l.__origPos);p.needsUpdate=true;delete l.__origPos;
      if(l.material.type==="LineDashedMaterial")l.computeLineDistances();
    });});
  }
  function e9AllEdges(on){
    window.AK_ALL_EDGES.on=on;
    var btn=document.getElementById("all-edges-btn");if(btn)btn.classList.toggle("active",on);
    if(on){
      updateCallsVisibility();
      e9Bundle();
      e7Chip("alledges","ALL PROVEN EDGES \u2014 bundled for legibility. Bundle paths are routing, not geometry. Absence of an edge is not proof of no relationship.",true);
    }else{
      e9BundleRestore();
      updateCallsVisibility();
      e7ChipHide("alledges");
    }
    e9SeamAmbient();
  }
  (function(){
    var host=$("projection");if(!host)return;
    var btn=document.createElement("button");btn.id="all-edges-btn";btn.type="button";btn.textContent="ALL EDGES";
    btn.style.cssText="background:transparent;border:1px solid rgba(217,175,85,.4);color:rgba(211,194,179,.75);font-size:10px;letter-spacing:.06em;padding:4px 10px;border-radius:999px;cursor:pointer;font-family:var(--ak-font-mono)";
    btn.addEventListener("click",function(){e9AllEdges(!window.AK_ALL_EDGES.on);});
    host.appendChild(btn);
  })();
  e9BuildSeams();
  // ===== E6 — CENSUS BASELINE + STANDING INVARIANT SUITE =====
  // Population-aware census: expectations come from the validated pack, never a fixture tuple.
  window.AK_CENSUS_BASELINE={source:"stamped-render-pack",l1:{tiles:(PACK.files||[]).length,starsPlaced:(PACK.data||[]).length},populations:{fileBodies:(PACK.files||[]).length,fileFrames:(PACK.files||[]).length,fileOrnaments:(PACK.files||[]).length,callEdges:(PACK.callsEdges||[]).length,dataRays:(PACK.dataEdges||[]).length}};
  function e6Census(){
    var arcStrands=0;callsArcs.forEach(function(r){arcStrands+=r.lines.length;});
    var selfRings=0;(PACK.files||[]).forEach(function(n){if(n._callsRing)selfRings++;});
    var notches=callsPickObjs.filter(function(o){return o.type==="Mesh"&&o.geometry===bracketGeo;}).length;
    var perf=window.__AKASHA_RENDER_PERF_DIAGNOSTICS__||{};
    return {tiles:fileMeshes.length,voidCells:voidCellCount,starsPlaced:starMeshes.length,arcStrands:arcStrands,selfRings:selfRings,bracketNotches:notches,seams:E9.seams?E9.seams.length:0,gapMarkersPlaced:(window.__AK_ABST_CENSUS||{}).placed||0,friezeLabels:E8.labelPicks.length,acceptedFileFrames:(PACK.files||[]).filter(function(n){return !!n._frame;}).length,acceptedFileOrnaments:fileOrnaments.length,visibleFileOrnaments:perf.renderedFileOrnaments||0,culledFileOrnaments:perf.culledFileOrnaments||0,acceptedCallEdges:callsRenderedRows,visibleCallEdges:callsG&&callsG.visible?callsRenderedRows:0,acceptedDataRays:(PACK.dataEdges||[]).length,visibleDataRays:dataRayLines.length};
  }
  function e6CensusCheck(){
    var actual=e6Census(),base=window.AK_CENSUS_BASELINE&&window.AK_CENSUS_BASELINE.l1,fails=[];
    if(!base)return {pass:false,fails:["population baseline missing"],actual:actual};
    Object.keys(base).forEach(function(k){if(actual[k]!==base[k]){fails.push(k+" expected "+base[k]+" got "+actual[k]);console.error("[census] "+k+" expected "+base[k]+" got "+actual[k]);}});
    if(actual.acceptedFileOrnaments!==actual.visibleFileOrnaments+actual.culledFileOrnaments)fails.push("ornament population does not partition accepted=visible+culled");
    return {pass:!fails.length,fails:fails,actual:actual};
  }
  function e6BundleHash(){var h=0;callsArcs.forEach(function(rec){rec.lines.forEach(function(l){var p=l.geometry.getAttribute("position");for(var i=0;i<p.count;i+=6){h=(h*31+Math.round(p.getX(i)*10)+Math.round(p.getY(i)*10)*7)>>>0;}});});return h;}
  window.AK_INVARIANTS={
    last:null,
    run:function(){
      var R={},pass=true;
      function chk(name,ok,detail){R[name]={pass:!!ok,detail:detail};if(!ok){pass=false;console.error("[invariant] "+name+" FAILED: "+detail);}}
      // a. honesty gate
      chk("gate",PACK.gate&&PACK.gate.requiredBanner==="PARTIAL EXTRACTION"&&PACK.gate.canPresentAsCompleteGraph===false&&/partial/i.test(document.body.textContent),"banner='"+(PACK.gate&&PACK.gate.requiredBanner)+"', partial copy in DOM="+/partial/i.test(document.body.textContent));
      // b. channel split across populations
      var missing=0;
      (PACK.files||[]).forEach(function(n){if(!n.evidenceState||n.importanceState==null)missing++;});
      (PACK.callsEdges||[]).forEach(function(r){if(!r.evidenceState||r.importanceState==null)missing++;});
      (PACK.edges||[]).forEach(function(r){if(!r.evidenceState||r.importanceState==null)missing++;});
      (PACK.symbols||[]).forEach(function(s){if(!s.evidenceState||s.importanceState==null)missing++;});
      chk("channelSplit",missing===0,missing+" items missing evidenceState/importanceState");
      // c. single representation
      var dup=0,l2ok=true;
      (PACK.files||[]).forEach(function(n){if(n._m&&n._spinOverlay&&n._m.material===n._spinOverlay.material)dup++;if(n._m&&n._ornament&&n._m.material===n._ornament.material)dup++;});
      E9.l2.forEach(function(fid){var n=fileById[fid];if(!n)return;var orn=n._ornament?n._ornament.material.opacity:0;var t=0,c=0;var g=E9.groups[fid];if(g)g.g.traverse(function(o){if(o.userData&&o.userData.type==="symbol"){t+=o.material.opacity;c++;}});if(c&&orn>.8&&(t/c)>.8)l2ok=false;});
      chk("singleRepresentation",dup===0&&l2ok,dup+" shared-material layer pairs; L2 double-presence="+!l2ok);
      // d. four darknesses
      // Every data object is drawn as a star; a fully lit data layer has no dark stars, and that is valid.
      var darkStars=(PACK.data||[]).filter(function(d){return d.dark_star_state!=="lit_accepted_bridge";}).length;
      var starsUndrawn=(PACK.data||[]).filter(function(d){return !starById[d.id];}).length;
      var cen=window.__AK_ABST_CENSUS||{computed:0,placed:0,skipped:0};
      chk("fourDarknesses",voidCellCount>0&&starsUndrawn===0&&cen.placed===cen.computed-cen.skipped&&!!$("coverage-banner"),"voids="+voidCellCount+" darkStars="+darkStars+" starsUndrawn="+starsUndrawn+" markers "+cen.placed+"/"+(cen.computed-cen.skipped)+" covBanner="+!!$("coverage-banner"));
      // e. census vs pinned baseline (L1 populations; skipped while folded to L0)
      var cc=(window.__E8&&window.__E8.level===0)?{pass:true,fails:[]}:e6CensusCheck();
      chk("census",cc.pass,cc.fails.join("; ")||"matches baseline");
      // f. determinism: bundle hash stable across 2 recomputes when ALL EDGES is on
      if(window.AK_ALL_EDGES.on){var h1=e6BundleHash();e9BundleRestore();e9Bundle();var h2=e6BundleHash();chk("determinism",h1===h2,"bundle hash "+h1+" vs "+h2);}
      else chk("determinism",true,"static grep in regen; bundle recompute check runs when ALL EDGES is on");
      // g. grep gates (static — enforced by the pack regen script)
      chk("grepGates",true,"static — regen script hard-fails on tier strings outside the constant, old PR2 vocabulary, Math.random");
      // h. floors: no population at effective zero in the current mode
      var floors={};
      floors.tile=(PACK.files[0]&&PACK.files[0]._m)?+PACK.files[0]._m.material.opacity.toFixed(2):null;
      floors.star=(function(){var v=null;starMeshes.forEach(function(s){if(v===null&&s.visible)v=+s.material.opacity.toFixed(2);});return v;})();
      floors.arc=callsArcs.length?+callsArcs[0].lines[0].material.opacity.toFixed(2):null;
      floors.seam=E9.seams&&E9.seams.length?+E9.seams[0].line.material.opacity.toFixed(2):null;
      floors.marker=gapMarkerG.children.length?+gapMarkerG.children[0].material.opacity.toFixed(2):null;
      floors.voidMat=voidMeshes.length?+voidMeshes[0].material.opacity.toFixed(2):null;
      var zero=Object.keys(floors).filter(function(k){return floors[k]===0;});
      chk("floors",zero.length===0,JSON.stringify(floors));
      this.last={pass:pass,checks:R,at:new Date().toISOString()};
      try{window.dispatchEvent(new CustomEvent("akasha:invariants",{detail:this.last}));}catch(e){} // the shell shows failures in the header
      var badge=$("dev-invariants");
      if(!badge&&$("dev-hud")){badge=document.createElement("div");badge.id="dev-invariants";badge.style.cssText="margin-top:6px;font-family:var(--ak-font-mono);font-size:10px";$("dev-hud").appendChild(badge);}
      if(badge)badge.innerHTML='INVARIANTS: <b style="color:'+(pass?"#7fbf8a":"#e06060")+'">'+(pass?"ALL GREEN":"FAILURES — see console")+'</b> ('+Object.keys(R).length+' checks)';
      return this.last;
    }
  };
  function inspectSymbolEdge(e){
    var a=symbolById[e.fromSymbolId]||{},b=symbolById[e.toSymbolId]||{};
    selectedId=e.id;selectedKind="symbol_edge";
    $("p-name").textContent=(a.name||"?")+" \u2192 "+(b.name||"?");
    $("p-kind").textContent="SYMBOL "+String(e.relation||"calls").toUpperCase();
    setPanelChips("STATIC \u00b7 "+String(e.tier||"").toUpperCase(),"");
    if($("p-conn"))$("p-conn").innerHTML="";
    $("p-ext").textContent="calls: "+(e.callCount||0);$("p-scip").textContent="relation: "+(e.relation||"calls");
    $("p-neighbors").innerHTML="<li>"+escHtml(e.tier||"")+" "+tierSwatchHtml(AK_TIER_MATERIALS.classFor(e.tier))+"</li>";
    if($("p-conn-note"))$("p-conn-note").innerHTML='<div style="color:rgba(211,194,179,.6)">Proven symbol-grain call evidence; not runtime proof.</div>';
    $("panel").classList.add("show");
  }
  function inspectModuleEdge(e){
    var a=fileById[e.sourceId]||{},b=fileById[e.targetId]||{};
    selectedId=e.id;selectedKind="module_edge";
    $("p-name").textContent=(a.ref||e.sourceId)+" \u2192 "+(b.ref||e.targetId);
    $("p-kind").textContent="IMPORT SEAM \u00b7 "+String(e.import_kind||"static").toUpperCase();
    setPanelChips("MODULE EDGE",String(e.tier||"").toUpperCase());
    if($("p-conn"))$("p-conn").innerHTML="";
    $("p-ext").textContent="import kind: "+(e.import_kind||"static");$("p-scip").textContent="substrate layer \u2014 imports never elevate";
    $("p-neighbors").innerHTML="<li>"+escHtml(e.tier||"")+" "+tierSwatchHtml(AK_TIER_MATERIALS.classFor(e.tier))+"</li>";
    $("p-note").textContent=e.claim_safety_note||"Static import evidence; not runtime proof.";
    $("panel").classList.add("show");
  }
  function e9SymbolNeighborhood(s){
    // symbol-grain neighborhood inside L2: connected tesserae stay, the rest recede — edge rows only
    var members={};members[s.id]=1;
    (symEdgesBySymbol[s.id]||[]).forEach(function(e){members[e.fromSymbolId]=1;members[e.toSymbolId]=1;});
    E9.l2.forEach(function(fid){(symbolsByFile[fid]||[]).forEach(function(x){if(x._tessera)x._tessera.material.opacity=members[x.id]?1:.22;});});
    inspectSymbol(s);
    e7Chip("symnbhd","SYMBOL NEIGHBORHOOD: "+escHtml(s.name)+" \u2014 proven symbol edges only.",false,7000);
  }

  // (fade up in place, already formed). Interrupt fast-completes <=400ms. Reduced motion skips entirely.
  AKASHA_MOTION_V1.assembly={enabled:true,speed:1,mode:"once"};

  var ASM={running:false,played:false,state:"play",t0:0,dur:18,fast:false,fastFrom:0,fastStart:0,fastRate:1,rayItems:[],starArr:{},gapBases:[],covBases:[],gridMat:null,gridBase:0,bgBase:0,rayG:null,beatDone:false};
  function asmClamp(v){return v<0?0:v>1?1:v;}
  function asmEase(u){return 1-Math.pow(1-u,3);}
  function asmNow(){return performance.now()*.001;}
  function assemblyStart(){
    if(ASM.running)return;if(!(AKASHA_MOTION_V1.assembly.enabled&&motionActive()))return;
    ASM.running=true;ASM.state="play";ASM.t0=asmNow();ASM.fast=false;ASM.beatDone=false;
    (PACK.files||[]).forEach(function(n){["_m","_frame","_ornament","_spinOverlay"].forEach(function(k){var m=n[k];if(!m)return;m.__asmSharedMat=m.material;var c=m.material.clone();c.transparent=true;m.material=c;});n._asmStep=null;});
    ASM.gridMat=(gridG.children[0]&&gridG.children[0].material)||null;ASM.gridBase=ASM.gridMat?ASM.gridMat.opacity:0;
    ASM.bgBase=backgroundPlane?backgroundPlane.material.opacity:0;
    ASM.gapBases=gapMarkers.map(function(o){return {obj:o,base:o.material.opacity};});
    ASM.covBases=coverageObjs.filter(function(o){return o.material&&o.material.opacity!=null;}).map(function(o){return {obj:o,base:o.material.opacity};});
    // deterministic accepted-ray order: sort by ray id. Each draws IN ITS PR3 MATERIAL.
    var rows=(PACK.dataEdges||[]).filter(function(r){return !!rayMaterial(r);}).sort(function(a,b){return String(a.id).localeCompare(String(b.id));});
    ASM.rayG=new THREE.Group();sys.add(ASM.rayG);ASM.rayItems=[];ASM.starArr={};
    var M=Math.max(1,rows.length);
    rows.forEach(function(r,ri){
      var a=meshById[r.sourceId],b=starById[r.targetDataId];if(!a||!b)return;
      var s0=toGroupLocal(ASM.rayG,worldPointFor(a)),e0=toGroupLocal(ASM.rayG,worldPointFor(b)),pts=[];
      for(var k=0;k<=32;k++)pts.push(new THREE.Vector3().lerpVectors(s0,e0,k/32));
      var geo=new THREE.BufferGeometry().setFromPoints(pts),mat=rayMaterial(r);if(!mat){if(geo.dispose)geo.dispose();return;}var line=new THREE.Line(geo,mat);
      if(mat.type==="LineDashedMaterial")line.computeLineDistances();
      geo.setDrawRange(0,0);line.visible=false;line.raycast=function(){};ASM.rayG.add(line);
      var start=10+(ri/M)*4.0,dur=.8,it={line:line,start:start,dur:dur,baseOp:mat.opacity};ASM.rayItems.push(it);
      var arrT=start+dur,sa=ASM.starArr[r.targetDataId]||(ASM.starArr[r.targetDataId]={first:1e9,times:[]});sa.first=Math.min(sa.first,arrT);sa.times.push(arrT);
    });
    // E3: arcs are PROVEN persistent objects — assembly modulates drawRange on the SAME lines
    // (single representation; loop reuses, never re-creates). Draw-in during phase 3, edge_id order.
    ASM.arcItems=[];var AM=Math.max(1,callsArcs.length);
    callsArcs.forEach(function(rec,ai){
      var start=10+(ai/AM)*4.0;
      rec.lines.forEach(function(line){
        var count=line.geometry.getAttribute("position").count;
        line.geometry.setDrawRange(0,0);
        ASM.arcItems.push({line:line,start:start,dur:.8,count:count,baseOp:line.material.opacity});
      });
    });
    assemblyFrame(0);
  }
  function etchTex(n,prog){
    var p=n.ornamentParams||{},rings=Math.min(6,p.rings||0),spokes=Math.min(18,p.spokes||0),petals=Math.min(16,p.petals||0);
    if(!n._asmCanvas){n._asmCanvas=document.createElement("canvas");n._asmCanvas.width=n._asmCanvas.height=256;n._asmTex=new THREE.CanvasTexture(n._asmCanvas);n._asmTex.anisotropy=renderer.capabilities.getMaxAnisotropy();}
    var x=n._asmCanvas.getContext("2d"),cx=128,cy=128,maxR=118;x.clearRect(0,0,256,256);
    var ringsP=asmClamp(prog/.45),spokesP=asmClamp((prog-.45)/.3),petalsP=asmClamp((prog-.75)/.25),sweep=ringsP*6.283;
    x.strokeStyle="rgba(217,175,85,.95)";x.lineWidth=3;x.beginPath();x.arc(cx,cy,maxR,-Math.PI/2,-Math.PI/2+sweep);x.stroke();
    x.strokeStyle="rgba(156,115,39,.85)";x.lineWidth=1.4;for(var i=0;i<Math.max(1,rings);i++){var rr=30+i*18;if(rr<maxR){x.beginPath();x.arc(cx,cy,rr,-Math.PI/2,-Math.PI/2+sweep);x.stroke();}}
    if(spokesP>0){x.strokeStyle="rgba(156,115,39,.8)";x.lineWidth=1.2;for(var s=0;s<Math.max(1,spokes);s++){var a=s/Math.max(1,spokes)*6.283,len=10+(maxR-10)*spokesP;x.beginPath();x.moveTo(cx+Math.cos(a)*10,cy+Math.sin(a)*10);x.lineTo(cx+Math.cos(a)*len,cy+Math.sin(a)*len);x.stroke();}}
    if(petalsP>0){x.strokeStyle="rgba(217,175,85,.92)";x.lineWidth=1.6;var pc=Math.max(3,petals);for(var pet=0;pet<pc;pet++){var pa=pet/pc*6.283;x.save();x.translate(cx,cy);x.rotate(pa);x.scale(petalsP,petalsP);x.beginPath();x.moveTo(0,20);x.quadraticCurveTo(20,50,0,Math.min(98,maxR-10));x.quadraticCurveTo(-20,50,0,20);x.stroke();x.restore();}
      if(petalsP>=.9){var fa=(petalsP-.9)/.1;x.globalAlpha=fa;x.fillStyle="#f4d98a";x.beginPath();x.arc(cx,cy,6,0,6.283);x.fill();for(var boss=0;boss<4;boss++){var ba=boss*Math.PI/2;x.beginPath();x.arc(cx+Math.cos(ba)*maxR,cy+Math.sin(ba)*maxR,3.5,0,6.283);x.fill();}x.beginPath();x.moveTo(cx,cy-maxR-2);x.lineTo(cx-8,cy-maxR+15);x.lineTo(cx+8,cy-maxR+15);x.closePath();x.fill();x.strokeStyle="#fff6dd";x.lineWidth=1.4;x.stroke();x.globalAlpha=1;}}
    n._asmTex.needsUpdate=true;return n._asmTex;
  }
  function assemblyFrame(t,g){
    g=g==null?1:g;
    scene.fog.density=.0011+(.0018-.0011)*(1-asmClamp(t/ASM.dur));
    var f0=asmClamp(t/2);
    if(ASM.gridMat)ASM.gridMat.opacity=ASM.gridBase*f0*g;
    if(backgroundPlane)backgroundPlane.material.opacity=ASM.bgBase*f0*g;
    var N=(PACK.files||[]).length||1;
    (PACK.files||[]).forEach(function(n,i){
      var start=2+i*(4.8/N),rp=asmClamp((t-start)/1.2),z=n.z||0,dz=(1-asmEase(rp))*-30,op=asmClamp(rp*3)*g;
      if(n._m&&n._m.__asmSharedMat){n._m.position.z=z+dz;n._m.material.opacity=(n._m.__asmSharedMat.opacity!=null?n._m.__asmSharedMat.opacity:1)*op;}
      if(n._frame&&n._frame.__asmSharedMat){n._frame.position.z=z+.05+dz;n._frame.material.opacity=n._frame.__asmSharedMat.opacity*op;}
      var es=start+1.6,ep=asmClamp((t-es)/2.2);
      if(n._ornament&&n._ornament.__asmSharedMat){
        n._ornament.position.z=z+.08+dz;
        n._ornament.material.opacity=n._ornament.__asmSharedMat.opacity*asmClamp(ep*4)*g;
        var step=Math.min(12,Math.floor(ep*12));
        if(ep>0&&ep<1){if(n._asmStep!==step){n._asmStep=step;n._ornament.material.map=etchTex(n,step/12);}}
        else if(ep>=1&&n._asmStep!==12){n._asmStep=12;n._ornament.material.map=n._ornament.__asmSharedMat.map;}
        else if(ep<=0&&n._asmStep!==0){n._asmStep=0;n._ornament.material.map=etchTex(n,0);}
      }
      if(n._spinOverlay&&n._spinOverlay.__asmSharedMat){n._spinOverlay.position.z=z+.18+dz;n._spinOverlay.material.opacity=n._spinOverlay.__asmSharedMat.opacity*asmClamp((t-(es+2.2))/.4)*g;}
      if(n._callsRing)n._callsRing.position.z=z+.10+dz;
    });
    var rayFade=t>15?1-asmClamp((t-15)/2):1; // scaffolding dissolves; boot state has rays hidden until selection
    ASM.rayItems.forEach(function(it){
      var rp=asmClamp((t-it.start)/it.dur);
      it.line.visible=rp>0&&rayFade>0&&g>0;
      it.line.geometry.setDrawRange(0,Math.max(0,Math.floor(rp*32)+(rp>0?1:0)));
      it.line.material.opacity=it.baseOp*rayFade*g;
    });
    (ASM.arcItems||[]).forEach(function(it){ // arcs persist: no fade-out, they ARE the boot state
      var ap=asmClamp((t-it.start)/it.dur);
      it.line.geometry.setDrawRange(0,Math.max(0,Math.floor(ap*it.count)+(ap>0?1:0)));
      it.line.material.opacity=it.baseOp*g;
    });
    motionStars.forEach(function(s){
      var n=dataById[s.objectId];if(!n)return;
      var dark=n.dark_star_state!=="lit_accepted_bridge",f;
      if(dark){f=asmClamp((t-15)/2);} // REVEALED: fade up in place, already formed. Never built.
      else{
        f=.25*asmClamp((t-6)/2); // dim presence while files etch
        var arr=ASM.starArr[n.id];
        if(arr&&arr.first<1e9&&t>=arr.first){var cnt=0;for(var q=0;q<arr.times.length;q++)if(arr.times[q]<=t)cnt++;f=Math.max(f,Math.min(1,.55+.15*cnt)*asmClamp((t-arr.first)/.5));}
        f=Math.max(f,asmClamp((t-14.6)/.6)); // full by phase 4 regardless
      }
      if(s.star)s.star.material.opacity=s.baseStarOpacity*f*g;
      if(s.glow)s.glow.material.opacity=s.baseGlowOpacity*f*g;
      if(s.tether)s.tether.material.opacity=s.baseTetherOpacity*f*g;
    });
    var rev=asmClamp((t-15.5)/1.5),pulse=1-.25*Math.sin(asmClamp((t-15.5)/2.5)*Math.PI); // one slow dark pulse
    ASM.gapBases.forEach(function(gb){gb.obj.material.opacity=gb.base*rev*pulse*g;});
    ASM.covBases.forEach(function(cb){cb.obj.material.opacity=cb.base*asmClamp((t-15.8)/1.8)*g;});
    if(t>=16.8&&!ASM.beatDone){ASM.beatDone=true;var b=$("banner");if(b){b.classList.add("asm-beat");setTimeout(function(){b.classList.remove("asm-beat");},1400);}}
  }
  function assemblyFinish(){
    if(!ASM.running)return;ASM.running=false;ASM.played=true;
    if(window.AK_INVARIANTS)setTimeout(function(){AK_INVARIANTS.run();},250); // boot invariant run, after the world settles
    (PACK.files||[]).forEach(function(n){
      ["_m","_frame","_ornament","_spinOverlay"].forEach(function(k){var m=n[k];if(m&&m.__asmSharedMat){if(m.material&&m.material!==m.__asmSharedMat)m.material.dispose();m.material=m.__asmSharedMat;delete m.__asmSharedMat;}});
      if(n._asmTex){n._asmTex.dispose();n._asmTex=null;n._asmCanvas=null;}n._asmStep=null;
      var z=n.z||0;if(n._m)n._m.position.z=z;if(n._frame)n._frame.position.z=z+.05;if(n._ornament)n._ornament.position.z=z+.08;if(n._callsRing)n._callsRing.position.z=z+.10;if(n._spinOverlay)n._spinOverlay.position.z=z+.18;
    });
    (ASM.arcItems||[]).forEach(function(it){it.line.geometry.setDrawRange(0,Infinity);it.line.material.opacity=it.baseOp;});ASM.arcItems=[];
    if(ASM.rayG){sys.remove(ASM.rayG);ASM.rayG.children.forEach(function(c){if(c.geometry)c.geometry.dispose();if(c.material)c.material.dispose();});ASM.rayG=null;}
    if(ASM.gridMat)ASM.gridMat.opacity=ASM.gridBase;
    if(backgroundPlane)backgroundPlane.material.opacity=ASM.bgBase;
    motionStars.forEach(function(s){if(s.star)s.star.material.opacity=s.baseStarOpacity;if(s.glow)s.glow.material.opacity=s.baseGlowOpacity;if(s.tether)s.tether.material.opacity=s.baseTetherOpacity;});
    ASM.gapBases.forEach(function(gb){gb.obj.material.opacity=gb.base;});
    ASM.covBases.forEach(function(cb){cb.obj.material.opacity=cb.base;});
    scene.fog.density=.0011;
    var b=$("banner");if(b)b.classList.remove("asm-beat");
  }
  function assemblyInterrupt(instant){
    if(!ASM.running)return;
    if(instant){assemblyFinish();return;}
    if(ASM.fast)return;
    var sp=AKASHA_MOTION_V1.assembly.speed||1,cur=ASM.state==="play"?Math.min(ASM.dur,(asmNow()-ASM.t0)*sp):ASM.dur;
    ASM.fast=true;ASM.fastFrom=cur;ASM.fastStart=asmNow();ASM.fastRate=Math.max(1,(ASM.dur-cur)/.4);ASM.state="play";AKASHA_MOTION_V1.assembly.mode="once";
  }
  function assemblyRestart(){if(ASM.running)return;ASM.played=false;assemblyStart();}
  function assemblyUpdate(){
    if(!ASM.running)return;
    if(!motionActive()){assemblyFinish();return;} // never hold a half-built frame under reduced motion
    var now=asmNow(),sp=AKASHA_MOTION_V1.assembly.speed||1,t;
    if(ASM.state==="hold"){if(AKASHA_MOTION_V1.assembly.mode!=="loop"){assemblyFinish();return;}assemblyFrame(ASM.dur);if(now-ASM.holdStart>4){ASM.state="dissolve";ASM.disStart=now;}return;}
    if(ASM.state==="dissolve"){var dp=asmClamp((now-ASM.disStart)/1.5);assemblyFrame(ASM.dur,1-dp);scene.fog.density=.0011+.0016*dp;if(dp>=1){ASM.t0=now;ASM.state="play";ASM.fast=false;}return;}
    t=ASM.fast?ASM.fastFrom+(now-ASM.fastStart)*ASM.fastRate:(now-ASM.t0)*sp;
    if(t>=ASM.dur){if(AKASHA_MOTION_V1.assembly.mode==="loop"&&!ASM.fast){ASM.state="hold";ASM.holdStart=now;assemblyFrame(ASM.dur);return;}assemblyFinish();return;}
    assemblyFrame(t);
  }
  window.__asmInterrupt=assemblyInterrupt;
  var assemblyPositionMotionRunning=false;
  function syncAssemblyPositionMotion(){
    var running=!!ASM.running;
    if(running&&!assemblyPositionMotionRunning)beginPositionMotion("assembly");
    if(!running&&assemblyPositionMotionRunning)endPositionMotion("assembly");
    endPositionMotion("boot-assembly-pending");
    assemblyPositionMotionRunning=running;
  }
  renderer.domElement.addEventListener("pointerdown",function(){assemblyInterrupt();});
  (function(){var pm=$("projection-mode");if(pm)pm.addEventListener("change",function(){assemblyInterrupt();});[].forEach.call(document.querySelectorAll("#views button"),function(b){b.addEventListener("click",function(){assemblyInterrupt();});});})();
  assemblyStart();
  syncAssemblyPositionMotion();
  syncScaleAssemblyBridge(true);
  // live-ui bridge: selection read-out + citation deep-link + cited-node marks
  var akCiteG=new THREE.Group();floor.add(akCiteG);
  // V1 operations are transient named sets. They decorate stable file IDs only; topology, proof tier,
  // selection, and the render pack remain untouched. Distinct stroke grammars keep roles non-color-only.
  var akPlanG=new THREE.Group(),akPlanTextures={},akActivePlan=null;akPlanG.name="ak-operation-plan-overlay";floor.add(akPlanG);
  function akPlanTex(role){
    if(akPlanTextures[role])return akPlanTextures[role];
    var c=document.createElement("canvas"),x;c.width=c.height=96;x=c.getContext("2d");x.translate(48,48);x.strokeStyle=role==="UNKNOWN"?"#e08c5a":role==="ALREADY_COMPLIANT"?"#a9c9a2":"#f4d98a";x.lineWidth=role==="MUST_CHANGE"?7:4;x.lineCap="round";
    if(role==="DO_NOT_TOUCH"){x.setLineDash([8,6]);x.beginPath();x.arc(0,0,35,0,Math.PI*2);x.stroke();}
    else if(role==="UNKNOWN"){for(var i=0;i<8;i++){var a=i*Math.PI/4;x.beginPath();x.arc(0,0,35,a+.08,a+.45);x.stroke();}}
    else if(role==="ALREADY_COMPLIANT"){x.setLineDash([2,7]);x.beginPath();x.arc(0,0,34,0,Math.PI*2);x.stroke();}
    else{x.beginPath();x.arc(0,0,35,0,Math.PI*2);x.stroke();x.lineWidth=2;x.beginPath();x.arc(0,0,27,0,Math.PI*2);x.stroke();}
    var t=new THREE.CanvasTexture(c);akPlanTextures[role]=t;return t;
  }
  function akClearPlan(){while(akPlanG.children.length){var c=akPlanG.children.pop();if(c.material)c.material.dispose();}akActivePlan=null;invalidateRender("operation-plan-clear");}
  function akSyncPlan(){akPlanG.children.forEach(function(sp){var id=sp.userData&&sp.userData.fileId,p=submittedBodyPositions[String(id)]||getPosition(id);if(p)sp.position.set(p.x,p.y,p.z+.52);});}
  function akSetPlan(projection){
    akClearPlan();var roles=projection&&projection.roles||{},requested=0,matched=[],unmatched=[],resolvedFileRoles=[],evidenceById={};
    (projection&&projection.candidateEvidence||[]).forEach(function(row){if(row&&row.nodeId)evidenceById[String(row.nodeId)]=row;});
    function resolve(id){var f=fileById[id],e=evidenceById[String(id)];if(!f&&e&&e.path)f=akFindFile(e.path);return {file:f,evidence:e};}
    ["MUST_CHANGE","DO_NOT_TOUCH","UNKNOWN","ALREADY_COMPLIANT"].forEach(function(role){Array.from(new Set(roles[role]||[])).forEach(function(id){requested++;var found=resolve(id),f=found.file;if(!f){unmatched.push(id);return;}matched.push(id);resolvedFileRoles.push({fileId:f.id,sourceId:id,role:role,path:found.evidence&&found.evidence.path||f.ref});var scale=role==="MUST_CHANGE"?13.2:role==="DO_NOT_TOUCH"?14.5:role==="UNKNOWN"?15.8:12;var sp=new THREE.Sprite(new THREE.SpriteMaterial({map:akPlanTex(role),transparent:true,opacity:role==="ALREADY_COMPLIANT"?.68:.92,depthTest:true,depthWrite:false})),p=getPosition(f.id);sp.name="ak-plan-role-"+role.toLowerCase();sp.userData={type:"operation_plan_role",role:role,fileId:f.id,sourceId:id};sp.position.set(p.x,p.y,p.z+.52);sp.scale.set(scale,scale,1);sp.renderOrder=4;akPlanG.add(sp);});});
    akActivePlan=projection;invalidateRender("operation-plan-set");return {schemaVersion:"akasha.ui_plan_projection_reconciliation.v1",projectedIdsRequested:requested,projectedIdsMatched:matched.length,projectedIdsUnmatched:unmatched.length,matchedIds:Array.from(new Set(matched)),unmatchedIds:Array.from(new Set(unmatched)),resolvedFileRoles:resolvedFileRoles};
  }
  function akRingTex(){
    if(akRingTex._t)return akRingTex._t;
    var c=document.createElement("canvas");c.width=c.height=64;var x=c.getContext("2d");
    x.strokeStyle="rgba(244,217,138,.95)";x.lineWidth=5;x.beginPath();x.arc(32,32,25,0,Math.PI*2);x.stroke();
    x.strokeStyle="rgba(217,175,85,.45)";x.lineWidth=2;x.beginPath();x.arc(32,32,13,0,Math.PI*2);x.stroke();
    var tex=new THREE.CanvasTexture(c);akRingTex._t=tex;return tex;
  }
  function akFindFile(q){
    if(!q)return null;var files=PACK.files||[],i,f;
    for(i=0;i<files.length;i++){f=files[i];if(f.id===q||f.ref===q)return f;}
    for(i=0;i<files.length;i++){f=files[i];if(String(f.ref||"").indexOf(q)>=0||basename(f.ref)===basename(q))return f;}
    return null;
  }
  buildDetail.syncCompleteMs=performance.now()-buildStarted;
  function dataStarAlphaSnapshot(){var rows=motionStars.map(function(s){var n=dataById[s.objectId]||{},starOpacity=s.star&&s.star.material?Number(s.star.material.opacity):0,glowOpacity=s.glow&&s.glow.material?Number(s.glow.material.opacity):0;return {id:s.objectId,name:n.qualified_name||s.objectId,visible:!!(s.star&&s.star.visible),starOpacity:starOpacity,glowOpacity:glowOpacity,starScale:s.star?Number(s.star.scale.x):null,glowScale:s.glow?Number(s.glow.scale.x):null};}),visible=rows.filter(function(r){return r.visible;}),named=rows.filter(function(r){return r.name==="diesel.received_activity"||r.name==="public.language";});return {ownership:window.__AKASHA_DATA_STAR_ALPHA_OWNERSHIP__||null,assemblyTime:scaleAssemblyBridge.lastTime,assemblyActive:scaleAssemblyBridge.active,visibleCount:visible.length,nonzeroVisibleCount:visible.filter(function(r){return r.starOpacity>1e-6||r.glowOpacity>1e-6;}).length,maxStarOpacity:visible.reduce(function(m,r){return Math.max(m,r.starOpacity);},0),maxGlowOpacity:visible.reduce(function(m,r){return Math.max(m,r.glowOpacity);},0),starGlowPairs:motionStars.filter(function(s){return !!s.star&&!!s.glow;}).length,namedRows:named};}
  window.AK_MAP={
    focusFile:function(q){
      var f=akFindFile(q);if(!f)return null;
      var p=getPosition(f.id);
      if(window.__E8&&window.__E8.level===0&&typeof e8ExitL0==="function")e8ExitL0(null,function(){e7FlyTo(p.x,p.y,4,58);inspectFile(f);});
      else{e7FlyTo(p.x,p.y,4,58);inspectFile(f);}
      return f.ref;
    },
    markCited:function(list){
      while(akCiteG.children.length){var c=akCiteG.children.pop();if(c.material)c.material.dispose();}
      (list||[]).forEach(function(q){
        var f=akFindFile(q);if(!f)return;
        var sp=new THREE.Sprite(new THREE.SpriteMaterial({map:akRingTex(),transparent:true,opacity:.9,depthWrite:false}));
        var p=getPosition(f.id);sp.position.set(p.x,p.y,p.z+1.2);sp.scale.set(14,14,1);akCiteG.add(sp);
      });
      return akCiteG.children.length;
    },
    selection:function(){
      if(!selectedId)return null;
      var f=fileById[selectedId],d=dataById[selectedId],s=symbolById[selectedId],district=(selectedKind==="district"&&typeof e8Districts==="function")?e8Districts().filter(function(x){return x.id===selectedId;})[0]:null;
      var related=d?(raysByDataObjectId[d.id]||[]).map(function(r){return r.from_file_ref;}).filter(Boolean):[];
      var sf=s&&fileById[s.fileId||s.file_id||s.sourceId],label=f?f.ref:d?d.qualified_name:s?s.name:district?district.name:String(selectedId);
      return {id:selectedId,kind:selectedKind||"file",label:label,file:f?f.ref:sf?sf.ref:null,line:s&&s.line||null,language:f&&f.language||sf&&sf.language||null,relatedFiles:Array.from(new Set(related)).slice(0,24),memberFiles:district?district.files.map(function(x){return x.ref;}).slice(0,24):[]};
    },
    setView:setView,
    selectFile:function(q){var f=akFindFile(q);if(!f)return null;selectedId=f.id;selectedKind="file";showSelectedThreads(f.id);updateVisibleDataRaysForSelection();inspectFile(f);return f.ref;},
    getPosition:getPosition,
    setLayoutPositions:setLayoutPositions,
    setPlanProjection:akSetPlan,
    clearPlanProjection:akClearPlan,
    activePlanProjection:function(){return akActivePlan;},
    arrangement:function(){return currentArrangement;},
    setArrangement:setArrangement,
    bootSequenceDiagnostics:function(){return {policy:"session_only_compact_boot",initialArrangement:runtimeOptions.initialArrangement||"compact",currentArrangement:currentArrangement,persistence:"none",assembly:{running:!!ASM.running,played:!!ASM.played,durationSeconds:ASM.dur}};},
    positionRows:function(){return (PACK.files||[]).map(function(f){var p=getPosition(f.id);return {id:f.id,file:f.ref,x:p.x,y:p.y,z:p.z};});},
    scaleDiagnostics:function(){var ri=renderer.info||{},rr=ri.render||{},mm=ri.memory||{},times=renderedFrameTimes.slice(-180),avg=times.length?times.reduce(function(a,b){return a+b;},0)/times.length:0,sorted=times.slice().sort(function(a,b){return a-b;}),eligible=qualitySamples.slice(),eligibleAvg=eligible.length?eligible.reduce(function(a,b){return a+b;},0)/eligible.length:0,eligibleSorted=eligible.slice().sort(function(a,b){return a-b;}),gl=renderer.getContext(),dbg=gl.getExtension("WEBGL_debug_renderer_info");return {fileCount:(PACK.files||[]).length,textureCount:generatedTextureCount,textureCachePolicy:"renderer-scoped; disposed on root hot-swap",instancingActive:scaleInstancingActive,rasterRatio:scaleRasterRatio,quality:{mode:qualityMode,rung:qualityRung,lodBias:qualityLodBias,liveResolution:[renderer.domElement.width,renderer.domElement.height],cssResolution:[renderer.domElement.clientWidth,renderer.domElement.clientHeight],idleRenderSkips:idleRenderSkips,windowEligibility:qualityWindowEligibility,lastRenderCause:qualityLastRenderCause,eligibleSampleCount:qualitySamples.length,eligibleAverageMs:eligibleAvg,eligibleP95Ms:eligibleSorted.length?eligibleSorted[Math.floor(eligibleSorted.length*.95)]:0,lastDecisionMetric:qualityLastDecisionMetric,decisionLog:qualityDecisionLog.slice(),lifecycleLog:qualityLifecycleLog.slice()},fps:{average:avg?1000/avg:0,p95FrameMs:sorted.length?sorted[Math.floor(sorted.length*.95)]:0,samples:times.length},rendererInfo:{calls:rr.calls||0,triangles:rr.triangles||0,lines:rr.lines||0,points:rr.points||0,geometries:mm.geometries||0,textures:mm.textures||0},hardware:{vendor:dbg?gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL):gl.getParameter(gl.VENDOR),renderer:dbg?gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL):gl.getParameter(gl.RENDERER),antialias:!!gl.getContextAttributes().antialias,samples:gl.getParameter(gl.SAMPLES)},build:{totalSyncMs:buildDetail.syncCompleteMs,stages:buildStages.slice(),detail:{textureAndMaterialMs:buildDetail.textureAndMaterialMs,geometryAndMeshMs:buildDetail.geometryAndMeshMs},firstRenderSubmissionMs:buildDetail.firstRenderSubmissionMs||null,firstFrameAtMs:buildDetail.firstFrameAtMs||null},atlas:window.__AKASHA_ATLAS_DIAGNOSTICS__||null,assemblyBridge:window.__AKASHA_ASSEMBLY_BRIDGE_DIAGNOSTICS__||null,dataStarAlpha:dataStarAlphaSnapshot(),voidBatch:window.__AKASHA_VOID_BATCH_DIAGNOSTICS__||null,annotationBatch:window.__AKASHA_ANNOTATION_BATCH_DIAGNOSTICS__||null,instanceGroups:scaleInstanceGroups.map(function(g){return {layer:g.layer,tier:g.tier||null,count:g.count||g.items.length,atlas:!!g.atlas,assemblyBridge:!!g.bridge};}),lod:window.__AKASHA_RENDER_PERF_DIAGNOSTICS__||null,projection:window.__AKASHA_PROJECTION_DIAGNOSTICS__||null,projectionInput:(PACK.edges||[]).length?"module-import-topology":"directory-and-data-bridge-fallback; module/import topology unavailable"};},
    motionKeepaliveDiagnostics:function(){var d=Object.assign({},window.__AKASHA_MOTION_KEEPALIVE_DIAGNOSTICS__||{});d.renderedFrames=renderedFrameCount;d.motionFrameUpdates=motionFrameUpdates;d.lastMotionFrameAt=lastMotionFrameAt;d.interactionActive=lastInteractionActive;d.lod=lastLodLevel;d.spinSamples=submittedSpinSamples(3);d.spinSamplesByClass=submittedSpinSamplesByClass();d.submittedSpinSamples=d.spinSamples;d.proxySpinSamples=motionOrnaments.filter(function(s){return s.target&&s.target.visible!==false;}).slice(0,3).map(function(s){return {id:s.objectId,rotation:Number(s.target.rotation.z)};});d.bodyPasses=scaleInstanceGroups.filter(function(g){return g.layer==="body";}).map(function(g){return {tier:g.tier,transparent:!!g.mesh.material.transparent,depthWrite:g.mesh.material.depthWrite!==false,renderOrder:g.mesh.renderOrder};});d.starPassSamples=submittedStarSamples(3);return d;},
    dataStarAlphaDiagnostics:function(){return {ownership:window.__AKASHA_DATA_STAR_ALPHA_OWNERSHIP__||null,assembly:window.__AKASHA_ASSEMBLY_BRIDGE_DIAGNOSTICS__||null,rows:motionStars.map(function(s){return {id:s.objectId,visible:!!(s.star&&s.star.visible),starOpacity:s.star&&s.star.material?Number(s.star.material.opacity):null,glowOpacity:s.glow&&s.glow.material?Number(s.glow.material.opacity):null,starScale:s.star?Number(s.star.scale.x):null,glowScale:s.glow?Number(s.glow.scale.x):null,baseStarOpacity:s.baseStarOpacity,baseGlowOpacity:s.baseGlowOpacity,lodStarOpacity:s.lodStarOpacity,lodGlowOpacity:s.lodGlowOpacity};})};},
    populationDiagnostics:function(){var p=window.__AKASHA_RENDER_PERF_DIAGNOSTICS__||{},c=e6Census();return {accepted:{tiles:fileMeshes.length,callEdges:callsRenderedRows,dataNodes:starMeshes.length,rays:(PACK.dataEdges||[]).length,abstentionMarkers:(window.__AK_ABST_CENSUS||{}).placed||0},visible:{tiles:p.renderedFileBodies||0,callEdges:p.renderedCallEdges||0,dataNodes:p.renderedDataStars||0,rays:p.renderedDataRays||0,abstentionMarkers:(window.__AK_ABST_CENSUS||{}).placed||0},census:c};},
    setCallsVisible:function(on){window.AK_CALLS.show=!!on;window.AK_ALL_EDGES.on=!!on;updateCallsVisibility();return !!callsG.visible;},
    veinDiagnostics:function(){return callsVeins?callsVeins.diagnostics():null;},
    setVeinBudget:function(n){return callsVeins?callsVeins.setBudget(n):null;},
    setVeinsEnabled:function(on){return callsVeins?callsVeins.setEnabled(on):false;},
    setVeinRouteLayerEnabled:function(on){return callsVeins?callsVeins.setRouteLayerEnabled(on):false;},
    qualityTelemetry:qualityTelemetry,
    performanceSnapshot:function(){return{renderedFrames:renderedFrameCount,position:Object.assign({},positionPerformance),tween:arrTween?{progress:arrTween.t,durationMs:arrTween.durationMs}:null,arrangement:currentArrangement,quality:qualityRung,rasterRatio:scaleRasterRatio,flowPreparation:flowPreparationState,flowCacheKey:preparedFlowTargets&&preparedFlowTargets.diagnostics.cacheKey};},
    whenFirstFrame:function(){return firstFramePromise;}
  };
  var veinControlObserver=new MutationObserver(function(){var raw=renderer.domElement.getAttribute("data-ak-vein-command");if(!raw)return;try{var cmd=JSON.parse(raw);if(cmd.action==="select"){var f=fileById[cmd.file]||akFindFile(cmd.file);if(f)inspectFile(f);else console.warn("[calls-veins] verification selection not found",cmd.file);}else if(cmd.action==="deselect"&&callsVeins)callsVeins.select(null);else if(cmd.action==="hover"&&callsVeins){var h=fileById[cmd.file]||akFindFile(cmd.file);callsVeins.hover(h?h.id:null);}else if(cmd.action==="budget"&&callsVeins)callsVeins.setBudget(cmd.value);else if(cmd.action==="arrangement")setArrangement(cmd.value);else if(cmd.action==="enabled"&&callsVeins)callsVeins.setEnabled(cmd.value!==false);}catch(e){console.error("[calls-veins] invalid verification command",e);}renderer.domElement.removeAttribute("data-ak-vein-command");});
  veinControlObserver.observe(renderer.domElement,{attributes:true,attributeFilter:["data-ak-vein-command"]});
  if(queryParam("veinSelect"))setTimeout(function(){var f=akFindFile(queryParam("veinSelect"));if(f)inspectFile(f);},0);
  if(queryParam("veinContrastResetProbe")&&callsVeins)setTimeout(function(){var f=akFindFile(queryParam("veinContrastResetProbe")),before=callsVeins.stateSignature();if(f)callsVeins.select(f.id);var selected=callsVeins.stateSignature();callsVeins.select(null);var after=callsVeins.stateSignature(),proof={file:f&&f.ref||null,idleBytes:before.length,selectedBytes:selected.length,afterBytes:after.length,selectedDiffers:selected!==before,resetByteIdentical:after===before};renderer.domElement.dataset.akSelectionResetProof=JSON.stringify(proof);},0);
  if(queryParam("veinHover"))setTimeout(function(){var f=akFindFile(queryParam("veinHover"));if(f&&callsVeins)callsVeins.hover(f.id);},8000);
  if(queryParam("veinCamera"))setTimeout(function(){setView(queryParam("veinCamera"));},0);
  function loop(){
    if(stopped)return;
    requestAnimationFrame(loop);
    var now=performance.now(),controlsChanged=false;
    if(animTo){animT=Math.min(1,animT+.04);var e=animT<.5?2*animT*animT:1-Math.pow(-2*animT+2,2)/2;camera.position.lerpVectors(animFrom,animTo,e);if(controls)controls.target.lerp(TGT,.1);else{nav.target.copy(TGT);camera.lookAt(nav.target);}if(animT>=1){animTo=null;if(!controls)syncNavFromCamera();}invalidateRender(500);}
    if(controls&&!animTo)controlsChanged=!!controls.update();
    var interactionActive=pointerInteractionActive||controlsChanged||!!animTo||!!arrTween,assemblyRunning=!!(ASM&&ASM.running);
    lastInteractionActive=interactionActive;
    if(assemblyRunning!==qualityAssemblyActive){qualityAssemblyActive=assemblyRunning;resetQualitySampling(assemblyRunning?"assembly":"assembly complete",0);}
    maybeQualityProbe(now,interactionActive,assemblyRunning);
    var probeFrame=!!qualityProbe,veinMotion=!!(callsVeins&&callsVeins.hasMotion()),steadyMotionDue=steadyMotionKeepalive(now,interactionActive),active=probeFrame||renderInvalidated||interactionActive||assemblyRunning||now<renderMotionUntil||steadyMotionDue||veinMotion,motionFrameDue=active&&motionRegistryLayers.length>0,scaleAuxDue=!probeFrame&&active&&(!!arrTween||assemblyRunning||!interactionActive)&&(!scaleInstancingActive||now-lastScaleAuxUpdate>(steadyMotionDue?80:120));
    if(!active){idleRenderSkips++;return;}
    var lifecycleBlocked=!!document.hidden||assemblyRunning||now<qualitySamplingBlockedUntil;
    qualityLastRenderCause=document.hidden?"hidden":assemblyRunning?"assembly":steadyMotionDue&&!interactionActive?"rest_keepalive":interactionActive?"interaction":now<renderMotionUntil?"active_animation":renderInvalidated?"invalidation":"other";
    var qualityFrameEligible=!probeFrame&&!lifecycleBlocked&&(qualityLastRenderCause==="interaction"||qualityLastRenderCause==="active_animation");
    qualityMaintenanceActive=!interactionActive&&!assemblyRunning&&!arrTween;
    psys.rotation.z+=.0002;
    if(!probeFrame&&!arrTween&&now-lastPerfUpdate>180){applyLodAndCulling();lastPerfUpdate=now;}
    if(arrTween)stepArrangementTween(now);
    if(scaleAuxDue){lastScaleAuxUpdate=now;updateCallsSelection();if(typeof e9SeamAmbient==="function")e9SeamAmbient();assemblyUpdate();syncAssemblyPositionMotion();}
    if(motionFrameDue){applyMotion(now*.001);syncScaleInstances(false,true);}else if(scaleAuxDue)syncScaleInstances(false,false);
    syncScaleAssemblyBridge(false);if(!probeFrame)akSyncPlan();if(callsVeins&&veinMotion)callsVeins.tick(now);lastScaleRender=now;
    var renderStarted=performance.now();renderer.render(scene,camera);renderedFrameCount++;
    if(buildDetail.firstFrameAtMs==null){buildDetail.firstRenderSubmissionMs=performance.now()-renderStarted;buildDetail.firstFrameAtMs=performance.now()-buildStarted;firstFrameResolve(buildDetail.firstFrameAtMs);}
    if(lastRenderedAt){var dt=now-lastRenderedAt;if(dt<250){renderedFrameTimes.push(dt);if(renderedFrameTimes.length>360)renderedFrameTimes.shift();}}
    if(probeFrame){qualityWindowEligibility="paused: capacity_probe";qualityEligibleLastRenderedAt=0;sampleQualityProbe(now);}
    else if(qualityFrameEligible){qualityWindowEligibility="eligible";if(qualityEligibleLastRenderedAt){var qualityDt=now-qualityEligibleLastRenderedAt;if(qualityDt<250){qualityLastEligibleAt=now;if(now-qualityLastChange>=QUALITY_POLICY.cooldownMs){qualitySamples.push(qualityDt);if(qualitySamples.length>QUALITY_POLICY.windowSize)qualitySamples.shift();}}}qualityEligibleLastRenderedAt=now;}else{qualityEligibleLastRenderedAt=0;qualityWindowEligibility="paused: "+qualityLastRenderCause;}
    qualityMaintenanceActive=false;lastRenderedAt=now;renderInvalidated=false;updateQualityChip();tuneQuality(now);
  }
  renderer.domElement.addEventListener("pointerdown",function(){pointerInteractionActive=true;invalidateRender(1600);});addEventListener("pointerup",function(){pointerInteractionActive=false;invalidateRender(240);});addEventListener("pointercancel",function(){pointerInteractionActive=false;});renderer.domElement.addEventListener("wheel",function(){invalidateRender(1200);},{passive:true});addEventListener("keydown",function(){invalidateRender(900);});
  var qualityVisibilityHandler=function(){resetQualitySampling(document.hidden?"document hidden":"document visible",document.hidden?0:1000);lastRenderedAt=0;};
  document.addEventListener("visibilitychange",qualityVisibilityHandler);
  firstFramePromise.then(function(){setTimeout(function(){if(!stopped)prepareFlowTargets().catch(function(error){console.warn("[flow] background preparation failed",error.message);});},0);});
  loop();addEventListener("resize",function(){resetQualitySampling("resize",800);lastRenderedAt=0;camera.aspect=innerWidth/innerHeight;camera.updateProjectionMatrix();renderer.setSize(innerWidth,innerHeight,false);invalidateRender(800);updateZoomBounds(true);});
  if(!THREE.OrbitControls)$("hint").textContent="orbit library blocked - use preset buttons to change angle";
  return {dispose:function(){
    stopped=true;
    document.removeEventListener("visibilitychange",qualityVisibilityHandler);
    veinControlObserver.disconnect();
    if(qualityChip&&qualityChip.parentNode)qualityChip.parentNode.removeChild(qualityChip);
    if(callsVeins)callsVeins.dispose();
    scene.traverse(function(o){
      if(o.geometry&&o.geometry.dispose)try{o.geometry.dispose();}catch(e){}
      var mats=o.material?(Array.isArray(o.material)?o.material:[o.material]):[];
      mats.forEach(function(m){if(m.map&&m.map.dispose)try{m.map.dispose();}catch(e){}if(m.dispose)try{m.dispose();}catch(e){}});
    });
    textureCache={};innerTextureCache={};materialCache={};bodyMaterialCache={};starTextureCache={};
    try{renderer.dispose();}catch(e){}
    if(renderer.domElement&&renderer.domElement.parentNode)renderer.domElement.parentNode.removeChild(renderer.domElement);
  }};
}

function akAdaptPack(){
  var P=window.AKASHA_PACK;
  var callParticipation={},abstentionParticipation={};
  (P.callsEdges||[]).forEach(function(r){callParticipation[r.from_file_id]=1;callParticipation[r.to_file_id]=1;});
  (P.callsAbstentions||[]).forEach(function(r){var fileId=r.file_id||r.fileId;if(fileId&&(r.count||0)>0)abstentionParticipation[fileId]=1;});
  var files=P.files.map(function(f){var isolationReason=callParticipation[f.id]?"has_proven_calls":abstentionParticipation[f.id]?"calls_abstained_only":"calls_not_modeled";return {type:"file",id:f.id,ref:f.repo_relative_path,label:f.label,incomingDegree:f.incoming_degree||0,outgoingDegree:f.outgoing_degree||0,importance:f.importance_score||0,x:0,y:0,z:0,layout_role:(f.layout&&f.layout.layout_role)||"repo_evidence_surface",isolation_reason:isolationReason,visual_role_hint:f.visual_role_hint,partial_extraction_warning:f.partial_extraction_warning,claim_safety_note:f.claim_safety_note,inventory_only:!!f.inventory_only};});
  var data=P.data.map(function(d){return {type:"data",id:d.id,qualified_name:d.qualified_name,object_kind:d.object_kind,label:d.label,schema_name:d.schema_name,accepted_ray_count:d.accepted_ray_count,has_accepted_bridge_evidence:d.has_accepted_bridge_evidence,no_bridge_evidence:d.no_bridge_evidence,dark_star_state:d.dark_star_state,not_unused_proof:true,attribute_count:d.attribute_count,claim_safety_note:d.claim_safety_note,x:0,y:0,z:0,importance:d.dark_star_state==="lit_accepted_bridge"?1:.16,placementMode:"anchored-hover",anchorFileIds:[]};});
  var dataEdges=P.rays.map(function(r){return {id:r.ray_id,sourceId:r.from_file_id,targetDataId:r.to_data_object_id,from_file_ref:r.from_file_ref,from_reference_id:r.from_reference_id,to_qualified_name:r.to_qualified_name,bridge_id:r.bridge_id,bridge_kind:r.bridge_kind,operation_kind:r.operation_kind,evidence_tier:r.evidence_tier,evidence_grain:r.evidence_grain,access_layer:r.access_layer,runtime_access_claimed:false,data_lineage_claimed:false,claim_safety_note:r.claim_safety_note};});
  var callsEdges=(P.callsEdges||[]).map(adaptCallsEdgeRow);
  var callsAbstentions=P.callsAbstentions?P.callsAbstentions.slice():null;
  var symbols=(P.symbols||[]).map(function(s){return {render_kind:s.render_kind,id:s.symbol_id,fileId:s.file_id,name:s.name,kind:s.kind,exported:!!s.exported,line:s.line,loc:s.loc||1,inDegree:s.in_degree||0,outDegree:s.out_degree||0,proofTier:s.proof_tier};});
  var symbolEdges=(P.symbolEdges||[]).map(function(e){return {render_kind:e.render_kind,id:e.edge_id,fromSymbolId:e.from_symbol_id,toSymbolId:e.to_symbol_id,callCount:e.call_count||0,tier:e.tier,relation:e.relation||"calls",runtime_access_claimed:e.runtime_access_claimed};});
  var moduleEdgesRows=(P.moduleEdges||[]).map(function(e){return {render_kind:e.render_kind,id:e.edge_id,sourceId:e.from_file_id,targetId:e.to_file_id,kind:"import",import_kind:e.import_kind||"static",tier:e.tier,evidence_tier:e.tier,claim_safety_note:"Static import evidence; not runtime proof."};});
  var districts=(P.districts||[]).map(function(d){return {render_kind:d.render_kind,id:d.district_id,name:d.path_prefix,fileCount:d.file_count||0,incomingCallCount:d.incoming_call_count||0,outgoingCallCount:d.outgoing_call_count||0,internalCallCount:d.internal_call_count||0,abstainedSiteCount:d.abstained_site_count||0,sourceFileIds:(d.source_file_ids||[]).slice()};});
  var coverageLedger=P.coverageLedger||null;
  var attributes=P.attributes.map(function(a){return {render_kind:"data_attribute",parent_data_object_id:a.parent_data_object_id,qualified_name:a.qualified_name,object_kind:a.object_kind,label:a.label,ray_eligible:false,raw_type:a.raw_type,nullable:a.nullable,primary_key:a.primary_key};});
  var lit=data.filter(function(d){return d.has_accepted_bridge_evidence;}).length;
  var summary={file_tile_count:files.length,data_star_count:data.length,data_ray_count:dataEdges.length,module_edge_count:(P.summary&&P.summary.module_edge_count!=null)?P.summary.module_edge_count:moduleEdgesRows.length,symbol_count:P.summary&&P.summary.symbol_count,symbol_edge_count:P.summary&&P.summary.symbol_edge_count,graph_node_count:files.length,graph_edge_count:moduleEdgesRows.length,inventory_only_file_count:0,canPresentAsCompleteGraph:false,requiredBanner:"PARTIAL EXTRACTION",calls_edge_count:(P.summary&&P.summary.calls_edge_count!=null)?P.summary.calls_edge_count:undefined,calls_only_file_count:(P.summary&&P.summary.calls_only_file_count!=null)?P.summary.calls_only_file_count:undefined,source_kind:P.summary&&P.summary.source_kind,stack_tiers:P.summary&&P.summary.stack_tiers,files_inventoried:P.summary&&P.summary.files_inventoried};
  var coverage={bridged_data_objects:lit,dark_star_meaning:"no accepted bridge evidence under partial coverage",canPresentAsCompleteGraph:false};
  return {fallback:false,demo:false,source:"live_render_pack",files:files,edges:moduleEdgesRows,callsEdges:callsEdges,symbols:symbols,symbolEdges:symbolEdges,callsAbstentions:callsAbstentions,coverageLedger:coverageLedger,districts:districts,externals:[],data:data,dataEdges:dataEdges,attributes:attributes,dbInternal:[],securityPrimitives:P.security||[],rpcRays:[],scalabilityPrimitives:P.scalability||[],controlScalabilityFacets:null,credentialPrivilegeFacets:null,dataRayClientProvenance:null,controlCoverageFacets:null,functionPrivilegeFacets:null,reviewCandidates:null,summary:summary,coverage:coverage,absence:{projection_not_source_of_truth:true},gate:{requiredBanner:"PARTIAL EXTRACTION",canPresentAsCompleteGraph:false,forbiddenClaims:["complete graph","runtime lineage","safe-edit graph","security verdict","unused proof"]},scip:null,provenance:{worktree_dirty:false},envelope:{repo_id:(P.summary&&P.summary.repo_id)||"",scan_run_id:(P.summary&&P.summary.scan_run_id)||"",commit_sha:(P.summary&&P.summary.commit_sha)||"",generated_at:(P.summary&&P.summary.generated_at)||"",renderState:"present",canPresentAsCompleteGraph:false}};
}
window.AK_VISUAL_RESTORE={
  render:function(pack,options){
    if(location.protocol==="file:")throw new Error("file protocol is not supported");
    if(!window.THREE||!document.getElementById("cc"))throw new Error("renderer host unavailable");
    window.AKASHA_PACK=pack;window.AK_CALLS={show:false};window.AK_GAPS={showDemo:false};window.AK_COV={showDemo:false};
    var totalStarted=performance.now(),adaptStarted=performance.now(),adapted=akAdaptPack(),adaptMs=performance.now()-adaptStarted,renderStarted=performance.now();renderPack(adapted,null,options||{});window.__AKASHA_RENDER_WRAPPER_TIMING__={adaptMs:adaptMs,renderPackSyncMs:performance.now()-renderStarted,totalSyncMs:performance.now()-totalStarted};return window.AK_MAP;
  },
  dispose:function(){teardownScene();},
  constants:{cellDiagonal:24,cellSide:24/Math.sqrt(2),cameraFov:55,fogDensity:.0011,overviewDistance:420,midDistance:180,closeDistance:70}
};
})();
