import {browserArchive, capturedUrl, catalogTab, digest, groupColor, now, validateArchive, webUrl} from './archive.js';
import {all, get, put, transaction} from './db.js';
import {describe} from './adapters.js';
import {privateRulesForAccount,visibleToAccount} from './account-scope.js';
import {gameRow, saveArchive} from './library.js';
import {providerHost} from './game-source.js';
import {f95Visit} from './private-links.js';
import {indexGroups, keepOpenReason, normalizeProtection, protectionPolicy} from './keep-open.js';
import {requireReadingRecovery} from './reading-recovery.js';

// Enabled only after this build passes isolated restart, upgrade, and restoration tests.
export const CLEANUP_QUALIFIED = true;

let browserSession;
export async function sessionId() {
  browserSession ??= (async () => {
    const session = await chrome.storage.session.get('archiveSession');
    if (session.archiveSession) return session.archiveSession;
    const id = crypto.randomUUID();
    await chrome.storage.session.set({archiveSession: id});
    return id;
  })();
  return browserSession;
}

export async function inspectBrowser() {
  const capabilities = {groupsApi: typeof chrome.tabGroups?.query === 'function', sidePanelApi: typeof chrome.sidePanel?.open === 'function', groupError: null};
  const [tabs, windows, groups] = await Promise.all([
    chrome.tabs.query({}),
    chrome.windows.getAll({windowTypes: ['normal', 'popup']}),
    capabilities.groupsApi ? chrome.tabGroups.query({}).catch(error => {
      capabilities.groupError = error.message;
      return [];
    }) : [],
  ]);
  const normal = windows.filter(window => !window.incognito);
  const windowIds = new Set(normal.map(window => window.id));
  return browserArchive(tabs.filter(tab => windowIds.has(tab.windowId)), groups.filter(group => windowIds.has(group.windowId)), normal, capabilities, await sessionId());
}

export async function restoreArchive(data) {
  const archive = validateArchive(data);
  const report = {id: crypto.randomUUID(), kind: 'restore', archiveId: archive.id, startedAt: now(), tabs: [], groups: []};
  const oldWindowIds = new Set(archive.tabs.map(tab => tab.windowId));
  for (const oldWindowId of oldWindowIds) {
    const tabs = archive.tabs.filter(tab => tab.windowId === oldWindowId).sort((a, b) => a.index - b.index);
    const candidates = tabs.filter(tab => webUrl(capturedUrl(tab)));
    for (const tab of tabs.filter(tab => !webUrl(capturedUrl(tab)))) report.tabs.push({id: tab.id, state: 'unsupported', url: capturedUrl(tab)});
    if (!candidates.length) continue;
    let window;
    try {
      window = await chrome.windows.create({url: 'about:blank', focused: false});
    } catch (error) {
      for (const tab of candidates) report.tabs.push({id: tab.id, state: 'error', error: error.message});
      continue;
    }
    const [placeholder] = window.tabs ?? await chrome.tabs.query({windowId:window.id});
    const groups = new Map();
    let created = 0;
    for (const tab of candidates) {
      try {
        // Vivaldi can insert each background tab immediately after the active
        // placeholder. Append explicitly to retain the archive's visual order.
        const result = await chrome.tabs.create({windowId: window.id,index:created+1,url:capturedUrl(tab),active:false});
        created++;
        const row = {id: tab.id, state: 'restored', tabId: result.id, windowId: window.id};
        report.tabs.push(row);
        if (tab.pinned) {
          try {
            const updated = await chrome.tabs.update(result.id, {pinned:true});
            if (!updated?.pinned) row.warning = 'Browser did not restore pin state.';
          } catch (error) { row.warning = error.message; }
        }
        if (tab.groupId >= 0 && !tab.pinned) {
          if (!groups.has(tab.groupId)) groups.set(tab.groupId, []);
          groups.get(tab.groupId).push(result.id);
        }
      } catch (error) {
        report.tabs.push({id: tab.id, state: 'error', error: error.message});
      }
    }
    if (created && placeholder?.id) {
      try { await chrome.tabs.remove(placeholder.id); } catch { /* A browser may already have replaced the blank tab. */ }
    }
    const desired=report.tabs.filter(tab=>tab.windowId===window.id&&tab.state==='restored').map(tab=>tab.tabId);
    const order=async()=>(await chrome.tabs.query({windowId:window.id})).sort((a,b)=>a.index-b.index).map(tab=>tab.id);
    const same=(ids,expected)=>ids.length===expected.length&&ids.every((id,i)=>id===expected[i]);
    try {
      const actual=await order();
      // Some Vivaldi builds ignore create.index. Move only newly restored
      // tabs, before grouping and only while this is still our exact window.
      if (!same(actual,desired)&&actual.length===desired.length&&actual.every(id=>desired.includes(id))) {
        await chrome.tabs.move(desired,{windowId:window.id,index:0});
      }
      report.orderedBeforeGrouping=same(await order(),desired);
    } catch { report.orderedBeforeGrouping=false; }
    for (const [oldId, tabIds] of groups) {
      const group = archive.groups.find(group => group.id === oldId && group.windowId === oldWindowId);
      try {
        const groupId = await chrome.tabs.group({tabIds, createProperties: {windowId: window.id}});
        if (group) await chrome.tabGroups.update(groupId, {
          ...(group.title == null ? {} : {title: group.title}),
          ...(groupColor(group.color) ? {color: group.color} : {}),
          ...(group.collapsed == null ? {} : {collapsed: group.collapsed}),
        });
        report.groups.push({oldWindowId, oldId, groupId, state: 'restored'});
      } catch (error) {
        report.groups.push({oldWindowId, oldId, state: 'error', error: error.message});
      }
    }
    (report.windows??=[]).push({oldWindowId,windowId:window.id,ordered:await order().then(ids=>same(ids,desired)).catch(()=>false)});
  }
  report.finishedAt = now();
  await put('receipts', report);
  return report;
}

