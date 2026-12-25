// Native acceptance against a synthetic owner on a disposable loopback site.
// Consent secrets are read from stdin, passed in memory and never written to logs.
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check, fixtureStage, link, start } from "./pilot-account.mjs";
import { sampleInventory } from "./personal-inventory.mjs";
import { findGames, gameFacts, gameSearch, resolvedGame } from "../src/gameFilters.ts";

async function checkPages(call, expected) {
  const library = await call("library");
  const rows = await call("game_inbox");
  check(library.interestCoverage?.complete && !library.entries.length, "complete snapshot without files");
  const media = new Map(library.media.map(game => [game.id, game]));
  const items = rows.map(row => gameFacts(row, resolvedGame(row, media)));
  const requested = expected.map(id => items.filter(i => i.row.provider === "F95" && i.row.externalId === id));
  check(requested.every(matches => matches.length === 1), "one result per expected thread");
  const known = items.find(i => i.row.externalId === "99101");
  const saved = items.find(i => i.row.externalId === "99102");
  check(known && saved && !known.row.identityConflict && !saved.row.identityConflict, "separate thread identities");
  check(known.game?.accountTracked && known.row.accountInterest?.trackingId &&
    known.game.accountStatus === "playing" && known.game.accountProgress === 24 &&
    known.installedVersion === "0.9" && known.playedVersion === "0.9" && known.latest === "0.10",
    "verified tracking and three versions");
  check(saved.planned && !saved.played && !saved.game?.installed && !saved.row.accountMedia,
    "planned interest without invented history");
  check(saved.description && saved.creator && saved.tags.length && saved.row.accountInterest.details.capturedAt,
    "saved private details");
  check(saved.links.includes("https://f95zone.to/threads/99102/") &&
    saved.links.some(link => /#post-\d+$/.test(link)), "canonical and specific post links");
  const typed = findGames(items, {...gameSearch(),query:saved.description.slice(0,25)});
  check(typed.includes(saved), "find by stored description");
  const match = findGames(items, {...gameSearch(),min:"5",max:"7",include:"strategy",exclude:"horror",
    update:"yes",sort:"oldest"});
  check(match.includes(known) && !match.includes(saved), "combined rating, tags and update");
  check(findGames(items, {...gameSearch(),rating:"C",play:"played",installed:"yes"}).includes(known),
    "grade and played state");
  const pages = findGames(items,{...gameSearch(),sort:"title"});
  check(pages.slice(0,1)[0] !== pages.slice(1,2)[0] && pages.length >= 2, "distinct pages");
  return {known:known.row.accountInterest.id, saved:saved.row.accountInterest.id,
    description:saved.description, links:saved.links, count:items.length};
}

async function profile(input, binary, expected, restart, owner) {
  const scratch = await mkdtemp(join(tmpdir(), "omnilist-pilot-"));
  let app;
  try {
    app = await start(scratch, input.origin, binary);
    const target = await app.call("desktop_target",{check:true});
    check(target.origin === input.origin && !target.missing.length, "current loopback capabilities");
    const linked = await link(app.call, input);
    check(!owner || owner === linked, "same second profile owner");
    const empty = await app.call("game_inbox");
    check(!empty.length, "new client starts empty");
    await app.call("desktop_sync",{scan:false,enroll:false});
    const first = await checkPages(app.call, expected);
    if (restart) {
      await app.close();
      app = undefined;
      app = await start(scratch, input.origin, binary);
      const restored = await app.call("device_restore");
      check(restored.state === "connected" && restored.accountId === linked, "restored owner");
      const cached = await checkPages(app.call, expected);
      check(JSON.stringify(cached) === JSON.stringify(first), "restart before refresh");
      await app.call("desktop_sync",{scan:false,enroll:false});
      const replay = await checkPages(app.call, expected);
      check(JSON.stringify(replay) === JSON.stringify(first), "sync replay is idempotent");
    }
    const mixed = {};
    if (!restart) {
      const rows = await app.call("game_inbox");
      if (rows.some(row => row.provider==="F95" && row.externalId==="99103")) {
        const installed=rows.find(row => row.externalId==="99103");
        const right=rows.find(row => row.externalId==="99102");
        const wrong=rows.find(row => row.externalId==="99104");
        check(!installed.accountMedia && installed.accountInterest && !installed.accountInterest.trackingId,
          "private install has no tracking");
        check(right && wrong && right.accountInterest.id!==wrong.accountInterest.id,
          "same title distinct identities");
        const {media}=await sampleInventory(app.call,scratch,true);
        const row=(await app.call("game_inbox")).find(r=>r.externalId==="99103");
        check(!row.identityConflict && row.exactMedia===media && !row.accountMedia && row.localCopies===1,
          "exact unlinked local inventory");
        const selection={provider:"F95",external_id:"99103",decision:"linked",media};
        await app.call("browser_decision",selection);
        let refused=false;
        try { await app.call("browser_decision",{...selection,external_id:"99104"}); }
        catch { refused=true; }
        check(refused,"different thread cannot claim installation");
        await app.close();
        app=undefined;
        app=await start(scratch,input.origin,binary);
        const restored=await app.call("device_restore");
        check(restored.state==="connected" && restored.accountId===linked,"mixed owner restart");
        await app.call("desktop_sync",{scan:false,enroll:false});
        const replay=await app.call("game_inbox");
        const related=replay.filter(r=>r.externalId==="99103");
        check(related.length===1 && related[0].decision==="linked" && related[0].media===media &&
          !related[0].accountMedia && related[0].localCopies===1 &&
          !replay.find(r=>r.externalId==="99104").media,"private decision survives replay");
        Object.assign(mixed,{installedUnlinked:true,distinctSameTitle:true,otherIdRejected:true,
          selectedLocalLinks:1,persistentLocalDecision:true});
      }
    }
    await app.call("device_disconnect");
    check(!(await app.call("game_inbox")).length, "signed-out profile cannot see records");
    return {linked, first,mixed};
  } finally {
    if (app) await app.close();
    const fixture = await realpath(scratch);
    if (dirname(fixture) === await realpath(tmpdir()) && basename(fixture) === basename(scratch))
      await rm(fixture, {recursive:true,force:true,maxRetries:3});
  }
}

async function run(input) {
  const {origin,email,password,expectedInterests = ["99101","99102"]} = input;
  const url = new URL(origin);
  check(url.origin === origin && url.hostname === "127.0.0.1" && url.protocol === "http:" && url.port, "loopback only");
  check(/@example\.test$/i.test(email) && password && Array.isArray(expectedInterests) &&
    expectedInterests.every(id => /^99[0-9]{3}$/.test(id)), "synthetic owner only");
  const binary = resolve(process.env.OMNILIST_DESKTOP_EXE ||
    fileURLToPath(new URL("../src-tauri/target/debug/omnilist.exe", import.meta.url)));
  check(existsSync(binary), "headless executable");
  const first = await profile(input, binary, expectedInterests, true);
  const second = await profile(input, binary, expectedInterests, false, first.linked);
  check(JSON.stringify(first.first) === JSON.stringify(second.first), "empty second client");
  return {ok:true, ownerVerified:true, profiles:2, records:second.first.count,
    verifiedTracking:true, planned:true, installedFromInterest:0, distinctVersions:true,
    restartBeforeRefresh:true, replayDuplicates:0, privateDescription:true, postLinkRetained:true,
    combinedSearch:true, isolatedAfterSignOut:true,...second.mixed};
}

try {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const part of process.stdin) {
    raw += part;
    check(raw.length <= 64 * 1024, "input size");
  }
  console.log(JSON.stringify(await run(JSON.parse(raw))));
} catch {
  console.log(JSON.stringify({ok:false,stage:fixtureStage()}));
  process.exitCode = 1;
}
