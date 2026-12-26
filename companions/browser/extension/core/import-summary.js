// The session and original links stay local. A Website row is identified by
// (batch, source), never by source alone or by the display title.
const eventKey=(source,url,chapter,time)=>JSON.stringify([source,url,chapter??null,time]);
const excluded=new Set(['protected','pending-navigation','unsupported-game','unrelated-or-unsupported','local-source-conflict','sign-in-link']);

export function summarizeImport(manifest,archive,reading,games,localSources=new Map()) {
  const parts=[...(reading?.completedParts??[]),...(reading?.deferredParts??[]),reading].filter(p=>p?.receipt?.batchId);
  const events=new Map(), positions=new Map(), sources=new Set(), rows=[], used=new Set();
  let submitted=0, observations=0, verifiedObservations=0;
  for (const part of parts) {
    submitted+=part.receipt.total??0;
    for (const [sourceKey,expected] of Object.entries(part.expected??{})) {
      const {source,progress,proof,result}=expected;
      const row={batchId:part.receipt.batchId,sourceKey,row:rows.length+1,
        catalog:result?.state??proof?.state??'pending',reason:result?.reason,resolution:result?.resolution,
        choiceCount:result?.choiceCount,choicesComplete:result?.choicesComplete,
        retryAt:result?.retryAt??part.retryAt,verified:Boolean(proof),continuation:sources.has(sourceKey)};
      rows.push(row);
      sources.add(sourceKey);
      const current=localSources.get(sourceKey);
      if (proof) {
        const binding=current?.binding && current.binding.trackingId===proof.trackingId &&
          current.binding.revision>=proof.revision ? current.binding : proof;
        const {mediaId,trackingId,status,resumeChapter,completedChapter,rating}=binding;
        Object.assign(row,{trackingId,mediaId,status,resumeChapter,completedChapter,rating});
      }
      if (current?.resumeChoiceNeeded) row.resumeChoiceNeeded=true;
      if (!source.observations?.length) {
        positions.set(eventKey(sourceKey,source.resumeUrl,progress?.resumeChapter),row);
      }
      for (const event of source.observations??[]) {
        observations++;
        if (proof) verifiedObservations++;
        events.set(eventKey(sourceKey,event.resumeUrl,event.resumeChapter,event.observedAt),row);
      }
    }
  }
  let sharedEvents=0;
  const occurrences=archive.tabs.map(tab=>{
    const captured=Object.hasOwn(manifest.occurrences,tab.id)?manifest.occurrences[tab.id]:null;
    const out={tab:tab.id,window:tab.windowId,index:tab.index,archived:true,...captured};
    if (!captured) return {...out,reason:'unaccounted'};
    if (excluded.has(out.state)) return {...out,excluded:true,reason:out.state};
    if (out.key?.startsWith('game:')) {
      const game=games?.outcomes?.[out.key];
      const verified=Boolean(game?.sourceVerified&&game.trackingId&&game.mediaId);
      return {...out,sourceKey:out.key,row:game?.row,verified,trackingId:game?.trackingId,mediaId:game?.mediaId,
        result:game?.state,catalog:game?.resolution,reason:game?.reason??(!verified?'game-unverified':undefined)};
    }
    const link=reading?.captureLinks?.[tab.url];
    const acquisition=reading?.captureDispositions?.[tab.url];
    if (!link) return {...out,acquisition,reason:acquisition&&acquisition!=='metadata-acquired'?acquisition:
      !reading||reading.scan?'awaiting-capture':'unaccounted'};
    const key=eventKey(link.sourceKey,link.normalized,link.chapter,link.observedAt);
    const event=events.get(key);
    // Only a plain resume submission can be verified by position alone.
    const row=link.observedAt?event:positions.get(eventKey(link.sourceKey,link.normalized,link.chapter));
    const label={...out,acquisition,sourceKey:link.sourceKey,observedAt:link.observedAt,
      ...(link.normalized!==tab.url&&{rewritten:true})};
    if ((out.chapter??null)!==(link.chapter??null) || link.observedAt&&tab.capturedAt&&tab.capturedAt!==link.observedAt) {
      return {...label,reason:'unverified-observation'};
    }
    if (!row) return {...label,reason:reading.saved||reading.finished?'unverified-observation':'awaiting-upload'};
    const shared=used.has(key);
    if (shared) sharedEvents++;
    used.add(key);
    const tentative=row.resolution==='no-match'?'no-catalog-match':
      row.resolution==='not-searched'?'not-searched':
      row.reason==='no-compatible-edition'?'no-compatible-edition':
      row.resolution==='incomplete'||row.reason==='incomplete'?'incomplete-lookup':'under-review';
    const reason=row.catalog==='review'?(row.choicesComplete&&row.choiceCount>=2?'choose-edition':'incomplete-edition'):
      row.catalog==='deferred'?'catalog-deferred':!row.verified?'awaiting-readback':
      row.resumeChoiceNeeded?'choose-position':row.catalog==='tentative'?tentative:undefined;
    return {...label,...row,result:row.catalog,shared,reason,detail:row.reason,
      ...(!out.chapter&&!row.resumeChapter&&!row.completedChapter&&!row.resumeChoiceNeeded&&
        (!row.status||row.status==='planning')&&{suggestion:'Plan to Read'})};
  });
  const count=fn=>occurrences.filter(fn).length;
  const catalog={};
  for (const {catalog:state} of rows) catalog[state]=(catalog[state]??0)+1;
  const unaccounted=count(o=>o.reason==='unaccounted');
  return {summary:{selected:manifest.counts.total,archived:occurrences.length,excluded:count(o=>o.excluded),
    unaccounted:unaccounted+Math.max(0,manifest.counts.total-occurrences.length),
    missingRowEvidence:Math.max(0,submitted-rows.length),sources:sources.size,submitted,continuations:rows.length-sources.size,
    verifiedRows:rows.filter(r=>r.verified).length,observations,verifiedObservations,sharedEvents,
    verifiedOccurrences:count(o=>o.verified),needsAttention:count(o=>o.reason&&(!o.excluded||o.reason==='local-source-conflict')),catalog},
    rows,occurrences};
}
