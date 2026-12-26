import {get, put, transaction} from './db.js';
import {accountKey, privateRulesForAccount, visibleToAccount} from './account-scope.js';
import {forgetReadingScope, refreshReadingScope} from './account.js';
import {chapterFields, safeChapter, chapterNeedsCorrection} from './private-chapters.js';
import {compareChapters, describe} from './adapters.js';
import {aniListUrl,webUrl} from './archive.js';
import {catalogOnly} from './reader-library.js';

const kinds = ['MANGA','MANHWA','MANHUA','WEBCOMIC','BOOK'];
const statuses = ['planning','reading','completed','paused','dropped','on-hold','repeating'];
const validId = value => typeof value === 'string' && /^[a-f\d]{24}$/.test(value);
const bounded = (value, length) => (typeof value === 'string' ? value.trim().slice(0,length) : '');
const stateId = (account,id) => 'private-reading|' + accountKey(account) + '|' + id;

function sourcePattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length > 400) return null;
  const parts = pattern.split('([^/]+)');
  if (parts.length !== 3 || !/^\^\/(?:[a-z0-9_-]+\/)*$/i.test(parts[0])) return null;
  const optional = parts[1].startsWith('(?:');
  const middle = optional ? parts[1].slice(3) : parts[1];
  const end = optional ? parts[2].startsWith(')?') && parts[2].slice(2) : parts[2];
  if (!/^\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]*$/i.test(middle) || !['$', '/?$'].includes(end)) return null;
  return new RegExp(pattern,'i');
}


export function privateSourceResumeUrl(source, chapter) {
  const pattern = sourcePattern(source?.pattern), origin = webUrl(source?.origin);
  if (!pattern || !origin || aniListUrl(origin) || origin.origin !== source.origin || !/^[a-z0-9][a-z0-9_-]{0,179}$/i.test(source.series)) return null;
  const [prefix,middle] = source.pattern.split('([^/]+)');
  const optional = middle.startsWith('(?:');
  if (chapter == null ? !optional : !safeChapter(chapter)) return null;
  const target = prefix.slice(1)+source.series+
    (chapter == null ? '' : (optional ? middle.slice(3) : middle)+encodeURIComponent(chapter));
  const url = webUrl(origin.origin + target);
  if (!url || url.origin !== origin.origin || url.pathname !== target || url.search || url.hash) return null;
  const match = pattern.exec(url.pathname);
  if (match?.[1] !== source.series ||
      (match[2] ? decodeURIComponent(match[2]) : null) !== (chapter ?? null)) return null;
  return url.href;
}

export async function openSavedPrivateSource(account,id,{open = url => chrome.tabs.create({url})} = {}) {
  if (!validId(id)) throw new Error('Select a saved private reading title.');
  const grant = await readReadingPermission(account);
  const usable = await refreshReadingScope(account,grant).catch(() => false);
  if (!usable || !grant.approval || grant.sourceRecipes !== true) {
    throw new Error('Approve private source recipes for this Browser device on the website.');
  }
  const {value} = await request(account,'record/' + id,grant);
  const chapter = value.resumeChapter ?? value.completedChapter ?? null;
  const url = privateSourceResumeUrl(value.privateReading?.source,chapter);
  if (!url) throw new Error('This source recipe cannot safely rebuild the saved chapter. Restore a local Browser backup for the original link.');
  await open(url);
  return {opened:true,chapter};
}

async function sourceRecipes(account,entry) {
  const rules = privateRulesForAccount(await get('settings','preferences'),accountKey(account));
  const sources = new Map();
  for (const reference of entry.references ?? []) {
    const url = webUrl(reference.url);
    const parsed = url && describe(url.href,null,rules,{allowAliases:false});
    if (!parsed?.rule?.path || !entry.identities.includes(parsed.key)) continue;
    const pattern = parsed.rule.path;
    const series = sourcePattern(pattern)?.exec(url.pathname)?.[1];
    if (!series || !/^[a-z0-9][a-z0-9_-]{0,179}$/i.test(series)) continue;
    const source = {origin:url.origin,series,pattern};
    sources.set(JSON.stringify(source),source);
  }
  return [...sources.values()];
}

