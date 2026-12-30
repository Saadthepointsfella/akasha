(function(root,factory){
  var api=factory(root.AkashaFlowLayout);
  if(typeof module==="object"&&module.exports)module.exports=api;
  root.AkashaCallsVeins=api;
})(typeof globalThis!=="undefined"?globalThis:this,function(Flow){
  "use strict";
  var DEFAULTS={cell:12,budget:64,budgetStep:8,searchPadding:10,reuseDiscount:.34,bendPenalty:.035};
  var PROVEN={precise:1,proven_static:1,scip:1,scip_rust:1,scip_python:1,scip_typescript:1};
  var PARTIAL={partial_precise:1,partial:1,scip_rust_partial:1};
  var SYNTAX={syntax:1,python_ast:1,ast:1,typescript_syntax:1};
  var SEARCH={search_based:1,lexical:1};
  var ABSENT={absent:1,unavailable:1,none:1};
  function num(v,d){v=Number(v);return Number.isFinite(v)?v:d;}
  function text(v){return String(v==null?"":v);}
  function edgeId(e){return text(e.edge_id||e.id||[e.from_file_id||e.sourceId,e.to_file_id||e.targetId].join("->"));}
  function sourceId(e){return text(e.from_file_id||e.sourceId||e.source_id);}
  function targetId(e){return text(e.to_file_id||e.targetId||e.target_id);}
  function callCount(e){return Math.max(0,num(e.call_count==null?e.callCount:e.call_count,0));}
  function tierValue(e){return text(e.evidence_tier||e.dominantTier||e.tier||"unknown").toLowerCase();}
  function tierClass(tier,unknown){if(PROVEN[tier])return"proven";if(PARTIAL[tier])return"partial";if(SYNTAX[tier])return"syntax";if(SEARCH[tier])return"search";if(ABSENT[tier])return"absent";if(unknown.indexOf(tier)<0)unknown.push(tier);return"search";}
  function stableHash(s){var h=2166136261;s=text(s);for(var i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619);}return h>>>0;}
  function key(x,y){return x+","+y;}
  function parseKey(k){var p=k.split(",");return{x:+p[0],y:+p[1]};}
  function segmentKey(a,b){var ka=key(a.x,a.y),kb=key(b.x,b.y);return ka<kb?ka+"|"+kb:kb+"|"+ka;}
  function cellFor(row,cell){if(!Flow||typeof Flow.worldToCell!=="function")throw new Error("AkashaFlowLayout.worldToCell is required");var c=Flow.worldToCell(num(row.x,0),num(row.y,0),cell),I=c.q-c.r,J=c.q+c.r;return{fileId:text(row.fileId||row.id),districtId:text(row.districtId||row.district_id||""),q:c.q,r:c.r,I:Math.round(I),J:Math.round(J),cx:Math.round(I*2),cy:Math.round(J*2),x:num(row.x,0),y:num(row.y,0)};}
  function corners(c){return[{x:c.cx-1,y:c.cy-1},{x:c.cx+1,y:c.cy-1},{x:c.cx-1,y:c.cy+1},{x:c.cx+1,y:c.cy+1}];}
  function compare(a,b){return a.f-b.f||a.g-b.g||a.tie.localeCompare(b.tie);}
  function heapPush(heap,row){heap.push(row);var i=heap.length-1;while(i){var p=(i-1)>>1;if(compare(heap[p],row)<=0)break;heap[i]=heap[p];i=p;}heap[i]=row;}
  function heapPop(heap){var out=heap[0],last=heap.pop();if(heap.length){var i=0;while(true){var l=i*2+1,r=l+1;if(l>=heap.length)break;var c=r<heap.length&&compare(heap[r],heap[l])<0?r:l;if(compare(heap[c],last)>=0)break;heap[i]=heap[c];i=c;}heap[i]=last;}return out;}
  function heuristic(p,targets){var best=Infinity;for(var i=0;i<targets.length;i++)best=Math.min(best,(Math.abs(p.x-targets[i].x)+Math.abs(p.y-targets[i].y))/2);return best;}
  function routeCorners(from,to,bounds,usage,id,cfg){
    var starts=corners(from),targets=corners(to),targetSet={};targets.forEach(function(p){targetSet[key(p.x,p.y)]=1;});var heap=[],best={},parents={},dirs={},salt=stableHash(id)%4;
    starts.slice().sort(function(a,b){return key(a.x,a.y).localeCompare(key(b.x,b.y));}).forEach(function(p){var k=key(p.x,p.y);best[k]=0;heapPush(heap,{x:p.x,y:p.y,g:0,f:heuristic(p,targets),tie:k+"|"+id});});
    var baseDirs=[[2,0],[0,2],[-2,0],[0,-2]],ordered=baseDirs.slice(salt).concat(baseDirs.slice(0,salt)),limit=Math.max(256,(bounds.maxX-bounds.minX+1)*(bounds.maxY-bounds.minY+1));
    while(heap.length&&limit-->0){var cur=heapPop(heap),ck=key(cur.x,cur.y);if(cur.g>best[ck]+1e-9)continue;if(targetSet[ck]){var path=[{x:cur.x,y:cur.y}],walk=ck;while(parents[walk]){walk=parents[walk];path.push(parseKey(walk));}return path.reverse();}for(var i=0;i<ordered.length;i++){var d=ordered[i],nx=cur.x+d[0],ny=cur.y+d[1];if(nx<bounds.minX||nx>bounds.maxX||ny<bounds.minY||ny>bounds.maxY)continue;var np={x:nx,y:ny},nk=key(nx,ny),sk=segmentKey(cur,np),reuse=usage[sk]?cfg.reuseDiscount:0,bend=dirs[ck]&&dirs[ck]!==i?cfg.bendPenalty:0,ng=cur.g+1-reuse+bend;if(best[nk]!=null&&ng>=best[nk]-1e-9)continue;best[nk]=ng;parents[nk]=ck;dirs[nk]=i;heapPush(heap,{x:nx,y:ny,g:ng,f:ng+heuristic(np,targets),tie:nk+"|"+i+"|"+id});}}
    return null;
  }
  function worldPoint(p,cell){return{x:p.x*.5*cell,y:p.y*.5*cell};}
  function weightClasses(segments){var rows=segments.slice().sort(function(a,b){return b.traffic-a.traffic||a.key.localeCompare(b.key);}),trunk=Math.ceil(rows.length*.07),medium=Math.ceil(rows.length*.30);rows.forEach(function(s,i){s.weightClass=i<trunk?"trunk":i<medium?"medium":"hairline";});}
  function weakestTier(classes){return classes.search?"search":classes.syntax?"syntax":classes.partial?"partial":"proven";}
  function computeVeinRoutes(positionRows,edgeRows,budget,options){
    var cfg=Object.assign({},DEFAULTS,options||{}),positions={},cells=[],unknown=[],usage={},routes=[],segmentMap={},junctionMap={};
    (positionRows||[]).forEach(function(row){var c=cellFor(row,cfg.cell);if(c.fileId){positions[c.fileId]=c;cells.push(c);}});
    var pad=Math.max(4,cfg.searchPadding)*2,bounds=cells.length?{minX:Math.min.apply(null,cells.map(function(c){return c.cx;}))-pad,maxX:Math.max.apply(null,cells.map(function(c){return c.cx;}))+pad,minY:Math.min.apply(null,cells.map(function(c){return c.cy;}))-pad,maxY:Math.max.apply(null,cells.map(function(c){return c.cy;}))+pad}:{minX:-20,maxX:20,minY:-20,maxY:20};
    var eligible=(edgeRows||[]).map(function(e){var tier=tierValue(e);return{raw:e,id:edgeId(e),sourceId:sourceId(e),targetId:targetId(e),callCount:callCount(e),tier:tier,tierClass:tierClass(tier,unknown)};}).filter(function(e){return e.sourceId&&e.targetId&&e.sourceId!==e.targetId&&e.tierClass!=="absent"&&positions[e.sourceId]&&positions[e.targetId];}).sort(function(a,b){return b.callCount-a.callCount||a.id.localeCompare(b.id);});
    var limit=Math.max(0,Math.min(eligible.length,budget==null?cfg.budget:Number(budget)||0));
    eligible.slice(0,limit).forEach(function(e){var path=routeCorners(positions[e.sourceId],positions[e.targetId],bounds,usage,e.id,cfg);if(!path)return;var route={edgeId:e.id,sourceId:e.sourceId,targetId:e.targetId,callCount:e.callCount,tier:e.tier,tierClass:e.tierClass,districtSource:positions[e.sourceId].districtId,districtTarget:positions[e.targetId].districtId,points:path.map(function(p){return worldPoint(p,cfg.cell);}),gridPoints:path.slice(),segmentKeys:[]};for(var i=1;i<path.length;i++){var a=path[i-1],b=path[i],sk=segmentKey(a,b),wpA=worldPoint(a,cfg.cell),wpB=worldPoint(b,cfg.cell),seg=segmentMap[sk];if(!seg)seg=segmentMap[sk]={key:sk,a:wpA,b:wpB,gridA:{x:a.x,y:a.y},gridB:{x:b.x,y:b.y},traffic:0,routeIds:[],tierClasses:{}};seg.traffic+=e.callCount;seg.routeIds.push(e.id);seg.tierClasses[e.tierClass]=1;route.segmentKeys.push(sk);usage[sk]=(usage[sk]||0)+1;[key(a.x,a.y),key(b.x,b.y)].forEach(function(jk){var j=junctionMap[jk]||(junctionMap[jk]={key:jk,point:worldPoint(parseKey(jk),cfg.cell),routeIds:{}});j.routeIds[e.id]=1;});}routes.push(route);});
    var segments=Object.keys(segmentMap).sort().map(function(k){var s=segmentMap[k];s.routeIds=Array.from(new Set(s.routeIds)).sort();s.routeCount=s.routeIds.length;s.tierClass=weakestTier(s.tierClasses);delete s.tierClasses;return s;});weightClasses(segments);
    var junctions=Object.keys(junctionMap).sort().map(function(k){var j=junctionMap[k];j.routeIds=Object.keys(j.routeIds).sort();j.routeCount=j.routeIds.length;j.warm=j.routeCount>=8;return j;});
    var selfEdges=(edgeRows||[]).filter(function(e){return sourceId(e)&&sourceId(e)===targetId(e);}).map(edgeId).sort();
    return{schema:"akasha.calls_veins.v0",config:{cell:cfg.cell,budget:limit,budgetStep:cfg.budgetStep},eligibleEdgeCount:eligible.length,budgetedEdgeCount:limit,routedEdgeCount:routes.length,unroutedEdgeIds:eligible.slice(0,limit).filter(function(e){return !routes.some(function(r){return r.edgeId===e.id;});}).map(function(e){return e.id;}),selfEdgeIds:selfEdges,unknownTiers:unknown.sort(),routes:routes,segments:segments,junctions:junctions,positions:positions};
  }
  return{computeVeinRoutes:computeVeinRoutes,defaults:Object.assign({},DEFAULTS)};
});
