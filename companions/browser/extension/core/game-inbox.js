import {accountKey,readDesktopInventory,readFreshGameTracking,readGameProof} from './account.js';
import {digest,now,validateArchive} from './archive.js';
import {CLEANUP_QUALIFIED,currentCleanupState,currentWatch,ineligible,inspectBrowser,protectionReason,
  removeAndCheck,sessionId,survivingDuplicate,watchInbox} from './browser.js';
import {get,put,transaction} from './db.js';
import {sourceKey} from './game-source.js';
import {confirmedLocal,inspectGames,makeSave,submitGame,verifyGame} from './inbox-evidence.js';
import {groupKey,indexGroups} from './keep-open.js';
import {saveArchive} from './library.js';
import {linkedStatus} from './linked-account.js';
import {f95Visit} from './private-links.js';

const modes=['duplicates','tracked','installed','planning','archived'];
const planId=account=>'gameInbox|'+accountKey(account);
const backupKey=id=>'gameRecovery|'+id;
const receiptKey=id=>'game-inbox|'+id;
const lifetime=600000;
const stale='Generate a fresh F95 Tabs preview.';
const expires=plan=>Date.now()-plan.created>lifetime;
async function requireOwner(account) {
  const linked=(await linkedStatus()).account;
  if (!linked||accountKey(linked)!==accountKey(account)) throw Error('The linked account changed. Reopen F95 Tabs.');
}
function validScope(scope) {
  if (!scope || typeof scope!=='object' || Object.keys(scope).some(k=>!['windowId','groupId'].includes(k)) ||
      (scope.windowId!==undefined && !Number.isSafeInteger(scope.windowId)) ||
      (scope.groupId!==undefined && (!Number.isSafeInteger(scope.groupId)||scope.windowId===undefined))) {
    throw Error('Select all normal windows, one window or one stack.');
  }
  return scope;
}
function currentReason(tab,groups,current) {
  const live=current.live.get(tab.tabId);
  const blocked=protectionReason(tab,groups,current)||ineligible(tab,live);
  if (!blocked) return;
  if (tab.pinned||live?.pinned) return 'Pinned tab.';
  if (live?.active) return 'Active tab in this window.';
  if (tab.pendingUrl||live?.pendingUrl||live?.status==='loading') return 'Page is still loading.';
  return blocked;
}
function visits(tabs,groups,current) {
  const equivalent=new Map(),copies=new Map(),reasons=new Map();
  for (const tab of tabs) {
    const visit=f95Visit(tab.url);
    if (!visit) continue;
    const reason=currentReason(tab,groups,current);
    if (reason) reasons.set(tab.tabId,reason);
    if (visit.deep) continue;
    if (!equivalent.has(visit.group)) equivalent.set(visit.group,[]);
    equivalent.get(visit.group).push(tab);
  }
  for (const set of equivalent.values()) {
    const stable=set.filter(t=>survivingDuplicate(t,current.live.get(t.tabId)));
    // Prefer a protected survivor. Never use a loading or unavailable tab.
    const survivor=stable.find(t=>reasons.has(t.tabId))??stable[0];
    for (const tab of stable) if (tab!==survivor&&!reasons.has(tab.tabId)) copies.set(tab.tabId,survivor);
  }
  return {copies,reasons};
}

