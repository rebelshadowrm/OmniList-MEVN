import {transaction,get} from './db.js';
import {webUrl} from './archive.js';
import {visibleToAccount} from './account-scope.js';
import {compareChapters} from './adapters.js';
import {compareVersions,evidenceId,gameState} from './games.js';

const minute=60000, normal=6*60*minute, lease=2*minute;
const prefix=owner=>'release-check|'+(owner??'guest')+'|';
const key=(owner,id)=>prefix(owner)+id;
const throttle=host=>'release-host|'+host;
const active=new Map();

export function publicFeed(value) {
  const url=webUrl(value);
  return url?.protocol==='https:'&&!url.port&&!url.hash&&value.length<=2048&&
    /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(url.hostname)&&
    !/\.(local|internal|localhost|home|lan)$/i.test(url.hostname)&&
    ![...url.searchParams.keys()].some(name=>/token|auth|password|credential|api.?key|session|secret|signature|cookie/i.test(name))?url:null;
}
export function followsFeed(entry) {
  return entry.kind==='game'?gameState(entry)==='followed':
    entry.kind==='reading'&&entry.following===true&&['priority','season'].includes(entry.monitoring);
}
async function subscribed(entry,owner,settings) {
  if (!followsFeed(entry)) return false;
  if (entry.kind!=='reading') return true;
  const trackingId=entry.account?.trackingId;
  if (!trackingId||entry.account.key!==owner) return false;
  const shelf=await settings.get('linked-reading|'+owner);
  return shelf?.owner===owner&&shelf.works.some(work=>work.trackingId===trackingId&&work.favorite===true);
}
function allowed(entry,owner) {
  return entry&&visibleToAccount(entry,owner)&&!entry.account?.deleted&&
    (entry.kind==='game'||entry.kind==='reading'&&entry.monitoring&&entry.monitoring!=='disabled');
}

