import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {cp, mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {connectTarget} from './devtools.mjs';
import {largeArchive} from './backlog-fixture.mjs';

const directory = await mkdtemp(path.join(tmpdir(), 'omnilist-milestone-'));
const profile = path.join(directory, 'profile');
const unpacked = path.join(directory, 'extension');
await cp('extension', unpacked, {recursive:true});
const load = file => readFile(path.join(unpacked, file), 'utf8');
const save = (file, value) => writeFile(path.join(unpacked,file), value);
const manifest = JSON.parse(await load('manifest.json'));
await save('manifest.json', JSON.stringify({...manifest, host_permissions:['*://127.0.0.1/*']}));

const source = await load('core/browser.js');
const transport = 'await chrome.tabs.remove(requested.map(row => row.tabId));';
const placeholderRemoval = 'await chrome.tabs.remove(placeholder.id);';
assert.equal(source.split(transport).length, 2, 'Dry-run removal interception must match the real execution path exactly once.');
assert.equal(source.split(placeholderRemoval).length,2,'Restore placeholder removal must be intercepted.');
await save('core/browser.js', source.replace(transport,
  "await chrome.storage.session.set({headlessRemovalRequest:requested.map(row => row.tabId)});")
  .replace(placeholderRemoval,"await chrome.storage.session.set({fixtureRestorePlaceholder:placeholder.id});"));

// The proxy only serves synthetic pages. It cannot forward HTTP or tunnel HTTPS.
const resolverRequests = [];
const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname === '/api/companion/catalog/resolve' && request.method === 'POST') {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    resolverRequests.push(body);
    response.writeHead(200, {'Content-Type':'application/json'});
    response.end(JSON.stringify({items:body.items.map(({key}) => ({key,state:'unmatched'}))}));
    return;
  }
  const name = url.pathname.includes('latest') ? 'Latest Games fixture' : 'Fixture ' + url.pathname.split('/').filter(Boolean).at(0);
  response.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
  response.end('<!doctype html><meta charset="utf-8"><title>' + name + '</title><main style="height:2300px">Synthetic page</main><footer id="end">End of chapter</footer>');
});
server.on('connect', (_request,socket) => socket.destroy());
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const loopback = 'http://127.0.0.1:' + server.address().port;
const executable = process.env.VIVALDI_EXE || path.join(process.env.LOCALAPPDATA, 'Vivaldi/Application/vivaldi.exe');
const child = spawn(executable, [
  '--headless=new', '--user-data-dir=' + profile, '--remote-debugging-port=0', '--load-extension=' + unpacked,
  '--proxy-server=' + loopback, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  '--disable-quic',
  '--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable', '--no-first-run',
  '--disable-background-networking', '--disable-component-update', 'about:blank',
], {windowsHide:true,stdio:'ignore'});

let root, panel;
const checks = {};
let stage = 'startup';
async function until(work, label, timeout = 14000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const result = await work(); if (result) return result; }
    catch (error) { last = error.message; }
    await sleep(120);
  }
  throw new Error(label + (last ? ' (' + last + ')' : ''));
}

const ev = (target, fn, args) => target.evaluate('(' + fn.toString() + ')(' + JSON.stringify(args ?? null) + ')');
const select = (selector, value, event='change') => ev(panel, ({selector,value,event}) => {
  const el = document.querySelector(selector);
  el.value = value;
  el.dispatchEvent(new Event(event,{bubbles:true}));
}, {selector,value,event});
const click = selector => ev(panel, selector => document.querySelector(selector).click(), selector);
const call = async (type, args = {}) => {
  const response = await ev(panel, message => chrome.runtime.sendMessage(message), {type,...args});
  if (!response?.ok) throw new Error(response?.error || 'No worker response');
  return response.value;
};
const rows = name => ev(panel, async name => (await import(chrome.runtime.getURL('core/db.js'))).all(name), name);
const text = selector => ev(panel, value => document.querySelector(value).textContent, selector);
async function upload(selector, data, name) {
  const file = path.join(directory,name);
  await writeFile(file, JSON.stringify(data));
  const {root} = await panel.send('DOM.getDocument');
  const {nodeId} = await panel.send('DOM.querySelector', {nodeId:root.nodeId,selector});
  await panel.send('DOM.setFileInputFiles',{nodeId,files:[file]});
}
async function takeCapture(button) {
  await ev(panel, () => { window.syntheticDownload = null; });
  await click(button);
  return until(() => ev(panel, () => window.syntheticDownload), 'Archive export');
}

