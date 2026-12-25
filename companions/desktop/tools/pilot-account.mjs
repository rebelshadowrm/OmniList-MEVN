// Disposable loopback fixture. Credentials and device handoffs stay in memory.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, toNamespacedPath } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

let stage = "input";
export const fixtureStage = () => stage;
export { check, start, link, files, move };
function check(value, name) {
  stage = name;
  if (!value) throw new Error("Fixture check failed");
}
async function start(scratch, origin, binary) {
  const data = join(scratch, "desktop");
  const saves = join(scratch, "test-saves");
  const env = Object.fromEntries(Object.entries(process.env).filter(
    ([key]) => /^(PATH|SystemRoot|windir|COMSPEC|PATHEXT|TEMP|TMP|SystemDrive)$/i.test(key)
  ));
  Object.assign(env, {
    TEMP: tmpdir(), TMP: tmpdir(),
    APPDATA: join(scratch, "roaming"), LOCALAPPDATA: join(scratch, "local"),
    USERPROFILE: join(scratch, "home"), HOME: join(scratch, "home"), RENPY_PATH_TO_SAVES: saves,
  });
  for (const path of [data, saves, env.APPDATA, env.LOCALAPPDATA, env.HOME]) {
    await mkdir(path, {recursive: true});
  }
  const child = spawn(binary, ["--data", data, "--renpy-save-root", saves,
    "--stream", "--pilot-origin", origin], {cwd: scratch, env, windowsHide: true, stdio: ["pipe","pipe","ignore"]});
  const lines = createInterface({input: child.stdout, crlfDelay: Infinity})[Symbol.asyncIterator]();
  const finished = once(child, "exit");
  // The watchdog can close the pilot while the fixture is unwinding. Surface
  // the failed operation instead of an unhandled EPIPE on the cleanup command.
  let inputClosed = false;
  child.stdin.on("error", () => { inputClosed = true; });
  let generation = "";
  async function call(op, fields = {}) {
    stage = op;
    const request = { op, ...fields };
    if (op === "desktop_sync") request.generation = generation;
    if (inputClosed || child.exitCode != null || child.killed || !child.stdin.writable) {
      throw new Error("Desktop is no longer running for " + op);
    }
    child.stdin.write(JSON.stringify({request, generation}) + "\n");
    const timer = setTimeout(() => child.kill(), 90_000);
    try {
      const line = await lines.next();
      check(!line.done, op + " closed");
      const reply = JSON.parse(line.value);
      if (reply.error) {
        const status = /HTTP (\d{3})/.exec(reply.error)?.[1];
        stage = op + (status ? " HTTP " + status : " failed");
        throw new Error("Native request failed");
      }
      if (reply.result?.state === "connected") generation = reply.result.generation;
      if (reply.result?.state === "disconnected") generation = "";
      return reply.result;
    } finally {
      clearTimeout(timer);
    }
  }
  async function close() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 5_000);
    try {
      const [code] = await finished;
      if (code !== 0) throw new Error("Desktop exited unsuccessfully");
    } finally {
      clearTimeout(timer);
    }
  }
  return {call,close};
}

async function link(call, {origin, email, password}) {
  const device = await call("device_start", {origin});
  stage = "consent";
  const target = new URL(device.handoff);
  const code = new URLSearchParams(target.hash.slice(1)).get("omnilist-code");
  check(target.origin === origin && target.pathname === "/link" && code, "handoff origin");
  const headers = {"Content-Type":"application/json", Origin:origin};
  const send = (path,body) => fetch(origin + path, {method:"POST", headers,
    body:JSON.stringify(body), redirect:"error", signal:AbortSignal.timeout(20_000)});
  const login = await send("/api/login", {email,password});
  check(login.ok, "owner login");
  const user = (await login.json()).user;
  headers.Cookie = login.headers.getSetCookie().map(raw => raw.split(";")[0]).join("; ");
  check(headers.Cookie && user?._id, "owner cookie");
  const view = await send("/api/companion/link/verification/inspect", {user_code:code});
  check(view.ok && (await view.json()).client_id === "omnilist-desktop", "consent client");
  const approval = await send("/api/companion/link/verification/decision",
    {user_code:code, client_id:"omnilist-desktop", decision:"approve"});
  check(approval.status === 204, "consent decision");
  let response = device;
  for (let n=0;n<5;n++) {
    await delay(response.retryAfterMs + 20);
    response = await call("device_poll",{attempt:device.attempt});
    if (response.state !== "pending") break;
  }
  check(response.state === "connected" && response.accountId === user._id && response.origin === origin, "linked owner");
  return user._id;
}

