import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {importedArchive} from '../extension/core/archive.js';
import {previewBacklog,previewDiscoveries} from '../extension/core/backlog.js';

const links=[
  'https://f95zone.to/threads/harbor-lights.932401/',
  'https://f95zone.to/threads/harbor-lights.932401/',
  'https://fixture-studio.itch.io/harbor-light',
  'https://f95zone.to/threads/harbor-lights.932999/',
  'https://f95zone.to/threads/harbor-light.933000/',
].map(url=>({url,title:'Synthetic discovery'}));
const archive=importedArchive('url-list',[{name:'Synthetic',links}]);
const preview=previewBacklog(archive);
assert.equal(preview.counts.exactDuplicates,1);
const mixed=await previewDiscoveries(preview,'2026-01-01T00:00:00.000Z',{mixed:true});
const path=new URL('./fixtures/browser-discovery.mixed.v1.json',import.meta.url);
if (process.argv.includes('--write')) await writeFile(path,JSON.stringify(mixed,null,2)+'\n');
const fixture=JSON.parse(await readFile(path));
assert.deepEqual({...mixed,exportedAt:fixture.exportedAt},fixture);
assert.equal(fixture.records.length,4);
assert.equal(fixture.records[0].title,fixture.records[2].title);
assert.equal(/https?:|tabId|windowId|observations/.test(JSON.stringify(mixed)),false);
console.log('Five synthetic occurrences, one duplicate, four stable discovery identities.');
