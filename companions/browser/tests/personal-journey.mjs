// Disposable, synthetic end-to-end exercise for the prepared personal build.
// Input is a one-use account on the isolated local Website, never a live login.
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {digest,validateArchive} from '../extension/core/archive.js';
import {pilotBrowser} from './pilot-vivaldi.mjs';

const games=[
  'https://f95zone.to/threads/synthetic-harbor-game.99101/',
  'https://f95zone.to/threads/synthetic-patch.99102/',
  'https://www.f95zone.com/threads/renamed-patch-v0-7.99102/?ref=reader',
  'https://f95zone.to/threads/synthetic-patch.99102/page-3#post-9123456',
  'https://f95zone.to/threads/synthetic-install.99103/',
  'https://f95zone.to/threads/synthetic-patch.99104/',
  'https://f95zone.to/threads/synthetic-protected.99105/',
  'https://f95zone.to/threads/synthetic-moving.99106/',
];
const moved='https://f95zone.to/threads/synthetic-moving.99106/page-2#post-72';
const read=[
  {url:'https://www.viz.com/shonenjump/synthetic-river-chapter-221/chapter/221/?action=read',
    title:'Synthetic River',chapter:'221',time:'2026-09-18T13:30:00'},
  {url:'https://www.viz.com/shonenjump/synthetic-river-chapter-207/chapter/207/?action=read',
    title:'Synthetic River',chapter:'207',time:'2026-03-14T11:45:00'},
  {url:'https://reader.example/read/a-new-page/402?edition=two#paragraph-8',title:'Synthetic Niche',chapter:'402'},
];
const patch='Synthetic Patch Game [v0.7] [Synthetic Developer] | F95zone';
const names=['Synthetic Harbor Game [v0.10] [Synthetic Studio] | F95zone',patch,patch,patch,'Synthetic Install',patch,
  'Latest Games','Synthetic Moving','Synthetic Moved',...read.map(row=>row.title)];
const pages=new Map([...games,moved,...read.map(row=>row.url)].map((url,index)=>[url.split('#')[0],
  '<!doctype html><title>'+names[index]+'</title><main>Offline synthetic reader</main>']));
const description='A private description of a synthetic expedition.';
let stage='input';
const gate=value=>{stage=value.replace(/[^a-z0-9 ]+/gi,' ').trim().slice(0,36);};

