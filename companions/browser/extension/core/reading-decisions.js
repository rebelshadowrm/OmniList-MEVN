import {accountKey} from './account-scope.js';
import {pullAccount,readingBatchRequest,readReadingInventory,resolveCollectionConflict,resolveConflict,syncOne} from './account.js';
import {all,get,put,transaction} from './db.js';
import {compareEditions,personalEvidence,readingChoiceRevisions,rememberReadingChoice,reviewEvidence} from './reading-assistance.js';
import {verifyReadingBinding} from './reading-evidence.js';
import {sourceId} from './linked-reading.js';
import {reviewSavedReadingConflict} from './saved-reading-progress.js';
import {aniListUrl} from './archive.js';

const decisions=owner=>'reader-decision|'+owner+'|';
const journal=owner=>'reader-verification|'+owner+'|';
const settings=prefix=>transaction(['settings'],'readonly',store=>store('settings').prefixed(prefix));
const remove=id=>transaction(['settings'],'readwrite',store=>store('settings').delete(id));
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const changed=()=>new Error('This decision changed. Refresh to review the current values.');
const sourcePath=({batchId,sourceKey})=>{
  if (!/^[a-f0-9]{24}$/u.test(batchId)||!sourceId(sourceKey)) throw changed();
  return '/'+batchId+'/sources/'+sourceKey;
};

export async function readEditionDecisions(account,errors) {
  const seen=new Set(),cards=[];
  let after,unavailable=0;
  do {
    const page=await readingBatchRequest(account,'/library?decisions=1'+(after?'&after='+after:'')).catch(error=>{
      if ([400,404].includes(error.status)) throw new Error('The Website does not have the current reading decisions endpoint.');
      throw error;
    });
    if (page?.ownerId!==account.userId||!Array.isArray(page.rows)||
        page.unavailable!=null&&(!Number.isSafeInteger(page.unavailable)||page.unavailable<0)||
        page.next!=null&&(!sourceId(page.next)||after&&page.next<=after)) throw changed();
    unavailable+=page.unavailable??0;
    for (const {batchId,capture,outcome,connectorChoices} of page.rows) {
      if (aniListUrl(capture?.source?.resumeUrl)||aniListUrl(capture?.source?.seriesUrl)) continue;
      const sourceKey=capture?.sourceKey;
      if (!sourceId(sourceKey)||seen.has(sourceKey)||!/^[a-f0-9]{24}$/u.test(batchId)||
          outcome?.state!=='review'||!Array.isArray(outcome.choices)||
          (!outcome.ticket&&(outcome.saved?.sourceKey!==sourceKey||!outcome.choicesComplete||outcome.choices.length<2))) throw changed();
      seen.add(sourceKey);
      const original=reviewEvidence(capture,connectorChoices);
      if (!original.url&&!original.seriesOnly) {unavailable++;continue;}
      const evidence=await personalEvidence(accountKey(account),sourceKey);
      const comparison=compareEditions(outcome,original,evidence);
      const revisions=outcome.ticket?{baseEvidenceRevision:outcome.evidenceRevision}:readingChoiceRevisions(outcome);
      if (!comparison.complete||!Object.values(revisions).every(value=>Number.isSafeInteger(value)&&value>=0)) throw changed();
      cards.push({type:'edition',key:'edition|'+sourceKey,title:original.title,position:original,choices:comparison.choices,
        reason:outcome.reason,canCreate:outcome.ticket===true,canSeparate:outcome.saved?.workState==='details-under-review'&&outcome.reason!=='duplicate-tracking',
        review:{sourceKey,batchId,...(outcome.ticket?{ticket:true}:{mediaId:outcome.mediaId,trackingId:outcome.trackingId}),revisions,
          candidates:comparison.choices.map(({choiceId,mediaId,existingTrackingId})=>({choiceId,mediaId,
            ...(existingTrackingId&&{existingTrackingId})}))}});
    }
    after=page.next;
  } while (after);
  if (unavailable) errors.push('Could not verify '+unavailable+' changed edition '+(unavailable===1?'record.':'records.')+
    ' Scan again in Library → Import reading tabs.');
  return cards;
}

