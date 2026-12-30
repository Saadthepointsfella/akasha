(function(root,factory){
  var api=factory();
  if(typeof module!=="undefined"&&module.exports)module.exports=api;
  root.AkashaFlowLayout=api;
  if(typeof document==="undefined"&&typeof importScripts==="function"){
    root.onmessage=function(event){try{var m=event.data;root.postMessage({result:api.computeFlowLayout(m.tiles,m.edges,m.districts,m.config)});}catch(error){root.postMessage({error:String(error&&error.message||error)});}};
  }else if(typeof document!=="undefined"){
    var workerURL=document.currentScript&&document.currentScript.src,targetCache=new Map();
    api.prepareTargets=async function(tiles,edges,districts,packIdentity){
      var input={tiles:tiles.map(function(f){return{id:f.id,file_id:f.file_id,ref:f.ref,repo_relative_path:f.repo_relative_path,flow_fan_in:f.flow_fan_in,flow_fan_out:f.flow_fan_out};}),edges:edges,districts:districts,config:api.config};
      var bytes=new TextEncoder().encode(JSON.stringify({packIdentity:packIdentity,input:input})),digest=await crypto.subtle.digest("SHA-256",bytes),cacheKey=Array.from(new Uint8Array(digest)).map(function(v){return v.toString(16).padStart(2,"0");}).join("");
      if(targetCache.has(cacheKey))return targetCache.get(cacheKey);
      var promise=new Promise(function(resolve,reject){
        if(!workerURL||typeof Worker==="undefined"){reject(new Error("FLOW_WORKER_UNAVAILABLE"));return;}
        var worker=new Worker(workerURL);
        worker.onmessage=function(event){worker.terminate();if(event.data.error)reject(new Error(event.data.error));else resolve({rows:event.data.result.rows,diagnostics:Object.assign({},event.data.result.diagnostics,{execution:"worker",cacheKey:cacheKey})});};
        worker.onerror=function(error){worker.terminate();reject(new Error(error.message||"FLOW_WORKER_FAILED"));};
        worker.postMessage(input);
      });
      targetCache.set(cacheKey,promise);promise.catch(function(){targetCache.delete(cacheKey);});return promise;
    };
  }
})(typeof globalThis!=="undefined"?globalThis:this,function(){
  "use strict";

  var FLOW_LAYOUT_CONFIG={
    cell:12,
    directWeight:1,
    reverseWeight:.9,
    fixtureDistrictStep:3,
    scaleThreshold:100,
    candidateDistance:3,
    fixtureGrainEpsilon:1e-4,
    districtPadding:1,
    peripheralPaddingMin:2,
    peripheralPaddingMax:4,
    scoreEpsilon:1e-10
  };

  function idOf(row){return row.file_id||row.id;}
  function refOf(row){return row.repo_relative_path||row.ref||idOf(row);}
  function fromOf(row){return row.from_file_id||row.sourceId;}
  function toOf(row){return row.to_file_id||row.targetId;}
  function callCountOf(row){var n=row.call_count;return Number(n==null?row.callCount:n)||0;}
  function tierOf(row){return String(row.dominant_tier==null?row.dominantTier:row.dominant_tier||"");}
  function key(c){return c.q+","+c.r;}
  function axialDistance(a,b){var dq=a.q-b.q,dr=a.r-b.r;return Math.max(Math.abs(dq),Math.abs(dr),Math.abs(dq+dr));}
  function latticeToWorld(q,r,cell){return{x:(q-r)*cell,y:(q+r)*cell};}
  // Preserve the showcase's deterministic cell enumeration for coupled blocks. It intentionally
  // walks the renderer's diamond lattice rather than a canonical axial ring.
  function ringCells(radius){if(radius===0)return[{q:0,r:0}];var dirs=[[1,0],[0,1],[-1,1],[-1,0],[0,-1],[1,-1]],q=radius,r=0,cells=[];for(var d=0;d<dirs.length;d++)for(var i=0;i<radius;i++){cells.push({q:q,r:r});q+=dirs[d][0];r+=dirs[d][1];}return cells;}
  function hexRingCells(radius){if(radius===0)return[{q:0,r:0}];var dirs=[[1,0],[1,-1],[0,-1],[-1,0],[-1,1],[0,1]],q=-radius,r=radius,cells=[];for(var d=0;d<dirs.length;d++)for(var i=0;i<radius;i++){cells.push({q:q,r:r});q+=dirs[d][0];r+=dirs[d][1];}return cells;}
  function cellsAround(center,maxRadius){var out=[];for(var radius=0;radius<=maxRadius;radius++)ringCells(radius).forEach(function(c){out.push({q:c.q+center.q,r:c.r+center.r});});return out;}
  function compareText(a,b){return String(a).localeCompare(String(b));}
  function scoreBetter(score,bestScore,cell,bestCell,eps){return bestScore==null||score>bestScore+eps||Math.abs(score-bestScore)<=eps&&compareText(key(cell),key(bestCell))<0;}
  function worldToCell(x,y,cell){var I=Math.round(x/cell),J=Math.round(y/cell);return{q:(I+J)/2,r:(J-I)/2};}
  function computeFlowLayout(tilesInput,edgesInput,districtsInput,override){
    var started=typeof performance!=="undefined"&&performance.now?performance.now():Date.now();
    var cfg=Object.assign({},FLOW_LAYOUT_CONFIG,override||{}),tiles=(tilesInput||[]).map(function(row){return{id:idOf(row),ref:refOf(row),row:row};}),byId={},fanIn={},fanOut={},pairW={};
    tiles.forEach(function(f){if(!f.id)throw new Error("FLOW_TILE_ID_REQUIRED");if(byId[f.id])throw new Error("FLOW_TILE_ID_DUPLICATE:"+f.id);byId[f.id]=f;fanIn[f.id]=0;fanOut[f.id]=0;pairW[f.id]={};});
    var usedEdges=[];
    (edgesInput||[]).forEach(function(edge){var source=fromOf(edge),target=toOf(edge);if(!byId[source]||!byId[target]||source===target||tierOf(edge)==="absent")return;var w=callCountOf(edge)+1;fanOut[source]+=w;fanIn[target]+=w;pairW[source][target]=(pairW[source][target]||0)+w*cfg.directWeight;pairW[target][source]=(pairW[target][source]||0)+w*cfg.reverseWeight;usedEdges.push(edge);});
    var maxDeg=1;tiles.forEach(function(f){var hintedIn=Number(f.row.flow_fan_in),hintedOut=Number(f.row.flow_fan_out),useHints=Number.isFinite(hintedIn)&&Number.isFinite(hintedOut);if(useHints){fanIn[f.id]=hintedIn;fanOut[f.id]=hintedOut;}f.degree=fanIn[f.id]+fanOut[f.id];f.grain=f.degree?(fanOut[f.id]-fanIn[f.id])/f.degree:0;maxDeg=Math.max(maxDeg,f.degree);});
    var coupled=tiles.filter(function(f){return f.degree>0;}),peripheral=tiles.filter(function(f){return f.degree===0;});
    var districtByFile={},districtRows=(districtsInput||[]).slice();
    districtRows.forEach(function(d){(d.source_file_ids||d.sourceFileIds||[]).forEach(function(fileId){if(byId[fileId]){if(districtByFile[fileId])throw new Error("FLOW_DISTRICT_MEMBERSHIP_DUPLICATE:"+fileId);districtByFile[fileId]=d;}});});
    coupled.forEach(function(f){if(!districtByFile[f.id])throw new Error("FLOW_DISTRICT_MEMBERSHIP_MISSING:"+f.id);});
    var groups={};coupled.forEach(function(f){var d=districtByFile[f.id],id=d.district_id||d.id;(groups[id]||(groups[id]={id:id,row:d,members:[]})).members.push(f);});
    var districts=Object.keys(groups).map(function(k){var d=groups[k];d.meanGrain=d.members.reduce(function(sum,f){return sum+f.grain;},0)/d.members.length;return d;}).sort(function(a,b){return b.meanGrain-a.meanGrain||compareText(a.id,b.id);});
    var maxDistrictSize=districts.reduce(function(m,d){return Math.max(m,d.members.length);},0),scaled=tiles.length>cfg.scaleThreshold,districtStep=scaled?Math.ceil(Math.sqrt(maxDistrictSize))+cfg.districtPadding:cfg.fixtureDistrictStep,grainEpsilon=scaled?cfg.fixtureGrainEpsilon*Math.max(1,maxDeg/250):cfg.fixtureGrainEpsilon;
    var occupied={},assigned={},districtCenter={},collisionsResolved=0,candidateCellsScored=0;
    function coupling(a,b){return pairW[a]&&pairW[a][b]||0;}
    function collectFree(center,count,maxRadius){var cells=[];for(var radius=0;radius<=maxRadius&&cells.length<count;radius++)ringCells(radius).forEach(function(raw){if(cells.length>=count)return;var c={q:raw.q+center.q,r:raw.r+center.r},k=key(c);if(!occupied[k]){occupied[k]={reserved:true};cells.push(c);}});return cells;}
    function nearestUnreserved(center,maxRadius){var found=null;for(var radius=0;radius<=maxRadius&&!found;radius++)ringCells(radius).some(function(raw){var c={q:raw.q+center.q,r:raw.r+center.r};if(!occupied[key(c)]){found=c;return true;}return false;});return found;}
    districts.forEach(function(d,gi){
      var off=Math.round((gi-(districts.length-1)/2)*districtStep),lane=(gi%2?1:-1)*Math.floor((gi+1)/2),center={q:off+lane,r:-off+lane};districtCenter[d.id]=center;
      var members=d.members.slice().sort(function(a,b){return b.degree-a.degree||compareText(a.id,b.id);}),maxR=Math.ceil(Math.sqrt(members.length))+1,cells=collectFree(center,members.length,maxR+8);
      while(cells.length<members.length){var extra=nearestUnreserved(center,maxR+tiles.length+8);if(!extra)throw new Error("FLOW_CELL_EXHAUSTED:"+d.id);occupied[key(extra)]={reserved:true};cells.push(extra);}
      cells.sort(function(a,b){return (a.q-a.r)-(b.q-b.r)||(a.q+a.r)-(b.q+b.r)||compareText(key(a),key(b));});
      var centroid=cells.reduce(function(acc,c){var w=latticeToWorld(c.q,c.r,cfg.cell);acc.x+=w.x;acc.y+=w.y;return acc;},{x:0,y:0});centroid.x/=cells.length;centroid.y/=cells.length;
      var hub=members.shift(),hubCell=cells.slice().sort(function(a,b){var aw=latticeToWorld(a.q,a.r,cfg.cell),bw=latticeToWorld(b.q,b.r,cfg.cell),ad=Math.hypot(aw.x-centroid.x,aw.y-centroid.y),bd=Math.hypot(bw.x-centroid.x,bw.y-centroid.y);return ad-bd||compareText(key(a),key(b));})[0];
      assigned[hub.id]=hubCell;cells=cells.filter(function(c){return key(c)!==key(hubCell);});var placed=[hub],affinity={},placedOrdinal=Object.create(null),remaining=Object.create(null),near=Object.create(null);
      placedOrdinal[hub.id]=0;
      function extendFrontier(c){if(scaled)cellsAround(c,cfg.candidateDistance).forEach(function(next){near[key(next)]=1;});}
      extendFrontier(hubCell);
      members.forEach(function(f){remaining[f.id]=true;affinity[f.id]=coupling(f.id,hub.id)+coupling(hub.id,f.id);});
      while(members.length){
        var memberIndex=0;for(var mi=1;mi<members.length;mi++){var a=members[mi],b=members[memberIndex],order=(affinity[b.id]||0)-(affinity[a.id]||0)||compareText(a.id,b.id);if(order<0)memberIndex=mi;}
        var f=members.splice(memberIndex,1)[0],candidatePool=cells;delete remaining[f.id];
        if(scaled){var bounded=cells.filter(function(c){return near[key(c)];});if(bounded.length)candidatePool=bounded;}
        // Skip zero terms but retain the original placed-order floating-point sum.
        var neighbors=Object.keys(pairW[f.id]).filter(function(id){return placedOrdinal[id]!=null;}).sort(function(a,b){return placedOrdinal[a]-placedOrdinal[b];}).map(function(id){return{cell:assigned[id],weight:coupling(f.id,id)+coupling(id,f.id)};});
        var bestCell=null,bestScore=null;
        candidatePool.forEach(function(c){var score=0;neighbors.forEach(function(p){if(p.weight)score+=p.weight/(1+axialDistance(c,p.cell));});score+=f.grain*(c.q-c.r)*grainEpsilon;candidateCellsScored++;if(scoreBetter(score,bestScore,c,bestCell,cfg.scoreEpsilon)){bestCell=c;bestScore=score;}});
        if(!bestCell)throw new Error("FLOW_DISTRICT_CELL_MISSING:"+f.id);assigned[f.id]=bestCell;cells=cells.filter(function(c){return key(c)!==key(bestCell);});placedOrdinal[f.id]=placed.length;placed.push(f);extendFrontier(bestCell);Object.keys(pairW[f.id]).forEach(function(id){if(remaining[id])affinity[id]=(affinity[id]||0)+coupling(id,f.id)+coupling(f.id,id);});
      }
    });
    var baseBound=Math.ceil(Math.sqrt(tiles.length))+4,radiusBound=baseBound,recenter={q:0,r:0};
    if(scaled&&coupled.length){var bestRadius=Infinity,qMin=Infinity,qMax=-Infinity,rMin=Infinity,rMax=-Infinity,sMin=Infinity,sMax=-Infinity;coupled.forEach(function(f){var c=assigned[f.id];qMin=Math.min(qMin,c.q);qMax=Math.max(qMax,c.q);rMin=Math.min(rMin,c.r);rMax=Math.max(rMax,c.r);sMin=Math.min(sMin,c.q+c.r);sMax=Math.max(sMax,c.q+c.r);});for(var tq=-baseBound;tq<=baseBound;tq++)for(var tr=-baseBound;tr<=baseBound;tr++){var candidateRadius=Math.max(Math.abs(qMin+tq),Math.abs(qMax+tq),Math.abs(rMin+tr),Math.abs(rMax+tr),Math.abs(sMin+tq+tr),Math.abs(sMax+tq+tr));if(candidateRadius<bestRadius){bestRadius=candidateRadius;recenter={q:tq,r:tr};}}if(recenter.q||recenter.r){occupied={};coupled.forEach(function(f){assigned[f.id]={q:assigned[f.id].q+recenter.q,r:assigned[f.id].r+recenter.r};occupied[key(assigned[f.id])]={assigned:f.id};});}}
    // Peripheral (uncoupled) files sit on a rim of true axial rings around the coupled block. The rim
    // keeps the padding band inside the compactness bound when it fits, and otherwise grows one ring
    // at a time until every peripheral file has its own free cell. Spreading P files over R >= P rim
    // cells is collision-free, so no fallback search (which walked a diamond to twice the radius) is needed.
    var placedExtent=coupled.reduce(function(m,f){return Math.max(m,axialDistance(assigned[f.id],{q:0,r:0}));},0),rimStart=Math.min(placedExtent+cfg.peripheralPaddingMin,baseBound),rimEnd=Math.min(placedExtent+cfg.peripheralPaddingMax,baseBound),rim=[],rr;
    if(peripheral.length){for(rr=rimStart;rr<=rimEnd||rim.length<peripheral.length;rr++)hexRingCells(rr).forEach(function(c){if(!occupied[key(c)])rim.push(c);});rimEnd=rr-1;radiusBound=Math.max(baseBound,rimEnd);}
    peripheral.slice().sort(function(a,b){return compareText(a.ref,b.ref)||compareText(a.id,b.id);}).forEach(function(f,i){var c=rim[Math.floor(i*rim.length/peripheral.length)];if(!c||occupied[key(c)])throw new Error("FLOW_PERIPHERAL_CELL_MISSING:"+f.id);assigned[f.id]=c;occupied[key(c)]={assigned:f.id};});
    Object.keys(assigned).forEach(function(id){var k=key(assigned[id]),owner=occupied[k];if(owner&&owner.assigned&&owner.assigned!==id)collisionsResolved++;occupied[k]={assigned:id};});
    if(Object.keys(assigned).length!==tiles.length)throw new Error("FLOW_TARGET_PARTITION_INCOMPLETE:"+Object.keys(assigned).length+"/"+tiles.length);
    var cellsSeen={};Object.keys(assigned).forEach(function(id){var k=key(assigned[id]);if(cellsSeen[k])throw new Error("FLOW_CELL_COLLISION:"+cellsSeen[k]+":"+id+":"+k);cellsSeen[k]=id;});
    var maxRadius=tiles.reduce(function(m,f){return Math.max(m,axialDistance(assigned[f.id],{q:0,r:0}));},0);if(maxRadius>radiusBound)throw new Error("FLOW_RADIUS_BOUND_EXCEEDED:"+maxRadius+":"+radiusBound);
    var rankById={};coupled.slice().sort(function(a,b){return a.degree-b.degree||compareText(a.id,b.id);}).forEach(function(f,i){rankById[f.id]=i;});
    var rows=tiles.map(function(f){var c=assigned[f.id],w=latticeToWorld(c.q,c.r,cfg.cell),z=0;if(f.degree){z=scaled?Math.min(6,Math.log1p(f.degree)/Math.log1p(maxDeg)*5):Math.min(6,f.degree/maxDeg*5);}return{fileId:f.id,q:c.q,r:c.r,x:w.x,y:w.y,z:z,degree:f.degree,grain:f.grain,districtId:(districtByFile[f.id]&&(districtByFile[f.id].district_id||districtByFile[f.id].id))||null,peripheral:f.degree===0};});
    var elapsed=(typeof performance!=="undefined"&&performance.now?performance.now():Date.now())-started;
    return{rows:rows,diagnostics:{tileCount:tiles.length,usedEdgeCount:usedEdges.length,coupledCount:coupled.length,peripheralCount:peripheral.length,districtCount:districts.length,maxDegree:maxDeg,maxDistrictSize:maxDistrictSize,districtStep:districtStep,grainEpsilon:grainEpsilon,scaled:scaled,recenter:recenter,candidateCellsScored:candidateCellsScored,collisionsResolved:collisionsResolved,maxHexRadius:maxRadius,radiusBound:radiusBound,compactnessBound:baseBound,peripheralRim:{start:rimStart,end:rimEnd,cells:rim.length},computeMs:elapsed}};
  }

  return{computeFlowLayout:computeFlowLayout,config:Object.freeze(Object.assign({},FLOW_LAYOUT_CONFIG)),ringCells:ringCells,axialDistance:axialDistance,latticeToWorld:latticeToWorld,worldToCell:worldToCell};
});