export async function saveCleanupProtection(value) {
  const rules = normalizeProtection(value);
  await transaction(['settings'], 'readwrite', async store => {
    const settings = store('settings');
    const current = await settings.get('preferences');
    await settings.put({...current, id:'preferences', keepOpen:rules});
  });
  return rules;
}

export async function captureBrowser({mode = 'all', selection} = {},owner=null) {
  const [archive, config] = await Promise.all([inspectBrowser(), get('settings', 'preferences')]);
  if (mode === 'selected') {
    if (!Array.isArray(selection) || !selection.length || selection.length > archive.tabs.length) throw new Error('Select at least one available tab.');
    const selected = new Map(selection.map(item => [item.tabId, item]));
    archive.tabs = archive.tabs.filter(tab => {
      const item = selected.get(tab.tabId);
      return item && item.url === tab.url && item.pendingUrl === tab.pendingUrl && item.windowId === tab.windowId && item.groupId === tab.groupId;
    });
    if (archive.tabs.length !== selection.length) throw new Error('Selected tabs changed. Refresh the tab list and select them again.');
  } else if (mode==='window') {
    if (!Number.isSafeInteger(selection)||!archive.windows.some(window=>window.id===selection&&window.type==='normal')) {
      throw new Error('Select an ordinary browser window.');
    }
    archive.tabs=archive.tabs.filter(tab=>tab.windowId===selection);
  } else if (mode === 'games') {
    const groups = indexGroups(archive.groups);
    const policy = protectionPolicy(config?.keepOpen);
    archive.tabs = archive.tabs.filter(tab => !tab.pendingUrl && describe(tab.url, tab.title)?.source === 'F95' &&
      !keepOpenReason(tab, groups, policy));
  } else if (mode !== 'all') {
    throw new Error('Select a valid capture scope.');
  }
  if (mode !== 'all') {
    if (!archive.tabs.length) throw new Error('No tabs matched the capture scope.');
    const windows = new Set(archive.tabs.map(tab => tab.windowId));
    archive.windows = archive.windows.filter(window => windows.has(window.id));
    archive.groups = archive.groups.filter(group => archive.tabs.some(tab => tab.windowId === group.windowId && tab.groupId === group.id));
  }
  const rules=privateRulesForAccount(config,owner);
  for (const tab of archive.tabs) {
    const metadata = describe(capturedUrl(tab), tab.title, rules);
    if (metadata) tab.detected = {title:metadata.title, chapter:metadata.chapter, source:metadata.source, kind:metadata.kind};
  }
  return saveArchive(archive,false,{liveCapture:true,owner});
}

