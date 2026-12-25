import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {connectTarget} from './devtools.mjs';

const origin = 'https://omnilist-mevn.herokuapp.com';
const extension = path.resolve(process.env.OMNILIST_BROWSER_UPDATE ?? 'extension');
const output = path.resolve('artifacts/production-options-1.0.2-results.json');
const receipt = {origin,checkedAt:new Date().toISOString(),headless:true,disposableProfile:true,accountWrites:false,credentialsEntered:false};
const open = [];
let child, controller, exited;
let stage = 'public Website readiness';

async function wait(check,label) {
  const deadline = Date.now()+18000;
  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result) return result;
    } catch { /* Browser targets can change during navigation. */ }
    await sleep(160);
  }
  throw new Error(label);
}
const evaluate = (target,code,value) => target.evaluate('('+code.toString()+')('+JSON.stringify(value ?? null)+')');
const click = (target,selector) => evaluate(target,selector => document.querySelector(selector).click(),selector);

async function run() {
  const readiness = await fetch(origin+'/api/companion/v1/capabilities',{credentials:'omit',redirect:'error',
    cache:'no-store',signal:AbortSignal.timeout(12000)});
  const value = await readiness.json().catch(() => null);
  receipt.readiness = {httpStatus:readiness.status,json:Boolean(value),available:value?.available === true,
    deviceLink:value?.deviceLink === true};

  stage = 'shipped manifest and Vivaldi Options';
  const manifest = JSON.parse(await readFile(path.join(extension,'manifest.json'),'utf8'));
  assert.equal(manifest.version,'1.0.2');
  assert.deepEqual(manifest.host_permissions,[origin+'/*']);
  const profile = await mkdtemp(path.join(tmpdir(),'omnilist-production-options-'));
  const browser = process.env.VIVALDI_EXE ?? path.join(process.env.LOCALAPPDATA,'Vivaldi/Application/vivaldi.exe');
  child = spawn(browser,[
    '--headless=new','--user-data-dir='+profile,'--remote-debugging-port=0','--load-extension='+extension,
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE omnilist-mevn.herokuapp.com',
    '--disable-quic','--no-first-run','--disable-background-networking','--disable-component-update','about:blank',
  ],{windowsHide:true,stdio:'ignore'});
  exited = once(child,'exit');
  const debug = await wait(async () => 'http://127.0.0.1:' +
    (await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'Vivaldi DevTools listener');
  const targets = () => fetch(debug+'/json/list',{signal:AbortSignal.timeout(1500)}).then(reply => reply.json());
  controller = await connectTarget((await (await fetch(debug+'/json/version')).json()).webSocketDebuggerUrl);
  async function attach(pick,label) {
    const info = await wait(async () => (await targets()).find(pick),label);
    const connection = await connectTarget(info.webSocketDebuggerUrl);
    open.push(connection);
    return connection;
  }
  const worker = await wait(async () => (await targets()).find(target =>
    target.type === 'service_worker' && target.url.endsWith('/worker.js')),'Shipped extension worker');
  const page = await attach(target => target.url === 'about:blank','Disposable launcher target');
  await page.send('Page.navigate',{url:new URL('open.html',worker.url).href});
  await wait(() => evaluate(page,() => typeof document.querySelector('#library')?.onclick === 'function'),'Launcher loaded');
  const options = new URL(manifest.options_ui.page,worker.url).href;
  await evaluate(page,async () => { await chrome.runtime.openOptionsPage(); });
  await wait(async () => (await targets()).some(target => target.url === options),'Vivaldi opened Options');
  await page.send('Page.navigate',{url:options});
  await wait(() => evaluate(page,() => {
    const signIn = document.querySelector('#connect');
    return signIn?.getClientRects().length && signIn.textContent.trim() === 'Sign in to OmniList';
  }),'Sign in to OmniList is visible in Options');
  assert.equal(await evaluate(page,async origin => {
    const {WEBSITE_ORIGIN} = await import(chrome.runtime.getURL('core/website.js'));
    return WEBSITE_ORIGIN === origin && await chrome.permissions.contains({origins:[origin+'/*']});
  },origin),true);
  receipt.optionsVerified = true;
  if (!readiness.ok || !receipt.readiness.available || !receipt.readiness.deviceLink) {
    receipt.outcome = 'Public readiness unavailable. The browser pairing flow was not started.';
    return;
  }

  stage = 'live anonymous pairing handoff';
  await click(page,'#connect');
  await wait(() => evaluate(page,() => {
    const prompt = document.querySelector('#devicePrompt');
    return !prompt.hidden && /^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(document.querySelector('#deviceCode').textContent.trim());
  }),'Website issued a pairing code');
  const link = await evaluate(page,() => document.querySelector('#deviceVerification').href);
  assert.equal(link,origin+'/link');
  await click(page,'#deviceVerification');
  await wait(async () => (await targets()).some(target => target.url === link),'Vivaldi opened the live Website Link page');
  const {targetId} = await controller.send('Target.createTarget',{url:'about:blank'});
  const consent = await attach(target => target.id === targetId,'Disposable Website automation target');
  await consent.send('Page.navigate',{url:link});
  await wait(() => evaluate(consent,() => Boolean(document.querySelector('input[type=email],input[autocomplete=username]'))),
    'Live Website Link login form rendered');
  await click(page,'#deviceCancel');
  await wait(() => evaluate(page,() => document.querySelector('#devicePrompt').hidden),'Extension cleared the cancelled pairing');
  receipt.liveHandoff = {pairingCodeIssued:true,websitePath:'/link',loginFormRendered:true,pairingCancelledLocally:true};
  receipt.outcome = 'Verified anonymous account-link entry and Website handoff.';
}

try {
  await run();
} catch (error) {
  receipt.failedStage = stage;
  throw error;
} finally {
  await mkdir(path.dirname(output),{recursive:true});
  await writeFile(output,JSON.stringify(receipt,null,2)+'\n');
  for (const target of open) target.close();
  if (controller) {
    await Promise.race([controller.send('Browser.close').catch(() => {}),sleep(1500)]);
    controller.close();
  }
  if (child?.exitCode === null) {
    await Promise.race([exited,sleep(5000)]);
    if (child.exitCode === null) child.kill();
  }
}
console.log(JSON.stringify(receipt,null,2));