async function inspect(account,scope) {
  validScope(scope);
  await requireOwner(account);
  const archive=await inspectBrowser();
  const groups=indexGroups(archive.groups);
  const windows=new Map(archive.windows.filter(w=>w.type==='normal').map(w=>[w.id,{id:w.id,count:0,groups:[]}]));
  const tabs=[],byThread=new Map();
  for (const tab of archive.tabs) {
    const win=windows.get(tab.windowId),visit=f95Visit(tab.url);
    if (!win||!visit) continue;
    win.count++;
    const stack=groups.get(groupKey(tab.windowId,tab.groupId))?.title;
    if (tab.groupId>=0) {
      let group=win.groups.find(group=>group.id===tab.groupId);
      if (!group) win.groups.push(group={id:tab.groupId,title:stack||'Unnamed stack',count:0});
      group.count++;
    }
    if (scope.windowId!==undefined && scope.windowId!==tab.windowId ||
        scope.groupId!==undefined && scope.groupId!==tab.groupId) continue;
    tabs.push(tab);
    if (!byThread.has(visit.id)) byThread.set(visit.id,[]);
    byThread.get(visit.id).push(tab);
  }
  const {info,warnings,comparison}=await inspectGames(account,[...byThread.keys()]);
  const current=await currentCleanupState();
  const {copies,reasons}=visits(tabs,groups,current);
  const counts={duplicates:copies.size,tracked:0,installed:0,planning:0,review:0,preserved:0};
  const rows=[];
  for (const [thread,list] of byThread) {
    const {proof,state,reason,actions}=info.get(thread);
    const occurrences=list.map(({tabId,windowId,groupId,url,title})=>({tabId,windowId,groupId,url,title,
      stack:groups.get(groupKey(windowId,groupId))?.title??'',deep:f95Visit(url).deep,
      ...(copies.has(tabId)&&{duplicateOf:copies.get(tabId).tabId}),
      ...(reasons.has(tabId)&&{protected:reasons.get(tabId)})}));
    const ordinary=occurrences.filter(o=>!o.protected&&!o.deep&&!copies.has(o.tabId)).length;
    const choices=ordinary?[...actions]:[];
    if (occurrences.some(o=>copies.has(o.tabId))) choices.unshift('duplicates');
    if (!actions.length) counts.review+=ordinary;
    for (const name of actions) counts[name]=(counts[name]??0)+ordinary;
    counts.preserved+=occurrences.filter(o=>o.protected||o.deep).length;
    rows.push({thread,key:sourceKey('F95',thread),title:proof?.title||list[0].title||'F95 thread '+thread,
      state,reason,actions:choices,occurrences});
  }
  await requireOwner(account);
  return {view:{scope,windows:[...windows.values()].filter(w=>w.count),tabs:tabs.length,games:rows.length,
    rows,counts,warnings,comparison},archive,info,copies,reasons};
}

export async function scanInbox(account,scope={}) {
  return (await inspect(account,scope)).view;
}

async function protectArchive(archive,owner) {
  if (chrome.storage.local.setAccessLevel) await chrome.storage.local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});
  const record=await saveArchive(archive,false,{liveCapture:true,owner});
  const key=backupKey(archive.id);
  await chrome.storage.local.set({[key]:{archive,checksum:record.checksum,owner}});
  await checkCopies(archive.id,owner,record.checksum);
  await put('archives',{...record,gameInbox:true,recoveryVerifiedAt:now()});
  return record.checksum;
}

async function checkCopies(id,owner,checksum) {
  const key=backupKey(id);
  const [record,local]=await Promise.all([get('archives',id),chrome.storage.local.get(key)]);
  const backup=local[key];
  if (record?.account?.key!==owner||!record.liveCapture||backup?.owner!==owner||
      record.checksum!==checksum||backup.checksum!==checksum||record.archive?.id!==id||
      await digest(validateArchive(record.archive))!==checksum||await digest(validateArchive(backup.archive))!==checksum) {
    throw Error('F95 Tabs recovery could not be verified. Keep these tabs open.');
  }
  return record.archive;
}

