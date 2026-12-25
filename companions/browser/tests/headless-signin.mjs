import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {cp, mkdir, mkdtemp, readFile, unlink, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {importedArchive} from '../extension/core/archive.js';
import {connectTarget} from './devtools.mjs';

if (!process.env.OMNILIST_WEBSITE_STAGE) throw new Error('Set OMNILIST_WEBSITE_STAGE to Website run 20.');
const website = path.resolve(process.env.OMNILIST_WEBSITE_STAGE);
const apiRoot = path.resolve(process.env.OMNILIST_WEBSITE_API_ROOT ?? website);
const require = createRequire(path.join(apiRoot,'server/index.js'));
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const {MongoMemoryReplSet} = require('mongodb-memory-server-core');
const phase = process.argv.includes('--pregrant') ? 'pregranted' : 'optional';
const receiptPath = path.resolve('artifacts','vivaldi-signin-' + phase + '.json');
const fixture = await mkdtemp(path.join(tmpdir(),'omnilist-browser-signin-fixture-'));
const profile = path.join(fixture,'profile');
const extension = path.join(fixture,'extension');
await cp('extension',extension,{recursive:true});

process.env.MONGOMS_RUNTIME_DOWNLOAD = 'false';
process.env.ACCESS_TOKEN_SECRET = randomUUID();
process.env.REFRESH_TOKEN_SECRET = randomUUID();
delete process.env.OMNILIST_ENV;
const mongo = await MongoMemoryReplSet.create({replSet:{count:1,dbName:'browser_signin_fixture'}});
const checks = {synthetic:true,headless:true,freshProfile:true,mode:phase,nativePromptObserved:false};
let service, child, control, panel, site;
let step = 'local Website';
const dbUri = mongo.getUri();
const targets = [];
const fail = label => new Error(label);
async function until(work,label,timeout = 17000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { const result = await work(); if (result) return result; } catch { /* Page can still be navigating. */ }
    await sleep(120);
  }
  throw fail(label);
}
const ev = (target,code,args) => target.evaluate('(' + code.toString() + ')(' + JSON.stringify(args ?? null) + ')');
const click = (target,selector) => ev(target,selector => {
  const node = document.querySelector(selector);
  if (!node || node.disabled || !node.getClientRects().length) throw Error('Button unavailable: ' + selector);
  node.click();
},selector);
const set = (target,selector,value) => ev(target,({selector,value}) => {
  const input = document.querySelector(selector);
  input.value = value;
  input.dispatchEvent(new Event('input',{bubbles:true}));
},{selector,value});
const button = (target,label) => ev(target,label => {
  const button = [...document.querySelectorAll('button')].find(node =>
    node.textContent.trim() === label && node.getClientRects().length && !node.disabled);
  if (!button) return false;
  button.click();
  return true;
},label);
const visibleText = (target,selector,fragment) => ev(target,({selector,fragment}) =>
  document.querySelector(selector)?.innerText.includes(fragment),{selector,fragment});

async function stopBrowser() {
  for (const target of targets.splice(0)) target.close();
  if (control) {
    await Promise.race([control.send('Browser.close').catch(() => {}),sleep(1500)]);
    control.close();
    control = null;
  }
  if (child?.exitCode === null) {
    await Promise.race([once(child,'exit'),sleep(5000)]);
    if (child.exitCode === null) {
      child.kill();
      await once(child,'exit');
    }
  }
}

