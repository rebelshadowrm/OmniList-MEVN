import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import path from 'node:path';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {get, put, all} from '../extension/core/db.js';
import {editEntry, listRemote, pullAccount, queueAccountTitle, queueCollection, resolveConflict, syncOne} from '../extension/core/account.js';
import {readCatalogResults, resolveCatalogItem} from '../extension/core/catalog-resolve.js';
import {readLibrarySnapshot} from '../extension/core/library-preview.js';
await mkdir('artifacts',{recursive:true});
const resolverReceipt = path.resolve('artifacts/catalog-resolve-local-results.json');
const discoveryReceipt = path.resolve('artifacts/library-preview-website-results.json');
const accountContractOnly = process.argv.includes('--account-contract-only');

if (!process.env.MEVN_ROOT) throw new Error('Set MEVN_ROOT to the local checkout containing /api/companion/v1.');
const root = path.resolve(process.env.MEVN_ROOT);
const require = createRequire(path.join(root, 'server/index.js'));
// Keep both database data and dotenv discovery in an isolated directory.
process.chdir(await mkdtemp(path.join(tmpdir(), 'omnilist-mevn-extension-')));
process.env.ACCESS_TOKEN_SECRET = 'omnilist-extension-disposable-test-access';
process.env.REFRESH_TOKEN_SECRET = 'omnilist-extension-disposable-test-refresh';
delete process.env.OMNILIST_ENV;
const express = require('express');
const mongoose = require('mongoose');
const {MongoMemoryReplSet} = require('mongodb-memory-server-core');
const replica = await MongoMemoryReplSet.create({replSet:{count:1, dbName:'omnilist_extension_test'}});
let server;
try {
  await mongoose.connect(replica.getUri(), {autoIndex: !accountContractOnly});
  const app = express();
  app.use('/api/companion/v1', require('./routes/api/companion'));
  app.use('/api/companion/catalog', require('./routes/api/catalogResolve'));
  if (!accountContractOnly) app.use('/api/discovery', require('./routes/api/discovery'));
  app.use(express.json());
  for (const route of ['login','logout','register','auth','refresh']) app.use('/api/' + route, require('./routes/api/' + route));
  if (accountContractOnly) {
    const models = [...Object.values(require('./models/companion')),require('./models/catalogEntity'),
      require('./models/entitySource'),require('./models/companionTrackingItem')];
    await Promise.all(models.map(model => model.createIndexes()));
  } else {
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  }
  server = app.listen(0,'127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const credentials = {email:'extension-fixture@example.test', password:'isolated-acceptance-password'};
  const registration = await fetch(origin + '/api/register', {method:'POST',
    headers:{'Content-Type':'application/json'}, body:JSON.stringify(credentials)});
  assert.equal(registration.status, 201, await registration.text());
  const signedIn = await fetch(origin + '/api/login',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(credentials)});
  assert.equal(signedIn.status,200);
  const {accessToken,user} = await signedIn.json();
  const connection = {origin,token:accessToken,userId:user._id};
  const Entity = require('./models/catalogEntity');
  const ordinaryTitle = await Entity.create({kind:'BOOK',title:'Fixture Novel'});
  const id = crypto.randomUUID();
  const secretUrl = 'https://private-reader.example/work/example/12.5';
  await put('entries', {id, kind:'reading', title:'Fixture Novel', aliases:['Fixture Alias'], tags:[],
    identities:['reading:private-reader.example:example'], references:[{url:secretUrl}], progress:{completed:'s2-12-part-2', current:'s2-extra', resumeUrl:secretUrl}});
  await queueAccountTitle(id, connection,String(ordinaryTitle._id));
  assert.equal((await syncOne(id, connection)).status, 'done');
  const [change] = await listRemote(connection);
  assert.equal(change.value.media.id,String(ordinaryTitle._id));
  assert.equal(change.value.media.provisional,false);
  assert.equal(change.value.completedChapter, 's2-12-part-2');
  assert.equal(change.value.resumeChapter, 's2-extra');
  assert.deepEqual(change.value.readingSources, []);
  assert.deepEqual(change.value.media.externalRefs, []);
  assert.equal((await get('entries', id)).progress.resumeUrl, secretUrl);

  await editEntry(id, {completed:'s2-15'});
  const external = await fetch(origin + '/api/companion/v1/mutations', {method:'POST',
    headers:{Authorization:'Bearer ' + connection.token, 'Content-Type':'application/json','Idempotency-Key':crypto.randomUUID()},
    body:JSON.stringify({type:'tracking',id:change.id,baseRevision:change.revision,patch:{completedChapter:'s2-14'}})});
  assert.equal(external.status, 200, await external.text());
  assert.equal((await syncOne(id, connection)).status, 'conflict');
  assert.equal((await get('entries', id)).progress.completed, 's2-15');
  await resolveConflict(id, 'local', connection);
  assert.equal((await syncOne(id, connection)).status, 'done');
  await pullAccount(connection);
  assert.equal((await get('entries', id)).website.completedChapter, 's2-15');
  assert.equal(await get('outbox', id), undefined);
  await put('collections', {id:'fixture-folder',name:'Current',members:{[id]:0}});
  await queueCollection('fixture-folder', connection);
  assert.equal((await syncOne('collection|fixture-folder', connection)).status, 'done');
  await pullAccount(connection);
  const folder = (await all('remote')).find(row => row.change.type === 'collection').change;
  assert.equal(folder.value.name, 'Current');
  const rename = await fetch(origin + '/api/companion/v1/mutations', {method:'POST',
    headers:{Authorization:'Bearer ' + connection.token, 'Content-Type':'application/json','Idempotency-Key':crypto.randomUUID()},
    body:JSON.stringify({type:'collection',id:folder.id,baseRevision:folder.revision,patch:{name:'Website Current'}})});
  assert.equal(rename.status, 200, await rename.text());
  await pullAccount(connection);
  assert.equal((await get('collections', 'fixture-folder')).name, 'Website Current');
  assert.deepEqual((await get('collections', 'fixture-folder')).members, {[id]:0});
  const Source = require('./models/entitySource');
  const fixture = async name => JSON.parse(await readFile(path.join(root,'shared/companion/v1/fixtures/catalog-resolve.' + name + '.json'),'utf8'));
  const [seed,request,expected] = await Promise.all(['seed','request','response'].map(fixture));
  await Entity.insertMany(seed.games);
  await Source.insertMany(seed.sources.map(({entityId,provider,externalId}) => ({entityId,source:provider,externalId,
    url:'https://example.invalid/' + externalId})));
  const actual = [];
  for (const item of request.items) {
    const response = await fetch(origin + '/api/companion/catalog/resolve', {
      method:'POST', headers:{Authorization:'Bearer '+connection.token,'Content-Type':'application/json'},
      body:JSON.stringify({items:[item]}),
    });
    assert.equal(response.status,200);
    actual.push(...(await response.json()).items);
  }
  assert.deepEqual(actual,expected.items);
  const cached = readCatalogResults({items:actual});
  for (const item of request.items.slice(0,2)) {
    const exact = await resolveCatalogItem(origin,item.key,{token:connection.token});
    assert.deepEqual(exact,cached.get(item.key));
    assert.equal(exact.state,'exact');
  }
  await writeFile(resolverReceipt,JSON.stringify({synthetic:true,actualLocalWebsiteRoute:true,
    bearerAuthenticated:true, ordinaryProgressAndCollection:true,
    sharedFixtureItems:actual.length, states:['exact','candidates','unmatched'], realHistorySent:false},null,2) + '\n');
  if (accountContractOnly) {
    console.log('PASS: ordinary account tracking, collections and catalog resolution.');
  } else {
    const mixed=JSON.parse(await readFile(new URL('./fixtures/browser-discovery.mixed.v1.json',import.meta.url),'utf8'));
    const post = async (path,payload) => {
      const res = await fetch(origin+path,{method:'POST',headers:{Authorization:'Bearer '+connection.token,
        'Content-Type':'application/json'},body:JSON.stringify(payload ?? {})});
      assert.equal(res.status,200);
      return res.json();
    };
    const loadExport = async () => {
      const res = await fetch(origin+'/api/companion/v1/export',{headers:{Authorization:'Bearer '+connection.token}});
      assert.equal(res.status,200);
      return readLibrarySnapshot(await res.json());
    };
    const unverified=mixed.records.find(row=>row.sources[0].externalId==='933000');
    const [candidate]=(await post('/api/companion/catalog/resolve',{items:[{key:'unverified',title:unverified.title}]})).items;
    assert.equal(candidate.state,'candidates');
    assert.equal(candidate.candidates.length,2);
    const draft = await post('/api/discovery/preview',{content:JSON.stringify(mixed)});
    assert.equal(draft.counts.invalid,0);
    assert.equal(draft.counts.unique,4);
    assert.equal((await loadExport()).tracked.size,0);
    const applied = await post('/api/discovery/imports/'+draft.id+'/apply');
    const pair = applied.rows.filter(row=>['932401','fixture-studio/harbor-light'].includes(row.identity.externalId));
    assert.equal(pair.length,2);
    assert.ok(pair.every(row => String(row.existing.entityId) === seed.games[0]._id));
    assert.notEqual(String(applied.rows.find(row=>row.identity.externalId === '932999').existing.entityId),seed.games[0]._id);
    const replay = await post('/api/discovery/preview',{content:JSON.stringify({...mixed,exportedAt:new Date(0).toISOString()})});
    assert.equal(replay.id,draft.id);
    await post('/api/discovery/imports/'+draft.id+'/apply');
    const {Observation} = require('./models/discovery');
    assert.equal(await Observation.countDocuments({user:connection.userId}),4);
    assert.equal((await loadExport()).tracked.size,0);
    await post('/api/discovery/'+pair[0].existing.id+'/library');
    const snapshot = await loadExport();
    assert.equal(snapshot.tracked.size,1);
    assert.ok(snapshot.tracked.has(seed.games[0]._id));
    await writeFile(discoveryReceipt,JSON.stringify({synthetic:true,actualWebsiteDiscoveryPreview:true,mixedRows:4,ambiguousChoices:2,
      replayUsedSameDraft:true,observationsAfterReplay:4,sameTitleSequelSeparate:true,
      canonicalVariantsShared:true,explicitSaveVerifiedThroughAccountExport:true},null,2)+'\n');
    console.log('PASS: Website mixed inbox preview, replay, canonical variants and an explicitly saved library entry.');
  }
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  await replica.stop();
}
