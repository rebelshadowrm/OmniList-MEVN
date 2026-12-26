import {accountKey,privateRulesForAccount,visibleToAccount} from './account-scope.js';
import {readGameInterests,readGameProof,readSavedWorkCapabilities,retryDelay,saveGameInterests} from './account.js';
import {describe} from './adapters.js';
import {all,get,put} from './db.js';
import {refreshInterestPages} from './game-interests.js';
import {sourceKey} from './game-source.js';
import {confirmedDetails,f95Visit,gameDetails} from './private-links.js';
import {automaticReadingStep,resolvedImportChoice,retryImport} from './reading-import.js';
import {parseReadingPosition,parseSeriesPage} from './reading-review.js';
import {gameDiscoveries} from './transfer.js';

const journal=owner=>'automatic-links|'+owner;
const preference=owner=>'automatic-link-preference|'+owner;
export const automaticEnabled=async owner=>(await get('settings',preference(owner)))?.enabled!==false;
const supported=(url,rules)=>parseReadingPosition(url,rules)||parseSeriesPage(url);
export async function recognizedNavigation(owner,url) {
  if (!url||!await automaticEnabled(owner)) return false;
  if (f95Visit(url)) return 'games';
  return supported(url,privateRulesForAccount(await get('settings','preferences'),owner))?'reading':false;
}

// Match URLs locally. A tab's document title, browsing history, cookies, tab
// group, and unrelated URLs never enter this journal or either account API.
export function recognizedTabs(tabs,rules,scope='all') {
  const capturedAt=new Date().toISOString();
  const reading={id:crypto.randomUUID(),capturedAt,windows:[],tabs:[]};
  const windows=new Set(),threads=new Map();
  for (const tab of tabs) {
    if (tab.incognito||tab.pendingUrl||!tab.url) continue;
    const thread=f95Visit(tab.url);
    if (thread) {
      if (scope==='reading') continue;
      if (!threads.has(thread.id)) threads.set(thread.id,new Set());
      threads.get(thread.id).add(tab.url);
    } else if (scope!=='games'&&supported(tab.url,rules)) {
      windows.add(tab.windowId);
      reading.tabs.push({windowId:tab.windowId,tabId:tab.id,url:tab.url,capturedAt});
    }
  }
  reading.windows=[...windows].map(id=>({id,type:'normal'}));
  return {reading,games:[...threads].map(([thread,links])=>({thread,links:[...links]}))};
}

async function scan(owner,scope,prior) {
  if (prior?.phase!=='done') scope='all';
  const rules=privateRulesForAccount(await get('settings','preferences'),owner);
  const {reading,games}=recognizedTabs(await chrome.tabs.query({windowType:'normal'}),rules,scope);
  // A new chapter must not fetch thousands of F95 interests again. Keep
  // the last result of the other category until it changes or sign-in.
  const job={id:journal(owner),lastImport:prior?.lastImport,reading,games,readingTabs:reading.tabs.length,threads:games.length,
    phase:'reading',checked:0,linked:0,interests:0,issues:[],decisions:[],startedAt:Date.now()};
  if (scope==='reading') {
    for (const key of ['threads','checked','linked','interests']) job[key]=prior[key];
    job.issues=prior.issues.filter(row=>row.kind==='game');
  } else if (scope==='games') {
    job.phase='games';
    job.readingTabs=prior.readingTabs;
    job.decisions=prior.decisions;
    job.issues=prior.issues.filter(row=>row.kind==='reading');
  }
  return job;
}

const issue=(item,reason)=>({kind:'game',title:describe(item.links[0]).title,url:item.links[0],reason});
async function prepareGames(account,job) {
  const owner=accountKey(account);
  const [capabilities,interests,entries]=await Promise.all([readSavedWorkCapabilities(account),
    readGameInterests(account,250),all('entries')]);
  if (capabilities?.gameInterests?.revision!==1||!capabilities.gameInterests.planToPlay)
    throw Error('Update the Website to add games to Plan to Play.');
  const ignored=new Set(),seen=new Set(),disputed=new Set();
  for (const entry of entries.filter(row=>visibleToAccount(row,owner))) {
    for (const key of entry.identities??[]) {
      if (entry.gameReview==='dismissed'||entry.account?.deleted) ignored.add(key);
      if (seen.has(key)||entry.kind!=='game'||entry.account?.conflict) disputed.add(key);
      seen.add(key);
    }
  }
  job.games=job.games.filter(item=>{
    const key=sourceKey('F95',item.thread),known=interests.get(key);
    if (ignored.has(key)||known?.state==='ignored') return false;
    if (known?.conflict||disputed.has(key)) {
      job.issues.push(issue(item,'Check the conflicting F95 links before adding this thread.'));
      return false;
    }
    const saved=new Set(known?.details?.links??[]);
    if (known?.trackingId&&item.links.every(link=>saved.has(link))) {
      if (known.verified) job.linked++;
      else job.interests++;
      return false;
    }
    if (new Set([...saved,...item.links]).size>50) {
      job.issues.push(issue(item,'Choose up to 50 links for this thread in F95 Tabs.'));
      return false;
    }
    return true;
  });
  job.checked=job.threads-job.games.length;
  job.receipts=[];
}

