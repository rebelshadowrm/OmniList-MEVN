import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {setDownloadPolicy} from './vivaldi-downloads.mjs';

test('Vivaldi blocks browser downloads by default in both launch modes', async () => {
  const browser = {send:async (method,params) => {
    assert.equal(method,'Browser.setDownloadBehavior');
    assert.deepEqual(params,{behavior:'deny'});
  }};
  await setDownloadPolicy(browser);
  await setDownloadPolicy(browser,{graphical:true});
});

test('Vivaldi only enables real fixture downloads headlessly with an explicit destination', async () => {
  const downloads = path.resolve('fixture-downloads');
  const calls = [];
  const browser = {send:async (...args) => { calls.push(args); }};
  await assert.rejects(setDownloadPolicy(browser,{downloads,graphical:true,realDownloads:true}),/require headless/);
  await assert.rejects(setDownloadPolicy(browser,{downloads:'Downloads',realDownloads:true}),/absolute download directory/);
  assert.deepEqual(calls,[]);
  await setDownloadPolicy(browser,{downloads,realDownloads:true});
  assert.deepEqual(calls,[['Browser.setDownloadBehavior',{behavior:'allowAndName',downloadPath:downloads,eventsEnabled:true}]]);
});
