import {linkedAccount,linkedStatus,accountOperation} from './linked-account.js';
import {accountKey} from './account-scope.js';
import {parseOffscreen} from './parser-service.js';
import {WEBSITE_ORIGIN} from './website.js';

const site='https://f95zone.to/*';
const key='f95DesktopAssistance';
const alarm='f95-assistance';
const pending='f95BrowserApproval';
const nonce=id=>typeof id==='string'&&/^[a-f0-9]{32}$/.test(id);
const permitted=()=>chrome.permissions.contains({origins:[site]});
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const stored=async()=>(await chrome.storage.local.get(key))[key];
const current=async()=>{
  const {account}=await linkedStatus();
  return account&&accountKey(account);
};
const update=()=>chrome.runtime.sendMessage({type:'f95-assistance-changed'}).catch(()=>{});
let run, lastState='idle';

// Refresh credentials only under the account lock. Never hold that lock over
// a long poll or a provider request, so sync and sign-out remain responsive.
async function send(owner,action,payload,signal) {
  const account=await accountOperation(linkedAccount);
  if (owner!==accountKey(account)||account.origin!==WEBSITE_ORIGIN) throw Error('Your OmniList account changed.');
  const timeout=AbortSignal.timeout(action==='listen'?25500:8000);
  const response=await fetch(WEBSITE_ORIGIN+'/api/companion/v1/f95-browser/'+action,{
    method:'POST',credentials:'omit',redirect:'error',cache:'no-store',
    signal:signal?AbortSignal.any([timeout,signal]):timeout,
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+account.token,'X-OmniList-Owner':account.userId},
    body:JSON.stringify(payload)
  });
  if (!response.ok) throw Object.assign(Error('Desktop connection expired. Start again in Desktop.'),{status:response.status});
  return response.json();
}

async function active(pair) {
  const entry=await stored();
  return entry?.pair===pair&&entry.owner===await current()&&await permitted();
}

async function forget(pair) {
  if (run?.pair===pair) { run.controller.abort(); run=undefined; }
  if ((await stored())?.pair!==pair) return;
  await chrome.storage.local.remove(key);
  await chrome.alarms.clear(alarm);
  lastState='idle';
  await update();
}
// Called inside the device lock. Revoking the OmniList device already
// invalidates the pairing, so this path must not reacquire that lock.
export async function forgetAssistance() {
  const entry=await stored();
  if (entry) await forget(entry.pair);
  await chrome.storage.session.remove(pending);
}
export async function disableAssistance() {
  const entry=await stored();
  if (!entry) return;
  await forget(entry.pair);
  if (entry.owner===await current()) await send(entry.owner,'stop',{pair:entry.pair}).catch(()=>{});
}

export async function assistanceStatus() {
  const entry=await stored();
  if (!entry||entry.owner!==await current()||!await permitted()) return {enabled:false};
  return {enabled:true,memberId:entry.memberId,state:lastState};
}

async function serve(entry,signal) {
  const {pair,owner,memberId}=entry;
  let failures=0;
  while (!signal.aborted && await active(pair)) {
    try {
      const task=await send(owner,'listen',{pair},signal);
      if (signal.aborted) break;
      if (task.state==='unavailable') return forget(pair);
      if (task.state==='pending') { await pause(700); continue; }
      if (task.state==='idle') { failures=0; continue; }
      if (task.state!=='lookup'||!nonce(task.id)||!await active(pair)) break;
      let response;
      if (task.memberId!==memberId) response={failure:'member_mismatch'};
      else {
        const {operation,args}=task;
        response=await parseOffscreen({type:'f95-approved-read',operation,args,memberId});
      }
      if (signal.aborted||!await active(pair)) break;
      if (!response) response={failure:'unavailable'};
      await send(owner,'result',{id:task.id,pair,...response},signal);
      failures=0;
      const state=response.failure||'active';
      if (state!==lastState) { lastState=state; await update(); }
    } catch (error) {
      if (signal.aborted) break;
      if (error.status===401||error.status===403) return forget(pair);
      // Network failures and closed lookups never trigger a second provider read.
      await pause(Math.min(30000,1000*2**Math.min(5,failures++)));
    }
  }
}
export async function resumeAssistance() {
  const entry=await stored();
  if (!entry) return;
  if (!await active(entry.pair)) return forget(entry.pair);
  if (run?.pair===entry.pair) return;
  run?.controller.abort();
  const currentRun=run={pair:entry.pair,controller:new AbortController()};
  await chrome.alarms.create(alarm,{periodInMinutes:1});
  void serve(entry,currentRun.controller.signal).catch(()=>{}).finally(()=>{
    if (run===currentRun) run=undefined;
  });
}

