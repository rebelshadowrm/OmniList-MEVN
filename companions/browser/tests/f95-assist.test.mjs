import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pilotBrowser} from './pilot-vivaldi.mjs';
import {game,withoutStyles} from '../extension/core/f95-provider.js';

const site=process.env.OMNILIST_WEBSITE_SOURCE;
test('discard CSS without changing account fields, links, or literal text in posts',()=>{
  const page='<html data-csrf="fixture" style="margin:0"><head><STYLE media="all">p{color:red}</STYLE>'+
    '<link rel="canonical" href="/threads/17/"></head><body><h1 StYle = \'color:red\' title="a > b style=choice">Game</h1>'+
    '<article style=color:blue data-style="ok">Use style=original<br>1.2</article></body></html>';
  assert.equal(withoutStyles(page),'<html data-csrf="fixture"><head><link rel="canonical" href="/threads/17/"></head>'+
    '<body><h1 title="a > b style=choice">Game</h1><article data-style="ok">Use style=original<br>1.2</article></body></html>');
});
test('HTML attribute recovery removes presentation and keeps the following fields separate',()=>{
  const page='<html/style="margin:0"data-csrf="check"><!--test--!><title>Forum</title/>'+
    '<p data-label="style=hello"STYLE="color:red"class="title">Keep</p>'+
    '<a href="/threads/t.17/?style=wide" /style=color:gray>Link</a>'+
    '<span data-style="x" style>More</span><style>body{color:red}</style/><br>';
  assert.equal(withoutStyles(page),'<html data-csrf="check"><!--test--!><title>Forum</title/>'+
    '<p data-label="style=hello" class="title">Keep</p>'+
    '<a href="/threads/t.17/?style=wide">Link</a><span data-style="x">More</span><br>');
});
test('only allowlisted game fields leave the background parser',()=>{
  assert.deepEqual(game({thread_id:320,title:'Test',secret:'private',creator:'Studio',tags:[{name:'RPG',foo:'private'}],
    cover:'https://example.org/path?private=true'}),{thread_id:'320',title:'Test',creator:'Studio',tags:['RPG']});
  assert.throws(()=>game({thread_id:'invalid',title:'Test'}));
});
test('Vivaldi detects the actual profile, asks for approval, checks the member and relays one typed result',
  {skip:!site||!process.env.VIVALDI_EXE,timeout:100000},async()=>{
    const req=createRequire(join(site,'package.json'));
    const {withSite,api}=req('./server/tests/fixtures/recoverySite.cjs');
    await withSite(async({account,getOrigin,send})=>{
      const me=await account('browser-assist');
      const origin=getOrigin(), directory=await mkdtemp(join(tmpdir(),'omni-f95-browser-'));
      const call=(action,body)=>send(api+'/f95-browser/'+action,me.desktop,body);
      let mode='guest',searches=0;
      const profile='https://f95zone.to/account/', login='https://f95zone.to/login/';
      const query='https://f95zone.to/sam/latest_alpha/latest_data.php?cmd=list&cat=games&page=1&search=Test+Game&sort=likes&rows=15';
      const pages=new Map([
        [profile,headers=>{
          if (mode==='cooldown') return {status:429,headers:{'Retry-After':'420'},body:'Slow down'};
          if (mode==='guest'||!headers.cookie?.includes('omniFixture=ready'))
            return '<html data-logged-in="false"><title>Log in | F95zone</title></html>';
          return '<html data-logged-in="true" data-csrf="fixture"><title>Account</title><a class="p-navgroup-link--user"><span data-user-id="'+
            (mode==='wrong'?'40002':'41001')+'">Synthetic</span></a><p>Private account details</p></html>';
        }],
        [login,{headers:{'Set-Cookie':'omniFixture=ready; HttpOnly; SameSite=Lax; Secure; Path=/'},body:'<title>Fixture</title>'}],
        ['https://f95zone.to/search/search/',(_,method)=>{
          assert.equal(method,'POST');
          return '<main class="p-body"><h2 class="contentRow-title"><a href="/threads/game.31712/">Test Game</a></h2></main>';
        }],
        ['https://f95zone.to/threads/31712/',{body:'<h1 class="p-title-value">Test Game</h1>'+
          '<article class="message--post"><div class="message-body"><div class="bbWrapper">Remake v1.3<br/><b>Developer</b>: Studio '+
          '<a href="https://www.patreon.com/DrPinkCake/overview?ref=test">Patreon</a> '+
          '<a href="https://subscribestar.adult/syn-gamez">Support</a> '+
          '<a href="https://studio.itch.io/game">itch</a><a href="https://twitter.com/Studio">Twitter</a>'+
          '<a href="https://patreon.com.bad.test/other">wrong</a><br/>Other details <a href="https://patreon.com/other">Other</a></div></div></article>'}],
        [query,headers=>{
          searches++;
          assert.ok(headers.cookie?.includes('omniFixture=ready'));
          return {headers:{'Content-Type':'application/json'},body:JSON.stringify({status:'ok',msg:{data:[
            {thread_id:31712,title:'Test Game',creator:'Studio',notes:'never relay',cover:'https://example.org/fake'}
          ]}})};
        }]
      ]);
      const pilot=await pilotBrowser({directory,origin,pages,assist:true,automatic:false,gate:()=>{}});
      const {until,ev,click}=pilot;
      try {
        await pilot.launch('first',false,me);
        const styles=await ev(async()=>{
          const frame=document.createElement('iframe');
          try {
            await new Promise(resolve=>{
              frame.onload=resolve;
              frame.src='feed-parser.html';
              document.body.append(frame);
            });
            const {withoutStyles}=await import('./core/f95-provider.js');
            const violations=[];
            frame.contentDocument.addEventListener('securitypolicyviolation',e=>violations.push(e.effectiveDirective));
            const parser=new frame.contentWindow.DOMParser();
            const page='<html style="padding:0" data-csrf="check">'+
              '<style>p{color:red}</style><h1 data-label="title"style="color:blue">Test</h1>'+
              '<p/style="color:gray">Text</p>'+
              Array.from({length:100},(_,i)=>'<span style="padding:'+i+'px">x</span>').join('')+'</html>';
            const doc=parser.parseFromString(withoutStyles(page),'text/html');
            await new Promise(resolve=>setTimeout(resolve,100));
            return [violations,doc.documentElement.dataset.csrf,doc.querySelector('h1').textContent,
              doc.querySelectorAll('[style],style').length,doc.querySelectorAll('span').length];
          } finally { frame.remove(); }
        });
        assert.deepEqual(styles,[[],'check','Test',0,100]);
        assert.equal((await call('start',{interactive:false,revision:0})).state,'unavailable');
        const {id}=await call('start',{interactive:true,revision:0});
        assert.ok(id);
        const newTab=await ev(async url=>(await chrome.tabs.create({url})).id,origin+'/f95-connect#'+id);
        const tab=await pilot.assistTab();
        const text=selector=>ev(s=>document.querySelector(s)?.textContent,selector,tab);
        await until(()=>ev(()=>document.querySelector('#actions')?.hidden===false,null,tab),'extension consent');
        assert.equal((await call('status',{id})).state,'confirm');
        assert.equal(pilot.readerHits().length,0);
        await click('#allow',tab);
        await until(async()=> (await text('#notice'))?.includes('Sign in on F95'),'signed out');
        assert.equal(searches,0);
        mode='valid';
        await pilot.createTabs([login]);
        await click('#allow',tab);
        await until(async()=> (await text('#notice'))?.includes('41001'),'valid member');
        const approval=await call('status',{id});
        assert.equal(approval.state,'ready');
        assert.equal(searches,0);
        await send(api+'/f95-connection',me.desktop,{memberId:'41001',revision:0},200,undefined,'PUT');
        let pair=approval.pair;
        await call('activate',{id,pair});
        const ready=async() => (await call('start',{interactive:false,revision:1})).pair===pair;
        await until(ready,'paired listener');
        const lookup=async(operation,args={})=>{
          let r=await call('lookup',{operation,args,pair});
          while(r.state==='waiting') {await delay(40);r=await call('poll',{id:r.id});}
          return r;
        };
        const find=()=>lookup('search',{field:'search',term:'Test Game',page:1});
        assert.equal((await lookup('member')).memberId,'41001');
        assert.deepEqual((await find()).data,{items:[{thread_id:'31712',title:'Test Game',creator:'Studio'}]});
        assert.equal(searches,1);
        assert.deepEqual((await lookup('forum',{mode:'forum',term:'Test Game',page:1})).data,
          {items:[['31712','Test Game']],more:false});
        const thread=await lookup('thread',{id:'31712',versions:['1.3']});
        assert.deepEqual(thread.data,{id:'31712',title:'Test Game',firstPostRead:true,profiles:['patreon:drpinkcake','subscribestar:syn-gamez','itch:studio','x:studio'],
          clues:{remake:['Remake v1.3'],'v1.3':['Remake v1.3']}});
        mode='wrong';
        assert.equal((await find()).state,'member_mismatch');
        mode='cooldown';
        assert.deepEqual(await find(),{state:'rate_limited',retryAfter:420});
        assert.equal(searches,1);
        assert.equal((await pilot.message('f95-assist-status')).enabled,true);
        await pilot.message('f95-assist-stop');
        assert.equal((await pilot.message('f95-assist-status')).enabled,false);
        assert.equal(await ready(),false);
        assert.ok(await ev(async id=>!!await chrome.tabs.get(id),newTab));
        const hits=pilot.readerHits().length;
        for (const kind of ['decline','deny','cooldown','close']) {
          // Only navigate the one tab created by this disposable fixture.
          await ev(async id=>{await chrome.tabs.update(id,{url:'about:blank'});},newTab);
          await until(()=>ev(async id=>(await chrome.tabs.get(id)).url==='about:blank',newTab),'returned from test consent');
          const check=await call('start',{interactive:true,revision:1});
          await ev(async ({id,url})=>{await chrome.tabs.update(id,{url});},{id:newTab,url:origin+'/f95-connect#'+check.id});
          const next=await pilot.assistTab();
          await until(()=>ev(()=>document.querySelector('#actions')?.hidden===false,null,next),'another test approval');
          if (kind==='deny') await ev(()=>{
            chrome.permissions.request=async()=>false;
          },null,next);
          if (kind==='close') {
            // Closing other tabs has no effect. Closing the approval returns to Desktop.
            const separate=await ev(async()=> (await chrome.tabs.create({url:'about:blank'})).id);
            await ev(async id=>{await chrome.tabs.remove(id);},separate);
            assert.equal((await call('status',{id:check.id})).state,'confirm');
            await ev(async id=>{await chrome.tabs.remove(id);},newTab);
            assert.deepEqual(await call('status',{id:check.id}),{state:'declined'});
            assert.equal(pilot.readerHits().length,hits+1);
            continue;
          } else await click(kind==='decline'?'#decline':'#allow',next);
          await until(()=>ev(()=>document.querySelector('#actions')?.hidden===true,null,next),'consent returned to Desktop');
          const status=await call('status',{id:check.id});
          if (kind==='cooldown') assert.deepEqual(status,{state:'rate_limited',retryAfter:420});
          else {
            assert.deepEqual(status,{state:'declined'});
            assert.equal(pilot.readerHits().length,hits);
          }
        }
        assert.equal(searches,1);

        // A normal device connection is persisted by the extension. This fixture
        // initially uses session storage, so persist only its disposable grant
        // before restarting the isolated profile.
        assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
        await ev(async account=>new Promise((resolve,reject)=>{
          const req=indexedDB.open('omnilist-companion-credentials',1);
          req.onerror=()=>reject(req.error);
          req.onsuccess=()=>{
            const db=req.result, tx=db.transaction('session','readwrite');
            tx.objectStore('session').put(account,'website');
            tx.oncomplete=()=>{db.close();resolve(true);};
            tx.onerror=()=>reject(tx.error);
          };
        }),{auth:'device',origin,userId:me.owner,token:me.browser,name:'Disposable reader',expiresAt:Date.now()+600000});
        mode='valid';
        const again=await call('start',{interactive:true,revision:1});
        await ev(async url=>{await chrome.tabs.create({url});},origin+'/f95-connect#'+again.id);
        const reapprove=await pilot.assistTab();
        await until(()=>ev(()=>document.querySelector('#actions')?.hidden===false,null,reapprove),'approval before restart');
        await click('#allow',reapprove);
        await until(()=>ev(()=>document.querySelector('#heading')?.textContent==='Return to Desktop',null,reapprove),'browser approved');
        const consent=await call('status',{id:again.id});
        assert.equal(consent.state,'ready');
        pair=consent.pair;
        await call('activate',{id:again.id,pair});
        await until(ready,'paired before restart');
        await pilot.stop();
        const hitCount=pilot.readerHits().length;
        await pilot.launch('first');
        await until(ready,'reopened Vivaldi without a new consent');
        assert.equal((await pilot.message('f95-assist-status')).enabled,true);
        assert.equal(pilot.readerHits().length,hitCount);
        await pilot.createTabs([login]);
        assert.equal((await lookup('member')).memberId,'41001');
        assert.equal(searches,1);
        await pilot.message('device-disconnect');
        assert.equal((await pilot.message('f95-assist-status')).enabled,false);
        assert.equal(await ready(),false);
        assert.equal(await ev(async()=>(await chrome.storage.local.get('f95DesktopAssistance')).f95DesktopAssistance===undefined),true);
      } finally {
        await pilot.finish();
        await rm(directory,{recursive:true,force:true,maxRetries:5});
      }
    });
  });