export function caughtUp(entry,update,evidence) {
  if (!update?.changed||!update.title) return false;
  if (entry.kind==='reading') {
    const chapter=/^(?:chapter|ch)[ .#_-]*(\d+(?:\.\d+)?)$/i.exec(update.title);
    return Boolean(chapter&&[0,1].includes(compareChapters(entry.progress?.completed,chapter[1])));
  }
  const version=/^(?:release |version )?v?(\d+(?:\.\d+){1,7})$/i.exec(update.title);
  const matches=(entry.identities??[]).map(id=>evidence?.[id]?.desktop).filter(Boolean);
  return Boolean(version&&matches.length===1&&matches[0].installed===true&&
    [0,-1].includes(compareVersions(matches[0].version,version[1])));
}

export function releaseResult(current,latest,now) {
  const changed=Boolean(current.changed||current.identity&&latest.identity!==current.identity);
  return {identity:latest.identity,title:latest.title,changed,checkedAt:now,nextAt:now+normal,failures:0};
}
export function releaseFailure(current,error,now) {
  const failures=(current.failures??0)+1;
  const delay=Math.min(24*60*minute,15*minute*2**Math.min(7,failures-1));
  const retry=String(error.retryAfter??'').trim();
  const requested=/^\d+$/.test(retry)?Math.min(8640000000000000,now+Number(retry)*1000):Date.parse(retry);
  const nextAt=Math.max(now+delay,Number.isFinite(requested)?Math.min(8640000000000000,requested):0);
  const message=error.status?'Feed returned HTTP '+error.status+'.':'Feed unavailable. Check the URL and format.';
  return {...current,error:message,failures,nextAt};
}

export async function fetchRelease(url,signal,parse,request=fetch) {
  const response=await request(url.href,{credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',cache:'no-store',signal});
  if (!response.ok||!response.body) {
    await response.body?.cancel().catch(()=>{});
    throw Object.assign(Error('Release check failed.'),{status:response.status,retryAfter:response.headers.get('Retry-After')});
  }
  const reader=response.body.getReader(),decoder=new TextDecoder();
  let size=0,xml='';
  for (;;) {
    const {value,done}=await reader.read();
    if (done) break;
    size+=value.length;
    if (size>1024*1024) {
      await reader.cancel();
      throw Error('Release feed exceeds 1 MiB.');
    }
    xml+=decoder.decode(value,{stream:true});
  }
  const item=await parse(xml+decoder.decode());
  if (!item||!item.identity||typeof item.identity!=='string') throw Error('No usable feed entry.');
  return item;
}

// An imported entry, a follow, a link visit, and a host grant cannot by
// themselves start a scan. An approval is bound to an owner, title and URL.
export async function configureFeed(owner,id,{enabled,url,saveGameUrl=false}) {
  return transaction(['entries','settings'],'readwrite',async store=>{
    const entries=store('entries'),settings=store('settings'),entry=await entries.get(id);
    if (!entry||!visibleToAccount(entry,owner)) throw Error('Refresh this library first.');
    if (saveGameUrl) {
      if (entry.kind!=='game'||url&&!publicFeed(url)) throw Error('Enter a series-specific HTTPS release feed without credentials.');
      entry.feedUrl=url;
      await entries.put(entry);
    }
    if (enabled&&(!allowed(entry,owner)||!await subscribed(entry,owner,settings)||entry.feedUrl!==url||!publicFeed(url))) {
      throw Error(entry?.kind==='reading'?'Star this title in your reading list and save an HTTPS chapter feed first.':'Follow this game and save an HTTPS release feed first.');
    }
    const kind=key(owner,id),previous=await settings.get(kind);
    if (entry.feedUrl!==previous?.url&&previous) await settings.delete(kind);
    if (!entry.feedUrl) return;
    const old=previous?.url===entry.feedUrl?previous:{id:kind,entryId:id,url:entry.feedUrl};
    if (enabled===undefined&&previous?.url===entry.feedUrl) return;
    await settings.put({...old,enabled:enabled===true,operation:undefined,leaseUntil:undefined});
  });
}

export async function feedState(owner) {
  const rows=await transaction(['settings'],'readonly',store=>store('settings').prefixed(prefix(owner)));
  return new Map(rows.map(row=>[row.entryId,row]));
}

export async function stopFeeds(owner) {
  await transaction(['settings'],'readwrite',async store=>{
    const settings=store('settings');
    for (const row of await settings.prefixed(prefix(owner))) {
      if (row.enabled) await settings.put({...row,enabled:false,operation:undefined,leaseUntil:undefined});
    }
  });
}
export async function acknowledgeFeed(owner,id,identity) {
  return transaction(['settings'],'readwrite',async store=>{
    const settings=store('settings'),row=await settings.get(key(owner,id));
    if (!row?.state?.changed||identity!==row.state.identity) throw Error('Refresh the latest update first.');
    await settings.put({...row,state:{...row.state,changed:false}});
  });
}

export async function nextFeed(owner,now=Date.now()) {
  return transaction(['settings','entries'],'readwrite',async store=>{
    const settings=store('settings');
    const rows=await settings.prefixed(prefix(owner));
    let earliest;
    for (const row of rows) {
      if (!row.enabled) continue;
      const entry=await store('entries').get(row.entryId),url=publicFeed(row.url);
      if (!url||!allowed(entry,owner)||!await subscribed(entry,owner,settings)||entry.feedUrl!==row.url) {
        await settings.put({...row,enabled:false});
        continue;
      }
      if (row.state?.changed) {
        const evidence=entry.kind==='game'?(await settings.get(evidenceId(owner)))?.observations:null;
        if (!caughtUp(entry,row.state,evidence)) continue;
        row.state.changed=false;
        await settings.put(row);
      }
      const host=await settings.get(throttle(url.hostname));
      const due=Math.max(now,row.leaseUntil??0,row.state?.nextAt??0,host?.until??0);
      if (!earliest||due<earliest.due) earliest={id:entry.id,due};
    }
    return earliest;
  });
}
export function cancelFeed(owner,id) {active.get(key(owner,id))?.abort();}

// Reserve the title and host before fetching. Interrupted workers cannot
// issue another request immediately, and a changed follow invalidates a reply.
export async function checkFeed(owner,id,{manual=false,request,grant,currentOwner,clock=Date.now}) {
  const recordId=key(owner,id);
  if (active.has(recordId)) return;
  const controller=new AbortController(),operation=crypto.randomUUID();
  active.set(recordId,controller);
  try {
    const candidate=await get('entries',id);
    const url=manual?webUrl(candidate?.feedUrl):publicFeed(candidate?.feedUrl);
    if (!url||!allowed(candidate,owner)||await currentOwner()!==owner) return;
    const permitted=await grant(url);
    const claim=await transaction(['settings','entries'],'readwrite',async store=>{
      const settings=store('settings'),entry=await store('entries').get(id);
      if (!allowed(entry,owner)||entry.feedUrl!==candidate.feedUrl) return;
      const saved=await settings.get(recordId);
      const row=saved?.url===entry.feedUrl?saved:{id:recordId,entryId:id,url:entry.feedUrl,enabled:false};
      const now=clock(),host=await settings.get(throttle(url.hostname));
      if (!permitted) {
        await settings.put({...row,enabled:false,state:{...row.state,error:'Allow feed access again.'}});
        return;
      }
      if (!manual&&(!row.enabled||!await subscribed(entry,owner,settings)||row.state?.changed||row.state?.nextAt>now)) return;
      if (row.leaseUntil>now||host?.until>now||row.state?.failures&&row.state.nextAt>now||
          manual&&row.state?.checkedAt+30*minute>now) return;
      await settings.put({...row,operation,leaseUntil:now+lease});
      await settings.put({id:throttle(url.hostname),until:now+minute});
      return row;
    });
    if (!claim||controller.signal.aborted||await currentOwner()!==owner) return;
    const stillApproved=await transaction(['settings','entries'],'readonly',async store=>{
      const entry=await store('entries').get(id),row=await store('settings').get(recordId);
      return row?.operation===operation&&allowed(entry,owner)&&entry.feedUrl===row.url&&
        (manual||row.enabled&&await subscribed(entry,owner,store('settings'))&&!row.state?.changed);
    });
    if (!stillApproved||controller.signal.aborted) return;
    let state;
    try {
      const latest=await request(url,AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]));
      if (!latest?.identity) throw Error('No release identity.');
      state=releaseResult(claim.state??{},latest,clock());
    } catch (error) {
      if (!controller.signal.aborted) state=releaseFailure(claim.state??{},error,clock());
    }
    if (await currentOwner()!==owner) return;
    return await transaction(['settings','entries'],'readwrite',async store=>{
      const settings=store('settings'),row=await settings.get(recordId);
      const entry=await store('entries').get(id);
      if (row?.operation!==operation||!allowed(entry,owner)||entry.feedUrl!==row.url||
          !manual&&(!row.enabled||!await subscribed(entry,owner,settings))) return;
      if (state?.error) await settings.put({id:throttle(url.hostname),until:state.nextAt});
      await settings.put({...row,state:state??row.state,operation:undefined,leaseUntil:undefined});
      return state;
    });
  } finally {active.delete(recordId);}
}