async function inspect(call, input, expectedRating) {
  await call("refresh_review_account");
  const inbox = await call("browser_inbox");
  const library = await call("library");
  const known = inbox.filter(r => r.provider === "F95" && r.externalId === input.externalId);
  const interest = inbox.filter(r => r.provider === "F95" && r.externalId === "99102");
  check(known.length === 1 && !known[0].identityConflict && known[0].accountMedia, "verified provider");
  check(interest.length === 1 && interest[0].accountInterest?.state === "watchlist"
    && !interest[0].accountMedia && !interest[0].identityConflict, "private interest");
  const matches = library.media.filter(m => m.accountEntity === input.entityId);
  check(matches.length === 1 && matches[0].id === known[0].accountMedia, "owner association");
  const row = matches[0];
  check(row.accountStatus === "playing" && row.accountProgress === 24 &&
    row.accountInstalledVersion === "1.0" && row.accountPlayedVersion === "0.9", "tracking state");
  if (expectedRating != null) check(row.rating === expectedRating, "rating readback");
  const record = await call("desktop_archive_record", {media:row.id});
  check(record.verified && record.trackingId === input.trackingId && record.mediaId === input.entityId
    && record.tracking.notes === "Synthetic pilot history" && record.tracking.visibility === "private"
    && record.events.filter(e => e.eventKey === "pilot-play-1" && e.kind === "played"
      && e.version?.value === "0.9" && e.occurredAt === "2026-01-12T12:00:00.000Z").length === 1,
    "archive readback");
  return {row,inbox,library,record};
}

const hash = data => createHash("sha256").update(data).digest("hex");

// All file actions are limited to this invocation's synthetic copies. No
// launcher is created; the first-install smoke exercises a controlled one.
async function files(call, scratch, media) {
  const root=join(scratch,"games");
  const portable=join(scratch,"portable");
  const recovery=join(scratch,"recovered");
  await Promise.all([mkdir(root),mkdir(portable),mkdir(recovery)]);
  for (const [name,version] of [["one","0.9"],["two","1.0"]]) {
    const folder=join(root,name);
    await mkdir(join(folder,"renpy"),{recursive:true});
    await mkdir(join(folder,"game","saves"),{recursive:true});
    await writeFile(join(folder,"renpy","bootstrap.py"),"# synthetic runtime");
    await writeFile(join(folder,"game","options.rpy"),
      'define config.name = "Synthetic Harbor Game"\ndefine config.version = "' +
      version + '"\ndefine config.save_directory = None\n');
    await writeFile(join(folder,"game","saves","1-1-LT1.save"),"fixture slot "+name);
    await writeFile(join(folder,"game","saves","persistent"),"fixture state "+name);
    await writeFile(join(folder,"payload.dat"),Buffer.alloc(4*1024*1024,63));
  }
  await call("desktop_adopt",{path:root,legacy:false,enroll:false,provisional:false});
  await call("desktop_sync",{scan:true,enroll:false});
  const entries=(await call("library")).entries;
  check(entries.length===2,"two installed copies");
  const picks=[];
  for (const name of ["one","two"]) {
    const expected=toNamespacedPath(await realpath(join(root,name)));
    const found=entries.filter(e => toNamespacedPath(e.path)===expected && e.available);
    check(found.length===1,"isolated copy path");
    await call("link",{installation:found[0].id,media});
    picks.push({installation:found[0].id,path:expected,archive:true});
  }
  await call("save_backup_root",{path:portable});
  for (const [i,selection] of picks.entries()) {
    const backup=await call("backup",{installation:selection.installation});
    const copy=await call("recover_files",{snapshot:backup.snapshot,mode:"all",target:recovery,preview:false});
    check(copy.verified && copy.count===2
      && toNamespacedPath(dirname(copy.recovery))===toNamespacedPath(recovery),"separate recovery");
    for (const file of ["1-1-LT1.save","persistent"]) {
      const bytes=await readFile(join(copy.recovery,"0",file));
      check(hash(bytes)===hash(await readFile(join(selection.path,"game","saves",file))),"recovered bytes");
    }
    check(hash(await readFile(join(copy.recovery,"0","persistent")))===hash("fixture state "+(i===0?"one":"two")),
      "save owner");
  }
  return picks;
}

async function move(call,selection,other) {
  const review=await call("removal_preview",{selections:[selection]});
  const row=review.rows[0];
  check(!row.error && row.review && row.archive && row.account?.rating===6 && row.account?.notes
    && row.account?.status==="playing" && row.account?.lastPlay==="2026-01-12T12:00:00.000Z"
    && row.saveFiles===2 && row.copies.length===1 && row.copies[0]===other.path
    && row.target===selection.path && row.bytes>4*1024*1024,"archive preview");
  const moved=await call("quarantine",{approved:true,acknowledge:false,selections:[{...selection,review:row.review}]});
  const receipt=moved.rows[0];
  check(moved.reclaimed===0 && receipt.state==="quarantined" && receipt.verifiedFiles===2
    && !existsSync(selection.path) && existsSync(other.path),"quarantine ownership");
  return receipt;
}

