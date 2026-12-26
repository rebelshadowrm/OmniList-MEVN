import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {performance} from 'node:perf_hooks';
import {compareChapters, describe, normalizeRule} from '../extension/core/adapters.js';
import {browserArchive, digest, importedArchive} from '../extension/core/archive.js';
import {all, get, openDatabase, put, transaction} from '../extension/core/db.js';
import {applyReview, applySourceScan, planReview, planSourceScan, recordReading, rememberOfficialTabs, reviewArchive, saveArchive, saveDecision} from '../extension/core/library.js';
import {backupLibrary, gameDiscoveries, restoreLibrary} from '../extension/core/transfer.js';
import {compareAccountGames, editEntry, processOperation, saveAccountGames} from '../extension/core/account.js';
import {accountGameEvidence, gameAssessment, gameInbox, gameState, importGameEvidence, setGameState} from '../extension/core/games.js';
import {indexGroups, keepOpenReason, protectionPolicy} from '../extension/core/keep-open.js';
import {previewBacklog, previewDiscoveries, scopeBacklog} from '../extension/core/backlog.js';
import {readCatalogResults, resolveCatalogItem} from '../extension/core/catalog-resolve.js';
import {libraryPreview, readLibrarySnapshot} from '../extension/core/library-preview.js';
import {largeArchive} from './backlog-fixture.mjs';
import {linkPage, supportsLinkHandoff} from '../extension/core/device-link.js';
import {advancedReaderUrl, canReadUrl, grantedReaderOrigins} from '../extension/core/reader-access.js';


import {matchOlderSample, samplePath, sampleRule} from '../extension/core/reading-sample.js';

const testReadingRules = [
  normalizeRule({host:'mangak.io',path:'^/(?:manga/)?([^/]+)/chapter-([^/]+)/?$'}),
  normalizeRule({host:'mangabuddy.com',path:'^/(?:manga/)?([^/]+)/chapter-([^/]+)/?$'}),
];

test('reader scopes use only authorized origins while preserving legacy exact host grants', async context => {
  const grants = new Set(['https://www.legacy.example/*','https://mangak.io/*','https://www.mangak.io/*','http://mangak.io/*','http://reader.example:8123/*']);
  const chrome = globalThis.chrome;
  globalThis.chrome = {permissions:{contains:async ({origins}) => grants.has(origins[0])}};
  context.after(() => { if (chrome === undefined) delete globalThis.chrome; else globalThis.chrome = chrome; });
  const config = {trackOrigins:['https://mangak.io','http://reader.example:8123','https://*.example'],trackHosts:['legacy.example']};
  assert.deepEqual(await grantedReaderOrigins(config),['https://mangak.io','http://reader.example:8123','https://www.legacy.example']);
  assert.equal(await canReadUrl(config,'https://mangak.io/fixture-sky-archer/chapter-42'),true);
  assert.equal(await canReadUrl(config,'https://www.mangak.io/fixture-sky-archer/chapter-42'),false);
  assert.equal(await canReadUrl(config,'http://mangak.io/fixture-sky-archer/chapter-42'),false);
  assert.equal(await canReadUrl(config,'http://reader.example:8124/read/paper-moon/8'),false);
  assert.equal(await canReadUrl(config,'https://legacy.example/manga/paper-moon/chapter-8'),false);
  assert.equal(await canReadUrl(config,'https://www.legacy.example/manga/paper-moon/chapter-8'),true);
  assert.equal(await canReadUrl({...config,excludedTrackOrigins:['https://www.legacy.example']},
    'https://www.legacy.example/manga/paper-moon/chapter-8'),false);
  grants.delete('https://mangak.io/*');
  assert.equal(await canReadUrl(config,'https://mangak.io/fixture-sky-archer/chapter-42'),false);
  assert.equal(advancedReaderUrl('reader.example').origin,'https://reader.example');
  assert.equal(advancedReaderUrl('http://www.reader.example/series/a').origin,'http://www.reader.example');
  assert.throws(() => advancedReaderUrl('https://*.example'));
  const direct = 'https://mangak.io/manga/fixture-sky-archer/chapter-42.5';
  const {rule,result} = sampleRule(samplePath(direct),1,2);
  assert.equal(result.title,'Fixture Sky Archer');
  assert.equal(result.chapter,'42.5');
  assert.equal(result.key,describe(direct,null,[rule]).key);
  assert.equal(describe(direct.replace('https:', 'http:'),null,[rule]),null);
});

