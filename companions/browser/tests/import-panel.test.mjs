import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createRequire} from 'node:module';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pilotBrowser} from './pilot-vivaldi.mjs';

const site=process.env.OMNILIST_WEBSITE_SOURCE;
const chapter='https://mangak.io/titles/ABcd1234-paper-kite/Gx4hYz21-chapter-9';
const second='https://mangak.io/under-the-cedars/chapter-15';
const landing='https://mangak.io/distant-cloud';
const ambiguous='https://mangak.io/silver-grove/chapter-3';
const catalog='https://anilist.co/manga/4321/Some-title/';
const pages=new Map([chapter,second,landing,ambiguous,catalog].map(url=>[url,'<title>Reading fixture</title>']));

test('Vivaldi can create a chosen missing page, plan a series, and open the exact saved chapter on a new installation',
  {skip:!site||!process.env.VIVALDI_EXE,timeout:150000},async()=>{
    const req=createRequire(join(site,'package.json'));
    const {withSite,api,batches}=req('./server/tests/fixtures/recoverySite.cjs');
    const User=req('./server/models/user/user');
    await withSite(async({account,getOrigin,send,calls})=>{
      const me=await account('import-reader');
      const curator=await account('import-curator');
      await User.updateOne({_id:curator.owner},{$set:{role:'ADMIN'}});
      for (const writer of ['Ren Tanaka','Tori Sato']) {
        await send(api+'/mutations',await curator.login(),{type:'identity',baseRevision:0,
          media:{title:'Silver Grove',kind:'MANGA',shared:true,publication:{editionDetails:{
            creators:[writer],creatorCredits:[{name:writer,role:'writer'}]}}}});
      }
      const origin=getOrigin();
      const directory=await mkdtemp(join(tmpdir(),'omni-reader-import-'));
      let last='start';
      const d=await pilotBrowser({directory,origin,pages,automatic:false,gate:step=>{last=step;}});
      const {ev,click,text,tabs,until,screenshot}=d;
      const ready=selector=>until(()=>ev(s=>{
        const el=document.querySelector(s);
        return Boolean(el?.getClientRects().length&&!el.closest('[inert]')&&!el.disabled);
      },selector),selector);
      const has=(selector,re)=>until(async()=>re.test(await text(selector)),selector+' '+re);
      const library=()=>send(batches+'/library?account=1',me.browser);
      const idle=()=>ready('#readingPreview');
      try {
        await d.launch('first',false,me);
        await click('nav [data-view=library]');
        await has('#linkedVisible',/^0 titles on your account$/);
        const ids=await d.createTabs([chapter,second,landing,ambiguous,catalog]);
        const hits=d.readerHits().length;
        await click('nav [data-view=settings]');
        await click('#settingsAdvanced > summary');
        await click('#readingImport');
        await ready('[data-match=unmatched] input');
        assert.match(await text('#readingScope'),/3 chapter tabs · 1 series tab · Open tabs only/);
        assert.match(await text('#readingPlan'),/1 ambiguous · 2 unmatched · 1 series/);
        assert.equal(await ev(()=>document.querySelectorAll('[data-match] input:checked').length),0);
        assert.equal(await ev(()=>document.querySelector('#readingAllowProviders')),null);
        assert.equal(await ev(()=>document.querySelector('#readingCreate').disabled),true);
        assert.equal(await ev(()=>document.querySelector('#readingPlanSeries').disabled),true);
        assert.doesNotMatch(await text('#imports'),/anilist\.co|Local capture only/i);
        assert.equal((await library()).rows.length,0);
        await click('[data-match=unmatched] input[aria-label="Include Paper Kite"]');
        assert.equal(await text('#readingCreate'),'Create selected pages · 1');
        await screenshot('import-preview.png',{height:1090});
        await click('#readingCreate');
        await ready('[data-match=saved] .work-link');
        const one=await library();
        assert.deepEqual(one.rows.map(row=>row.title),['Paper Kite']);
        assert.equal(one.rows[0].sources[0].url,chapter);
        assert.equal(await ev(()=>document.querySelector('[data-match=saved] .work-link').href),origin+'/manga/'+one.rows[0].mediaId);
        assert.equal(await ev(()=>Boolean(document.querySelector('#readingCheckClose'))),false);
        assert.equal(await ev(()=>document.querySelector('[data-match=unmatched] input').checked),false);
        await click('[data-match=series] input');
        await click('#readingPlanSeries');
        await has('#readingPlan',/2 saved/);
        await idle();
        const list=await library();
        assert.equal(list.rows.length,2);
        const series=list.rows.find(row=>row.title==='Distant Cloud');
        assert.equal(series.status,'planning');
        assert.equal(series.resumeChapter??null,null);
        assert.equal(await ev(()=>document.querySelectorAll('[data-match=saved] .work-link').length),2);
        assert.equal(d.readerHits().length,hits);
        assert.equal((await tabs()).filter(t=>ids.includes(t.id)).length,5);
        await screenshot('import-saved.png',{height:1120});
        await click('nav [data-view=conflicts]');
        await ready('#pendingEditions button');
        await has('#pendingEditions',/Silver Grove/);
        assert.equal((await library()).rows.length,2);
        await screenshot('conflict-preview.png',{height:710});
        await click('#pendingEditions button');
        await ready('#conflictRows .edition button');
        assert.equal(await ev(()=>document.querySelectorAll('#conflictRows .edition').length),2);
        assert.equal(await ev(()=>document.querySelectorAll('#pendingEditions article').length),0);
        await has('#conflictRows',/Ren Tanaka/);
        await has('#conflictRows',/Tori Sato/);
        await click('#conflictRows .edition button');
        await has('#conflictStatus',/^No conflicts\.$/);
        assert.equal((await library()).rows.length,3);
        assert.equal((await tabs()).filter(t=>ids.includes(t.id)).length,5);
        assert.equal(d.readerHits().length,hits);
        await d.stop();
        await d.launch('second',false,me);
        await click('nav [data-view=library]');
        await has('#linkedVisible',/^3 titles on your account$/);
        assert.equal((await d.db('entries')).length,0);
        await has('#linkedRows',/Open Ch\. 9/);
        assert.equal(await ev(()=>document.querySelector('.resume[aria-label="Resume Paper Kite at chapter 9"]').title),chapter);
        await has('#linkedBreakdown',/2 with chapters .* 1 with series/);
        await ev(()=>{const s=document.querySelector('#linkedFilter');s.value='planning';s.dispatchEvent(new Event('change'));});
        await has('#linkedRows',/Open series/);
        assert.equal(await ev(()=>document.querySelector('.resume[aria-label="Open series for Distant Cloud"]').title),landing);
        await click('.resume[aria-label="Open series for Distant Cloud"]');
        await until(async()=>(await tabs()).some(t=>t.url===landing),'open saved landing page');
        await click('#linkedAll');
        await screenshot('import-fresh-library.png',{height:780});
        await click('.resume[aria-label="Resume Paper Kite at chapter 9"]');
        await until(async()=>(await tabs()).some(t=>t.url===chapter&&t.status==='complete'),'resume exact chapter');
        assert.ok(calls.some(call=>call.title==='Paper Kite'));
        assert.ok(calls.some(call=>call.title==='Distant Cloud'));
      } catch(error) {
        const state=await ev(()=>['status','linkedStatus','linkedVisible','readingPlanStatus','readingPlan','conflictStatus','conflictRows']
          .map(id=>document.getElementById(id)?.textContent?.slice(0,750))).catch(()=>[]);
        throw Error(last+' '+JSON.stringify(state)+' '+error.message,{cause:error});
      } finally {await d.finish();}
    });
  });
