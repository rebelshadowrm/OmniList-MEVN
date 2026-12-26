import {get, transaction} from './db.js';
import {capturedUrl, catalogTab, digest, groupColor, now, validateArchive, webUrl} from './archive.js';
import {compareChapters, describe, describeOfficialReader, titleKey} from './adapters.js';
import {privateRulesForAccount,visibleToAccount} from './account-scope.js';
import {describeMangaKCapture} from './mangak-migration.js';
import {catalogOnly} from './reader-library.js';

const keyForGroup = (windowId, groupId) => `${windowId}:${groupId}`;
const referenceKey = (entry, url) => entry.references?.some(ref => ref.url === url);
export const gameRow = row => row.metadata?.kind === 'game';

export async function saveArchive(archive, verified = false, {liveCapture=false,owner}={}) {
  validateArchive(archive);
  const checksum = await digest(archive);
  return transaction(['archives'], 'readwrite', async store => {
    const archives = store('archives');
    const old = await archives.get(archive.id);
    if (old && old.checksum !== checksum) throw new Error('A different archive already uses this ID.');
    // Imports are data, never authority to target live tab IDs. Only a locally
    // captured session can gain cleanup authority by matching an independent file.
    if (old&&owner!==undefined&&!visibleToAccount(old,owner)) throw new Error('This capture belongs to another account in this profile.');
    const record = old ?? {id: archive.id, archive, checksum,liveCapture,...(owner&&{account:{key:owner}})};
    if (verified) record.verifiedAt ??= now();
    await archives.put(record);
    return record;
  });
}

export function planReview(archive, entries, rules = [], identify = (raw,title) => describe(raw,title,rules)) {
  const identities = new Map();
  const urls = new Map();
  const titles = new Map();
  const gameIds = new Set(entries.filter(entry => entry.kind === 'game').map(entry => entry.id));
  function add(map, key, id) {
    if (!key) return;
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(id);
  }
  for (const entry of entries) {
    if (entry.kind==='reading'&&catalogOnly(entry)) continue;
    for (const key of entry.identities ?? []) add(identities, key, entry.id);
    for (const {url} of entry.references ?? []) add(urls, url, entry.id);
    for (const title of [entry.title, ...(entry.aliases ?? [])]) add(titles, titleKey(title), entry.id);
  }
  const rows = new Map();
  for (const tab of archive.tabs) {
    if (catalogTab(tab)) continue;
    const raw = capturedUrl(tab);
    const metadata = identify(raw, tab.title);
    if (metadata) delete metadata.rule;
    const key = metadata?.key ?? `url:${raw ?? tab.id}`;
    let row = rows.get(key);
    if (!row) rows.set(key, row = {id: key, metadata, title: metadata?.title || tab.title || raw || 'Unknown tab', tabs: []});
    const {sourceSeriesId,sourceEpisodeId,displayChapter,displaySeason} = metadata ?? {};
    row.tabs.push({...tab, chapter: metadata?.chapter ?? null, ...(sourceSeriesId && {sourceSeriesId}),
      ...(sourceEpisodeId && {sourceEpisodeId}), ...(displayChapter && {displayChapter}), ...(displaySeason && {displaySeason})});
  }
  return [...rows.values()].map(row => {
    const exact = new Set(identities.get(row.id));
    for (const tab of row.tabs) for (const id of urls.get(capturedUrl(tab)) ?? []) exact.add(id);
    if (gameRow(row)) return {...row, matches:[...exact], status:exact.size > 1 ? 'Ambiguous' : exact.size ? 'Existing' : 'New', choice:''};
    for (const id of exact) if (gameIds.has(id)) exact.delete(id);
    const possible = new Set([...(titles.get(titleKey(row.title)) ?? [])].filter(id => !gameIds.has(id)));
    return {
      ...row, matches: [...new Set([...exact, ...possible])],
      status: exact.size > 1 ? 'Ambiguous' : exact.size === 1 ? 'Existing' :
        possible.size > 1 ? 'Ambiguous' : possible.size === 1 ? 'Possible alias' : row.metadata ? 'New' : 'Unclassified',
      choice: exact.size === 1 ? [...exact][0] : row.metadata && !possible.size ? '$new' : '',
    };
  });
}