export async function observePrivateSource(account,id) {
  if (!validId(id)) throw new Error('Select a saved private reading title.');
  const grant = await readReadingPermission(account);
  const usable = await refreshReadingScope(account,grant).catch(() => false);
  if (!usable || !grant.approval) throw new Error('Approve private reading on the website first.');
  const {value} = await request(account,'record/' + id,grant);
  const source = value.privateReading?.source;
  const pattern = sourcePattern(source?.pattern);
  if (!pattern || !webUrl(source.origin) || webUrl(source.origin).origin !== source.origin ||
      !/^[a-z0-9][a-z0-9_-]{0,179}$/i.test(source.series)) throw new Error('No supported private source recipe is saved.');
  const chapters = new Set();
  for (const tab of await chrome.tabs.query({windowType:'normal'})) {
    if (tab.incognito || tab.pendingUrl) continue;
    const url = webUrl(tab.url);
    if (!url || url.origin !== source.origin || url.pathname.length > 2048) continue;
    const match = pattern.exec(url.pathname);
    if (match?.[1] === source.series && safeChapter(match[2])) chapters.add(match[2]);
  }
  const saved = value.resumeChapter || value.completedChapter;
  return {chapters:[...chapters].slice(0,25),total:chapters.size,
    ahead:saved ? [...chapters].filter(chapter => compareChapters(chapter,saved) === 1).length : null};
}

function privateReadingFields(entry) {
  return {
    title:bounded(entry.title,500),
    aliases:[...new Set((entry.aliases ?? []).map(title => bounded(title,500)).filter(Boolean))].slice(0,5),
    patch:{
      status:statuses.includes(entry.personalStatus) ? entry.personalStatus :
        (entry.progress?.completed || entry.progress?.current ? 'reading' : 'planning'),
      rating:Number.isFinite(entry.rating) && entry.rating >= 0 && entry.rating <= 10 ? entry.rating : null,
      completedChapter:entry.progress?.completed?.trim() || null,
      resumeChapter:entry.progress?.current?.trim() || null,
    },
  };
}

async function request(account, path, {body,approval,key} = {}) {
  const makeRequest = connection => fetch(connection.origin + '/api/companion/v1/private-reading/' + path, {
    method:body ? 'POST' : 'GET', credentials:'omit', cache:'no-store', redirect:'error', signal:AbortSignal.timeout(10000),
    headers:{Authorization:'Bearer ' + connection.token, ...(approval && {'X-OmniList-Reading-Approval':approval}),
      ...(key && {'Idempotency-Key':key}), ...(body && {'Content-Type':'application/json'})},
    ...(body && {body:JSON.stringify(body)}),
  });
  let reply = await makeRequest(account);
  if (reply.status === 401 || (reply.status === 403 && (await reply.clone().json().catch(() => null))?.code === 'invalid_session')) {
    Object.assign(account,await account.renew());
    reply = await makeRequest(account);
  }
  if (!reply.ok) {
    const error = await reply.json().catch(() => ({}));
    if (['private_reading_denied','reading_scope_changed'].includes(error.code)) await forgetReadingScope(account);
    const message = error.message || (reply.status === 404 ? 'Private reading is unavailable on this website.' : 'Private reading request failed.');
    throw Object.assign(new Error(message),{status:reply.status});
  }
  return reply.json();
}

async function readingEntry(account,id) {
  const entry = await get('entries',id);
  if (entry?.kind !== 'reading' || catalogOnly(entry) || !visibleToAccount(entry,accountKey(account)) ||
      (!entry.account?.privateReading && (entry.account?.trackingId || entry.account?.mediaId))) {
    throw new Error('Select an eligible local reading title.');
  }
  return entry;
}

export async function readReadingPermission(account) {
  const grant = await request(account,'permission');
  if (!validId(grant.deviceId)) throw new Error('The website did not identify this Browser device.');
  return grant;
}

export async function manageReadingPermission(account) {
  const {deviceId} = await readReadingPermission(account);
  await chrome.tabs.create({url:account.origin + '/api/companion/link/private-reading/' + deviceId});
}

async function readingContext(account,id) {
  const [entry, grant] = await Promise.all([
    readingEntry(account,id), readReadingPermission(account),
  ]);
  const verified = await refreshReadingScope(account,grant).catch(() => false);
  // Scope changes remove stale previews and strip remote snapshots from recoveries.
  return {entry,grant:verified ? grant : {...grant,approval:null},state:await get('settings',stateId(account,id))};
}

