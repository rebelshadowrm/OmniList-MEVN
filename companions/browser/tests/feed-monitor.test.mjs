import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import {get,put} from '../extension/core/db.js';
import {evidenceId} from '../extension/core/games.js';
import {acknowledgeFeed,caughtUp,checkFeed,configureFeed,feedState,fetchRelease,nextFeed,publicFeed,stopFeeds} from '../extension/core/feed-monitor.js';
import {backupLibrary} from '../extension/core/transfer.js';

const hour=3600000;
async function saveFeedTitle(item) {
  if (item.kind==='reading') {
    const owner=item.account.key;
    item.account.trackingId='1'.repeat(24);
    await put('settings',{id:'linked-reading|'+owner,owner,works:[{trackingId:item.account.trackingId,favorite:true}]});
  }
  await put('entries',item);
}
const reading={id:'book',kind:'reading',monitoring:'priority',following:true,progress:{completed:'chapter-9'}};
const game={id:'install',kind:'game',gameReview:'followed',identities:['game:f95:99101']};
const at=Date.UTC(2026,11,20,1);

for (const example of [reading,game]) test(example.kind+' background feeds need explicit consent, pause and recover across restarts',async()=>{
  const {id,kind}=example,owner='http://127.0.0.1:5423|'+kind,other=owner+'-other';
  const url='https://'+kind+'.example/feed';
  const item={title:'Fixture title',references:[],identities:[],tags:[],aliases:[],progress:{},...structuredClone(example),feedUrl:url,account:{key:owner}};
  await saveFeedTitle(item);
  let now=at,calls=0,permitted=true,failure=false;
  let latest={identity:'baseline',title:kind==='game'?'0.9':'Chapter 9'};
  const options={grant:async()=>permitted,currentOwner:async()=>owner,clock:()=>now,request:async()=>{
    calls++;
    if (failure) throw Object.assign(Error('Limited'),{status:429,retryAfter:'7200'});
    return latest;
  }};
  assert.equal(await nextFeed(owner,now),undefined);
  assert.equal(await checkFeed(owner,id,options),undefined);
  assert.equal(calls,0);
  await configureFeed(owner,id,{enabled:true,url});
  assert.equal((await nextFeed(owner,now)).due,now);
  assert.equal(await nextFeed(other,now),undefined);
  assert.equal(await checkFeed(owner,id,{...options,currentOwner:async()=>other}),undefined);
  await Promise.all([checkFeed(owner,id,options),checkFeed(owner,id,options)]);
  assert.equal(calls,1);
  assert.equal((await nextFeed(owner,now)).due,now+6*hour);
  now+=6*hour;
  latest={identity:'new',title:kind==='game'?'v0.10':'Chapter 10'};
  const outstanding=await checkFeed(owner,id,options);
  assert.equal(outstanding.changed,true);
  const reboot=await import('../extension/core/feed-monitor.js?restart-'+kind);
  now+=12*hour;
  assert.equal(await reboot.nextFeed(owner,now),undefined);
  await reboot.checkFeed(owner,id,options);
  assert.equal(calls,2);
  await assert.rejects(acknowledgeFeed(owner,id,'baseline'));
  await acknowledgeFeed(owner,id,'new');
  assert.equal((await reboot.nextFeed(owner,now)).due,now);
  assert.equal((await checkFeed(owner,id,options)).changed,false);
  assert.equal(calls,3);
  now+=6*hour;
  failure=true;
  const retry=await checkFeed(owner,id,options);
  assert.equal(retry.nextAt,now+2*hour);
  now+=2*hour-1;
  await checkFeed(owner,id,{...options,manual:true});
  await checkFeed(owner,id,options);
  assert.equal(calls,4);
  now++;
  failure=false;
  latest={identity:'next',title:kind==='game'?'v0.11':'Chapter 11'};
  assert.equal((await checkFeed(owner,id,options)).changed,true);
  assert.equal(await nextFeed(owner,now),undefined);
  if (kind==='game') {
    await put('settings',{id:evidenceId(owner),observations:{'game:f95:99101':{desktop:{installed:true,version:'0.11'}}}});
  } else {
    item.progress.completed='chapter-11';
    await put('entries',item);
  }
  assert.equal((await nextFeed(owner,now)).due,now+6*hour);
  assert.equal((await feedState(owner)).get(id).state.changed,false);
  now+=6*hour;
  await put('entries',{...item,following:false,gameReview:'dismissed'});
  assert.equal(await nextFeed(owner,now),undefined);
  await reboot.checkFeed(owner,id,options);
  assert.equal(calls,5);
  await saveFeedTitle(item);
  await configureFeed(owner,id,{enabled:true,url});
  permitted=false;
  await checkFeed(owner,id,options);
  assert.equal((await feedState(owner)).get(id).enabled,false);
  assert.equal(calls,5);
  permitted=true;
  await stopFeeds(owner);
  await checkFeed(owner,id,{...options,manual:true});
  assert.equal(calls,6);
  const backup=JSON.stringify(await backupLibrary(owner));
  assert.ok(!backup.includes(url)&&!backup.includes('release-check|')&&!backup.includes('release-host|'));
});

