import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {largeArchive} from './backlog-fixture.mjs';
import {previewBacklog,previewDiscoveries,scopeBacklog} from '../extension/core/backlog.js';

if (!process.env.MEVN_ROOT || !process.env.OMNILIST_DESKTOP_EXE) {
  throw new Error('Set MEVN_ROOT and OMNILIST_DESKTOP_EXE to the local consumers.');
}
const temp = await mkdtemp(path.join(tmpdir(),'omnilist-backlog-consumers-'));
const source = largeArchive();
const preview = previewBacklog(scopeBacklog(source,88));
const mixed = await previewDiscoveries(preview,source.capturedAt,{mixed:true});
const f95 = await previewDiscoveries(preview,source.capturedAt);
assert.equal(mixed.records.length,550);
assert.deepEqual(f95.records,mixed.records.filter(record => record.sources[0].provider === 'F95'));
const mixedPath = path.join(temp,'mixed.json');
const f95Path = path.join(temp,'f95.json');
await writeFile(mixedPath,JSON.stringify(mixed));
await writeFile(f95Path,JSON.stringify(f95));
const require = createRequire(import.meta.url);
const {parseDiscovery} = require(path.join(path.resolve(process.env.MEVN_ROOT),'server/utils/discoveryInput.js'));
const websiteMixed = parseDiscovery(await readFile(mixedPath,'utf8'));
const websiteF95 = parseDiscovery(await readFile(f95Path,'utf8'));
assert.equal(websiteMixed.length,mixed.records.length);
assert.ok(websiteF95.every(row => row.identity?.source === 'F95'));

function desktop(file) {
  const result = spawnSync(process.env.OMNILIST_DESKTOP_EXE,['--data',path.join(temp,'isolated-desktop')],
    {encoding:'utf8',windowsHide:true,input:JSON.stringify({op:'import_browser',path:file,preview:true}),timeout:20000});
  if (result.error) throw result.error;
  if (result.status === 0) return {accepted:true,...JSON.parse(result.stdout)};
  if (/Unsupported Browser provider identity/.test(result.stderr)) return {accepted:false,reason:'Unsupported Browser provider identity'};
  throw new Error('Desktop preview failed for an unexpected reason.');
}
const desktopF95 = desktop(f95Path);
const desktopMixed = desktop(mixedPath);
assert.equal(desktopF95.records,300);
assert.equal(desktopF95.preview,true);
if (desktopMixed.accepted) assert.equal(desktopMixed.uniqueSources,550);
const sharedPath = path.join(path.resolve(process.env.MEVN_ROOT),'shared/companion/v1/fixtures/browser-discovery.mixed.v1.json');
const sharedWebsite = parseDiscovery(await readFile(sharedPath,'utf8'));
const sharedDesktop = desktop(sharedPath);
assert.deepEqual(sharedWebsite.map(row => row.identity?.source),['F95','ITCHIO']);
if (sharedDesktop.accepted) assert.equal(sharedDesktop.uniqueSources,2);
const receipt = {synthetic:true, sharedMixedFile:{records:550,f95:300,itch:250},
  website:{f95Accepted:websiteF95.length,mixedF95Accepted:websiteMixed.filter(row => row.identity?.source === 'F95').length,
    mixedItchAccepted:websiteMixed.filter(row => row.identity?.source === 'ITCHIO').length,
    mixedRejectedRows:websiteMixed.filter(row => row.error).length},
  desktop:{legacyF95Accepted:desktopF95.uniqueSources,mixedAccepted:desktopMixed.accepted,
    ...(desktopMixed.reason && {mixedRejection:desktopMixed.reason})},
  crossTeamFixture:{websiteProviders:sharedWebsite.map(row => row.identity.source),desktopAccepted:sharedDesktop.accepted}};
await writeFile('artifacts/backlog-consumer-results.json',JSON.stringify(receipt,null,2) + '\n');
console.log(JSON.stringify(receipt,null,2));