// Keep old imported review and archive records intact. Exclude stale catalog
// occurrences before presenting or applying any choices.
export function readerReviewRows(rows) {
  return rows.flatMap(row=>{
    const tabs=row.tabs.filter(tab=>!catalogTab(tab));
    return tabs.length?[{...row,tabs}]:[];
  });
}

export async function reviewArchive(id,accountKey = null) {
  return transaction(['archives', 'reviews', 'entries', 'settings'], 'readwrite', async store => {
    const archive = await store('archives').get(id);
    if (!archive?.verifiedAt||!visibleToAccount(archive,accountKey)) throw new Error('Please verify a session JSON for this account before review.');
    const existing = await store('reviews').get(id);
    if (existing) return {...existing,rows:readerReviewRows(existing.rows)};
    const [entries, config] = await Promise.all([store('entries').all(), store('settings').get('preferences')]);
    const review = {id, rows: planReview(archive.archive, entries.filter(entry => visibleToAccount(entry,accountKey)),
      privateRulesForAccount(config,accountKey)), decisions: {}, applied: {}};
    await store('reviews').put(review);
    return review;
  });
}

export function saveDecision(id, rowId, decision) {
  return transaction(['reviews'], 'readwrite', async store => {
    const review = await store('reviews').get(id);
    if (!review?.rows.some(row => row.id === rowId)) throw new Error('Review row no longer exists.');
    if (review.applied[rowId]) throw new Error('This row has already been ingested.');
    review.decisions[rowId] = decision;
    await store('reviews').put(review);
  });
}

function mergeReferences(entry, row, capture, suggestResume, sourceScan = false) {
  const references = new Map((entry.references ?? []).map(ref => [ref.url, ref]));
  for (const tab of row.tabs) {
    const url = capturedUrl(tab);
    if (!webUrl(url)) continue;
    let ref = references.get(url);
    if (!ref) references.set(url, ref = {url, titles: [], chapter: tab.chapter, source: row.metadata?.source ?? null, captures: []});
    if (tab.title && !ref.titles.includes(tab.title)) ref.titles.push(tab.title);
    ref.chapter ??= tab.chapter;
    for (const field of ['sourceSeriesId','sourceEpisodeId','displayChapter','displaySeason']) {
      if (tab[field] != null) ref[field] ??= tab[field];
    }
    ref.captures ??= [];
    const idField = sourceScan ? 'sourceScanId' : 'archiveId';
    if (!sourceScan || !ref.captures.some(item => item[idField] === capture.id && item.tabId === tab.id)) {
      const group=tab.groupId>=0&&capture.groups?.find(g=>g.id===tab.groupId&&g.windowId===tab.windowId);
      ref.captures.push({[idField]:capture.id,tabId:tab.id,capturedAt:tab.capturedAt??capture.capturedAt,
        ...(group?.title&&{stackTitle:group.title})});
    }
    if (suggestResume && (!entry.resumeCandidate || (ref.chapter && !entry.resumeCandidate.chapter) ||
        (ref.chapter && entry.resumeCandidate.chapter && compareChapters(ref.chapter, entry.resumeCandidate.chapter) === 1))) {
      entry.resumeCandidate = {url, chapter: ref.chapter};
    }
  }
  entry.references = [...references.values()];
}

