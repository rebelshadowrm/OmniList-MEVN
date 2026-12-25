import {all, get, transaction} from './db.js';
import {now, webUrl} from './archive.js';
import {queueTracking} from './library.js';
import {discoverySource, sourceKey} from './game-source.js';
import {accountKey, visibleToAccount} from './account-scope.js';

const API = '/api/companion/v1';
export {accountKey} from './account-scope.js';
const reading = new Set(['MANGA','MANHWA','MANHUA','WEBCOMIC','BOOK']);
const validId = value => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value);
const chapter = value => value == null || value === '' ? null : String(value).slice(0, 100);

export function accountOrigin(value) {
  const url = webUrl(value);
  if (!url || url.pathname !== '/' || url.search || url.hash ||
      (url.protocol !== 'https:' && url.hostname !== '127.0.0.1')) throw new Error('Enter the OmniList website origin, using HTTPS or HTTP on 127.0.0.1.');
  return url.origin;
}

async function request(connection, path, {method = 'GET', payload, key} = {}, fetcher = fetch) {
  const response = await fetcher(connection.origin + path, {
    method, credentials:'omit', redirect:'error', cache:'no-store', signal:AbortSignal.timeout(10000),
    headers: {...(connection.token ? {Authorization:'Bearer ' + connection.token} : {}),
      ...(payload ? {'Content-Type':'application/json'} : {}), ...(key ? {'Idempotency-Key':key} : {})},
    ...(payload ? {body:JSON.stringify(payload)} : {}),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw Object.assign(new Error(body.message || 'OmniList API returned HTTP ' + response.status + '.'), {status:response.status, ...body});
  }
  return response.status === 204 ? null : response.json();
}

async function authenticatedRequest(connection, path, options, fetcher = fetch) {
  try {
    return await request(connection, path, options, fetcher);
  } catch (error) {
    if (![401,403].includes(error.status) || !connection.renew) throw error;
    Object.assign(connection,await connection.renew());
    return request(connection, path, options, fetcher);
  }
}
const api = (connection,path,options,fetcher) => authenticatedRequest(connection,API + path,options,fetcher);

const remoteKey = (connection, type, id) => accountKey(connection) + '|' + type + '|' + id;
const belongs = (entry, connection) => entry.account?.key === accountKey(connection);

function publicRefs(entry) {
  return (entry.identities ?? []).flatMap(value => {
    const catalog = /^catalog:([A-Z0-9_-]+):([A-Z]+):([^:]+)$/.exec(value);
    if (catalog) return [{provider:catalog[1], domain:catalog[2], externalId:catalog[3]}];
    const game = /^game:f95:(\d+)$/.exec(value);
    return game ? [{provider:'F95', domain:'GAME', externalId:game[1]}] : [];
  }).slice(0, 20);
}

function identity(entry, matching = false) {
  return {title:entry.title.slice(0,500), kind:entry.kind === 'game' ? 'GAME' : entry.kind === 'reading' ? 'MANGA' : 'BOOK',
    localKey:entry.id, externalRefs:publicRefs(entry),
    ...(matching ? {} : {aliases:entry.aliases.slice(0,30).map(title => ({title:title.slice(0,500), language:'und'}))})};
}

export const matchRemote = (entry, connection) => api(connection, '/catalog/match',
  {method:'POST', payload:identity(entry, true)});

function websiteValue(entry, change, keepLocal = false) {
  entry.account = {...entry.account, trackingId:change.id, mediaId:change.value.media.id, baseRevision:change.revision};
  const {media, completedChapter, resumeChapter, progress, progressTotal, rating, status, following, monitoring, readingSources} = change.value;
  entry.website = {title:media.title, completedChapter, resumeChapter, progress, rating, status, following, monitoring, readingSources};
  if (entry.title !== media.title) entry.aliases = [...new Set([...entry.aliases, entry.title])];
  entry.title = media.title;
  entry.aliases = [...new Set([...entry.aliases, ...(media.aliases ?? []).map(alias => alias.title)])];
  for (const ref of media.externalRefs ?? []) {
    const id = 'catalog:' + ref.provider + ':' + ref.domain + ':' + ref.externalId;
    if (!entry.identities.includes(id)) entry.identities.push(id);
  }
  if (media.publication?.status && media.publication.status !== 'unknown') entry.publication = media.publication.status;
  if (!keepLocal) {
    entry.rating = rating;
    entry.personalStatus = status;
    entry.following = following;
    entry.progress.completed = completedChapter ?? (Number.isFinite(progress) && progress >= 0 ? String(progress) : null);
    if (resumeChapter && resumeChapter !== entry.progress.current) {
      entry.progress.current = resumeChapter;
      // A local URL remains useful even if another device has a newer chapter identifier.
    }
  }
  if (Number.isFinite(progressTotal) && progressTotal >= 0) entry.progress.latest = String(progressTotal);
}

function websiteCollection(folder, change, linked) {
  folder.account.baseRevision = change.revision;
  if (change.deleted) {
    folder.account.deleted = true;
    return;
  }
  folder.account.deleted = false;
  folder.name = change.value.name;
  const ids = change.value.mediaIds;
  folder.members = Object.fromEntries(ids.flatMap((mediaId, index) => linked.has(mediaId) ? [[linked.get(mediaId),index]] : []));
  folder.account.unlinkedMediaIds = ids.filter(mediaId => !linked.has(mediaId));
}

export async function pullAccount(connection, fetcher = fetch, pageLimit = 10) {
  const key = accountKey(connection);
  let cursor = (await get('settings', 'sync|' + key))?.cursor ?? 0;
  for (let page = 0; page < pageLimit; page++) {
    const delta = await api(connection, '/sync?after=' + cursor + '&limit=200', {}, fetcher);
    if (!Array.isArray(delta.changes) || !Number.isSafeInteger(delta.cursor) || delta.cursor < cursor ||
        delta.hasMore && delta.cursor === cursor) throw new Error('The companion API returned an invalid sync cursor.');
    await transaction(['remote','entries','collections','outbox','settings'], 'readwrite', async store => {
      const entries = await store('entries').all();
      const accountEntries = entries.filter(entry => belongs(entry, connection));
      const linked = new Map(accountEntries.map(entry => [entry.account.trackingId, entry]));
      const linkedMedia = new Map(accountEntries.map(entry => [entry.account.mediaId, entry.id]));
      const collections = store('collections');
      const folders = new Map((await collections.all()).filter(folder => belongs(folder, connection) && folder.account.collectionId)
        .map(folder => [folder.account.collectionId, folder]));
      for (const change of delta.changes) {
        const id = remoteKey(connection, change.type, change.id);
        const cached = await store('remote').get(id);
        if (cached?.change.revision > change.revision) continue;
        await store('remote').put({id, key, change});
        if (change.type === 'collection') {
          const folder = folders.get(change.id);
          if (folder && !folder.dirty && change.revision >= folder.account.baseRevision && !await store('outbox').get('collection|' + folder.id)) {
            websiteCollection(folder, change, linkedMedia);
            await collections.put(folder);
          }
          continue;
        }
        const entry = change.type === 'tracking' ? linked.get(change.id) : null;
        if (!entry || await store('outbox').get(entry.id)) continue;
        if (change.deleted) {
          entry.website = null;
          entry.account = {...entry.account, deleted:true, baseRevision:change.revision};
        } else if (change.revision >= entry.account.baseRevision) websiteValue(entry, change);
        await store('entries').put(entry);
      }
      const checkpoint = await store('settings').get('sync|' + key);
      if (delta.cursor >= (checkpoint?.cursor ?? 0)) await store('settings').put({id:'sync|' + key, cursor:delta.cursor});
    });
    cursor = delta.cursor;
    if (!delta.hasMore) return true;
  }
  return false;
}

export async function compareAccountGames(connection, keys) {
  if (!Array.isArray(keys) || !keys.length || keys.length > 25 || new Set(keys).size !== keys.length) {
    throw new Error('Compare up to 25 unique provider identities at a time.');
  }
  const items = keys.map(key => {
    const source = typeof key === 'string' && discoverySource(key);
    if (!source || sourceKey(source.provider,source.externalId) !== key) throw new Error('Invalid provider identity.');
    return {key,provider:source.provider,providerId:source.externalId};
  });
  const complete = await pullAccount(connection);
  const key = accountKey(connection);
  const tracked = new Map((await all('remote')).filter(row => row.key === key &&
    row.change.type === 'tracking' && !row.change.deleted).map(row => [row.change.value.media.id, row.change.value]));
  const {items: resolutions} = await authenticatedRequest(connection,'/api/companion/catalog/resolve',{
    method:'POST',payload:{items},
  });
  const allowed = new Set(keys);
  const matched = new Map();
  for (const item of resolutions) {
    if (!allowed.has(item.key) || matched.has(item.key)) throw new Error('Unexpected provider identity in account comparison.');
    const entry = item.state === 'exact' && validId(item.omniListId) ? tracked.get(item.omniListId) : null;
    const exactId = item.state === 'exact' && validId(item.omniListId) ? item.omniListId : null;
    matched.set(item.key,entry ? {state:'matched',rating:entry.rating,status:entry.status,mediaId:exactId,
      installedVersion:entry.installedVersion,lastPlayedVersion:entry.lastPlayedVersion} :
      complete && exactId ? {state:'new',mediaId:exactId} : {state:'unknown'});
  }
  return [...matched];
}

export async function saveAccountGames(connection, selections) {
  if (!Array.isArray(selections) || !selections.length || selections.length > 25 ||
      selections.some(item => !validId(item?.mediaId))) throw new Error('Select up to 25 exact games to save.');
  const matches = new Map(await compareAccountGames(connection,selections.map(item => item.key)));
  const ids = new Set();
  for (const {key,mediaId} of selections) {
    if (matches.get(key)?.mediaId !== mediaId) throw new Error('A catalog or account match changed. Compare again before saving.');
    ids.add(mediaId);
  }
  await api(connection,'/imports',{method:'POST',key:crypto.randomUUID(),payload:{existing:'skip',
    rows:[...ids].map(id => ({media:{id},baseRevision:0,patch:{}})),
  }});
  // Readback is separate from the committed save; an unavailable refresh is safe to retry.
  const comparison = await compareAccountGames(connection,selections.map(item => item.key)).catch(() => null);
  return {count:ids.size,comparison,verified:comparison?.length === selections.length &&
    comparison.every(([,row]) => row.state === 'matched')};
}

export async function cachedAccountLibrary(connection) {
  const key = accountKey(connection);
  return (await all('remote')).filter(row => row.key === key && row.change.type === 'tracking' && !row.change.deleted)
    .map(({change:{value}}) => ({id:value.media.id,title:value.media.title,kind:value.media.kind,status:value.status,
      rating:value.rating,progress:value.progress,progressTotal:value.progressTotal,progressUnit:value.progressUnit,
      chapter:value.completedChapter,resumeChapter:value.resumeChapter}));
}

export async function listRemote(connection) {
  await pullAccount(connection);
  const key = accountKey(connection);
  return (await all('remote')).filter(row => row.key === key && row.change.type === 'tracking' && !row.change.deleted &&
    (reading.has(row.change.value.media.kind) || ['GAME','VN','AVN'].includes(row.change.value.media.kind))).map(row => row.change);
}

export function linkRemote(entryId, connection, change) {
  return transaction(['entries','outbox'], 'readwrite', async store => {
    const entries = store('entries');
    const entry = await entries.get(entryId);
    if (!entry || !visibleToAccount(entry,accountKey(connection)) || !validId(change?.id) || !validId(change.value?.media?.id)) {
      throw new Error('Select an existing website entry.');
    }
    if ((await entries.all()).some(other => other.id !== entryId && belongs(other, connection) && other.account.trackingId === change.id)) {
      throw new Error('That website item is already linked to another local title.');
    }
    const job = await store('outbox').get(entryId);
    if (job?.operation && job.status !== 'conflict') throw new Error('A website write is pending. Sync it before relinking.');
    entry.account = {key:accountKey(connection)};
    websiteValue(entry, change, !!(entry.progress.completed || entry.progress.current));
    await store('outbox').delete(entryId);
    await entries.put(entry);
    return entry;
  });
}

function progressPatch(entry) {
  const completedChapter = chapter(entry.progress.completed);
  const numeric = completedChapter && /^\d+(?:\.\d+)?$/.test(completedChapter) ? Number(completedChapter) : null;
  return {completedChapter, resumeChapter:chapter(entry.progress.current),
    ...(numeric === null || numeric <= 1e9 ? {progress:numeric} : {})};
}

export async function queueAccountTitle(entryId, connection, mediaId) {
  return transaction(['entries','outbox'], 'readwrite', async store => {
    const entries = store('entries');
    const entry = await entries.get(entryId);
    if (!entry) throw new Error('Title is missing.');
    if (entry.account && (!belongs(entry, connection) || entry.account.trackingId)) throw new Error('This title is already linked to an account.');
    entry.account = {key:accountKey(connection), baseRevision:0, ...(mediaId && {mediaId})};
    await entries.put(entry);
    const patch = {rating:entry.rating ?? null, ...(entry.personalStatus && {status:entry.personalStatus}), ...(entry.following && {following:true})};
    if (entry.kind !== 'game') Object.assign(patch, progressPatch(entry));
    await queueTracking(store, entry, patch, mediaId ? {id:mediaId} : identity(entry));
  });
}

export async function processOperation(job, connection, fetcher = fetch, time = Date.now()) {
  if (!job?.operation || job.accountKey !== accountKey(connection) || job.status === 'conflict' || (job.nextAt ?? 0) > time) return job;
  const {path, body, key} = job.operation;
  try {
    const reply = await api(connection, path, {method:'POST', payload:body, key}, fetcher);
    const result = reply.results?.[0];
    if (!validId(result?.id) || !Number.isSafeInteger(result.revision)) throw new Error('The companion API did not confirm the mutation.');
    return {...job, status:result.skipped ? 'conflict' : 'done', result,
      ...(result.skipped && {error:'This title is already tracked on the website. Choose which chapter values to keep.'})};
  } catch (error) {
    if (error.status === 409 || error.status === 404 || error.status === 400) {
      return {...job, status:'conflict', error:error.message, conflictId:error.details?.resourceId};
    }
    const attempts = (job.attempts ?? 0) + 1;
    return {...job, status:'retry', attempts, nextAt:time + Math.min(3600000, 5000 * 2 ** Math.min(attempts, 10)), error:error.message};
  }
}

export async function syncOne(id, connection) {
  const job = await transaction(['entries','collections','outbox'], 'readwrite', async store => {
    const table = store('outbox');
    const current = await table.get(id);
    if (!current || current.accountKey !== accountKey(connection) || current.status === 'conflict' || (current.nextAt ?? 0) > Date.now()) return null;
    if (current.operation) return current;
    const entry = current.type === 'collection' ? await store('collections').get(current.resourceId) : await store('entries').get(id);
    if (!entry || !belongs(entry, connection)) return null;
    const account = entry.account;
    const path = current.type === 'collection' || account.trackingId ? '/mutations' : '/imports';
    const patch = current.desired;
    let body;
    if (current.type === 'collection') {
      body = {type:'collection', ...(account.collectionId && {id:account.collectionId}), baseRevision:account.baseRevision, patch};
    } else if (account.trackingId) {
      body = {type:'tracking', id:account.trackingId, baseRevision:account.baseRevision, patch};
    } else {
      body = {existing:'skip', rows:[{media:current.media ?? {id:account.mediaId}, baseRevision:0, patch}]};
    }
    current.operation = {key:crypto.randomUUID(), path, body, patch};
    await table.put(current);
    return current;
  });
  if (!job) return null;
  const outcome = await processOperation(job, connection);
  await transaction(['outbox','entries','collections'], 'readwrite', async store => {
    const outbox = store('outbox');
    const latest = await outbox.get(id);
    if (latest?.operation?.key !== job.operation.key) return;
    if (outcome.status !== 'done') {
      await outbox.put({...outcome, desired:latest.desired});
      return;
    }
    const table = store(job.type === 'collection' ? 'collections' : 'entries');
    const resource = await table.get(job.resourceId ?? id);
    if (resource && belongs(resource, connection)) {
      if (job.type === 'collection') {
        resource.account.collectionId = outcome.result.id;
        if ((resource.editedAt ?? null) === (job.editedAt ?? null) && latest.operation.key === job.operation.key) resource.dirty = false;
      }
      else resource.account.trackingId = outcome.result.id;
      resource.account.baseRevision = outcome.result.revision;
      await table.put(resource);
    }
    const remaining = Object.fromEntries(Object.entries(latest.desired)
      .filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(job.operation.patch[key])));
    if (Object.keys(remaining).length) {
      await outbox.put({...latest, desired:remaining, status:'queued', attempts:0, nextAt:0, operation:null});
    } else await outbox.delete(id);
  });
  return outcome;
}

