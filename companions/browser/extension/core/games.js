import {all, get, transaction} from './db.js';
import {sourceKey} from './game-source.js';
import {visibleToAccount} from './account-scope.js';

export const gameStates = ['pending', 'seen', 'followed', 'dismissed'];
export const gameState = entry => gameStates.includes(entry?.gameReview) ? entry.gameReview : entry?.following === true ? 'followed' : 'pending';
// Mirror Desktop's existing LocalGen grades. Fractions and 10 retain their exact numeric rating.
export const gameGrade = rating => Number.isInteger(rating) ? ({9:'S',8:'A',7:'B',6:'C',5:'D'})[rating] : undefined;

export function setGameState(id, state, owner = null) {
  if (!gameStates.includes(state)) throw new Error('Choose a valid game review state.');
  return transaction(['entries'], 'readwrite', async store => {
    const entries = store('entries');
    const entry = await entries.get(id);
    if (entry?.kind !== 'game' || !visibleToAccount(entry,owner)) throw new Error('This game discovery is unavailable.');
    await entries.put({...entry, gameReview:state});
  });
}

export const evidenceId = owner => 'game-evidence|' + (owner ?? 'guest');
const value = (text,limit = 100) => typeof text === 'string' && text.trim() && text.length <= limit;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const validCopies = list => Array.isArray(list)&&list.length<=1000&&list.every(copy=>object(copy)&&
  typeof copy.available==='boolean'&&(copy.version===undefined||value(copy.version)));

export async function importGameEvidence(file, owner = null) {
  if (file?.format !== 'omnilist.game-evidence' || file.version !== 1 ||
      !Array.isArray(file.records) || file.records.length > 20000) throw new Error('Choose a version 1 game evidence file.');
  const observations = {};
  for (const record of file.records) {
    const {provider, externalId} = record?.source ?? {};
    const {desktop, catalog} = record ?? {};
    const key = sourceKey(provider, externalId);
    if (!key || (!desktop && !catalog) || Object.hasOwn(observations, key)) throw new Error('Game evidence requires unique exact source IDs.');
    if (desktop !== undefined && (!object(desktop) || typeof desktop.installed !== 'boolean' ||
        (desktop.saveOnly !== undefined && typeof desktop.saveOnly !== 'boolean') ||
        (desktop.copies !== undefined && !validCopies(desktop.copies)) ||
        [desktop.version, desktop.channel].some(text => text !== undefined && !value(text))) ||
        catalog !== undefined && (!object(catalog) || [catalog.latestVersion,catalog.channel,catalog.sourceRecordId].some(text => text !== undefined && !value(text)) ||
        catalog.newRelease !== undefined && typeof catalog.newRelease !== 'boolean'||
        catalog.checkedAt!==undefined&&(!value(catalog.checkedAt)||!Number.isFinite(Date.parse(catalog.checkedAt)))||
        catalog.stale!==undefined&&typeof catalog.stale!=='boolean')) throw new Error('Game evidence contains an invalid observation.');
    // Copy only the fields the browser uses. Raw paths, URLs and other attributes never enter this store.
    observations[key] = {
      ...(desktop && {desktop:{installed:desktop.installed, saveOnly:desktop.saveOnly, version:desktop.version, channel:desktop.channel,
        ...(desktop.copies&&{copies:desktop.copies.map(({version,available})=>({version,available}))})}}),
      ...(catalog && {catalog:{latestVersion:catalog.latestVersion, channel:catalog.channel,
        sourceRecordId:catalog.sourceRecordId, newRelease:catalog.newRelease,checkedAt:catalog.checkedAt,stale:catalog.stale}}),
    };
  }
  // Desktop can export a selection. Omitting another game, or importing only
  // its catalog details, is not evidence that an installation was removed.
  await transaction(['settings'],'readwrite',async store=>{
    const table=store('settings'),id=evidenceId(owner);
    const previous=(await table.get(id))?.observations??{};
    for (const [key,observed] of Object.entries(observations)) previous[key]={...previous[key],...observed};
    await table.put({id,observations:previous});
  });
  return file.records.length;
}

export function compareVersions(installed, latest) {
  const parse = text => {
    const match = typeof text === 'string' && /^v?(\d+(?:\.\d+){0,7})$/i.exec(text);
    return match ? match[1].split('.').map(BigInt) : null;
  };
  const a = parse(installed), b = parse(latest);
  if (!a || !b) return null;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((b[i] ?? 0n) > (a[i] ?? 0n)) return 1;
    if ((b[i] ?? 0n) < (a[i] ?? 0n)) return -1;
  }
  return 0;
}