export function planSourceScan(scan,entries,accountKey) {
  const metadata = new Map();
  const configured = scan.rules ?? (scan.rule ? [scan.rule] : null);
  const rules = configured?.filter(rule=>!rule.owner || rule.owner===accountKey);
  const tabs = scan.tabs.filter(tab => {
    if (!metadata.has(tab.url)) {
      const url = webUrl(tab.url);
      if (scan.officialOrigin && url?.origin !== scan.officialOrigin) return false;
      const item = rules ? describe(tab.url,tab.title,rules) : describeOfficialReader(url);
      const matches = item?.kind === 'reading' && (!rules || rules.includes(item.rule));
      metadata.set(tab.url,matches ? item : null);
    }
    return metadata.get(tab.url);
  });
  const rows = planReview({tabs},entries.filter(entry => visibleToAccount(entry,accountKey)),[],
    raw => ({...metadata.get(raw)})).map(row => {
    const rule=metadata.get(row.tabs[0].url)?.rule;
    return {...row,rule,
      chapters:[...new Set(row.tabs.map(tab => tab.chapter).filter(Boolean))],
      preselected:row.status === 'New' && (!rule?.origin || row.tabs.some(tab => webUrl(tab.url)?.origin === rule.origin)),
    };
  });
  return {rows,matchedTabs:tabs.length,windows:new Set(tabs.map(tab => tab.windowId)).size};
}

export function applySourceScan(scan,selected,accountKey) {
  return transaction(['entries'],'readwrite',async store => {
    const entries = store('entries');
    const records = await entries.all();
    let applied = 0;
    for (const row of planSourceScan(scan,records,accountKey).rows) {
      if (selected.get(row.id) !== row.choice || !row.choice) continue;
      const isNew = row.status === 'New';
      const entry = isNew ? {id:crypto.randomUUID(),title:row.title,kind:'reading',identities:[row.id],aliases:[],
        ...(accountKey && row.rule?.owner === accountKey && {account:{key:accountKey}}),
        tags:[],references:[],progress:{},createdAt:now()} : records.find(value => value.id === row.choice);
      if (!entry || entry.kind !== 'reading') continue;
      if (row.rule) row.tabs.sort((a,b) => Number(webUrl(b.url)?.origin === row.rule.origin) - Number(webUrl(a.url)?.origin === row.rule.origin));
      mergeReferences(entry,row,scan,isNew,true);
      if (!entry.identities.includes(row.id)) entry.identities.push(row.id);
      await entries.put(entry);
      applied++;
    }
    return applied;
  });
}

export function saveManifestReading(archive,owner) {
  return transaction(['entries','settings'],'readwrite',async store=>{
    const entries=store('entries');
    const byIdentity=new Map();
    for (const entry of await entries.all()) {
      if (entry.kind!=='reading'||entry.account?.deleted||!visibleToAccount(entry,owner)) continue;
      for (const key of entry.identities??[]) {
        const matches=byIdentity.get(key)??[];
        matches.push(entry);
        byIdentity.set(key,matches);
      }
    }
    const settings=await store('settings').get('preferences');
    const rules=privateRulesForAccount(settings,owner);
    const occurrences={};
    const changed=new Map();
    for (const tab of archive.tabs) {
      const url=webUrl(tab.url);
      const metadata=url&&!tab.pendingUrl&&(describeMangaKCapture(url,tab.title)??describe(tab.url,tab.title,rules,{allowAliases:false}));
      if (metadata?.kind!=='reading') continue;
      const matches=byIdentity.get(metadata.key)??[];
      const exact=matches.filter(item=>referenceKey(item,tab.url));
      let entry=matches.length===1?matches[0]:exact.length===1?exact[0]:null;
      if (!entry&&matches.length) {
        occurrences[tab.id]={state:'local-source-conflict',key:metadata.key};
        continue;
      }
      if (!entry) {
        entry={id:crypto.randomUUID(),title:metadata.title,kind:'reading',identities:[metadata.key],aliases:[],
          account:{key:owner},tags:[],references:[],progress:{},createdAt:archive.capturedAt};
        byIdentity.set(metadata.key,[entry]);
      }
      if (owner) entry.account??={key:owner};
      mergeReferences(entry,{metadata,tabs:[{...tab,chapter:metadata.chapter,sourceSeriesId:metadata.sourceSeriesId}]},
        archive,!entry.progress?.resumeUrl,true);
      changed.set(entry.id,entry);
      occurrences[tab.id]={state:'captured-reading',entryId:entry.id,key:metadata.key,chapter:metadata.displayChapter??metadata.chapter??null};
    }
    for (const entry of changed.values()) await entries.put(entry);
    return occurrences;
  });
}

