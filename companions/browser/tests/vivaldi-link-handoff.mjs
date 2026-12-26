import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {cp,mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {connectTarget} from './devtools.mjs';
import {prepareDownloadDirectory,setDownloadPolicy} from './vivaldi-downloads.mjs';

assert.ok(!(process.argv.includes('--graphical') && process.argv.includes('--headless')),
  'Choose either graphical or headless Vivaldi.');
const origin = 'http://127.0.0.1:5187';
const capabilities = await (await fetch(origin+'/api/companion/v1/capabilities',{signal:AbortSignal.timeout(4000)})).json();
assert.ok(capabilities.available === true && capabilities.deviceLink === true && capabilities.linkHandoff === true,
  'Run against the agreed disposable Website fixture.');
const username = 'vivaldi-'+randomUUID().slice(0,12);
const email = username+'@example.test';
const password = randomUUID();
const registered = await fetch(origin+'/api/register',{method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({username,email,password}),signal:AbortSignal.timeout(8000)});
assert.equal(registered.status,201,'Disposable account registered');

const testRoot = path.resolve('..','Development Checks');
await mkdir(testRoot,{recursive:true});
const fixture = await mkdtemp(path.join(testRoot,'auto-signin-'));
const extension = path.join(fixture,'extension');
await cp('extension',extension,{recursive:true});
const manifestPath = path.join(extension,'manifest.json');
const manifest = JSON.parse(await readFile(manifestPath,'utf8'));
await writeFile(manifestPath,JSON.stringify({...manifest,host_permissions:[origin+'/*']}));
await writeFile(path.join(extension,'core/website.js'),`export const WEBSITE_ORIGIN = '${origin}';\n`);
const profile = path.join(fixture,'profile');
await prepareDownloadDirectory(profile);
const receipt = {graphical:process.argv.includes('--graphical'),disposableProfile:true,loopbackOnly:true,
  websiteAccessPregranted:true,copiedCodes:false,manualExtensionCredentials:false};
const browser = process.env.VIVALDI_EXE ?? path.join(process.env.LOCALAPPDATA,'Vivaldi/Application/vivaldi.exe');
const child = spawn(browser,[
  receipt.graphical ? '--start-minimized' : '--headless=new','--user-data-dir='+profile,
  '--remote-debugging-port=0','--load-extension='+extension,'--no-first-run','--disable-sync',
  '--disable-background-networking','--disable-component-update',
  '--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','about:blank',
],{windowsHide:true,stdio:'ignore'});
const exited = once(child,'exit');
const sockets = [];
let root;
let stage = 'disposable Vivaldi startup';
async function until(check,label,timeout = 18000) {
  const end = Date.now()+timeout;
  while (Date.now() < end) {
    try { const result = await check(); if (result) return result; } catch { /* Navigation may replace a target. */ }
    await sleep(160);
  }
  throw new Error(label);
}
const ev = (session,fn,arg) => session.evaluate('('+fn.toString()+')('+JSON.stringify(arg ?? null)+')');
const click = (session,selector) => ev(session,selector => {
  const control = document.querySelector(selector);
  if (!control || control.disabled || !control.getClientRects().length) throw Error('Control unavailable');
  control.click();
},selector);
const button = (session,text) => ev(session,text => {
  const control = [...document.querySelectorAll('button')].find(node =>
    node.textContent.trim() === text && !node.disabled && node.getClientRects().length);
  if (!control) return false;
  control.click();
  return true;
},text);
const fill = (session,selector,value) => ev(session,({selector,value}) => {
  const control = document.querySelector(selector);
  control.value = value;
  control.dispatchEvent(new Event('input',{bubbles:true}));
},{selector,value});
const hasText = (session,selector,text) => ev(session,({selector,text}) => document.querySelector(selector)?.innerText.includes(text),
  {selector,text});

try {
  const debug = await until(async () => 'http://127.0.0.1:'+
    (await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'Disposable debugger');
  const targets = () => fetch(debug+'/json/list',{signal:AbortSignal.timeout(2000)}).then(reply => reply.json());
  root = await connectTarget((await (await fetch(debug+'/json/version')).json()).webSocketDebuggerUrl);
  await setDownloadPolicy(root,{graphical:receipt.graphical});
  receipt.downloadPolicy = 'deny';
  async function attach(match,label) {
    const info = await until(async () => (await targets()).find(match),label);
    const connection = await connectTarget(info.webSocketDebuggerUrl);
    sockets.push(connection);
    return connection;
  }
  const worker = await until(async () => (await targets()).find(info => info.type === 'service_worker' && info.url.endsWith('/worker.js')),
    'Unpacked extension worker');
  const panelUrl = new URL('panel.html',worker.url).href;
  const panel = await attach(info => info.url === 'about:blank','Disposable initial tab');
  await panel.send('Page.navigate',{url:new URL('open.html',worker.url).href});
  await until(() => ev(panel,() => typeof document.querySelector('#library')?.onclick === 'function'),'Extension launcher');
  await ev(panel,async () => { await chrome.runtime.openOptionsPage(); });
  await until(async () => (await targets()).some(target => target.url === panelUrl),'Browser opened extension Options');
  await panel.send('Page.navigate',{url:panelUrl});
  await until(() => hasText(panel,'#guestSignIn','Sign in to see your OmniList account library'),'Sign-in guidance on Library');
  assert.ok(await ev(panel,() => !document.querySelector('input[type=password],#apiToken,#apiOrigin')));

  async function startLink() {
    const prior = new Set((await targets()).map(info => info.id));
    await ev(panel,() => {
      window.signInLaunch = null;
      if (window.observeSignInLaunch) return;
      window.observeSignInLaunch = tab => {
        const address = tab.pendingUrl || tab.url || '';
        if (address.includes('/link#omnilist-code=')) window.signInLaunch = address;
      };
      chrome.tabs.onCreated.addListener(window.observeSignInLaunch);
      chrome.tabs.onUpdated.addListener((_id,_change,tab) => window.observeSignInLaunch(tab));
    });
    await until(() => button(panel,'Sign in to OmniList'),'Active extension Sign in button');
    const opened = await until(async () => (await targets()).find(info => info.type === 'page' && !prior.has(info.id) &&
      (info.url === origin+'/link' || info.url.startsWith(origin+'/link#omnilist-code='))),'Sign in opened a new Website consent tab');
    const address = opened.url.includes('#') ? opened.url : await until(() => ev(panel,() => window.signInLaunch),
      'Observe the exact extension-launched navigation');
    const url = new URL(address);
    assert.ok(url.origin === origin && url.pathname === '/link' && !url.search &&
      /^#omnilist-code=[BCDFGHJKLMNPQRSTVWXYZ23456789]{5}-[BCDFGHJKLMNPQRSTVWXYZ23456789]{5}$/.test(url.hash),
    'Native handoff URL contains only the scoped user-code fragment');
    // Vivaldi may detach CDP from tabs opened by extension APIs. Replay the same
    // observed navigation into a debugger-owned tab, using the same profile/cookies.
    const {targetId} = await root.send('Target.createTarget',{url:'about:blank'});
    const site = await attach(info => info.id === targetId,'Disposable consent automation target');
    await site.send('Page.navigate',{url:url.href});
    await until(() => ev(site,() => location.pathname === '/link' && !location.hash && !location.search),'Website cleared the handoff fragment');
    assert.equal(await ev(panel,() => document.querySelector('#deviceManual').hidden &&
      document.querySelector('#deviceCode').textContent === ''),true);
    return site;
  }

  async function review(site,decision) {
    await until(() => ev(site,() => Boolean(document.querySelector('#companion-code')?.value)),
      'Website prefilled the consent code');
    await until(() => button(site,'Review connection'),'Review connection');
    await until(() => hasText(site,'h2','Allow OmniList Browser'),'Explicit consent shown');
    await until(() => button(site,decision),'Choose Website consent decision');
  }
  async function connected() {
    await until(() => hasText(panel,'#deviceResult','Connected.'),'Extension linked automatically',25000);
    assert.ok(await hasText(panel,'#accountStatus','Connected as '+username));
  }
  async function disconnect() {
    await click(panel,'#disconnect');
    await until(() => hasText(panel,'#accountStatus','Offline account mode'),'Extension disconnected');
  }

  stage = 'fresh Website login and approval';
  let site = await startLink();
  await until(() => ev(site,() => Boolean(document.querySelector('#email'))),'Signed-out Website login form');
  await fill(site,'#email',email);
  await fill(site,'#password',password);
  await click(site,'input[type=submit]');
  await review(site,'Allow connection');
  await until(() => hasText(site,'[role=status]','Connection approved'),'Website approval confirmation');
  await connected();
  receipt.nativeTabOpened = true;
  receipt.consentTestReattachedInSameProfile = true;
  await click(panel,'nav [data-view=library]');
  await click(panel,'#library [data-view=accountLibrary]');
  await until(() => hasText(panel,'#accountLibrarySummary',username),'Account library readback');
  await click(panel,'nav [data-view=settings]');
  await disconnect();
  receipt.signedOut = {normalWebsiteLogin:true,codePreservedThroughLogin:true,explicitConsent:true,automaticReadback:true};

  stage = 'signed-in denial, cancellation and retry';
  site = await startLink();
  await review(site,'Deny connection');
  await until(() => hasText(panel,'#deviceResult','was denied'),'Extension shows denial automatically');
  assert.ok(await hasText(panel,'#accountStatus','Offline account mode'));
  await startLink();
  await click(panel,'#deviceCancel');
  await until(() => hasText(panel,'#deviceResult','canceled'),'Extension cancels pending sign-in');
  site = await startLink();
  await review(site,'Allow connection');
  assert.ok(await ev(site,() => !document.querySelector('#email')));
  await connected();
  await disconnect();
  receipt.signedIn = {websiteSessionReused:true,explicitDenial:true,cancel:true,retry:true,automaticConnection:true,disconnect:true};
  receipt.passed = true;
} catch (error) {
  receipt.failedStage = stage;
  throw error;
} finally {
  await mkdir('artifacts',{recursive:true});
  await writeFile(path.join('artifacts','vivaldi-auto-signin.json'),JSON.stringify(receipt,null,2)+'\n');
  for (const socket of sockets) socket.close();
  if (root) {
    await Promise.race([root.send('Browser.close').catch(() => {}),sleep(1500)]);
    root.close();
  }
  if (child.exitCode === null) {
    await Promise.race([exited,sleep(5000)]);
    if (child.exitCode === null) child.kill();
  }
}
console.log(JSON.stringify(receipt,null,2));
