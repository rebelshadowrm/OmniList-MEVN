import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cp, mkdir, mkdtemp, readFile, readdir, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {connectTarget} from './devtools.mjs';
import {interceptExport,prepareDownloadDirectory,setDownloadPolicy} from './vivaldi-downloads.mjs';

const source = path.resolve(process.env.OMNILIST_BROWSER_UPDATE ?? 'extension');
const baseline = process.env.OMNILIST_BROWSER_BASELINE ? path.resolve(process.env.OMNILIST_BROWSER_BASELINE) : source;
const expectedOrigin = process.env.OMNILIST_BROWSER_EXPECT_ORIGIN;
const temp = await mkdtemp(path.join(tmpdir(),'omnilist-unpacked-update-'));
const unpacked = path.join(temp,'unpacked');
const staged = path.join(temp,'staged');
const extracted = path.join(temp,'extracted');
const realDownloads = process.argv.includes('--real-downloads');
const folderUpdate = process.argv.includes('--folder-update');
const output = path.resolve(realDownloads ? 'artifacts/unpacked-update-download-results.json' : 'artifacts/unpacked-update-results.json');
const receipt = {headless:true, synthetic:true, downloadPolicy:realDownloads ? 'fixture-downloads' : 'deny'};
const exportFiles = path.join(temp,'export-payloads');
const downloadDirectories = [];
let exportCount = 0;
const executable = process.env.VIVALDI_EXE || path.join(process.env.LOCALAPPDATA,'Vivaldi/Application/vivaldi.exe');
let stage = 'scratch staging';

async function files(root, relative = '') {
  const result = {};
  for (const item of (await readdir(path.join(root,relative),{withFileTypes:true})).sort((a,b) => a.name.localeCompare(b.name))) {
    const name = path.posix.join(relative,item.name);
    if (item.isDirectory()) Object.assign(result,await files(root,name));
    else {
      assert.ok(item.isFile(),'Extension packages require ordinary files.');
      result[name] = createHash('sha256').update(await readFile(path.join(root,name))).digest('hex');
    }
  }
  return result;
}

async function until(work,label,timeout = 14000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const value = await work(); if (value) return value; }
    catch (error) { last = error.message; }
    await sleep(120);
  }
  throw new Error(label + (last ? ': ' + last : ''));
}

const ev = (target,fn,args) => target.evaluate('(' + fn.toString() + ')(' + JSON.stringify(args ?? null) + ')');
const click = (page,selector) => ev(page,selector => document.querySelector(selector).click(),selector);
const value = (page,selector) => ev(page,selector => document.querySelector(selector).textContent,selector);
const checkLocalTitle = page => ev(page,()=>{
  const local=document.querySelector('#localCount');
  return local?local.textContent==='1 local title':document.querySelector('#recordCount')?.textContent==='1 title';
});
const openArchives = async page => {
  if (await page.evaluate("!!document.querySelector('#archivesView')")) {
    await click(page,'nav [data-view=settings]');
    await click(page,'#settings [data-view=archivesView]');
  } else await click(page,'[data-view=imports]');
};
const fill = (page,selector,value) => ev(page,({selector,value}) => {
  const field = document.querySelector(selector);
  field.value = value;
  field.dispatchEvent(new Event('change',{bubbles:true}));
}, {selector,value});

