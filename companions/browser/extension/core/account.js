import {all, get, transaction} from './db.js';
import {aniListUrl, now, webUrl} from './archive.js';
import {catalogOnly} from './reader-library.js';
import {queueTracking} from './library.js';
import {discoverySource, sourceKey} from './game-source.js';
import {accountKey, visibleToAccount} from './account-scope.js';
import {describeOfficialReader} from './adapters.js';
import {serialCatalogMatches} from './reading-lookup.js';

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

async function request(connection, path, {method = 'GET', payload, key, timeout=10000} = {}, fetcher = fetch) {
  const response = await fetcher(connection.origin + path, {
    method, credentials:'omit', redirect:'error', cache:'no-store', signal:AbortSignal.timeout(timeout),
    headers: {...(connection.token ? {Authorization:'Bearer ' + connection.token} : {}),
      ...(payload ? {'Content-Type':'application/json'} : {}), ...(key ? {'Idempotency-Key':key} : {})},
    ...(payload ? {body:JSON.stringify(payload)} : {}),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw Object.assign(new Error(body?.message || 'OmniList API returned HTTP ' + response.status + '.'),
      {...body,status:response.status,retryAfter:response.headers.get('Retry-After')??body?.retryAfter});
  }
  return response.status === 204 ? null : response.json();
}

async function authenticatedRequest(connection, path, options, fetcher = fetch) {
  try {
    return await request(connection, path, options, fetcher);
  } catch (error) {
    if (![401,403].includes(error.status) || !connection.renew) throw error;
    const renewed=await connection.renew();
    if (!renewed||renewed.origin!==connection.origin||renewed.userId!==connection.userId) {
      throw Object.assign(new Error('The linked account changed. Sign in to the original account to resume.'),{status:401});
    }
    Object.assign(connection,renewed);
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
    const webtoon = /^reading:webtoon:([1-9]\d{0,11})$/.exec(value);
    if (webtoon && entry.references?.some(ref => describeOfficialReader(webUrl(ref.url))?.key === value)) {
      return [{provider:'WEBTOON', domain:'WEBCOMIC', externalId:webtoon[1]}];
    }
    const viz = /^reading:viz:([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(value);
    if (viz && entry.references?.some(ref => describeOfficialReader(webUrl(ref.url))?.key === value)) {
      return [{provider:'VIZ', domain:'MANGA', externalId:viz[1]}];
    }
    const game = /^game:f95:(\d+)$/.exec(value);
    return game ? [{provider:'F95', domain:'GAME', externalId:game[1]}] : [];
  }).slice(0, 20);
}

function identity(entry, matching = false) {
  return {title:entry.title.slice(0,500), kind:entry.kind === 'game' ? 'GAME' : entry.kind === 'reading' ? 'MANGA' : 'BOOK',
    localKey:entry.id, externalRefs:publicRefs(entry),
    ...(matching ? {} : {aliases:entry.aliases.slice(0,30).map(title => ({title:title.slice(0,500), language:'und'}))})};
}

const exactPath = id => {
  if (!validId(id)) throw new Error('Select a saved reading title.');
  return '/reading-resume/' + id;
};
export function readExactResume(connection,id) {
  return api(connection,exactPath(id));
}
export function saveExactResume(connection,id,payload,key) {
  return api(connection,exactPath(id),{method:'POST',payload,key});
}

export async function supportsReviewedReading(connection) {
  try { return (await api(connection,'/reading-resume'))?.reviewedSave === true; }
  catch (error) {
    if (error.status === 404 || error instanceof SyntaxError) return false;
    throw error;
  }
}

export function saveReviewedReading(connection,payload,key) {
  return api(connection,'/reading-resume',{method:'POST',payload,key});
}

export async function readReadingInventory(connection,id,savedWorkRevision) {
  if (!validId(id)) throw new Error('Select a saved reading title.');
  try {
    return await api(connection,'/reading-inventory/'+id+(savedWorkRevision===1?'?savedWorkRevision=1':''));
  } catch (error) {
    if (error.status===404 && savedWorkRevision!==1) return {rows:[]};
    throw error;
  }
}

// A sleeping Website needs one bounded wake-up, shared by concurrent workflows.
// Never reuse capabilities on a later visit and never send credentials to this route.
const waking = new Map();
export function readWebsiteCapabilities({origin}) {
  if (!waking.has(origin)) {
    const wake=request({origin},API+'/capabilities',{timeout:35000}).catch(error=>{
      if (error.status!==404&&!(error instanceof SyntaxError)) throw error;
    }).finally(()=>waking.delete(origin));
    waking.set(origin,wake);
  }
  return waking.get(origin);
}

export async function readSavedWorkCapabilities(connection) {
  const capability=await readWebsiteCapabilities(connection);
  return capability?.available!==false&&capability?.savedWork?.revision===1?capability.savedWork:undefined;
}

export function retryDelay(error,attempt=0,now=Date.now()) {
  const value=String(error.retryAfter??'').trim();
  const retryAt=/^\d+$/u.test(value)?Math.min(8640000000000000,now+Number(value)*1000):Date.parse(value);
  const base=Math.min(300000,5000*2**Math.min(6,attempt));
  return Math.max(Number.isFinite(retryAt)?retryAt-now:0,Math.round(base*(1+Math.random()/4)));
}

export async function readInventoryBatch(connection,items) {
  if (!Array.isArray(items)||!items.length||items.length>50||
      items.some(({trackingId,sourceKey})=>!validId(trackingId)||!/^[a-f0-9]{64}$/u.test(sourceKey))) {
    throw new Error('Select valid reading sources for verification.');
  }
  const result=await api(connection,'/reading-inventory/readback',{method:'POST',payload:{items},timeout:25000});
  if (result?.ownerId!==connection.userId||!Array.isArray(result.items)||result.items.length!==items.length) {
    throw new Error('The Website did not return every requested source for this owner.');
  }
  const bySource=new Map(result.items.map(row=>[row.sourceKey,row]));
  if (bySource.size!==items.length||items.some(({trackingId,sourceKey})=>bySource.get(sourceKey)?.trackingId!==trackingId)) {
    throw new Error('The Website returned different reading sources than requested.');
  }
  return bySource;
}

export function readReadingObservations(connection,trackingId,sourceKey,after) {
  if (!validId(trackingId) || !/^[a-f0-9]{64}$/u.test(sourceKey) || after && !validId(after)) {
    throw new Error('Invalid saved reading observation reference.');
  }
  return api(connection,'/reading-inventory/'+trackingId+'/sources/'+sourceKey+'/observations'+(after?'?after='+after:''));
}

export function saveReadingProgress(connection,trackingId,sourceKey,payload,key) {
  if (!validId(trackingId) || !/^[a-f0-9]{64}$/u.test(sourceKey)) throw new Error('Invalid saved reading source.');
  return api(connection,'/reading-inventory/'+trackingId+'/sources/'+sourceKey+'/progress',{method:'POST',payload,key});
}

export async function supportsReadingEnrichment(connection) {
  if (new URL(connection.origin).hostname !== '127.0.0.1') return false;
  try { return (await api(connection,'/reading-enrichment'))?.available === true; }
  catch (error) { if (error.status === 404 || error instanceof SyntaxError) return false; throw error; }
}

export function saveReadingInventory(connection,row,key) {
  return api(connection,'/reading-inventory',{method:'POST',payload:{confirmed:true,rows:[row]},key});
}

export function readingEnrichment(connection,id,payload,key) {
  if (!validId(id)) throw new Error('Select a saved reading title.');
  return api(connection,'/reading-enrichment/'+id,payload ? {method:'POST',payload,key} : undefined);
}

export async function readingEnrichmentQueue(connection) {
  return (await api(connection,'/reading-enrichment?queue=1')).ids;
}

export function searchReadingProviders(connection,title) {
  return api(connection,'/catalog/reading-provider-candidates',{method:'POST',payload:{title}});
}

export function searchReadingAlias(connection,title) {
  return api(connection,'/catalog/reading-candidates',{method:'POST',payload:{title}});
}

export function setTentativeReadingRating(connection,tracking,rating,key) {
  return api(connection,'/mutations',{method:'POST',key,payload:{
    type:'tracking',id:tracking.id,baseRevision:tracking.revision,patch:{rating},
  }});
}

export function readingBatchRequest(connection,path='',options) {
  return api(connection,'/reading-batches'+path,{...options,timeout:25000});
}

export function previewReadingInventory(connection,terms) {
  return api(connection,'/reading-inventory/resolve',{method:'POST',payload:terms});
}

export function matchReadingSource(entry,connection) {
  if (entry.kind==='reading'&&entry.references?.length&&catalogOnly(entry)) return {outcome:'not_attempted',matches:[]};
  const externalRefs = publicRefs(entry).filter(({provider,domain,externalId}) =>
    ['MANGA','MANHWA','MANHUA','WEBCOMIC'].includes(domain) &&
    (/^[a-z\d_-]{1,180}$/i.test(externalId) || provider === 'TAPPYTOON' && /^book\/[a-z\d-]{1,175}$/i.test(externalId)));
  return externalRefs.length ? api(connection,'/catalog/match',{method:'POST',payload:{externalRefs}}) : {outcome:'not_attempted',matches:[]};
}

export async function matchRemote(entry,connection) {
  if (entry.kind==='reading'&&catalogOnly(entry)) return {outcome:'not_attempted',matches:[]};
  const payload = identity(entry,true);
  if (entry.kind === 'reading') {
    const identified = serialCatalogMatches(await matchReadingSource(entry,connection));
    if (identified.outcome !== 'unmatched') return identified;
    try {
      return serialCatalogMatches(await searchReadingAlias(connection,payload.title));
    } catch (error) {
      if (error.status !== 404 && !(error instanceof SyntaxError)) throw error;
    }
    return serialCatalogMatches(await api(connection,'/catalog/match',{method:'POST',payload:{title:payload.title,kind:payload.kind}}));
  }
  return api(connection,'/catalog/match',{method:'POST',payload});
}

function websiteValue(entry, change, keepLocal = false) {
  if (entry.account.privateReading) return;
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

function websiteCollection(folder, change, linked, privateIds = new Set(), localPrivate = new Set()) {
  folder.account.baseRevision = change.revision;
  if (change.deleted) {
    folder.account.deleted = true;
    return;
  }
  folder.account.deleted = false;
  folder.name = change.value.name;
  const ids = change.value.mediaIds.filter(id => !privateIds.has(id));
  const local = Object.entries(folder.members).filter(([id]) => localPrivate.has(id));
  folder.members = Object.fromEntries([...ids.flatMap((mediaId, index) => linked.has(mediaId) ? [[linked.get(mediaId),index]] : []),...local]);
  folder.account.unlinkedMediaIds = ids.filter(mediaId => !linked.has(mediaId));
}

const privateRemote = change => Boolean(change.value?.privateReading || change.value?.privateReadingIdentity || change.value?.privateReadingManaged);
const scopeValue = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value) ? value : null;
const syncId = key => 'sync|' + key;
const validAuthority = value => validId(value?.deviceId) && Number.isSafeInteger(value.revision) && value.revision >= 0;
const sameCheckpoint = (left,right) => left?.scope === right?.scope && left?.deviceId === right?.deviceId &&
  left?.revision === right?.revision && left?.cursor === right?.cursor;

async function alignReadingScope(connection, scope, authority, expected) {
  const key = accountKey(connection);
  const result = await transaction(['settings','remote','entries','collections'],'readwrite',async store => {
    const settings = store('settings');
    const previous = await settings.get(syncId(key));
    if (expected && !sameCheckpoint(previous,expected)) return {checkpoint:previous,stale:true};
    if (validAuthority(authority) && previous?.deviceId === authority.deviceId && authority.revision < previous.revision) {
      return {checkpoint:previous,stale:true};
    }
    const deviceId = authority?.deviceId ?? previous?.deviceId;
    const revision = authority?.revision ?? previous?.revision;
    if (previous?.scope === scope && previous.deviceId === deviceId && previous.revision === revision) return {checkpoint:previous};
    const remote = store('remote'), entries = store('entries'), collections = store('collections');
    for (const row of (await remote.all()).filter(row => row.key === key)) {
      if (privateRemote(row.change) || row.change.type === 'collection' || row.change.type === 'identity') await remote.delete(row.id);
      else await remote.put({...row,scope});
    }
    for (const entry of (await entries.all()).filter(entry => belongs(entry,connection) && entry.account.privateReading)) {
      delete entry.website;
      delete entry.account.mediaId;
      delete entry.account.baseRevision;
      await entries.put(entry);
    }
    for (const folder of (await collections.all()).filter(folder => belongs(folder,connection))) {
      delete folder.account.unlinkedMediaIds;
      await collections.put(folder);
    }
    for (const state of (await store('settings').all()).filter(row => row.id.startsWith('private-reading|' + key + '|') && row.draft)) {
      if (state.draft.started) {
        delete state.draft.website;
      } else {
        delete state.draft;
      }
      await store('settings').put(state);
    }
    const next = {id:syncId(key),cursor:0,scope,deviceId,revision,rebuilding:true};
    await settings.put(next);
    return {checkpoint:next,invalidated:Boolean(previous?.scope)};
  });
  if (result.invalidated && globalThis.chrome?.runtime?.sendMessage) {
    void chrome.runtime.sendMessage({type:'private-reading-invalidated',owner:key}).catch(() => {});
  }
  return result;
}

export async function refreshReadingScope(connection, authority) {
  const valid = validAuthority(authority) ? authority : null;
  const {checkpoint,stale} = await alignReadingScope(connection,scopeValue(valid?.approval),valid);
  if (stale) return false;
  if (checkpoint.rebuilding) await pullAccount(connection);
  const current = await get('settings',syncId(accountKey(connection)));
  return Boolean(valid && current?.deviceId === valid.deviceId && current.revision === valid.revision &&
    current.scope === scopeValue(valid.approval));
}

export async function forgetReadingScope(connection) {
  await alignReadingScope(connection,null);
}

export async function pullAccount(connection, fetcher = fetch, pageLimit = 10) {
  const key = accountKey(connection);
  let checkpoint = await get('settings',syncId(key));
  let cursor = checkpoint?.cursor ?? 0;
  for (let page = 0; page < pageLimit; page++) {
    let delta;
    try {
      delta = await api(connection, '/sync?after=' + cursor + '&limit=200', {}, fetcher);
    } catch (error) {
      await alignReadingScope(connection,null,null,checkpoint);
      throw error;
    }
    const observed = {deviceId:delta.privateReadingDevice,revision:delta.privateReadingRevision,approval:delta.privateReadingScope};
    const authority = validAuthority(observed) ? observed : null;
    const scope = scopeValue(authority?.approval);
    if (authority && checkpoint?.deviceId === authority.deviceId && authority.revision < checkpoint.revision) {
      throw new Error('OmniList returned an obsolete reading scope. Refresh the account library.');
    }
    const deviceChanged = authority && checkpoint?.deviceId && checkpoint.deviceId !== authority.deviceId;
    if (deviceChanged || scope && (checkpoint?.scope !== scope || checkpoint.deviceId !== authority.deviceId || checkpoint.revision !== authority.revision)) {
      // A sync payload cannot restore private access. Confirm new permissions directly with the device endpoint.
      const confirmed = await api(connection,'/private-reading/permission',{},fetcher).catch(() => null);
      if (!validAuthority(confirmed) || confirmed.deviceId !== authority.deviceId || confirmed.revision !== authority.revision ||
          confirmed.approval !== scope) {
        await alignReadingScope(connection,null,validAuthority(confirmed) && !confirmed.approval ? confirmed : null);
        throw new Error('OmniList could not verify the scope of this library response.');
      }
    }
    if (checkpoint?.scope !== scope || authority && (checkpoint?.deviceId !== authority.deviceId || checkpoint?.revision !== authority.revision)) {
      const aligned = await alignReadingScope(connection,scope,authority,checkpoint);
      if (aligned.stale) throw new Error('OmniList returned an obsolete reading scope. Refresh the account library.');
      checkpoint = aligned.checkpoint;
      if (cursor !== 0) {
        cursor = 0;
        continue;
      }
    }
    if (!Array.isArray(delta.changes) || !Number.isSafeInteger(delta.cursor) || delta.cursor < cursor ||
        delta.hasMore && delta.cursor === cursor) throw new Error('The companion API returned an invalid sync cursor.');
    await transaction(['remote','entries','collections','outbox','settings'], 'readwrite', async store => {
      const current = await store('settings').get(syncId(key));
      if (!current || !sameCheckpoint(current,checkpoint)) {
        throw new Error('The account snapshot changed while syncing. Refresh the account library.');
      }
      const entries = await store('entries').all();
      const accountEntries = entries.filter(entry => belongs(entry, connection));
      const linked = new Map(accountEntries.map(entry => [entry.account.trackingId, entry]));
      const localPrivate = new Set(accountEntries.filter(entry => entry.account.privateReading).map(entry => entry.id));
      const linkedMedia = new Map(accountEntries.filter(entry => !localPrivate.has(entry.id)).map(entry => [entry.account.mediaId, entry.id]));
      const relevantRemote = delta.changes.some(change => change.type === 'collection') ? await store('remote').all() : [];
      const privateIds = new Set(relevantRemote.filter(row => row.key === key && privateRemote(row.change))
        .map(row => row.change.value.media?.id ?? row.change.id));
      for (const change of delta.changes.filter(privateRemote)) privateIds.add(change.value.media?.id ?? change.id);
      const collections = store('collections');
      const folders = new Map((await collections.all()).filter(folder => belongs(folder, connection) && folder.account.collectionId)
        .map(folder => [folder.account.collectionId, folder]));
      for (const change of delta.changes) {
        if (!scope && privateRemote(change)) continue;
        const id = remoteKey(connection, change.type, change.id);
        const cached = await store('remote').get(id);
        if (cached?.change.revision > change.revision) continue;
        await store('remote').put({id,key,scope,change});
        if (change.type === 'collection') {
          const folder = folders.get(change.id);
          if (folder && !folder.dirty && change.revision >= folder.account.baseRevision && !await store('outbox').get('collection|' + folder.id)) {
            websiteCollection(folder, change, linkedMedia, privateIds, localPrivate);
            await collections.put(folder);
          }
          continue;
        }
        const entry = change.type === 'tracking' ? linked.get(change.id) : null;
        if (!entry || entry.account.privateReading || await store('outbox').get(entry.id)) continue;
        if (change.deleted) {
          entry.website = null;
          entry.account = {...entry.account, deleted:true, baseRevision:change.revision};
        } else if (change.revision >= entry.account.baseRevision) websiteValue(entry, change);
        await store('entries').put(entry);
      }
      await store('settings').put({...current,cursor:delta.cursor,rebuilding:delta.hasMore,
        ...(!delta.hasMore&&{lastCompleteAt:now()})});
    });
    cursor = delta.cursor;
    checkpoint = {...checkpoint,cursor};
    if (!delta.hasMore) return true;
  }
  return false;
}

const gameChunkSize=25, gameJobLimit=10000;

export function enrollAccountGames(connection,rows,key) {
  return api(connection,'/imports',{method:'POST',key,timeout:25000,payload:{savedWorkRevision:1,existing:'skip',rows}});
}

export async function readDesktopInventory(connection) {
  const page=await api(connection,'/desktop-inventory');
  const records=new Map();
  if (page?.ownerId!==connection.userId || page.revision!==1 || !Array.isArray(page.records) ||
      typeof page.complete!=='boolean' || page.records.length>2000 ||
      (page.complete||page.records.length) && (!(Date.parse(page.validUntil)>Date.now()) ||
      !(Date.parse(page.capturedAt)>Date.now()-300000) || Date.parse(page.capturedAt)>Date.now()+60000)) {
    throw Error('Current Desktop coverage could not be verified.');
  }
  for (const row of page.records) {
    if (!/^[1-9]\d{0,14}$/.test(row?.externalId) || typeof row.externalId!=='string' || records.has(row.externalId) ||
        [row.installed,row.saveOnly,row.played,row.ambiguous].some(value=>typeof value!=='boolean') ||
        row.installed && row.saveOnly || row.version && !row.installed || row.playedVersion && !row.played ||
        row.playedStatus!==undefined && (!row.played || !['playing','completed','on-hold','dropped'].includes(row.playedStatus)) ||
        row.playedAt && (!row.playedVersion || !Number.isFinite(Date.parse(row.playedAt)) ||
          Date.parse(row.playedAt)>Date.parse(page.capturedAt))) {
      throw Error('Desktop evidence was inconsistent.');
    }
    records.set(row.externalId,row);
  }
  return {...page,records};
}

export async function readGameProof(connection,threads) {
  const evidence=new Map();
  for (let start=0;start<threads.length;start+=100) {
    const requested=threads.slice(start,start+100);
    const page=await api(connection,'/game-cleanup-evidence',{method:'POST',payload:{threads:requested}});
    if (page?.ownerId!==connection.userId || page.revision!==1 || !Array.isArray(page.rows) ||
        page.rows.length!==requested.length) throw Error('The Website returned incomplete game evidence.');
    for (const row of page.rows) {
      if (!requested.includes(row?.thread) || evidence.has(row.thread) ||
          !['available','tracked','missing','ambiguous','unverified'].includes(row.state) ||
          ['available','tracked'].includes(row.state) && (!validId(row.mediaId) || row.verification!=='verified' ||
            typeof row.pageReady!=='boolean' || row.pageReady && !(typeof row.version==='string' && row.version.trim())) ||
          row.state==='tracked' && (!validId(row.trackingId) || !Number.isSafeInteger(row.trackingRevision) ||
            row.trackingRevision<1 || typeof row.claimed!=='boolean' || !['private','public'].includes(row.visibility))) {
        throw Error('The Website could not verify exact game bindings.');
      }
      evidence.set(row.thread,row);
    }
  }
  return evidence;
}

export async function accountGameHistory(connection,trackingId) {
  if (!validId(trackingId)) throw new Error('Invalid game tracking ID.');
  const events=[], cursors=new Set();
  let after;
  do {
    const page=await api(connection,'/tracking/'+trackingId+'/history'+(after?'?after='+after:''));
    if (page.trackingId!==trackingId||!Array.isArray(page.events)||page.next!=null&&(!validId(page.next)||cursors.has(page.next))) {
      throw new Error('The Website returned incomplete game history.');
    }
    events.push(...page.events);
    after=page.next;
    cursors.add(after);
  } while (after);
  return {trackingId,events};
}

export function saveGameInterests(connection,content,key,details,archiveById=true) {
  return api(connection,'/game-interests',{method:'POST',key,timeout:60000,payload:{confirmed:true,content,details,...(archiveById&&{archiveById})}});
}

export function readingLinksRequest(connection,{after,payload,key}={}) {
  return api(connection,'/reading-links'+(after?'?after='+encodeURIComponent(after):''),
    payload?{method:'POST',payload,key,timeout:25000}:undefined);
}

export async function readGameInterests(connection,limit) {
  const bySource=new Map(), cursors=new Set();
  let after;
  do {
    const params=new URLSearchParams();
    if (limit===250) params.set('limit','250');
    if (after) params.set('after',after);
    const page=await api(connection,'/game-interests'+(params.size?'?'+params:''));
    if (page?.ownerId!==connection.userId||!Array.isArray(page.rows)||
        page.next!=null&&(typeof page.next!=='string'||!page.next||cursors.has(page.next))) {
      throw new Error('The Website did not confirm this account’s interests.');
    }
    for (const row of page.rows) {
      const key=sourceKey(row.provider,row.externalId);
      if (!key||row.provider!=='F95'||!validId(row.id)||!Number.isSafeInteger(row.revision)||bySource.has(key)) {
        throw new Error('The Website returned ambiguous game interests.');
      }
      bySource.set(key,row);
    }
    after=page.next;
    cursors.add(after);
  } while (after);
  return bySource;
}

export async function accountGameSourceClaim(connection,trackingId,externalId) {
  if (!validId(trackingId)) throw new Error('Invalid game tracking ID.');
  const cursors=new Set();
  let after,verification;
  do {
    const page=await api(connection,'/tracking/'+trackingId+'/game-source-claims'+(after?'?after='+after:''));
    if (page.trackingId!==trackingId||!Array.isArray(page.claims)||page.next!=null&&(!validId(page.next)||cursors.has(page.next))) {
      throw Error('Incomplete source confirmation. Keep these tabs open.');
    }
    for (const row of page.claims) {
      if (row.provider!=='F95'||row.domain!=='GAME'||row.externalId!==externalId) continue;
      if (verification||!['unverified','verified'].includes(row.verification)) throw Error('Ambiguous game source confirmation.');
      verification=row.verification;
    }
    after=page.next;
    cursors.add(after);
  } while (after);
  return verification;
}

export async function readFreshGameTracking(connection) {
  // Build fresh evidence independently of the local library cache. A cached
  // row plus an empty delta cannot establish the current owner association.
  const tracked=new Map();
  let cursor=0;
  for (;;) {
    const page=await api(connection,'/sync?after='+cursor+'&limit=200',{timeout:28000});
    if (!Array.isArray(page?.changes)||!Number.isSafeInteger(page.cursor)||page.cursor<cursor||
        typeof page.hasMore!=='boolean'||page.hasMore&&page.cursor===cursor) {
      throw new Error('The Website returned incomplete game tracking.');
    }
    for (const change of page.changes) {
      if (change.type!=='tracking') continue;
      if (!validId(change.id)||!Number.isSafeInteger(change.revision)||change.revision<0||
          tracked.get(change.id)?.revision>change.revision) throw new Error('Invalid game tracking record.');
      if (change.deleted) tracked.delete(change.id);
      else if (['GAME','VN','AVN'].includes(change.value?.media?.kind)&&validId(change.value.media.id)) tracked.set(change.id,change);
    }
    if (!page.hasMore) return [...tracked.values()];
    cursor=page.cursor;
  }
}

export async function compareAccountGames(connection, keys) {
  if (!Array.isArray(keys) || !keys.length || keys.length > gameJobLimit || new Set(keys).size !== keys.length) {
    throw new Error('Select up to 10,000 unique game identities.');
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
  const matched = new Map();
  for (let offset=0;offset<items.length;offset+=gameChunkSize) {
    const chunk=items.slice(offset,offset+gameChunkSize);
    const allowed=new Set(chunk.map(item=>item.key));
    const {items:resolutions}=await authenticatedRequest(connection,'/api/companion/catalog/resolve',{
      method:'POST',payload:{items:chunk},
    });
    for (const item of resolutions) {
      if (!allowed.has(item.key) || matched.has(item.key)) throw new Error('Unexpected provider identity in account comparison.');
      const exactId=item.state==='exact'&&validId(item.omniListId)?item.omniListId:null;
      const entry=exactId&&tracked.get(exactId);
      matched.set(item.key,entry ? {state:'matched',rating:entry.rating,status:entry.status,mediaId:exactId,
        installedVersion:entry.installedVersion,lastPlayedVersion:entry.lastPlayedVersion} :
        complete&&exactId ? {state:'new',mediaId:exactId} : {state:'unknown'});
    }
    for (const {key} of chunk) if (!matched.has(key)) matched.set(key,{state:'unknown'});
  }
  return [...matched];
}

export async function saveAccountGames(connection, selections) {
  if (!Array.isArray(selections) || !selections.length || selections.length > gameJobLimit ||
      selections.some(item => !validId(item?.mediaId))) throw new Error('Select games with exact catalog identities to save.');
  const matches = new Map(await compareAccountGames(connection,selections.map(item => item.key)));
  const ids = new Set();
  for (const {key,mediaId} of selections) {
    if (matches.get(key)?.mediaId !== mediaId) throw new Error('A catalog or account match changed. Compare again before saving.');
    ids.add(mediaId);
  }
  const rows=[...ids].map(id=>({media:{id},baseRevision:0,patch:{}}));
  for (let offset=0;offset<rows.length;offset+=gameChunkSize) {
    await api(connection,'/imports',{method:'POST',key:crypto.randomUUID(),payload:{existing:'skip',
      rows:rows.slice(offset,offset+gameChunkSize)}});
  }
  // Readback is separate from the committed save; an unavailable refresh is safe to retry.
  const comparison = await compareAccountGames(connection,selections.map(item => item.key)).catch(() => null);
  return {count:ids.size,comparison,verified:comparison?.length === selections.length &&
    comparison.every(([,row]) => row.state === 'matched')};
}

export async function cachedAccountLibrary(connection) {
  const key = accountKey(connection);
  const scope = (await get('settings',syncId(key)))?.scope ?? null;
  return (await all('remote')).filter(row => row.key === key && row.change.type === 'tracking' && !row.change.deleted &&
      (!privateRemote(row.change) || scope && row.scope === scope))
    .map(({change}) => ({...change.value,trackingId:change.id,privateProjection:privateRemote(change)}))
    .map(value => ({id:value.media.id,title:value.media.title,kind:value.media.kind,status:value.status,privateProjection:value.privateProjection,
      rating:value.rating,progress:value.progress,progressTotal:value.progressTotal,progressUnit:value.progressUnit,
      chapter:value.completedChapter,resumeChapter:value.resumeChapter,publication:value.media.publication?.status,
      provisional:value.media.provisional===true,
      ...(reading.has(value.media.kind) && validId(value.trackingId) && {exactTrackingId:value.trackingId,
        ...(value.media.provisional === false && validId(value.media.id) && {catalogReadingId:value.media.id})}),
      ...(value.privateProjection && value.privateReading?.source &&
        {privateSource:value.privateReading.source,privateTrackingId:value.trackingId})}));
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
    if (!entry || entry.kind==='reading'&&catalogOnly(entry) || entry.account?.privateReading || change?.value?.privateReading || change?.value?.privateReadingManaged ||
        !visibleToAccount(entry,accountKey(connection)) || !validId(change?.id) || !validId(change.value?.media?.id)) {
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
  if (!validId(mediaId)) throw new Error('Choose a public catalog title or review a private reading save.');
  return transaction(['entries','outbox'], 'readwrite', async store => {
    const entries = store('entries');
    const entry = await entries.get(entryId);
    if (!entry) throw new Error('Title is missing.');
    if (entry.kind==='reading'&&catalogOnly(entry)) throw new Error('Choose a reading capture. AniList pages are catalog references.');
    if (entry.account && (!belongs(entry, connection) || entry.account.trackingId)) throw new Error('This title is already linked to an account.');
    entry.account = {key:accountKey(connection), baseRevision:0, ...(mediaId && {mediaId})};
    await entries.put(entry);
    const patch = {rating:entry.rating ?? null, ...(entry.personalStatus && {status:entry.personalStatus}), ...(entry.following && {following:true})};
    if (entry.kind === 'reading' && !patch.status && !entry.resumeCandidate?.chapter &&
        !entry.progress?.current && !entry.progress?.completed && !entry.references?.some(ref => ref.chapter)) patch.status = 'planning';
    if (entry.kind !== 'game') Object.assign(patch, progressPatch(entry));
    await queueTracking(store, entry, patch, {id:mediaId});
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
    const delay=Math.max(retryDelay(error,attempts,time),Math.min(3600000,5000*2**Math.min(attempts,10)));
    return {...job,status:'retry',attempts,nextAt:time+delay,error:error.message};
  }
}

export async function syncOne(id, connection) {
  const job = await transaction(['entries','collections','outbox'], 'readwrite', async store => {
    const table = store('outbox');
    const current = await table.get(id);
    if (!current || current.accountKey !== accountKey(connection) || current.status === 'conflict' || (current.nextAt ?? 0) > Date.now()) return null;
    const entry = current.type === 'collection' ? await store('collections').get(current.resourceId) : await store('entries').get(id);
    if (!entry || !belongs(entry, connection)) return null;
    const account = entry.account;
    if (current.type === 'tracking' && (account.privateReading || !account.trackingId && !validId(account.mediaId))) {
      await table.put({...current,status:'conflict',error:'Review this title using private reading instead.'});
      return null;
    }
    if (current.operation) return current;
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

function requireReviewedValues(job,remote,connection,review) {
  if (job.accountKey!==accountKey(connection)||review && (remote.id!==review.remoteId||
      remote.revision!==review.revision||JSON.stringify(job.desired)!==JSON.stringify(review.desired))) {
    throw new Error('A value changed since this decision was displayed. Refresh the conflict before choosing.');
  }
}

export async function resolveConflict(id, choice, connection, review) {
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
    requireReviewedValues(job,remote,connection,review);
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
    const old = progress.completed ?? null, current = progress.current ?? null, resume = progress.resumeUrl ?? null, rating = entry.rating ?? null;
    const personalStatus = entry.personalStatus;
    const following = Boolean(entry.following);
    for (const key of ['completed','current','latest','resumeUrl']) {
      if (typeof changes[key] === 'string') progress[key] = changes[key].trim() || null;
    }
    if (progress.resumeUrl && (!webUrl(progress.resumeUrl)||aniListUrl(progress.resumeUrl))) throw new Error('Enter a chapter URL from a reader website.');
    if (old !== (progress.completed ?? null) || current !== (progress.current ?? null) || resume !== (progress.resumeUrl ?? null)) {
      progress.correctedAt = now();
    }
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
    const members = Object.keys(folder.members).map(id => entries.get(id)).filter(entry => !entry?.account?.privateReading);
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

export async function resolveCollectionConflict(id, choice, connection, review) {
  await pullAccount(connection);
  return transaction(['outbox','entries','remote','collections'], 'readwrite', async store => {
    const outbox = store('outbox'), collections = store('collections');
    const job = await outbox.get('collection|' + id);
    const folder = await collections.get(id);
    if (!folder || !belongs(folder, connection) || job?.status !== 'conflict') throw new Error('No website collection conflict was found.');
    const remote = (await store('remote').get(remoteKey(connection, 'collection', folder.account.collectionId)))?.change;
    if (!remote || remote.deleted) throw new Error('This website collection is unavailable.');
    requireReviewedValues(job,remote,connection,review);
    if (choice === 'remote') {
      const entries = (await store('entries').all()).filter(entry => belongs(entry,connection));
      const linked = new Map(entries.filter(entry => !entry.account.privateReading).map(entry => [entry.account.mediaId, entry.id]));
      const localPrivate = new Set(entries.filter(entry => entry.account.privateReading).map(entry => entry.id));
      const privateIds = new Set((await store('remote').all()).filter(row => row.key === accountKey(connection) && privateRemote(row.change))
        .map(row => row.change.value.media?.id ?? row.change.id));
      websiteCollection(folder, remote, linked, privateIds, localPrivate);
      folder.dirty = false;
      await outbox.delete(job.id);
    } else {
      folder.account.baseRevision = remote.revision;
      await outbox.put({...job, operation:null, status:'queued', attempts:0, nextAt:0, error:null});
    }
    await collections.put(folder);
  });
}
