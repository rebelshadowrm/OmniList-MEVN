import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {copyFile,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {largeArchive} from './backlog-fixture.mjs';
import {previewBacklog,previewDiscoveries,scopeBacklog} from '../extension/core/backlog.js';

if (!process.env.MEVN_ROOT || !process.env.OMNILIST_DESKTOP_EXE) {
  throw new Error('Set MEVN_ROOT and OMNILIST_DESKTOP_EXE to the local consumers.');
}
const temp = await mkdtemp(path.join(tmpdir(),'omnilist-backlog-consumers-'));
try {
  await testConsumers();
} finally {
  const resolved=await realpath(temp);
  assert.equal(path.dirname(resolved),await realpath(tmpdir()));
  assert.equal(path.basename(resolved),path.basename(temp));
  await rm(resolved,{recursive:true,force:true,maxRetries:5,retryDelay:250});
}

async function testConsumers() {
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

const binary=path.join(temp,'consumer-fixture'+path.extname(process.env.OMNILIST_DESKTOP_EXE));
await copyFile(await realpath(process.env.OMNILIST_DESKTOP_EXE),binary);
const data=path.join(temp,'isolated-desktop');
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
  /^(PATH|SystemRoot|windir|COMSPEC|PATHEXT|SystemDrive)$/i.test(key)));
for (const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','RENPY_PATH_TO_SAVES']) {
  env[key]=path.join(temp,key);
  await mkdir(env[key]);
}
await mkdir(data);
function runDesktop(...commands) {
  const input=commands.map(request=>JSON.stringify(request)+'\n').join('');
  const result=spawnSync(binary,['--data',data,'--renpy-save-root',env.RENPY_PATH_TO_SAVES,'--stream'],{
    cwd:temp,env,encoding:'utf8',windowsHide:true,input,timeout:45000,maxBuffer:16*1024*1024});
  assert.ok(!result.error&&result.status===0,'Isolated Desktop consumer failed');
  const lines=result.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length,commands.length);
  return lines.map((line,i)=>{
    const response=JSON.parse(line);
    if (response.error) throw Error('Desktop rejected '+commands[i].op);
    return response.result;
  });
}
const desktop=(file,preview=true)=>({accepted:true,...runDesktop({op:'import_browser',path:file,preview})[0]});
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
const sample=path.resolve('tests/fixtures/browser-discovery.mixed.v1.json');
const exported=parseDiscovery(await readFile(sample,'utf8'));
assert.deepEqual(exported.map(row=>row.identity?.externalId),['932401','fixture-studio/harbor-light','932999','933000']);
const replay=[desktop(sample),desktop(sample)];
assert.ok(replay.every(row=>row.accepted&&row.preview&&row.uniqueSources===4));
assert.equal(desktopMixed.accepted,true);
assert.equal(websiteMixed.filter(row=>row.error).length,0);
const first=desktop(mixedPath,false);
assert.equal(first.added,550);
assert.equal(first.existing,0);
assert.equal(first.alreadyTracked,0);
const {externalId}=f95.records[0].sources[0];
runDesktop({op:'browser_decision',provider:'F95',external_id:externalId,decision:'dismissed'});
const repeated=desktop(mixedPath,false);
assert.equal(repeated.added,0);
assert.equal(repeated.existing,550);
const [inbox,library]=runDesktop({op:'browser_inbox'},{op:'library'});
assert.equal(inbox.length,550);
assert.equal(new Set(inbox.map(item=>item.provider+'|'+item.externalId)).size,550);
assert.equal(inbox.filter(item=>item.decision==='dismissed'&&item.provider==='F95'&&item.externalId===externalId).length,1);
assert.equal(inbox.filter(item=>item.decision==='pending').length,549);
assert.ok(inbox.every(item=>!item.media&&!item.accountMedia));
assert.equal(library.entries.length,0);
assert.equal(library.media.length,0);
await mkdir('artifacts',{recursive:true});
const receipt = {synthetic:true,sample:{websiteIdentities:exported.length,desktopPreviewUnique:replay.map(row=>row.uniqueSources)}, sharedMixedFile:{records:550,f95:300,itch:250},
  website:{f95Accepted:websiteF95.length,mixedF95Accepted:websiteMixed.filter(row => row.identity?.source === 'F95').length,
    mixedItchAccepted:websiteMixed.filter(row => row.identity?.source === 'ITCHIO').length,
    mixedRejectedRows:websiteMixed.filter(row => row.error).length},
  desktop:{legacyF95Accepted:desktopF95.uniqueSources,mixedAccepted:desktopMixed.accepted,added:first.added,
    persisted:inbox.length,existingOnReplay:repeated.existing,addedOnReplay:repeated.added,restarted:true,decisionKept:true,
    installed:library.entries.length,tracked:library.media.length,
    ...(desktopMixed.reason && {mixedRejection:desktopMixed.reason})},
  crossTeamFixture:{websiteProviders:sharedWebsite.map(row => row.identity.source),desktopAccepted:sharedDesktop.accepted}};
await writeFile('artifacts/backlog-consumer-results.json',JSON.stringify(receipt,null,2) + '\n');
console.log(JSON.stringify(receipt,null,2));
}