function activeDraft(state,grant) {
  return grant.approval && state?.approval === grant.approval && state.deviceId === grant.deviceId ? state.draft : null;
}

function reviewData(draft) {
  const {action,body,canonical,website,localTitle} = draft;
  return {action,body,key:draft.confirmation ?? draft.key,canonical,website,localTitle,retry:draft.started};
}

async function recoverDraft(state,grant) {
  if (!grant.approval || !state?.draft?.started) return null;
  if (activeDraft(state,grant)) return state.draft;
  const draft = {...state.draft,confirmation:crypto.randomUUID()};
  delete draft.website;
  await put('settings',{...state,...grant,draft});
  return draft;
}

async function privateRecord(account,entry,grant) {
  if (!entry.account?.trackingId || !grant.approval) throw new Error('Approve private reading and save this title first.');
  return request(account,'record/' + entry.account.trackingId,grant);
}

function progressChoices(entry, record) {
  const local = privateReadingFields(entry).patch;
  return Object.entries(local).flatMap(([field,value]) => {
    const chapter = chapterFields.includes(field);
    const current = record.value[field] ?? (field === 'completedChapter' && record.value.progressUnit === 'chapters' &&
      record.value.progress != null ? String(record.value.progress) : null);
    if (current === value) return [];
    const correction = chapter && chapterNeedsCorrection(current,value);
    const supported = !chapter || value === null || safeChapter(value);
    return [{field,value,current,correction,supported,selected:chapter && supported && !correction}];
  });
}

export async function privateProgressOptions(account,id) {
  const {entry,grant} = await readingContext(account,id);
  return progressChoices(entry,await privateRecord(account,entry,grant));
}

export async function inspectPrivateReading(account,id) {
  const {entry,grant,state} = await readingContext(account,id);
  const pending = await recoverDraft(state,grant);
  const record = entry.account?.trackingId && grant.approval && await request(account,'record/' + entry.account.trackingId,grant);
  const canSaveSource = Boolean(grant.approval && grant.sourceRecipes === true);
  return {allowed:Boolean(grant.approval), saving:!entry.account?.trackingId, aliases:privateReadingFields(entry).aliases,
    sources:canSaveSource ? await sourceRecipes(account,entry) : [], savedSource:record?.value?.privateReading?.source ?? null,
    suggestion:record && {title:record.value.privateReading.title,kind:record.value.privateReading.kind},
    linked:Boolean(record?.value.privateReading.linkedTo), retry:pending?.started ? reviewData(pending) : null};
}

export async function privateReadingCandidates(account,id) {
  const {entry,grant} = await readingContext(account,id);
  if (!grant.approval || !entry.account?.trackingId) throw new Error('Approve private reading and save this title first.');
  return (await request(account,'candidates',{...grant,body:{trackingId:entry.account.trackingId}})).matches;
}