export function ineligible(saved, current) {
  if (!current || current.id !== saved.tabId) return 'Tab is unavailable.';
  if (saved.pinned!==false || saved.pendingUrl || !webUrl(saved.url)) return 'Pinned, navigating or not restorable at capture.';
  if (current.incognito !== false || current.active !== false || current.pinned !== false) return 'Tab is private, active, pinned or its state could not be verified.';
  if (current.url !== saved.url || current.pendingUrl || current.status==='loading'||current.status!=='complete'&&!current.discarded) return 'URL changed or navigation is pending.';
  if (current.windowId !== saved.windowId || (current.groupId ?? -1) !== saved.groupId) return 'Window or stack membership changed.';
  return null;
}

export async function currentCleanupState() {
  const [settings,groups]=await Promise.all([get('settings','preferences'),chrome.tabGroups?.query({}).catch(()=>[])??[]]);
  // In Vivaldi tabs.get reports groupId -1 even for a named stack. Request
  // the same complete membership view used for capture last, right before removal.
  const tabs=await chrome.tabs.query({});
  return {live:new Map(tabs.map(tab => [tab.id, tab])), groups:indexGroups(groups), policy:protectionPolicy(settings?.keepOpen)};
}

export function protectionReason(tab, savedGroups, {live, groups, policy}) {
  return keepOpenReason(tab, savedGroups, policy) || keepOpenReason(live.get(tab.tabId), groups, policy);
}

function duplicateKey(tab) {
  const detected=describe(tab.url,tab.title);
  return detected?.kind==='game'?detected.key:null;
}

function visitKey(tab) {
  const key=duplicateKey(tab);
  return key?.startsWith('game:f95:')?f95Visit(tab.url)?.group:key;
}

export function survivingDuplicate(tab,current) {
  return current?.id===tab.tabId&&current.incognito===false&&current.url===tab.url&&!current.pendingUrl&&
    (current.status==='complete'||current.discarded===true)&&
    current.windowId===tab.windowId&&(current.groupId??-1)===tab.groupId&&duplicateKey(current)===duplicateKey(tab);
}

async function eligibleDuplicates(saved,scope,ownedEvidence) {
  if (!ownedEvidence) throw new Error('Sign in to verify current game tracking before removing duplicates.');
  if (scope.collectionId||scope.entryIds!==undefined) throw new Error('Pick the entire capture, a window, or a stack.');
  const state=await currentCleanupState(), savedGroups=indexGroups(saved.archive.groups);
  const groups=new Map(), keptOpen=[], tabs=[], survivors={}, choices=[];
  const preferred=new Set(scope.keep??[]);
  const chosen=new Set(saved.archive.tabs.filter(tab=>preferred.has(tab.tabId)).map(visitKey));
  for (const tab of saved.archive.tabs) {
    if (scope.windowId!=null&&tab.windowId!==scope.windowId || scope.groupId!=null&&tab.groupId!==scope.groupId) continue;
    const key=visitKey(tab), live=state.live.get(tab.tabId);
    if (!key) {
      if (providerHost(webUrl(tab.url))==='F95') keptOpen.push({tabId:tab.tabId,title:tab.title,
        reason:'Special or ambiguous F95 link. Check it separately.'});
      continue;
    }
    if (tab.pendingUrl || !survivingDuplicate(tab,live)) {
      keptOpen.push({tabId:tab.tabId,title:tab.title,reason:'The original tab changed or is navigating.'});
      continue;
    }
    const reason=protectionReason(tab,savedGroups,state)||ineligible(tab,live);
    const group=groups.get(key)??[];
    group.push({tab,reason});
    groups.set(key,group);
  }
  const bindings={};
  const evidence=await ownedEvidence([...new Set([...groups.values()].filter(group=>group.length>1)
    .map(group=>duplicateKey(group[0].tab)))],scope.action);
  for (const [visit,group] of groups) {
    const key=duplicateKey(group[0].tab);
    const representative=chosen.has(visit)?group.find(item=>preferred.has(item.tab.tabId)):group.find(item=>item.reason)??group[0];
    if (!representative) {
      for (const {tab} of group) keptOpen.push({tabId:tab.tabId,title:tab.title,reason:'The chosen survivor changed or left this scope.'});
      continue;
    }
    if (group.length>1) choices.push({keep:representative.tab.tabId,items:group.map(({tab})=>tab)});
    keptOpen.push({tabId:representative.tab.tabId,title:representative.tab.title,
      reason:representative.reason||'Kept as the unchanged representative for this game.'});
    for (const item of group) {
      if (item===representative) continue;
      const reason=item.reason||(!evidence.has(key)&&'Save this exact source as a private interest or verify its account tracking first.');
      if (reason) keptOpen.push({tabId:item.tab.tabId,title:item.tab.title,reason});
      else {
        tabs.push(item.tab);
        survivors[item.tab.tabId]=representative.tab.tabId;
        bindings[item.tab.tabId]=evidence.get(key);
      }
    }
  }
  return {saved,tabs,keptOpen,survivors,bindings,choices};
}

