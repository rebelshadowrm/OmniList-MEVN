import test from 'node:test';
import assert from 'node:assert/strict';
import {classify} from './reading-field-report.mjs';

test('continuations do not inflate captures, holds and incomplete searches stay separate',()=>{
  const review=n=>({sourceKey:String(n),state:'review',choices:Array(n).fill({}),choicesComplete:true});
  const linked={sourceKey:'a',state:'linked',mediaId:'a',trackingId:'t'};
  const out=classify([linked,{...linked},review(2),review(3),review(4),review(7),
    {sourceKey:'e',state:'tentative',resolution:'no-match'},
    {sourceKey:'f',state:'tentative',resolution:'incomplete'},
    {sourceKey:'g',state:'deferred'}, {sourceKey:'h',state:'review',choicesComplete:false}],[
    {sourceKey:'f',state:'incomplete',candidates:[]}]);
  assert.deepEqual(out.counts,{linked:1,choices2:1,choices3:1,choices4:1,overFour:1,confirmedEmpty:1,
    incomplete:1,deferred:1,reviewWithoutShortlist:1});
  assert.equal(out.details.length,5);
  assert.equal(out.causes['non-exhaustive or malformed results'],1);
});

test('wrong format, incompatible title and lost binding are different failures',()=>{
  const data=['book','stranger','mixed'].map(sourceKey=>({state:'tentative',sourceKey,reason:'no-compatible-edition'}));
  const out=classify([...data,{sourceKey:'mixed',state:'linked'}],[
    {sourceKey:'book',candidates:[{exact:true,serial:false}]},
    {sourceKey:'stranger',candidates:[{exact:false,serial:true}]}]);
  assert.equal(out.counts.incompatible,2);
  assert.equal(out.counts.inconsistentContinuation,1);
  assert.equal(out.causes['exact only in incompatible format'],1);
  assert.equal(out.causes['no exact alias among returned candidates'],1);
});