export async function readInboxRecovery(account,id,primary) {
  await requireOwner(account);
  let archive;
  if (primary?.gameInbox&&primary.recoveryVerifiedAt&&primary.account?.key===accountKey(account)&&
      primary.archive?.id===id&&await digest(primary.archive)===primary.checksum) archive=validateArchive(primary.archive);
  else {
    const key=backupKey(id);
    const copy=(await chrome.storage.local.get(key))[key];
    if (!copy||copy.owner!==accountKey(account)||copy.archive?.id!==id||
        await digest(validateArchive(copy.archive))!==copy.checksum) throw Error('This recovery copy is unavailable.');
    archive=copy.archive;
  }
  // Keep both complete copies. A finished cleanup restores only the tabs it
  // closed. An interrupted removal may need recovery even before its last write.
  const receipt=await get('receipts',receiptKey(id));
  if (!receipt) return archive;
  if (receipt.kind!=='game-inbox'||receipt.archiveId!==id||receipt.account?.key!==accountKey(account)) throw Error(stale);
  const restore=new Set(receipt.tabs.filter(row=>row.state==='closed'||row.state==='error'||
    (!receipt.finishedAt&&row.state==='selected')).map(row=>row.tabId));
  const tabs=archive.tabs.filter(tab=>restore.has(tab.tabId));
  return {...archive,tabs,windows:archive.windows.filter(w=>tabs.some(tab=>tab.windowId===w.id)),
    groups:archive.groups.filter(g=>tabs.some(tab=>tab.windowId===g.windowId&&tab.groupId===g.id))};
}

function preview(plan) {
  const eligible=[],kept=[],save=[];
  for (const {thread,action,verified} of plan.tasks) {
    save.push({thread,action,title:plan.titles[thread],verified:!!verified});
  }
  for (const candidate of plan.candidates) {
    const {tabId,thread,action,url,reason,stack,windowId,groupId}=candidate;
    const common={tabId,thread,title:plan.titles[thread],url,stack,windowId,groupId};
    const task=plan.tasks.find(t=>t.thread===thread);
    if (!reason && action==='planning' && task?.verified && task.keepOpen) {
      kept.push({...common,reason:'Saved to My List. The Desktop installation check is incomplete.'});
    } else if (reason||action!=='duplicates'&&task&&!task.verified) {
      kept.push({...common,reason:reason||task.error||(plan.approved?'Waiting for verified enrollment.':'Save and verify before closing.')});
    } else eligible.push({...common,action});
  }
  const {token,phase,retryAt,archiveId,scope}=plan;
  return {token,phase,scope,eligible,kept,save,retryAt,archiveId,warnings:plan.warnings};
}