export async function resolveConflict(id, choice, connection) {
  await pullAccount(connection);
  return transaction(['outbox','entries','remote'], 'readwrite', async store => {
    const outbox = store('outbox');
    const job = await outbox.get(id);
    const entries = store('entries');
    const entry = await entries.get(id);
    if (job?.status !== 'conflict' || !entry || !belongs(entry, connection)) throw new Error('This title has no conflict for the connected account.');
    const remoteId = job.result?.id ?? job.conflictId ?? entry.account.trackingId;
    const remote = (await store('remote').get(remoteKey(connection, 'tracking', remoteId)))?.change;
    if (!remote || remote.deleted) throw new Error('The website item is unavailable. Relink the title to an existing website entry.');
    websiteValue(entry, remote, choice === 'local');
    if (choice === 'remote') await outbox.delete(id);
    else await outbox.put({...job, operation:null, status:'queued', attempts:0, nextAt:0, error:null, result:null, conflictId:null});
    await entries.put(entry);
  });
}

export async function editEntry(id, changes, publish = false) {
  return transaction(['entries','outbox'], 'readwrite', async store => {
    const entries = store('entries');
    const entry = await entries.get(id);
    if (!entry) throw new Error('Title is missing.');
    const progress = entry.progress ??= {};
    const old = progress.completed ?? null, current = progress.current ?? null, rating = entry.rating ?? null;
    const personalStatus = entry.personalStatus;
    const following = Boolean(entry.following);
    for (const key of ['completed','current','latest','resumeUrl']) {
      if (typeof changes[key] === 'string') progress[key] = changes[key].trim() || null;
    }
    if (progress.resumeUrl && !webUrl(progress.resumeUrl)) throw new Error('Resume URL must be an HTTP or HTTPS URL.');
    if (old !== (progress.completed ?? null)) progress.correctedAt = now();
    if (changes.details?.feedUrl !== undefined && changes.details.feedUrl !== entry.feedUrl) delete entry.feed;
    Object.assign(entry, changes.details);
    const patch = {};
    if (publish || old !== (progress.completed ?? null) || current !== (progress.current ?? null)) Object.assign(patch, progressPatch(entry));
    if (rating !== (entry.rating ?? null) || publish) patch.rating = entry.rating ?? null;
    if (entry.personalStatus && entry.personalStatus !== personalStatus) patch.status = entry.personalStatus;
    if (Boolean(entry.following) !== following) patch.following = Boolean(entry.following);
    if (publish && entry.shareResume && webUrl(progress.resumeUrl)) {
      if (!Array.isArray(entry.website?.readingSources)) throw new Error('Sync the website item first so its existing reading links can be preserved.');
      if (progress.resumeUrl.length > 2048) throw new Error('The website accepts resume URLs up to 2,048 characters.');
      const links = entry.website.readingSources.filter(link => link.label !== 'OmniList Browser resume');
      if (links.length >= 20) throw new Error('The website item has no remaining reading-link slots.');
      patch.readingSources = [...links, {label:'OmniList Browser resume', url:progress.resumeUrl}];
    }
    await entries.put(entry);
    if (Object.keys(patch).length) await queueTracking(store, entry, patch);
    return entry;
  });
}

