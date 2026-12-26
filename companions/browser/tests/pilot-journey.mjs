// Invoked by the Website's one-shot companionPilot runner. Never accepts a
// browser profile, real account, remote origin, arbitrary tab or filesystem URL.
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pilotBrowser} from './pilot-vivaldi.mjs';
import {digest,validateArchive} from '../extension/core/archive.js';

let stage='sandbox input';
const gate=value=>{stage=value;};
const report={};
const root='https://mangak.io/';
const chapters=['ocean/chapter-12.5?panel=2#place','ocean/chapter-12.5?panel=2#place','ocean/chapter-14',
  'blank','catalog-pending/chapter-3','pending-other/chapter-4','editions/chapter-6','moving/chapter-8',
  'retained/chapter-9','pinned/chapter-2','protected/chapter-7','protected/chapter-8'];
const originals=[...chapters.map(route=>root+route),
  'https://mangabuddy.com/previous/chapter-14','https://www.viz.com/shonenjump/synthetic-direct-18109-chapter-11/chapter/111/'];
const next=root+'moving/chapter-9';
const games=[
  'https://f95zone.to/threads/synthetic-harbor-game.99101/',
  'https://www.f95zone.com/threads/synthetic-harbor-game-v0-9.99101/page-2?view=posts#post-81',
  'https://f95zone.to/threads/synthetic-patch-game.99102/',
  'https://f95zone.com/threads/synthetic-patch-game-v0-10.99102/page-4?reader=1#post-91',
  'https://f95zone.to/threads/synthetic-harbor-game.99101/page-3',
];
const names={ocean:'Synthetic Direct 18101',blank:'Synthetic Direct 18102','catalog-pending':'Synthetic Empty 18103',
  'pending-other':'Synthetic Empty 18104',editions:'Synthetic Tie 18105',moving:'Synthetic Direct 18106',
  retained:'Synthetic Direct 18107',pinned:'Synthetic Direct 18108',protected:'Synthetic Direct 18110'};
const pages=new Map([...originals,next,...games].map((url,i)=>[url.split('#')[0],'<title>Disposable page '+i+'</title>']));
const feedUrl=root+'disposable-release.xml';
pages.set(feedUrl,'<rss><channel><item><guid>synthetic-1</guid><title>v0.10</title></item></channel></rss>');
pages.set(games.at(-1),'<title>Latest Games</title>');
for (const [slug,name] of Object.entries(names)) pages.set(root+slug,headers=>headers['sec-fetch-dest']==='document'?
  '<title>Disposable chapterless series</title>':'<script id="__NEXT_DATA__">'+JSON.stringify({query:{slug},
    props:{pageProps:{initialManga:{name,slug,genres:[{slug:'manga'}],authors:[],altName:''}}}})+'</script>');
pages.set(root+'previous',()=>({status:302,headers:{location:'/ocean'},body:''}));