export async function planInbox(account,scope={},actions,selection) {
  if (!CLEANUP_QUALIFIED||!Array.isArray(actions)||!actions.length||actions.some(action=>!modes.includes(action))||
      selection!==undefined&&(!Array.isArray(selection)||!selection.length||selection.some(id=>typeof id!=='string'))) {
    throw Error('Choose an F95 Tabs action and at least one game.');
  }
  const previous=await get('settings',planId(account));
  if (previous?.phase==='pending') throw Error('Finish or discard the pending game plan first.');
  const {view,archive,info,copies,reasons}=await inspect(account,scope);
  const selected=new Set(selection??view.rows.map(row=>row.thread));
  if (view.rows.filter(row=>selected.has(row.thread)).length!==selected.size) throw Error('The open threads changed. Scan again.');
  const plan={id:planId(account),owner:accountKey(account),created:Date.now(),scope,token:crypto.randomUUID(),
    candidates:[],titles:{},tasks:[],proofs:{},local:{},session:archive.source.session,phase:'ready',warnings:view.warnings};
  for (const row of view.rows) {
    const {thread,title}=row;
    plan.titles[thread]=title;
    if (!selected.has(thread)) {
      for (const {tabId,url,windowId,groupId,stack} of row.occurrences) {
        plan.candidates.push({tabId,thread,url,windowId,groupId,stack,
          reason:row.state==='review'?row.reason:'Not selected.'});
      }
      continue;
    }
    const evidence=info.get(thread);
    const action=actions.includes('planning')&&row.actions.includes('planning')?'planning':
      evidence.actions.find(action=>row.actions.includes(action)&&actions.includes(action));
    if (action&&action!=='archived'&&row.state!=='tracked') {
      const task=await makeSave(thread,action,evidence.local);
      if (action==='planning'&&!view.comparison.complete) task.keepOpen=true;
      plan.tasks.push(task);
    }
    if (action==='archived'||action&&row.state==='tracked') plan.proofs[thread]=evidence.proof;
    if (action==='installed') plan.local[thread]=evidence.local;
    for (const {tabId,url,deep,windowId,groupId,stack} of row.occurrences) {
      const survivor=actions.includes('duplicates')&&copies.get(tabId);
      const reason=reasons.get(tabId)||(!survivor&&deep?'Preserve this page or post link.':
        !survivor&&copies.has(tabId)?'Close duplicates was not selected.':
        !survivor&&!action?(actions.includes('duplicates')&&row.actions.includes('duplicates')?
          'Keep one open copy of this thread.':row.state==='review'?row.reason:'This action was not selected.'):undefined);
      plan.candidates.push({tabId,thread,url,windowId,groupId,stack,reason,action:survivor?'duplicates':action,...(survivor&&{survivor})});
    }
  }
  if (plan.tasks.length) plan.phase='prepare';
  const targets=new Set(plan.candidates.filter(row=>!row.reason).map(row=>row.tabId));
  if (targets.size) {
    archive.tabs=archive.tabs.filter(t=>targets.has(t.tabId));
    archive.windows=archive.windows.filter(w=>archive.tabs.some(t=>t.windowId===w.id));
    archive.groups=archive.groups.filter(g=>archive.tabs.some(t=>t.windowId===g.windowId&&t.groupId===g.id));
    plan.archiveId=archive.id;
    plan.checksum=await protectArchive(archive,plan.owner);
    await watchInbox(plan.token,[...new Set([...targets,...plan.candidates.flatMap(c=>c.survivor?[c.survivor.tabId]:[])])]);
  }
  await requireOwner(account);
  await put('settings',plan);
  return preview(plan);
}

async function getPlan(account,token) {
  await requireOwner(account);
  const plan=await get('settings',planId(account));
  if (!plan||plan.owner!==accountKey(account)||plan.token!==token) throw Error(stale);
  return plan;
}
export async function discardInbox(account,token) {
  await getPlan(account,token);
  await transaction(['settings'],'readwrite',async store=>{
    const settings=store('settings');
    if ((await settings.get(planId(account)))?.token===token) await settings.delete(planId(account));
  });
}

async function localReason(plan,thread,action,pc,saving=false) {
  const row=pc?.records.get(thread);
  if (row?.ambiguous||row?.saveOnly) return 'A Desktop ambiguity or save-only trace needs review.';
  if (action==='installed'&&(!confirmedLocal(row)||await digest(row)!==await digest(plan.local[thread]))) {
    return 'The Desktop installation or play evidence changed or expired.';
  }
  if (action==='planning'&&row) return 'Desktop found a possible match. Review it before adding this game.';
  if (action==='planning'&&!saving&&(!pc?.complete||plan.tasks.some(t=>t.thread===thread&&t.keepOpen))) {
    return 'The Desktop installation check is incomplete. Keep this tab open.';
  }
}