async function compareGames(account,job) {
  const rows=job.games.slice(0,job.limit??25);
  const proof=await readGameProof(account,rows.map(item=>item.thread));
  const records=[],details=[];
  let bytes=0,consumed=0,missing=0;
  for (const game of rows) {
    const evidence=proof.get(game.thread);
    if (evidence.state==='missing'&&++missing>3) break;
    if (evidence.state==='ambiguous') {
      job.issues.push(issue(game,'The account has competing or unverified F95 references. Check F95 Tabs.'));
    } else {
      const title=describe(game.links[0]).title.slice(0,240);
      const entry={id:crypto.randomUUID(),title,identities:[sourceKey('F95',game.thread)],createdAt:job.reading.capturedAt};
      const detail=gameDetails({title,sources:[{externalId:game.thread}]},game.links.map(url=>({url})),entry.createdAt);
      const length=new TextEncoder().encode(JSON.stringify([entry,detail])).length;
      if (records.length&&bytes+length>360000) break;
      bytes+=length;
      records.push(entry);
      details.push(detail);
    }
    consumed++;
  }
  if (records.length) job.pending={content:gameDiscoveries(records),details,key:crypto.randomUUID()};
  job.games.splice(0,consumed);
  job.checked+=consumed;
}

async function writeGames(account,job) {
  const {content,key,details}=job.pending;
  const result=await saveGameInterests(account,content,key,details,true);
  if (result?.ownerId!==account.userId||!Array.isArray(result.rows)||result.rows.length!==details.length)
    throw Error('Waiting for an account receipt for My List.');
  for (const {externalId,links} of details) {
    const matches=result.rows.filter(row=>row.provider==='F95'&&row.externalId===externalId);
    if (matches.length!==1||!matches[0].id||!Number.isSafeInteger(matches[0].revision))
      throw Error('Waiting for the exact F95 thread receipt.');
    const {id,revision}=matches[0];
    job.receipts.push({id,externalId,revision,links});
  }
  delete job.pending;
}

async function verifyGames(account,job) {
  const {rows}=await refreshInterestPages(account);
  const current=new Map(rows.map(row=>[row.externalId,row]));
  for (const receipt of job.receipts) {
    const row=current.get(receipt.externalId);
    if (!row||row.id!==receipt.id||row.revision<receipt.revision) throw Error('Waiting for the saved F95 pages.');
    if (row.state==='ignored') continue;
    if (row.conflict!==false||!confirmedDetails(row,{links:receipt.links,fields:{}})) {
      job.issues.push(issue(receipt,'Check the saved return links in F95 Tabs.'));
    } else if (row.trackingId&&row.mediaId&&row.verified) job.linked++;
    else if (row.trackingId&&row.mediaId) job.interests++;
    else job.issues.push(issue(receipt,'Check the game on My List.'));
  }
}

