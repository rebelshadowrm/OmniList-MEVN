// Requires the disposable PC integration harness. The regular app is not driven
// through this API. All copies, account writes and purge targets are synthetic.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, toNamespacedPath } from "node:path";
import { check, files, link, move, start } from "./pilot-account.mjs";
import { matchesGame } from "../src/gameFilters.ts";

async function refused(request, message) {
  let failed = false;
  try { await request(); } catch { failed = true; }
  check(failed, message);
}

async function unstarted(call,scratch) {
  const title="Synthetic Unstarted";
  const root=join(scratch,"games");
  const path=join(root,"third");
  await mkdir(join(path,"renpy"),{recursive:true});
  await mkdir(join(path,"game"));
  await writeFile(join(path,"renpy","bootstrap.py"),"# synthetic runtime");
  await writeFile(join(path,"game","options.rpy"),
    'define config.name = "' + title + '"\ndefine config.version = "0.3"\ndefine config.save_directory = None\n');
  await call("scan_root",{path:root});
  const library=await call("library");
  const match=library.entries.find(row => toNamespacedPath(row.path) === toNamespacedPath(path));
  const game=library.media.find(m=>m.id===match?.media);
  check(match?.available && game && !game.accountTracked && !game.savesFound && game.title===title,
    "new unstarted install");
  const media=game.id;
  const saved=await call("desktop_public_placeholder",{media,title});
  const read=await call("desktop_archive_record",{media});
  check(saved.trackingId===read.trackingId && !read.events.length && read.tracking.status==="planning"
    && read.tracking.rating==null && !read.tracking.lastPlayedVersion, "unstarted history");
  return {media,path};
}

async function gradeBatch(call,media,extra) {
  const before=await call("desktop_archive_record",{media});
  check(before.tracking.rating===6 && before.tracking.progress===24 &&
    before.tracking.notes==="Synthetic pilot history" && before.events.length===1, "original play and rating");
  const picks=[{media,rating:5},{media:extra,rating:6}];
  const preview=await call("desktop_grades",{picks});
  check(preview.review && preview.rows.every(row=>row.verified && row.bytes>0), "verified grade preview");
  check(preview.rows[0].conflict && !preview.rows[1].conflict &&
    preview.rows[0].copies.length===2 && preview.rows[0].copies.every(copy=>copy.saves.length===1),
    "grade conflict and save locations");
  await refused(()=>call("desktop_grades",{picks,review:preview.review,approved:true}),"unconfirmed replacement refused");
  const first=await call("desktop_archive_record",{media});
  const second=await call("desktop_archive_record",{media:extra});
  check(first.digest===before.digest && second.tracking.rating==null, "nothing written before confirmation");
  const approve=()=>call("desktop_grades",{picks,review:preview.review,approved:true,replacements:[media]});
  const result=await approve();
  check(result.rows[0].state==="verified", "first grade read back");
  check(result.rows[1].state==="verified", "unstarted grade read back");
  await refused(approve,"stale grade approval refused");
  const graded=await call("desktop_archive_record",{media:extra});
  check(graded.tracking.rating===6 && !graded.events.length && graded.tracking.status==="planning" &&
    !graded.tracking.lastPlayedVersion && !graded.tracking.progress, "unstarted preserved");
  const library=await call("library");
  check(matchesGame(library.media.find(game=>game.id===extra),"unstarted"), "unstarted in Desktop");
  const original=[{media,rating:6}];
  const undo=await call("desktop_grades",{picks:original});
  check(undo.review && undo.rows[0].conflict && undo.rows[0].previous===5, "reverse grade conflict");
  const restored=await call("desktop_grades",{picks:original,review:undo.review,approved:true,replacements:[media]});
  check(restored.rows[0].state==="verified","original grade restored");
  const final=await call("desktop_archive_record",{media});
  check(final.tracking.rating===6 && final.tracking.progress===24 && final.tracking.status==="playing" &&
    final.tracking.notes===before.tracking.notes && JSON.stringify(final.events)===JSON.stringify(before.events) &&
    final.tracking.lastPlayedVersion?.value==="0.9" && final.tracking.installedVersion?.value==="0.9",
    "history preserved through rating changes");
  return final;
}

async function recovered(row,scratch,name) {
  const recovery=toNamespacedPath(await realpath(row.recovery));
  const owned=toNamespacedPath(await realpath(join(scratch,"desktop")));
  check(recovery.startsWith(owned+"\\") && basename(dirname(recovery))==="recovery",
    "independent recovery location");
  const slot=join(recovery,"0","1-1-LT1.save");
  check((await readFile(slot,"utf8"))==="fixture slot "+name &&
    (await readFile(join(recovery,"0","persistent"),"utf8"))==="fixture state "+name, "recovered data verified");
  return slot;
}

