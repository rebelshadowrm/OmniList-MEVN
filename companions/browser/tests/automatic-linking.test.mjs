import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createRequire} from 'node:module';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pilotBrowser} from './pilot-vivaldi.mjs';
import {recognizedTabs} from '../extension/core/automatic-linking.js';

const site=process.env.OMNILIST_WEBSITE_SOURCE;
const chapter='https://mangak.io/titles/ABcd1234-paper-kite/Gx4hYz21-chapter-9';
const known='https://mangak.io/quiet-meadow/chapter-6';
const landing='https://mangak.io/distant-cloud';
const ambiguous='https://mangak.io/silver-grove/chapter-3';
const custom='https://reader.example/series/night-train/chapter-42';
const unrelated='https://unrelated.example/series/never-send/chapter-9';
const game='https://f95zone.to/threads/sunrise.9977/';
const copy='https://f95zone.to/threads/renamed.9977/';
const second='https://f95zone.to/threads/twilight.9989/';
const next='https://mangak.io/quiet-meadow/chapter-7';
const more='https://reader.example/series/night-train/chapter-43';
const initial=[chapter,known,landing,ambiguous,custom,unrelated,game,copy];
const pages=new Map([...initial,next,more,second].map(url=>[url,'<title>Do not send document titles</title>']));

test('only recognized URLs enter the automatic queue, with no arbitrary page metadata',()=>{
  const basic={id:8,windowId:2,title:'Title never shared'};
  const data=recognizedTabs([...initial,game+'?token=private',chapter+'?token=private',
    'https://anilist.co/manga/3/','https://mangak.io/search'].map(url=>({...basic,url}))
    .concat([{...basic,url:second,incognito:true},{...basic,url:next,pendingUrl:unrelated}]),[]);
  assert.deepEqual(data.reading.tabs.map(t=>t.url),initial.slice(0,4));
  assert.deepEqual(data.games,[{thread:'9977',links:[game,copy]}]);
  assert.doesNotMatch(JSON.stringify(data),/never-send|Title never shared|token=private|reader\.example/);
});

