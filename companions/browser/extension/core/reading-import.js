import {accountKey,privateRulesForAccount} from './account-scope.js';
import {readingBatchRequest,retryDelay} from './account.js';
import {get,transaction} from './db.js';
import {readReadingShelf} from './linked-reading.js';
import {legacyReadingStep,nextChunk,readingCandidates,verifyChunk} from './reading-review.js';

const journal=owner=>'reading-import|'+owner;
const running=new Map();
const objectId=value=>typeof value==='string'&&/^[a-f0-9]{24}$/.test(value);
const problem=()=>new Error('The reading import result does not match the submitted entries.');

// Submit one source series once, including all its positions. The server can
// process any connector independently of the numbered submission order.
export function groupReadingBatches(rows,importId) {
  const groups=new Map(),parts=[];
  for (const row of rows) {
    if (!['preview','series','unmatched'].includes(row.state)) continue;
    const origin=new URL(row.capture.source.resumeUrl).origin;
    const group=groups.get(origin)??[];
    group.push({...row,importId,state:'queued'});
    groups.set(origin,group);
  }
  for (const group of groups.values()) while (group.length) {
    const chunk=nextChunk(group);
    group.splice(0,chunk.length);
    parts.push(chunk);
  }
  return parts;
}

async function openTickets(account) {
  const keys=new Set();
  let after;
  do {
    const page=await readingBatchRequest(account,'/library?decisions=1'+(after?'&after='+after:''));
    if (page.ownerId!==account.userId||!Array.isArray(page.rows)||page.next&&after&&page.next<=after) throw problem();
    for (const row of page.rows) keys.add(row.capture.sourceKey);
    after=page.next;
  } while (after);
  return keys;
}

async function prepare(account,owner,archive) {
  const [shelf,existing,[settings,sources,edits]]=await Promise.all([
    readReadingShelf(account),openTickets(account),transaction(['settings'],'readonly',store=>Promise.all([
      store('settings').get('preferences'),store('settings').prefixed('reading-batch|'+owner+'|source|'),
      store('settings').prefixed('saved-reading-progress|'+owner+'|')
    ]))
  ]);
  const scan={};
  const rows=await readingCandidates(owner,archive,shelf,{scan,entries:[],rules:privateRulesForAccount(settings,owner),
    sources,edits,automatic:true});
  for (const row of rows) if (existing.has(row.sourceKey)) row.state='decision';
  const importId=archive.id;
  const parts=groupReadingBatches(rows,importId);
  const plan={id:journal(owner),owner,importId,readerDelay:scan.deferred?(scan.throttled||200):0,archive:{id:archive.id},sent:0,total:parts.length,
    entries:parts.reduce((n,chunk)=>n+chunk.length,0),accepted:0,parts:[],results:{},submit:{},listen:{},
    issues:rows.filter(r=>r.state==='held').map(({title,reason,url})=>({title,reason,url,kind:'reading'})),
    decisions:rows.filter(r=>r.state==='decision').map(row=>row.sourceKey)};
  await transaction(['settings'],'readwrite',async store=>{
    const table=store('settings');
    for (const [index,chunk] of parts.entries()) {
      const id=plan.id+'|'+importId+'|'+(index+1);
      plan.parts.push({id,key:crypto.randomUUID(),count:chunk.length});
      await table.put({id,chunk});
    }
    await table.put(plan);
  });
  return plan;
}

// Both lanes run outside the account command queue. Only checkpoint updates
// share an IndexedDB transaction, so a late response cannot undo another lane.
async function update(plan,change) {
  await transaction(['settings'],'readwrite',async store=>{
    const table=store('settings'),live=await table.get(plan.id);
    if (live?.importId!==plan.importId||live.finished) return;
    await change(live,table);
    await table.put(live);
  });
}
async function submit(account,plan) {
  const part=plan.parts[plan.sent];
  const {chunk}=await get('settings',part.id);
  const batchNumber=plan.sent+1;
  const payload={savedWorkRevision:1,queueProviders:true,importId:plan.importId,
    batchNumber,totalBatches:plan.total,totalEntries:plan.entries,captures:chunk.map(row=>row.capture)};
  const ack=await readingBatchRequest(account,'',{method:'POST',payload,key:part.key});
  if (ack.importId!==plan.importId||!objectId(ack.batchId)||ack.batchNumber!==batchNumber||
      ack.totalBatches!==plan.total||ack.totalEntries!==plan.entries||ack.total!==chunk.length||
      ack.acceptedThrough!==plan.accepted+chunk.length) throw problem();
  await update(plan,live=>{
    live.parts[plan.sent].batchId=ack.batchId;
    live.sent=batchNumber;
    live.accepted=ack.acceptedThrough;
    live.submit={};
  });
}

