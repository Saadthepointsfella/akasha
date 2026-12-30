/* ===== header-compress-v0: two thin rows + details panel ===== */
function akEsc(s){return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}
var AK_TIER_GLYPH={precise:"\u2713",search_based:"~",unavailable:"\u2717"};
var AK_TIER_TIERNAME={precise:"precise",search_based:"search-based",unavailable:"absent"};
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
  if(pack)f.textContent=inv?(n+"/"+inv+" files"):(n+" files");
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
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",akInitHeader);else akInitHeader();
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
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",akInitLayout);else akInitLayout();