export async function preparePrivateReading(account,{id,action,kind,aliases = [],canonicalId,selected = [],correctChapters = [],source}) {
  const {entry,grant,state} = await readingContext(account,id);
  if (!grant.approval) throw new Error('Approve private reading on the website first.');
  const pending = await recoverDraft(state,grant);
  if (pending?.started) return reviewData(pending);
  const localKey = state?.localKey ?? 'browser-reading:' + crypto.randomUUID();
  const fields = privateReadingFields(entry);
  if (source !== undefined && (!['import','source'].includes(action) || grant.sourceRecipes !== true ||
      !(action === 'source' && source === null) &&
      !(await sourceRecipes(account,entry)).some(item => JSON.stringify(item) === JSON.stringify(source)))) {
    throw new Error('Select a supported local source to review.');
  }
  let body, canonical, website;
  if (action === 'import' && !entry.account?.trackingId && kinds.includes(kind) && Array.isArray(aliases) &&
      aliases.length <= 5 && aliases.every(alias => fields.aliases.includes(alias))) {
    if (chapterFields.some(field => fields.patch[field] !== null && !safeChapter(fields.patch[field]))) {
      throw new Error('Use a chapter label of up to 64 letters, numbers, spaces, dots, hyphens or underscores.');
    }
    if (chapterFields.every(field => fields.patch[field] === null)) fields.patch.status = 'planning';
    body = {media:{kind,title:fields.title,localKey,
      ...(aliases.length && {aliases:[...new Set(aliases)].map(title => ({title,language:'und'}))})},patch:fields.patch,
      ...(source && {source})};
  } else if (['link','progress','source'].includes(action) && entry.account?.trackingId) {
    const record = await privateRecord(account,entry,grant);
    body = {trackingId:record.id,baseRevision:record.revision};
    const {completedChapter,resumeChapter,rating,status} = record.value;
    website = {completedChapter,resumeChapter,rating,status};
    if (action === 'source') {
      if (source === undefined) throw new Error('Choose a local source or remove the saved source.');
      body.source = source;
      website = undefined;
    } else if (action === 'link') {
      const candidates = await request(account,'candidates',{...grant,body:{trackingId:record.id}});
      canonical = candidates.matches.find(item => item.id === canonicalId);
      if (!canonical) throw new Error('Choose a current catalog candidate and review its edition.');
      Object.assign(body,{canonicalId:canonical.id,canonicalRevision:canonical.revision});
    } else {
      const choices = progressChoices(entry,record);
      if (!Array.isArray(selected) || !selected.length || !Array.isArray(correctChapters)) throw new Error('Select values to send.');
      const chosen = choices.filter(choice => selected.includes(choice.field));
      if (chosen.length !== new Set(selected).size || chosen.some(choice => !choice.supported || choice.correction && !correctChapters.includes(choice.field))) {
        throw new Error('Review and explicitly confirm any chapter correction.');
      }
      body.patch = Object.fromEntries(chosen.map(choice => [choice.field,choice.value]));
      body.correctChapters = chosen.filter(choice => choice.correction).map(choice => choice.field);
    }
  } else {
    throw new Error('Choose a reading kind and review the title before saving.');
  }
  const draft = {key:crypto.randomUUID(),confirmation:crypto.randomUUID(),action,body,canonical,localTitle:fields.title,
    snapshot:JSON.stringify(privateReadingFields(entry)), started:false};
  await put('settings',{id:stateId(account,id),localKey,...grant,draft});
  return reviewData({...draft,website});
}

export async function confirmPrivateReading(account,id,key) {
  const {entry,grant,state} = await readingContext(account,id);
  const draft = activeDraft(state,grant);
  if (!draft || (draft.confirmation ?? draft.key) !== key) throw new Error('The account, permission, or review changed. Review the title again.');
  if (!draft.started && draft.snapshot !== JSON.stringify(privateReadingFields(entry))) {
    throw new Error('The local title or progress changed. Review the current values again.');
  }
  if (!draft.started && draft.body.source && !(await sourceRecipes(account,entry))
    .some(source => JSON.stringify(source) === JSON.stringify(draft.body.source))) {
    throw new Error('The local source changed. Review the current source again.');
  }
  await put('settings',{...state,draft:{...draft,started:true}});
  let result;
  try {
    result = (await request(account,draft.action,{...grant,key:draft.key,body:draft.body})).results?.[0];
    if (!validId(result?.id) || !Number.isSafeInteger(result.revision)) throw new Error('The website did not confirm the save.');
  } catch (error) {
    // An explicit retry reuses the same immutable request if delivery was uncertain.
    if (error.status >= 400 && error.status < 500 && ![403,408,429].includes(error.status)) {
      await put('settings',{id:state.id,localKey:state.localKey});
    }
    throw error;
  }
  await transaction(['settings','entries','outbox'],'readwrite',async store => {
    const current = await store('entries').get(id);
    if (!current || !visibleToAccount(current,accountKey(account))) throw new Error('The local title changed accounts.');
    current.account = {key:accountKey(account),privateReading:true,trackingId:result.id};
    current.shareResume = false;
    const legacy = await store('outbox').get(id);
    if (legacy?.type === 'tracking' && legacy.accountKey === accountKey(account)) await store('outbox').delete(id);
    await store('entries').put(current);
    await store('settings').put({id:state.id,localKey:state.localKey});
  });
  return {action:draft.action,skipped:result.skipped === true};
}