test('Vivaldi startup, rule save, decisions, navigation and restart use the signed-in account and keep every tab',
  {skip:!site||!process.env.VIVALDI_EXE,timeout:180000},async()=>{
    const req=createRequire(join(site,'package.json'));
    const {withSite,api,batches}=req('./server/tests/fixtures/recoverySite.cjs');
    const User=req('./server/models/user/user');
    await withSite(async({account,getOrigin,send,calls})=>{
      const me=await account('auto-reader'),other=await account('auto-other'),curator=await account('auto-curator');
      await User.updateOne({_id:curator.owner},{$set:{role:'ADMIN'}});
      for (const [title,writer] of [['Silver Grove','Ren Tanaka'],['Silver Grove','Tori Sato'],['Quiet Meadow','Van Ames']]) {
        await send(api+'/mutations',await curator.login(),{type:'identity',baseRevision:0,
          media:{title,kind:'MANGA',shared:true,publication:{editionDetails:{
            creators:[writer],creatorCredits:[{name:writer,role:'writer'}]}}}});
      }
      const origin=getOrigin();
      const directory=await mkdtemp(join(tmpdir(),'omni-automatic-'));
      let last='start';
      const d=await pilotBrowser({directory,origin,pages,gate:step=>{last=step;}});
      const {click,until,text,ev,message,tabs}=d;
      const library=async(user=me)=>(await send(batches+'/library?account=1',user.browser)).rows;
      const interests=async(user=me)=>(await send(api+'/game-interests',user.browser)).rows;
      const done=after=>until(async()=>{
        const state=await message('automatic-status');
        return state.phase==='done'&&state.finishedAt>(after??0)&&state;
      },'automatic completion',32000);
      const titles=async()=> (await library()).map(row=>row.title).sort();
      const present=async urls=>assert.deepEqual((await tabs()).filter(t=>urls.includes(t.url)).map(t=>t.url).sort(),[...urls].sort());
      try {
        await d.launch('first',false,me,initial);
        let state=await done();
        assert.equal(state.enabled,true);
        assert.equal(state.readingTabs,4);
        assert.equal(state.threads,1);
        assert.equal(state.interests,1);
        assert.equal(state.choices,1);
        assert.deepEqual(state.issues,[]);
        await present(initial);
        assert.deepEqual(await titles(),['Distant Cloud','Paper Kite','Quiet Meadow']);
        const fresh=await library();
        assert.equal(fresh.find(row=>row.title==='Quiet Meadow').identified,true);
        assert.equal(fresh.find(row=>row.title==='Distant Cloud').status,'planning');
        assert.equal(fresh.find(row=>row.title==='Paper Kite').status,'reading');
        assert.equal(state.batches.remaining,0);
        assert.equal(state.batches.sent,state.batches.total);
        assert.equal(fresh.find(row=>row.title==='Paper Kite').sources[0].resolution,'no-match');
        assert.equal(fresh.find(row=>row.title==='Paper Kite').sources[0].url,chapter);
        const games=await interests();
        assert.equal(games.length,1);
        assert.ok(games[0].trackingId && games[0].mediaId);
        assert.equal(games[0].tracking.status,'planning');
        assert.doesNotMatch(JSON.stringify([games,fresh]),/Do not send|never-send|night-train/);
        assert.equal((await d.db('archives')).length,0);
        await click('nav [data-view=library]');
        await until(async()=>/Paper Kite/.test(await text('#linkedRows')),'new reader pages visible');
        await d.screenshot('automatic-library.png',{height:1110});
        await click('#reviewOpenTabs');
        await until(async()=>/3 chapter tabs/.test(await text('#tabSummary')),'chapter counts');
        assert.equal(await ev(()=>document.querySelector('#closeSavedTabs').disabled),true);
        assert.equal(await ev(()=>document.querySelectorAll('#tabChoices input:checked').length),0);
        await click('nav [data-view=library]');
        await click('#importResults summary');
        await until(async()=>/Silver Grove .*Choose in Conflicts/.test(await text('#importOutcomes')),'import outcomes');
        await click('#importResults summary');
        await click('#automaticReview');
        await until(async()=>/Ren Tanaka/.test(await text('#conflictRows')),'automatic edition decision');
        assert.match(await text('#conflictRows'),/Tori Sato/);
        await d.screenshot('automatic-conflict.png',{height:960});
        await click('#conflictRows .edition button');
        await until(async()=>/^No conflicts\.$/.test(await text('#conflictStatus')),'decision verified');
        assert.equal((await message('automatic-status')).choices,0);
        assert.deepEqual(await titles(),['Distant Cloud','Paper Kite','Quiet Meadow','Silver Grove']);
        assert.equal((await library()).find(row=>row.title==='Silver Grove').resumeChapter,'3');
        await click('nav [data-view=settings]');
        await ev(()=>{
          chrome.downloads.download=async ({url})=>{
            globalThis.report=await (await fetch(url)).json();
            return 1;
          };
        });
        await click('#diagnosticReport');
        const report=await until(()=>ev(()=>globalThis.report),'anonymous support report');
        assert.equal(report.counts.readingTabs,4);
        assert.doesNotMatch(JSON.stringify(report),/https?:|mangak|reader\.example|Silver Grove|Disposable reader|[a-f0-9]{24}/i);
        assert.equal(await ev(()=>document.querySelectorAll('#automaticEnabled,#readingBatchProviders,#checkWebsite').length),0);
        await ev(url=>{document.querySelector('#readingSample').value=url;},custom);
        await click('#previewReadingSource');
        assert.equal(await ev(()=>document.querySelector('#readingTrack')),null);
        // The isolated browser has no interactive permission prompt. Check the
        // URL-only path when access to page contents is declined.
        await ev(()=>{chrome.permissions.request=async()=>false;});
        await click('#saveReadingSource');
        state=await done(state.finishedAt);
        assert.equal(state.readingTabs,5);
        assert.equal(state.interests,1); // Reader rule did not re-read the F95 inbox.
        assert.deepEqual(state.issues,[]);
        assert.equal((await library()).find(row=>row.title==='Night Train').sources[0].url,custom);
        const before=await message('reading-match-preview',{includeEarlier:false});
        await d.createTabs([next,more,second]);
        state=await done(state.finishedAt);
        assert.equal(state.threads,2);
        assert.equal((await interests()).length,2);
        const savedLinks=(await library()).find(row=>row.title==='Quiet Meadow').sources;
        assert.ok(savedLinks.some(link=>[link,...link.positions].some(p=>p.url===next)));
        assert.ok(savedLinks.some(link=>[link,...link.positions].some(p=>p.url===known)));
        const customLinks=(await library()).find(row=>row.title==='Night Train').sources;
        assert.ok(customLinks.some(link=>[link,...link.positions].some(p=>p.url===more)));
        assert.ok(customLinks.some(link=>[link,...link.positions].some(p=>p.url===custom)));
        assert.deepEqual(state.issues,[]);
        assert.equal((await message('reading-match-current')).token,before.token);
        await present([...initial,next,more,second]);
        const snapshot=async()=>JSON.stringify([await library(),await interests()]);
        const saved=await snapshot();
        await message('automatic-start');
        state=await done(state.finishedAt);
        assert.equal(state.interests,2);
        assert.equal(await snapshot(),saved);
        await d.stop();
        // The real profile restores its own tabs. Do not manufacture a
        // second copy of every restored tab in the test harness.
        await d.launch('first',false,me);
        await done(state.finishedAt);
        assert.equal(await snapshot(),saved);
        assert.equal((await library(other)).length,0);
        assert.equal((await interests(other)).length,0);
        assert.ok(calls.some(call=>call.title==='Paper Kite'));
        assert.ok(!calls.some(call=>['Quiet Meadow','Silver Grove'].includes(call.title)));
        await present([...initial,next,more,second]);
        await click('nav [data-view=library]');
        await click('#reviewOpenTabs');
        await until(async()=>await ev(()=>!!document.querySelector('#tabChoices input')),'saved chapter comparison');
        await click('#tabChoices input');
        assert.match(await text('#closeSavedTabs'),/1$/);
        await click('#closeSavedTabs');
        await until(async()=>/^1 closed/.test(await text('#tabSummary')),'close one selected chapter');
        assert.equal((await d.db('archives')).filter(row=>row.readingRecovery).length,1);
        assert.equal(await snapshot(),saved);
      } catch (error) {
        console.error('Synthetic test stage',last,await message('automatic-status').catch(()=>null),
          await text('#status').catch(()=>null),await text('#conflictStatus').catch(()=>null));
        throw error;
      } finally {await d.finish();}
    });
  });