export async function cleanup(input, reviewUI) {
  const {origin,email,password}=input;
  check(origin==="http://127.0.0.1:5198" && /^pc-[a-f0-9-]{36}@example\.test$/.test(email) &&
    /^[a-f0-9-]{36}$/.test(password) && /^omni-session-[a-z0-9]{6}$/i.test(basename(dirname(tmpdir()))),
    "disposable owner and sandbox");
  const binary=resolve(process.env.OMNILIST_DESKTOP_EXE);
  const scratch=await mkdtemp(join(tmpdir(),"omnilist-pilot-"));
  let app;
  try {
    app=await start(scratch,origin,binary);
    const owner=await link(app.call,input);
    await app.call("desktop_sync",{scan:false,enroll:false});
    const fromOwner=(await app.call("game_inbox")).filter(r=>r.provider==="F95" && r.externalId==="99101");
    check(fromOwner.length===1 && fromOwner[0].accountMedia && !fromOwner[0].identityConflict,"verified tracked identity");
    const media=fromOwner[0].accountMedia;
    const [one,two]=await files(app.call,scratch,media);
    const extra=await unstarted(app.call,scratch);
    const rated=await gradeBatch(app.call,media,extra.media);
    if (reviewUI) {
      await app.close();
      app=undefined;
      await reviewUI(scratch);
      app=await start(scratch,origin,binary);
      const status=await app.call("device_restore");
      check(status.state==="connected" && status.accountId===owner,"owner after UI restoration");
      const verified=await app.call("desktop_archive_record",{media});
      check(verified.digest===rated.digest,"review did not replace a rating");
    }
    const bypass=await app.call("removal_preview",{selections:[{...one,archive:false}]});
    check(!!bypass.rows[0].error && !bypass.rows[0].review,"no account bypass");
    const first=await move(app.call,one,two);
    const slot=await recovered(first,scratch,"one");
    await app.close();
    app=undefined;
    app=await start(scratch,origin,binary);
    const status=await app.call("device_restore");
    check(status.state==="connected" && status.accountId===owner, "same owner after restart");
    const history=await app.call("removal_history");
    const active=history.filter(row => row.state==="quarantined");
    check(active.length===1 && active[0].id===first.id && active[0].recovery===first.recovery,
      "recovery history after restart");
    const cleanProof=await app.call("purge_preview",{id:first.id});
    check(cleanProof.archive && cleanProof.fileCount===2,"proof before recovery change");
    await writeFile(slot,"fixture tampered");
    await refused(()=>app.call("purge_preview",{id:first.id}),"changed recovery blocks purge");
    await writeFile(slot,"fixture slot one");
    const back=await app.call("finish_removal",{id:first.id,purge:false,confirmation:""});
    check(back.restored && (await readFile(join(one.path,"game","saves","persistent"),"utf8"))==="fixture state one",
      "restore after restart");
    const separate=await move(app.call,two,one);
    await recovered(separate,scratch,"two");
    const proof=await app.call("purge_preview",{id:separate.id});
    check(proof.archive && proof.id===separate.id && proof.bytes===separate.bytes && proof.fileCount===2 &&
      proof.path===two.path && proof.quarantine===join(dirname(two.path),".omnilist-cleanup",separate.id) &&
      toNamespacedPath(await realpath(proof.quarantine))===proof.quarantine &&
      toNamespacedPath(await realpath(join(scratch,"games")))===dirname(two.path), "owned synthetic purge only");
    await refused(()=>app.call("finish_removal",{id:proof.id,purge:true,review:proof.review,confirmation:""}),
      "separate purge approval required");
    const purged=await app.call("finish_removal",{id:proof.id,purge:true,review:proof.review,confirmation:"PERMANENTLY DELETE"});
    check(purged.purged && purged.removedBytes===proof.bytes && !existsSync(proof.quarantine) &&
      existsSync(one.path) && existsSync(extra.path), "other copies retained");
    await recovered(separate,scratch,"two");
    await app.call("desktop_sync",{scan:false,enroll:false});
    const final=await app.call("desktop_archive_record",{media});
    check(final.digest===rated.digest && final.events.length===1 && final.tracking.rating===6 &&
      final.tracking.progress===24, "history retained after purge");
    await app.call("device_disconnect");
    return {gradeBatchVerified:2,existingConflictBlocked:true,staleGradeReviewBlocked:true,unstartedPreserved:true,
      recoveryFilesVerified:4,quarantineReclaimed:0,recoveryTamperBlocked:true,restoredAfterRestart:true,
      syntheticBytesPurged:purged.removedBytes,copiesRetained:1,historyAfterPurge:true};
  } finally {
    if(app) await app.close();
    const target=await realpath(scratch);
    if(dirname(target)===await realpath(tmpdir()) && basename(target)===basename(scratch)
      && /^omnilist-pilot-[a-z0-9]{6}$/i.test(basename(target))) await rm(target,{recursive:true,force:true,maxRetries:4});
  }
}