export async function queueCollection(id, connection) {
  return transaction(['collections','entries','outbox'], 'readwrite', async store => {
    const table = store('collections');
    const folder = await table.get(id);
    if (!folder || folder.account && !belongs(folder, connection) || folder.account?.deleted) throw new Error('Collection is unavailable for this account.');
    const entries = new Map((await store('entries').all()).map(entry => [entry.id, entry]));
    const members = Object.keys(folder.members).map(id => entries.get(id));
    if (members.some(entry => !entry || !belongs(entry, connection) || !entry.account.mediaId)) {
      throw new Error('Link or sync all members with this account before publishing the collection.');
    }
    const mediaIds = [...new Set([...members.map(entry => entry.account.mediaId), ...(folder.account?.unlinkedMediaIds ?? [])])];
    if (mediaIds.length > 500) throw new Error('The website accepts up to 500 titles per collection.');
    folder.account ??= {key:accountKey(connection), baseRevision:0};
    await table.put(folder);
    const outboxId = 'collection|' + id;
    const outbox = store('outbox');
    const old = await outbox.get(outboxId);
    await outbox.put({...old, id:outboxId, resourceId:id, type:'collection', accountKey:folder.account.key,
      desired:{name:folder.name, mediaIds}, editedAt:folder.editedAt, status:old?.status ?? 'queued'});
  });
}

export async function resolveCollectionConflict(id, choice, connection) {
  await pullAccount(connection);
  return transaction(['outbox','entries','remote','collections'], 'readwrite', async store => {
    const outbox = store('outbox'), collections = store('collections');
    const job = await outbox.get('collection|' + id);
    const folder = await collections.get(id);
    if (!folder || !belongs(folder, connection) || job?.status !== 'conflict') throw new Error('No website collection conflict was found.');
    const remote = (await store('remote').get(remoteKey(connection, 'collection', folder.account.collectionId)))?.change;
    if (!remote || remote.deleted) throw new Error('This website collection is unavailable.');
    if (choice === 'remote') {
      const linked = new Map((await store('entries').all()).filter(entry => belongs(entry, connection)).map(entry => [entry.account.mediaId, entry.id]));
      websiteCollection(folder, remote, linked);
      folder.dirty = false;
      await outbox.delete(job.id);
    } else {
      folder.account.baseRevision = remote.revision;
      await outbox.put({...job, operation:null, status:'queued', attempts:0, nextAt:0, error:null});
    }
    await collections.put(folder);
  });
}