test('device handoff carries only the validated user code and falls back safely', async () => {
  const origin = 'https://omnilist.example';
  const pending = {verificationUri:origin+'/link',userCode:'BCDFG-23456',deviceCode:'private',handoff:true};
  assert.equal(linkPage(pending,origin),origin+'/link#omnilist-code=BCDFG-23456');
  assert.equal(linkPage({...pending,handoff:false},origin),origin+'/link');
  assert.throws(() => linkPage({...pending,userCode:'ABCDE-23456'},origin),/invalid sign-in details/);
  assert.throws(() => linkPage({...pending,verificationUri:origin+'/link?redirect=1'},origin),/invalid sign-in details/);
  assert.throws(() => linkPage(pending,'https://other.example'),/invalid sign-in details/);
  const fetcher = flags => async (url,settings) => {
    assert.equal(url,origin+'/api/companion/v1/capabilities');
    assert.equal(settings.credentials,'omit');
    assert.equal(settings.redirect,'error');
    return Response.json(flags);
  };
  assert.equal(await supportsLinkHandoff(origin,fetcher({available:true,deviceLink:true,linkHandoff:true})),true);
  assert.equal(await supportsLinkHandoff(origin,fetcher({available:true,deviceLink:true})),false);
  assert.equal(await supportsLinkHandoff(origin,fetcher({available:true,deviceLink:true,linkHandoff:'true'})),false);
  assert.equal(await supportsLinkHandoff(origin,async () => new Response('<html>')),false);
});

test('account version labels require explicit compatible evidence', () => {
  const release = {latestVersion:'2.10',channel:'stable',sourceRecordId:'example-source'};
  const installed = {installedVersion:{value:'2.9',channel:'stable',sourceRecordId:'example-source'}};
  assert.deepEqual(accountGameEvidence({lastPlayedVersion:{value:'1.2'}},release),['Last played 1.2']);
  assert.deepEqual(accountGameEvidence(installed,undefined),['Installed in account 2.9']);
  assert.deepEqual(accountGameEvidence(installed,{...release,channel:'beta'}),['Installed in account 2.9']);
  assert.deepEqual(accountGameEvidence(installed,{...release,sourceRecordId:'other'}),['Installed in account 2.9']);
  assert.deepEqual(accountGameEvidence(installed,{...release,latestVersion:'preview'}),['Installed in account 2.9']);
  assert.deepEqual(accountGameEvidence(installed,release),['Installed in account 2.9','Update candidate 2.10 (cached catalog)']);
});

test('library comparison uses exact identities and complete Desktop coverage', () => {
  const id = 'a'.repeat(24), sequel = 'b'.repeat(24);
  const f95 = 'game:f95:101', itch = 'game:itch:studio/project', next = 'game:f95:102';
  const games = [f95,next].map(key => ({key,title:'Same title'}));
  const catalog = readCatalogResults({items:[{key:f95,state:'exact',omniListId:id},
    {key:itch,state:'exact',omniListId:id},{key:next,state:'exact',omniListId:sequel}]});
  const snapshot = readLibrarySnapshot({format:'omnilist-companion',version:1,exportedAt:new Date().toISOString(),
    identities:[],tracking:[]});
  const absent = {desktop:{installed:false,saveOnly:false}};
  const observations = {[f95]:absent,[next]:absent};
  const states = () => libraryPreview(games,{snapshot,catalog,observations}).map(row => row.state);
  assert.deepEqual(states(),['unknown','new']);
  observations[itch] = {desktop:{installed:true}};
  assert.deepEqual(states(),['installed','new']);
  observations[itch] = absent;
  assert.deepEqual(states(),['new','new']);
  snapshot.sources.set(itch,new Set([sequel]));
  assert.deepEqual(states(),['unknown','unknown']);
});