const accountCleanup=new Set(['tracked-games','existing-progress','saved-interests','saved-reading']);

async function eligibleAccountGames(saved,scope,ownedEvidence) {
  if (!ownedEvidence || scope.collectionId || scope.entryIds!==undefined) throw new Error('Select a verified capture, window or stack while signed in.');
  const state=await currentCleanupState(), groups=indexGroups(saved.archive.groups);
  const inScope=saved.archive.tabs.filter(tab=>(scope.windowId==null||scope.windowId===tab.windowId)&&
    (scope.groupId==null||scope.groupId===tab.groupId)&&duplicateKey(tab)?.startsWith('game:f95:'));
  const evidence=await ownedEvidence([...new Set(inScope.map(duplicateKey))],scope.action);
  const tabs=[], keptOpen=[], bindings={};
  for (const tab of inScope) {
    const proof=evidence.get(duplicateKey(tab));
    const reason=ineligible(tab,state.live.get(tab.tabId))||protectionReason(tab,groups,state)||
      (!f95Visit(tab.url)&&'This special link needs individual review.')||
      (!proof&&'Missing personal proof. Check account associations and finish saving private links.')||
      (!proof.links?.includes(tab.url)&&'Save this exact return link to your private account first.');
    if (reason) keptOpen.push({tabId:tab.tabId,title:tab.title,reason});
    else {
      tabs.push(tab);
      const {links,...binding}=proof;
      bindings[tab.tabId]=binding;
    }
  }
  return {saved,tabs,keptOpen,bindings};
}

async function eligibleAccountReading(saved,scope,ownedEvidence,owner) {
  if (!ownedEvidence) throw new Error('Sign in to verify saved reading before cleanup.');
  const [state,review,collection,localEntries]=await Promise.all([currentCleanupState(),get('reviews',saved.id),
    scope.collectionId?get('collections',scope.collectionId):null,scope.entryIds!==undefined?all('entries'):[]]);
  const groups=indexGroups(saved.archive.groups);
  const byTab=new Map();
  for (const entry of localEntries) {
    if (entry.kind!=='reading'||!visibleToAccount(entry,owner)) continue;
    for (const ref of entry.references??[]) {
      for (const capture of ref.captures??[]) {
        if (capture.sourceScanId===saved.id) byTab.set(capture.tabId,entry.id);
      }
    }
  }
  for (const row of review?.rows??[]) {
    const entryId=review.applied[row.id];
    if (entryId&&row.metadata?.kind==='reading') for (const tab of row.tabs) byTab.set(tab.id,entryId);
  }
  const entries=new Set(scope.entryIds??[]);
  const inScope=saved.archive.tabs.filter(tab=>{
    if (scope.windowId!=null&&tab.windowId!==scope.windowId || scope.groupId!=null&&tab.groupId!==scope.groupId) return false;
    const entry=byTab.get(tab.id);
    if (scope.entryIds!==undefined&&!entries.has(entry)) return false;
    if (scope.collectionId&&(!collection||!visibleToAccount(collection,owner)||collection.archiveId!==saved.id||!Object.hasOwn(collection.members,entry)||
        (collection.groupId==null?tab.groupId>=0:collection.groupId!==tab.groupId||collection.windowId!==tab.windowId))) return false;
    return !catalogTab(tab)&&webUrl(tab.url)&&!providerHost(webUrl(tab.url));
  });
  const evidence=await ownedEvidence(inScope,scope.action,saved.id);
  const tabs=[],keptOpen=[],bindings={};
  for (const tab of inScope) {
    const binding=evidence.get(tab.id);
    const reason=ineligible(tab,state.live.get(tab.tabId))||protectionReason(tab,groups,state)||
      binding?.reason||(!binding?.trackingId&&'No verified reading save for this exact tab. Check the import summary.');
    if (reason) keptOpen.push({tabId:tab.tabId,title:tab.title,reason});
    else {
      tabs.push(tab);
      bindings[tab.tabId]=binding;
    }
  }
  return {saved,tabs,keptOpen,bindings};
}

