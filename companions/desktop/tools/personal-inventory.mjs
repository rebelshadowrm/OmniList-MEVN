// Offline, disposable installation. Use the same review and selected export
// actions as the app. No account is needed to generate this one-record fixture.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check, fixtureStage } from "./pilot-account.mjs";

const thread = "99103";
const reference = "https://f95zone.to/threads/synthetic-install.99103/";

export async function sampleInventory(call,scratch,owner = false) {
  const root = join(scratch,"controlled");
  const path = join(root,"SI");
  await mkdir(join(path,"renpy"),{recursive:true});
  await mkdir(join(path,"game"));
  await writeFile(join(path,"renpy","bootstrap.py"),"# isolated runtime fixture");
  await writeFile(join(path,"game","options.rpy"),
    'define config.name = "Synthetic Install"\ndefine config.version = "0.9"\ndefine config.save_directory = None\n');
  if (owner) await call("desktop_adopt",{path:root,legacy:false,enroll:false,provisional:false});
  else await call("register",{path:root});
  await call("scan_root",{path:root});
  const discovery = await call("f95_discovery");
  check(discovery.rows.length===1,"synthetic install detected");
  const {installation,evidence,media} = discovery.rows[0];
  const input = {installation,evidence,reference};
  const before=await call("f95_review_thread",{...input,mode:"preview"});
  check(before.thread.id===thread,"exact source preview");
  await call("f95_review_thread",{...input,reference:thread,mode:"confirm"});
  const game = (await call("library")).media.find(row => row.id===media);
  check(game?.installed && game.version==="0.9" && !game.accountTracked && !game.playedVersion,
    "unlinked inventory stays unplayed");
  const selection=[thread];
  const review=await call("game_evidence",{selection});
  check(review.records.length===1 && !!review.digest,"selected export preview");
  const filename=join(scratch,"selected.json");
  const saved=await call("game_evidence",{selection,path:filename,digest:review.digest});
  const data=JSON.parse(await readFile(filename,"utf8"));
  check(saved.exported===1 && data.format==="omnilist.game-evidence" && data.version===1 &&
    Number.isFinite(Date.parse(data.capturedAt)) && data.records.length===1 &&
    Object.keys(data).sort().join()==="capturedAt,format,records,version", "export readback");
  const row=data.records[0];
  check(Object.keys(row).sort().join()==="desktop,source" && Object.keys(row.source).sort().join()==="externalId,provider" &&
    row.source.provider==="F95" && row.source.externalId===thread &&
    Object.keys(row.desktop).sort().join()==="copies,installed,saveOnly,version" && row.desktop.version==="0.9" &&
    row.desktop.installed===true && row.desktop.saveOnly===false && row.desktop.copies.length===1 &&
    Object.keys(row.desktop.copies[0]).sort().join()==="available,version" &&
    row.desktop.copies[0].available===true && row.desktop.copies[0].version==="0.9","path free single copy");
  return {data,media};
}

async function run() {
  const binary=resolve(process.env.OMNILIST_DESKTOP_EXE ||
    fileURLToPath(new URL("../src-tauri/target/debug/omnilist.exe",import.meta.url)));
  const scratch=await mkdtemp(join(tmpdir(),"omnilist-inventory-"));
  try {
    const env=Object.fromEntries(Object.entries(process.env)
      .filter(([key])=>/^(PATH|SystemRoot|windir|COMSPEC|PATHEXT|SystemDrive)$/i.test(key)));
    for(const key of ["APPDATA","LOCALAPPDATA","USERPROFILE","HOME","TEMP","RENPY_PATH_TO_SAVES"]){
      env[key]=join(scratch,key);
      await mkdir(env[key]);
    }
    env.TMP=env.TEMP;
    const args=["--data",join(scratch,"profile"),"--renpy-save-root",env.RENPY_PATH_TO_SAVES];
    async function call(op,fields={}) {
      check(true,op);
      const answer=await new Promise((ok,fail)=>{
        const child=execFile(binary,args,{env,cwd:scratch,windowsHide:true,timeout:30_000},
          (error,stdout)=>error ? fail(error) : ok(stdout));
        child.stdin.on("error",()=>{});
        child.stdin.end(JSON.stringify({op,...fields}));
      });
      return JSON.parse(answer);
    }
    const {data}=await sampleInventory(call,scratch);
    return {ok:true,evidence:data};
  } finally {
    const target=await realpath(scratch);
    if(dirname(target)===await realpath(tmpdir()) && basename(target)===basename(scratch) &&
      /^omnilist-inventory-[a-z0-9]{6}$/i.test(basename(target))) await rm(target,{recursive:true,force:true,maxRetries:4});
  }
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await run())); }
  catch { console.log(JSON.stringify({ok:false,stage:fixtureStage()})); process.exitCode=1; }
}