test('version 1 IndexedDB upgrades in place', async () => {
  await new Promise((resolve, reject) => {
    const request = indexedDB.open('omnilist', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('entries', {keyPath:'id'}).put({
      id:'legacy', title:'Legacy', kind:'reading', aliases:[], tags:[], identities:['legacy:1'], references:[], progress:{completed:'12.5'},
    });
    request.onsuccess = () => { request.result.close(); resolve(); };
    request.onerror = () => reject(request.error);
  });
  assert.equal((await openDatabase()).version, 3);
  assert.equal((await get('entries','legacy')).progress.completed, '12.5');
  assert.equal((await transaction(['entries'], 'readonly', store => store('entries').byIdentity('legacy:1')))[0].id, 'legacy');
});

test('archive verification, 5,000 tabs, 10,000 titles, backup round trip', async context => {
  await put('settings',{id:'preferences',rules:testReadingRules});
  const start = performance.now();
  const tabs = Array.from({length: 5000}, (_, index) => ({
    id:index + 1, windowId:index < 4500 ? 20 : 30, groupId:index < 4500 ? 3 : 4,
    index, url:'https://mangak.io/series-' + index % 2499 + '/chapter-' + (index % 2 ? '20.5' : '20'),
    title:'Saved tab ' + index, discarded:index % 3 === 0, pinned:index === 1,
  }));
  const archive = browserArchive(tabs, [{id:3, windowId:20, title:'50+', color:'green', collapsed:false},
    {id:4, windowId:30, title:'Current', color:'blue', collapsed:true}], [{id:20},{id:30}], {groupsApi:true}, 'fixture');
  await saveArchive(archive);
  await assert.rejects(reviewArchive(archive.id), /verify/);
  await saveArchive(JSON.parse(JSON.stringify(archive)), true);
  assert.equal((await get('archives', archive.id)).checksum, await digest(archive));
  const review = await reviewArchive(archive.id);
  assert.equal(review.rows.length, 2499);
  assert.equal(review.rows.reduce((n, row) => n + row.tabs.length, 0), 5000);
  assert.equal((await applyReview(archive.id)).applied, 2499);
  assert.equal((await applyReview(archive.id)).applied, 0);
  const collections = await all('collections');
  assert.deepEqual(new Set(collections.map(folder => folder.name)), new Set(['50+','Current']));
  const title = (await all('entries')).find(entry => entry.identities.includes('reading:mangak.io:series-0'));
  assert.equal(title.resumeCandidate.chapter, '20.5');
  assert.deepEqual(title.progress, {});
  assert.equal(title.references.reduce((total, ref) => total + ref.captures.length, 0), 3);
  assert.equal((await get('archives', archive.id)).archive.tabs[1].pinned, true);

  await transaction(['entries'], 'readwrite', store => Promise.all(Array.from({length:7500}, (_, index) =>
    store('entries').put({id:'synthetic-' + index, title:'Synthetic ' + index, aliases:[], tags:[], identities:[], references:[], progress:{}}))));
  const before = await backupLibrary();
  assert.equal(before.data.entries.length, 10000);
  const decoded = JSON.parse(JSON.stringify(before));
  assert.deepEqual((await restoreLibrary(decoded)), {added:0, conflicts:[]});
  await transaction(['entries'], 'readwrite', store => store('entries').delete('synthetic-1'));
  assert.equal((await restoreLibrary(decoded)).added, 1);
  assert.deepEqual((await backupLibrary()).data, before.data);
  context.diagnostic(Math.round(performance.now() - start) + ' ms for 5,000-tab ingest and 10,000-title backup/recovery in fake IndexedDB');
});

test('review exposes aliases, ambiguity, duplicate references, and unclassified URLs', async () => {
  const archive = importedArchive('url-list', [{name:'Webtoon', links:[
    {url:'https://mangak.io/alias-title/chapter-2'}, {url:'https://mangabuddy.com/alias-title/chapter-2'},
    {url:'https://reader.example/thing'}, {url:'https://f95zone.to/threads/sample-title.9242/page-4'},
  ]}]);
  const matched = {id:'known', title:'Original title', aliases:['Alias Title'], references:[], identities:[], tags:[], progress:{}};
  const possible = planReview(archive, [matched],testReadingRules);
  assert.deepEqual(possible.map(row => row.status), ['Possible alias','Possible alias','Unclassified','New']);
  assert.equal(possible[0].tabs.length, 1);
  assert.equal(planReview(archive, [matched, {...matched,id:'other'}],testReadingRules)[0].status, 'Ambiguous');
  await put('entries', matched);
  await saveArchive(archive, true);
  const review = await reviewArchive(archive.id);
  await saveDecision(archive.id, review.rows[0].id, {choice:'known', title:'Alias Title'});
  await saveDecision(archive.id, review.rows[1].id, {choice:'known', title:'Alias Title'});
  await applyReview(archive.id);
  assert.equal((await get('entries','known')).references.length, 2);
  assert.equal(gameDiscoveries(await all('entries')).records.length, 0);
  await applyReview(archive.id, {games:true});
  const games = gameDiscoveries(await all('entries'));
  assert.deepEqual(games.records[0].sources, [{provider:'F95', externalId:'9242'}]);
  assert.ok(!JSON.stringify(games).includes('https://'));
});

test('F95 review is explicit, thread identity deduplicates, and v1 export excludes local state', async () => {
  const urls = ['https://f95zone.to/threads/cobalt.6420/', 'https://www.f95zone.to/threads/cobalt-renamed.6420/page-2',
    'https://f95zone.to/threads/cobalt.6420/', 'https://f95zone.to/sam/latest_alpha/',
    'https://mangak.io/manga/cobalt/chapter-4.5'];
  const archive = importedArchive('bookmarks', [{name:'Mixed folder', links:urls.map(url => ({url}))}]);
  await saveArchive(archive, true);
  const review = await reviewArchive(archive.id);
  const row = review.rows.find(row => row.id === 'game:f95:6420');
  assert.equal(row.tabs.length, 3);
  assert.equal(row.choice, '');
  assert.equal((await applyReview(archive.id)).applied, 1);
  assert.equal((await applyReview(archive.id,{games:true})).applied, 1);
  assert.equal((await applyReview(archive.id,{games:true})).applied, 0);
  const item = (await gameInbox()).find(({entry}) => entry.identities.includes(row.id));
  assert.equal(gameState(item.entry), 'pending');
  assert.equal(item.entry.following, undefined);
  assert.deepEqual(item.entry.references.map(ref => ref.captures.length).sort(), [1,2]);
  assert.equal((await get('archives',archive.id)).archive.tabs.length, 5);
  for (const state of ['seen','followed','dismissed','pending']) {
    await setGameState(item.entry.id, state);
    assert.equal(gameState(await get('entries',item.entry.id)), state);
  }
  const record = gameDiscoveries(await all('entries')).records.find(record => record.id === item.entry.id);
  assert.deepEqual(Object.keys(record), ['id','title','aliases','sources','discoveredAt']);
  assert.deepEqual(record.sources, [{provider:'F95',externalId:'6420'}]);
  assert.equal(item.assessment.label, 'Unknown');
});

test('keep-open policy is conservative and game badges require explicit evidence', async () => {
  const tab = {groupId:-1,windowId:7,title:'Ordinary',url:'https://f95zone.to/threads/sample.6420/'};
  const policy = protectionPolicy({labels:['Please Keep'],urls:['https://reader.example/landing']});
  assert.equal(keepOpenReason(tab, new Map(), policy), null);
  assert.match(keepOpenReason({...tab,title:'F95 – Latest Games'}, new Map(), policy), /name/);
  assert.match(keepOpenReason({...tab,url:'https://www.f95zone.to/sam/latest_alpha/'}, new Map(), policy), /F95 listings/);
  assert.match(keepOpenReason({...tab,groupId:3}, indexGroups([{windowId:7,id:3,title:'Please Keep'}]), policy), /stack name/);
  assert.match(keepOpenReason({...tab,groupId:3}, new Map(), policy), /verified/);
  assert.match(keepOpenReason({...tab,groupUnknown:true}, new Map(), policy), /verified/);
  assert.match(keepOpenReason(tab, new Map(), protectionPolicy({labels:null})), /settings/);
  assert.match(keepOpenReason({...tab,url:'https://reader.example/landing/child'}, new Map(), policy), /URL rule/);
  assert.equal(keepOpenReason({...tab,url:'https://reader.example/landings'}, new Map(), policy), null);

  const item = (await gameInbox()).find(({entry}) => entry.identities.includes('game:f95:6420'));
  const source = {provider:'F95',externalId:'6420'};
  const evidence = {format:'omnilist.game-evidence',version:1,records:[{source,
    desktop:{installed:true,version:'1.9',channel:'stable',path:'private'},
    catalog:{latestVersion:'1.10',channel:'stable'}}]};
  assert.equal(await importGameEvidence(evidence), 1);
  const saved = (await get('settings','game-evidence|guest')).observations;
  assert.equal(saved['game:f95:6420'].desktop.path, undefined);
  assert.equal(gameAssessment(item.entry, saved).label, 'Update');
  assert.equal(gameAssessment(item.entry, {'game:f95:6420':{desktop:{installed:true,version:'1.9',channel:'beta'},
    catalog:{latestVersion:'1.10',channel:'stable'}}}).label, 'Installed');
  assert.equal(gameAssessment(item.entry, {'game:f95:6420':{catalog:{newRelease:true}}}).label, 'Unknown');
  assert.equal(gameAssessment(item.entry, {'game:f95:6420':{desktop:{installed:false},catalog:{newRelease:true}}}).label, 'New');
  await assert.rejects(importGameEvidence({...evidence, records:[...evidence.records,...evidence.records]}), /unique/);
  assert.deepEqual((await get('settings','game-evidence|guest')).observations, saved);
});

test('ordered, split and nonnumeric chapter IDs survive rapid and out-of-order reading', async () => {
  assert.equal(compareChapters('s2-1','s1-300'), 1);
  assert.equal(compareChapters('12.5','12.10'), 1);
  assert.equal(compareChapters('12-part-2','12-part-1'), 1);
  assert.equal(compareChapters('finale','12'), null);
  const rule = normalizeRule({host:'private.example', path:'^/story/([^/]+)/chapter/([^/]+)$'});
  await put('settings', {id:'preferences', rules:[rule]});
  const base = 'https://private.example/story/my-novel/chapter/';
  const id = 'private-title';
  await put('entries', {id,title:'My Novel', aliases:[], tags:[], references:[], identities:[describe(base+'7', '', [rule]).key], progress:{}});
  await recordReading({url:base+'7', completed:false, observedAt:'2024-01-01T00:00:00Z'});
  assert.equal((await get('entries',id)).progress.completed, undefined);
  await Promise.all([
    recordReading({url:base+'12.5', completed:true, observedAt:'2024-01-01T00:00:04Z'}),
    recordReading({url:base+'11', completed:true, observedAt:'2024-01-01T00:00:03Z'}),
    recordReading({url:base+'special-final', completed:true, observedAt:'2024-01-01T00:00:05Z'}),
  ]);
  assert.deepEqual((await get('entries',id)).progress.unordered, ['special-final']);
  assert.equal((await get('entries',id)).progress.completed, '12.5');
  assert.equal((await get('entries',id)).progress.current, 'special-final');
  await editEntry(id, {completed:'10-part-2'});
  await recordReading({url:base+'100', completed:true, observedAt:'2024-01-01T00:00:06Z'});
  assert.equal((await get('entries',id)).progress.completed, '10-part-2');
});

test('Companion queue uses revision checks, idempotent retry, and a private progress patch', async () => {
  const connection = {origin:'https://api.example', userId:'user', token:'fake'};
  const id = '0123456789abcdef01234567';
  const job = {accountKey:connection.origin + '|user', desired:{completedChapter:'18.5-part-2'}, attempts:0,
    operation:{path:'/mutations', key:'persistent-operation-key', body:{type:'tracking', id, baseRevision:17,
      patch:{completedChapter:'18.5-part-2'}}}};
  let revision = 19;
  const calls = [];
  const fake = async (url, options) => {
    calls.push({url, options});
    const operation = JSON.parse(options.body);
    return revision === operation.baseRevision
      ? new Response(JSON.stringify({results:[{id, revision:18}]}))
      : new Response(JSON.stringify({message:'Changed', details:{resourceId:id}}), {status:409});
  };
  assert.equal((await processOperation(job, connection, fake)).status,'conflict');
  assert.equal(calls.length, 1);
  revision = 17;
  assert.equal((await processOperation(job, connection, fake)).status,'done');
  assert.deepEqual(JSON.parse(calls[1].options.body).patch, {completedChapter:'18.5-part-2'});
  assert.equal(calls[1].options.credentials, 'omit');
  assert.equal(calls[0].options.headers['Idempotency-Key'], calls[1].options.headers['Idempotency-Key']);
  assert.equal(calls[0].url, connection.origin + '/api/companion/v1/mutations');
  const offline = await processOperation(job, connection, async () => { throw new TypeError('offline'); }, 1);
  assert.ok(offline.nextAt>=10001&&offline.nextAt<=12501);
  const limited=await processOperation(job,connection,async()=>Response.json({},{status:429,headers:{'Retry-After':'70'}}),1);
  assert.equal(limited.nextAt,70001);
  assert.deepEqual(offline.operation, job.operation);
  assert.equal(await processOperation(job, {...connection, userId:'wrong'}, () => assert.fail()), job);
});

test('backlog scope preserves local occurrences and exports canonical F95 and itch IDs', async () => {
  const fixture = largeArchive();
  fixture.tabs.at(-1).url = {ignored:'outside the selected window'};
  assert.throws(() => scopeBacklog(fixture,89,2), /stack is unavailable/);
  const archive = scopeBacklog(fixture,88);
  assert.equal(archive.source.session,undefined);
  assert.equal(archive.source.previewOnly,true);
  const preview = previewBacklog(archive);
  assert.deepEqual(preview.counts, {total:1300,recognized:1100,unique:550,duplicates:550,exactDuplicates:0,omitted:200,
    providers:{F95:300,ITCHIO:250},omissions:{protected:50,uncertain:0,pending:20,missingUrl:20,f95Listing:30,itchNonProject:40,other:40}});
  assert.equal(archive.tabs.length,1300);
  assert.equal(preview.games.find(row => row.key === 'game:itch:creator-0/project-0').observations.length,2);
  assert.equal(previewBacklog(scopeBacklog(fixture,88,2)).counts.total,500);
  assert.ok(preview.games.every(row => row.assessment.label === 'Unknown'));
  const exportF95 = await previewDiscoveries(preview,fixture.capturedAt);
  const mixed = await previewDiscoveries(preview,fixture.capturedAt,{mixed:true});
  assert.deepEqual(exportF95.records,mixed.records.filter(row => row.sources[0].provider === 'F95'));
  assert.ok(!JSON.stringify(mixed).includes('://'));
});

test('Catalog Resolve validates exact IDs and sends one canonical identity without observations', async () => {
  const key = 'game:itch:creator/project';
  const result = readCatalogResults({items:[{key,state:'candidates',candidates:[{omniListId:'a',title:'Title',developer:'Studio'}]}]});
  assert.deepEqual(result.get(key).candidates,[{omniListId:'a',title:'Title',developer:'Studio'}]);
  assert.throws(() => readCatalogResults({items:[{key,state:'exact'}]}), /invalid/);
  await assert.rejects(resolveCatalogItem('https://catalog.example',key,{fetcher:() => assert.fail('External request')}), /loopback/);
  const exact = await resolveCatalogItem('http://127.0.0.1:3333',key,{token:'fixture',fetcher:async (url,request) => {
    assert.equal(url,'http://127.0.0.1:3333/api/companion/catalog/resolve');
    assert.equal(request.method,'POST');
    assert.equal(request.credentials,'omit');
    assert.equal(request.redirect,'error');
    assert.equal(request.headers.Authorization,'Bearer fixture');
    assert.deepEqual(JSON.parse(request.body),{items:[{key,provider:'ITCHIO',providerId:'creator/project'}]});
    return Response.json({items:[{key,state:'exact',omniListId:'fixture-id'}]});
  }});
  assert.deepEqual(exact,{state:'exact',omniListId:'fixture-id'});
});

test('reading review keeps saved progress and changes resume only when selected',async () => {
  await put('settings',{id:'preferences',rules:testReadingRules});
  const url = 'https://mangak.io/keep-progress/chapter-2';
  const prior = 'https://mangak.io/keep-progress/chapter-10';
  const id = 'review-existing-progress';
  const key = 'fixture|owner';
  await put('entries',{id,kind:'reading',title:'Keep Progress',identities:['reading:mangak.io:keep-progress'],
    aliases:[],tags:[],references:[{url:prior,captures:[],titles:[]}],progress:{completed:'10',resumeUrl:prior},
    resumeCandidate:{url:prior,chapter:'10'},account:{key},website:{completedChapter:'11'}});
  async function ingest(useTab) {
    const archive = importedArchive('url-list',[{name:'Reread',links:[{url},{url}]}]);
    await saveArchive(archive,true);
    const review = await reviewArchive(archive.id,key);
    assert.equal(review.rows.length,1);
    if (useTab) await saveDecision(archive.id,review.rows[0].id,{choice:id,title:'Keep Progress',resumeUrl:url});
    await applyReview(archive.id,{accountKey:key});
    return get('entries',id);
  }
  const kept = await ingest(false);
  assert.equal(kept.progress.resumeUrl,prior);
  assert.equal(kept.references.find(ref => ref.url === url).captures.length,2);
  const chosen = await ingest(true);
  assert.equal(chosen.progress.resumeUrl,url);
  assert.equal(chosen.progress.completed,'10');
  assert.equal(chosen.website.completedChapter,'11');
  assert.equal(await get('outbox',id),undefined);
});

test('private source scan keeps old URLs only after a matched alias and never edits progress or queues writes',async () => {
  const fresh = 'https://new-reader.example/manga/local-fixture/chapter-2';
  const old = 'https://older-reader.example/manga/local-fixture/chapter-2?original=1';
  const {rule,result} = sampleRule(samplePath(fresh),1,2);
  assert.equal(rule.source,'new-reader.example');
  assert.throws(() => matchOlderSample(rule,result,old.replace('chapter-2','chapter-3'),1,2),/exact same/);
  const scan = {id:'reader-scan',capturedAt:'2026-11-30T00:00:00Z',rule,
    tabs:[{id:'1',url:fresh,windowId:1},{id:'2',url:old,windowId:2},
      {id:'3',url:old.replace('local-fixture','old-only'),windowId:2},
      {id:'4',url:old.replace('.example','.example.invalid'),windowId:2}]};
  assert.equal(planSourceScan(scan,[]).matchedTabs,1);
  rule.alias = matchOlderSample(rule,result,old,1,2);
  const preview = planSourceScan(scan,[]);
  assert.equal(preview.matchedTabs,3);
  assert.deepEqual(preview.rows.map(row => [row.title,row.chapters,row.preselected]),[
    ['Local Fixture',['2'],true],['Old Only',['2'],false],
  ]);
  const decisions = new Map([[result.key,'$new']]);
  assert.equal(await applySourceScan(scan,decisions,null),1);
  assert.equal(await applySourceScan(scan,decisions,null),0);
  const entry = (await all('entries')).find(entry => entry.identities?.includes(result.key));
  assert.deepEqual(entry.references.map(ref => ref.url),[fresh,old]);
  assert.deepEqual(entry.progress,{});
  entry.progress = {completed:'12',resumeUrl:fresh};
  entry.resumeCandidate = {url:fresh,chapter:'12'};
  await put('entries',entry);
  const previousOutbox = await all('outbox');
  assert.equal(await applySourceScan(scan,new Map([[result.key,entry.id]]),null),1);
  const after = await get('entries',entry.id);
  assert.deepEqual(after.progress,entry.progress);
  assert.deepEqual(after.resumeCandidate,entry.resumeCandidate);
  assert.deepEqual(after.references,entry.references);
  assert.deepEqual(await all('outbox'),previousOutbox);
});

test('saved source scan selects both configured readers in one add and excludes another owner’s rule',async ()=>{
  const owner='multi-source-scan-owner';
  const origins=['https://fixture-current.example','https://fixture-older.example','https://fixture-foreign.example'];
  const urls=origins.map(origin=>origin+'/same-slug/chapter-8');
  const rules=origins.map((origin,index)=>({...sampleRule(samplePath(urls[index]),0,1).rule,owner:index===2?'foreign-owner':owner}));
  const scan={id:'multi-source-test',capturedAt:'2026-12-06T00:00:00Z',rules,
    tabs:urls.map((url,index)=>({id:String(index),url,windowId:1}))};
  const planned=planSourceScan(scan,[],owner);
  assert.equal(planned.matchedTabs,2);
  assert.ok(planned.rows.every(row=>row.preselected));
  assert.equal(await applySourceScan(scan,new Map(planned.rows.map(row=>[row.id,row.choice])),owner),2);
  const entries=(await all('entries')).filter(row=>row.account?.key===owner);
  assert.deepEqual(entries.flatMap(entry=>entry.references.map(ref=>ref.url)).sort(),urls.slice(0,2).sort());
  assert.ok(entries.every(entry=>!Object.keys(entry.progress).length));
});

test('official readers recognize verified WEBTOON and VIZ routes without gray-area defaults', () => {
  const title = 'https://www.webtoons.com/en/romance/lore-olympus/list?title_no=1320';
  const viewer = 'https://www.webtoons.com/en/romance/lore-olympus/episode-1/viewer?episode_no=1&title_no=1320';
  const canvas = 'https://www.webtoons.com/en/canvas/heartstopper/list?title_no=329660';
  assert.equal(describe(title).key,describe(viewer).key);
  assert.equal(describe(viewer).chapter,'1');
  const unordinary = describe('https://www.webtoons.com/en/super-hero/unordinary/episode-401/viewer?episode_no=420&title_no=679');
  assert.deepEqual([unordinary.sourceSeriesId,unordinary.sourceEpisodeId,unordinary.displayChapter],['679','420','401']);
  const nanny = describe('https://www.webtoons.com/en/romance/the-mafia-nanny/s3-episode-124/viewer?episode_no=134&title_no=5879');
  assert.deepEqual([nanny.sourceSeriesId,nanny.sourceEpisodeId,nanny.displayChapter,nanny.displaySeason],['5879','134','124','3']);
  assert.notEqual(describe(title.replace('/romance/','/canvas/').replace('1320','77162')).key,describe(title).key);
  assert.equal(describe(viewer).rule.automaticCompletion,false);
  assert.equal(describe(canvas).title,'Heartstopper');
  const vizSeries = 'https://www.viz.com/shonenjump/chapters/one-piece?locale=en';
  const vizChapter = 'https://www.viz.com/shonenjump/one-piece-chapter-1200/chapter/52339?action=read';
  assert.equal(describe(vizSeries).key,'reading:viz:one-piece');
  assert.equal(describe(vizChapter).key,describe(vizSeries).key);
  assert.equal(describe(vizChapter).chapter,'1200');
  assert.equal(describe(vizChapter).rule.automaticCompletion,false);
  for (const url of [viewer.replace('episode_no=1&',''),viewer+'&title_no=1321',
    viewer.replace('www.webtoons.com','www.webtoons.com.example'),title.replace('/list','/rss'),
    vizChapter.replace('www.viz.com','www.viz.com.example'),vizChapter.replace('/shonenjump/','/viz-manga/'),
    'https://mangaplus.shueisha.co.jp/viewer/1000486','https://www.crunchyroll.com/manga',
    'https://mangabuddy.com/manga/fixture-sky-archer/chapter-2','https://mangak.io/fixture-sky-archer/chapter-2',
    'https://asuracomic.net/series/fixture-sky-archer/chapter/2']) assert.equal(describe(url),null);
});

test('automatic official discovery skips ambiguous titles and keeps cross-account entries isolated', async () => {
  const url = 'https://www.webtoons.com/en/fantasy/tower-of-god/season-3-ep-235-season-3-finale/viewer?episode_no=653&title_no=95';
  const tab = {id:2,url,title:'Fixture chapter'};
  const entry = {id:'private-tower-fixture',kind:'reading',title:'Tower Of God',aliases:[],tags:[],
    identities:[],references:[],progress:{completed:'744'},account:{key:'fixture|one'}};
  await put('entries',entry);
  assert.equal(await rememberOfficialTabs([{...tab,incognito:true},{...tab,pendingUrl:url}],null),0);
  assert.equal(await rememberOfficialTabs([tab],'fixture|one'),0);
  assert.deepEqual(await get('entries',entry.id),entry);
  assert.equal(await rememberOfficialTabs([tab],'fixture|other'),1);
  assert.equal(await rememberOfficialTabs([{...tab,url:url+'&repeat=1'}],'fixture|other'),0);
  const added = (await all('entries')).find(value => value.identities.includes('reading:webtoon:95'));
  assert.deepEqual(added.progress,{});
  assert.equal(added.resumeCandidate.chapter,'653');
});

test('game account comparison and save drain all transport chunks after one call',async t=>{
  const account={origin:'http://127.0.0.1:3337',userId:'bulk-game-owner',token:'fixture'};
  const ids=new Map(Array.from({length:51},(_,index)=>['game:f95:'+(41000+index),(index+19).toString(16).padStart(24,'0')]));
  const staged=[], reads=[], saved=new Map();
  let pulls=0;
  t.mock.method(globalThis,'fetch',async (value,options)=>{
    const route=new URL(value);
    if (route.pathname.endsWith('/sync')) {
      pulls++;
      return Response.json({cursor:saved.size,hasMore:false,changes:[...saved].map(([id,tracking])=>({
        type:'tracking',id:tracking,revision:1,value:{media:{id},status:'planning'},
      }))});
    }
    const {items,rows}=JSON.parse(options.body);
    if (route.pathname.endsWith('/catalog/resolve')) {
      reads.push(items.length);
      return Response.json({items:items.map(({key})=>({key,state:'exact',omniListId:ids.get(key)}))});
    }
    assert.equal(route.pathname,'/api/companion/v1/imports');
    staged.push(rows.length);
    for (const {media:{id}} of rows) if(!saved.has(id)) saved.set(id,'a'.repeat(20)+String(saved.size).padStart(4,'0'));
    return Response.json({});
  });
  const keys=[...ids.keys()];
  assert.equal((await compareAccountGames(account,keys)).length,51);
  assert.deepEqual(reads,[25,25,1]);
  assert.equal(pulls,1);
  const result=await saveAccountGames(account,[...ids].map(([key,mediaId])=>({key,mediaId})));
  assert.deepEqual(staged,[25,25,1]);
  assert.equal(result.verified,true);
  assert.equal(result.count,51);
});

test('observed same-series Next is separate from Resume and does not record completion',async ()=>{
  const origin='https://next-reader.example', id='verified-next-fixture';
  const rule=normalizeRule({host:'next-reader.example',origin,path:'^/([^/]+)/(?:chapter-|extra-)?([^/]+)/?$'});
  const base=origin+'/next-series';
  const current=base+'/chapter-34', next=base+'/chapter-34.5', extra=base+'/extra-afterword';
  await put('settings',{id:'preferences',rules:[rule]});
  await put('entries',{id,kind:'reading',identities:['reading:next-reader.example:next-series'],
    references:[{url:current}],progress:{completed:'33'}});
  await recordReading({url:current,nextUrl:next,observedAt:'2026-12-06T01:00:00Z'});
  let progress=(await get('entries',id)).progress;
  assert.equal(progress.resumeUrl,current);
  assert.deepEqual(progress.next,{from:current,url:next,chapter:'34.5'});
  await recordReading({url:next,nextUrl:extra,observedAt:'2026-12-06T01:01:00Z'});
  progress=(await get('entries',id)).progress;
  assert.equal(progress.resumeUrl,next);
  assert.deepEqual(progress.next,{from:next,url:extra,chapter:'afterword'});
  assert.equal(progress.completed,'33');
  await recordReading({url:next,nextUrl:origin+'/unrelated/chapter-99',observedAt:'2026-12-06T01:02:00Z'});
  assert.equal((await get('entries',id)).progress.next,undefined);
});