async function advance(account,plan) {
  // One provider operation per turn. A 429 or uncertain response survives
  // service-worker suspension without changing the approved payload.
  const pending=plan.tasks.find(task=>!task.error&&!task.binding);
  if (pending) {
    try {
      const pc=await readDesktopInventory(account).catch(()=>null);
      if (pending.action==='planning'&&!pc?.complete) pending.keepOpen=true;
      pending.error=await localReason(plan,pending.thread,pending.action,pc,true);
      if (!pending.error&&!pending.attempts) {
        const before=(await readGameProof(account,[pending.thread])).get(pending.thread);
        if (before.state!=='missing'&&!(before.state==='available'&&before.pageReady)) {
          pending.error='The Website record changed. Check the new match before saving.';
        }
      }
      await requireOwner(account);
      if (!pending.error) await submitGame(account,pending);
    } catch {
      pending.error='Current evidence is unavailable. Sync both apps and preview again.';
    }
    await put('settings',plan);
  }
  const next=plan.tasks.find(task=>!task.error&&!task.binding);
  if (next) {
    plan.retryAt=Math.max(Date.now()+3200,next.retryAt||0);
    await put('settings',plan);
    return preview(plan);
  }
  const saved=plan.tasks.filter(task=>task.binding&&!task.error);
  if (saved.length) {
    try {
      const [proofs,rows]=await Promise.all([readGameProof(account,saved.map(t=>t.thread)),readFreshGameTracking(account)]);
      const tracking=new Map(rows.map(row=>[row.id,row]));
      for (const task of saved) {
        const proof=proofs.get(task.thread);
        task.error=await verifyGame(account,proof,task,tracking).catch(()=>'Could not verify the source or history.');
        if (!task.error) {
          task.verified=true;
          plan.proofs[task.thread]=proof;
        }
      }
    } catch {
      for (const task of saved) task.error='Unable to verify persisted game data. Scan again.';
    }
  }
  await requireOwner(account);
  plan.phase='ready';
  delete plan.retryAt;
  await put('settings',plan);
  return preview(plan);
}

export async function applyInbox(account,token) {
  const plan=await getPlan(account,token);
  if (expires(plan)||plan.session!==await sessionId()||plan.phase!=='prepare') throw Error(stale);
  if (plan.archiveId) await checkCopies(plan.archiveId,plan.owner,plan.checksum);
  plan.approved=true;
  plan.phase='pending';
  await put('settings',plan);
  return advance(account,plan);
}

export async function resumeInbox(account) {
  const plan=await get('settings',planId(account));
  if (!plan?.approved||plan.owner!==accountKey(account)) return null;
  await requireOwner(account);
  const result=plan.phase==='pending' && !(plan.retryAt>Date.now())?await advance(account,plan):preview(plan);
  if (result.phase==='ready'&&(expires(plan)||plan.session!==await sessionId())) {
    result.stale=true;
    result.kept.push(...result.eligible.map(tab=>({...tab,reason:stale})));
    result.eligible=[];
  }
  return result;
}

async function proofReason(account,plan,candidate,tracking,batch) {
  const {thread,action}=candidate;
  if (action==='duplicates') {
    // Even without enrollment, a live authenticated read must bind this
    // preview to the current owner. Missing PC coverage is allowed here.
    if (!batch.inventory) batch.inventory=readDesktopInventory(account);
    await batch.inventory;
    return;
  }
  if (action==='archived') {
    if (!batch.pages) batch.pages=readGameProof(account,batch.threads);
    const page=(await batch.pages).get(thread);
    if (page?.state!=='available'||!page.watchlist?.id||!page.pageReady||
        await digest(page)!==await digest(plan.proofs[thread])) return 'Saved game changed. Preview again.';
    return;
  }
  const pc=await readDesktopInventory(account);
  const reason=await localReason(plan,thread,action,pc);
  if (reason) return reason;
  const proof=(await readGameProof(account,[thread])).get(thread),expected=plan.proofs[thread];
  if (!expected||await digest(proof)!==await digest(expected)) return 'The saved page or tracking changed. Preview again.';
  return verifyGame(account,proof,plan.tasks.find(t=>t.thread===thread),tracking);
}

