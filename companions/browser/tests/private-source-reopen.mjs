import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {cp,mkdtemp,readFile,realpath,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as sleep} from 'node:timers/promises';
import {connectTarget} from './devtools.mjs';
import {privateSourceResumeUrl} from '../extension/core/private-reading.js';

const profileRoot=await realpath(tmpdir()), folder=await mkdtemp(path.join(profileRoot,'omnilist-account-only-reopen-'));
const profile=path.join(folder,'profile'), extension=path.join(folder,'extension');
const scope='00000000-0000-0000-0000-000000000001',deviceId='9'.repeat(24);
const token='synthetic-loopback-only', ids=['1'.repeat(24),'2'.repeat(24),'3'.repeat(24)];
const requests=[];
let origin,child,browser,panel;
let allowed=true, recipeEnabled=true, revision=1;
const pattern='^/reader/([^/]+)(?:/chapter-([^/]+))?$';
const rows=()=>{
 const sources=[
   [{origin,series:'paper-lantern',pattern},'12.5','12','Paper Lantern'],
   [{origin,series:'quiet-garden',pattern},null,null,'Quiet Garden'],
   [{origin,series:'bad-chapter',pattern:'^/reader/([^/]+)/chapter-([^/]+)$'},null,null,'No Safe Destination'],
 ];
 return sources.map(([source,resumeChapter,completedChapter,title],i)=>({id:ids[i],type:'tracking',revision:1,
   value:{media:{id:'m'+i,title,kind:'MANGA'},status:resumeChapter?'reading':'planning',resumeChapter,completedChapter,
     privateReading:{source}}}));
};
const fixture=createServer((req,res)=>{
 const url=new URL(req.url,origin??'http://127.0.0.1');
 const {pathname}=url;
 requests.push({pathname,method:req.method});
 const reply=(status,value)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(value));
 if(pathname.startsWith('/reader/')){
   if(['/reader/paper-lantern/chapter-12.5','/reader/quiet-garden'].includes(pathname)) {
     return res.writeHead(200,{'content-type':'text/html'}).end('<!doctype html><title>Loopback reader fixture</title>');
   }
   return reply(404,{});
 }
 if(req.headers.authorization!=='Bearer '+token)return reply(401,{});
 const api='/api/companion/v1';
 if(pathname===api+'/private-reading/permission')return reply(200,{deviceId,revision,approval:allowed?scope:null,sourceRecipes:recipeEnabled});
 if(pathname===api+'/sync')return reply(200,{privateReadingDevice:deviceId,privateReadingRevision:revision,privateReadingScope:allowed?scope:null,
   cursor:3,hasMore:false,changes:allowed&&url.searchParams.get('after')==='0'?rows():[]});
 if(pathname===api+'/reading-resume/'+ids[0]){
   if(!allowed)return reply(403,{code:'invalid_session'});
   return reply(200,{state:'exact',sourceRevision:1,resume:{source:{origin:'https://reader.example.test',
     series:'paper-lantern',pattern:'^/reader/([^/]+)/chapter-([^/]+)/?$'},chapter:'12.5',
     url:'https://reader.example.test/reader/paper-lantern/chapter-12.5/'}});
 }
 if(pathname.startsWith(api+'/private-reading/record/')){
   if(!allowed||!recipeEnabled||req.headers['x-omnilist-reading-approval']!==scope)return reply(403,{code:'private_reading_denied'});
   const record=rows().find(row=>row.id===pathname.split('/').at(-1));
   if(record)return reply(200,record);
 }
 return reply(404,{});
});
try{
 fixture.listen(0,'127.0.0.1'); await once(fixture,'listening');
 origin='http://127.0.0.1:'+fixture.address().port;
 const recipe={origin,series:'paper-lantern',pattern};
 assert.equal(privateSourceResumeUrl(recipe,'12.5'),origin+'/reader/paper-lantern/chapter-12.5');
 assert.equal(privateSourceResumeUrl(recipe,'S2 E 1'),origin+'/reader/paper-lantern/chapter-S2%20E%201');
 assert.equal(privateSourceResumeUrl(recipe,null),origin+'/reader/paper-lantern');
 assert.equal(privateSourceResumeUrl({...recipe,pattern:'^/reader/([^/]+)/chapter-([^/]+)$'},null),null);
 for(const output of ['..','http://elsewhere/x','../next','13?bad=1', '1\nX']){
   assert.equal(privateSourceResumeUrl(recipe,output),null);
 }
 for(const bad of [{...recipe,origin:origin+'/path'},{...recipe,series:'../xyz'},{...recipe,pattern:'^/(.+)+/(.*)$'}]){
   assert.equal(privateSourceResumeUrl(bad,'1'),null);
 }
 await cp('extension',extension,{recursive:true});
 const p=path.join(extension,'manifest.json');
 const manifest=JSON.parse(await readFile(p,'utf8'));
 await writeFile(p,JSON.stringify({...manifest,host_permissions:[origin+'/*']}));
 await writeFile(path.join(extension,'core/website.js'),'export const WEBSITE_ORIGIN = '+JSON.stringify(origin)+';\n');
 const exe=process.env.VIVALDI_EXE||path.join(process.env.LOCALAPPDATA,'Vivaldi/Application/vivaldi.exe');
 child=spawn(exe,['--headless=new','--user-data-dir='+profile,'--remote-debugging-port=0',
   '--load-extension='+extension,'--no-first-run','--disable-background-networking','--disable-component-update',
   '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','about:blank'],{windowsHide:true,stdio:'ignore'});
 const until=async(fn,label)=>{const end=Date.now()+14000;let error;
   do{try{const result=await fn();if(result)return result;}catch(e){error=e;}await sleep(150);}while(Date.now()<end);
   throw Error('Timed out: '+label+(error?'. '+error.message:''));};
 const ep=await until(async()=> 'http://127.0.0.1:'+((await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0]),'port');
 const targets=async()=> (await fetch(ep+'/json/list',{signal:AbortSignal.timeout(1000)})).json();
 const worker=await until(async()=> (await targets()).find(x=>x.type==='service_worker'&&x.url.endsWith('/worker.js')),'worker');
 browser=await connectTarget((await (await fetch(ep+'/json/version')).json()).webSocketDebuggerUrl);
 await browser.send('Browser.setDownloadBehavior',{behavior:'deny'});
 panel=await connectTarget((await until(async()=> (await targets()).find(x=>x.type==='page'&&x.url==='about:blank'),'panel')).webSocketDebuggerUrl);
 await panel.send('Page.navigate',{url:new URL('panel.html',worker.url).href});
 const run=(fn,arg)=>panel.evaluate('('+fn.toString()+')('+JSON.stringify(arg??null)+')');
 await until(()=>run(()=>document.querySelector('#recordCount')?.textContent==='0 titles'),'fresh panel');
 await run(async({origin,token})=>chrome.storage.session.set({account:{auth:'device',origin,userId:'fixture-account',name:'Fixture',token,
   expiresAt:Date.now()+3600000}}),{origin,token});
 await run(()=>document.querySelector('#library [data-view=accountLibrary]').click());
 await until(()=>run(()=>document.querySelector('#accountLibraryRows')?.textContent.includes('Quiet Garden')),'private account startup readback');
 const workerControl=await connectTarget(worker.webSocketDebuggerUrl);
 try {
   // Record the exact chrome.tabs.create handoff without visiting any external reader.
   await workerControl.evaluate("globalThis.exactFixtureTabs=[]; const originalFixtureTab=chrome.tabs.create.bind(chrome.tabs); chrome.tabs.create=(options,...args)=>options.url?.startsWith('https://reader.example.test/') ? (globalThis.exactFixtureTabs.push(options.url),Promise.resolve({id:777})) : originalFixtureTab(options,...args); true");
   const exactReads=()=>requests.filter(x=>x.pathname=== '/api/companion/v1/reading-resume/'+ids[0]).length;
   assert.equal(exactReads(),0);
   assert.deepEqual(await workerControl.evaluate('globalThis.exactFixtureTabs'),[]);
   await run(()=>{
     const row=[...document.querySelectorAll('#accountLibraryRows article')].find(a=>a.querySelector('h3')?.textContent==='Paper Lantern');
     [...row.querySelectorAll('button')].find(x=>x.textContent==='Open saved exact chapter').click();
   });
   await until(()=>workerControl.evaluate('globalThis.exactFixtureTabs.length===1'),'Exact browser click handed off its stored path');
   assert.equal(exactReads(),1);
   assert.deepEqual(await workerControl.evaluate('globalThis.exactFixtureTabs'),['https://reader.example.test/reader/paper-lantern/chapter-12.5/']);
 } finally {workerControl.close();}
 const readerRequests=()=>requests.filter(x=>x.pathname.startsWith('/reader/')).map(x=>x.pathname);
 assert.deepEqual(readerRequests(),[]);
 const open = name=>run(name=>{
   const row=[...document.querySelectorAll('#accountLibraryRows article')].find(x=>x.querySelector('h3')?.textContent===name);
   if(!row)return false;
   row.querySelector('details').open=true;
   const button=[...row.querySelectorAll('button')].find(x=>x.textContent==='Open reconstructed reader page');
   if(!button||button.disabled)return false;
   button.click();return true;
 },name);
 await until(()=>open('Paper Lantern'),'Open saved chapter');
 await until(()=>readerRequests().includes('/reader/paper-lantern/chapter-12.5'),'served latest saved chapter, not older completed chapter');
 await until(()=>open('Quiet Garden'),'Open saved chapterless series');
 await until(()=>readerRequests().includes('/reader/quiet-garden'),'served exact series landing');
 await until(()=>open('No Safe Destination'),'try required chapter with no progress');
 await until(()=>run(()=>document.querySelector('#status')?.textContent.includes('cannot safely rebuild')),'unsupported recipe fallback');
 const localCount=()=>run(async()=> (await (await import('./core/db.js')).all('entries')).length);
 assert.equal(await localCount(),0);
 assert.deepEqual(readerRequests(),['/reader/paper-lantern/chapter-12.5','/reader/quiet-garden']);
 const recordReads=()=>requests.filter(x=>x.pathname.includes('/record/')).length;
 const before=recordReads();
 recipeEnabled=false;
 await until(()=>open('Paper Lantern'),'try read without recipe permission');
 await until(()=>run(()=>document.querySelector('#status')?.textContent.includes('Approve private source recipes')),'fresh approval checked before access');
 assert.equal(recordReads(),before);
 assert.equal(readerRequests().length,2);
 allowed=false;revision=2;
 await run(()=>document.querySelector('#refreshAccountLibrary').click());
 await until(()=>run(()=>!document.querySelector('#accountLibraryRows')?.textContent.includes('Paper Lantern')),'private account data removed upon revocation');
 assert.equal(await localCount(),0);
 assert.equal(requests.filter(x=>x.method!=='GET').length,0);
 console.log('PASS: disposable Vivaldi actual Account Library, exact 12.5, safe chapterless landing, unsupported recipe denied, permission loss denied, revocation clears, no local rows or account writes (loopback contract fixture).');
}finally{
 panel?.close(); if(browser){try{await browser.send('Browser.close');}catch{}browser.close();}
 if(child&&child.exitCode===null){await Promise.race([once(child,'exit'),sleep(3500)]);if(child.exitCode===null)child.kill();}
 fixture.closeAllConnections();if(fixture.listening)await new Promise(r=>fixture.close(r));
 const checked=await realpath(folder);
 if(path.dirname(checked)!==profileRoot||!path.basename(checked).startsWith('omnilist-account-only-reopen-'))throw Error('Unsafe fixture cleanup path');
 await rm(checked,{recursive:true,force:true,maxRetries:8,retryDelay:250});
}