export function accountGameEvidence(match, catalog) {
  const installed = match?.installedVersion;
  const played = match?.lastPlayedVersion;
  const labels = [];
  if (value(installed?.value,160)) labels.push('Installed in account ' + installed.value);
  if (value(played?.value,160)) labels.push('Last played ' + played.value);
  const sameSource = !installed?.sourceRecordId || installed.sourceRecordId === catalog?.sourceRecordId;
  if (!catalog?.stale && value(installed?.value,160) && value(installed.channel) && installed.channel === catalog?.channel && sameSource &&
      compareVersions(installed.value,catalog.latestVersion) === 1) {
    labels.push('Update candidate ' + catalog.latestVersion + ' (cached catalog)');
  }
  return labels;
}

export function gameAssessment(entry, evidence) {
  const matches = (entry.identities ?? []).map(id => evidence?.[id]).filter(Boolean);
  if (matches.length !== 1) return {label:'Unknown',note:matches.length?'Conflicting sources. Compare IDs.':'Import Desktop evidence to check copies.'};
  const {desktop, catalog} = matches[0];
  const freshness=catalog?.stale?'Stale catalog. Check again.':catalog?.checkedAt?'Checked '+new Date(catalog.checkedAt).toLocaleDateString():'Catalog freshness unknown';
  if (desktop?.installed === true) {
    const comparison=desktop.channel&&desktop.channel===catalog?.channel?compareVersions(desktop.version,catalog.latestVersion):null;
    return {label:comparison===1&&!catalog.stale?'Update':'Installed',installed:true,
      note:comparison===null?'Versions or channels differ. Compare releases manually. '+freshness:freshness,
      installedVersion:desktop.version, installedChannel:desktop.channel, latestVersion:catalog?.latestVersion, catalogChannel:catalog?.channel};
  }
  if (desktop?.installed === false) return {label:catalog?.newRelease===true&&!catalog.stale?'New':'Uninstalled',
    installed:false,latestVersion:catalog?.latestVersion,note:desktop.saveOnly?'Save evidence only. Check the copy location.':freshness};
  return {label:'Unknown',note:'Check installation evidence.'};
}

export async function gameInbox(owner = null) {
  const [entries,evidence,remote]=await Promise.all([all('entries'),get('settings',evidenceId(owner)),owner?all('remote'):[]]);
  const tracked=new Map();
  for (const row of remote) {
    if (row.key!==owner||row.change.type!=='tracking'||row.change.deleted) continue;
    for (const ref of row.change.value?.media?.externalRefs??[]) {
      const key=sourceKey(ref.provider,ref.externalId);
      if (key) tracked.set(key,tracked.has(key)&&tracked.get(key)?.id!==row.change.id?null:row.change);
    }
  }
  const keys=new Set(entries.filter(entry=>entry.kind==='game'&&visibleToAccount(entry,owner)).flatMap(entry=>entry.identities??[]));
  const interests=owner?await transaction(['settings'],'readonly',async store=>new Map(await Promise.all(
    [...keys].map(async key=>[key,await store('settings').get('game-interests|'+owner+'|'+key)])))):new Map();
  return entries.filter(entry => entry.kind === 'game' && visibleToAccount(entry,owner))
    .map(entry=>{
      const linked=(entry.identities??[]).filter(key=>tracked.has(key)).map(key=>tracked.get(key));
      const matching=linked.length>0&&linked.every(row=>row&&row.id===linked[0]?.id);
      const found=(entry.identities??[]).filter(key=>interests.get(key));
      return {entry,assessment:gameAssessment(entry,evidence?.observations),
        tracking:matching?linked[0].value:undefined,conflict:Boolean(linked.length&&!matching||found.length>1),
        interest:found.length===1?interests.get(found[0]):undefined};
    });
}

export function matchesGameFilter({entry,assessment,tracking,interest,conflict,release},filter) {
  if (!filter) return true;
  if (filter.startsWith('grade-')) return gameGrade(tracking?.rating)===filter.slice(6);
  if (filter==='interested') return interest?.state==='interested';
  if (filter==='ignored') return interest?.state==='ignored'||gameState(entry)==='dismissed';
  if (filter==='installed') return assessment.installed===true;
  if (filter==='uninstalled') return assessment.installed===false;
  if (filter==='unstarted') return tracking?.status==='planning'&&!tracking.progress&&!tracking.lastPlayedVersion;
  if (filter==='unrated') return Boolean(tracking&&tracking.rating==null);
  if (filter==='update') return assessment.label==='Update'||release?.changed===true;
  if (filter==='unresolved') return Boolean(conflict||interest?.state==='unresolved'||!tracking&&!interest||assessment.label==='Unknown');
  return gameState(entry)===filter;
}
