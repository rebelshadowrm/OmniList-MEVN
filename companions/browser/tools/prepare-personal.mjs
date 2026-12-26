// Prepare a fresh unpacked extension. Never writes to an installed folder or a profile.
import {mkdir,readFile,writeFile,readdir,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {WEBSITE_ORIGIN} from '../extension/core/website.js';

const {values:{output,origin=WEBSITE_ORIGIN}}=parseArgs({options:{output:{type:'string'},origin:{type:'string'}}});
if (!output||!path.isAbsolute(output)) throw Error('Choose a new absolute extension directory.');
const local=origin!==WEBSITE_ORIGIN;
if (local&&(!/^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}$/.test(origin)||
    new URL(origin).origin!==origin||Number(new URL(origin).port)<1024)) {
  throw Error('Choose the project Website or your persistent loopback origin.');
}
const root=await realpath(fileURLToPath(new URL('../extension',import.meta.url)));
const target=path.resolve(output),parent=await realpath(path.dirname(target));
const relative=path.relative(root,target);
if (path.relative(parent,path.dirname(target))||!(relative.startsWith('..'+path.sep)||path.isAbsolute(relative))) {
  throw Error('Create the output next to the project or in a separate release directory.');
}
const manifest=JSON.parse(await readFile(path.join(root,'manifest.json')));
if (manifest.manifest_version!==3||manifest.host_permissions.length!==1||
    manifest.host_permissions[0]!==WEBSITE_ORIGIN+'/*'||JSON.parse(await readFile(path.join(root,'reader-pacing.json')))!==null) {
  throw Error('Check the source manifest and the default reader policy.');
}
const label=local?'This PC':'Hosted';
manifest.name+=' · '+label;
manifest.action.default_title+=' · '+label;
if (local) manifest.host_permissions=[origin+'/*'];
const files={};
async function collect(folder='') {
  for (const item of (await readdir(path.join(root,folder),{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))) {
    const relative=folder+item.name;
    if (item.isDirectory()&&relative==='core') await collect(relative+'/');
    else {
      if (!item.isFile()||!/^([a-z0-9-]+\/)?[a-z0-9-]+\.(?:js|html|css|json)$/i.test(relative)) {
        throw Error('Unexpected file in extension source.');
      }
      const content=await readFile(path.join(root,relative));
      files[relative]=relative==='manifest.json'?Buffer.from(JSON.stringify(manifest,null,2)+'\n'):
        local&&relative==='core/personal-origin.js'?Buffer.from('export const PERSONAL_ORIGIN = '+JSON.stringify(origin)+';\n'):
        local&&relative==='core/website.js'?Buffer.from('export const WEBSITE_ORIGIN = '+JSON.stringify(origin)+';\n'):content;
    }
  }
}
await collect();
await mkdir(target);
await mkdir(path.join(target,'core'));
const checksums={};
for (const [name,content] of Object.entries(files)) {
  const dst=path.join(target,name);
  await writeFile(dst,content,{flag:'wx'});
  const check=await readFile(dst);
  if (!check.equals(content)) throw Error('Copy verification failed.');
  checksums[name]=createHash('sha256').update(check).digest('hex');
}
console.log(JSON.stringify({origin,local,files:Object.keys(files).length,version:manifest.version,
  sha256:createHash('sha256').update(JSON.stringify(checksums)).digest('hex')}));