function finish(job) {
  if (job.catalogPending) {
    delete job.catalogPending;
    delete job.receipts;
    job.phase='reading';
    return;
  }
  job.phase='done';
  job.finishedAt=Date.now();
  // Keep a summary and actionable conflicts, never an archive of these tabs.
  for (const key of ['reading','games','receipts','pending']) delete job[key];
}
export async function automaticStatus(owner) {
  const enabled=await automaticEnabled(owner);
  const {phase,readingTabs,threads,checked,linked,interests,issues=[],decisions=[],message,retryAt,finishedAt,batches,lastImport,readingUpdate}=
    (await get('settings',journal(owner)))??{};
  return {enabled,phase,readingTabs,threads,checked,linked,interests,issues,choices:decisions.length,message,retryAt,finishedAt,batches,lastImport,readingUpdate};
}
export async function resolvedAutomaticChoice(owner,sourceKey) {
  await resolvedImportChoice(owner,sourceKey);
  const job=await get('settings',journal(owner));
  if (!job?.decisions?.includes(sourceKey)) return;
  job.decisions=job.decisions.filter(key=>key!==sourceKey);
  await put('settings',job);
}
export async function startAutomatic(owner,enabled,scope='all') {
  if (typeof enabled==='boolean') await put('settings',{id:preference(owner),enabled});
  if (!await automaticEnabled(owner)) return false;
  const job=await get('settings',journal(owner));
  if (job?.phase==='blocked') await retryImport(owner);
  if (job&&!['done','blocked'].includes(job.phase)) {
    job.again=job.again&&job.again!==scope?'all':scope;
    await put('settings',job);
  } else if (job?.pending) {
    // Preserve the immutable request key if the Website may have committed it.
    job.phase='games';
    job.failures=0;
    job.again='all';
    await put('settings',job);
  } else await put('settings',await scan(owner,scope,job));
  return true;
}

// One checkpoint per tick allows disconnects and manual operations to run
// between batches. A lost response retries the same owner-bound request.
export async function automaticStep(account) {
  const owner=accountKey(account);
  if (!await automaticEnabled(owner)) return;
  const job=await get('settings',journal(owner));
  if (!job||['done','blocked'].includes(job.phase)) return;
  if (job.retryAt>Date.now()) return job.retryAt-Date.now();
  delete job.retryAt;
  delete job.message;
  try {
    if (job.phase==='reading'||job.catalogPending) {
      const part=await automaticReadingStep(account,job.reading);
      const refreshed=job.batches?.sent!==part.batches?.sent||job.batches?.remaining!==part.batches?.remaining;
      if (refreshed) job.readingUpdate=Date.now();
      job.batches=part.batches;
      if (part.batches?.accepted) job.lastImport=part.batches.importId;
      if (part.message) job.message=part.message;
      job.decisions=part.decisions??[];
      if (!part.complete&&part.batches?.remaining&&part.batches.sent>=part.batches.total&&job.games.length) {
        job.catalogPending=true;
        job.phase='games';
      } else if (job.phase==='reading'&&!part.complete&&part.retryAt) job.retryAt=part.retryAt;
      if (part.complete) {
        if (part.readerDelay) {
          job.again=job.again==='games'?'all':job.again??'reading';
          job.readerDelay=part.readerDelay;
        }
        delete job.catalogPending;
        job.issues.push(...part.issues);
        job.phase='games';
        if (!job.games.length&&!job.pending&&!job.receipts?.length) finish(job);
      }
    }
    if (job.phase==='games') {
      if (job.pending) await writeGames(account,job);
      else if (!job.receipts) await prepareGames(account,job);
      else if (job.games.length) await compareGames(account,job);
      else {
        if (job.receipts.length) await verifyGames(account,job);
        finish(job);
      }
    }
    job.failures=0;
  } catch (error) {
    // One invalid thread must not block the rest of the account. The
    // Website rejects the entire invalid request before starting writes.
    if (job.pending&&[400,409,413,422].includes(error.status)) {
      const retry=job.pending.details.map(({externalId,links})=>({thread:externalId,links}));
      if (retry.length===1) job.issues.push(issue(retry[0],'The Website could not accept this F95 link.'));
      else {
        job.limit=Math.ceil(retry.length/2);
        job.games.unshift(...retry);
        job.checked-=retry.length;
      }
      delete job.pending;
    } else {
      job.message=error.message||'The Website could not be reached.';
      job.failures=(job.failures??0)+1;
      if ([401,403,404,409,422].includes(error.status)||job.failures>=5&&error.status!==429) {
        if (job.phase==='reading'&&job.games.length&&!error.importBlocked) {
          job.issues.push({kind:'reading',title:'Reading tabs',reason:job.message});
          job.phase='games';
          job.failures=0;
        } else job.phase='blocked';
      } else job.retryAt=Date.now()+retryDelay(error,job.failures-1);
    }
  }
  if (job.phase==='done'&&job.again) {
    const next=await scan(owner,job.again,job);
    if (job.readerDelay>200) {
      next.retryAt=Date.now()+job.readerDelay;
      next.message='MangaK paused lookups. Remaining titles will retry automatically.';
    }
    await put('settings',next);
    return job.readerDelay||200;
  }
  await put('settings',job);
  if (!['done','blocked'].includes(job.phase)) return Math.max(150,(job.retryAt??0)-Date.now());
}
