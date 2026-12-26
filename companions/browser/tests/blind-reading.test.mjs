import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyStore,assertReadback} from './reading-ingestion.mjs';

test('blind preflight rejects even one shared page, existing list row, or reused batch',()=>{
  emptyStore([0,0,0]);
  for (const state of [[1,0,0],[0,1,0],[0,0,1]]) assert.throws(()=>emptyStore(state),/empty catalog/);
});

test('a saved tracking ID cannot excuse a wrong position or an incomplete conflict',()=>{
  const row={state:'review',exactUrl:true,exactTitle:true,sameBinding:true,verified:true,
    chapter:'chapter-35',expectedChapter:'chapter-35',completed:null,status:'planning',
    choicesComplete:true,uniqueChoices:true,choices:[{title:'A',kind:'MANGA'},{title:'B',kind:'MANGA'}]};
  assertReadback(row);
  assert.throws(()=>assertReadback({...row,chapter:'chapter-34'}),/Saved chapter changed/);
  for (const change of [{exactUrl:false},{exactTitle:false},{sameBinding:false},{completed:'35'},
    {uniqueChoices:false},{choicesComplete:false},{choices:row.choices.slice(1)}]) {
    assert.throws(()=>assertReadback({...row,...change}));
  }
});