test('removing a reading star between scheduling and request suppresses the request',async()=>{
  const owner='http://127.0.0.1:5423|unfollow',id='stop-between',url='https://unfollow.example/releases';
  const item={...reading,id,account:{key:owner},feedUrl:url};
  await saveFeedTitle(item);
  await configureFeed(owner,id,{enabled:true,url});
  let checks=0;
  await checkFeed(owner,id,{grant:async()=>true,clock:()=>at,currentOwner:async()=>{
    if (++checks===2) await put('settings',{id:'linked-reading|'+owner,owner,works:[{trackingId:item.account.trackingId,favorite:false}]});
    return owner;
  },request:async()=>assert.fail('A disabled subscription fetched a release.')});
  assert.equal(await nextFeed(owner,at+hour),undefined);
  assert.equal((await feedState(owner)).get(id).enabled,false);
  assert.equal((await feedState(owner)).get(id).state,undefined);
});

test('a canceled or changed feed cannot publish a stale update',async()=>{
  const owner='http://127.0.0.1:5423|race',id='changed-title',url='https://cancel.example/releases';
  const item={...reading,id,account:{key:owner},feedUrl:url};
  await saveFeedTitle(item);
  await configureFeed(owner,id,{enabled:true,url});
  await checkFeed(owner,id,{grant:async()=>true,currentOwner:async()=>owner,clock:()=>at,
    request:async()=>{await put('entries',{...item,following:false});return {identity:'stale'};}});
  assert.equal((await feedState(owner)).get(id).state,undefined);
  assert.equal(await nextFeed(owner,at+7*hour),undefined);
});

test('feed acquisition is bounded, anonymous and does not follow redirects',async()=>{
  for (const value of ['file:///tmp/example','https://u:p@feed.example/a','http://feed.example/a','https://127.0.0.1/feed',
    'https://feed.example/a?access_token=excluded','https://private.local/feed']) assert.equal(publicFeed(value),null);
  const url=publicFeed('https://feed.example/releases');
  const parse=async xml=>({identity:xml});
  const request=async(href,options)=>{
    assert.equal(href,url.href);
    assert.equal(options.credentials,'omit');
    assert.equal(options.referrerPolicy,'no-referrer');
    assert.equal(options.redirect,'error');
    return new Response('<rss/>');
  };
  assert.equal((await fetchRelease(url,new AbortController().signal,parse,request)).identity,'<rss/>');
  await assert.rejects(fetchRelease(url,null,parse,async()=>new Response('x'.repeat(1024*1024+1))),/1 MiB/);
  await assert.rejects(fetchRelease(url,null,parse,async()=>new Response(null,{status:503,headers:{'Retry-After':'240'}})),
    error=>error.status===503&&error.retryAfter==='240');
  assert.equal(caughtUp(game,{changed:true,title:'next alpha'},{'game:f95:99101':{desktop:{installed:true,version:'1.0'}}}),false);
  assert.equal(caughtUp(reading,{changed:true,title:'Season 2 Chapter 4'}),false);
});
