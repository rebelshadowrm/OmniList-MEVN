import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createRequire} from 'node:module';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pilotBrowser} from './pilot-vivaldi.mjs';

const website=process.env.OMNILIST_WEBSITE_SOURCE;
const pin='https://mangak.io/after-the-monsoon/chapter-39';
const current='https://mangak.io/after-the-monsoon/chapter-42';
const catalog='https://anilist.co/manga/80000/After-the-Monsoon/';
const webtoon='https://www.webtoons.com/en/fantasy/beneath-the-pines/episode-7/viewer?title_no=123&episode_no=9';
const custom='https://mangak.io/manga/borrowed-summers/chapter-18';
const buddy='https://mangabuddy.com/city-of-echoes/chapter-82';
const earlier='https://mangak.io/glass-orchard/chapter-17';
const ambiguous='https://mangak.io/night-ferry/chapter-9';
const missing='https://mangak.io/when-the-river-sleeps/chapter-3';
const fake='https://mangak.io/replaced-tab/chapter-4';
const titles=[
  {title:'After the Monsoon',anilistId:'80000',progress:41,rating:8,status:'reading',chapterCount:49,publishedComplete:true},
  {title:'Beneath the Pines',kind:'WEBCOMIC',progress:6,status:'reading',lastReadAt:'2026-11-21T14:00:00.000Z'},
  {title:'Borrowed Summers',kind:'MANHWA',progress:17,status:'reading',chapterCount:20,publishedComplete:true},
  {title:'City of Echoes',kind:'MANHUA',progress:81,status:'on-hold',chapterCount:186},
  {title:'Glass Orchard',progress:16,status:'reading',lastReadAt:'2026-12-11T14:00:00.000Z'},
  {title:'Night Ferry',creators:['Akari Mori'],status:'on-hold',progress:8,rating:7},
  {title:'A Room Above the Harbor',kind:'MANGA',progress:54,status:'completed',chapterCount:54},
  {title:'Aster House',status:'reading',chapterCount:129,progress:109,publishedComplete:true},
  {title:'Between Two Winters',kind:'MANHWA',status:'reading',progress:204,publishedComplete:true},
  {title:'A Weaver of Clouds',status:'planning'},
];
const words=['Cloud','Dawn','Emerald','Fox','Garden','Hidden','Ivory','Juniper','Lantern','Maple','Old','Plum','Quiet','Rain','Shadow','Silver','Twilight','Winter','Yellow'];
const places=['Bridge','Coast','Island','Journey','Library','Light','Market','Station','Valley','Workshop'];
const samples=words.flatMap(word=>places.map(place=>({title:word+' '+place}))).slice(0,195-titles.length);
const seeded=[...titles,...samples];