// A POST receipt alone is never sufficient. Verify the committed batch choice,
// current owner binding and actual source again before clearing the decision.
async function confirmEdition(account,decision) {
  const {sourceKey,batchId,mediaId}=decision.review;
  const {capture,outcome,selectedChoice}=await readingBatchRequest(account,sourcePath(decision.review));
  const trackingId=decision.review.ticket?outcome?.trackingId:decision.reuseTrackingId??decision.review.trackingId;
  const created=decision.choice==='new-page';
  const separate=decision.choice==='keep-separate';
  if (capture?.sourceKey!==sourceKey||selectedChoice!==decision.choice||outcome?.trackingId!==trackingId||
      separate && (outcome.resolution!=='separate'||outcome.mediaId!==mediaId)||
      created && (outcome.state!=='tentative'||outcome.saved?.workState!=='details-under-review')||
      !created && !separate && (outcome.state!=='linked'||outcome.resolution!=='identified'||
        decision.target&&decision.target!==outcome.mediaId)) throw changed();
  const binding=await verifyReadingBinding(account,{...outcome,sourceKey},undefined);
  const actual=await readReadingInventory(account,trackingId,1);
  if (actual.binding?.mediaId!==binding.mediaId||actual.binding?.trackingId!==trackingId||
      !actual.rows?.some(item=>item.sourceKey===sourceKey&&item.resolution===outcome.resolution)) throw changed();
  const owner=accountKey(account);
  if (!created&&!separate&&!await rememberReadingChoice(owner,sourceKey,binding,outcome.saved)) throw changed();
  const jobId='reading-batch|'+owner;
  const receipt=await readingBatchRequest(account,'/'+batchId);
  if (receipt.batchId!==batchId) throw changed();
  await transaction(['settings'],'readwrite',async store=>{
    const table=store('settings'),id=jobId+'|source|'+sourceKey;
    const local=await table.get(id);
    if (local && (!local.binding||local.binding.trackingId===trackingId&&local.binding.revision<=binding.revision||
        decision.reuseTrackingId&&local.binding.trackingId===decision.review.trackingId&&local.binding.mediaId===mediaId)) {
      await table.put({...local,binding:{...local.binding,...binding,sourceKey,batchId}});
    }
    const job=await table.get(jobId);
    const part=job?.batchId===batchId?job:[...(job?.completedParts??[]),...(job?.deferredParts??[])]
      .find(value=>value.receipt?.batchId===batchId);
    if (part) {
      if (job.partialReads) job.partialReads=job.partialReads.filter(task=>task.id!==batchId+'|'+sourceKey);
      part.receipt={...receipt,outcomes:undefined};
      const expected=part.expected?.[sourceKey];
      if (expected) {
        expected.proof=binding;
        expected.result={state:outcome.state,resolution:outcome.resolution};
      }
      await table.put(job);
    }
  });
}

async function syncCards(account,errors) {
  const owner=accountKey(account);
  const jobs=(await all('outbox')).filter(job=>job.accountKey===owner&&job.status==='conflict');
  if (jobs.length&&!await pullAccount(account,fetch,Number.MAX_SAFE_INTEGER)) throw new Error('The account refresh was incomplete.');
  const result=[];
  for (const job of jobs) {
    const collection=job.type==='collection';
    const local=await get(collection?'collections':'entries',job.resourceId??job.id);
    if (!local||local.account?.key!==owner||local.account?.privateReading) continue;
    const remoteId=collection?local.account.collectionId:job.result?.id??job.conflictId??local.account.trackingId;
    const remote=remoteId&&(await get('remote',owner+'|'+job.type+'|'+remoteId))?.change;
    if (!remote||remote.deleted||remote.id!==remoteId||remote.type!==job.type) {
      errors.push('The Website entry for '+(local.title??local.name)+' is unavailable. Check its link under Import reading tabs.');
      continue;
    }
    const desired=job.desired;
    const current=Object.fromEntries(Object.keys(desired).map(key=>[key,remote.value[key]??null]));
    result.push({type:'sync',key:'sync|'+job.id,title:local.title??local.name,reason:job.error,local:desired,account:current,
      review:{id:job.id,collection,resourceId:job.resourceId??job.id,desired,revision:remote.revision,remoteId}});
  }
  return result;
}

async function positionCards(account) {
  const owner=accountKey(account);
  const pending=await settings('saved-reading-progress|'+owner+'|');
  const cards=[];
  for (const job of pending.filter(item=>item.state==='conflict')) {
    if (aniListUrl(job.observation?.resumeUrl)) continue;
    const source=await get('settings',job.sourceId);
    const entryId=source?.entryIds?.[0];
    if (!entryId) throw new Error('The local source for a saved position could not be verified.');
    const entry=await get('entries',entryId);
    if (!entry||entry.account&&entry.account.key!==owner) throw changed();
    const values=await reviewSavedReadingConflict(account,entryId,job.sourceKey);
    cards.push({type:'position',title:entry.title,key:'position|'+job.sourceKey,...values,
      review:{entryId,...values.review}});
  }
  return cards;
}

