import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {cp, mkdtemp, mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {connectTarget} from './devtools.mjs';

const executable = process.env.VIVALDI_EXE || path.join(process.env.LOCALAPPDATA, 'Vivaldi/Application/vivaldi.exe');
const work = await mkdtemp(path.join(tmpdir(), 'omnilist-acceptance-'));
const unpacked = path.join(work, 'unpacked');
const profile = path.join(work, 'profile');
const output = path.resolve('artifacts');
await mkdir(output, {recursive:true});
await cp('extension', unpacked, {recursive:true});
const manifestPath = path.join(unpacked, 'manifest.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const fixtureManifest = {...manifest, version:'0.0.9', host_permissions:['*://127.0.0.1/*']};
await writeFile(manifestPath, JSON.stringify(fixtureManifest));

const checks = {};
const server = createServer((request, response) => {
  const name = request.url.split('/').at(-2) || 'Reader';
  response.writeHead(200, {'content-type':'text/html; charset=utf-8'});
  response.end('<!doctype html><title>' + name + '</title><style>body{font:16px system-ui;margin:40px;color:#395057;background:#e7efed}main{height:2200px}footer{padding:20px}</style>' +
    '<main><h1>' + name.replaceAll('-', ' ') + '</h1><p>OmniList local reading test fixture</p></main><footer id="chapter-end">End of chapter</footer>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const chapter = (slug, number) => origin + '/read/' + slug + '/' + number;
let child, endpoint, protocol, extensionId;

async function until(work, label, timeout = 16000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      const value = await work();
      if (value) return value;
    } catch (error) { last = error; }
    await sleep(150);
  }
  throw new Error('Timed out: ' + label + (last ? ' · ' + last.message : ''));
}

async function targets() {
  return (await fetch(endpoint + '/json/list', {signal:AbortSignal.timeout(1000)})).json();
}

async function start() {
  child = spawn(executable, [
    '--user-data-dir=' + profile, '--remote-debugging-port=0', '--load-extension=' + unpacked,
    '--no-first-run', '--disable-background-networking', '--disable-component-update',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--debug-packed-apps',
    '--window-size=1460,900', 'about:blank',
  ], {windowsHide:true, stdio:'ignore'});
  const port = await until(async () => {
    const [value] = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/);
    const url = 'http://127.0.0.1:' + value;
    const info = await (await fetch(url + '/json/version', {signal:AbortSignal.timeout(1000)})).json();
    return {url, info};
  }, 'isolated Vivaldi DevTools');
  endpoint = port.url;
  protocol = await connectTarget(port.info.webSocketDebuggerUrl);
  checks.browser = await protocol.send('Browser.getVersion');
  if (!extensionId) {
    const worker = await until(async () => (await targets()).find(t => t.type === 'service_worker' && t.url.endsWith('/worker.js')), 'unpacked extension worker');
    extensionId = new URL(worker.url).host;
  }
  await until(async () => (await targets()).some(t => t.type === 'page' && t.url === 'about:blank'), 'Vivaldi tab startup');
  const app = await attach(t => t.type === 'app' && t.url.endsWith('/window.html'), 'browser window');
  await until(() => app.evaluate("!!document.querySelector('.tab-wrapper.active')"), 'initial Vivaldi tab strip');
  app.close();
  console.log('Vivaldi ready', extensionId);
}

async function stop() {
  if (!child || child.exitCode !== null) return;
  const exit = new Promise(resolve => child.once('exit', resolve));
  await Promise.race([protocol?.send('Browser.close').catch(() => {}), sleep(1000)]);
  protocol?.close();
  if (!await Promise.race([exit.then(() => true), sleep(8000).then(() => false)])) child.kill();
}

const extensionUrl = name => 'chrome-extension://' + extensionId + '/' + name;
async function attach(predicate, label) {
  return connectTarget((await until(async () => (await targets()).find(predicate), label)).webSocketDebuggerUrl);
}

async function openPage(url) {
  const page = await attach(target => target.type === 'page' && target.url === 'about:blank', 'initial tab');
  await page.send('Page.navigate', {url});
  await until(() => page.evaluate('document.readyState === "complete" && location.href === ' + JSON.stringify(url)), 'document loaded');
  return page;
}

function evaluate(page, fn, args = null) {
  return page.evaluate('(' + fn.toString() + ')(' + JSON.stringify(args) + ')');
}

async function click(page, selector) {
  await evaluate(page, selector => document.querySelector(selector).click(), selector);
}

async function fill(page, selector, value) {
  await evaluate(page, ({selector,value}) => {
    const element = document.querySelector(selector);
    element.value = value;
    element.dispatchEvent(new Event('input', {bubbles:true}));
  }, {selector,value});
}

const bounds = (app, selector) => evaluate(app, value => document.querySelector(value)?.getBoundingClientRect().toJSON(), selector);

async function guiClick(app, selector) {
  const box = await until(() => bounds(app, selector), selector);
  const point = {x:box.x + box.width / 2, y:box.y + box.height / 2, button:'left', clickCount:1};
  await app.send('Input.dispatchMouseEvent', {type:'mousePressed', ...point});
  await app.send('Input.dispatchMouseEvent', {type:'mouseReleased', ...point});
}

async function guiEnter(app) {
  for (const type of ['rawKeyDown','keyUp']) await app.send('Input.dispatchKeyEvent', {type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
}

async function createWorkspace(app) {
  await guiClick(app, '[data-name=WorkspaceButton]');
  await guiClick(app, '.WorkspacePopup button[aria-label="New Workspace"]');
  const selector = 'input[name=workspace-title]';
  await until(() => bounds(app, selector), 'workspace name input');
  await evaluate(app, selector => document.querySelector(selector).select(), selector);
  await app.send('Input.insertText', {text:'Fixture Workspace'});
  await guiEnter(app);
  await until(() => app.evaluate("document.querySelector('[data-name=WorkspaceButton]').textContent.includes('Fixture Workspace')"), 'workspace activation');
}

async function createNativeStack(app, tabIds) {
  await sleep(700);
  const boxes = await Promise.all(tabIds.map(id => until(async () => {
    const box = await bounds(app, '#tab-' + id);
    return box?.width > 20 && box;
  }, 'native tab ' + id)));
  boxes.sort((a,b) => a.x - b.x);
  const [target, from] = boxes;
  const x = from.x + from.width / 2, y = from.y + from.height / 2;
  const drop = target.x + target.width * .78;
  const mouse = (type, x, button, buttons) => app.send('Input.dispatchMouseEvent', {type,x,y,button,buttons,clickCount:1});
  await mouse('mousePressed', x, 'left', 1);
  await mouse('mouseMoved', x - 12, 'none', 1);
  await sleep(100);
  await mouse('mouseMoved', drop, 'none', 1);
  await until(() => app.evaluate("!!document.querySelector('.tab-acceptsdrop')"), 'Vivaldi stack drop target', 4000)
    .catch(async error => {
      await snapshot(app, 'vivaldi-native-debug.png');
      const tabs = await app.evaluate("Array.from(document.querySelectorAll('[role=tab]')).map(t=>[t.id,t.getAttribute('aria-label'),t.getBoundingClientRect().x])");
      throw new Error(error.message + ': ' + JSON.stringify({boxes, tabs}));
    });
  await sleep(550);
  await mouse('mouseReleased', drop, 'left', 0);
  const editor = '.StackEditor .tab-title-edit';
  await until(() => bounds(app, editor), 'native stack editor');
  await click(app, '.StackEditor input[title=Teal]');
  await evaluate(app, selector => document.querySelector(selector).select(), editor);
  await app.send('Input.insertText', {text:'Current'});
  await guiEnter(app);
  await until(() => app.evaluate("Array.from(document.querySelectorAll('[role=tab]')).some(tab => tab.textContent.includes('Current'))"), 'native stack name');
}

const call = async (page, type, values = {}) => {
  const response = await evaluate(page, data => chrome.runtime.sendMessage(data), {type, ...values});
  if (!response?.ok) throw new Error(response?.error || 'No extension response for ' + type);
  return response.value;
};

async function snapshot(page, name) {
  const {data} = await page.send('Page.captureScreenshot', {format:'png'});
  await writeFile(path.join(output, name), Buffer.from(data, 'base64'));
}

async function entries(page) {
  return evaluate(page, async () => (await import(chrome.runtime.getURL('core/db.js'))).all('entries'));
}

try {
  await start();
  let panel = await openPage(extensionUrl('panel.html'));
  console.log('Extension loaded');
  await panel.send('Network.enable');
  await panel.send('Network.emulateNetworkConditions', {offline:true, latency:0, downloadThroughput:0, uploadThroughput:0});
  await panel.send('Page.reload');
  await until(() => panel.evaluate("document.querySelector('#recordCount')?.textContent === '0 titles'"), 'cold panel startup offline');
  await panel.send('Network.emulateNetworkConditions', {offline:false, latency:0, downloadThroughput:-1, uploadThroughput:-1});
  checks.offlineStartup = true;

  await click(panel, '[data-view=settings]');
  await fill(panel, '#ruleHost', '127.0.0.1');
  await fill(panel, '#ruleSource', 'Local Reader');
  await fill(panel, '#rulePath', '^/read/([^/]+)/([^/]+)$');
  await fill(panel, '#ruleEnd', '#chapter-end');
  await click(panel, '#trackPosition');
  await click(panel, '#saveRule');
  await until(() => panel.evaluate("document.querySelector('#enabledRules')?.textContent.includes('127.0.0.1')"), 'reading rule registered')
    .catch(async error => { throw new Error(error.message + ': ' + await panel.evaluate("document.querySelector('#status').textContent")); });

  const initialApp = await attach(target => target.type === 'app' && target.url.endsWith('/window.html'), 'Vivaldi workspace UI');
  await createWorkspace(initialApp);
  const tabData = await evaluate(panel, async urls => {
    const w = await chrome.windows.getCurrent();
    const tabs = [];
    for (const url of urls) tabs.push(await chrome.tabs.create({windowId:w.id, url, active:false}));
    return {windowId:w.id, ids:tabs.map(t => t.id)};
  }, [chapter('paper-moon', '11'), chapter('paper-moon', '11')]);
  await createNativeStack(initialApp, tabData.ids.slice(0, 2));
  await guiClick(initialApp, '[data-name=WorkspaceButton]');
  await guiClick(initialApp, '.WorkspacePopup .this-window');
  await until(() => initialApp.evaluate("!document.querySelector('[data-name=WorkspaceButton]').textContent.includes('Fixture Workspace')"), 'switched away from test workspace');
  tabData.ids.push(...await evaluate(panel, async ({urls, windowId}) => {
    const tabs = [];
    for (const url of urls) tabs.push(await chrome.tabs.create({windowId, url, active:false}));
    await chrome.tabs.update(tabs[0].id, {pinned:true});
    return tabs.map(t => t.id);
  }, {windowId:tabData.windowId, urls:[chapter('cinder-library','2.5'),chapter('cloud-atlas','7'),chapter('quiet-orchard','50')]}));
  assert.equal(await initialApp.evaluate("Array.from(document.querySelectorAll('[role=tab]')).some(tab=>tab.textContent.includes('Current'))"), false);
  initialApp.close();
  const discard = await evaluate(panel, id => chrome.tabs.discard(id), tabData.ids[1]);
  assert.equal(discard?.discarded, true);
  await until(() => evaluate(panel, async ids => (await chrome.tabs.query({})).filter(tab => ids.includes(tab.id) && tab.url?.startsWith('http://127.0.0.1:')).length === ids.length,
    [tabData.ids[0], discard.id, ...tabData.ids.slice(2)]), 'all fixture URLs are committed');
  const inspected = await call(panel, 'inspect');
  checks.groupDiagnostic = {
    nativeStackCreatedThroughVivaldiUi:true, visibleFromInactiveWorkspace:true,
    capabilities:inspected.source.capabilities,
    groups:inspected.groups,
    discardResult:{id:discard?.id, discarded:discard?.discarded, hasUrl:!!discard?.url},
    matchingTabs:inspected.tabs.filter(t => t.url?.startsWith(origin)).map(t => ({
      tabId:t.tabId, groupId:t.groupId, windowId:t.windowId, pinned:t.pinned, discarded:t.discarded, hasUrl:!!t.url,
    })),
  };
  const discardedCapture = inspected.tabs.find(t => t.tabId === discard.id && t.discarded === true);
  assert.ok(discardedCapture?.url, 'The returned discarded tab identity must be present with its URL.');
  const nativeGroup = inspected.groups.find(group => group.title === 'Current');
  assert.deepEqual([nativeGroup.color, nativeGroup.windowId, typeof nativeGroup.collapsed], ['cyan',tabData.windowId,'boolean']);
  assert.equal(inspected.tabs.filter(tab => tab.groupId === nativeGroup.id).length, 2);
  await protocol.send('Browser.setDownloadBehavior', {behavior:'allow', downloadPath:work, eventsEnabled:true});
  await click(panel, '[data-view=imports]');
  await click(panel, '#capture');
  const archivePath = await until(async () => {
    const file = (await readdir(work)).find(name => name.startsWith('omnilist-session-') && name.endsWith('.json'));
    if (file) return path.join(work, file);
    return evaluate(panel, async () => {
      const items = await chrome.downloads.search({});
      return items.find(item => item.state === 'complete' && item.exists && item.byExtensionId === chrome.runtime.id)?.filename;
    });
  }, 'independent session JSON').catch(async error => {
    const downloads = await evaluate(panel, () => chrome.downloads.search({}));
    throw new Error(error.message + ': ' + await panel.evaluate("document.querySelector('#status').textContent") + ' ' + JSON.stringify(downloads));
  });
  const archive = JSON.parse(await readFile(archivePath, 'utf8'));
  assert.equal(archive.tabs.filter(t => t.url === chapter('paper-moon', '11')).length, 2);
  assert.ok(archive.tabs.some(t => t.tabId === discard.id && t.discarded));
  const {root} = await panel.send('DOM.getDocument');
  const {nodeId} = await panel.send('DOM.querySelector', {nodeId:root.nodeId, selector:'#archiveFile'});
  await panel.send('DOM.setFileInputFiles', {nodeId, files:[archivePath]});
  await until(() => panel.evaluate("!document.querySelector('#review').hidden && document.querySelector('#reviewSummary').textContent.includes('candidates')"), 'verified download and rendered review');
  await snapshot(panel, 'vivaldi-import.png');
  await click(panel, '#apply');
  await until(async () => (await entries(panel)).length === 4, 'persistent ingestion');
  checks.archive = {captured:archive.tabs.length, duplicateOccurrences:2, titles:4, independentlyVerified:true};

  const restored = await call(panel, 'restore', {id:archive.id});
  assert.equal(restored.tabs.filter(t => t.state === 'restored').length, 5);
  const restoredIds = restored.tabs.filter(t => t.state === 'restored').map(t => t.tabId);
  const restoredTabs = await evaluate(panel, ids => Promise.all(ids.map(id => chrome.tabs.get(id))), restoredIds);
  assert.equal(restoredTabs.filter(t => (t.pendingUrl || t.url) === chapter('paper-moon', '11')).length, 2);
  assert.ok(restoredTabs.some(t => t.pinned));
  assert.ok(restored.groups.some(g => g.state === 'restored'));
  const restoredGroup = await evaluate(panel, groupId => chrome.tabGroups.get(groupId), restored.groups[0].groupId);
  assert.deepEqual([restoredGroup.title, restoredGroup.color, restoredGroup.collapsed], ['Current', 'cyan', nativeGroup.collapsed]);
  checks.restoration = {restored:restoredIds.length, duplicates:2, pinPreserved:true, groups:restored.groups};
  // Close only the sandbox window populated by this restoration test.
  await evaluate(panel, id => chrome.windows.remove(id), restoredTabs[0].windowId);

  const folder = await evaluate(panel, async id => {
    const {all} = await import(chrome.runtime.getURL('core/db.js'));
    return (await all('collections')).find(folder => folder.archiveId === id && folder.name === 'Current');
  }, archive.id);
  await evaluate(panel, () => Array.from(document.querySelectorAll('#archives button')).find(button => button.textContent === 'Cleanup preview').click());
  await until(() => panel.evaluate("document.querySelector('#cleanup').open"), 'cleanup preview dialog');
  await evaluate(panel, id => {
    const scope = document.querySelector('#cleanupScope');
    scope.value = 'collection:' + id;
    scope.dispatchEvent(new Event('change'));
  }, folder.id);
  await click(panel, '#previewCleanup');
  await until(() => panel.evaluate("!document.querySelector('#confirmCleanup').disabled"), 'eligible stack shown');
  assert.equal(await panel.evaluate("document.querySelectorAll('#closeList li').length"), 2);
  await snapshot(panel, 'vivaldi-cleanup-preview.png');
  await panel.send('Page.enable');
  async function confirmTabs(accept) {
    const clicked = click(panel, '#confirmCleanup');
    clicked.catch(() => {});
    await until(() => panel.send('Page.handleJavaScriptDialog', {accept}), 'explicit browser confirmation', 5000);
    await clicked;
  }
  await confirmTabs(false);
  assert.equal(await evaluate(panel, async ids => (await chrome.tabs.query({})).filter(tab => ids.includes(tab.id)).length,
    [tabData.ids[0], discard.id]), 2);
  await confirmTabs(true);
  const stackClosed = await until(() => evaluate(panel, async id => {
    const {all} = await import(chrome.runtime.getURL('core/db.js'));
    return (await all('receipts')).find(receipt => receipt.kind === 'cleanup' && receipt.archiveId === id && receipt.finishedAt);
  }, archive.id), 'completed named-stack closure receipt');
  assert.deepEqual(stackClosed.tabs.map(tab => [tab.state, tab.reason ?? tab.error ?? null]), [['closed',null],['closed',null]]);
  const preview = await call(panel, 'cleanup-preview', {id:archive.id, scope:{windowId:tabData.windowId}});
  assert.ok(preview.tabs.some(tab => tab.tabId === tabData.ids[3]));
  assert.ok(!preview.tabs.some(tab => tab.tabId === tabData.ids[2]));
  await evaluate(panel, ({id,url}) => chrome.tabs.update(id,{url}), {id:tabData.ids[3], url:chapter('cloud-atlas','8')});
  await until(() => evaluate(panel, async id => (await chrome.tabs.get(id)).url.endsWith('/8'), tabData.ids[3]), 'post-preview navigation');
  const closed = await call(panel, 'cleanup-close', {token:preview.token});
  assert.equal(closed.tabs.find(tab => tab.tabId === tabData.ids[3]).state, 'skipped');
  assert.equal(closed.tabs.find(tab => tab.tabId === tabData.ids[4]).state, 'closed');
  checks.cleanup = {namedStack:folder.name, deniedApprovalKeptTabs:true, stackClosed:stackClosed.tabs.length, windowClosed:closed.tabs.filter(t => t.state === 'closed').length,
    changedTabsSkipped:closed.tabs.filter(t => t.state === 'skipped').length, pinnedExcluded:true};

  await click(panel, '[data-view=library]');
  await fill(panel, '#search', 'Paper Moon');
  await until(() => panel.evaluate("document.querySelector('.series .label')?.textContent === 'Paper Moon'"), 'search and virtual tree');
  await click(panel, '.series .label');
  await until(async () => evaluate(panel, async url => {
    const tabs = await chrome.tabs.query({active:true});
    const tab = tabs.find(item => item.url === url);
    if (!tab) return false;
    await chrome.windows.update(tab.windowId, {focused:true});
    return true;
  }, chapter('paper-moon','11')), 'active resumed tab');
  const reader = await attach(target => target.url === chapter('paper-moon','11'), 'resumed reading tab');
  await reader.send('Page.bringToFront');
  await reader.send('Emulation.setFocusEmulationEnabled', {enabled:true});
  await until(() => reader.evaluate("document.hasFocus() && document.visibilityState === 'visible'"), 'reader focus');
  await until(async () => (await entries(panel)).find(entry => entry.title === 'Paper Moon')?.progress.current === '11', 'recorded current chapter');
  assert.equal((await entries(panel)).find(entry => entry.title === 'Paper Moon').progress.completed, undefined);
  await reader.evaluate("scrollTo(0,document.body.scrollHeight)");
  await until(async () => (await entries(panel)).find(entry => entry.title === 'Paper Moon')?.progress.completed === '11', 'foreground completion');
  const nextUrl = chapter('paper-moon','11.5');
  const nextTab = await evaluate(panel, async ({oldUrl,nextUrl}) => {
    const tab = (await chrome.tabs.query({active:true})).find(tab => tab.url === oldUrl);
    return chrome.tabs.update(tab.id, {url:nextUrl, active:true});
  }, {oldUrl:chapter('paper-moon','11'),nextUrl});
  reader.close();
  const nextReader = await attach(target => target.url === nextUrl, 'next chapter navigation');
  await nextReader.send('Emulation.setFocusEmulationEnabled', {enabled:true});
  await until(() => nextReader.evaluate("document.hasFocus() && document.visibilityState === 'visible' && document.readyState === 'complete'"), 'next chapter focus');
  await nextReader.evaluate("window.dispatchEvent(new FocusEvent('focus'))");
  await until(async () => (await entries(panel)).find(entry => entry.title === 'Paper Moon')?.progress.current === '11.5', 'rapid chapter URL progression')
    .catch(async error => {
      const live = await evaluate(panel, async id => {
        const tab = await chrome.tabs.get(id);
        const window = await chrome.windows.get(tab.windowId);
        return {url:tab.url, active:tab.active, focused:window.focused, pendingUrl:tab.pendingUrl};
      }, nextTab.id);
      throw new Error(error.message + ': ' + JSON.stringify(live));
    });
  await nextReader.evaluate("scrollTo(0,document.body.scrollHeight)");
  await until(async () => (await entries(panel)).find(entry => entry.title === 'Paper Moon')?.progress.completed === '11.5', 'fractional completion');
  const backgroundUrl = chapter('paper-moon','12');
  await evaluate(panel, url => chrome.tabs.create({url,active:false}), backgroundUrl);
  await sleep(2300);
  assert.equal((await entries(panel)).find(entry => entry.title === 'Paper Moon').progress.completed, '11.5');
  assert.equal((await entries(panel)).find(entry => entry.title === 'Paper Moon').progress.current, '11.5');
  checks.progress = {current:'11.5', completed:'11.5', noAutomaticCompletionOnOpen:true, ignoredBackgroundChapter:true};
  nextReader.close();

  await evaluate(panel, async () => {
    const {transaction} = await import(chrome.runtime.getURL('core/db.js'));
    await transaction(['entries'], 'readwrite', function(store) {
      return Promise.all(Array.from({length:9996}, (_, i) => store('entries').put({
        id:'fixture-' + i, title:'Reading Sample ' + (i + 1), kind:'reading', aliases:[], tags:[], identities:[], references:[], progress:{},
      })));
    });
  });
  await click(panel, '[data-view=library]');
  await fill(panel, '#search', '');
  await until(() => panel.evaluate("document.querySelector('#recordCount').textContent === '10,000 titles'"), '10,000 title library');
  await evaluate(panel, () => Array.from(document.querySelectorAll('.folder')).find(el => el.textContent.includes('All titles')).click());
  const rendered = await until(() => panel.evaluate("document.querySelector('#rows').offsetHeight >= 280000 && document.querySelectorAll('.series').length"), 'virtualized large collection');
  assert.ok(rendered < 100);
  checks.virtualization = {records:10000, liveSeriesNodes:rendered};

  const app = await attach(target => target.type === 'app' && target.url.endsWith('/window.html'), 'Vivaldi UI');
  await evaluate(panel, async () => chrome.sidePanel.open({windowId:(await chrome.windows.getCurrent()).id}));
  await until(() => app.evaluate("Array.from(document.querySelectorAll('webview')).some(e=>e.name==='vivaldi-webpanel'&&e.src.endsWith('/panel.html')&&e.getBoundingClientRect().width>240)"), 'actual Vivaldi side panel');
  const panelBounds = await app.evaluate("Array.from(document.querySelectorAll('webview')).find(e=>e.name==='vivaldi-webpanel'&&e.src.endsWith('/panel.html')).getBoundingClientRect().toJSON()");
  await snapshot(app, 'vivaldi-side-panel.png');
  checks.nativeSidePanel = {opened:true, width:panelBounds.width};
  app.close();

  // Runtime inactivity is checked with no debugger attached to the extension worker.
  await until(async () => !(await targets()).some(t => t.url === extensionUrl('worker.js')), 'natural idle worker termination', 52000);
  assert.equal(typeof (await call(panel, 'inspect')).source.capabilities.groupsApi, 'boolean');
  checks.workerIdleAndWake = true;

  panel.close();
  await stop();
  await start();
  panel = await openPage(extensionUrl('panel.html'));
  await until(() => panel.evaluate("document.querySelector('#recordCount').textContent === '10,000 titles'"), 'restart persistence');
  assert.equal((await entries(panel)).find(entry => entry.title === 'Paper Moon').progress.completed, '11.5');
  await assert.rejects(call(panel,'cleanup-preview',{id:archive.id,scope:{}}), /current browser session/);
  checks.restart = true;
  panel.close();
  await stop();

  await writeFile(manifestPath, JSON.stringify(manifest));
  await start();
  panel = await openPage(extensionUrl('panel.html'));
  assert.equal(await evaluate(panel, () => chrome.runtime.getManifest().version), manifest.version);
  assert.equal((await entries(panel)).length, 10000);
  assert.equal((await entries(panel)).find(entry => entry.title === 'Paper Moon').progress.completed, '11.5');
  checks.upgrade = {from:'0.0.9', to:manifest.version, records:10000};
  panel.close();
  console.log(JSON.stringify(checks, null, 2));
} catch (error) {
  checks.failure = error.message;
  throw error;
} finally {
  await writeFile(path.join(output, 'vivaldi-results.json'), JSON.stringify(checks, null, 2) + '\n');
  await stop();
  server.close();
}