try {
  const endpoint = await until(async () => 'http://127.0.0.1:' + (await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0], 'Headless DevTools');
  const targets = async () => (await fetch(endpoint + '/json/list')).json();
  const attach = async (predicate, label) => connectTarget((await until(async () => (await targets()).find(predicate),label)).webSocketDebuggerUrl);
  root = await connectTarget((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
  const worker = await until(async () => (await targets()).find(target => target.type === 'service_worker' && target.url.endsWith('/worker.js')), 'Unpacked MV3 worker');
  const extensionUrl = name => new URL(name,worker.url).href;
  panel = await attach(target => target.url === 'about:blank','Synthetic initial tab');
  await panel.send('Page.navigate',{url:extensionUrl('panel.html')});
  await until(() => panel.evaluate("document.querySelector('#recordCount')?.textContent === '0 titles'"), 'Library startup');
  await ev(panel, () => {
    chrome.downloads.download = async ({url}) => { window.syntheticDownload = await (await fetch(url)).json(); return 1; };
  });
  checks.headless = true;
  assert.deepEqual(await ev(panel,() => [...document.querySelectorAll('nav button')].map(button => button.textContent.trim())),
    ['Library','Game Inbox','Settings']);

  stage = 'source setup';
  await click('[data-view=settings]');
  await until(() => ev(panel, () => !document.querySelector('#settings').hidden), 'Settings opened');
  await select('#readingSample','https://reader.example/series/paper-moon/chapter-12.5','input');
  await click('#previewReadingSource');
  assert.match(await text('#readingSampleResult'),/Paper Moon.*Chapter 12.5/);
  await click('#saveReadingSource');
  await until(async () => (await text('#status')).includes('saved locally'),'Confirm sample extraction');
  await select('#buddyUrl','https://mangabuddy.com.evil.invalid/manga/paper-moon/chapter-8','input');
  await click('#previewBuddy');
  await until(async () => (await text('#status')).includes('exact HTTPS host'),'MangaBuddy lookalike refused');
  await select('#buddyUrl','https://mangabuddy.com/manga/paper-moon/chapter-8?fixture=private','input');
  await click('#previewBuddy');
  assert.match(await text('#buddyResult'),/^https:\/\/mangak.io\/manga\/paper-moon\/chapter-8 · URL preview only/);
  assert.ok(!(await text('#buddyResult')).includes('fixture='));
  checks.readingSetup = {threeDestinations:true,sampleConfirmed:true,lookalikeRefused:true,rewritePreviewOnly:true};
  await select('#ruleHost','127.0.0.1','input');
  await select('#rulePath','^/read/([^/]+)/([^/]+)$','input');
  await select('#ruleEnd','#end','input');
  await click('#saveRule');
  await until(async () => (await text('#enabledRules')).includes('127.0.0.1'), 'Reader source registered');
  const urls = {
    reading:loopback+'/read/paper-moon/8.5',
    first:'http://f95zone.to/threads/cobalt.5411/',
    duplicate:'http://f95zone.to/threads/cobalt-edited.5411/page-2',
    listing:'http://f95zone.to/sam/latest_alpha/',
    pinnedStack:'http://f95zone.to/threads/keep.5412/',
    custom:'http://f95zone.to/threads/custom.5413/',
    control:'http://f95zone.to/threads/control.5414/',
  };
  const fixture = await ev(panel, async urls => {
    const window = await chrome.windows.getCurrent();
    const ids = {};
    for (const [key,url] of Object.entries(urls)) ids[key] = (await chrome.tabs.create({url,windowId:window.id,active:false})).id;
    return {ids, windowId:window.id};
  }, urls);
  const {ids, windowId} = fixture;
  await until(() => ev(panel, async ids => (await chrome.tabs.query({})).filter(tab =>
    Object.values(ids).includes(tab.id) && tab.url && !tab.pendingUrl && tab.title?.startsWith('Fixture')).length >= 6,
  ids), 'Only synthetic fixture tabs ready');
  const groups = await ev(panel, async ({ids, windowId,helperUrl}) => {
    const result = {};
    const helper = await chrome.tabs.create({windowId,url:helperUrl,active:false});
    for (const [name, tabIds] of Object.entries({
      'Backlog':[ids.first,ids.duplicate],'Latest Games':[ids.listing,ids.pinnedStack],'Reading':[ids.reading,helper.id],
    })) {
      const id = await chrome.tabs.group({tabIds,createProperties:{windowId}});
      await chrome.tabGroups.update(id,{title:name,color:'cyan'});
      result[name] = id;
    }
    return result;
  }, {...fixture,helperUrl:loopback+'/helper'});
  const grouping = await call('inspect');
  assert.equal(grouping.tabs.find(tab => tab.tabId === ids.reading).groupId,groups.Reading,JSON.stringify({
    expected:groups, groups:grouping.groups, tabs:grouping.tabs.map(tab => [tab.title,tab.groupId,tab.index]),
  }));

  stage = 'archive entry points';
  await click('[data-view=imports]');
  const eligible = await takeCapture('#captureGames');
  assert.deepEqual(new Set(eligible.tabs.map(tab => tab.tabId)), new Set([ids.first,ids.duplicate,ids.custom,ids.control]));
  await assert.rejects(call('restore',{id:eligible.id}),/Verify the session JSON/);
  await ev(panel, () => { document.querySelector('#loadCaptureTabs').closest('details').open = true; });
  await click('#loadCaptureTabs');
  await until(() => ev(panel, () => document.querySelector('#captureTabs').options.length >= 7), 'Capture chooser');
  await ev(panel, id => { document.querySelector('#captureTabs').value = String(id); }, ids.duplicate);
  const changedUrl = urls.duplicate + '?fixture=stale#exact';
  await ev(panel, ({id,url}) => chrome.tabs.update(id,{url}),{id:ids.duplicate,url:changedUrl});
  await until(() => ev(panel,async id => (await chrome.tabs.get(id)).url.endsWith('#exact'),ids.duplicate),'Changed fixture selection');
  await click('#captureSelected');
  await until(async () => (await text('#status')).includes('Selected tabs changed'), 'Stale selected capture refused');
  await click('#loadCaptureTabs');
  await until(() => ev(panel, () => document.querySelector('#captureTabs').selectedOptions.length === 0), 'Updated capture options');
  await ev(panel, ids => [...document.querySelector('#captureTabs').options].forEach(item => { item.selected = ids.includes(Number(item.value)); }), Object.values(ids));
  const selected = await takeCapture('#captureSelected');
  assert.equal(selected.tabs.length, 7);
  assert.equal(selected.groups.find(group => group.title === 'Latest Games').color, 'cyan');
  await upload('#archiveFile', selected, 'archive.json');
  await until(() => panel.evaluate("!document.querySelector('#queueGames').hidden"), 'Verified mixed archive');
  await click('#apply');
  await until(async () => (await rows('entries')).length === 1, 'Library review excludes games');
  await click('#queueGames');
  await until(async () => (await rows('entries')).length === 5, 'Explicit game review queue');
  let entries = await rows('entries');
  const cobalt = entries.find(entry => entry.identities.includes('game:f95:5411'));
  assert.equal(cobalt.references.length, 2);
  assert.equal(cobalt.following, undefined);
  assert.equal(cobalt.gameReview, undefined);
  assert.equal((await rows('archives')).find(record => record.id === selected.id).archive.tabs.length, 7);
  checks.capture = {selectedOccurrences:7, eligibleGameOccurrences:4, exactDuplicateOccurrences:2, readingTitles:1, gameTitles:4};

  stage = 'inbox and exact evidence';
  await click('[data-view=gameInbox]');
  await until(async () => (await text('#gameRows')).includes('Unknown'), 'No evidence means unknown');
  await upload('#gameEvidence',{format:'omnilist.game-evidence',version:1,records:[{
    source:{provider:'F95',externalId:'5411'},desktop:{installed:true,version:'2.0',channel:'stable'},
    catalog:{latestVersion:'2.1',channel:'stable'},
  }]},'game-evidence.json');
  await until(async () => (await text('#gameRows')).includes('Installed version 2.0'), 'Exact source evidence rendered');
  await select('#gameFilter','');
  await until(() => panel.evaluate("document.querySelectorAll('#gameRows article').length === 4"), 'All inbox records');
  const gameChanges = {'5411':'seen','5412':'followed','5413':'dismissed','5414':'seen'};
  const pending = await call('cleanup-preview',{id:selected.id,scope:{}});
  assert.ok(!pending.tabs.some(tab => Object.values(ids).slice(1).includes(tab.tabId)));
  for (const [threadId,state] of Object.entries(gameChanges)) {
    const item = entries.find(entry => entry.identities.includes('game:f95:' + threadId));
    await select('#gameRows select[aria-label=' + JSON.stringify('Review state for ' + item.title) + ']',state);
    await until(async () => (await rows('entries')).find(entry => entry.id === item.id)?.gameReview === state, 'Review state persisted');
  }
  await click('[data-view=settings]');
  await until(() => ev(panel, () => !document.querySelector('#settings').hidden), 'Settings opened for v1 export');
  const discoveries = await takeCapture('#games');
  assert.equal(discoveries.format,'omnilist.game-discovery');
  assert.equal(discoveries.version,1);
  assert.ok(discoveries.records.every(record => Object.keys(record).sort().join(',') === 'aliases,discoveredAt,id,sources,title'));
  assert.ok(!JSON.stringify(discoveries).includes('://'));
  checks.inbox = {states:['pending','seen','followed','dismissed'], pendingExcluded:true, defaultUnknown:true, updateFromExactEvidence:true, discoveryV1Unchanged:true};

  stage = 'closure guard';
  await click('[data-view=imports]');
  await until(async () => (await text('#archives')).includes('JSON verified'), 'Verified archive visible for cleanup');
  await ev(panel, () => [...document.querySelectorAll('#archives button')].find(button => button.textContent === 'Cleanup preview').click());
  await until(() => panel.evaluate("document.querySelector('#cleanup').open"), 'Cleanup dialog opened');
  await select('#cleanupScope','all');
  await click('#previewCleanup');
  await until(() => panel.evaluate("document.querySelector('#closeList details summary')?.textContent === '6 kept open'"), 'Preview shows game and protected tabs held');
  await click('#cancelCleanup');
  await click('[data-view=settings]');
  await until(() => ev(panel, () => !document.querySelector('#settings').hidden), 'Settings opened for keep-open changes');
  const preview = await call('cleanup-preview',{id:selected.id,scope:{windowId}});
  assert.deepEqual(preview.tabs.map(tab => tab.tabId),[ids.reading]);
  assert.ok(preview.keptOpen.some(tab => tab.tabId === ids.pinnedStack));
  assert.ok(preview.keptOpen.some(tab => tab.tabId === ids.listing));
  await ev(panel, groupId => chrome.tabGroups.update(groupId, {title:'Latest Games – parked'}), groups.Backlog);
  await select('#protectUrls',urls.custom,'input');
  await click('#saveProtection');
  await until(async () => (await text('#status')).includes('Keep-open rules saved'), 'Custom rule persisted');
  const secondPreview = await call('cleanup-preview',{id:selected.id,scope:{groupId:groups.Backlog}});
  assert.equal(secondPreview.tabs.length,0);
  assert.equal(secondPreview.keptOpen.length,2);
  const token = await call('cleanup-preview',{id:selected.id,scope:{}});
  await ev(panel, ({id,url}) => chrome.tabs.update(id,{url}),{id:ids.reading,url:urls.reading+'?stale=1'});
  await until(() => ev(panel,async id => (await chrome.tabs.get(id)).url.endsWith('?stale=1'),ids.reading),'Stale read tab URL committed');
  await assert.rejects(call('cleanup-close',{token:token.token}),/Tab closing is disabled/);
  assert.equal((await call('cleanup-preview',{id:selected.id,scope:{}})).tabs.length,0);
  await ev(panel, ({id,url}) => chrome.tabs.update(id,{url}),{id:ids.reading,url:urls.reading});
  await until(() => ev(panel,async ({id,url}) => {
    const tab = await chrome.tabs.get(id);
    return tab.url === url && !tab.pendingUrl;
  },{id:ids.reading,url:urls.reading}),'Original reading fixture restored');
  assert.equal(await ev(panel, async ids => (await chrome.tabs.query({})).filter(tab => Object.values(ids).includes(tab.id)).length,ids),7);
  await ev(panel, groupId => chrome.tabGroups.update(groupId,{title:'Backlog'}),groups.Backlog);
  const beforeFault = await call('cleanup-preview',{id:selected.id,scope:{groupId:groups.Reading}});
  assert.deepEqual(beforeFault.tabs.map(tab => tab.tabId),[ids.reading]);
  await ev(panel, () => chrome.storage.session.remove('headlessRemovalRequest'));
  const liveWorker = await attach(target => target.url === extensionUrl('worker.js'), 'Worker for stack API fault injection');
  await liveWorker.evaluate("globalThis.queryFixtureGroups = chrome.tabGroups.query; chrome.tabGroups.query = async () => { throw new Error('Synthetic metadata outage'); }; true");
  try {
    await assert.rejects(call('cleanup-close',{token:beforeFault.token}),/Tab closing is disabled/);
    const transport = await ev(panel, () => chrome.storage.session.get('headlessRemovalRequest'));
    assert.equal(transport.headlessRemovalRequest,undefined);
    const uncertain = await call('cleanup-preview',{id:selected.id,scope:{groupId:groups.Reading}});
    assert.equal(uncertain.tabs.length,0);
    assert.equal(uncertain.keptOpen.length,1);
    assert.ok(uncertain.keptOpen.every(tab => /stack name could not be verified/.test(tab.reason)));
  } finally {
    await liveWorker.evaluate("chrome.tabGroups.query = globalThis.queryFixtureGroups; delete globalThis.queryFixtureGroups;");
    liveWorker.close();
  }
  checks.cleanup = {gameTabsHeld:true,staleSelectionRejected:true,staleTabExcludedFromPreview:true,
    missingStackMetadataFailsClosedAtPreview:true,cleanupExecutionDisabled:true, tabsRemoved:0};

  stage = 'current scoped backlog UI';
  await click('[data-view=gameInbox]');
  await click('#previewCurrentBacklog');
  await until(() => panel.evaluate("!document.querySelector('#backlogResult').hidden"), 'Live current-window preview');
  await select('#backlogStack',String(groups.Backlog));
  await click('#runBacklog');
  await until(async () => (await text('#backlogSummary')).startsWith('2 scoped tab occurrences'), 'Live selected-stack preview');
  const liveArchive = await takeCapture('#exportBacklogArchive');
  assert.equal(liveArchive.windows.length,1);
  assert.equal(liveArchive.groups[0].title,'Backlog');
  assert.equal(liveArchive.source.previewOnly,true);
  assert.equal(liveArchive.source.session,undefined);
  assert.equal(resolverRequests.length,0);

  stage = '1300-tab scoped archive preview';
  await upload('#backlogFile',largeArchive(),'large-archive.json');
  await until(() => panel.evaluate("document.querySelector('#backlogWindow').options.length === 3"), 'Archive window chooser');
  assert.equal(await panel.evaluate("document.querySelector('#backlogResult').hidden"),true);
  await select('#backlogWindow','88');
  const start = performance.now();
  await click('#runBacklog');
  await until(async () => (await text('#backlogSummary')).includes('550 unique projects'), 'Large selected-window preview');
  const previewMs = Math.round(performance.now() - start);
  assert.match(await text('#backlogSummary'),/1300 scoped tab occurrences.*1100 recognized.*550 duplicates.*200 omitted/);
  assert.match(await text('#backlogBreakdown'),/300 F95, 250 itch.io/);
  const omissionRows = await panel.evaluate("[...document.querySelectorAll('#backlogOmissions li')].map(item=>item.textContent)");
  assert.deepEqual(omissionRows,['Keep-open rules · 50','Pending navigation · 20','Missing or unsupported URL · 20',
    'F95 listing or non-thread · 30','itch.io non-project page · 40','Other sites · 40']);
  assert.equal(await panel.evaluate("document.querySelectorAll('#backlogRows article').length"),40);
  await upload('#backlogCatalog',{items:[{key:'game:f95:7000',state:'exact',omniListId:'fixture-catalog-id'},
    {key:'game:itch:creator-0/project-0',state:'candidates',candidates:[{omniListId:'fixture-candidate'}]}]},'cached-catalog.json');
  await until(async () => (await text('#backlogRows')).includes('Exact catalog match'), 'Cached catalog match rendered');
  assert.match(await text('#backlogRows'),/Account evidence unknown/);
  const mixed = await takeCapture('#exportBacklogMixed');
  assert.equal(mixed.records.length,550);
  assert.equal(mixed.records.filter(record => record.sources[0].provider === 'ITCHIO').length,250);
  assert.ok(!JSON.stringify(mixed).includes('://'));
  const compatible = await takeCapture('#exportBacklogF95');
  assert.equal(compatible.records.length,300);
  assert.deepEqual(compatible.records, mixed.records.filter(record => record.sources[0].provider === 'F95'));
  const archive = await takeCapture('#exportBacklogArchive');
  assert.equal(archive.tabs.length,1300);
  assert.ok(archive.tabs.every(tab => tab.windowId === 88));
  assert.equal((await rows('entries')).length,5);
  assert.equal(resolverRequests.length,0);
  const synthetic = await ev(panel, async origin => (await import(chrome.runtime.getURL('core/catalog-resolve.js')))
    .resolveCatalogItem(origin,'game:itch:creator-0/project-0'),loopback);
  assert.equal(synthetic.state,'unmatched');
  assert.deepEqual(resolverRequests,[{items:[{key:'game:itch:creator-0/project-0',provider:'ITCHIO',providerId:'creator-0/project-0'}]}]);
  await select('#backlogStack','2');
  await click('#runBacklog');
  await until(async () => (await text('#backlogSummary')).startsWith('500 scoped tab occurrences'), 'Archived selected-stack preview');
  checks.backlog = {synthetic:true, archiveWindowTabs:1300, recognized:1100, unique:550, duplicates:550, omitted:200,
    f95:300, itch:250, previewMs, mountedRows:40, liveScopes:['window','stack'], archiveScopes:['window','stack'],
    omissions:{keepOpen:50,pending:20,missingUrl:20,f95NonThread:30,itchNonProject:40,other:40},
    previewRequests:0, catalogFixtureRequests:1, localOccurrencesPreserved:true};

  stage = 'manga resume and automatic progress';
  await click('[data-view=library]');
  await select('#search','Paper Moon','input');
  await until(() => panel.evaluate("document.querySelector('.series .label')?.textContent === 'Paper Moon'"), 'Manga remains in library');
  await click('.series .label');
  await until(() => ev(panel, async id => (await chrome.tabs.get(id)).active, ids.reading), 'Resume activated the manga tab in headless browser');
  const reader = await attach(target => target.url === urls.reading,'Manga fixture document');
  await reader.send('Emulation.setFocusEmulationEnabled',{enabled:true});
  await until(() => reader.evaluate("document.hasFocus() && document.visibilityState === 'visible'"),'Headless document focus emulation');
  await reader.evaluate("dispatchEvent(new FocusEvent('focus'))");
  await until(async () => (await rows('entries')).some(entry => entry.kind === 'reading' && entry.progress.current === '8.5'), 'Automatic chapter detection');
  await reader.evaluate("window.scrollTo(0,document.body.scrollHeight)");
  await until(async () => (await rows('entries')).some(entry => entry.kind === 'reading' && entry.progress.completed === '8.5'), 'Automatic chapter completion');
  reader.close();
  checks.manga = {resume:true, automaticCurrent:true, automaticCompletion:true, fractionalChapterPreserved:true};
  stage = 'new to library comparison and exact restoration';
  await click('[data-view=gameInbox]');
  const keys = ['game:f95:5411','game:itch:studio/harbor','game:f95:5412','game:f95:5413','game:f95:5414','game:itch:studio/harbor-two'];
  const canonical = ['a','a','b','c','d','d'].map(letter => letter.repeat(24));
  await upload('#gameEvidence',{format:'omnilist.game-evidence',version:1,records:[
    {source:{provider:'F95',externalId:'5412'},desktop:{installed:true}},
    {source:{provider:'F95',externalId:'5413'},desktop:{installed:false,saveOnly:true}},
    {source:{provider:'F95',externalId:'5414'},desktop:{installed:false,saveOnly:false}},
    {source:{provider:'ITCHIO',externalId:'studio/harbor-two'},desktop:{installed:false,saveOnly:false}},
  ]},'desktop-coverage.json');
  await until(async () => (await text('#status')).includes('evidence records imported'), 'Desktop evidence ready');
  await upload('#backlogCatalog',{items:keys.map((key,i)=>({key,state:'exact',omniListId:canonical[i]}))},'library-catalog.json');
  await until(async () => (await text('#status')).includes('6 cached catalog'), 'Catalog fixture ready');
  const media = {id:canonical[0],kind:'GAME',externalRefs:[{provider:'F95',domain:'GAME',externalId:'5411'}]};
  await upload('#backlogLibrary',{format:'omnilist-companion',version:1,exportedAt:selected.capturedAt,
    identities:[media],tracking:[{type:'tracking',deleted:false,value:{media}}]},'website-library.json');
  await until(async () => (await text('#status')).includes('snapshot loaded'), 'Website snapshot ready');
  const small = {...selected,id:'new-to-library-fixture',windows:[{id:88}],groups:[],
    tabs:['http://f95zone.to/threads/harbor.5411/','http://studio.itch.io/harbor','http://f95zone.to/threads/installed.5412/',
      'http://f95zone.to/threads/saved.5413/','http://f95zone.to/threads/harbor.5414/','http://studio.itch.io/harbor-two',
      'http://f95zone.to/threads/harbor.5415/','http://f95zone.to/sam/latest_alpha/'].map((url,index) =>
      ({id:String(index),windowId:88,groupId:-1,index,url,title:'Synthetic observation '+index}))};
  await upload('#backlogFile',small,'small-comparison.json');
  await until(async () => (await text('#backlogLibrarySummary')).includes('1 new to library'), 'Comparison from actual inbox entry point');
  await select('#backlogRowsMode','comparison');
  const comparisons = await text('#backlogRows');
  for (const status of ['Already tracked','2 provider identities','Installed','Save-only','New to library','Needs review']) assert.ok(comparisons.includes(status));
  await select('#backlogRowsMode','new');
  assert.equal(await panel.evaluate("document.querySelectorAll('#backlogRows article').length"),1);
  assert.ok(await panel.evaluate("document.querySelector('#exportNewLibrary').disabled"));
  const backupScope = await takeCapture('#exportBacklogArchive');
  await upload('#backlogConfirmArchive',{...backupScope,tabs:backupScope.tabs.slice(1)},'truncated.json');
  await until(async () => (await text('#status')).includes('exact preview'), 'Truncated scoped archive rejected');
  await upload('#backlogConfirmArchive',backupScope,'confirmed-scope.json');
  await until(async () => (await text('#backlogLibrarySummary')).includes('JSON confirmed'), 'Matching archive confirmed');
  await assert.rejects(call('cleanup-preview',{id:backupScope.id,scope:{}}),/Cleanup requires a verified and ingested capture/);
  const queue = await takeCapture('#exportNewLibrary');
  assert.deepEqual(queue.records.map(record => record.sources[0]),
    [{provider:'F95',externalId:'5414'},{provider:'ITCHIO',externalId:'studio/harbor-two'}]);
  assert.ok(!JSON.stringify(queue).includes('://'));
  await upload('#gameEvidence',{format:'omnilist.game-evidence',version:1,records:[
    {source:{provider:'ITCHIO',externalId:'studio/harbor-two'},desktop:{installed:true}},
  ]},'updated-desktop-evidence.json');
  await until(async () => (await text('#backlogLibrarySummary')).includes('0 new to library'), 'Updated Desktop inventory removes the candidate');
  assert.ok(await panel.evaluate("document.querySelector('#exportNewLibrary').disabled"));
  await click('#runBacklog');
  await until(async () => (await text('#backlogLibrarySummary')).includes('JSON awaits confirmation'), 'Scope refresh requires confirmation again');
  await click('[data-view=imports]');
  await until(() => ev(panel, () => [...document.querySelectorAll('#archives article')].some(card =>
    card.querySelector('strong').textContent.startsWith('8 tabs') && card.textContent.includes('JSON verified'))),
  'Confirmed scoped copy visible in Archives');
  await ev(panel, () => {
    window.confirm = () => true;
    window.syntheticDownload = null;
    const archived = [...document.querySelectorAll('#archives article')];
    const scoped = archived.find(card => card.querySelector('strong').textContent.startsWith('8 tabs'));
    if (scoped.textContent.includes('Cleanup preview')) throw new Error('Scoped backup exposes a cleanup action.');
    const original = archived.find(card => card.querySelector('strong').textContent.startsWith('7 tabs'));
    [...original.querySelectorAll('button')].find(button => button.textContent === 'Restore in new windows').click();
  });
  const restored = await until(() => ev(panel, () => window.syntheticDownload),'Archive restore receipt');
  const duplicated = restored.tabs.find(tab => tab.id === String(ids.duplicate));
  assert.equal(duplicated.state,'restored');
  assert.equal(selected.tabs.find(tab => tab.id === duplicated.id).url,changedUrl);
  assert.equal(restored.tabs.length,selected.tabs.length);
  assert.ok(restored.tabs.every(tab => tab.state === 'restored'));
  const expectedUrls = restored.tabs.map(tab => [tab.tabId,selected.tabs.find(original => original.id === tab.id).url]);
  await until(() => ev(panel,async expected => {
    const actual = new Map((await chrome.tabs.query({})).map(tab => [tab.id,tab.url]));
    return expected.every(([id,url]) => actual.get(id) === url);
  },expectedUrls),'Every restored URL matched, including query and fragment');
  checks.libraryPreview = {newQueueCount:1,mixedNewQueueExportRecords:queue.records.length,trackedVariantPairGrouped:true,
    sameTitleSequelSeparate:true,saveOnlyHeld:true,unresolvedHeld:true,truncatedArchiveRejected:true,scopedArchiveConfirmed:true,
    updatedDesktopEvidenceRechecked:true,refreshedScopeRequiresConfirmation:true,confirmedScopeCannotAuthorizeClosure:true,
    exactUrlsRestored:expectedUrls.length};
  console.log(JSON.stringify(checks,null,2));
} catch (error) {
  checks.failedStage = stage;
  throw error;
} finally {
  await mkdir('artifacts',{recursive:true});
  await writeFile('artifacts/headless-milestone-results.json', JSON.stringify(checks,null,2) + '\n');
  panel?.close();
  const exit = new Promise(resolve => child.once('exit', resolve));
  if (root) {
    await Promise.race([root.send('Browser.close').catch(() => {}), sleep(1500)]);
    root.close();
  }
  if (child.exitCode === null && !await Promise.race([exit.then(() => true),sleep(5000).then(() => false)])) child.kill();
  server.close();
}