async function run({origin,email,password}) {
  assert.ok(/^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}$/.test(origin)&&new URL(origin).origin===origin);
  assert.ok(/^pilot-[a-f\d-]{36}@example\.test$/.test(email)&&/^[a-f\d-]{36}$/.test(password));
  assert.ok(process.env.VIVALDI_EXE&&path.isAbsolute(process.env.VIVALDI_EXE));
  const probe=await fetch(origin+'/api/companion/v1/capabilities',{redirect:'error',signal:AbortSignal.timeout(35000)});
  assert.equal(probe.status,200);
  const {savedWork,available}=await probe.json();
  assert.ok(available&&savedWork?.revision===1&&savedWork.readingBatch&&savedWork.gameInterests?.revision===1&&
    savedWork.readingReadback?.revision===1&&savedWork.readingProgress?.revision===1);
  const vizHistory=savedWork.readingProgress.vizActionRead===true;
  if (vizHistory) {
    const actionRead='https://www.viz.com/shonenjump/synthetic-direct-18109-chapter-12/chapter/112/?action=read';
    originals.push(actionRead);
    pages.set(actionRead,'<title>Disposable second reader</title>');
  }
  const directory=await mkdtemp(path.join(tmpdir(),'omni-browser-pilot-'));
  let driver;
  try {
    gate('disposable browser');
    driver=await pilotBrowser({directory,origin,pages,email,password,gate});
    const {launch,stop,click,select,press,until,text,db,message,tabs,ev,createTabs,group,file,captureExport,confirm}=driver;
    async function narrowView(selector) {
      const width=await ev(selector=>{
        const el=document.querySelector(selector);
        return {screen:innerWidth,document:document.documentElement.scrollWidth,content:el.scrollWidth,box:el.clientWidth};
      },selector);
      gate('narrow '+selector+' '+width.document+' '+width.content+' '+width.box);
      assert.equal(width.screen,360);
      assert.ok(width.document<=width.screen&&width.box>0&&width.content<=width.box+1);
      report.narrowWidth=width.screen;
    }
    const archiveSelector=a=>'#archives [data-archive="'+a.id+'"]';
    async function verifyArchive(archiveId,ids,expected,corrupt=false) {
      const record=(await db('archives')).find(item=>item.id===archiveId);
      assert.ok(record?.liveCapture&&!record.verifiedAt);
      const {archive}=record;
      const selector=archiveSelector(archive);
      await until(()=>ev(selector=>!!document.querySelector(selector),selector),'archive row');
      const exported=await captureExport(()=>press(selector,'Save JSON'));
      gate('independent session verification');
      validateArchive(exported);
      assert.equal(await digest(exported),record.checksum);
      assert.deepEqual(exported,archive);
      assert.equal(exported.tabs.length,ids.length);
      assert.equal(new Set(exported.tabs.map(t=>t.id)).size,ids.length);
      const live=(await tabs()).filter(t=>ids.includes(t.id)).sort((a,b)=>a.index-b.index);
      assert.deepEqual(exported.tabs.map(t=>t.tabId),live.map(t=>t.id));
      for (const tab of exported.tabs) {
        const current=live.find(t=>t.id===tab.tabId);
        assert.ok(current&&String(current.id)===tab.id&&tab.url===expected[ids.indexOf(tab.tabId)]&&current.url===tab.url&&
          current.index===tab.index&&current.windowId===tab.windowId&&current.groupId===tab.groupId);
      }
      assert.ok(exported.windows.length===1&&exported.windows[0].type==='normal');
      if (corrupt) {
        const changed=structuredClone(exported);
        changed.tabs[1].url=next;
        await file('#archiveFile','corrupted.json',changed);
        await until(async()=>(await text('#status')).includes('different archive'),'corrupt JSON refused');
        assert.ok(!(await db('archives')).find(r=>r.id===archiveId).verifiedAt);
        assert.equal((await tabs()).filter(t=>ids.includes(t.id)).length,ids.length);
        report.corruptHeld=true;
      }
      await file('#archiveFile',archiveId+'.json',exported);
      await until(async()=>(await text(selector)).includes('JSON verified'),'verified original file');
      return exported;
    }
    async function preview(archive,action) {
      await press(archiveSelector(archive),action);
      await until(()=>ev(()=>document.querySelector('#cleanup').open),'cleanup dialog');
      await select('#cleanupScope','all');
      const start=Date.now();
      await click('#previewCleanup');
      await until(async()=>(await text('#closeList')).includes('verified against your account'),'account closure preview');
      report.previewMs=(report.previewMs??0)+Date.now()-start;
      const {cleanupPreview}=await ev(()=>chrome.storage.session.get('cleanupPreview'));
      assert.equal(cleanupPreview.id,archive.id);
      return cleanupPreview;
    }
    async function close(archive,action,expected) {
      const before=await tabs();
      for (const id of expected) {
        const tab=before.find(t=>t.id===id), original=archive.tabs.find(t=>t.tabId===id);
        assert.ok(tab&&tab.windowId===original.windowId&&tab.url===original.url&&tab.groupId===original.groupId);
      }
      await confirm('Close the exact eligible tabs',()=>click('#confirmCleanup'));
      await until(()=>ev(()=>!document.querySelector('#cleanup').open),'cleanup receipt');
      const row=(await db('receipts')).find(r=>r.archiveId===archive.id&&r.action===action&&r.finishedAt);
      gate('exact '+action+' removal');
      assert.ok(row);
      const live=new Set((await tabs()).map(t=>t.id));
      const state=id=>{
        const item=row.tabs.find(t=>t.tabId===id);
        const why=item?.reason;
        return !item?'N':item.state==='closed'?'C':item.state==='error'?'E':why?.startsWith('Account')?'A':
          why?.startsWith('URL')?'U':why?.startsWith('Window')?'W':why?.startsWith('Tab')?'T':'S';
      };
      gate('removal '+action+' '+expected.map(state).join('')+' '+before.filter(t=>!live.has(t.id)).length);
      assert.deepEqual(new Set(before.filter(t=>!live.has(t.id)).map(t=>t.id)),new Set(expected));
      assert.deepEqual(new Set(row.tabs.filter(t=>t.state==='closed').map(t=>t.tabId)),new Set(expected));
      const all=[...row.tabs,...row.keptOpen];
      assert.equal(all.length,archive.tabs.length);
      assert.deepEqual(new Set(all.map(t=>t.tabId)),new Set(archive.tabs.map(t=>t.tabId)));
      assert.ok(all.filter(item=>item.state!=='closed').every(item=>item.reason?.trim()));
      return row;
    }
    async function restore(archive) {
      await press(archiveSelector(archive),'Restore in new windows');
      await until(async()=>(await text('#restoreSummary')).startsWith(archive.tabs.length+' web pages'),'restoration scope');
      const receipt=await captureExport(()=>click('#restoreSession[open] #confirmRestore'));
      gate('archive restore comparison');
      assert.ok(receipt.tabs.length===archive.tabs.length&&receipt.tabs.every(t=>t.state==='restored'));
      assert.ok(receipt.groups.length===archive.groups.length&&receipt.groups.every(g=>g.state==='restored'));
      const restored=receipt.tabs.map(row=>row.tabId);
      const live=await until(async()=>{
        const result=(await tabs()).filter(tab=>restored.includes(tab.id)).sort((a,b)=>a.index-b.index);
        if (result.length===restored.length&&result.every(t=>t.status==='complete'&&!t.pendingUrl)) return result;
      },'restored pages');
      gate('restore '+Number(receipt.orderedBeforeGrouping)+' order '+live.map(t=>restored.indexOf(t.id).toString(16)).join(''));
      assert.deepEqual(live.map(t=>t.url),archive.tabs.map(t=>t.url));
      assert.deepEqual(live.map(t=>t.pinned),archive.tabs.map(t=>t.pinned));
      const groups=await ev(()=>chrome.tabGroups.query({}));
      gate('restored named stacks');
      for (const [i,tab] of live.entries()) {
        const group=groups.find(g=>g.id===tab.groupId&&g.windowId===tab.windowId);
        const original=archive.groups.find(g=>g.id===archive.tabs[i].groupId&&g.windowId===archive.tabs[i].windowId);
        assert.equal(group?.title,original?.title);
        assert.equal(group?.color,original?.color);
      }
      report.restored=(report.restored??0)+live.length;
      report.restoredStacks=(report.restoredStacks??0)+receipt.groups.length;
    }
    await launch('first',true);
    await until(()=>ev(()=>document.querySelector('#readingBatchProviders')?.getClientRects().length),'account controls');
    await click('#readingBatchProviders');
    const ids=await createTabs(originals);
    await group(ids.slice(0,7),'Reading sample','blue');
    await group(ids.slice(10,12),'Latest Games','green');
    await ev(id=>chrome.tabs.update(id,{pinned:true}),ids[9]);
    for (const [index,id] of ids.slice(0,4).entries()) {
      const result=await ev(id=>chrome.tabs.discard(id),id);
      assert.ok(result.discarded&&result.url===originals[index]);
      ids[index]=result.id;
    }
    const sleeping=ids.slice(0,4);
    const priorHits=driver.readerHits().filter(url=>url.includes('/chapter-')).length;
    await click('#settings [data-view=imports]');
    await ev(()=>{document.querySelector('#loadCaptureTabs').closest('details').open=true;});
    await click('#loadCaptureTabs');
    await until(()=>ev(ids=>{
      const choices=[...document.querySelector('#captureTabs').options].map(o=>o.value);
      return ids.every(id=>choices.includes(String(id)));
    },ids),'tab chooser');
    await select('#captureTabs',ids.map(String));
    const started=Date.now();
    await click('#syncSelectedTabs');
    const archiveId=await until(async()=>(await message('manifest-status'))?.archiveId,'frozen reading selection');
    const archive=await verifyArchive(archiveId,ids,originals,true);
    assert.equal(archive.groups.length,2);
    await click('nav [data-view=settings]');
    await until(async()=>(await text('#manifestStatus')).includes('Reading save verified'),'Website reading proof',90000);
    const saved=await message('manifest-receipt');
    report.readingMs=Date.now()-started;
    gate('reading occurrence disposition');
    assert.equal(saved.archiveId,archive.id);
    assert.equal(saved.summary.unaccounted,0);
    assert.equal(saved.summary.verifiedOccurrences,ids.length);
    assert.equal(saved.summary.exactReadingOccurrences,ids.length-1);
    assert.equal(saved.summary.rewrittenReadingOccurrences,1);
    assert.ok(saved.occurrences.find(row=>row.tab===String(ids[12]))?.rewritten);
    assert.ok(saved.occurrences.find(r=>r.tab===String(ids[6]))?.catalog==='review');
    assert.equal(driver.readerHits().filter(url=>url.includes('/chapter-')).length,priorHits);
    assert.equal((await tabs()).filter(t=>sleeping.includes(t.id)&&t.discarded).length,sleeping.length);
    Object.assign(report,{readingCaptured:ids.length,readingVerified:saved.summary.verifiedOccurrences,
      exactReadingLinks:saved.summary.exactReadingOccurrences,rewrittenLinks:saved.summary.rewrittenReadingOccurrences,
      observations:saved.summary.verifiedObservations,unaccounted:saved.summary.unaccounted,readerWakes:0});
    const stackSelector='#importSummary select[aria-label="Filter capture by stack"]';
    await click('#importSummaryButton');
    await until(async()=>(await text('#importSummary')).includes(ids.length+' matching tabs'),'all captured rows');
    const stackValue=await ev(selector=>[...document.querySelector(selector).options]
      .find(item=>item.textContent==='Reading sample')?.value,stackSelector);
    await select(stackSelector,stackValue);
    assert.ok((await text('#importSummary')).includes('7 matching tabs'));
    const issueButton=await ev(()=>[...document.querySelectorAll('#importSummary button')]
      .find(item=>item.textContent.startsWith('Needs attention'))?.textContent);
    await press('#importSummary',issueButton);
    const reviewCount=await ev(()=>Number(document.querySelector('#importSummary [role=status]').textContent.split(' ')[0]));
    assert.ok(reviewCount>0&&reviewCount<7);
    await narrowView('#settings');
    Object.assign(report,{filteredStack:7,filteredReview:reviewCount});
    await click('#settings [data-view=imports]');
    const readingPreview=await preview(archive,'Close saved reading tabs');
    gate('reading closure qualifications');
    const expected=[ids[0],ids[1],ids[2],ids[3],ids[4],...ids.slice(13)];
    assert.deepEqual(new Set(readingPreview.tabIds),new Set([...expected,ids[5],ids[7],ids[8]]));
    assert.equal(await ev(()=>document.querySelectorAll('#closeList input[data-pending]:checked').length),0);
    await click('#closeList input[data-pending="'+ids[4]+'"]');
    await ev(({id,url})=>chrome.tabs.update(id,{url}),{id:ids[7],url:next});
    await until(()=>ev(async({id,url})=>(await chrome.tabs.get(id)).url===url,{id:ids[7],url:next}),'navigation after preview');
    await driver.injectPartialFailure(ids[8]);
    const closed=await close(archive,'saved-reading',expected);
    assert.equal(closed.tabs.find(item=>item.tabId===ids[7]).state,'skipped');
    assert.equal(closed.tabs.find(item=>item.tabId===ids[8]).state,'error');
    Object.assign(report,{readingEligible:readingPreview.tabIds.length,readingClosed:expected.length,
      explicitPending:1,unselectedPendingHeld:true,navigatedHeld:true,partialFailureHeld:true,pinnedHeld:true,
      protectedHeld:true,editionHeld:true,rewrittenHeld:true,readingSkipsExplained:ids.length-expected.length});
    const gameIds=await createTabs(games);
    const stack=await group(gameIds,'Games sample','cyan');
    await click('#loadCaptureTabs');
    await until(()=>ev(id=>[...document.querySelector('#captureTabs').options].some(o=>o.value===String(id)),gameIds[0]),'enrollment selection');
    await select('#captureTabs',[String(gameIds[0])]);
    await confirm('Enroll selected F95 threads',()=>click('#syncSelectedTabs'),false);
    assert.equal((await message('manifest-status')).archiveId,archiveId);
    report.publicEnrollmentCancelled=true;
    await click('nav [data-view=gameInbox]');
    await click('#listInterests');
    await until(()=>ev(()=>document.querySelector('#interestTabs').options.length===5),'game inbox selection');
    const selected=await ev(stack=>[...document.querySelector('#interestScope').options].find(o=>o.value.endsWith(':'+stack))?.value,stack);
    await select('#interestScope',selected);
    await click('#saveInterests');
    const job=await until(async()=>{
      const value=await message('interest-status');
      return value?.done&&value;
    },'fresh private interests',40000);
    gate('game inbox evidence');
    assert.equal(job.saved,1);
    assert.equal(job.tracked,1);
    assert.equal(job.held,1);
    await until(async()=>(await text('#gameSummary')).includes('2 discoveries'),'two grouped game identities');
    await select('#gameFilter','interested');
    await until(async()=>(await text('#gameSummary')).includes('1 shown'),'private interest filter');
    await click('nav [data-view=settings]');
    await ev(()=>{document.querySelector('#games').closest('details').open=true;});
    const discovery=await captureExport(()=>click('#games'));
    gate('discovery v1 export');
    assert.equal(discovery.format,'omnilist.game-discovery');
    assert.equal(discovery.version,1);
    assert.deepEqual(discovery.records.flatMap(r=>r.sources.map(s=>s.externalId)).sort(),['99101','99102']);
    assert.ok(!JSON.stringify(discovery).includes('://')&&!JSON.stringify(discovery).includes(password));
    await click('#settings [data-view=imports]');
    const gameArchive=await verifyArchive(job.archiveId,gameIds,games);
    const privatePreview=await preview(gameArchive,'Close saved game interests');
    gate('private candidates '+privatePreview.tabIds.map(id=>gameIds.indexOf(id)).join(''));
    assert.deepEqual(new Set(privatePreview.tabIds),new Set(gameIds.slice(2,4)));
    await close(gameArchive,'saved-interests',gameIds.slice(2,4));
    const existing=await preview(gameArchive,'Close game tabs with saved progress');
    gate('tracked candidates '+existing.tabIds.map(id=>gameIds.indexOf(id)).join(''));
    assert.deepEqual(new Set(existing.tabIds),new Set(gameIds.slice(0,2)));
    await close(gameArchive,'existing-progress',gameIds.slice(0,2));
    Object.assign(report,{gameCaptured:games.length,privateInterests:job.saved,existingTracked:job.tracked,
      savedInterestsClosed:2,existingProgressClosed:2,gameProtectedHeld:true,gameSkipsExplained:gameIds.length-4,incorrectlyClosed:0});
    await click('nav [data-view=gameInbox]');
    await select('#gameFilter','interested');
    await until(async()=>(await text('#gameSummary')).includes('1 shown'),'interest after cleanup');
    gate('manual release control');
    const release='#gameRows details:last-child';
    await until(()=>ev(selector=>{
      const details=document.querySelector(selector);
      if (!details.open) {details.querySelector('summary').click();return;}
      return details.open&&details.querySelector('input').getClientRects().length;
    },release),'manual check details');
    await ev(({release,url})=>{document.querySelector(release+' input[type=url]').value=url;},{release,url:feedUrl});
    await press(release,'Save feed on this device');
    await until(async()=>(await text(release)).includes('Check release feed'),'saved local feed');
    await until(()=>ev(selector=>{
      const details=document.querySelector(selector);
      if (!details.open) {details.querySelector('summary').click();return;}
      return details.open&&details.querySelector('input').getClientRects().length;
    },release),'configured feed details');
    await narrowView('#gameInbox');
    assert.equal(driver.readerHits().filter(url=>url===feedUrl).length,0);
    await press(release,'Check release feed');
    await until(async()=>(await text(release)).includes('v0.10'),'manual RSS read');
    const feeds=(await db('settings')).filter(row=>row.id.startsWith('release-check|'));
    assert.equal(feeds.length,1);
    assert.equal(feeds[0].state.title,'v0.10');
    assert.ok(!feeds[0].enabled&&!feeds[0].state.changed);
    assert.equal(driver.readerHits().filter(url=>url===feedUrl).length,1);
    assert.ok(!await ev(()=>chrome.alarms.get('omnilist-release-check')));
    Object.assign(report,{manualFeedCalls:1,automaticFeedCalls:0});
    await click('nav [data-view=settings]');
    await ev(()=>{document.querySelector('#backup').closest('details').open=true;});
    const backup=await captureExport(()=>click('#backup'));
    gate('device backup privacy');
    assert.equal(backup.format,'omnilist.browser-library');
    assert.ok(backup.owner&&backup.data.archives.length===2&&backup.data.entries.length>0);
    assert.equal(backup.data.outbox.length+backup.data.remote.length,0);
    const serialized=JSON.stringify(backup);
    for (const value of [password,feedUrl,'release-check|','omnilist-code=']) assert.ok(!serialized.includes(value));
    await stop();
    await launch('first');
    await click('#settings [data-view=imports]');
    await until(()=>ev(()=>document.querySelectorAll('#archives article').length>=2),'archives after restart');
    await restore(archive);
    await restore(gameArchive);
    report.ordered=true;
    report.restarted=true;
    await stop();
    await launch('second',true);
    assert.equal((await db('archives')).length,0);
    assert.equal((await db('entries')).length,0);
    await click('nav [data-view=library]');
    await click('#library [data-view=accountLibrary]');
    await until(async()=>(await text('#accountLibraryRows')).includes(names.ocean),'empty profile account library');
    const rows=['ocean','blank','catalog-pending',...(vizHistory?['viz']:[])];
    for (const slug of rows) {
      const title=slug==='viz'?'Synthetic Direct 18109':names[slug];
      await until(()=>ev(title=>{
        const card=[...document.querySelectorAll('#accountLibraryRows article')].find(a=>a.querySelector('h3')?.textContent===title);
        const b=[...(card?.querySelectorAll('button')??[])].find(button=>button.textContent==='Show reading recovery');
        if (b?.getClientRects().length) {b.click();return true;}
      },title),'account recovery control '+slug);
      if (slug==='ocean'||slug==='viz') {
        await until(()=>ev(title=>{
          const card=[...document.querySelectorAll('#accountLibraryRows article')].find(a=>a.querySelector('h3')?.textContent===title);
          const b=[...card.querySelectorAll('button')].find(button=>button.textContent==='Load saved positions');
          if (b?.getClientRects().length) {b.click();return true;}
        },title),'account history '+slug);
      }
    }
    const recovery=[originals[0],originals[2],originals[3],originals[4],...(vizHistory?originals.slice(13):[])];
    for (const url of recovery) {
      await until(()=>ev(url=>{
        const link=[...document.querySelectorAll('a[data-recovery-original]')].find(a=>a.href===url);
        if (link?.getClientRects().length) {link.click();return true;}
      },url),'account exact link');
      await until(async()=>(await tabs()).some(t=>t.url===url&&t.status==='complete'),'actual account reopen');
    }
    await narrowView('#accountLibrary');
    Object.assign(report,{emptyProfile:true,accountOnlyReopened:recovery.length,vizHistory,profiles:2});
    await click('nav [data-view=settings]');
    if (vizHistory) await until(async()=>(await db('entries')).some(entry=>
      originals.slice(13).every(url=>entry.references.some(ref=>ref.url===url))),'reader history before local restore');
    const beforeImport=await db('entries');
    await ev(()=>{document.querySelector('#backupFile').closest('details').open=true;});
    await file('#backupFile','library.json',backup);
    await until(()=>ev(()=>document.querySelector('#backupPreview').open),'device backup preview');
    assert.equal((await db('archives')).length,0);
    assert.deepEqual(await db('entries'),beforeImport);
    await click('#applyBackup');
    await until(async()=>(await db('entries')).length===backup.data.entries.length,'device backup restore');
    const recovered=await db('archives');
    const restoredEntries=await db('entries');
    const identities=restoredEntries.flatMap(entry=>entry.identities);
    assert.equal(new Set(identities).size,identities.length);
    for (const row of beforeImport) assert.deepEqual(restoredEntries.find(item=>item.id===row.id),row);
    assert.ok(!(await db('settings')).some(row=>row.id.startsWith('release-check|')||row.trackOrigins?.length));
    assert.equal(recovered.length,2);
    for (const record of recovered) {
      assert.ok(!record.verifiedAt&&!record.liveCapture);
      assert.equal(await digest(record.archive),record.checksum);
    }
    await file('#backupFile','library-replay.json',backup);
    await until(()=>ev(()=>document.querySelector('#backupPreview').open),'device backup replay preview');
    assert.ok((await text('#backupSummary')).startsWith('0 new records'));
    assert.ok(await ev(()=>document.querySelector('#applyBackup').disabled));
    await click('#cancelBackup');
    Object.assign(report,{deviceBackupRestored:backup.data.entries.length-beforeImport.length,
      existingReaderPreserved:beforeImport.length,backupReplayAdded:0,importedCaptureAuthority:false,localPermissionsRestored:false});
    return {ok:true,...report,discovery};
  } finally {
    await driver?.finish();
    const resolved=await realpath(directory);
    assert.equal(path.dirname(resolved),await realpath(tmpdir()));
    assert.equal(path.basename(resolved),path.basename(directory));
    await rm(resolved,{recursive:true,force:true,maxRetries:6,retryDelay:250});
  }
}

try {
  let raw='';
  for await (const chunk of process.stdin) raw+=chunk;
  console.log(JSON.stringify(await run(JSON.parse(raw))));
} catch(error) {
  const source=/pilot-(journey|vivaldi)\.mjs:(\d+)/.exec(error.stack??'');
  const reason=['Control unavailable','Action unavailable','Selection unavailable','A tab is missing','Option missing','Timed out',
    'Action hidden','Action covered','Action disabled','Action missing','DevTools command timed out','ReferenceError','TypeError','SyntaxError','Wrong document','No node with given id']
    .find(value=>error.message?.includes(value));
  if (reason) stage=stage.slice(0,23)+' '+reason;
  const location=source?' '+source[1][0]+source[2]:'';
  console.log(JSON.stringify({ok:false,stage:stage.slice(0,40)+location}));
  process.exitCode=1;
}