// Discovery is owner-scoped, independent of following, play history or enrollment.
// Replaying an archive keeps every distinct tab and each prior inbox decision.
export function saveInboxDiscoveries(archive,owner) {
  return transaction(['entries'],'readwrite',async store=>{
    const table=store('entries');
    const entries=(await table.all()).filter(entry=>visibleToAccount(entry,owner));
    const saved=[],held=[];
    for (const row of planReview(archive,entries)) {
      if (!gameRow(row)||row.metadata.source!=='F95') continue;
      const exact=entries.filter(entry=>entry.identities?.includes(row.id));
      if (exact.length>1||exact.some(entry=>entry.kind!=='game')||row.matches.some(id=>id!==exact[0]?.id)) {
        held.push(row.id);
        continue;
      }
      const entry=exact[0]??{id:crypto.randomUUID(),kind:'game',title:row.title,identities:[row.id],aliases:[],
        account:{key:owner},tags:[],references:[],progress:{},createdAt:archive.capturedAt};
        if (owner) entry.account??={key:owner};
      mergeReferences(entry,row,archive,false,true);
      await table.put(entry);
      if (entry.gameReview==='dismissed') {held.push(row.id);continue;}
      // Keep discovery v1 independent of the separate private return-link record.
      saved.push({id:entry.id,title:row.title,identities:[row.id],createdAt:entry.createdAt});
    }
    return {saved,held};
  });
}

export async function rememberOfficialTabs(tabs,accountKey) {
  const candidates = tabs.filter(tab => !tab.incognito && tab.url && !tab.pendingUrl &&
    describeOfficialReader(webUrl(tab.url))?.chapter);
  if (!candidates.length) return 0;
  const capture = {id:crypto.randomUUID(),capturedAt:now()};
  return transaction(['entries'],'readwrite',async store => {
    const table = store('entries');
    const entries = (await table.all()).filter(entry => visibleToAccount(entry,accountKey));
    const rows = planReview({tabs:candidates.map(tab => ({...tab,id:String(tab.id)}))},entries,[],
      url => describeOfficialReader(webUrl(url)));
    const byId = new Map(entries.map(entry => [entry.id,entry]));
    let changed = 0;
    for (const row of rows) {
      if (!row.choice) continue;
      const isNew = row.choice === '$new';
      const entry = isNew ? {id:crypto.randomUUID(),title:row.title,kind:'reading',identities:[row.id],
        ...(accountKey&&{account:{key:accountKey}}),aliases:[],tags:[],references:[],progress:{},createdAt:capture.capturedAt} : byId.get(row.choice);
      if (entry?.kind !== 'reading') continue;
      const known = new Set((entry.references ?? []).map(ref => {
        const item = describeOfficialReader(webUrl(ref.url));
        return item?.key === row.id ? item.chapter : null;
      }));
      const newTabs = row.tabs.filter(tab => {
        if (known.has(tab.chapter)) return false;
        known.add(tab.chapter);
        return true;
      });
      if (!newTabs.length) continue;
      if (!entry.identities.includes(row.id)) entry.identities.push(row.id);
      mergeReferences(entry,{...row,tabs:newTabs},capture,isNew,true);
      await table.put(entry);
      changed++;
    }
    return changed;
  });
}

