import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pilotBrowser} from './pilot-vivaldi.mjs';

const site=process.env.OMNILIST_WEBSITE_SOURCE;
const hash=value=>createHash('sha256').update(value).digest('hex');
const root='https://mangak.io/synthetic-reader';
const current=root+'/chapter-12',alternate=root+'/chapter-8';
const game='https://f95zone.to/threads/sample.9977/',copy='https://f95zone.to/threads/renamed-v1.9977/';
const reader=(title,key)=>({
  sourceKey:hash(key),title,medium:'MANGA',status:'reading',
  source:{series:'synthetic-reader',resumeUrl:current,observations:[
    {resumeUrl:alternate,resumeChapter:'8',observedAt:'2026-12-01T20:00:00.000Z'},
    {resumeUrl:current,resumeChapter:'12',observedAt:'2026-12-01T21:00:00.000Z'},
  ]},progress:{resumeChapter:'12',completedChapter:'11',observedAt:'2026-12-01T21:00:00.000Z'},
});

test('isolated Vivaldi panel uses saved reading decisions, preserves positions and restores F95 Tabs after restart',
  {skip:!site||!process.env.VIVALDI_EXE,timeout:180000},async()=>{
    const req=createRequire(join(site,'package.json'));
    const {withSite,api,batches}=req('./server/tests/fixtures/recoverySite.cjs');
    const User=req('./server/models/user/user');
    await withSite(async({account,send,getOrigin,restart})=>{
      const admin=await account('panel-identity'),me=await account('panel-reader'),other=await account('panel-other');
      await User.updateOne({_id:admin.owner},{$set:{role:'ADMIN'}});
      const adminToken=await admin.login();
      const shared=async(title,name)=>(await send(api+'/mutations',adminToken,{type:'identity',baseRevision:0,
        media:{title,kind:'MANGA',shared:true,publication:{editionDetails:{creators:[name],creatorCredits:[{name,role:'writer'}]}}}})).results[0].id;
      const direct=await shared('One Reader','Original Writer');
      const first=await shared('Two Possible Editions','North Studio');
      const second=await shared('Two Possible Editions','South Studio');
      const stage=async capture=>{
        const receipt=await send(batches,me.browser,{savedWorkRevision:1,captures:[capture]},202);
        return (await send(batches+'/'+receipt.batchId+'/process',me.browser,{})).outcomes[0];
      };
      const saved=await stage(reader('One Reader','first'));
      assert.equal(saved.mediaId,direct);
      assert.equal(saved.resolution,'identified');
      const pages=new Map([current,alternate,game,copy].map(url=>[url,'<title>Disposable fixture</title>']));
      const directory=await mkdtemp(join(tmpdir(),'omni-panel-test-'));
      let last='start';
      const origin=getOrigin();
      const driver=await pilotBrowser({directory,origin,pages,automatic:false,gate:value=>{last=value;}});
      const {launch,stop,ev,text,until,click,press,tabs}=driver;
      const view=name=>click('nav [data-view='+name+']');
      const match=(selector,re)=>until(async()=>re.test(await text(selector)),selector+' '+re);
      const visible=selector=>until(()=>ev(selector=>Boolean(document.querySelector(selector)?.getClientRects().length),selector),selector);
      try {
        await launch('first',false,me);
        await ev(async()=>{
          const {transaction}=await import('./core/db.js');
          const {currentOwnerKey}=await import('./ui.js');
          const key=await currentOwnerKey();
          await transaction(['remote','entries'],'readwrite',async store=>{
            for (let i=1;i<=1689;i++) {
              const id=i.toString(16).padStart(24,'0');
              await store('remote').put({key,id:key+'|tracking|'+id,scope:null,change:{id,type:'tracking',revision:1,
                value:{media:{id,kind:'MANGA',title:'Unassociated '+i}}}});
            }
            await store('entries').put({id:'local-reader',kind:'reading',title:'A local-only reader',progress:{},references:[],
              aliases:[],identities:[],account:{key}});
          });
        });
        await view('conflicts');
        await match('#conflictStatus',/^No conflicts\.$/);
        await ev(()=>window.dispatchEvent(new Event('focus')));
        await match('#conflictStatus',/^No conflicts\.$/);
        assert.equal(await text('#conflictRows'),'');
        assert.equal(await text('#accountLibraryRows'),'');
        await view('library');
        await match('#recordCount',/^1 title$/);
        assert.equal(await ev(()=>document.querySelector('#linkedRows a').href),origin+'/manga/'+direct);
        assert.equal(await ev(()=>document.querySelector('#linkedRows article').dataset.trackingId),saved.trackingId);
        assert.match(await text('#linkedRows'),/Chapter 8/);
        assert.doesNotMatch(await text('#linkedRows'),/Load full history|https?:/);
        assert.doesNotMatch(await text('#linkedRows'),/Unassociated|local-only/);
        assert.equal(await text('#linkedRows .resume'),'Open Ch. 12');
        assert.equal(await ev(async()=>{
          const first=document.querySelector('#linkedRows article');
          for (let i=0;i<5;i++) window.dispatchEvent(new Event('focus'));
          await new Promise(resolve=>setTimeout(resolve,300));
          return first.isConnected&&!/Catalog details under review|1 position/.test(first.innerText);
        }),true);
        await click('#linkedRows .resume');
        await until(async()=>(await tabs()).some(tab=>tab.url===current),'selected exact chapter');
        await click('#linkedRows summary');
        await press('#linkedRows','Chapter 8');
        await until(async()=>(await tabs()).some(tab=>tab.url===alternate),'alternate exact chapter');
        await click('nav [data-view=settings]');
        await click('#settingsAdvanced > summary');
        await click('#readingImport');
        await match('#readingScope',/2 chapter tabs/);
        assert.equal(await text('#readingQueue'),'');
        assert.doesNotMatch(await text('#imports'),/A local-only reader|Local capture only/);
        const ambiguous=await stage(reader('Two Possible Editions','second'));
        assert.equal(ambiguous.state,'review');
        assert.deepEqual(new Set(ambiguous.choices.map(c=>c.mediaId)),new Set([first,second]));
        await view('conflicts');
        await match('#conflictStatus',/^1 edition choice$/);
        assert.match(await text('#conflictRows'),/North Studio/);
        assert.match(await text('#conflictRows'),/South Studio/);
        await press('#conflictRows','Defer');
        await match('#conflictRows',/Deferred/);
        await press('#conflictRows','Review now');
        await match('#conflictRows',/Choose edition 1/);
        await press('#conflictRows','Choose edition 1');
        await match('#conflictStatus',/^No conflicts\.$/);
        const verified=await send(batches+'/library',me.browser);
        assert.equal(verified.rows.length,2);
        assert.equal(verified.rows.find(row=>row.trackingId===ambiguous.trackingId).mediaId,ambiguous.choices[0].mediaId);
        assert.deepEqual((await send(batches+'/library',other.browser)).rows,[]);
        await view('library');
        await match('#recordCount',/^2 titles$/);
        await ev(async()=>{const tab=await chrome.tabs.getCurrent();await chrome.tabs.update(tab.id,{active:true});});
        const ids=await driver.createTabs([game,copy]);
        await driver.group(ids,'Synthetic stack','blue');
        await view('gameInbox');
        await match('#inboxBody',/2 tabs · 1 unique game/);
        assert.match(await text('#inboxBody'),/Inventory not received/);
        assert.match(await text('#inboxBody'),/No current Desktop inventory/);
        assert.equal(await ev(()=>document.querySelectorAll('#inboxGames input').length),0);
        await driver.screenshot('f95-no-inventory.png',{height:1010});
        assert.match(await text('#inboxBody'),/Synthetic stack/);
        assert.equal((await tabs()).filter(tab=>ids.includes(tab.id)).length,2);
        await click('#inboxBody input[value=duplicates]');
        await click('#inboxPreview');
        await visible('#inboxClose');
        assert.equal((await tabs()).filter(tab=>ids.includes(tab.id)).length,2);
        assert.match(await text('#inboxClose'),/^Close 1 selected tab$/);
        await click('#inboxClose');
        await match('#inboxMessage',/^1 tab closed/);
        assert.equal((await tabs()).filter(tab=>ids.includes(tab.id)).length,1);
        // Corrupt the disposable primary archive to exercise its independent backup.
        await ev(async()=>{
          const db=await import('./core/db.js');
          const record=(await db.all('archives')).find(row=>row.gameInbox);
          record.archive.tabs=[];
          await db.put('archives',record);
        });
        await stop();
        await restart();
        assert.notEqual(getOrigin(),origin);
        await launch('first',false,me);
        await view('library');
        await match('#linkedStatus',/Reading list unavailable.*Showing saved data from/);
        assert.equal(await text('#recordCount'),'2 titles');
        await view('conflicts');
        await match('#conflictStatus',/Could not check/);
        assert.equal(await text('#conflictRows'),'');
        assert.equal(await text('#conflictRefresh'),'Retry');
        await view('settings');
        await click('#settingsAdvanced > summary');
        await click('#settings [data-view=archivesView]');
        await match('#archives',/F95 Tabs recovery verified/);
        await press('#archives','Restore in new windows');
        await visible('#confirmRestore');
        await click('#confirmRestore');
        await match('#status',/1 tabs opened/);
        assert.equal((await tabs()).some(tab=>[game,copy].includes(tab.url)),true);
        await stop();
        await launch('first',false,other);
        await view('library');
        await match('#linkedStatus',/Failed to fetch|unavailable/);
        assert.equal(await text('#linkedRows'),'');
        await view('settings');
        await click('#settingsAdvanced > summary');
        await click('#settings [data-view=archivesView]');
        assert.equal((await driver.message('inbox-recovery-list')).length,0);
        assert.deepEqual((await send(batches+'/library',me.browser)).rows,verified.rows);
      } catch (error) {
        const state=await ev(()=>['status','linkedStatus','conflictStatus','inboxMessage','accountStatus']
          .map(id=>document.getElementById(id)?.textContent)).catch(()=>[]);
        throw new Error(last+' '+JSON.stringify(state)+' '+error.message,{cause:error});
      } finally {await driver.finish();}
    });
  });
