// Disposable browser driver shared by the coordinated acceptance exercises.
// The caller supplies synthetic pages; the proxy never forwards unknown traffic.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {cp,mkdir,readFile,unlink,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {connectTarget} from './devtools.mjs';
import {interceptExport,prepareDownloadDirectory,setDownloadPolicy} from './vivaldi-downloads.mjs';
import {startReviewedReadingProxy} from './reader-proxy.mjs';

export async function pilotBrowser({directory,origin,pages,email,password,gate,personal=false,automatic=true,assist=false}) {
  const extension=path.join(directory,'extension'), profiles=new Set();
  if (personal) {
    assert.ok(/^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}$/.test(origin)&&new URL(origin).origin===origin);
    execFileSync(process.execPath,['tools/prepare-personal.mjs','--origin',origin,'--output',extension],
      {windowsHide:true,stdio:'pipe'});
  } else await cp('extension',extension,{recursive:true,force:false,errorOnExist:true});
  const manifestPath=path.join(extension,'manifest.json');
  const manifest=JSON.parse(await readFile(manifestPath,'utf8'));
  if (personal) {
    assert.deepEqual(manifest.host_permissions,[origin+'/*']);
    assert.equal(JSON.parse(await readFile(path.join(extension,'reader-pacing.json'),'utf8')),null);
    assert.ok(!manifest.permissions.includes('webRequest'));
  } else {
    manifest.host_permissions=[origin+'/*','https://mangak.io/*'];
    if (assist) {
      assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
      manifest.host_permissions.push('https://f95zone.to/*');
      const script=manifest.content_scripts.find(s=>s.js.includes('f95-handoff.js'));
      assert.deepEqual(script.matches,['https://omnilist-mevn.herokuapp.com/f95-connect']);
      script.matches=['http://127.0.0.1/f95-connect'];
    }
    manifest.permissions.push('webRequest');
    manifest.optional_permissions=manifest.optional_permissions.filter(p=>p!=='webRequest');
    await writeFile(manifestPath,JSON.stringify(manifest));
    await writeFile(path.join(extension,'core/website.js'),'export const WEBSITE_ORIGIN='+JSON.stringify(origin)+';');
    await writeFile(path.join(extension,'reader-pacing.json'),JSON.stringify({source:'https://mangak.io',approvalRef:'isolated-fixture',
      minimumIntervalMs:50,burstRequests:null,burstPauseMs:0,adaptive:{initialIntervalMs:50}}));
  }
  const proxy=await startReviewedReadingProxy(directory,pages);
  let panel,control,profile,child,fetchTargets,worker,allowedDialog,acknowledged=0,dialogCount=0,dialogType;
  const sockets=[];
  async function until(work,label,ms=18000) {
    gate(label);
    const end=Date.now()+ms;
    do {
      try {const result=await work(); if (result) return result;} catch { /* Vivaldi may still be navigating. */ }
      await sleep(125);
    } while (Date.now()<end);
    throw Error('Timed out');
  }
  const ev=(fn,arg,target=panel)=>target.evaluate('('+fn.toString()+')('+JSON.stringify(arg??null)+')');
  const text=selector=>ev(selector=>document.querySelector(selector)?.textContent,selector);
  const click=(selector,target)=>ev(selector=>{
    const el=document.querySelector(selector);
    if (!el?.getClientRects().length||el.disabled||el.closest('[hidden]')) throw Error('Control unavailable');
    el.click();
  },selector,target);
  const press=async(container,label)=>{
    const point=await ev(({container,label})=>{
      const el=[...document.querySelectorAll(container+' button')].find(b=>b.textContent===label);
      if (!el) throw Error('Action missing');
      if (!el.getClientRects().length) throw Error('Action hidden');
      if (el.disabled) throw Error('Action disabled');
      el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
      const region=el.closest('.scroll');
      if (region&&el.getBoundingClientRect().bottom>region.getBoundingClientRect().bottom) {
        region.scrollTop+=el.getBoundingClientRect().top-region.getBoundingClientRect().top-region.clientHeight/2;
      }
      const rect=el.getBoundingClientRect(), x=rect.left+rect.width/2,y=rect.top+rect.height/2;
      if (document.elementFromPoint(x,y)!==el) return {covered:[x,y,Number(el.closest('details')?.open),
        region?.scrollTop,region?.clientHeight,region?.scrollHeight].map(Math.round)};
      return {x,y};
    },{container,label});
    if (point.covered) {
      gate('covered control '+point.covered.join(' '));
      throw Error('Control hit test failed');
    }
    for (const type of ['mousePressed','mouseReleased']) {
      await panel.send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
    }
  };
  const select=(selector,value)=>ev(({selector,value})=>{
    const el=document.querySelector(selector);
    if (!el.getClientRects().length) throw Error('Selection unavailable');
    if (Array.isArray(value)) {
      for (const option of el.options) option.selected=value.includes(option.value);
      if (el.selectedOptions.length!==value.length) throw Error('A tab is missing');
    } else {
      el.value=value;
      if (el.value!==value) throw Error('Option missing');
    }
    el.dispatchEvent(new Event('input',{bubbles:true}));
    el.dispatchEvent(new Event('change',{bubbles:true}));
  },{selector,value});
  const db=(table)=>ev(async table=>(await import('./core/db.js')).all(table),table);
  const message=(type,fields={})=>ev(async({type,fields})=>{
    const {message,currentOwnerKey}=await import('./ui.js');
    return message(type,{owner:await currentOwnerKey(),...fields});
  },{type,fields});
  const tabs=()=>ev(()=>chrome.tabs.query({}));
  async function file(selector,name,value) {
    assert.equal(path.basename(name),name);
    const target=path.join(directory,name);
    await writeFile(target,JSON.stringify(value),{flag:'wx'});
    const {root}=await panel.send('DOM.getDocument');
    const {nodeId}=await panel.send('DOM.querySelector',{nodeId:root.nodeId,selector});
    await panel.send('DOM.setFileInputFiles',{nodeId,files:[target]});
  }
  async function captureExport(work) {
    if (personal) {
      const before=await ev(async()=>(await chrome.downloads.search({})).map(item=>item.id));
      await work();
      const filename=await until(()=>ev(async before=>(await chrome.downloads.search({})).find(item=>
        !before.includes(item.id)&&item.byExtensionId===chrome.runtime.id&&item.state==='complete'&&item.exists)?.filename,before),
      'private download');
      assert.equal(path.dirname(path.resolve(filename)),profile+'-downloads');
      return JSON.parse(await readFile(filename,'utf8'));
    }
    await ev(()=>{window.fixtureExport=null;});
    await work();
    const raw=await until(()=>ev(()=>window.fixtureExport?.text),'JSON export');
    return JSON.parse(raw);
  }
  async function connect(info) {
    const socket=await connectTarget(info.webSocketDebuggerUrl);
    sockets.push(socket);
    return socket;
  }
  async function stop() {
    for (const socket of sockets.splice(0)) socket.close();
    if (control) {
      await Promise.race([control.send('Browser.close').catch(()=>{}),sleep(1000)]);
      control.close();
      control=undefined;
    }
    if (child?.exitCode===null) {
      await Promise.race([once(child,'exit'),sleep(5000)]);
      if (child.exitCode===null) {
        const done=once(child,'exit');
        child.kill();
        await done;
      }
    }
    if (profile) await unlink(path.join(profile,'DevToolsActivePort')).catch(()=>{});
  }
  async function launch(name,signIn=false,fixture,openTabs=[]) {
    gate('isolated Vivaldi startup');
    assert.ok(['first','second'].includes(name));
    profile=path.join(directory,name);
    if (!profiles.has(name)) {
      await mkdir(profile);
      await prepareDownloadDirectory(profile);
      profiles.add(name);
    }
    child=spawn(process.env.VIVALDI_EXE,[
      '--headless=new','--user-data-dir='+profile,'--enable-automation','--remote-debugging-port=0','--load-extension='+extension,
      ...(process.env.OMNILIST_BROWSER_SHOTS?['--window-size=1250,2600']:[]),
      '--disable-background-networking','--no-first-run','--disable-component-update','--disable-sync','--disable-quic',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--proxy-server=http://127.0.0.1:'+proxy.port,
      '--ignore-certificate-errors-spki-list='+proxy.spki,'about:blank'],{windowsHide:true,stdio:'ignore'});
    const port=await until(async()=>Number((await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0]),'debug listener');
    assert.ok(Number.isSafeInteger(port)&&port>0&&port<=65535);
    const endpoint='http://127.0.0.1:'+port;
    const fetchDebug=async path=>await (await fetch(endpoint+path,{redirect:'error'})).json();
    fetchTargets=()=>fetchDebug('/json/list');
    const info=await fetchDebug('/json/version');
    const root=await connectTarget(info.webSocketDebuggerUrl);
    const args=(await root.send('Browser.getBrowserCommandLine')).arguments;
    assert.ok(args.includes('--user-data-dir='+profile)&&args.includes('--load-extension='+extension));
    control=root;
    await setDownloadPolicy(control,personal?{downloads:profile+'-downloads',realDownloads:true}:undefined);
    worker=await until(async()=>(await fetchTargets()).find(t=>t.type==='service_worker'&&t.url.endsWith('/worker.js')),'extension worker');
    const target=await until(async()=>(await fetchTargets()).find(t=>t.url==='about:blank'&&t.type==='page'),'empty disposable tab');
    gate('panel target connection');
    panel=await connect(target);
    gate('panel navigation');
    await panel.send('Page.navigate',{url:new URL('panel.html',worker.url).href});
    await until(async()=>Boolean(await text('#libraryTarget')),'visible panel');
    if (fixture) {
      // Only the caller's disposable API is allowed to receive its fixture token.
      assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal(signIn,false);
      if (openTabs.length) await createTabs(openTabs);
      if (!automatic) await ev(async owner=>{
        const {put}=await import('./core/db.js');
        await put('settings',{id:'automatic-link-preference|'+owner,enabled:false});
      },origin+'|'+fixture.owner);
      await ev(async account=>chrome.storage.session.set({account}),{
        auth:'device',origin,userId:fixture.owner,token:fixture.browser,name:'Disposable reader',expiresAt:Date.now()+600000,
      });
      await panel.send('Page.reload');
      await until(async()=>(await text('#accountStatus'))?.includes('Connected as'),'synthetic device');
    }
    gate('enable panel events');
    await panel.send('Page.enable');
    await panel.send('Emulation.setDeviceMetricsOverride',{width:360,height:880,deviceScaleFactor:1,mobile:false});
    await panel.send('Emulation.setFocusEmulationEnabled',{enabled:true});
    panel.on('Page.javascriptDialogOpening',event=>{
      dialogCount++;
      dialogType=event.type==='confirm'?'confirm':'other';
      const expected=event.type==='confirm'&&allowedDialog&&event.message.startsWith(allowedDialog.label);
      const accept=expected&&allowedDialog.accept;
      if (expected) acknowledged++;
      allowedDialog=undefined;
      void panel.send('Page.handleJavaScriptDialog',{accept:Boolean(accept)}).catch(()=>{});
    });
    if (!personal) await interceptExport(panel);
    await click('nav [data-view=settings]');
    if (signIn) {
      await until(async()=>(await text('#accountStatus')).includes('Offline'),'signed out');
      await ev(()=>chrome.tabs.onCreated.addListener(tab=>{
        if (tab.pendingUrl?.includes('/link#')) window.handoff=tab.pendingUrl;
      }));
      if (personal) await press('header','Sign in to OmniList');
      else await click('#connect');
      const link=await until(()=>ev(()=>window.handoff),'Website handoff');
      assert.ok(link.startsWith(origin+'/link#omnilist-code='));
      // Continue the exact handoff in a disposable target; Vivaldi may detach the original.
      const {targetId}=await control.send('Target.createTarget',{url:'about:blank'});
      const web=await connect(await until(async()=>(await fetchTargets()).find(t=>t.id===targetId),'Website target'));
      await web.send('Page.navigate',{url:link});
      await until(()=>ev(()=>Boolean(document.querySelector('#email')),null,web),'Website sign in');
      assert.equal(await ev(()=>location.origin,null,web),origin);
      await ev(({email,password})=>{
        for (const [selector,value] of [['#email',email],['#password',password]]) {
          const el=document.querySelector(selector);
          el.value=value;
          el.dispatchEvent(new Event('input',{bubbles:true}));
        }
      },{email,password},web);
      await click('input[type=submit]',web);
      for (const label of ['Review connection','Allow connection']) await until(()=>ev(label=>{
        const button=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===label&&!b.disabled&&b.getClientRects().length);
        if (button) {button.click();return true;}
      },label,web),label);
    }
    await until(async()=>{
      if ((await text('#accountStatus')).includes('Connected as')) return true;
      if (signIn) await ev(()=>{const b=document.querySelector('#deviceCheck');if (b?.getClientRects().length) b.click();});
    },'connected panel');
    await ev(async()=>{const tab=await chrome.tabs.getCurrent();await chrome.tabs.update(tab.id,{active:true});});
  }
  async function createTabs(urls) {
    gate('synthetic tabs');
    for (const url of urls) assert.ok(pages.has(url.split('#')[0]));
    const ids=await ev(async urls=>{
      const current=await chrome.tabs.getCurrent();
      const ids=[];
      for (const url of urls) ids.push((await chrome.tabs.create({url,windowId:current.windowId,active:false})).id);
      return ids;
    },urls);
    await until(()=>ev(async({ids,urls})=>(await Promise.all(ids.map(id=>chrome.tabs.get(id)))).every((tab,i)=>
      tab.status==='complete'&&!tab.pendingUrl&&tab.url===urls[i]&&tab.active===false),{ids,urls}),'all synthetic pages complete');
    return ids;
  }
  async function group(tabIds,title,color) {
    gate('named group');
    return ev(async({tabIds,title,color})=>{
      const groupId=await chrome.tabs.group({tabIds});
      await chrome.tabGroups.update(groupId,{title,color});
      return groupId;
    },{tabIds,title,color});
  }
  async function confirm(label,work,accept=true) {
    const before=acknowledged, shown=dialogCount;
    gate('confirmation '+(before+1));
    await panel.send('Page.bringToFront');
    await ev(async()=>{
      const tab=await chrome.tabs.getCurrent();
      await chrome.windows.update(tab.windowId,{focused:true});
      await chrome.tabs.update(tab.id,{active:true});
    });
    allowedDialog={label,accept};
    await work();
    const state=await ev(()=>[document.visibilityState==='visible'?1:0,document.hasFocus()?1:0,
      !!document.querySelector('#status[data-error]')?1:0,typeof window.confirm==='function'?1:0].join(''));
    const event=dialogCount>shown?dialogType:'missing';
    await until(()=>acknowledged===before+1,'dialog '+(before+1)+' '+state+' '+event,2500);
  }
  async function injectPartialFailure(id) {
    const info=await until(async()=>(await fetchTargets()).find(t=>t.type==='service_worker'&&t.url===worker.url),'failure injection target');
    const socket=await connect(info);
    await ev(id=>{
      const remove=chrome.tabs.remove.bind(chrome.tabs);
      chrome.tabs.remove=async tabId=>{
        if (tabId===id) {
          chrome.tabs.remove=remove;
          throw new Error('Controlled partial failure');
        }
        return remove(tabId);
      };
    },id,socket);
  }
  async function screenshot(filename,{width=430,height=900,scale=2}={}) {
    if (!process.env.OMNILIST_BROWSER_SHOTS) return;
    assert.match(filename,/^[a-z0-9-]+\.png$/i);
    const directory=process.env.OMNILIST_BROWSER_SHOTS;
    await mkdir(directory,{recursive:true});
    await panel.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:scale,mobile:false});
    try {
      await ev(async()=>{
        await document.fonts.ready;
        await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
      });
      const {data}=await panel.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,
        clip:{x:0,y:0,width,height,scale:1}});
      await writeFile(path.join(directory,filename),Buffer.from(data,'base64'));
    } finally {await panel.send('Emulation.setDeviceMetricsOverride',{width:360,height:880,deviceScaleFactor:1,mobile:false});}
  }
  async function assistTab() {
    const page=new URL('f95-connect.html',worker.url).href;
    return connect(await until(async()=>(await fetchTargets()).find(t=>t.url===page&&t.type==='page'),'F95 consent'));
  }
  return {launch,stop,assistTab,finish:async()=>{await stop();await proxy.close();},ev,click,select,press,text,db,message,tabs,until,file,screenshot,
    captureExport,createTabs,group,confirm,injectPartialFailure,readerHits:()=>proxy.hits.slice()};
}