async function eligibleTabs(id,scope,ownedEvidence,owner) {
  if (!CLEANUP_QUALIFIED) throw new Error('Browser cleanup is disabled in this build pending isolated restoration validation.');
  const [saved, review, manualCollection] = await Promise.all([
    get('archives', id), get('reviews', id), scope.collectionId ? get('collections', scope.collectionId) : null,
  ]);
  if (!saved?.verifiedAt || !saved.liveCapture || !visibleToAccount(saved,owner) || (!review&&scope.action!=='duplicates'&&!accountCleanup.has(scope.action)) || saved.archive.source.kind !== 'browser' ||
      saved.archive.source.previewOnly || saved.archive.source.session !== await sessionId() || await digest(saved.archive)!==saved.checksum) {
    throw new Error('Cleanup requires a verified and ingested capture from the current browser session.');
  }
  if (scope.action==='duplicates') return eligibleDuplicates(saved,scope,ownedEvidence);
  if (saved.readingRecovery) await requireReadingRecovery(saved,owner);
  if (scope.action==='saved-reading') return eligibleAccountReading(saved,scope,ownedEvidence,owner);
  if (accountCleanup.has(scope.action)) return eligibleAccountGames(saved,scope,ownedEvidence);
  const accepted = new Map();
  for (const row of review.rows) {
    const entryId = review.applied[row.id];
    if (entryId) for (const tab of row.tabs) accepted.set(tab.id, {entryId, game:gameRow(row)});
  }
  const persisted = await all('entries');
  const byEntry = new Map(persisted.map(entry => [entry.id, {
    kind:entry.kind, urls:new Set(entry.references.map(ref => ref.url)),
  }]));
  const state = await currentCleanupState();
  const savedGroups = indexGroups(saved.archive.groups);
  const selected = new Set(scope.entryIds ?? []);
  const keptOpen = [];
  const tabs = saved.archive.tabs.filter(tab => {
    if (catalogTab(tab)) return false;
    const reviewEntry = accepted.get(tab.id);
    const entryId = reviewEntry?.entryId;
    if (scope.collectionId && (!manualCollection || manualCollection.archiveId !== id ||
        !Object.hasOwn(manualCollection.members, entryId) ||
        (manualCollection.groupId == null ? tab.groupId >= 0 && saved.archive.groups.some(g => g.id === tab.groupId && g.windowId === tab.windowId)
          : manualCollection.groupId !== tab.groupId || manualCollection.windowId !== tab.windowId))) return false;
    if (scope.windowId != null && scope.windowId !== tab.windowId) return false;
    if (scope.groupId != null && scope.groupId !== tab.groupId) return false;
    if (scope.entryIds !== undefined && !selected.has(entryId)) return false;
    if (ineligible(tab, state.live.get(tab.tabId))) return false;
    const reason = protectionReason(tab, savedGroups, state);
    if (reason) {
      keptOpen.push({tabId:tab.tabId, title:tab.title, reason});
      return false;
    }
    const entry = byEntry.get(entryId);
    if (!entry?.urls.has(tab.url)) return false;
    // Cached comparison snapshots and local inbox choices cannot authorize closing a game tab.
    if (reviewEntry.game || entry.kind === 'game' || providerHost(webUrl(tab.url))) {
      keptOpen.push({tabId:tab.tabId,title:tab.title,reason:'Game tabs require live confirmation of the canonical library entry.'});
      return false;
    }
    return true;
  });
  return {saved, tabs, keptOpen};
}

// An away-and-back navigation may leave the same URL on a different document.
// Only keep IDs from the current preview. No navigation URL is recorded here.
let watching;
export function currentWatch() {
  return watching??=chrome.storage.session.get('cleanupWatch').then(({cleanupWatch})=>cleanupWatch);
}
export async function watchInbox(token,ids) {
  const cleanupWatch={token,created:Date.now(),ids,changed:[]};
  watching=Promise.resolve(cleanupWatch);
  await chrome.storage.session.set({cleanupWatch});
}
export async function noteCleanupNavigation({tabId,frameId}) {
  if (frameId!==0) return;
  const watch=await currentWatch();
  if (!watch||Date.now()-watch.created>600000||!watch.ids.includes(tabId)||watch.changed.includes(tabId)) return;
  watch.changed.push(tabId);
  await chrome.storage.session.set({cleanupWatch:watch}).catch(()=>chrome.storage.session.remove('cleanupPreview'));
}

