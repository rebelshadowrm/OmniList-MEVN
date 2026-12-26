import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectBrowser,cleanupPreview,closePreview} from '../extension/core/browser.js';
import {saveArchive} from '../extension/core/library.js';
import {beginGameJob,advanceGameJob,gameCleanupEvidence} from '../extension/core/game-enrollment.js';
import {get,put} from '../extension/core/db.js';
import {accountKey} from '../extension/core/account-scope.js';

const id=n=>String(n).padStart(24,'0');
const account={origin:'https://website.example',userId:id(1),token:'synthetic'};
const owner=accountKey(account),thread='99102',key='game:f95:'+thread;
const url='https://f95zone.to/threads/synthetic.99102/';
const claim={domain:'GAME',provider:'F95',externalId:thread};
const trackingId=id(2),mediaId=id(3),interestId=id(4);
const media={id:mediaId,title:'Synthetic',kind:'GAME',externalRefs:[],workState:'details-under-review'};
const tracked={type:'tracking',id:trackingId,revision:4,value:{media,status:'planning',visibility:'private'}};
const page={id:interestId,provider:'F95',externalId:thread,revision:1,state:'watchlist',conflict:false,
  details:{links:[url]},returnUrl:'https://f95zone.to/threads/'+thread+'/'};

test('an unverified tentative receipt or cached sourceVerified flag never releases a last tab',async t=>{
  const storage={},removed=[];
  let tabs=[{id:17,windowId:9,groupId:-1,index:0,url,active:false,pinned:false,incognito:false,status:'complete',title:'Synthetic'}];
  const original=globalThis.chrome;
  t.after(()=>{globalThis.chrome=original;});
  globalThis.chrome={tabs:{query:async()=>tabs,get:async id=>tabs.find(tab=>tab.id===id),
    remove:async id=>{removed.push(id);tabs=tabs.filter(tab=>tab.id!==id);}},
    windows:{getAll:async()=>[{id:9,type:'normal',incognito:false}]},
    storage:{session:{get:async()=>structuredClone(storage),set:async v=>Object.assign(storage,structuredClone(v)),
      remove:async name=>{delete storage[name];}}}};
  const caps={revision:1,gameEnrollment:true,gameSourceClaims:{revision:1},gameInterests:{revision:1,privateDetails:true}};
  const payloads=[];
  t.mock.method(globalThis,'fetch',async (address,options)=>{
    const path=address.split('/api/companion/v1')[1];
    if (path==='/capabilities') return Response.json({available:true,savedWork:caps});
    if (path==='/imports') {
      payloads.push(JSON.parse(options.body));
      return Response.json({results:[{row:0,state:'saved',outcome:{state:'tentative',resolution:'unresolved',
        saved:{mediaId,trackingId,trackingRevision:4,workState:media.workState,tracking:{status:'planning',visibility:'private'}}}}]});
    }
    if (path.startsWith('/sync?')) return Response.json({cursor:4,hasMore:false,
      changes:path.startsWith('/sync?after=0&')?[tracked]:[]});
    if (path==='/game-interests') return Response.json({ownerId:account.userId,rows:[page],next:null});
    if (path.endsWith('/game-source-claims')) return Response.json({trackingId,claims:[{...claim,verification:'unverified'}]});
    throw Error('Unexpected test call '+path);
  });
  const archive=await inspectBrowser();
  await saveArchive(archive,true,{liveCapture:true,owner});
  await beginGameJob(account,archive.id,caps);
  await advanceGameJob(account);
  const savedKey='f95-enrollment|'+owner+'|'+key;
  const cached=await get('settings',savedKey);
  const context={owner,evidence:(keys,action)=>gameCleanupEvidence(account,keys,action)};
  const preview=()=>cleanupPreview(archive.id,{action:'saved-interests'},context);
  const first=await preview();
  await closePreview(first.token,'saved-interests',context);
  const initial=removed.length;
  tabs=archive.tabs.map(tab=>({...tab,id:tab.tabId,incognito:false,status:'complete'}));
  await put('settings',{id:savedKey,sourceVerified:true,state:'saved',trackingId,mediaId,trackingRevision:4});
  await put('settings',{id:'game-interests|'+owner+'|'+key,state:'interested',key,revision:1,interestId});
  const stale=await preview();
  await closePreview(stale.token,'saved-interests',context);
  assert.equal(payloads.length,1);
  assert.deepEqual({trusted:!!cached?.sourceVerified,first:first.tabs.length,initial,stale:stale.tabs.length,removed:removed.length},
    {trusted:false,first:0,initial:0,stale:0,removed:0});
  assert.equal(payloads[0].rows[0].patch.visibility,'private');
});
