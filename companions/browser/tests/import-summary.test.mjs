import assert from 'node:assert/strict';
import test from 'node:test';
import {summarizeImport} from '../extension/core/import-summary.js';

test('717 synthetic occurrences reconcile by exact event, including one later continuation and a deferred save',()=>{
  const manifest={counts:{total:717},occurrences:{}},archive={tabs:[]};
  const job={completedParts:[],captureLinks:{},saved:true};
  const sourceRows=[];
  for(let i=0;i<701;i++) {
    const sourceKey=String(i%700),part={receipt:{batchId:String(i),total:1},expected:{}};
    const observations=[];
    for(let j=0;j<(i<13?2:1);j++) {
      const tabId=String(archive.tabs.length);
      const url='https://reader.invalid/'+sourceKey+'/'+i+'-'+j,chapter=String(i+j);
      const observedAt='2026-01-01T00:00:00.000Z';
      archive.tabs.push({id:tabId,url});
      manifest.occurrences[tabId]={key:'reading:'+sourceKey,state:'captured-reading',chapter};
      job.captureLinks[url]={sourceKey,chapter,normalized:url,observedAt};
      observations.push({resumeUrl:url,resumeChapter:chapter,observedAt});
    }
    const state=i<306?'deferred':i<312?'review':i<316?'tentative':'linked';
    const expected={source:{observations},proof:{state,trackingId:sourceKey},result:{state}};
    part.expected[sourceKey]=expected;
    sourceRows.push(expected);
    job.completedParts.push(part);
  }
  for(let i=0;i<3;i++) {
    const id=String(archive.tabs.length);
    archive.tabs.push({...archive.tabs[i],id});
    manifest.occurrences[id]={...manifest.occurrences[i],state:'duplicate-occurrence'};
  }
  const result=summarizeImport(manifest,archive,job);
  assert.deepEqual(result.summary,{selected:717,archived:717,excluded:0,unaccounted:0,missingRowEvidence:0,
    sources:700,submitted:701,continuations:1,verifiedRows:701,observations:714,verifiedObservations:714,
    sharedEvents:3,verifiedOccurrences:717,needsAttention:332,
    catalog:{deferred:306,review:6,tentative:4,linked:385}});
  assert.equal(result.occurrences[713].row,701);
  assert.equal(result.occurrences[0].row,1);
  delete sourceRows[0].proof;
  delete manifest.occurrences['716'];
  const changed=summarizeImport(manifest,archive,job);
  assert.equal(changed.summary.unaccounted,1);
  assert.equal(changed.occurrences[0].verified,false);
  assert.equal(changed.occurrences[713].verified,true);
  assert.equal(changed.occurrences[0].reason,'catalog-deferred');
  assert.equal(changed.summary.verifiedObservations,712);
  assert.equal(changed.summary.verifiedOccurrences,712);
});

test('a saved series cannot vouch for a different archived position or an excluded tab',()=>{
  const manifest={counts:{total:3},occurrences:{a:{key:'reading:a',state:'captured-reading',chapter:'9'},
    b:{state:'pending-navigation'},c:{state:'protected'}}};
  const archive={tabs:[{id:'a',url:'old'},{id:'b',url:'old'},{id:'c',url:'old'}]};
  const {occurrences,summary}=summarizeImport(manifest,archive,{saved:true,
    captureLinks:{old:{sourceKey:'source',normalized:'new',chapter:'9'}},
    receipt:{batchId:'batch',total:1},expected:{source:{source:{resumeUrl:'new'},progress:{resumeChapter:'8'},proof:{state:'linked'}}}});
  assert.equal(occurrences[0].reason,'unverified-observation');
  assert.equal(summary.excluded,2);
  assert.equal(summary.verifiedOccurrences,0);
});

test('a resume-only binding cannot vouch for an omitted observation or changed chapter',()=>{
  const manifest={counts:{total:1},occurrences:{a:{key:'reading:a',state:'captured-reading',chapter:'9'}}};
  const archive={tabs:[{id:'a',url:'old',capturedAt:'2026-01-01T00:00:00Z'}]};
  const link={sourceKey:'source',normalized:'new',chapter:'9',observedAt:archive.tabs[0].capturedAt};
  const job={saved:true,captureLinks:{old:link},receipt:{batchId:'b',total:1},expected:{
    source:{source:{resumeUrl:'new'},progress:{resumeChapter:'9'},proof:{state:'linked'}}}};
  assert.equal(summarizeImport(manifest,archive,job).occurrences[0].reason,'unverified-observation');
  delete link.observedAt;
  assert.equal(summarizeImport(manifest,archive,job).summary.verifiedOccurrences,1);
  manifest.occurrences.a.chapter='8';
  assert.equal(summarizeImport(manifest,archive,job).summary.verifiedOccurrences,0);
});

test('a catalog ID alone does not verify a game discovery and a held source stays visible',()=>{
  const archive={tabs:[{id:'a'},{id:'b'},{id:'c'},{id:'d'}]};
  const manifest={counts:{total:4},occurrences:{
    a:{key:'game:f95:1',state:'captured-game'},b:{key:'game:f95:1',state:'duplicate-occurrence'},
    c:{key:'game:f95:2',state:'captured-game'},d:{key:'game:f95:3',state:'captured-game'}}};
  const games={outcomes:{
    'game:f95:1':{row:1,state:'saved',resolution:'identified',mediaId:'game',trackingId:'item',sourceVerified:true},
    'game:f95:2':{row:2,state:'saved',resolution:'identified',mediaId:'other'},
    'game:f95:3':{state:'held',reason:'personal_reconciliation_required'}}};
  const {summary,occurrences}=summarizeImport(manifest,archive,null,games);
  assert.equal(summary.verifiedOccurrences,2);
  assert.equal(summary.unaccounted,0);
  assert.equal(summary.needsAttention,2);
  assert.equal(occurrences[0].row,occurrences[1].row);
  assert.equal(occurrences[2].reason,'game-unverified');
  assert.equal(occurrences[3].reason,'personal_reconciliation_required');
});
