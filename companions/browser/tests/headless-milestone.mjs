import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {cp, mkdir, mkdtemp, readFile, readdir, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {connectTarget} from './devtools.mjs';
import {prepareDownloadDirectory,setDownloadPolicy} from './vivaldi-downloads.mjs';
import {largeArchive} from './backlog-fixture.mjs';
import {importedArchive} from '../extension/core/archive.js';

const directory = await mkdtemp(path.join(tmpdir(), 'omnilist-milestone-'));
const profile = path.join(directory, 'profile');
const downloads = await prepareDownloadDirectory(profile);
const unpacked = path.join(directory, 'extension');
await cp('extension', unpacked, {recursive:true});
const load = file => readFile(path.join(unpacked, file), 'utf8');
const save = (file, value) => writeFile(path.join(unpacked,file), value);
const manifest = JSON.parse(await load('manifest.json'));
const probe = process.argv.find(value => value.startsWith('--reader-optional='))?.split('=')[1];
const sourceOnly = process.argv.includes('--source-scan');
const duplicateCleanup = process.argv.includes('--close-game-duplicates');
const readerNext = process.argv.includes('--reader-next');
assert.ok(!probe || ['https','http'].includes(probe));
const sampleUrl = 'https://mangak.io/manga/fixture-sky-archer/chapter-42.5';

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
const fixturePageTitle = url => url.pathname.includes('latest') ? 'Latest Games fixture' :
  'Fixture ' + url.pathname.split('/').filter(Boolean).at(0);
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
  if (duplicateCleanup&&url.pathname==='/api/companion/v1/sync') {
    const changes=['550001','550002'].map((externalId,i)=>({type:'tracking',revision:1,id:String(i+1).repeat(24),
      value:{media:{kind:'GAME',id:String(i+3).repeat(24),title:'Synthetic game',
        externalRefs:[{provider:'F95',externalId}]},status:'planning'}}));
    response.writeHead(200,{'Content-Type':'application/json'});
    return response.end(JSON.stringify({changes:!Number(url.searchParams.get('after'))?changes:[],cursor:2,hasMore:false}));
  }
  const name = fixturePageTitle(url);
  const next = url.pathname==='/read/next-fixture/chapter-34'?
    '<a rel="next" href="/read/next-fixture/chapter-34.5">Next decimal chapter</a>':'';
  response.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
  response.end('<!doctype html><meta charset="utf-8"><title>' + name + '</title><main style="height:2300px">Synthetic page</main>'+next+'<footer id="end">End of chapter</footer>');
});
server.on('connect', (_request,socket) => socket.destroy());
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const loopback = 'http://127.0.0.1:' + server.address().port;
if (!probe && !sourceOnly) await save('manifest.json', JSON.stringify({...manifest, host_permissions:[
  ...manifest.host_permissions, 'https://mangak.io/*', loopback+'/*','https://www.legacy.example/*',
]}));
if (duplicateCleanup) await save('core/website.js','export const WEBSITE_ORIGIN='+JSON.stringify(loopback)+';');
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
const preference = () => ev(panel, async () => (await import(chrome.runtime.getURL('core/db.js'))).get('settings','preferences'));
const readerMatches = () => ev(panel, async () => (await chrome.scripting.getRegisteredContentScripts({ids:['reader']}))[0]?.matches ?? []);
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
  await setDownloadPolicy(root);
  checks.downloadPolicy = 'deny';
  const worker = await until(async () => (await targets()).find(target => target.type === 'service_worker' && target.url.endsWith('/worker.js')), 'Unpacked MV3 worker');
  const extensionUrl = name => new URL(name,worker.url).href;
  const panelTarget = await until(async () => (await targets()).find(target => target.type === 'page' && target.url === 'about:blank'),
    'Synthetic initial tab');
  panel = await connectTarget(panelTarget.webSocketDebuggerUrl);
  await panel.send('Page.navigate',{url:extensionUrl('panel.html')});
  await until(() => panel.evaluate("document.querySelector('#recordCount')?.textContent === '0 titles'"), 'Library startup');
  await ev(panel, () => {
    chrome.downloads.download = async ({url}) => { window.syntheticDownload = await (await fetch(url)).json(); return 1; };
  });
  checks.headless = true;
  assert.deepEqual(await ev(panel,() => [...document.querySelectorAll('nav button')].map(button => button.textContent.trim())),
    ['Library','Conflicts','F95 Tabs','Settings']);

  if (readerNext) {
    stage='captured navigation through a licensed-style synthetic reader';
    await click('nav [data-view=settings]');
    await ev(panel,()=>{
      document.querySelector('#ruleHost').closest('details').open=true;
      document.querySelector('#advancedTrack').checked=true;
    });
    await select('#ruleHost',loopback,'input');
    await select('#rulePath','^/read/([^/]+)/chapter-([^/]+)$','input');
    await click('#saveRule');
    await until(async()=>(await readerMatches()).includes(loopback+'/*'),'Reader registered for the exact test origin');
    const current=loopback+'/read/next-fixture/chapter-34';
    const next=loopback+'/read/next-fixture/chapter-34.5';
    const id=await ev(panel,async url=>(await chrome.tabs.create({url,active:false})).id,current);
    await until(()=>ev(panel,async id=>(await chrome.tabs.get(id)).status==='complete',id),'Current chapter loaded');
    await click('#scanSavedReaders');
    await until(async()=>/1 matched tabs/.test(await text('#sourceScanSummary')),'Capture selected the chapter');
    await click('#addSourceScan');
    await until(async()=>(await rows('entries')).length===1,'Reader title saved locally');
    await ev(panel,id=>chrome.tabs.update(id,{active:true}),id);
    await until(async()=>(await rows('entries'))[0].progress.next?.url===next,'Active observation verified the decimal destination');
    await ev(panel,async()=>{const tab=await chrome.tabs.getCurrent();await chrome.tabs.update(tab.id,{active:true});});
    await click('nav [data-view=library]');
    await select('#search','Next Fixture','input');
    await until(()=>ev(panel,()=>Boolean(document.querySelector('[aria-label="Details for Next Fixture"]'))),'Library title row');
    await click('[aria-label="Details for Next Fixture"]');
    await until(()=>ev(panel,()=>[...document.querySelectorAll('#entryDetails button')].some(button=>button.textContent==='Next chapter')),
      'Separate Next action');
    const press=label=>ev(panel,label=>[...document.querySelectorAll('#entryDetails button')]
      .find(button=>button.textContent===label).click(),label);
    await press('Resume');
    await until(()=>ev(panel,async id=>(await chrome.tabs.get(id)).active,id),'Resume kept the exact chapter');
    assert.equal(await ev(panel,async id=>(await chrome.tabs.get(id)).url,id),current);
    await ev(panel,async()=>{const tab=await chrome.tabs.getCurrent();await chrome.tabs.update(tab.id,{active:true});});
    await press('Next chapter');
    await until(()=>ev(panel,async url=>(await chrome.tabs.query({active:true})).some(tab=>tab.url===url),next),'Next opened the verified decimal chapter');
    await until(async()=>(await rows('entries'))[0].progress.current==='34.5','Next chapter observed without completion');
    const [{progress}]=await rows('entries');
    assert.equal(progress.resumeUrl,next);
    assert.equal(progress.completed,undefined);
    checks.readerNavigation={exactResume:true,nextDecimal:true,completionInferred:false,site:loopback};
  } else if (duplicateCleanup) {
    stage='duplicate cleanup through verified archive';
    await ev(panel,origin=>chrome.storage.session.set({account:{auth:'device',origin,userId:'test',name:'Test',
      token:'fixture-only',expiresAt:Date.now()+3600000}}),loopback);
    const urls=['http://f95zone.to/threads/representative.550001/','http://f95zone.to/threads/extra.550001/',
      'http://f95zone.to/threads/other.550002/','http://f95zone.to/threads/extra.550002/',
      'http://f95zone.to/latest-updates/','http://f95zone.to/threads/unknown.550004/','http://f95zone.to/threads/extra.550004/'];
    const ids=await ev(panel,async urls=>{
      const tabs=[];
      for (const url of urls) tabs.push(await chrome.tabs.create({url,active:false}));
      await chrome.tabs.update(tabs[0].id,{pinned:true});
      try {
        const group=await chrome.tabs.group({tabIds:[tabs[5].id,tabs[6].id]});
        await chrome.tabGroups.update(group,{title:'Synthetic stack',color:'blue'});
      } catch { /* Vivaldi builds differ in native stack support. */ }
      return tabs.map(tab=>tab.id);
    },urls);
    await until(()=>ev(panel,async({ids,urls})=>(await Promise.all(ids.map(id=>chrome.tabs.get(id))))
      .every((tab,i)=>tab.url===urls[i]&&!tab.pendingUrl&&tab.status==='complete'),{ids,urls}),'Synthetic game tabs ready');
    await click('nav [data-view=settings]');
    await click('#settings [data-view=imports]');
    const archive=await takeCapture('#capture');
    await upload('#archiveFile',archive,'duplicate-session.json');
    await until(()=>ev(panel,()=>[...document.querySelectorAll('#archives button')].some(button=>button.textContent==='Close duplicate game tabs')),
      'Recovery file verified');
    const open=()=>ev(panel,()=>[...document.querySelectorAll('#archives button')]
      .find(button=>button.textContent==='Close duplicate game tabs').click());
    await open();
    await until(()=>ev(panel,()=>document.querySelector('#cleanup').open),'Duplicate preview opened');
    await select('#cleanupScope','all');
    await click('#previewCleanup');
    await until(async()=>/2 duplicate tabs/.test(await text('#closeList')),'Two candidates and two representatives');
    await click('#cancelCleanup');
    assert.equal((await ev(panel,async ids=>(await chrome.tabs.query({})).filter(tab=>ids.includes(tab.id)).length,ids)),urls.length);
    await open();
    await until(()=>ev(panel,()=>document.querySelector('#cleanup').open),'Fresh duplicate preview opened');
    await select('#cleanupScope','all');
    await click('#previewCleanup');
    await until(async()=>/2 duplicate tabs/.test(await text('#closeList')),'Fresh duplicate preview checked');
    const other=await ev(panel,async ids=>{
      const {cleanupPreview}=await chrome.storage.session.get('cleanupPreview');
      const candidate=cleanupPreview.tabIds.find(id=>ids.includes(id));
      return {candidate,survivor:cleanupPreview.survivors[candidate]};
    },ids.slice(2,4));
    await ev(panel,id=>chrome.tabs.update(id,{url:'http://f95zone.to/threads/changed.550003/'}),other.survivor);
    await until(()=>ev(panel,async id=>(await chrome.tabs.get(id)).url.endsWith('.550003/'),other.survivor),'Representative navigated');
    await ev(panel,()=>{window.confirm=()=>true;window.syntheticDownload=null;});
    await click('#confirmCleanup');
    await until(()=>ev(panel,()=>[...document.querySelectorAll('#archives button')]
      .some(button=>button.textContent==='Save cleanup receipt')),
      'Durable duplicate close receipt control');
    await ev(panel,()=>[...document.querySelectorAll('#archives button')]
      .find(button=>button.textContent==='Save cleanup receipt').click());
    const receipt=await until(()=>ev(panel,()=>window.syntheticDownload),'Receipt export is user-triggered');
    const byTab=new Map(receipt.tabs.map(tab=>[tab.tabId,tab.state]));
    assert.equal(byTab.get(ids[1]),'closed',JSON.stringify(receipt.tabs.map(row=>[row.state,row.reason])));
    assert.equal(byTab.get(other.candidate),'skipped');
    const remaining=await ev(panel,async ids=>(await chrome.tabs.query({})).filter(tab=>ids.includes(tab.id)).map(tab=>tab.id),ids);
    assert.deepEqual(remaining.sort(),ids.filter(id=>id!==ids[1]).sort());
    assert.equal((await rows('receipts')).find(row=>row.id===receipt.id).tabs.length,2);
    await until(()=>ev(panel,()=>[...document.querySelectorAll('#archives button')].some(button=>button.textContent==='Save cleanup receipt')),
      'Cleanup receipt is accessible from Recovery');
    await ev(panel,()=>{
      window.syntheticDownload=null;
      [...document.querySelectorAll('#archives button')].find(button=>button.textContent==='Restore in new windows').click();
      document.querySelector('#restoreSession[open] #confirmRestore').click();
    });
    const recovery=await until(()=>ev(panel,()=>window.syntheticDownload),'Archive recovery receipt');
    assert.ok(recovery.tabs.some(tab=>tab.state==='restored'&&tab.id===archive.tabs.find(item=>item.tabId===ids[1]).id));
    const restored=recovery.tabs.find(row=>row.id===String(ids[1]));
    const saved=archive.tabs.find(tab=>tab.tabId===ids[1]);
    assert.ok(!JSON.stringify(archive).includes('fixture-only'));
    assert.notEqual(restored.windowId,saved.windowId);
    await until(()=>ev(panel,async ({restored,url})=>{
      const tab=await chrome.tabs.get(restored.tabId);
      return tab.url===url&&tab.windowId===restored.windowId;
    },{restored,url:saved.url}),'Closed sample reopened at the exact URL in a new window');
    const grouped=archive.tabs.find(tab=>tab.tabId===ids[5]);
    const stack=await ev(panel,async id=>{
      const tab=(await chrome.tabs.query({})).find(t=>t.id===id);
      if (tab.groupId>=0) {
        const group=await chrome.tabGroups.get(tab.groupId);
        return {title:group.title,color:group.color};
      }
      return null;
    },recovery.tabs.find(row=>row.id===grouped.id).tabId);
    if (grouped.groupId>=0&&recovery.groups.some(g=>g.oldId===grouped.groupId&&g.state==='restored')) {
      const original=archive.groups.find(group=>group.id===grouped.groupId);
      assert.deepEqual(stack,{title:original.title,color:original.color});
    }
    checks.duplicateCleanup={restoredWindow:true,exactReopen:true,stack,unverifiedHeld:true,cancelPreservedAll:true,closed:1,changedRepresentativeKept:true,pinnedSurvivorKept:true,
      latestUpdatesKept:true,verifiedArchive:true,recoveryReceiptAvailable:true,restoredOriginal:true};
  } else {
  stage = 'source setup';
  await click('[data-view=settings]');
  await until(() => ev(panel, () => !document.querySelector('#settings').hidden), 'Settings opened');
  await ev(panel, () => {
    const native = chrome.permissions.request;
    window.readerPermissionCalls = [];
    window.denyReadingPermission = false;
    chrome.permissions.request = async argument => {
      const entry = {argument,active:navigator.userActivation.isActive};
      window.readerPermissionCalls.push(entry);
      try {
        entry.result = window.denyReadingPermission ? false : await native.call(chrome.permissions,argument);
        return entry.result;
      } catch (error) {
        entry.error = error.message;
        throw error;
      }
    };
  });
  const configureAdvanced = async () => {
    await ev(panel,() => {
      document.querySelector('#ruleHost').closest('details').open = true;
      document.querySelector('#advancedTrack').checked = true;
    });
    await select('#ruleHost',loopback,'input');
    await select('#rulePath','^/read/([^/]+)/([^/]+)$','input');
    await select('#ruleEnd','#end','input');
  };
  const configureSample = async () => {
    await select('#readingSample',sampleUrl,'input');
    await click('#previewReadingSource');
    assert.match(await text('#readingSampleResult'),/Fixture Sky Archer.*Chapter 42\.5.*mangak\.io/);
    await ev(panel,() => { document.querySelector('#readingTrack').checked = true; });
  };
  async function checkPermission(button,origin) {
    // connectTarget evaluates the button click with Chromium's userGesture flag.
    // The request itself still goes through Vivaldi's real permissions API.
    await click('#'+button);
    const call = await until(() => ev(panel,() => window.readerPermissionCalls.at(-1)),'Reader permission call from UI');
    assert.deepEqual(call.argument,{origins:[origin+'/*']});
    assert.equal(call.active,true);
  }
  if (probe) {
    const sample = probe === 'https';
    const origin = sample ? 'https://mangak.io' : loopback;
    await (sample ? configureSample() : configureAdvanced());
    const before = await preference();
    assert.equal(await ev(panel,origin => chrome.permissions.contains({origins:[origin+'/*']}),origin),false);
    await checkPermission(sample ? 'saveReadingSource' : 'saveRule',origin);
    const outcome = await until(() => ev(panel,() => {
      const entry = window.readerPermissionCalls[0];
      return entry && ('result' in entry || entry.error) ? entry : null;
    }), 'Native permission reply',2600).catch(() => null);
    assert.equal(outcome?.error,undefined);
    assert.notEqual(outcome?.result,true,'Unattended native prompt must not grant permission');
    assert.deepEqual(await preference(),before);
    assert.deepEqual(await readerMatches(),[]);
    checks.readerOptionalProbe = {scheme:probe,nativeApi:true,chromiumUserActivation:true,requestAccepted:true,
      outcome:outcome ? 'denied' : 'awaiting consent in headless',trackingUnchanged:true};
  } else if (!sourceOnly) {
  await select('#readingSample','https://reader.example/series/paper-moon/chapter-12.5','input');
  await click('#previewReadingSource');
  assert.match(await text('#readingSampleResult'),/Paper Moon.*Chapter 12.5/);
  await click('#saveReadingSource');
  await until(async () => (await text('#status')).includes('saved locally'),'Confirm sample extraction');
  assert.match(await text('#sourceScanSummary'),/^reader\.example.*0 matched tabs/);
  checks.readingSetup = {threeDestinations:true,sampleConfirmed:true,hostnameDefault:true,zeroResultsShown:true};
  assert.deepEqual(await ev(panel,() => window.readerPermissionCalls),[]);
  await configureSample();
  const beforeSample = await preference();
  await ev(panel, () => { window.denyReadingPermission = true; });
  await checkPermission('saveReadingSource','https://mangak.io');
  await until(async () => (await text('#status')).includes('permission was declined'),'Decline on sample leaves a local-only option');
  assert.deepEqual(await preference(),beforeSample);
  await ev(panel, () => { window.denyReadingPermission = false; window.readerPermissionCalls = []; });
  await checkPermission('saveReadingSource','https://mangak.io');
  await until(async () => (await text('#status')).includes('Tracking applies on future page loads'),'MangaK HTTPS saved from sample');
  await configureAdvanced();
  const beforeAdvanced = await preference();
  await ev(panel, () => { window.denyReadingPermission = true; window.readerPermissionCalls = []; });
  await checkPermission('saveRule',loopback);
  await until(async () => (await text('#status')).includes('permission was declined'),'Advanced decline reported');
  assert.deepEqual(await preference(),beforeAdvanced);
  await ev(panel, () => { window.denyReadingPermission = false; window.readerPermissionCalls = []; });
  await checkPermission('saveRule',loopback);
  await until(async () => (await text('#enabledRules')).includes('127.0.0.1'), 'Reader source registered');
  await ev(panel,async () => {
    const {setPreference} = await import(chrome.runtime.getURL('settings.js'));
    await setPreference({trackHosts:['legacy.example']});
  });
  await call('reader-refresh');
  assert.deepEqual((await readerMatches()).sort(),[loopback+'/*','https://mangak.io/*','https://www.legacy.example/*'].sort());
  await ev(panel,() => {
    const target = [...document.querySelectorAll('#enabledRules .buttons')].find(row => row.querySelector('span')?.textContent === 'https://mangak.io');
    target.querySelector('button').click();
  });
  await until(async () => !(await readerMatches()).includes('https://mangak.io/*'),'MangaK rule disabled in dynamic registration');
  assert.equal(await ev(panel, async (url) => {
    const {describe} = await import(chrome.runtime.getURL('core/adapters.js'));
    const {get} = await import(chrome.runtime.getURL('core/db.js'));
    const config = await get('settings','preferences');
    return describe(url,null,config.rules)?.chapter;
  },sampleUrl),'42.5');
  assert.ok((await preference()).trackHosts.includes('legacy.example'));
  checks.readerPermissions = {chromiumUserActivation:true,nativeApiPregranted:true,httpsSample:true,httpAdvanced:true,
    bothDenialsLeaveSettingsUnchanged:true,authorizedLegacyScopeKept:true,onlyExactRegistrations:true,
    optOutUnregisteredAndManualRuleKept:true};
  stage = 'mixed fixture navigation';
  const urls = {
    reading:loopback+'/read/paper-moon/8.5',
    first:'http://f95zone.to/threads/cobalt.5411/',
    duplicate:'http://f95zone.to/threads/cobalt-edited.5411/page-2',
    listing:'http://f95zone.to/sam/latest_alpha/',
    pinnedStack:'http://f95zone.to/threads/keep.5412/',
    custom:'http://f95zone.to/threads/custom.5413/',
    control:'http://f95zone.to/threads/control.5414/',
  };
  const fixture = await ev(panel, async () => {
    const window = await chrome.windows.getCurrent();
    const [original] = await chrome.tabs.query({windowId:window.id,active:true});
    return {ids:{},windowId:window.id,activeTabId:original.id};
  });
  const {ids, windowId} = fixture;
  await root.send('Target.activateTarget',{targetId:panelTarget.id});
  for (const [name,url] of Object.entries(urls)) {
    const {targetId} = await root.send('Target.createTarget',{url:'about:blank'});
    const page = await attach(target => target.id === targetId,'Synthetic fixture target for ' + name);
    try {
      const navigation = await page.send('Page.navigate',{url});
      assert.ok(!navigation.errorText,'Synthetic fixture failed to navigate: ' + name);
      ids[name] = await until(() => ev(panel,async ({url,windowId,title}) => {
        const tabs = await chrome.tabs.query({windowId});
        return tabs.find(tab => tab.url === url && !tab.pendingUrl && tab.title === title)?.id;
      },{url,windowId,title:fixturePageTitle(new URL(url))}),'Synthetic navigation committed for ' + name);
    } finally {
      page.close();
    }
  }
  await until(() => ev(panel, async ids => (await chrome.tabs.query({})).filter(tab =>
    Object.values(ids).includes(tab.id) && tab.url && !tab.pendingUrl && tab.title?.startsWith('Fixture')).length >= 6,
  ids), 'Only synthetic fixture tabs ready').catch(async error => {
    checks.fixturePageStates = await ev(panel,async ids => Object.fromEntries(await Promise.all(
      Object.entries(ids).map(async ([name,id]) => {
        const tab = await chrome.tabs.get(id);
        return [name,{status:tab.status,scheme:tab.url?.split(':')[0],pending:Boolean(tab.pendingUrl),fixtureTitle:tab.title?.startsWith('Fixture')}];
      }))),ids);
    throw error;
  });
  await ev(panel,id => chrome.tabs.update(id,{active:true}),fixture.activeTabId);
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
  await reader.send('Page.bringToFront');
  // Restored headless Vivaldi tabs can otherwise have an empty viewport.
  await reader.send('Emulation.setDeviceMetricsOverride',{width:800,height:640,mobile:false,deviceScaleFactor:1});
  await reader.send('Emulation.setFocusEmulationEnabled',{enabled:true});
  await until(() => reader.evaluate("document.hasFocus() && document.visibilityState === 'visible' && innerHeight>0"),'Headless document focus emulation');
  const focusedAt=Date.now();
  await reader.evaluate("dispatchEvent(new FocusEvent('focus'))");
  await until(async () => (await rows('entries')).some(entry => entry.kind === 'reading' &&
    entry.progress.current === '8.5' && Date.parse(entry.progress.lastRead)>=focusedAt), 'Fresh active chapter observation');
  // Headless Vivaldi may never acknowledge a synthetic wheel command. Scroll
  // the fixture document and require its actual end marker and reader event.
  await reader.evaluate("scrollTo({top:document.scrollingElement.scrollHeight,behavior:'instant'})");
  await until(() => reader.evaluate("document.scrollingElement.scrollTop >= 180 && document.querySelector('#end').getBoundingClientRect().top < innerHeight && document.querySelector('#end').getBoundingClientRect().bottom > 0"),
    'Scroll moved through the fixture end marker');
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
    if ([...scoped.querySelectorAll('button')].some(button => button.textContent.startsWith('Close '))) {
      throw new Error('Scoped backup exposes a cleanup action.');
    }
    const original = archived.find(card => card.querySelector('strong').textContent.startsWith('7 tabs'));
    [...original.querySelectorAll('button')].find(button => button.textContent === 'Restore in new windows').click();
    document.querySelector('#restoreSession[open] #confirmRestore').click();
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

  }
  if (sourceOnly) {
  stage = 'local reading source and WEBTOON scan';
  async function playLocalPage(url,newWindow = false) {
    const {targetId} = await root.send('Target.createTarget',{url:'about:blank',newWindow});
    const page = await attach(target => target.id === targetId,'Local fixture tab');
    try {
      let played = false;
      let playbackError;
      page.on('Fetch.requestPaused',({requestId,request}) => {
        const method = request.url === url ? 'Fetch.fulfillRequest' : 'Fetch.failRequest';
        const params = request.url === url ? {requestId,responseCode:200,
          responseHeaders:[{name:'Content-Type',value:'text/html'}],
          body:Buffer.from('<title>Local reader fixture</title><main>Fixture only</main>').toString('base64')} :
          {requestId,errorReason:'BlockedByClient'};
        void page.send(method,params).then(() => { if (request.url === url) played = true; })
          .catch(error => { playbackError = error; });
      });
      await page.send('Fetch.enable',{patterns:[{urlPattern:'*'}]});
      await page.send('Page.navigate',{url});
      await until(async () => {
        if (playbackError) throw playbackError;
        return played && await page.evaluate("document.title === 'Local reader fixture'");
      },'Official or private URL played back locally');
    } finally { page.close(); }
  }
  const older = 'https://mangabuddy.com/manga/fixture-sky-archer/chapter-42.5?fixture=original';
  await playLocalPage(sampleUrl);
  await playLocalPage(older,true);
  await playLocalPage('https://mangabuddy.com.evil.invalid/manga/fixture-sky-archer/chapter-42.5');
  await click('[data-view=settings]');
  await configureSample();
  await ev(panel,() => { document.querySelector('#readingTrack').checked = false; });
  await select('#readingSourceName','My comic reader','input');
  await select('#readingOlderSample',older.replace('42.5','43'),'input');
  assert.match(await text('#readingSampleResult'),/exact same series and chapter/);
  await select('#readingOlderSample',older,'input');
  assert.match(await text('#readingSampleResult'),/Also match https:\/\/mangabuddy\.com$/);
  const requestCount = (await ev(panel,() => window.readerPermissionCalls)).length;
  const entryCount = (await rows('entries')).length;
  const outbox = await rows('outbox');
  await click('#saveReadingSource');
  await until(async () => (await text('#sourceScanSummary')).includes('2 matched tabs across 2 windows · 1 series · 1 selected'),
    'Private source saved then immediately scanned across windows');
  assert.match(await text('#sourceScanSummary'),/^My comic reader/);
  assert.match(await text('#sourceScanRows'),/Chapters 42\.5\s*2 tabs/);
  assert.equal((await rows('entries')).length,entryCount);
  assert.equal((await ev(panel,() => window.readerPermissionCalls)).length,requestCount);
  await click('#addSourceScan');
  await until(async () => (await rows('entries')).length === entryCount + 1,'Selected private series added locally');
  const savedReading = (await rows('entries')).find(entry => entry.title === 'Fixture Sky Archer');
  assert.deepEqual(new Set(savedReading.references.map(ref => ref.url)),new Set([sampleUrl,older]));
  assert.deepEqual(savedReading.progress,{});
  assert.equal(savedReading.resumeCandidate.url,sampleUrl);
  assert.deepEqual(await rows('outbox'),outbox);
  assert.match(await text('#sourceScanRows'),/Existing/);
  assert.match(await text('#sourceScanSummary'),/0 selected/);
  const sourceAction = label => ev(panel,label => {
    const row = [...document.querySelectorAll('#savedReadingSources > div')].find(row => row.textContent.includes('My comic reader'));
    [...row.querySelectorAll('button')].find(button => button.textContent === label).click();
  },label);
  await sourceAction('Edit source');
  await until(() => ev(panel,() => !document.querySelector('#cancelReadingEdit').hidden),'Saved source opened for editing');
  assert.equal(await ev(panel,() => document.querySelector('#advancedTrack').checked),false);
  await select('#ruleSource','My comic reader renamed','input');
  await click('#saveRule');
  await until(async () => (await text('#sourceScanSummary')).startsWith('My comic reader renamed'),'Rename saved and rescanned');
  assert.equal((await preference()).rules.find(rule => rule.source === 'My comic reader renamed').alias.origin,'https://mangabuddy.com');
  await ev(panel,() => { window.confirm = () => true; });
  await sourceAction('Delete source');
  await until(async () => (await text('#status')).includes('Source rule deleted'),'Private source deleted');
  assert.ok(!(await preference()).rules.some(rule => rule.source === 'My comic reader renamed'));
  assert.deepEqual((await rows('entries')).find(entry => entry.id === savedReading.id),savedReading);
  assert.equal((await ev(panel,() => window.readerPermissionCalls)).length,requestCount);
  checks.privateSourceScan = {scannedOnSave:true,matchedTabs:2,matchedWindows:2,uniqueChapters:1,
    savedOnlyAfterSelection:true,originalUrlsPreserved:true,lookalikeOmitted:true,noSitePermissionPrompt:true,noCloudWrites:true,
    editedAndDeletedWithoutLosingEntry:true};

  stage = 'official chapter discovery';
  const viz = 'https://www.viz.com/shonenjump/one-piece-chapter-1200/chapter/52339?action=read';
  const lore = 'https://www.webtoons.com/en/romance/lore-olympus/episode-1/viewer?episode_no=1&title_no=1320';
  const officialEntry = async identity => (await rows('entries')).find(entry => entry.identities.includes(identity));
  await playLocalPage('https://www.webtoons.com/en/romance/lore-olympus/list?title_no=1320');
  assert.equal(await officialEntry('reading:webtoon:1320'),undefined);
  await playLocalPage(lore,true);
  await until(() => officialEntry('reading:webtoon:1320'),'Open WEBTOON chapter created a local title without setup');
  await playLocalPage('https://www.webtoons.com/en/fantasy/tower-of-god/season-3-ep-235-season-3-finale/viewer?episode_no=653&title_no=95');
  await playLocalPage('https://www.viz.com/shonenjump/chapters/one-piece?locale=en');
  await playLocalPage(viz);
  await playLocalPage('https://mangaplus.shueisha.co.jp/viewer/1000486');
  await playLocalPage(lore.replace('episode_no=1&',''));
  const onePiece = await until(() => officialEntry('reading:viz:one-piece'),'Open VIZ chapter created a local title without setup');
  assert.deepEqual(onePiece.progress,{});
  const established = {...onePiece,progress:{current:'1200',completed:'1199',resumeUrl:viz},website:{completedChapter:'1198'}};
  await ev(panel,async entry => (await import(chrome.runtime.getURL('core/db.js'))).put('entries',entry),established);
  await playLocalPage('https://www.viz.com/shonenjump/one-piece-chapter-1199/chapter/52214?action=read');
  await playLocalPage(viz+'&fixture-repeat=1');
  await until(async () => (await officialEntry('reading:viz:one-piece'))?.references.length === 2,'Older chapter kept as a reference');
  const after = await officialEntry('reading:viz:one-piece');
  assert.deepEqual([after.progress,after.website,after.resumeCandidate],[established.progress,established.website,established.resumeCandidate]);
  assert.deepEqual(after.references.map(ref => ref.chapter),['1200','1199']);
  assert.deepEqual(await rows('outbox'),outbox);
  const beforeReload = (await rows('entries')).filter(entry => entry.identities.some(key => /reading:(webtoon|viz):/.test(key)));
  assert.equal(beforeReload.length,3);
  const tower = beforeReload.find(entry => entry.identities.includes('reading:webtoon:95'));
  await ev(panel,async id => (await import(chrome.runtime.getURL('core/db.js'))).transaction(['entries'],'readwrite',
    store => store('entries').delete(id)),tower.id);
  await panel.send('Page.reload');
  await until(async () => {
    await click('nav [data-view=settings]');
    return ev(panel,() => !document.querySelector('#settings').hidden);
  },'Settings handlers are ready after reopening the panel');
  assert.equal(await officialEntry('reading:webtoon:95'),undefined);
  await click('#scanOfficialReaders');
  const summary = await until(async () => {
    const value = await text('#sourceScanSummary');
    return value.includes('3 series') && value;
  }, 'Explicit scan found the already-open chapter using the same local tab metadata')
    .catch(async error => { throw new Error(error.message + ': ' + await text('#sourceScanSummary') + ' | ' + await text('#status')); });
  const observed = /([0-9]+) matched tabs across ([0-9]+) windows/.exec(summary);
  assert.ok(observed && Number(observed[1]) >= 6 && Number(observed[2]) >= 1);
  assert.equal((await rows('entries')).filter(entry => entry.identities.some(key => /reading:(webtoon|viz):/.test(key))).length,2);
  const towerChoice = '#sourceScanRows [aria-label="Select Tower Of God"]';
  if (!await ev(panel,selector => document.querySelector(selector)?.checked,towerChoice)) await click(towerChoice);
  await click('#addSourceScan');
  await until(() => officialEntry('reading:webtoon:95'),'Selected already-open chapter added to the local library');
  assert.match(await text('#sourceScanRows'),/Lore Olympus.*Chapters 1/);
  assert.match(await text('#sourceScanRows'),/Tower Of God.*Chapters 653/);
  assert.match(await text('#sourceScanRows'),/One Piece.*Chapters 1200, 1199/);
  assert.deepEqual(await ev(panel, () => Promise.all(['https://www.webtoons.com/*','https://www.viz.com/*']
    .map(origin => chrome.permissions.contains({origins:[origin]})))),[false,false]);
  checks.officialReadingScan = {officialUrlsPlayedLocally:true,matchedTabs:Number(observed[1]),series:3,
    providers:['WEBTOON','VIZ / Shonen Jump'],unsupportedViewerOmitted:true,needsNoHostGrant:true,
    activeChapterDiscovered:true,alreadyOpenAddedByExplicitScan:true,repeatDeduped:true,savedProgressAndWebsiteUnchanged:true,outboxUnchanged:true};

  stage = 'possible same-series chapter evidence';
  const savedUrl = 'https://saved-reader.example/read/paper-lantern/chapter-10.5';
  const olderUrl = 'https://other-reader.example/read/paper-lantern/chapter-8?edition=print';
  const nextUrl = 'https://other-reader.example/read/paper-lantern/chapter-12';
  for (const url of [savedUrl,olderUrl,nextUrl]) await playLocalPage(url);
  const savedTitle = {id:'fixture-conflict',title:'Paper Lantern',kind:'reading',identities:['reading:saved-reader.example:paper-lantern'],
    aliases:[],tags:[],references:[{url:savedUrl,chapter:'10.5',source:'Saved reader',titles:[],captures:[]}],
    progress:{completed:'10',current:'10.5',resumeUrl:savedUrl},resumeCandidate:{url:savedUrl,chapter:'10.5'},
    website:{completedChapter:'9',resumeChapter:'10'}};
  await ev(panel,async entry => {
    const db = await import(chrome.runtime.getURL('core/db.js'));
    const settings = await import(chrome.runtime.getURL('settings.js'));
    await db.put('entries',entry);
    await settings.setPreference(config => ({rules:[...(config?.rules ?? []),{origin:'https://other-reader.example',
      host:'other-reader.example',source:'Other reader',kind:'reading',path:'^/read/([^/]+)/chapter-([^/]+)$'}]}));
  },savedTitle);
  const chapterArchive = importedArchive('url-list',[{name:'Conflict fixture',links:[{url:olderUrl},{url:nextUrl}]}]);
  const tabsBefore = await ev(panel,async () => (await chrome.tabs.query({})).map(tab => tab.id).sort());
  const queuedBefore = await rows('outbox');
  await click('#settings [data-view=imports]');
  await upload('#archiveFile',chapterArchive,'possible-same-series.json');
  const comparison = '#reviewRows .reading-comparison';
  await until(() => ev(panel,selector => Boolean(document.querySelector(selector)),comparison),
    'Comparison visible before choosing a match');
  const evidence = await text(comparison);
  assert.match(evidence,/Chapter 8 · Earlier than saved progress · possible reread/);
  assert.match(evidence,/Chapter 12 · Ahead of saved progress/);
  assert.match(evidence,/Completed 10 · Current 10\.5/);
  const links = await ev(panel,selector => [...document.querySelectorAll(selector+' a')].map(link => link.getAttribute('href')),comparison);
  assert.deepEqual(links,[olderUrl,nextUrl,savedUrl]);
  const choiceControl = '#reviewRows select[aria-label^="Decision"]';
  const resumeControl = '#reviewRows select[aria-label^="Resume choice"]';
  assert.equal(await ev(panel,selector => document.querySelector(selector).value,choiceControl),'');
  await click('#apply');
  await until(async () => (await text('#reviewSummary')).includes('0 ingested'),'Pending conflict did not merge');
  assert.equal((await rows('entries')).find(entry => entry.id === savedTitle.id).references.length,1);
  await select(choiceControl,savedTitle.id);
  await until(() => ev(panel,selector => Boolean(document.querySelector(selector)),resumeControl),'Explicitly linked review provides resume choice');
  await select(resumeControl,olderUrl);
  await select(choiceControl,'$new');
  await until(() => ev(panel,selector => document.querySelector(selector)?.value === '',resumeControl),'A different choice clears the old resume override');
  await select(choiceControl,savedTitle.id);
  await click('#apply');
  await until(async () => (await text('#reviewSummary')).includes('1 ingested'),'Explicit link applied');
  const linked = (await rows('entries')).find(entry => entry.id === savedTitle.id);
  assert.deepEqual(linked.references.map(ref => ref.url),[savedUrl,olderUrl,nextUrl]);
  assert.deepEqual([linked.progress,linked.resumeCandidate,linked.website],[savedTitle.progress,savedTitle.resumeCandidate,savedTitle.website]);
  assert.deepEqual(await rows('outbox'),queuedBefore);
  assert.deepEqual(await ev(panel,async () => (await chrome.tabs.query({})).map(tab => tab.id).sort()),tabsBefore);
  checks.possibleSameSeries = {comparedBeforeDecision:true,earlierAndAheadShown:true,linkRequiresChoice:true,
    changingChoiceClearsResumeOverride:true,originalLinksPreserved:true,progressAndOutboxUnchanged:true,tabsUnchanged:true};
  }
  }
  stage = 'download isolation';
  assert.deepEqual(await ev(panel,() => chrome.downloads.search({})),[]);
  assert.deepEqual(await readdir(downloads),[]);
  checks.noBrowserDownloads = true;
  console.log(JSON.stringify(checks,null,2));
} catch (error) {
  checks.failedStage = stage;
  throw error;
} finally {
  await mkdir('artifacts',{recursive:true});
  const receipt = probe ? 'artifacts/reader-optional-' + probe + '.json' :
    duplicateCleanup ? 'artifacts/run94-game-duplicate-cleanup.json' : readerNext ? 'artifacts/run94-reader-navigation.json' :
      sourceOnly ? 'artifacts/reading-source-scan-results.json' : 'artifacts/headless-milestone-results.json';
  await writeFile(receipt, JSON.stringify(checks,null,2) + '\n');
  panel?.close();
  const exit = new Promise(resolve => child.once('exit', resolve));
  if (root) {
    await Promise.race([root.send('Browser.close').catch(() => {}), sleep(1500)]);
    root.close();
  }
  if (child.exitCode === null && !await Promise.race([exit.then(() => true),sleep(5000).then(() => false)])) child.kill();
  server.close();
}