export async function applyReview(id, {games = false, accountKey = null} = {}) {
  return transaction(['archives', 'reviews', 'entries', 'collections'], 'readwrite', async store => {
    const [saved, review, entries, collections] = await Promise.all([
      store('archives').get(id), store('reviews').get(id), store('entries').all(), store('collections').all(),
    ]);
    if (!saved?.verifiedAt || !review || !visibleToAccount(saved,accountKey)) throw new Error('Verify and review the archive first.');
    const archive = saved.archive;
    const eligible = entries.filter(entry => visibleToAccount(entry,accountKey));
    const byId = new Map(eligible.map(entry => [entry.id, entry]));
    const byIdentity = new Map();
    for (const entry of eligible) for (const key of entry.identities ?? []) {
      if (!byIdentity.has(key)) byIdentity.set(key, []);
      byIdentity.get(key).push(entry);
    }
    const byGroup = new Map(archive.groups.map(group => [keyForGroup(group.windowId, group.id), group]));
    const byCollectionId = new Map(collections.map(collection => [collection.id, collection]));
    const collectionsChanged = new Set(), entriesChanged = new Set();
    let applied = 0;
    for (const row of readerReviewRows(review.rows)) {
      if (review.applied[row.id] || gameRow(row) !== games) continue;
      const {choice, title, resumeUrl} = games ? {choice:'$new', title:row.title} :
        {...{choice:row.choice, title:row.title}, ...review.decisions[row.id]};
      if (!choice || !title.trim() || !row.tabs.some(tab => webUrl(capturedUrl(tab)))) continue;
      let entry = byId.get(choice);
      let newEntry = false;
      if (choice === '$new') {
        const exact = byIdentity.get(row.id) ?? [];
        if (exact.length > 1 || games && exact.some(item => item.kind !== 'game')) continue;
        entry = exact[0];
        if (!entry) {
          newEntry = true;
          entry = {id: crypto.randomUUID(), title: title.trim(), kind: row.metadata?.kind ?? 'other', identities: [], aliases: [], tags: [], references: [], progress: {}, createdAt: now()};
          byId.set(entry.id, entry);
        }
      }
      if (!entry || !games && entry.kind === 'game') continue;
      entry.aliases ??= [];
      entry.identities ??= [];
      if (titleKey(title) !== titleKey(entry.title) && !entry.aliases.some(alias => titleKey(alias) === titleKey(title))) entry.aliases.push(title.trim());
      if (row.metadata && !entry.identities.includes(row.id)) {
        entry.identities.push(row.id);
        if (!byIdentity.has(row.id)) byIdentity.set(row.id, []);
        byIdentity.get(row.id).push(entry);
      }
      mergeReferences(entry, row, archive,newEntry);
      const selected = row.metadata?.kind === 'reading' && resumeUrl &&
        row.tabs.find(tab => capturedUrl(tab) === resumeUrl && webUrl(resumeUrl));
      if (selected) {
        entry.resumeCandidate = {url:resumeUrl,chapter:selected.chapter};
        (entry.progress ??= {}).resumeUrl = resumeUrl;
      }
      entriesChanged.add(entry);
      for (const tab of row.tabs) {
        if (!webUrl(capturedUrl(tab))) continue;
        const group = byGroup.get(keyForGroup(tab.windowId, tab.groupId));
        const key = group ? keyForGroup(group.windowId, group.id) : 'unsorted';
        const originalId = `${id}/${key}`;
        const existing = byCollectionId.get(originalId);
        const collectionId = existing && !visibleToAccount(existing,accountKey) ? originalId + '/' + (accountKey ?? 'guest') : originalId;
        let collection = byCollectionId.get(collectionId);
        if (!collection) {
          collection = {id: collectionId, name: group?.title || 'Unsorted', color: groupColor(group?.color), collapsed: group?.collapsed ?? true,
            archiveId: id, windowId: group?.windowId, groupId: group?.id, members: {}, createdAt: archive.capturedAt};
          byCollectionId.set(collectionId, collection);
        }
        collection.members[entry.id] = Math.min(collection.members[entry.id] ?? Infinity, tab.index);
        collectionsChanged.add(collection);
        review.applied[row.id] ??= entry.id;
      }
      applied++;
    }
    await Promise.all([
      ...[...entriesChanged].map(entry => store('entries').put(entry)),
      ...[...collectionsChanged].map(collection => store('collections').put(collection)),
      store('reviews').put(review),
    ]);
    return {applied};
  });
}