export async function cleanupPreview(id,scope,{owner,evidence}={}) {
  const {saved,tabs,keptOpen,survivors,bindings,choices}=await eligibleTabs(id,scope,evidence,owner);
  if (choices) scope={...scope,keep:choices.map(choice=>choice.keep)};
  const token = crypto.randomUUID();
  const created = Date.now();
  const tabIds=tabs.map(tab=>tab.tabId);
  const cleanupWatch={token,created,ids:[...tabIds,...new Set(Object.values(survivors??{}))],changed:[]};
  watching=Promise.resolve(cleanupWatch);
  await chrome.storage.session.set({cleanupWatch,cleanupPreview:{token,id,scope,created,tabIds,
    keptOpen:keptOpen.map(({tabId,reason})=>({tabId,reason})),checksum:saved.checksum,survivors,bindings,...(bindings&&{owner})}});
  return {token, tabs:tabs.map(tab=>({...tab,pendingMatch:bindings?.[tab.tabId]?.pending===true,
    catalog:bindings?.[tab.tabId]?.catalog})), keptOpen,choices};
}

export async function removeAndCheck(tabId,row) {
  try {
    await chrome.tabs.remove(tabId);
    if ((await chrome.tabs.query({})).some(tab=>tab.id===tabId)) {
      Object.assign(row,{state:'error',reason:'The browser retained this tab.'});
    } else row.state='closed';
  } catch {
    Object.assign(row,{state:'error',reason:'Browser removal could not be confirmed. Check this tab before retrying.'});
  }
}