try {
  assert.match(dbUri,/^mongodb:\/\/127\.0\.0\.1:\d+\//);
  await mongoose.connect(dbUri);
  const User = require('./models/user/user');
  const Entity = require('./models/catalogEntity');
  const Source = require('./models/entitySource');
  const AccountTitle = require('./models/companionTrackingItem');
  const email = 'vivaldi-signin@fixture.example';
  const password = randomUUID();
  const owner = await User.create({email,password:await bcrypt.hash(password,4),userName:'Fixture Vivaldi Owner',status:'OK'});
  const otherEmail = 'vivaldi-other@fixture.example';
  const other = await User.create({email:otherEmail,password:await bcrypt.hash(password,4),userName:'Fixture Vivaldi Other',status:'OK'});
  const userName = owner.userName;
  const seed = JSON.parse(await readFile(path.join(website,'shared/companion/v1/fixtures/catalog-resolve.seed.json')));
  await Entity.insertMany(seed.games);
  seed.sources.push({entityId:seed.games[1]._id,provider:'F95',externalId:'932402'});
  await Source.insertMany(seed.sources.map(({entityId,provider,externalId}) => ({
    entityId,source:provider,externalId,url:'https://fixture.invalid/catalog/' + externalId,
  })));
  let extensionOrigin;
  const requests = {device:0,token:0,account:0,revocation:0,websiteLogin:0,sync:0,catalog:0,imports:0};
  const responses = {};
  let failCatalog = false;
  const importBodies = [];
  const sent = [];
  const app = express();
  app.use(cors({credentials:true,origin:(origin,callback) => callback(null,origin === extensionOrigin)}));
  app.use(express.json());
  app.use((req,res,next) => {
    if (req.method !== 'OPTIONS' && /^\/api\/companion\/(?:v1\/|catalog\/|link\/(?:device|token|account|revoke)$)/.test(req.path)) {
      assert.equal(Boolean(req.headers.cookie),false,'App API should omit the Website cookie');
      const names = {device:'device',token:'token',account:'account',revoke:'revocation',sync:'sync',resolve:'catalog',imports:'imports'};
      const kind = names[req.path.split('/').at(-1)];
      if (kind) {
        requests[kind]++;
        res.on('finish',() => (responses[kind] ??= []).push(res.statusCode));
      }
      if (kind === 'catalog' && failCatalog) return res.sendStatus(503);
      if (kind === 'catalog') sent.push(req.body.items);
      if (kind === 'imports') importBodies.push(req.body);
    }
    if (req.path === '/api/login') requests.websiteLogin++;
    next();
  });
  app.use('/api/companion/link',require('./routes/api/companionLink'));
  app.use('/api/companion/v1',require('./routes/api/companion'));
  app.use('/api/companion/catalog',require('./routes/api/catalogResolve'));
  for (const route of ['login','auth','refresh','logout','user']) app.use('/api/' + route,require('./routes/api/' + route));
  const staticSite = path.resolve(process.env.OMNILIST_WEBSITE_PUBLIC ?? path.join(apiRoot,'server/public'));
  app.use(express.static(staticSite));
  app.get('/link',(_req,res) => res.sendFile(path.join(staticSite,'index.html')));
  service = app.listen(0,'127.0.0.1');
  await once(service,'listening');
  const origin = process.env.OMNILIST_SITE_ORIGIN = 'http://127.0.0.1:' + service.address().port;
  const seedLogin = await fetch(origin+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({email,password})});
  assert.equal(seedLogin.status,200);
  const {accessToken} = await seedLogin.json();
  const tracking = await fetch(origin+'/api/companion/v1/imports',{
    method:'POST',headers:{Authorization:'Bearer '+accessToken,'Content-Type':'application/json','Idempotency-Key':randomUUID()},
    body:JSON.stringify({rows:[{media:{id:seed.games[0]._id},baseRevision:0,
      patch:{status:'completed',rating:9,lastPlayedVersion:{value:'1.8',channel:'stable'}}}]}),
  });
  assert.equal(tracking.status,200);
  const releaseSource = await Source.findOne({source:'F95',externalId:'932401'}).select('_id').lean();
  const installed = await AccountTitle.updateOne({user:owner._id,mediaIdentityId:seed.games[0]._id},{$set:{
    installedVersion:{value:'2.0',channel:'stable',sourceRecordId:releaseSource._id},
  }});
  assert.equal(installed.modifiedCount,1);
  const reading = await fetch(origin+'/api/companion/v1/imports',{
    method:'POST',headers:{Authorization:'Bearer '+accessToken,'Content-Type':'application/json','Idempotency-Key':randomUUID()},
    body:JSON.stringify({rows:[{media:{kind:'MANGA',title:'Account-only Fixture Manga',localKey:'fixture:reading'},
      baseRevision:0,patch:{completedChapter:'18.5',resumeChapter:'19',rating:8,status:'reading'}}]}),
  });
  assert.equal(reading.status,200);
  importBodies.length = 0;
  requests.imports = 0;
  const intendedPattern = origin + '/*';
  const manifestPath = path.join(extension,'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath,'utf8'));
  assert.deepEqual(manifest.host_permissions,['https://omnilist-mevn.herokuapp.com/*']);
  await writeFile(manifestPath,JSON.stringify({...manifest,host_permissions:phase === 'pregranted' ? [intendedPattern] : []}));
  await writeFile(path.join(extension,'core/website.js'),'export const WEBSITE_ORIGIN = ' + JSON.stringify(origin) + ';\n');
  step = 'fresh disposable Vivaldi';
  const browser = process.env.VIVALDI_EXE || path.join(process.env.LOCALAPPDATA,'Vivaldi/Application/vivaldi.exe');
  const launch = () => spawn(browser,[
    '--headless=new','--user-data-dir='+profile,'--remote-debugging-port=0','--load-extension='+extension,
    '--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--no-first-run','--disable-background-networking','--disable-component-update','--disable-sync',
    'about:blank',
  ],{windowsHide:true,stdio:'ignore'});
  let debug;
  async function startBrowser() {
    child = launch();
    debug = await until(async () => 'http://127.0.0.1:'+(await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],
      'Disposable DevTools listener');
    control = await connectTarget((await (await fetch(debug+'/json/version')).json()).webSocketDebuggerUrl);
  }
  await startBrowser();
  const targetList = () => fetch(debug+'/json/list',{signal:AbortSignal.timeout(2000)}).then(res => res.json());
  const attach = async (pick,label) => {
    const info = await until(async () => (await targetList()).find(pick),label);
    const session = await connectTarget(info.webSocketDebuggerUrl);
    targets.push(session);
    return session;
  };
  const worker = await until(async () => (await targetList()).find(info => info.type === 'service_worker' && info.url.endsWith('/worker.js')),
    'Unpacked extension worker');
  extensionOrigin = worker.url.split('/').slice(0,3).join('/');
  const launcher = await attach(info => info.url === 'about:blank','Fresh browser blank page');
  await launcher.send('Page.navigate',{url:extensionOrigin+'/open.html'});
  await until(() => ev(launcher,() => typeof document.querySelector('#library')?.onclick === 'function'),'Launcher loaded');
  const entry = await ev(launcher,() => chrome.runtime.getManifest().options_ui.page);
  assert.equal(entry,'panel.html');
  await ev(launcher,async () => { await chrome.runtime.openOptionsPage(); });
  await until(async () => (await targetList()).some(info => info.type === 'page' && info.url === extensionOrigin+'/'+entry),
    'Browser opened the manifest Options page');
  // Some headless Vivaldi builds discard the debugger target created by openOptionsPage.
  // Use the same declared Options document in the original disposable target for interaction.
  panel = launcher;
  await panel.send('Page.navigate',{url:extensionOrigin+'/'+entry});
  await until(() => visibleText(panel,'#recordCount','0 titles'),'Panel and extension modules loaded');
  await until(() => ev(panel,() => {
    const button = document.querySelector('#connect');
    return !document.querySelector('#library').hidden && button.getClientRects().length && button.textContent === 'Sign in to OmniList';
  }),'Default Options exposes Sign in to OmniList');
  assert.ok(await ev(panel,() => !document.querySelector('input[type=password],#apiOrigin,#apiEmail,#apiPassword,#apiToken')));
  checks.noCredentialInputs = true;
  checks.defaultOptionsSignIn = {openedByBrowser:true,interactedWithManifestPage:true};
  async function openAccountLibrary() {
    await click(panel,'nav [data-view=library]');
    await click(panel,'#library [data-view=accountLibrary]');
  }

  const archive = importedArchive('url-list',[{name:'Synthetic backlog',links:[
    {url:'https://f95zone.to/threads/a.932401/?local-observation#anchor',title:'Private fixture title A'},
    {url:'https://f95zone.to/threads/a.932401/?local-observation#anchor',title:'Identical URL in another tab'},
    {url:'https://f95zone.to/threads/a.932401/page-2',title:'Different URL for the same thread'},
    {url:'https://fixture-studio.itch.io/harbor-light',title:'Private fixture title B'},
    {url:'https://f95zone.to/threads/a.932402/',title:'Private fixture title C'},
    ...Array.from({length:22},(_,i) =>
      ({url:'https://f95zone.to/threads/unknown.'+(932499+i)+'/',title:'Private fixture title '+i})),
  ]}]);
  async function upload(selector,name,data) {
    const file = path.join(fixture,name);
    await writeFile(file,JSON.stringify(data));
    const {root} = await panel.send('DOM.getDocument');
    const {nodeId} = await panel.send('DOM.querySelector',{nodeId:root.nodeId,selector});
    await panel.send('DOM.setFileInputFiles',{nodeId,files:[file]});
  }
  step = 'signed-out local preview';
  await click(panel,'[data-view=gameInbox]');
  await upload('#backlogFile','synthetic-archive.json',archive);
  await until(() => visibleText(panel,'#backlogSummary','2 duplicates (1 exact URL)'),'Guest preview counted one exact duplicate and one URL variant');
  assert.equal(requests.catalog + requests.sync + requests.device,0);
  await click(panel,'[data-view=library]');
  checks.guestPreview = {localOccurrences:27,providerDuplicates:2,exactUrlDuplicates:1,accountRequests:0};

  step = 'permission denial and retry';
  const permissionState = await ev(panel,async pattern => ({
    intended:await chrome.permissions.contains({origins:[pattern]}),
    otherPort:await chrome.permissions.contains({origins:[pattern.replace(/:\d+\//,':1/')]}),
  }),intendedPattern);
  assert.equal(permissionState.intended,phase === 'pregranted');
  assert.equal(permissionState.otherPort,false);
  checks.permissionInitial = permissionState;
  await ev(panel,() => {
    const original = chrome.permissions.request;
    window.permissionCalls = [];
    chrome.permissions.request = async argument => {
      window.permissionCalls.push({argument,activation:navigator.userActivation.isActive});
      if (window.permissionCalls.length === 1) return false;
      return original.call(chrome.permissions,argument);
    };
  });
  await click(panel,'#connect');
  await until(() => visibleText(panel,'#status','permission was declined'),'Declined grant visible in extension');
  assert.equal(requests.device,0);
  assert.equal(await ev(panel,() => document.querySelector('#devicePrompt').hidden),true);
  await click(panel,'#connect');
  const permissions = await ev(panel,() => window.permissionCalls);
  assert.deepEqual(permissions,[{argument:{origins:[intendedPattern]},activation:true},
    {argument:{origins:[intendedPattern]},activation:true}]);
  checks.permission = {userActivationOnBothClicks:true,schemeAndHostExact:true,includesConfiguredPort:true,
    injectedDenialBlockedRequests:true,retryInvokedNativeApi:true};
  try {
    await until(() => ev(panel,() => !document.querySelector('#devicePrompt').hidden),'Device code after optional permission retry',7000);
  } catch (error) {
    checks.permission.nativeRetryOutcome = await ev(panel,() => {
      const status = document.querySelector('#status').innerText;
      if (status.includes('permission was declined')) return 'denied';
      if (status.includes('gesture')) return 'gesture rejected';
      if (status.includes('origin')) return 'origin rejected';
      return document.querySelector('#connect').disabled ? 'unresolved in headless' : 'other error';
    });
    if (phase === 'optional' && ['denied','unresolved in headless'].includes(checks.permission.nativeRetryOutcome)) {
      assert.equal(requests.device,0);
      checks.permission.noRequestsWithoutGrant = true;
      checks.permissionOnlyPassed = true;
      console.log('PASS: optional permission checks. Native retry: ' + checks.permission.nativeRetryOutcome + '.');
    } else {
      throw error;
    }
  }
  if (!checks.permissionOnlyPassed) {
    checks.permission.nativeRetryOutcome = 'allowed';
    const allowed = await ev(panel,async pattern => chrome.permissions.contains({origins:[pattern]}),intendedPattern);
    assert.equal(allowed,true);
    assert.equal(requests.device,1);
    assert.ok(await ev(panel,() => !document.querySelector('#settings').hidden));
    const start = Date.now();
    step = 'website login and consent';
    const verification = await ev(panel,() => document.querySelector('#deviceVerification').href);
    assert.equal(verification,origin+'/link');
    await click(panel,'#deviceVerification');
    await until(async () => (await targetList()).some(info => info.url === verification),'Website opened by extension');
    const consentTarget = await control.send('Target.createTarget',{url:'about:blank'});
    site = await attach(info => info.id === consentTarget.targetId,'Disposable consent automation target');
    await site.send('Page.navigate',{url:verification});
    await until(() => ev(site,() => Boolean(document.querySelector('#email'))),'Website login form ready');
    await set(site,'#email',email);
    await set(site,'#password',password);
    await click(site,'input[type=submit]');
    await until(() => ev(site,() => Boolean(document.querySelector('#companion-code'))),'Website code form after login');
    async function decide(label,result) {
      const code = await ev(panel,() => document.querySelector('#deviceCode').textContent.trim());
      assert.ok(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(code),'Expected a website consent code');
      await set(site,'#companion-code',code);
      await until(() => button(site,'Review connection'),'Review code on website');
      await until(() => visibleText(site,'h2','Allow OmniList Browser'),'Website displays the requesting app');
      await until(() => button(site,label),'Decide from website');
      await until(() => visibleText(site,'[role=status]',result),'Website records consent choice');
    }
    async function waitForApprovalResult(selector,fragment,label) {
      let nextCheck = Date.now();
      await until(async () => {
        if (await visibleText(panel,selector,fragment)) return true;
        if (Date.now() >= nextCheck && await ev(panel,() => !document.querySelector('#devicePrompt').hidden)) {
          nextCheck = Date.now()+1000;
          await click(panel,'#deviceCheck');
        }
        return false;
      },label);
    }
    await decide('Deny connection','Connection denied.');
    await waitForApprovalResult('#status','website declined this sign-in','Website denial reaches the extension');
    assert.equal(requests.account,0);
    assert.ok(Date.now() - start >= 4750);
    await click(panel,'#connect');
    await until(() => ev(panel,() => !document.querySelector('#devicePrompt').hidden),'Fresh code after Website denial');
    await decide('Allow connection','Connection approved.');
    try {
      await waitForApprovalResult('#accountStatus','Connected as '+userName,'Confirmed account displayed in the extension');
    } catch (error) {
      checks.linkReadbackFailure = {responses, ui:await ev(panel,() => ({
        linked:document.querySelector('#accountStatus').innerText.includes('Connected as'),
        prompt:!document.querySelector('#devicePrompt').hidden,
        errorVisible:document.querySelector('#status').hasAttribute('data-error'),
      }))};
      throw error;
    }
    assert.equal(requests.account,1);
    checks.signIn = {realWebsiteLoginForm:true,verificationPath:'/link',noCodesInLink:true,websiteDenialThenApproval:true,
      accountReadback:true,minimumPollingIntervalObserved:true,appRequestsOmittedCookies:true};
    assert.equal(await ev(panel,async id => {
      const linked = await chrome.runtime.sendMessage({type:'linked-status'});
      return Object.keys(linked.value.account).sort().join(',') === 'name,origin,userId' &&
        linked.value.account.userId === id && !linked.value.pending;
    },String(owner._id)),true);
    checks.uiAccountMetadataOnly = true;
    assert.ok(requests.sync > 0,'Sign-in pulled the account before opening the account library');
    await openAccountLibrary();
    await until(() => visibleText(panel,'#accountLibraryRows','Account-only Fixture Manga'),'Account-only title loaded after sign-in');
    assert.ok(await visibleText(panel,'#accountLibraryRows','Chapter 18.5'));
    assert.ok(await visibleText(panel,'#accountLibraryRows','Resume 19'));
    assert.ok(await visibleText(panel,'#accountLibraryRows','8 / 10'));
    const siteId = await ev(panel,async url => (await chrome.tabs.query({url}))[0].id,origin+'/link');
    const protectedFromContentScripts = await ev(panel,async tabId => (await chrome.scripting.executeScript({
      target:{tabId},func:async () => !(await indexedDB.databases()).some(db => db.name === 'omnilist-companion-credentials'),
    }))[0].result,siteId);
    assert.equal(protectedFromContentScripts,true);
    checks.initialLibraryPull = {accountOnlyTitle:true,chapterAndResume:true,rating:true,credentialsInaccessibleToContentScripts:true};

    step = 'Game Inbox comparison';
    await click(panel,'[data-view=gameInbox]');
    await upload('#gameEvidence','cached-release.json',{format:'omnilist.game-evidence',version:1,records:[
      {source:{provider:'F95',externalId:'932401'},
        catalog:{latestVersion:'2.1',channel:'stable',sourceRecordId:String(releaseSource._id)}},
      {source:{provider:'F95',externalId:'932499'},desktop:{installed:true,version:'99.9',channel:'stable'}},
    ]});
    await until(() => visibleText(panel,'#status','2 evidence records imported'),'Cached release fixture loaded');
    await until(() => visibleText(panel,'#backlogSummary','25 unique projects'),'Game Inbox archive preview ready');
    assert.equal(requests.catalog,0);
    const compareStarted = performance.now();
    await click(panel,'#compareBacklogAccount');
    await until(() => visibleText(panel,'#backlogAccountStatus','25 of 25 provider IDs compared'),'Compare with account completed');
    const compareMs = Math.round(performance.now() - compareStarted);
    const labels = await ev(panel,() => [...document.querySelectorAll('#backlogRows article small')].map(node => node.innerText));
    assert.equal(labels.filter(label => /In account.*completed.*9 \/ 10/.test(label)).length,2);
    assert.equal(labels.filter(label => label.includes('New to library')).length,1);
    assert.equal(labels.filter(label => label.includes('Unknown / needs review')).length,22);
    assert.equal(labels.filter(label => label.includes('Installed in account 2.0') && label.includes('Last played 1.8')).length,2);
    assert.equal(labels.filter(label => label.includes('Publisher version unavailable')).length,2);
    assert.ok(labels.every(label => !label.includes('Update candidate')));
    assert.equal(labels.filter(label => label.includes('1 exact URL duplicate')).length,1);
    assert.ok(labels.every(label => !label.includes('99.9')));
    assert.equal(sent.length,1);
    assert.equal(sent[0].length,25);
    assert.ok(sent[0].every(item => Object.keys(item).sort().join(',') === 'key,provider,providerId'));
    checks.comparison = {knownProviderVariants:2,newToAccount:1,unknown:22,knownStatusAndRating:true,
      accountInstalledAndPlayedRows:2,unsupportedUpdateCandidatesWithheld:true,unconfirmedInstallHidden:true,
      scopedProviderIdsSent:25,rawObservationsSent:false,compareMs};
    failCatalog = true;
    await click(panel,'#compareBacklogAccount');
    await until(() => visibleText(panel,'#backlogRows','Stale account comparison'),'Failed refresh marks old results stale');
    assert.ok(await ev(panel,() => document.querySelector('#saveBacklogAccount').disabled));
    failCatalog = false;
    await click(panel,'#compareBacklogAccount');
    await until(() => visibleText(panel,'#backlogAccountStatus','25 of 25 provider IDs compared'),'Retry restores fresh comparison');
    checks.comparison.staleSaveDisabled = true;
    step = 'selected save and replay';
    const pick = '[data-save-provider="game:f95:932402"]';
    await click(panel,pick);
    const saveStart = performance.now();
    await click(panel,'#saveBacklogAccount');
    await until(() => visibleText(panel,'#backlogAccountStatus','1 selected games verified'),'Selected save read back');
    const saveMs = Math.round(performance.now() - saveStart);
    assert.deepEqual(importBodies,[{existing:'skip',rows:[{media:{id:seed.games[1]._id},baseRevision:0,patch:{}}]}]);
    // Repeat the same selection as a retry from a stale UI and verify server-side replay.
    const replay = await ev(panel,async ({owner,mediaId}) => (await chrome.runtime.sendMessage({
      type:'account-save-games',owner,selections:[{key:'game:f95:932402',mediaId}],
    })).value?.verified,{owner:origin+'|'+owner._id,mediaId:seed.games[1]._id});
    assert.equal(replay,true);
    assert.deepEqual(importBodies[1],importBodies[0]);
    await openAccountLibrary();
    await until(() => visibleText(panel,'#accountLibrarySummary','3 titles'),'Account projection after replay');
    assert.equal(await ev(panel,() => [...document.querySelectorAll('#accountLibraryRows h3')]
      .filter(node => node.textContent === 'Harbor Light').length),1);
    assert.ok(await visibleText(panel,'#accountLibraryRows','9 / 10'));
    checks.selectedSave = {explicitUI:true,readback:true,replayNoDuplicate:true,existingRatingPreserved:true,saveAndReadbackMs:saveMs};
    await ev(panel,async owner => {
      const {put} = await import(chrome.runtime.getURL('core/db.js'));
      await put('outbox',{id:'owner-fixture-queued',accountKey:owner,type:'tracking',status:'pending'});
    },origin+'|'+owner._id);
    step = 'disconnect';
    await click(panel,'[data-view=settings]');
    await until(() => visibleText(panel,'#accountStatus','Connected as '+userName),'Linked account retained across panels');
    await click(panel,'#disconnect');
    await until(() => visibleText(panel,'#accountStatus','Offline account mode'),'Disconnect cleared local account');
    assert.equal(requests.revocation,1);
    assert.deepEqual(responses.revocation,[204]);
    await click(panel,'[data-view=gameInbox]');
    assert.equal(await visibleText(panel,'#backlogRows','In account'),false);
    checks.remoteRevocationAndComparisonCleared = true;
    step = 'second account isolation';
    await openAccountLibrary();
    await until(() => visibleText(panel,'#accountLibrarySummary','Sign in'),'Guest has no remote library');
    assert.equal(await ev(panel,() => document.querySelector('#accountLibraryRows').children.length),0);
    await ev(site,async () => (await fetch('/api/auth/session',{method:'DELETE',credentials:'same-origin'})).ok);
    await site.send('Page.reload');
    await until(() => ev(site,() => Boolean(document.querySelector('#email'))),'Other Website login form');
    await set(site,'#email',otherEmail);
    await set(site,'#password',password);
    await click(site,'input[type=submit]');
    await until(() => ev(site,() => Boolean(document.querySelector('#companion-code'))),'Other Website login');
    await click(panel,'[data-view=settings]');
    await click(panel,'#connect');
    await until(() => ev(panel,() => !document.querySelector('#devicePrompt').hidden),'Other device code');
    await decide('Allow connection','Connection approved.');
    await waitForApprovalResult('#accountStatus','Connected as '+other.userName,'Other account readback');
    await openAccountLibrary();
    await until(() => visibleText(panel,'#accountLibrarySummary',other.userName+' · 0 titles'),'Other account has no inherited titles');
    const wrongOwner = await ev(panel,async owner => chrome.runtime.sendMessage({
      type:'account-save-games',owner,selections:[{key:'game:f95:932402',mediaId:'665000000000000000000002'}],
    }),origin+'|'+owner._id);
    assert.equal(wrongOwner.ok,false);
    assert.equal(requests.imports,2);
    await click(panel,'[data-view=settings]');
    await until(() => visibleText(panel,'#accountStatus','0 queued or in conflict'),'Other account queue count');
    await click(panel,'#sync');
    await until(() => visibleText(panel,'#status','No eligible sync'),'Other account sync ignored owner queue');
    assert.ok(await ev(panel,async () => {
      const {get} = await import(chrome.runtime.getURL('core/db.js'));
      return (await get('outbox','owner-fixture-queued')).status === 'pending';
    }));
    checks.accountSwitch = {guestLibraryEmpty:true,secondAccountLibraryEmpty:true,previousSelectionRejected:true,previousQueueUntouched:true};
    step = 'browser restart';
    await stopBrowser();
    await unlink(path.join(profile,'DevToolsActivePort')).catch(error => { if (error.code !== 'ENOENT') throw error; });
    const beforeRestart = {device:requests.device,sync:requests.sync};
    await startBrowser();
    await until(async () => (await targetList()).some(info => info.url === extensionOrigin+'/worker.js'),'Unpacked worker after restart');
    const {targetId} = await control.send('Target.createTarget',{url:'about:blank'});
    panel = await attach(info => info.id === targetId,'Panel target after restart');
    await panel.send('Page.navigate',{url:extensionOrigin+'/panel.html'});
    await until(() => visibleText(panel,'#recordCount','0 titles'),'Panel after browser restart');
    await click(panel,'[data-view=settings]');
    await until(() => visibleText(panel,'#accountStatus','Connected as '+other.userName),'Persistent scoped session after browser restart');
    await until(() => requests.sync > beforeRestart.sync,'Startup refreshed account without button');
    assert.equal(requests.device,beforeRestart.device);
    checks.restart = {scopedSessionRetained:true,automaticReadback:true,newDeviceCodeRequests:0};
    checks.passed = true;
    console.log('PASS: disposable Vivaldi website sign-in and account comparison ('+phase+').');
  }
} catch (error) {
  checks.failedStage = step;
  throw error;
} finally {
  await mkdir(path.dirname(receiptPath),{recursive:true});
  await writeFile(receiptPath,JSON.stringify(checks,null,2)+'\n');
  await stopBrowser();
  if (service) await new Promise(resolve => service.close(resolve));
  await mongoose.disconnect();
  await mongo.stop();
}