async function handoff(id,sender) {
  if (!nonce(id)||sender.frameId!==0||sender.tab?.incognito||!sender.tab?.id||
      sender.url!==WEBSITE_ORIGIN+'/f95-connect#'+id) return;
  const {account}=await linkedStatus();
  if (!account) return;
  const owner=accountKey(account);
  const response=await send(owner,'claim',{id});
  if (response.state!=='confirm'||await current()!==owner) return;
  const tab=await chrome.tabs.get(sender.tab.id);
  if (tab.url!==sender.url||tab.pendingUrl&&tab.pendingUrl!==sender.url) {
    await send(owner,'decide',{id,failure:'declined'});
    return;
  }
  await chrome.storage.session.set({[pending]:{owner,id,tab:tab.id,expires:Date.now()+175000,
    name:account.name,expected:response.memberId}});
  await chrome.tabs.update(tab.id,{url:chrome.runtime.getURL('f95-connect.html')});
}

async function approval(action,sender) {
  const item=(await chrome.storage.session.get(pending))[pending];
  if (!item||item.tab!==sender.tab?.id||item.expires<=Date.now()||item.owner!==await current())
    throw Error('This request expired. Return to Desktop and start again.');
  if (action==='show') return {state:'confirm',name:item.name,expected:item.expected};
  let decision={failure:'declined'};
  if (action==='allow'&&await permitted()) {
    const check=await parseOffscreen({type:'f95-approved-read',operation:'member',memberId:item.expected,args:{}});
    if (!check) throw Error('The browser could not check F95. You can use Desktop instead.');
    if (['login_required','site_challenge','member_mismatch','member_unavailable','access_denied','request_interrupted'].includes(check.failure))
      return {state:check.failure,expected:item.expected};
    decision=check.failure?{failure:check.failure,...(check.retryAfter&&{retryAfter:check.retryAfter})}:{memberId:check.memberId};
  }
  if (item.id!==(await chrome.storage.session.get(pending))[pending]?.id) throw Error('This request is no longer active.');
  const reply=await send(item.owner,'decide',{id:item.id,...decision});
  await chrome.storage.session.remove(pending);
  if (reply.state==='ready'&&nonce(reply.pair)&&reply.memberId===decision.memberId&&item.owner===await current()&&await permitted()) {
    const old=await stored();
    if (old) await forget(old.pair);
    await chrome.storage.local.set({[key]:{owner:item.owner,pair:reply.pair,memberId:reply.memberId}});
    await resumeAssistance();
    await update();
  }
  return {state:reply.state,memberId:reply.memberId};
}

export function registerAssistance() {
  const resume=()=>void resumeAssistance().catch(()=>{});
  chrome.runtime.onMessage.addListener((message,sender,respond)=>{
    if (sender.id!==chrome.runtime.id) return false;
    if (message?.type==='f95-handoff') {
      void handoff(message.id,sender).catch(()=>{});
      return false;
    }
    if (sender.url!==chrome.runtime.getURL('f95-connect.html')||message?.type!=='f95-approval'||
      !['show','allow','decline'].includes(message.action)) return false;
    void approval(message.action,sender).then(respond,e=>respond({state:'error',message:e.message}));
    return true;
  });
  chrome.tabs.onRemoved.addListener(tabId=>{
    void (async()=>{
      const item=(await chrome.storage.session.get(pending))[pending];
      if (item?.tab!==tabId) return;
      await chrome.storage.session.remove(pending);
      await send(item.owner,'decide',{id:item.id,failure:'declined'});
    })().catch(()=>{});
  });
  chrome.permissions.onRemoved.addListener(()=>{
    void permitted().then(ok=>ok?null:disableAssistance()).catch(()=>{});
  });
  chrome.alarms.onAlarm.addListener(event=>{if (event.name===alarm) resume();});
  chrome.runtime.onStartup.addListener(resume);
  resume();
}