export async function closePreview(token,onlyAction,{owner,evidence}={},selectedPending=[],selectedTabs) {
  const {cleanupPreview: preview} = await chrome.storage.session.get('cleanupPreview');
  if (!preview || preview.token !== token || Date.now() - preview.created > 10 * 60 * 1000) throw new Error('Generate a fresh cleanup preview.');
  if (onlyAction&&preview.scope.action!==onlyAction) throw new Error('Tab closing is disabled for this cleanup action.');
  if ((preview.scope.action==='duplicates'||accountCleanup.has(preview.scope.action))&&(!owner||owner!==preview.owner)) throw new Error('The linked account changed. Preview cleanup again.');
  const watch=await currentWatch();
  if (watch?.token!==preview.token) throw new Error('Check live tabs with a new cleanup preview.');
  const moved=tabId=>watch.changed.includes(tabId)&&'Tab navigated since preview. Check the current page.';
  await chrome.storage.session.remove('cleanupPreview');
  const saved = await get('archives', preview.id);
  if (!saved?.verifiedAt || saved.checksum !== preview.checksum || await digest(saved.archive) !== preview.checksum) throw new Error('Archive verification failed.');
  if (!Array.isArray(selectedPending)||selectedPending.some(id=>!preview.tabIds.includes(id)||!preview.bindings?.[id]?.pending)) {
    throw new Error('Preview the pending matches again before closing.');
  }
  if (selectedTabs!==undefined&&(!Array.isArray(selectedTabs)||selectedTabs.some(id=>!preview.tabIds.includes(id)))) {
    throw new Error('Preview these tabs again before closing.');
  }
  const approved = new Set(preview.tabIds.filter(id=>(selectedTabs===undefined||selectedTabs.includes(id))&&
    (!preview.bindings?.[id]?.pending||selectedPending.includes(id))));
  const currentPreview=await eligibleTabs(preview.id,preview.scope,evidence,owner);
  const current=new Set(currentPreview.tabs.map(tab=>tab.tabId));
  const tabs = saved.archive.tabs.filter(tab => approved.has(tab.tabId));
  const receipt = {id: crypto.randomUUID(), archiveId: preview.id, kind: 'cleanup', startedAt: now(),
    ...(preview.scope.action&&{action:preview.scope.action}),
    keptOpen:[...(preview.keptOpen??[]),...preview.tabIds.filter(tabId=>!approved.has(tabId))
      .map(tabId=>({tabId,reason:'This tab was not selected for closure.'}))],
    tabs:tabs.map(tab => ({id:tab.id, tabId:tab.tabId, url:tab.url, state:'checking'}))};
  await put('receipts', receipt);
  if (accountCleanup.has(preview.scope.action)) {
    const savedGroups=indexGroups(saved.archive.groups);
    for (const [index,tab] of tabs.entries()) {
      const row=receipt.tabs[index], before=preview.bindings?.[tab.tabId], after=currentPreview.bindings?.[tab.tabId];
      const state=await currentCleanupState();
      const candidate=state.live.get(tab.tabId);
      const reason=moved(tab.tabId)||ineligible(tab,candidate)||protectionReason(tab,savedGroups,state)||
        (!current.has(tab.tabId)&&currentPreview.keptOpen.find(item=>item.tabId===tab.tabId)?.reason)||
        (!current.has(tab.tabId)||!before||!after||before.trackingId!==after.trackingId||before.mediaId!==after.mediaId||
          before.sourceKey!==after.sourceKey||before.revision!==after.revision||before.sourceRevision!==after.sourceRevision||
          before.interestId!==after.interestId||before.pending!==after.pending)&&'Account evidence or scope changed. Preview again.';
      if (reason) Object.assign(row,{state:'skipped',reason});
      else await removeAndCheck(tab.tabId,row);
      await put('receipts',receipt);
    }
    receipt.finishedAt=now();
    await put('receipts',receipt);
    return receipt;
  }
  if (preview.scope.action==='duplicates') {
    const savedGroups=indexGroups(saved.archive.groups), archived=new Map(saved.archive.tabs.map(tab=>[tab.tabId,tab]));
    for (const [index,tab] of tabs.entries()) {
      const row=receipt.tabs[index];
      row.state='checking';
      await put('receipts',receipt);
      const state=await currentCleanupState();
      const representative=archived.get(preview.survivors?.[tab.tabId]);
      const before=preview.bindings?.[tab.tabId], after=currentPreview.bindings?.[tab.tabId];
      const candidate=state.live.get(tab.tabId), survivor=representative&&state.live.get(representative.tabId);
      const reason=moved(tab.tabId)||moved(representative?.tabId)||ineligible(tab,candidate)||protectionReason(tab,savedGroups,state)||
        (!before||before.trackingId!==after?.trackingId||before.mediaId!==after?.mediaId||before.revision!==after?.revision||
          before.interestId!==after?.interestId||before.sourceKey!==after?.sourceKey)&&'Account tracking changed.'||
        (!current.has(tab.tabId)||!representative||approved.has(representative.tabId)||
         currentPreview.survivors?.[tab.tabId]!==representative.tabId||visitKey(tab)!==visitKey(representative)||
         !survivingDuplicate(representative,survivor))&&
        'The unchanged representative could not be verified.';
      if (reason) Object.assign(row,{state:'skipped',reason});
      else await removeAndCheck(tab.tabId,row);
      await put('receipts',receipt);
    }
    receipt.finishedAt=now();
    await put('receipts',receipt);
    return receipt;
  }
  const state = await currentCleanupState();
  const savedGroups = indexGroups(saved.archive.groups);
  const requested = [];
  for (const [index, tab] of tabs.entries()) {
    const row = receipt.tabs[index];
    const reason = ineligible(tab, state.live.get(tab.tabId)) || protectionReason(tab, savedGroups, state) ||
      (!current.has(tab.tabId) && 'Verified archive, review or selection no longer applies.');
    if (reason) Object.assign(row, {state:'skipped', reason});
    else requested.push(row);
  }
  if (requested.length) {
    let failure;
    // A single browser call keeps Vivaldi from ungrouping the last member between API calls.
    try { await chrome.tabs.remove(requested.map(row => row.tabId)); }
    catch (error) { failure = error.message; }
    const remaining = new Set((await chrome.tabs.query({})).map(tab => tab.id));
    for (const row of requested) {
      if (remaining.has(row.tabId)) Object.assign(row, {state:'error', error:failure ?? 'The browser retained this tab.'});
      else row.state = 'closed';
    }
  }
  receipt.finishedAt = now();
  await put('receipts', receipt);
  return receipt;
}