test('automatic intake spans F95 pages and chapter batches without replaying older chapters',
  {skip:!site||!process.env.VIVALDI_EXE,timeout:180000},async()=>{
    const req=createRequire(join(site,'package.json'));
    const {withSite,batches}=req('./server/tests/fixtures/recoverySite.cjs');
    const {ReadingObservation}=req('./server/models/companion');
    await withSite(async({account,getOrigin,send,calls})=>{
      const me=await account('automatic-batches');
      const games=Array.from({length:51},(_,i)=>'https://f95zone.to/threads/example.'+(12101+i)+'/');
      const chapters=Array.from({length:51},(_,i)=>'https://mangak.io/red-willow/chapter-'+(1+i));
      const urls=[...games,'https://f95zone.to/threads/alias.12101/',...chapters];
      const directory=await mkdtemp(join(tmpdir(),'omni-auto-pages-'));
      const d=await pilotBrowser({directory,origin:getOrigin(),pages:new Map(urls.map(url=>[url,'<title>Fixture</title>'])),gate:()=>{}});
      const {message,ev,until}=d;
      const done=after=>until(async()=>{
        const current=await message('automatic-status');
        return current.phase==='done'&&current.finishedAt>after&&current;
      },'all automatic batches',60000);
      const snapshot=async()=>({
        games:await ev(async()=>{
          const {linkedAccount}=await import('./core/linked-account.js');
          const {readGameInterests}=await import('./core/account.js');
          return [...(await readGameInterests(await linkedAccount())).values()].map(row=>[row.externalId,row.revision]).sort();
        }),
        reading:(await send(batches+'/library?account=1',me.browser)).rows,
        observations:await ReadingObservation.countDocuments({owner:me.owner}),
      });
      try {
        await d.launch('first',false,me,urls);
        const initial=await done(0);
        assert.deepEqual(initial.issues,[]);
        assert.equal(initial.choices,0);
        assert.equal(initial.threads,games.length);
        assert.equal(initial.interests,games.length);
        assert.equal(initial.readingTabs,chapters.length);
        const first=await snapshot();
        assert.equal(first.games.length,games.length);
        assert.equal(first.reading.length,1);
        assert.equal(first.observations,chapters.length);
        await message('automatic-start');
        const repeated=await done(initial.finishedAt);
        assert.deepEqual(repeated.issues,[]);
        assert.equal(repeated.interests,games.length);
        const latest=await snapshot();
        assert.equal(latest.observations,first.observations);
        assert.deepEqual(latest,first);
        assert.equal((await d.tabs()).filter(t=>urls.includes(t.url)).length,urls.length);
        assert.deepEqual(calls.map(call=>call.title),['Red Willow','Red Willow']);
      } finally {await d.finish();}
    });
  });