export async function recordReading({url, title, chapter, completed, position, observedAt,nextUrl},accountKey = null,
  {syncAccount=true}={}) {
  const config = await get('settings', 'preferences');
  const rules=privateRulesForAccount(config,accountKey);
  const metadata = describe(url, title, rules,{allowAliases:false});
  const identifier = String(chapter || metadata?.chapter || '').trim().slice(0, 140);
  if (!metadata || metadata.kind !== 'reading' || !identifier) return null;
  return transaction(['entries', 'outbox'], 'readwrite', async store => {
    const entries = store('entries');
    const byIdentity = (await entries.byIdentity(metadata.key)).filter(entry => visibleToAccount(entry,accountKey));
    const exactUrl = byIdentity.filter(entry => referenceKey(entry, url));
    const entry = byIdentity.length === 1 ? byIdentity[0] : exactUrl.length === 1 ? exactUrl[0] : null;
    if (!entry) return null;
    const progress = entry.progress ??= {};
    const previousCurrent = progress.current;
    const eventTime = observedAt ?? now();
    const event = Date.parse(eventTime);
    if (!Number.isFinite(event) || progress.correctedAt && event <= Date.parse(progress.correctedAt)) return entry.id;
    if (!progress.lastRead || event >= Date.parse(progress.lastRead)) {
      progress.current = identifier;
      progress.resumeUrl = url;
      progress.lastRead = eventTime;
      progress.position = typeof position === 'number' && Number.isFinite(position) ? Math.min(1, Math.max(0, position)) : null;
      const destination=webUrl(nextUrl);
      const next=nextUrl!==url&&destination?.origin===webUrl(url)?.origin ?
        describe(nextUrl,null,rules,{allowAliases:false}):null;
      if (next?.key===metadata.key && next.chapter && next.chapter!==metadata.chapter &&
          compareChapters(next.chapter,identifier)!==-1) progress.next={from:url,url:nextUrl,chapter:next.chapter};
      else delete progress.next;
    }
    const before = progress.completed;
    if (completed) {
      const order = before ? compareChapters(identifier, before) : 1;
      if (order === 1) {
        progress.completed = identifier;
        progress.completedSource = metadata.source;
      }
      if (order === null) progress.unordered = [...new Set([...(progress.unordered ?? []), identifier])];
    }
    await store('entries').put(entry);
    const patch = {};
    if (previousCurrent !== progress.current) patch.resumeChapter = progress.current.slice(0, 100);
    if (before !== progress.completed) {
      patch.completedChapter = progress.completed.slice(0, 100);
      const numeric = /^\d+(?:\.\d+)?$/.test(progress.completed) ? Number(progress.completed) : null;
      if (numeric === null || numeric <= 1e9) patch.progress = numeric;
    }
    if (syncAccount&&Object.keys(patch).length) await queueTracking(store,entry,patch);
    return entry.id;
  });
}

export async function queueTracking(store, entry, patch, media) {
  if (!entry.account?.key || entry.account.deleted || entry.account.privateReading) return;
  const outbox = store('outbox');
  const old = await outbox.get(entry.id);
  if (!entry.account.trackingId&&!media&&!old?.media) return;
  await outbox.put({...old, id:entry.id, type:'tracking', accountKey:entry.account.key,
    desired:{...old?.desired,...patch}, ...(media && {media}), status:old?.status ?? 'queued'});
}