async function run({origin,email,password,evidence}) {
  assert.ok(/^http:\/\/127\.0\.0\.1:(?:5198|523\d)$/.test(origin));
  assert.ok(/^pc-[a-f\d-]{36}@example\.test$/.test(email)&&/^[a-f\d-]{36}$/.test(password));
  assert.ok(process.env.VIVALDI_EXE&&path.isAbsolute(process.env.VIVALDI_EXE));
  const inventory={format:'omnilist.game-evidence',version:1,capturedAt:evidence?.capturedAt??new Date().toISOString(),
    records:[{source:{provider:'F95',externalId:'99103'},desktop:{installed:true,saveOnly:false,
      version:'0.9',copies:[{available:true,version:'0.9'}]}}]};
  if (evidence!==undefined) {
    gate('selected desktop evidence');
    assert.deepEqual(evidence,inventory);
    assert.match(evidence.capturedAt,/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/);
    assert.ok(Number.isFinite(Date.parse(evidence.capturedAt)));
  }
  // The harness assigns every client a fresh profile root and independent temp area.
  const temp=await realpath(tmpdir());
  assert.equal(path.dirname(temp),path.dirname(await realpath(process.env.USERPROFILE)));
  assert.ok(path.basename(path.dirname(temp)).startsWith('omni-session-'));
  gate('personal capabilities');
  const probe=await fetch(origin+'/api/companion/v1/capabilities',{redirect:'error',credentials:'omit',signal:AbortSignal.timeout(35000)});
  assert.equal(probe.status,200);
  const {libraryMode,savedWork,available,deviceLink,linkHandoff}=await probe.json();
  assert.ok(available&&deviceLink&&linkHandoff&&libraryMode==='personal'&&savedWork?.revision===1&&savedWork.readingBatch&&
    savedWork.readingReadback?.revision===1&&savedWork.privateReading?.revision===1&&
    savedWork.gameInterests?.revision===1&&savedWork.gameInterests.privateDetails);
  const directory=await mkdtemp(path.join(temp,'browser-personal-')),report={};
  let driver;
  try {
    gate('unpacked personal build');
    driver=await pilotBrowser({directory,origin,pages,email,password,gate,personal:true});
    const {ev,launch,stop,click,select,until,text,db,tabs,createTabs,group,file,captureExport,confirm}=driver;
    const exists=selector=>ev(selector=>Boolean(document.querySelector(selector)?.getClientRects().length),selector);
    const visible=(selector,label)=>until(()=>exists(selector),label);
    const contains=(selector,value,label)=>until(async()=>(await text(selector))?.includes(value),label);
    const fill=(id,value)=>ev(({id,value})=>{
      const input=document.getElementById(id);
      if (!input.getClientRects().length) throw Error('hidden');
      input.value=value;
      input.dispatchEvent(new Event('input',{bubbles:true}));
      input.dispatchEvent(new Event('change',{bubbles:true}));
    },{id,value});
    const button=(selector,label)=>ev(({selector,label})=>{
      const el=[...document.querySelectorAll(selector+' button')].find(item=>item.textContent===label);
      if (!el||!el.getClientRects().length||el.disabled) throw Error('hidden');
      el.click();
    },{selector,label});
    const narrow=async selector=>{
      gate('narrow panel');
      assert.ok(await ev(selector=>{
        const el=document.querySelector(selector);
        return innerWidth===360&&document.documentElement.scrollWidth<=innerWidth&&el.clientWidth>0&&el.scrollWidth<=el.clientWidth+1;
      },selector));
    };
    async function gamesView() {
      await click('nav [data-view=gameInbox]');
      await visible('#listInterests','game inbox');
    }
    async function list() {
      await click('#listInterests');
      await until(()=>ev(count=>document.querySelector('#interestTabs').options.length===count&&
        document.querySelector('#interestCheck').textContent.includes('Account checked')&&!document.querySelector('#listInterests').disabled,
      games.length),'private comparison');
    }
    async function save() {
      const previous=(await db('archives')).length;
      await click('#saveInterests');
      return until(async()=>{
        if ((await db('archives')).length<=previous) return false;
        const job=(await db('settings')).find(item=>item.id.startsWith('game-interests|')&&item.chunks);
        if (!job||job.chunks.length) return false;
        return (await text('#interestStatus')).includes('Account check finished')&&job;
      },'private game readback',30000);
    }
    async function verifyArchive(id,ids) {
      const record=(await db('archives')).find(item=>item.id===id),selector='#archives [data-archive="'+id+'"]';
      assert.ok(record.liveCapture&&!record.verifiedAt);
      await visible(selector,'archive recovery');
      const exported=await captureExport(()=>button(selector,'Save JSON'));
      gate('independent session file');
      validateArchive(exported);
      assert.equal(await digest(exported),record.checksum);
      assert.deepEqual(exported,record.archive);
      assert.equal(exported.tabs.length,ids.length);
      const live=await tabs();
      for (const tab of exported.tabs) {
        const item=live.find(row=>row.id===tab.tabId);
        assert.ok(item&&games[ids.indexOf(tab.tabId)]===tab.url&&item.url===tab.url&&item.index===tab.index&&
          item.groupId===tab.groupId&&item.windowId===tab.windowId);
      }
      const bad=structuredClone(exported);
      bad.tabs[0].url=moved;
      await file('#archiveFile','changed.json',bad);
      await contains('#status','different archive','changed file refused');
      assert.equal(Boolean((await db('archives')).find(row=>row.id===id).verifiedAt),false);
      await file('#archiveFile','verified.json',exported);
      await contains(selector,'JSON verified','verified file');
      Object.assign(report,{archived:ids.length,independentFile:true,corruptFileHeld:true});
      return {selector,archive:exported};
    }
    async function preview(selector,label,duplicate=false) {
      await button(selector,label);
      await visible('#cleanupScope','cleanup scope');
      await select('#cleanupScope','all');
      await click('#previewCleanup');
      await contains('#closeList',duplicate?'duplicate tabs eligible':'verified against your account','account preview');
      return ev(async()=>(await chrome.storage.session.get('cleanupPreview')).cleanupPreview);
    }
    async function close(id,action,expected) {
      const before=await tabs();
      await confirm('Close the exact eligible tabs',()=>click('#confirmCleanup'));
      await until(async()=>!await exists('#cleanupScope'),'confirmed close');
      const receipt=await until(async()=>(await db('receipts')).find(item=>item.archiveId===id&&item.action===action&&item.finishedAt),
        'durable close receipt');
      const live=new Set((await tabs()).map(tab=>tab.id));
      gate('exact closure');
      assert.deepEqual(new Set(before.filter(tab=>!live.has(tab.id)).map(tab=>tab.id)),new Set(expected));
      assert.deepEqual(new Set(receipt.tabs.filter(tab=>tab.state==='closed').map(tab=>tab.tabId)),new Set(expected));
      assert.ok([...receipt.tabs,...receipt.keptOpen].every(item=>item.state==='closed'||item.reason));
      return receipt;
    }
    async function openLibrary() {
      await click('nav [data-view=library]');
      await visible('#manualReader','linked library');
    }
    async function savePosition(row,tabId) {
      await click('#manualReader');
      await visible('#manualTitle','private reading form');
      await click('#manualDialog details summary');
      await click('#manualInspect');
      await visible('#manualTabs','available reading tab');
      await select('#manualTabs',String(tabId));
      assert.equal(await ev(()=>document.querySelector('#manualUrl').value),row.url);
      await fill('manualTitle',row.title);
      await fill('manualChapter',row.chapter);
      await fill('manualTags','wuxia');
      if (row.time) await fill('manualReadAt',row.time);
      await click('#saveManual');
      await until(async()=>!await exists('#manualTitle'),'private reading verification');
      await contains('#status','Private link verified','reading readback');
    }
    const readRows=()=>ev(()=>[...document.querySelectorAll('#rows [data-resume]')].map(el=>el.title));
    async function checkFilters() {
      await click('#filterButton');
      await select('#localReadingFilter','current');
      await select('#readFloor','200');
      await select('#sort','oldest');
      await fill('facet','wuxia');
      await until(async()=>{
        const rows=await readRows();
        return rows.length===2&&rows[0]===read[1].url&&rows[1]===read[0].url;
      },'reading order and floor');
      await narrow('#library');
      await select('#readFloor','custom');
      await fill('readMinimum','215');
      await until(async()=>{
        const rows=await readRows();
        return rows.length===1&&rows[0]===read[0].url;
      },'custom reading floor');
      await select('#readFloor','200');
      await select('#localReadingFilter','');
      await until(async()=>(await readRows()).length===2,'unknown read date excluded');
      await click('#filterButton');
    }
    async function reopen(url) {
      gate('resume exact position');
      await ev(url=>{
        const btn=[...document.querySelectorAll('#rows [data-resume]')].find(b=>b.title===url);
        if (!btn?.getClientRects().length) throw Error('hidden');
        btn.click();
      },url);
      await until(async()=>(await tabs()).some(tab=>tab.url===url&&tab.status==='complete'),'reader reopened');
    }

    await launch('first',true);
    await contains('#websiteTarget',origin,'origin displayed');
    await contains('#libraryTarget','This PC','pc library label');
    await click('#checkWebsite');
    await contains('#websiteSupport','Website supports','account capabilities');
    assert.ok(await ev(origin=>chrome.permissions.contains({origins:[origin+'/*']}),origin));
    assert.equal(await ev(()=>chrome.permissions.contains({origins:['https://f95zone.to/*']})),false);
    Object.assign(report,{ordinaryConsent:true,websitePermission:true,automaticGamePermissions:false});
    const ids=await createTabs(games);
    await group(ids,'Synthetic selections','cyan');
    const readerIds=await createTabs(read.map(item=>item.url));
    await gamesView();
    await ev(()=>{document.querySelector('#gameEvidence').closest('details').open=true;});
    await file('#gameEvidence','inventory.json',evidence??inventory);
    await contains('#status','1 evidence records imported','desktop import');
    if (evidence) report.desktopEvidenceImported=true;
    await list();
    await select('#interestScope','all');
    await contains('#interestCounts','8 tabs · 6 threads','inventory join');
    const decisions=await ev(()=>[...document.querySelectorAll('#interestPlan article')].map(item=>({
      id:Number(item.dataset.tab),action:item.querySelector('strong').textContent,reason:item.querySelector('p').textContent})));
    gate('per tab actions');
    assert.equal(decisions.length,8);
    const proposal=i=>decisions.find(row=>row.id===ids[i]);
    assert.equal(proposal(0).action,'Already tracked');
    assert.match(proposal(0).reason,/Possible update/);
    assert.equal(proposal(4).action,'Installed but missing account link');
    assert.equal(proposal(5).action,'Add to Plan to Play');
    assert.equal(proposal(6).action,'Review or keep open');
    assert.equal(decisions.filter(row=>row.action==='Close extra copies').length,1);
    assert.match(proposal(3).reason,/distinct/);
    assert.ok(decisions.every(row=>row.reason.length>0));
    await narrow('#gameInbox');
    Object.assign(report,{threads:6,proposals:8,installedUnlinked:true,trackedUpdate:true,sameTitleDifferentId:true});
    await select('#interestTabs',ids.slice(1,4).map(String));
    await click('#interestNotes summary');
    await fill('interestDescription',description);
    await fill('interestTags','strategy, adventure');
    const one=await save();
    gate('first private card');
    assert.equal(one.saved,1);
    await list();
    await select('#interestScope','all');
    const job=await save();
    gate('mixed readback counts');
    assert.deepEqual([job.saved,job.tracked,job.held],[4,1,1]);
    await contains('#privateGameCount','5 account games','private pages');
    const card='#privateGameRows [data-thread="99102"]';
    await contains(card,description,'description retained');
    assert.equal(await ev(selector=>document.querySelector(selector).querySelectorAll('details button').length,card),3);
    await contains('#privateGameRows [data-thread="99101"]','Rating 6/10 (C)','grade preserved');
    await contains('#privateGameRows [data-thread="99101"]','Progress 24','progress preserved');
    await contains('#privateGameRows [data-thread="99101"]','Last played 0.9','play history preserved');
    Object.assign(report,{newPrivate:job.saved,existingTracked:job.tracked,replayAdded:0,gradePreserved:true,historyPreserved:true});
    await click('#interestRecovery');
    const {selector,archive}=await verifyArchive(job.archiveId,ids);
    const dup=await preview(selector,'Close duplicate game tabs',true);
    assert.equal(dup.tabIds.length,1);
    const survivor=dup.tabIds[0],extra=dup.survivors[survivor];
    assert.deepEqual(new Set([extra,survivor]),new Set(ids.slice(1,3)));
    await select('#survivors select',String(survivor));
    assert.ok(await ev(()=>document.querySelector('#confirmCleanup').disabled));
    await click('#previewCleanup');
    await contains('#closeList','1 duplicate tabs eligible','survivor chosen');
    await close(archive.id,'duplicates',[extra]);
    const tracked=await preview(selector,'Already tracked · preview closure');
    assert.deepEqual(tracked.tabIds,[ids[0]]);
    await close(archive.id,'tracked-games',[ids[0]]);
    const interests=await preview(selector,'Close saved game interests');
    gate('last copy eligibility');
    assert.deepEqual(new Set(interests.tabIds),new Set([survivor,ids[3],ids[5],ids[7]]));
    await click('#closeList input[data-close="'+ids[5]+'"]');
    await ev(({id,url})=>chrome.tabs.update(id,{url}),{id:ids[7],url:moved});
    await until(async()=>(await tabs()).some(tab=>tab.id===ids[7]&&tab.url===moved&&tab.status==='complete'),'changed after preview');
    const receipt=await close(archive.id,'saved-interests',[survivor,ids[3]]);
    assert.equal(receipt.tabs.find(tab=>tab.tabId===ids[7])?.state,'skipped');
    const remaining=(await tabs()).filter(tab=>ids.includes(tab.id));
    assert.deepEqual(new Set(remaining.map(tab=>tab.id)),new Set(ids.slice(4)));
    Object.assign(report,{duplicateClosed:1,survivorChosen:true,trackedClosed:1,interestClosed:2,changedHeld:true,
      protectedHeld:true,deselectedHeld:true,unlinkedHeld:true,incorrectlyClosed:0});
    await button(selector,'Restore in new windows');
    await visible('#confirmRestore','restore preview');
    const restored=await captureExport(()=>click('#confirmRestore'));
    gate('restoration results');
    assert.equal(restored.tabs.filter(tab=>tab.state==='restored').length,8);
    await until(async()=>{
      const views=await tabs();
      return restored.tabs.every(row=>views.some(tab=>tab.id===row.tabId&&tab.url===games[ids.indexOf(Number(row.id))]));
    },'exact restored pages');
    report.restored=8;
    await openLibrary();
    for (const [i,row] of read.entries()) await savePosition(row,readerIds[i]);
    await savePosition(read[0],readerIds[0]);
    await checkFilters();
    Object.assign(report,{privateReading:3,readingReplayAdded:0,customFloor:true,wuxia200LeastRecent:true,panelWidth:360});

    await stop();
    await launch('first');
    await gamesView();
    await contains(card,description,'private pages after restart');
    await openLibrary();
    await checkFilters();
    report.restart=true;
    await stop();
    await launch('second',true);
    gate('second profile starts empty');
    assert.equal((await db('entries')).length,0);
    assert.equal((await db('archives')).length,0);
    const initialHits=driver.readerHits().length;
    await gamesView();
    await click('#refreshInterests');
    await contains('#privateGameCount','5 account games','empty profile game recovery');
    await fill('privateGameSearch','expedition');
    await select('#privateGameFilter','watchlist');
    await contains('#privateGameCount','1 shown','private page search');
    await contains(card,description,'private description');
    await contains(card,'Plan to Play','private status');
    await openLibrary();
    await click('#manualReader');
    await visible('#refreshManual','reading refresh control');
    await click('#refreshManual');
    await contains('#manualSummary','3 positions','empty profile reader recovery');
    await click('#closeManual');
    await checkFilters();
    assert.equal(driver.readerHits().length,initialHits);
    report.providerRequestsDuringBrowse=0;
    for (const row of read.slice(0,2)) await reopen(row.url);
    await click('#filterButton');
    await click('#clearReadingFilters');
    await click('#filterButton');
    await fill('search','Synthetic Niche');
    await until(async()=>(await readRows())[0]===read[2].url,'niche reader');
    await reopen(read[2].url);
    await gamesView();
    await visible(card,'private game card');
    await click(card+' details summary');
    await button(card,games[3]);
    await until(async()=>(await tabs()).some(tab=>tab.url===games[3]&&tab.status==='complete'),'meaningful post');
    Object.assign(report,{profiles:2,emptyProfile:true,exactPositionsReopened:2,nicheReopened:true,meaningfulPostReopened:true,
      syntheticReaderRequests:driver.readerHits().length,externalRequests:0});
    return {ok:true,...report};
  } finally {
    await driver?.finish();
    const resolved=await realpath(directory);
    if (path.dirname(resolved)===temp&&path.basename(resolved)===path.basename(directory)&&path.basename(resolved).startsWith('browser-personal-')) {
      await rm(resolved,{recursive:true,force:true,maxRetries:6,retryDelay:250});
    }
  }
}

try {
  let raw='';
  for await (const chunk of process.stdin) raw+=chunk;
  console.log(JSON.stringify(await run(JSON.parse(raw))));
} catch (error) {
  const source=/(personal-journey|pilot-vivaldi)\.mjs:(\d+)/.exec(error.stack??'');
  const kind=error?.code==='ERR_ASSERTION'?'check':error?.message==='Timed out'?'wait':'error';
  const suffix=source?' '+(source[1]==='personal-journey'?'p':'v')+source[2]:'';
  console.log(JSON.stringify({ok:false,stage:(stage+' '+kind+suffix).slice(0,50)}));
  process.exitCode=1;
}