async function finalReason(account,plan,candidate,tracking,batch) {
  const {tabId,survivor}=candidate;
  const reason=await proofReason(account,plan,candidate,tracking,batch);
  if (reason) return reason;
  if (!batch.archive) batch.archive=checkCopies(plan.archiveId,plan.owner,plan.checksum);
  const archive=await batch.archive;
  const saved=archive.tabs.find(t=>t.tabId===tabId);
  if (!saved||saved.url!==candidate.url||f95Visit(saved.url)?.id!==candidate.thread) return stale;
  await requireOwner(account);
  const watch=await currentWatch();
  const current=await currentCleanupState();
  if (expires(plan)||watch?.token!==plan.token||watch.changed.includes(tabId)||
      !watch.ids.includes(tabId)||archive.source.session!==plan.session) return stale;
  const protection=currentReason(saved,indexGroups(archive.groups),current);
  if (protection) return protection;
  if (f95Visit(saved.url).deep) return 'Preserve this page or post link.';
  if (candidate.action==='duplicates') {
    if (!survivor||survivor.tabId===tabId||watch.changed.includes(survivor.tabId)||
        !watch.ids.includes(survivor.tabId)||f95Visit(saved.url).group!==f95Visit(survivor.url)?.group||
        !survivingDuplicate(survivor,current.live.get(survivor.tabId))) return 'The confirmed survivor changed.';
  }
}

export async function closeInbox(account,token,selectedTabIds) {
  const plan=await getPlan(account,token);
  if (!CLEANUP_QUALIFIED||plan.phase!=='ready'||expires(plan)||plan.session!==await sessionId()||
      !Array.isArray(selectedTabIds)||!selectedTabIds.length||new Set(selectedTabIds).size!==selectedTabIds.length) {
    throw Error(stale);
  }
  const allowed=new Set(preview(plan).eligible.map(row=>row.tabId));
  if (selectedTabIds.some(id=>!allowed.has(id))) throw Error('Select only verified tabs from this preview.');
  const rows=plan.candidates.filter(row=>selectedTabIds.includes(row.tabId));
  const archive=await checkCopies(plan.archiveId,plan.owner,plan.checksum);
  if (archive.source.session!==plan.session) throw Error(stale);
  const tracking=new Map(rows.some(c=>!['duplicates','archived'].includes(c.action))?
    (await readFreshGameTracking(account)).map(row=>[row.id,row]):[]);
  const receipt={id:receiptKey(plan.archiveId),kind:'game-inbox',archiveId:plan.archiveId,account:{key:plan.owner},
    startedAt:now(),tabs:rows.map(({tabId})=>({tabId,state:'selected'}))};
  // Consume the token transactionally before the first browser operation.
  await transaction(['receipts','settings'],'readwrite',async store=>{
    const settings=store('settings');
    if ((await settings.get(plan.id))?.token!==token) throw Error(stale);
    await settings.delete(plan.id);
    await store('receipts').put(receipt);
  });
  // A survivor selected for verified last-copy removal is always checked last.
  rows.sort((a,b)=>Number(b.action==='duplicates')-Number(a.action==='duplicates'));
  // Bound network and two-copy archive checks on large windows. Owner,
  // navigation, stack protection and surviving tabs are still checked per tab.
  let batch;
  for (const [index,candidate] of rows.entries()) {
    if (!batch||index>=batch.end||Date.now()-batch.started>5000) {
      const end=index+32;
      batch={started:Date.now(),end,threads:[...new Set(rows.slice(index,end).filter(r=>r.action==='archived').map(r=>r.thread))]};
    }
    const result=receipt.tabs.find(t=>t.tabId===candidate.tabId);
    try {
      const reason=await finalReason(account,plan,candidate,tracking,batch);
      if (reason) Object.assign(result,{state:'kept',reason});
      else await removeAndCheck(result.tabId,result);
    } catch {
      Object.assign(result,{state:'kept',reason:'Owner, recovery or current evidence could not be confirmed.'});
    }
    await put('receipts',receipt);
  }
  receipt.finishedAt=now();
  await put('receipts',receipt);
  return {closed:receipt.tabs.filter(t=>t.state==='closed').map(t=>t.tabId),
    kept:receipt.tabs.filter(t=>t.state!=='closed').map(({tabId,reason})=>({tabId,reason})),archiveId:plan.archiveId};
}