async function verifySync(account,decision,retry) {
  const {id,resourceId,collection,remoteId,desired,revision}=decision.review;
  if (retry&&decision.choice==='local') {
    const job=await get('outbox',id);
    if (job && !equal(job.desired,desired)) throw changed();
    if (job) await syncOne(id,account);
  }
  if (await get('outbox',id)) throw Error('The Website has not yet confirmed this edit. Retry verification.');
  if (!await pullAccount(account,fetch,Number.MAX_SAFE_INTEGER)) throw changed();
  const remote=(await get('remote',accountKey(account)+'|'+(collection?'collection':'tracking')+'|'+remoteId))?.change;
  const local=await get(collection?'collections':'entries',resourceId);
  if (!remote||remote.deleted||remote.id!==remoteId||remote.revision<revision||local?.account?.key!==accountKey(account)||
      local.account.baseRevision!==remote.revision||
      (collection?local.account.collectionId:local.account.trackingId)!==remoteId||
      decision.choice==='local'&&Object.keys(desired).some(key=>!equal(remote.value[key]??null,desired[key]??null))) throw changed();
}

export const readReadingIssues=account=>readDecisions(account,{issues:true});

export async function readDecisions(account,{issues=false}={}) {
  const owner=accountKey(account);
  const cards=[],errors=[];
  const attempt=async(label,read)=>{
    try { cards.push(...await read()); }
    catch (error) { errors.push(label+' · '+error.message); }
  };
  if (issues) {
    await attempt('Account edits',()=>syncCards(account,errors));
    await attempt('Reading positions',()=>positionCards(account));
  } else await attempt('Reading editions',()=>readEditionDecisions(account,errors));
  const pending=await settings(journal(owner));
  for (const item of pending) {
    if (!issues&&item.type!=='edition') continue;
    // If the server rejected the edit the real conflict is still present.
    if (cards.some(card=>card.key===item.key)) continue;
    try {
      if (item.type==='edition') await confirmEdition(account,item);
      else await verifySync(account,item,false);
      await remove(item.id);
    } catch (error) {
      if (issues) cards.push({type:'verification',title:item.title,key:item.key,reason:error.message,review:item.review});
      else errors.push('A saved choice needs verification. Open Import reading tabs → Reader rules and sync options → Refresh account checks to retry.');
    }
  }
  const deferred=new Set((await settings(decisions(owner))).filter(item=>item.deferred).map(item=>item.key));
  for (const card of cards) card.deferred=deferred.has(card.key);
  return {cards:cards.sort((a,b)=>Number(a.deferred)-Number(b.deferred)),errors};
}

export async function decideReading(account,{key,review,choice}) {
  const owner=accountKey(account);
  const {cards}=await readDecisions(account,{issues:choice==='verify'||!key.startsWith('edition|')});
  const card=cards.find(item=>item.key===key);
  // The retry read above may itself have verified an interrupted decision.
  if (!card&&choice==='verify'&&!await get('settings',journal(owner)+key)) return;
  if (!card||!equal(card.review,review)) throw changed();
  const deferId=decisions(owner)+key;
  const id=journal(owner)+key;
  if (choice==='defer'||choice==='return') {
    await put('settings',{id:deferId,key,deferred:choice==='defer'});
    return;
  }
  if (card.type==='verification'&&choice==='verify') {
    const pending=await get('settings',id);
    if (!pending) throw changed();
    if (pending.type==='edition') await confirmEdition(account,pending);
    else await verifySync(account,pending,true);
  } else if (card.type==='edition') {
    const target=card.choices.find(option=>option.choiceId===choice);
    if (!target&&!(card.canCreate&&choice==='new-page')&&!(card.canSeparate&&choice==='keep-separate')) throw changed();
    const reuse=target?.existingTrackingId?{reuseTrackingId:target.existingTrackingId}:{};
    const decision={id,key,choice,title:card.title,review,target:target?.mediaId,type:card.type,...reuse};
    await put('settings',decision);
    const {batchId,sourceKey,mediaId,revisions}=review;
    await readingBatchRequest(account,'/'+batchId+'/review',{method:'POST',payload:{sourceKey,choiceId:choice,mediaId,...revisions,...reuse}});
    await confirmEdition(account,decision);
  } else if (card.type==='sync'&&['local','remote'].includes(choice)) {
    const decision={id,key,choice,title:card.title,review,type:card.type};
    await put('settings',decision);
    await (review.collection?resolveCollectionConflict:resolveConflict)(review.resourceId,choice,account,review);
    await verifySync(account,decision,true);
  } else if (card.type==='position'&&['local','remote'].includes(choice)) {
    await reviewSavedReadingConflict(account,review.entryId,review.sourceKey,review,choice);
  } else throw changed();
  await remove(id);
  await remove(deferId);
}