async function run(input) {
  const {origin, email, password, entityId, trackingId, discovery, rating, externalId} = input;
  const url = new URL(origin);
  check(url.origin === origin && url.hostname === "127.0.0.1" && url.protocol === "http:" && url.port, "loopback origin");
  check(/@example\.test$/i.test(email) && password && externalId === "99101"
    && rating === 6 && [entityId,trackingId].every(id => /^[0-9a-f]{24}$/.test(id)), "disposable seed");
  check(discovery?.format === "omnilist.game-discovery" && discovery.version === 1
    && ["99101","99102"].every(id => discovery.records.some(r => r.sources.some(
      s => s.provider === "F95" && s.externalId === id))), "browser v1 input");
  const binary = resolve(process.env.OMNILIST_DESKTOP_EXE ||
    fileURLToPath(new URL("../src-tauri/target/debug/omnilist.exe", import.meta.url)));
  check(existsSync(binary), "desktop executable");
  const scratch = await mkdtemp(join(tmpdir(), "omnilist-pilot-"));
  let app;
  try {
    const path = join(scratch, "browser.json");
    await writeFile(path, JSON.stringify(discovery), {flag:"wx"});
    app = await start(scratch, origin, binary);
    const owner = await link(app.call, input);
    const preview = await app.call("import_browser", {path, preview:true});
    const first = await app.call("import_browser", {path, preview:false});
    const second = await app.call("import_browser", {path, preview:false});
    check(first.added === first.uniqueSources && first.added === preview.added
      && !second.added && second.existing === first.added, "import replay");
    const before = await inspect(app.call,input);
    check(!before.library.entries.length && !before.row.installed, "discovery creates no install");
    if (before.row.rating !== rating) await app.call("desktop_tracking", {media:before.row.id, rating});
    const rated = await inspect(app.call,input,rating);
    check(before.row.id === rated.row.id, "stable media");
    const [firstCopy,secondCopy]=await files(app.call,scratch,rated.row.id);
    const moved=await move(app.call,firstCopy,secondCopy);
    await app.close();
    app = await start(scratch, origin, binary);
    const restored = await app.call("device_restore");
    check(restored.state === "connected" && restored.accountId === owner, "restart owner");
    const after = await inspect(app.call,input,rating);
    check(after.row.id === rated.row.id && after.inbox.length === before.inbox.length, "restart identity");
    const history=await app.call("removal_history");
    check(history.length===1 && history[0].id===moved.id && history[0].state==="quarantined",
      "quarantine restart");
    check((await app.call("finish_removal",{id:moved.id,purge:false,confirmation:""})).restored
      && hash(await readFile(join(firstCopy.path,"game","saves","persistent")))===hash("fixture state one"),
      "restore after restart");
    const selected=await move(app.call,secondCopy,firstCopy);
    const checked=await app.call("purge_preview",{id:selected.id});
    check(checked.id===selected.id && checked.archive && checked.path===secondCopy.path && checked.fileCount===2
      && checked.quarantine===join(dirname(secondCopy.path),".omnilist-cleanup",selected.id)
      && toNamespacedPath(await realpath(checked.quarantine))===checked.quarantine,
      "verified fixture purge target");
    const purged=await app.call("finish_removal",{id:selected.id,purge:true,review:checked.review,
      confirmation:"PERMANENTLY DELETE"});
    check(purged.purged && purged.removedBytes===checked.bytes && !existsSync(checked.quarantine)
      && existsSync(firstCopy.path),"purged only selected copy");
    await app.call("device_disconnect");
    check(await link(app.call,input)===owner,"fresh sign-in");
    const final=await inspect(app.call,input,rating);
    check(final.record.digest===rated.record.digest && final.library.entries.length===2 &&
      final.library.entries.filter(e=>e.available).length===1 &&
      final.library.entries.some(e=>e.id===firstCopy.installation && e.available)
      && final.library.entries.some(e=>e.id===secondCopy.installation && !e.available),
      "preserved account and retained files");
    const report = {ok:true, imported:first.added, addedOnReplay:second.added,
      verifiedTracking:true, privateInterest:true, installsFromDiscovery:before.library.entries.length,
      rating, preservedProgress:after.row.accountProgress, restart:true,
      quarantineReclaimed:0, restoredAfterRestart:true, recoveredSaveFiles:4,
      logicalBytesPurged:purged.removedBytes, volumeFreeDelta:purged.freeSpaceDelta,
      copiesKept:1, verifiedHistoryAfterSignIn:true};
    await app.call("device_disconnect");
    return report;
  } finally {
    if (app) await app.close();
    const fixture = await realpath(scratch);
    if (dirname(fixture) === await realpath(tmpdir()) && basename(fixture) === basename(scratch))
      await rm(fixture, {recursive:true, force:true,maxRetries:3});
  }
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) try {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const part of process.stdin) {
    raw += part;
    check(raw.length <= 9 * 1024 * 1024,"input size");
  }
  const input = JSON.parse(raw);
  console.log(JSON.stringify(await run(input)));
} catch {
  console.log(JSON.stringify({ok:false,stage}));
  process.exitCode = 1;
}