async function receive(account,plan) {
  let after=0;
  do {
    const page=await readingBatchRequest(account,'/imports/'+plan.importId+'?summary=1&after='+after);
    if (page.ownerId!==account.userId||page.importId!==plan.importId||page.totalEntries!==plan.entries||
        page.totalBatches!==plan.total||!Array.isArray(page.batches)||!page.batches.length||
        page.next!=null&&(!Number.isInteger(page.next)||page.next<=after)) throw problem();
    for (const batch of page.batches) {
      const {batchNumber,batchId,resultVersion}=batch;
      if (batchNumber>plan.sent) break; // Its acknowledgement is still in flight.
      const part=plan.parts[batchNumber-1];
      if (!part||part.batchId!==batchId||!Number.isSafeInteger(resultVersion)) throw problem();
      if (!resultVersion||part.version>=resultVersion) continue;
      const {chunk}=await get('settings',part.id);
      const receipt=await readingBatchRequest(account,'/'+batchId);
      if (receipt.importId!==plan.importId||receipt.batchId!==batchId||receipt.batchNumber!==batchNumber||
          receipt.resultVersion<resultVersion||receipt.outcomes.length!==chunk.length) throw problem();
      const outcomes=[],rows=[];
      for (const outcome of receipt.outcomes) {
        const row=chunk.find(item=>item.sourceKey===outcome.sourceKey);
        if (!row) throw problem();
        if (['queued','deferred'].includes(outcome.state)) continue;
        const previous=plan.results[row.sourceKey];
        if (previous&&previous.state!=='decision') continue;
        rows.push(row);
        outcomes.push(outcome);
      }
      await verifyChunk(account,plan,rows,{batchId,outcomes},true);
      await update(plan,live=>{
        live.parts[batchNumber-1].version=receipt.resultVersion;
        for (const row of rows) {
          if (live.results[row.sourceKey]?.resolved) continue;
          live.results[row.sourceKey]={state:row.state,mediaId:row.mediaId};
          if (row.state==='failed'||row.state==='held') live.issues.push({
            kind:'reading',title:row.title,url:row.url,reason:row.reason});
        }
      });
    }
    after=page.next;
  } while (after&&after<plan.sent);
  await update(plan,live=>{live.listen={retryAt:Date.now()+1200};});
}

function launch(account,plan,lane,work) {
  const id=plan.id+'|'+lane;
  if (running.has(id)||plan[lane].retryAt>Date.now()||plan[lane].blocked) return;
  const task=work(account,plan).catch(error=>update(plan,live=>{
    const failures=(live[lane].failures??0)+1;
    live[lane]={failures,message:error.message,blocked:[400,401,403,404,409,413,422].includes(error.status),
      retryAt:Date.now()+retryDelay(error,failures-1)};
  })).finally(()=>running.delete(id));
  running.set(id,task);
  // A failed local checkpoint will be retried from the last durable cursor.
  task.catch(()=>{});
}

export async function retryImport(owner) {
  const plan=await get('settings',journal(owner));
  if (plan&&!plan.finished) await update(plan,live=>{live.submit={};live.listen={};});
}

export async function resolvedImportChoice(owner,sourceKey) {
  const plan=await get('settings',journal(owner));
  if (plan&&!plan.finished) await update(plan,live=>{
    if (live.finished) return;
    live.decisions=live.decisions.filter(key=>key!==sourceKey);
    if (live.results[sourceKey]) live.results[sourceKey]={state:'saved',resolved:true};
  });
}

export async function automaticReadingStep(account,archive) {
  const owner=accountKey(account);
  let plan=await get('settings',journal(owner));
  if (plan?.finished) {
    if (plan.importId===archive.id) return plan.finished;
    plan=null;
  }
  if (!plan) {
    const opening=running.get(journal(owner));
    if (opening?.error) {
      running.delete(journal(owner));
      throw opening.error;
    }
    if (opening) return {complete:false,retryAt:Date.now()+300};
    const legacy=await legacyReadingStep(account,archive);
    if (legacy) return legacy;
    if (!archive.tabs.length) return {complete:true,count:0,issues:[]};
    // The initial shelf can span many pages. Leave the panel and conflict
    // API responsive while the scan collects existing account associations.
    const task=prepare(account,owner,archive).then(()=>running.delete(journal(owner)),
      error=>running.set(journal(owner),{error}));
    running.set(journal(owner),task);
    return {complete:false,retryAt:Date.now()+300};
  }
  const results=Object.entries(plan.results);
  const remaining=plan.entries-results.length;
  const complete=plan.sent===plan.total&&!remaining;
  const decisions=[...plan.decisions,...results.filter(([,r])=>r.state==='decision').map(([key])=>key)];
  if (plan.sent<plan.total) launch(account,plan,'submit',submit);
  if (plan.accepted>results.length) launch(account,plan,'listen',receive);
  const blocked=[plan.submit,plan.listen].find(lane=>lane.blocked);
  if (blocked) throw Object.assign(Error(blocked.message),{status:409,importBlocked:true});
  const result={complete,decisions,issues:plan.issues,readerDelay:plan.readerDelay,
    batches:{importId:plan.importId,sent:plan.sent,total:plan.total,remaining,entries:plan.entries,
      received:results.length,accepted:plan.accepted},
    message:plan.submit.message||plan.listen.message,
    retryAt:Date.now()+(plan.sent<plan.total?150:650)};
  if (complete) await transaction(['settings'],'readwrite',async store=>{
    const table=store('settings');
    for (const part of plan.parts) await table.delete(part.id);
    // Suspension between cleanup and the outer scan checkpoint must not replay
    // a completed import with newly generated idempotency keys.
    await table.put({id:plan.id,importId:plan.importId,finished:result});
  });
  return {...result,complete:complete&&plan.importId===archive.id};
}