async function browser(directory, profileName) {
  const profile = path.join(temp,profileName);
  const downloads = await prepareDownloadDirectory(profile);
  downloadDirectories.push(downloads);
  const child = spawn(executable,[
    '--headless=new','--user-data-dir='+profile,'--remote-debugging-port=0','--load-extension='+directory,
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--disable-quic','--no-first-run',
    '--disable-background-networking','--disable-component-update','about:blank',
  ],{windowsHide:true,stdio:'ignore'});
  let root;
  const connections = [];
  const exit = new Promise(resolve => child.once('exit',resolve));
  const stop = async () => {
    for (const connection of connections) connection.close();
    if (root) {
      await Promise.race([root.send('Browser.close').catch(() => {}),sleep(1500)]);
      root.close();
    }
    if (child.exitCode === null && !await Promise.race([exit.then(() => true),sleep(5000).then(() => false)])) child.kill();
  };
  try {
    const endpoint = await until(async () => 'http://127.0.0.1:' +
      (await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'Headless DevTools');
    const targets = async () => (await fetch(endpoint+'/json/list')).json();
    root = await connectTarget((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
    await setDownloadPolicy(root,{downloads,realDownloads});
    const worker = await until(async () => (await targets()).find(item => item.type === 'service_worker' && item.url.endsWith('/worker.js')), 'Loaded extension worker');
    const id = new URL(worker.url).host;
    async function attach(predicate,label) {
      const target = await until(async () => (await targets()).find(predicate),label);
      const connection = await connectTarget(target.webSocketDebuggerUrl);
      connections.push(connection);
      return connection;
    }
    const initial = await attach(item => item.url === 'about:blank','Initial fixture tab');
    const panelUrl = 'chrome-extension://' + id + '/panel.html';
    await initial.send('Page.navigate',{url:panelUrl});
    await until(() => initial.evaluate("['0 titles','Linked titles · sign in'].includes(document.querySelector('#recordCount')?.textContent)"), 'Extension options page');
    return {id, initial, panelUrl, attach, stop};
  } catch (error) {
    await stop();
    throw error;
  }
}

async function download(page,button,format) {
  if (!realDownloads) {
    await interceptExport(page);
    const before = await ev(page, () => chrome.downloads.search({}).then(items => items.length));
    await click(page,button);
    const exported = await until(() => ev(page, () => window.fixtureExport),'Extension export payload');
    assert.match(exported.filename,/^omnilist-.+\.json$/);
    assert.equal(await ev(page, () => chrome.downloads.search({}).then(items => items.length)),before);
    const filename = path.join(exportFiles, ++exportCount + '.json');
    await writeFile(filename,exported.text);
    const data = JSON.parse(exported.text);
    assert.equal(data.format,format);
    return {filename,data};
  }
  const before = await ev(page, async () => (await chrome.downloads.search({})).map(item => item.id));
  await click(page,button);
  const filename = await until(() => ev(page, async before => (await chrome.downloads.search({}))
    .find(item => !before.includes(item.id) && item.byExtensionId === chrome.runtime.id && item.state === 'complete' && item.exists)?.filename,before),
  'Download completed through the extension');
  assert.ok(downloadDirectories.includes(path.dirname(path.resolve(filename))));
  const data = JSON.parse(await readFile(filename,'utf8'));
  assert.equal(data.format,format);
  return {filename,data};
}

async function upload(page,selector,filename) {
  const {root} = await page.send('DOM.getDocument');
  const {nodeId} = await page.send('DOM.querySelector',{nodeId:root.nodeId,selector});
  await page.send('DOM.setFileInputFiles',{nodeId,files:[filename]});
}

async function openManager(page) {
  await page.send('Page.navigate',{url:'chrome://extensions/'});
  await until(() => page.evaluate("!!document.querySelector('extensions-manager')?.shadowRoot?.querySelector('extensions-toolbar')?.shadowRoot?.querySelector('#devMode')"),
    'Extension developer mode control');
  await page.evaluate("(() => {const root = document.querySelector('extensions-manager').shadowRoot; const toggle=root.querySelector('extensions-toolbar').shadowRoot.querySelector('#devMode'); if (!toggle.checked) toggle.click(); return true})()");
  return page;
}

function managerItem(id) {
  const root = document.querySelector('extensions-manager').shadowRoot;
  const list = root.querySelector('extensions-item-list').shadowRoot;
  return [...list.querySelectorAll('extensions-item')].find(item => item.data?.id === id);
}

function packageZip(zip) {
  const command = [
    '$ErrorActionPreference = "Stop"',
    '$items = @(Get-ChildItem -LiteralPath $env:OMNILIST_PACKAGE_STAGE | Select-Object -ExpandProperty FullName)',
    'Compress-Archive -LiteralPath $items -DestinationPath $env:OMNILIST_PACKAGE_ZIP',
    'Expand-Archive -LiteralPath $env:OMNILIST_PACKAGE_ZIP -DestinationPath $env:OMNILIST_PACKAGE_EXTRACT',
  ].join('\n');
  const processResult = spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{
    env:{...process.env,OMNILIST_PACKAGE_STAGE:staged,OMNILIST_PACKAGE_ZIP:zip,OMNILIST_PACKAGE_EXTRACT:extracted},
    windowsHide:true,encoding:'utf8',
  });
  if (processResult.status !== 0) throw new Error(processResult.stderr || processResult.error?.message || 'Scratch packaging failed.');
}

const before = await files(baseline);
const originalVersion = JSON.parse(await readFile(path.join(baseline,'manifest.json'),'utf8')).version;
let original, migration;
try {
  if (!realDownloads) await mkdir(exportFiles);
  await cp(baseline,unpacked,{recursive:true});
  await cp(source,staged,{recursive:true});
  const manifestPath = path.join(staged,'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath,'utf8'));
  assert.equal(manifest.manifest_version,3);
  assert.ok(!Object.hasOwn(manifest,'key') && !Object.hasOwn(manifest,'update_url'));
  const version = manifest.version.split('.').map(Number);
  while (version.length < 3) version.push(0);
  version[version.length-1]++;
  assert.ok(version.every(part => Number.isInteger(part) && part >= 0 && part <= 65535));
  const nextVersion = baseline === source ? version.join('.') : manifest.version;
  if (baseline === source) await writeFile(manifestPath,JSON.stringify({...manifest,version:nextVersion},null,2)+'\n');
  if (folderUpdate) {
    await cp(staged,extracted,{recursive:true});
    receipt.scratchFolder = {fileCount:Object.keys(await files(extracted)).length,fixtureVersions:[originalVersion,nextVersion]};
  } else {
    const zip = path.join(temp,'omnilist-reload-fixture.zip');
    packageZip(zip);
    receipt.scratchPackage = {manifestAtZipRoot:true,fileCount:Object.keys(await files(extracted)).length,
      sha256:createHash('sha256').update(await readFile(zip)).digest('hex'),fixtureVersions:[originalVersion,nextVersion]};
  }
  assert.deepEqual(await files(extracted),await files(staged));

  stage = 'synthetic data and backup exports';
  original = await browser(unpacked,'same-path');
  const panel = original.initial;
  await click(panel,'[data-view=settings]');
  await fill(panel,'#clickMode','double');
  await fill(panel,'#protectLabels','Synthetic Keep Open');
  await click(panel,'#saveProtection');
  await until(async () => (await value(panel,'#status')).includes('Keep-open rules saved'),'Settings persisted');
  await fill(panel,'#readingSample','https://mangak.io/manga/synthetic-paper-moon/chapter-8');
  await click(panel,'#previewReadingSource');
  await click(panel,'#saveReadingSource');
  await until(async () => (await value(panel,'#status')).includes('saved locally'),'Author-created private source persisted');
  await ev(panel, () => chrome.storage.session.set({account:{token:'synthetic-session-only'}}));
  await ev(panel, async () => {
    for (const label of ['Synthetic capture one','Synthetic capture two']) {
      await chrome.tabs.create({url:'data:text/html,'+encodeURIComponent('<title>'+label+'</title>'),active:false});
    }
  });
  await until(() => ev(panel, async () => (await chrome.tabs.query({})).filter(tab => tab.title?.startsWith('Synthetic capture')).length === 2),
    'Synthetic capture fixtures available');
  await openArchives(panel);
  const session = await download(panel,'#capture','omnilist.browser-session');
  assert.equal(session.data.tabs.filter(tab => tab.title?.startsWith('Synthetic capture')).length,2);
  await upload(panel,'#archiveFile',session.filename);
  await until(async () => (await value(panel,'#status')).includes('Session JSON verified'),'Original browser archive was verified');
  await fill(panel,'#listName','Synthetic reading');
  await fill(panel,'#listUrls','https://mangak.io/manga/synthetic-paper-moon/chapter-8');
  const reading = await download(panel,'#captureList','omnilist.browser-session');
  await upload(panel,'#archiveFile',reading.filename);
  await until(async () => (await value(panel,'#reviewSummary')).includes('1 library candidates'),'Reading import was reviewed');
  await click(panel,'#apply');
  await until(()=>checkLocalTitle(panel),'Reading title ingested');
  await click(panel,'[data-view=settings]');
  const backup = await download(panel,'#backup','omnilist.browser-library');
  assert.equal(backup.data.data.archives.length,2);
  assert.equal(backup.data.data.entries.length,1);
  assert.equal(backup.data.data.reviews.length,2);
  assert.equal(backup.data.data.collections[0].name,'Synthetic reading');
  assert.ok(backup.data.data.archives.every(archive => archive.verifiedAt));
  assert.equal(backup.data.data.settings.find(row => row.id === 'preferences').clickMode,'double');
  assert.ok(!JSON.stringify(backup.data).includes('synthetic-session-only'));
  receipt.backup = {actualDownloads:realDownloads, archives:2, verifiedSessionFile:true, readingTitles:1, reviewRecords:2, sessionCredentialsExcluded:true};

  stage = 'same-path extension card reload';
  const manager = await openManager(panel);
  const item = '(' + managerItem.toString() + ')(' + JSON.stringify(original.id) + ')';
  const reload = item + '?.shadowRoot?.querySelector("#dev-reload-button")';
  await until(() => manager.evaluate('!!(' + reload + ')'),'Per-extension Reload button');
  assert.equal(await manager.evaluate(item + '?.data?.version'),originalVersion);
  await cp(extracted,unpacked,{recursive:true});
  assert.deepEqual(await files(unpacked),await files(extracted));
  assert.equal(await manager.evaluate(item + '?.data?.version'),originalVersion,'Browser loaded version remains until Reload');
  await manager.evaluate('(() => { (' + reload + ').click(); return true; })()');
  await until(() => manager.evaluate(item + '?.data?.version === ' + JSON.stringify(nextVersion)),'Same card shows the updated version');
  const after = manager;
  await after.send('Page.navigate',{url:original.panelUrl});
  await until(()=>after.evaluate("!!document.querySelector('#recordCount')?.textContent"),'Reading library reopened after Reload');
  if (await after.evaluate("!!document.querySelector('#linkedRows')")) {
    assert.equal(await value(after,'#recordCount'),'Linked titles · sign in');
    assert.equal(await value(after,'#linkedRows'),'');
    await click(after,'#library [data-view=imports]');
    await until(async()=>/^1 local capture · Linked count unavailable · 1 pending/.test(await value(after,'#reviewCounts')),
      'Local capture stays in review until verified');
    await click(after,'#imports [data-view=localReading]');
    receipt.unlinkedCaptureInReview=true;
  }
  await until(()=>checkLocalTitle(after),'Local reading collection after Reload');
  const observedId = await ev(after, () => chrome.runtime.id);
  assert.equal(observedId,original.id);
  assert.equal(await ev(after, () => chrome.runtime.getManifest().version),nextVersion);
  if (expectedOrigin) {
    const website = await ev(after,async origin => {
      const pattern = origin + '/*';
      const {WEBSITE_ORIGIN} = await import(chrome.runtime.getURL('core/website.js'));
      return {
        origin:WEBSITE_ORIGIN,
        hostPermissions:chrome.runtime.getManifest().host_permissions,
        permissionGranted:await chrome.permissions.contains({origins:[pattern]}),
        optionsPage:chrome.runtime.getManifest().options_ui.page,
        destinations:[...document.querySelectorAll('nav button')].map(button => button.textContent.trim()),
        signIn:document.querySelector('#connect')?.textContent.trim(),
      };
    },expectedOrigin);
    assert.deepEqual(website,{origin:expectedOrigin,hostPermissions:[expectedOrigin+'/*'],permissionGranted:true,
      optionsPage:'panel.html',destinations:['Library','Conflicts','F95 Tabs','Settings'],signIn:'Sign in to OmniList'});
    receipt.shippedWebsite = website;
  }
  await click(after,'[data-view=settings]');
  const afterBackup = await download(after,'#backup','omnilist.browser-library');
  assert.deepEqual(afterBackup.data.data,backup.data.data);
  const accountCleared = await ev(after, async () => !(await chrome.storage.session.get('account')).account);
  await openArchives(after);
  const nextCapture = await download(after,'#capture','omnilist.browser-session');
  assert.equal(nextCapture.data.tabs.filter(tab => tab.title?.startsWith('Synthetic capture')).length,2);
  receipt.samePathReload = {clickedExtensionCardReload:true, idUnchanged:true, versionChanged:true,
    durableStoresEqual:true, newCaptureSucceeded:true, sessionAccountCleared:accountCleared,
    captureSessionChanged:nextCapture.data.source.session !== session.data.source.session};
  stage = 'same-schema scratch rollback';
  const rollbackManager = await openManager(after);
  for (const file of Object.keys(await files(unpacked))) {
    if (!Object.hasOwn(before,file)) await unlink(path.join(unpacked,file));
  }
  await cp(baseline,unpacked,{recursive:true});
  assert.deepEqual(await files(unpacked),before);
  await rollbackManager.evaluate('(() => { (' + reload + ').click(); return true; })()');
  await until(() => rollbackManager.evaluate(item + '?.data?.version === ' + JSON.stringify(originalVersion)),
    'Original version restored on the same extension card');
  await rollbackManager.send('Page.navigate',{url:original.panelUrl});
  await until(()=>rollbackManager.evaluate("!!document.querySelector('#recordCount')?.textContent"),'Reading library reopened after rollback');
  if (await rollbackManager.evaluate("!!document.querySelector('#localCount')")) await click(rollbackManager,'[data-view=localReading]');
  await until(()=>checkLocalTitle(rollbackManager),'Local title survived rollback');
  await click(rollbackManager,'[data-view=settings]');
  const rollbackBackup = await download(rollbackManager,'#backup','omnilist.browser-library');
  const {archives,...remaining} = rollbackBackup.data.data;
  const {archives:previousArchives,...previousRemaining} = backup.data.data;
  assert.deepEqual(remaining,previousRemaining);
  assert.deepEqual(archives.filter(record => record.id !== nextCapture.data.id),previousArchives);
  assert.ok(archives.some(record => record.id === nextCapture.data.id));
  receipt.sameSchemaRollback = {originalVersionRestored:true,idUnchanged:true,archiveCapturedAfterUpdatePreserved:true};
  await original.stop();
  original = null;

  stage = 'fresh-ID backup recovery';
  migration = await browser(extracted,'fresh-id');
  assert.notEqual(migration.id,observedId);
  const fresh = migration.initial;
  await click(fresh,'[data-view=settings]');
  await upload(fresh,'#backupFile',backup.filename);
  await until(()=>fresh.evaluate('document.querySelector("#backupPreview").open'),'Read-only backup preview');
  await click(fresh,'#applyBackup');
  await until(()=>checkLocalTitle(fresh),'Library restored into fresh extension identity');
  assert.match(await value(fresh,'#status'),/0 existing records differ/);
  const recovered = await download(fresh,'#backup','omnilist.browser-library');
  const expected = structuredClone(backup.data.data);
  expected.archives = expected.archives.map(archive => ({...archive,verifiedAt:null,liveCapture:false}));
  assert.deepEqual(recovered.data.data,expected);
  await openArchives(fresh);
  await upload(fresh,'#archiveFile',session.filename);
  await until(async () => (await value(fresh,'#status')).includes('Session JSON verified'),'Standalone archive reverified in the fresh extension');
  receipt.freshIdentity = {idChanged:true, dataRoundTripped:true, archiveTrustReset:true, standaloneArchiveReverified:true};
  if (!realDownloads) {
    for (const directory of downloadDirectories) assert.deepEqual(await readdir(directory),[]);
    receipt.interceptedExports = exportCount;
    receipt.downloadDirectoriesEmpty = true;
  }
  receipt.sourceDirectoryUnchanged = true;
  console.log(JSON.stringify(receipt,null,2));
} catch (error) {
  receipt.failedStage = stage;
  throw error;
} finally {
  await Promise.all([original?.stop(),migration?.stop()]);
  assert.deepEqual(await files(baseline),before);
  await mkdir(path.dirname(output),{recursive:true});
  await writeFile(output,JSON.stringify(receipt,null,2)+'\n');
}
