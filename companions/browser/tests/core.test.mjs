import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {performance} from 'node:perf_hooks';
import {compareChapters, describe, normalizeRule} from '../extension/core/adapters.js';
import {browserArchive, digest, importedArchive} from '../extension/core/archive.js';
import {all, get, openDatabase, put, transaction} from '../extension/core/db.js';
import {applyReview, planReview, recordReading, reviewArchive, saveArchive, saveDecision} from '../extension/core/library.js';
import {backupLibrary, gameDiscoveries, restoreLibrary} from '../extension/core/transfer.js';
import {editEntry, processOperation} from '../extension/core/account.js';
import {accountGameEvidence, gameAssessment, gameInbox, gameState, importGameEvidence, setGameState} from '../extension/core/games.js';
import {indexGroups, keepOpenReason, protectionPolicy} from '../extension/core/keep-open.js';
import {previewBacklog, previewDiscoveries, scopeBacklog} from '../extension/core/backlog.js';
import {readCatalogResults, resolveCatalogItem} from '../extension/core/catalog-resolve.js';
import {libraryPreview, readLibrarySnapshot} from '../extension/core/library-preview.js';
import {largeArchive} from './backlog-fixture.mjs';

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
  const possible = planReview(archive, [matched]);
  assert.deepEqual(possible.map(row => row.status), ['Possible alias','Possible alias','Unclassified','New']);
  assert.equal(possible[0].tabs.length, 1);
  assert.equal(planReview(archive, [matched, {...matched,id:'other'}])[0].status, 'Ambiguous');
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
  assert.equal(offline.nextAt, 10001);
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