test('disposable Vivaldi reads 195 account titles, saves exact chapters, resolves an edition, restores and reinstalls',
  {skip:!website||!process.env.VIVALDI_EXE,timeout:200000},async()=>{
    const req=createRequire(join(website,'package.json'));
    const {withSite,api,batches}=req('./server/tests/fixtures/recoverySite.cjs');
    const {seedReading}=req('./server/tests/fixtures/accountReading.cjs');
    const User=req('./server/models/user/user');
    const Item=req('./server/models/mediaListItem');
    await withSite(async({account,getOrigin,send,calls})=>{
      const me=await account('reading-reader'),admin=await account('reading-curator'),other=await account('reading-other');
      const bindings=await seedReading(me.owner,seeded);
      await User.updateOne({_id:admin.owner},{$set:{role:'ADMIN'}});
      const identity=await send(api+'/mutations',await admin.login(),{type:'identity',baseRevision:0,
        media:{title:'Night Ferry',kind:'MANGA',shared:true,publication:{editionDetails:{
          creators:['Jun Sato'],creatorCredits:[{name:'Jun Sato',role:'writer'}]}}}});
      const otherEdition=identity.results[0].id;
      const pages=new Map([[current,'After the Monsoon · 42'],[pin,'After the Monsoon · 39'],
        [catalog,'After the Monsoon · AniList'],[buddy,'City of Echoes · 82'],[webtoon,'Beneath the Pines · 7'],
        [custom,'Borrowed Summers · 18'],[earlier,'Glass Orchard · 17'],[ambiguous,'Night Ferry · 9'],
        [missing,'When the River Sleeps · 3'],[fake,'A different page · 4']]
        .map(([url,title])=>[url,'<!doctype html><meta charset="utf-8"><title>'+title+'</title>']));
      const directory=await mkdtemp(join(tmpdir(),'omni-account-panel-'));
      let last='start';
      const origin=getOrigin();
      const d=await pilotBrowser({directory,origin,pages,automatic:false,gate:step=>{last=step;}});
      const {ev,click,select,text,tabs,until,screenshot}=d;
      const view=id=>click('nav [data-view='+id+']');
      const match=(selector,re)=>until(async()=>re.test(await text(selector)),selector+' '+re);
      const visible=selector=>until(()=>ev(s=>Boolean(document.querySelector(s)?.getClientRects().length)&&
        !document.querySelector(s).closest('[inert]'),selector),selector);
      const count=number=>match('#linkedVisible',number===195?/^195 titles on your account$/:new RegExp('^'+number+' titles? shown$'));
      const examine=async()=>{
        await click('nav [data-view=settings]');
        await click('#settingsAdvanced > summary');
        await click('#readingImport');
        await visible('#readingSave');
      };
      const shelfLabel=()=>text('#linkedRows');
      const remaining=async()=>(await tabs()).map(t=>t.url);
      try {
        await d.launch('first',false,me);
        await view('library');
        await count(0);
        assert.match(await shelfLabel(),/No saved reader links yet/);
        assert.equal(await text('#linkedAll'),'Show all 195 titles');
        // A large selection starts with only the first 30 rows rendered. A
        // later checkbox must not implicitly reselect its hidden source.
        assert.deepEqual(await ev(async()=>{
          const {reviewSelection}=await import('./ui.js');
          const ids=Array.from({length:63},(_,i)=>'source-'+i);
          const selected=new Set(ids);
          const updates=[];
          const selection=reviewSelection('offscreen',ids,selected,()=>updates.push(selected.size));
          const section=document.createElement('section');
          section.hidden=true;
          document.body.append(section);
          section.append(selection.toggle);
          const mount=id=>{
            const box=document.createElement('input');
            box.type='checkbox';
            section.append(box);
            selection.bind(box,id);
            return box;
          };
          const first=ids.slice(0,30).map(mount);
          selection.toggle.click();
          await Promise.resolve();
          const later=ids.slice(30).map(mount);
          const cleared=[...first,...later].every(input=>!input.checked);
          later.at(-1).click();
          const only=[...selected];
          selection.toggle.click();
          await Promise.resolve();
          selection.toggle.click();
          const result={updates,cleared,only,all:[...first,...later].every(input=>input.checked)};
          section.remove();
          return result;
        }),{updates:[63,0,1,0,63],cleared:true,only:['source-62'],all:true});
        await screenshot('library-empty.png');
        await click('#linkedAll');
        await count(195);
        assert.equal(await ev(()=>document.querySelector('#linkedResume').checked),false);
        await select('#linkedFilter','reading');
        await count(6);
        await click('#linkedResume');
        await count(0);
        await click('#linkedResume');
        await select('#linkedFilter','all');
        await count(195);
        assert.equal(await ev(()=>document.querySelector('#linkedResume').checked),false);
        await select('#linkedFilter','recent');
        await count(2);
        assert.ok((await shelfLabel()).indexOf('Glass Orchard')<(await shelfLabel()).indexOf('Beneath the Pines'));
        await select('#linkedFilter','completed');
        await count(1);
        assert.match(await shelfLabel(),/A Room Above the Harbor/);
        await select('#linkedFilter','all');
        const imported='[data-tracking-id="'+bindings[0].trackingId+'"]';
        assert.equal(await ev(sel=>document.querySelector(sel+' a').href,imported),origin+'/manga/80000');
        await click(imported+' .favorite');
        await visible(imported+' .favorite[aria-pressed=true]');
        await select('#linkedFilter','favorites');
        await count(1);
        assert.match(await shelfLabel(),/After the Monsoon/);
        await select('#linkedFilter','all');
        await click('#linkedFilters');
        assert.deepEqual(await ev(()=>[...document.querySelector('#linkedFormat').options].map(x=>x.value)),
          ['','MANGA','MANHUA','MANHWA','WEBCOMIC']);
        await select('#linkedMinimum','200');await count(0);
        await select('#linkedMetric','read');
        await select('#linkedMinimum','50');await count(4);
        await select('#linkedMinimum','100');await count(2);
        await select('#linkedMinimum','200');await count(1);
        await select('#linkedMinimum','custom');await select('#linkedCustom','90');await count(2);
        await select('#linkedMinimum','');
        await click('#linkedPublished');
        await click('#linkedUnfinished');
        await select('#linkedSort','remaining');
        await count(4);
        const ordered=await ev(()=>[...document.querySelectorAll('.linked-work h3')].map(el=>el.textContent));
        assert.deepEqual(ordered,['Borrowed Summers','After the Monsoon','Aster House','Between Two Winters']);
        await screenshot('library-filters.png',{height:1000});
        await click('#linkedAll');
        await click('#linkedResume');
        await count(0);
        await ev(async({earlier,catalog})=>{
          const {get,put}=await import('./core/db.js');
          const owner=await (await import('./ui.js')).currentOwnerKey();
          const preferences=await get('settings','preferences')??{id:'preferences'};
          const rule={owner,origin:'https://mangak.io',host:'mangak.io',source:'MangaK',kind:'reading',
            path:'^/(?:manga/)?([^/]+)/chapter-([^/]+)/?$'};
          await put('settings',{...preferences,rules:[rule]});
          const fixture={kind:'reading',aliases:[],tags:[],progress:{},createdAt:'2026-11-10T12:00:00.000Z',account:{key:owner}};
          await put('entries',{...fixture,id:'prior',title:'Glass Orchard',identities:['reading:mangak.io:glass-orchard'],
            references:[{url:earlier,chapter:'17',source:'MangaK'}]});
          await put('entries',{...fixture,id:'old-catalog',title:'Catalog URL only',identities:['catalog:ANILIST:MANGA:80000'],
            references:[{url:catalog,chapter:'80000'}],progress:{resumeUrl:catalog,current:'80000'}});
        },{earlier,catalog});
        const ids=await d.createTabs([current,pin,catalog,webtoon,buddy,custom,ambiguous,missing]);
        await ev(id=>chrome.tabs.update(id,{pinned:true}),ids[1]);
        const before=d.readerHits().length;
        await examine();
        assert.match(await text('#readingPlan'),/4 already on your list · 1 ambiguous · 1 unmatched/);
        assert.doesNotMatch(await text('#imports'),/Earlier capture\b|Local capture only/);
        assert.match(await text('#readingScope'),/Open tabs only/);
        assert.equal(await ev(()=>document.querySelector('#readingCreate').disabled),true);
        assert.equal(await ev(()=>document.querySelector('#readingSendDecisions').disabled),true);
        await view('conflicts');
        await match('#conflictStatus',/1 unsaved edition choice/);
        await visible('#pendingEditions button');
        assert.equal(await ev(()=>document.querySelectorAll('#conflicts [data-view=imports]').length),0);
        assert.equal((await send(batches+'/library',me.browser)).rows.length,0);
        await view('library');
        await examine();
        await click('#readingEarlier');
        await match('#readingPlan',/5 already on your list · 1 ambiguous · 1 unmatched/);
        await visible('#readingSave');
        assert.match(await text('#readingPlan'),/Earlier capture/);
        assert.doesNotMatch(await text('#readingPlan'),/AniList|Catalog URL only/);
        assert.equal(d.readerHits().length,before);
        assert.equal((await send(batches+'/library',me.browser)).rows.length,0);
        await click('#readingPlan [data-match=ready] input');
        assert.equal(await text('#readingSave'),'Save selected positions · 4');
        await click('#readingPlan [data-match=ready] input');
        assert.equal(await text('#readingSave'),'Save selected positions · 5');
        await click('#readingSaveSelection');
        assert.equal(await ev(()=>document.querySelector('#readingSave').disabled),true);
        assert.equal(await ev(()=>document.querySelectorAll('[data-match=ready] input:checked').length),0);
        await click('#readingPlan [data-match=ready] input');
        assert.equal(await text('#readingSave'),'Save selected positions · 1');
        await click('#readingSaveSelection');
        await click('#readingSaveSelection');
        assert.equal(await text('#readingSave'),'Save selected positions · 5');
        assert.equal((await send(batches+'/library',me.browser)).rows.length,0);
        await screenshot('review.png',{height:1020});
        await click('#readingSave');
        await visible('#readingCheckClose');
        await match('#readingPlan',/5 verified/);
        assert.equal(d.readerHits().length,before);
        assert.equal((await send(batches+'/library',me.browser)).rows.length,5);
        assert.equal((await remaining()).filter(url=>pages.has(url)).length,8);
        assert.equal((await Item.findById(bindings[0].trackingId).lean()).rating,8);
        await click('#readingCheckClose');
        await visible('#readingCloseConfirm');
        assert.equal(await text('#readingCloseConfirm'),'Close 3 selected tabs');
        await click('#readingCloseSelection');
        assert.equal(await ev(()=>document.querySelector('#readingCloseConfirm').disabled),true);
        await click('#readingPlan [data-tab]');
        assert.equal(await text('#readingCloseConfirm'),'Close 1 selected tab');
        await click('#readingCloseSelection');
        await click('#readingCloseSelection');
        assert.equal(await text('#readingCloseConfirm'),'Close 3 selected tabs');
        assert.equal((await remaining()).filter(url=>pages.has(url)).length,8);
        assert.doesNotMatch(await text('#readingPlan'),/anilist\.co|night-ferry/);
        await screenshot('reading-close.png');
        // A changed tab must not be removed. No request should visit a reader in the background.
        await ev(({id,url})=>chrome.tabs.update(id,{url}),{id:ids[5],url:fake});
        await until(async()=>(await remaining()).includes(fake),'changed tab');
        await click('#readingCloseConfirm');
        await match('#readingPlanStatus',/2 tabs closed/);
        const left=await remaining();
        for (const url of [catalog,pin,buddy,ambiguous,missing,fake]) assert.ok(left.includes(url),url);
        for (const url of [current,webtoon]) assert.ok(!left.includes(url),url);
        await click('#readingPreview');
        await visible('#readingSendDecisions');
        await click('#readingPlan [data-match=ambiguous] input');
        await click('#readingSendDecisions');
        await match('#readingPlan',/Choose an edition/);
        await view('conflicts');
        await match('#conflictStatus',/^1 edition choice$/);
        assert.equal(await ev(()=>document.querySelectorAll('#conflictRows .edition').length),2);
        assert.match(await text('#conflictRows'),/Akari Mori/);
        assert.match(await text('#conflictRows'),/Jun Sato/);
        assert.match(await text('#conflictRows'),/Already in your list/);
        assert.deepEqual(await ev(()=>[...document.querySelectorAll('.source-links a')].map(a=>a.href)),[ambiguous.split('/chapter-')[0],ambiguous]);
        assert.deepEqual(new Set(await ev(()=>[...document.querySelectorAll('#conflictRows .edition a')].map(a=>a.href))),
          new Set([origin+'/manga/'+bindings[5].mediaId,origin+'/manga/'+otherEdition]));
        await screenshot('conflicts.png');
        await ev(()=>[...document.querySelectorAll('#conflictRows .edition')].find(el=>el.textContent.includes('Akari Mori')).querySelector('button').click());
        await match('#conflictStatus',/^No conflicts\.$/);
        assert.equal((await Item.findById(bindings[5].trackingId).lean()).rating,7);
        assert.equal((await send(batches+'/library',me.browser)).rows.find(row=>row.mediaId===bindings[5].mediaId).trackingId,bindings[5].trackingId);
        await view('library');
        await count(6);
        await screenshot('library.png',{height:1020});
        await click('#linkedFilters');
        await select('#linkedWebsite','webtoons.com');
        await count(1);
        assert.match(await shelfLabel(),/Beneath the Pines/);
        await select('#linkedWebsite','');
        await click('#linkedGroup');
        await count(6);
        assert.equal(await ev(()=>document.querySelectorAll('.reader-group').length),2);
        assert.equal((await remaining()).includes(ambiguous),true);
        // Exercise the independent mirror and restore only the tabs actually closed.
        await ev(async()=>{
          const {all,put}=await import('./core/db.js');
          const record=(await all('archives')).find(item=>item.readingRecovery);
          record.archive.tabs=[];
          await put('archives',record);
        });
        await d.stop();
        await d.launch('first',false,me);
        await view('settings');
        await click('#settingsAdvanced > summary');
        await click('#settingsAdvanced [data-view=archivesView]');
        await match('#archives',/Reading recovery verified/);
        await d.press('#archives','Restore in new windows');
        await visible('#confirmRestore');
        await click('#confirmRestore');
        await match('#status',/2 tabs opened/);
        const restored=(await d.db('receipts')).find(row=>row.kind==='restore');
        assert.equal(restored.tabs.length,2);
        // Vivaldi may defer loading a whole unfocused window. Select each new
        // synthetic tab just as a user would before verifying its final URL.
        const targets=new Set([current,webtoon]);
        for (const {tabId,windowId} of restored.tabs) {
          const tab=(await tabs()).find(row=>row.id===tabId);
          const url=tab.url||tab.pendingUrl;
          assert.ok(targets.delete(url));
          await until(async()=>{
            const current=(await tabs()).find(row=>row.id===tabId);
            if ((current?.url||current?.pendingUrl)!==url||current.windowId!==windowId) return false;
            if (current.status==='complete'&&current.url===url) return true;
            // A window can finish selecting its initial tab after creation.
            // Only reselect our exact tab if Vivaldi has left it inactive.
            await ev(async({tabId,windowId})=>{
              if (!(await chrome.windows.get(windowId)).focused) await chrome.windows.update(windowId,{focused:true});
              if (!(await chrome.tabs.get(tabId)).active) await chrome.tabs.update(tabId,{active:true});
            },{tabId,windowId});
            return false;
          },'restored chapter loads when selected',15000).catch(async error=>{
            const tab=(await tabs()).find(row=>row.id===tabId);
            throw Error('Could not activate restored chapter '+JSON.stringify({url,active:tab?.active,status:tab?.status,
              address:tab?.url,pending:tab?.pendingUrl,hits:d.readerHits().length}),{cause:error});
          });
        }
        assert.equal(targets.size,0);
        await until(async()=>{
          const reopened=await remaining();
          return reopened.includes(current)&&reopened.includes(webtoon);
        },'both selected chapters loaded in the restored window',5000);
        await d.stop();
        await d.launch('second',false,me);
        assert.equal((await d.db('entries')).length,0);
        await view('library');
        await count(6);
        assert.equal(await ev(()=>document.querySelectorAll('#linkedRows article').length),6);
        assert.equal(await ev(sel=>document.querySelector(sel+' .favorite').getAttribute('aria-pressed'),imported),'true');
        assert.equal(await ev(sel=>document.querySelector(sel+' .resume').title,imported),current);
        assert.match(await shelfLabel(),/Chapter 39/);
        await click(imported+' .resume');
        await until(async()=>(await remaining()).includes(current),'restored resume points to the exact chapter');
        assert.equal((await remaining()).includes(catalog),false);
        await d.stop();
        await d.launch('second',false,other);
        await view('library');
        await match('#linkedVisible',/^0 titles on your account$/);
        assert.equal((await d.message('reading-recovery-list')).length,0);
        assert.equal(await d.message('reading-match-current'),null);
        assert.equal(calls.length,0);
      } catch (error) {
        const state=await ev(()=>['status','recordCount','linkedStatus','linkedVisible','reviewCounts','readingPlanStatus','readingPlan','conflictStatus','conflictRows']
          .map(id=>document.getElementById(id)?.textContent?.slice(0,1300))).catch(()=>[]);
        throw new Error(last+' '+JSON.stringify(state)+' '+error.message,{cause:error});
      } finally {await d.finish();}
    });
  });
