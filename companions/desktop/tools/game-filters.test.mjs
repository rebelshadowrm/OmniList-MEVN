import { test } from "node:test";
import { strict as assert } from "node:assert";
import { findGames, gameFacts, gameSearch, matchesDiscovery, matchesGame, resolvedGame } from "../src/gameFilters.ts";
import { suggestMatches } from "../src/gameMatches.ts";
import { progressChanges, progressDraft } from "../src/gameEdits.ts";

const installed = {
  id:"known", installed:true, installState:"installed", releaseState:"newer",
  personalState:"in_progress", accountStatus:"playing", accountProgress:24,
  lastPlayed:null, playedVersion:"0.9", rating:6, review:[]
};
const unstarted = {
  ...installed,id:"new", personalState:"unstarted", accountStatus:"planning",
  playedVersion:null, accountProgress:0, rating:null, releaseState:"uncertain"
};
const games = new Map([installed,unstarted].map(game => [game.id,game]));

test("Local suggestions stay separate from an empty account and a follow edit", () => {
  const game = {...installed, accountTracked:true, localRating:6, accountRating:null, followed:true,
    accountFollowing:false, accountPersonalState:"unstarted", accountPlayedVersion:null};
  assert(matchesGame(game,"unrated"));
  assert(!matchesGame(game,"C"));
  const before = progressDraft(game);
  assert.deepEqual(before,{status:"unstarted", played:"", following:false});
  assert.deepEqual(progressChanges(before,{...before, following:true}), {following:true});
  assert.deepEqual(progressChanges(before,{...before, played:" 0.10 "}), {played:"0.10"});
  assert.deepEqual(progressChanges(before,{...before, status:"in_progress"}), {status:"in_progress"});
  assert.deepEqual(progressChanges(before,before), {});
});
const watch = {
  provider:"F95", externalId:"99102", decision:"pending", accountOnly:true,
  accountInterest:{state:"watchlist",verified:false,conflict:false}
};

test("A private interest alone carries no installation, rating or play status", () => {
  const game = resolvedGame(watch, games);
  assert.equal(game,undefined);
  for (const label of ["unresolved","interested","pending"]) assert(matchesDiscovery(watch,game,label));
  for (const label of ["installed","uninstalled","unstarted","unrated","linked","C","update"])
    assert(!matchesDiscovery(watch,game,label));
  assert(matchesDiscovery({...watch, decision:"dismissed"},game,"ignored"));
  assert(matchesDiscovery({...watch, accountInterest:{state:"ignored"}},game,"ignored"));
  assert(!matchesDiscovery({...watch, watchedImport:true, accountInterest:{state:"ignored"}},game,"interested"));
  assert(!matchesDiscovery({...watch, watchedImport:true, decision:"dismissed", accountInterest:null},game,"interested"));
});

test("Only consistent provider and account identities supply a game's filters", () => {
  const known = {...watch,externalId:"99101",accountMedia:"known",exactMedia:"known"};
  const game = resolvedGame(known,games);
  assert.equal(game,installed);
  for (const label of ["linked","installed","C","update"]) assert(matchesDiscovery(known,game,label));
  for (const label of ["ignored","unrated","unstarted","uninstalled","pending","D"])
    assert(!matchesDiscovery(known,game,label));
  assert.equal(resolvedGame({...known,media:"new"},games),undefined);
  assert.equal(resolvedGame({...known,identityConflict:true},games),undefined);
  assert.equal(resolvedGame({...known,accountInterest:{conflict:true}},games),undefined);
});

test("An unavailable drive is distinct from uninstalled, and ratings use exact grades", () => {
  assert(matchesGame(unstarted,"unstarted"));
  assert(matchesGame(unstarted,"unrated"));
  assert(matchesGame(unstarted,"unresolved"));
  assert(!matchesGame(unstarted,"update"));
  for (const field of [{lastPlayed:"date"},{seconds:10},{playedVersion:"1.0"},{accountProgress:12},
    {accountStatus:"completed"},{savesFound:true,savePlayed:true},{accountPlayedVersion:"1.0"},{localPlayedVersion:"1.0"}])
    assert(!matchesGame({...unstarted,...field},"unstarted"));
  assert(matchesGame({...unstarted,savesFound:true,savePlayed:true},"played"));
  const settingsOnly = {...unstarted,savesFound:true,savePlayed:false};
  assert(!matchesGame(settingsOnly,"played"));
  assert(matchesGame(settingsOnly,"unstarted"));
  assert(!matchesGame({...unstarted,installed:false,installState:"unavailable"},"uninstalled"));
  assert(matchesGame({...unstarted,installed:false,installState:"uninstalled"},"uninstalled"));
  assert(!matchesGame({...unstarted,rating:0},"unrated"));
  for (const [label,rating] of Object.entries({S:9,A:8,B:7,C:6,D:5})) {
    assert(matchesGame({...unstarted,rating},label));
    assert(!matchesGame({...unstarted,rating:rating+0.5},label));
  }
});

test("Saved descriptions, independent filters and update confidence use stored data", () => {
  const known = { ...watch, title:"Harbor", aliases:[], externalId:"99101",
    accountInterest:{id:"stored",state:"discovered",latestVersion:"0.10",hasUpdate:true,
      details:{description:"A voyage",developer:"Studio",tags:["strategy","adventure"],aliases:["Quiet coast"]},
      tracking:{rating:6,progress:24,status:"playing",lastPlayedAt:"2026-01-12T12:00:00.000Z",
        lastPlayedVersion:"0.9",installedVersion:"0.9"}, installation:"installed"} };
  const facts = gameFacts(known);
  const pending = gameFacts({...watch,title:"Silent Island", aliases:[],accountInterest:{
    ...watch.accountInterest,details:{tags:["strategy","horror"],version:"1.0",links:["https://f95zone.to/threads/99102/#post-32"]},
  }});
  const noUpdate = gameFacts({...known,externalId:"99103",accountInterest:{...known.accountInterest,
    hasUpdate:false,latestVersion:"0.9"}});
  const items = [pending, facts, noUpdate];
  const run = options => findGames(items,{...gameSearch(),...options});
  assert.deepEqual(run({min:5,max:7,include:"strategy, ADVENTURE",exclude:"horror",update:"yes",
    rating:"C",play:"played",installed:"yes",after:"2026-01-01",before:"2026-01-15"}),[facts]);
  assert.equal(run({include:"strategy",exclude:"adventure, horror"}).length,0);
  assert.deepEqual(run({planned:true,update:"unknown",query:"post-32"}),[pending]);
  assert.deepEqual(run({update:"no"}),[noUpdate]);
  assert.deepEqual(run({update:"suspect"}),[pending]);
  assert.deepEqual(run({update:"yes",query:"voyage"}),[facts]);
  assert.equal(run({query:"quiet coast"}).length,2);
  assert.equal(run({sort:"oldest"}).at(-1),pending);
  assert.equal(gameFacts({...known,cached:true}).update,undefined);
  assert.equal(gameFacts({...known,identityConflict:true}).update,undefined);
  assert.equal(gameFacts({...known,identityConflict:true}).rating,null);
  const more = Array.from({length:55},(_,n) => gameFacts({...known,title:"Game " + (55-n),externalId:String(55-n)}));
  const ordered = findGames(more,gameSearch());
  assert.equal(ordered[25].row.externalId,"26");
  assert.equal(ordered.slice(50,75).length,5);
});

test("Assisted review surfaces different F95 identities even with the same title", () => {
  const item = gameFacts({...watch, title:"Harbor",aliases:["Coast"]});
  const other = {id:"other",title:"Harbor",providers:[{provider:"F95",id:"99104"}]};
  const alias = {id:"copy",title:"Coast",providers:[]};
  const suggestions = suggestMatches(item,[other,alias],new Map());
  assert.equal(suggestions[0].media,"copy");
  assert.match(suggestions[0].evidence,/alias/);
  assert.equal(suggestions[1].conflict,true);
  const direct = suggestMatches(item,[other,alias],new Map(),"https://www.f95zone.to/threads/name.99104/page-3#post-2");
  assert.equal(direct.length,1);
  assert.equal(direct[0].conflict,true);
});

import { gradeCandidates } from "../src/gradeReview.ts";

test("C and D require installed copies and distinct grade evidence, never saves alone", () => {
  const known = {...installed, title:"One", accountTracked:true, accountRating:8, localRating:null};
  const pending = {...unstarted,title:"Two", accountTracked:true, accountRating:null};
  const copy = {media:"known", available:true, folderGrade:"C", saves:["slot"]};
  const two = {media:"new", available:true, saves:["slot"]};
  const rows = gradeCandidates([known,pending], [copy, two, {...copy, embeddedIn:"another", folderGrade:"D"}]);
  assert.equal(rows.length,2);
  assert.equal(rows[0].grade,6);
  assert.equal(rows[0].copies.length,1);
  assert.equal(rows[0].game.accountRating,8);
  assert.equal(rows[1].grade,undefined);
  assert.equal(rows[1].candidate,false);
  assert.equal(gradeCandidates([known], [{...copy, available:false}]).length,0);
  assert.equal(gradeCandidates([pending], [{...two,importEvidence:{grade:"F"}}])[0].grade,undefined);
  const mixed=gradeCandidates([known], [copy,{...copy,folderGrade:"D"}])[0];
  assert.equal(mixed.grade,undefined);
  assert(mixed.mixed && mixed.candidate);
  assert(gradeCandidates([{...pending, accountTracked:false}], [two])[0].blocked);
  assert(gradeCandidates([{...pending, pendingEdits:[{}]}], [two])[0].blocked);
});

test("Restored private history remains searchable with no catalog or cleanup authority", () => {
  const restored = {...watch, identityConflict:true, title:"Example", aliases:[], accountMedia:"known",
    accountInterest:{state:"discovered",verified:false,conflict:true,privateTracking:true,trackingId:null,mediaId:null,
      tracking:{status:"playing",rating:6,progress:24,lastPlayedVersion:"0.9",lastPlayedAt:"2026-01-12T12:00:00.000Z"},
      installation:"installed", installedVersion:"0.9", latestVersion:"0.10",hasUpdate:true,
      details:{description:"A lasting description.",tags:["strategy"],aliases:[],links:[]}}};
  assert.equal(resolvedGame(restored,games),undefined);
  const facts=gameFacts(restored,installed);
  assert.equal(facts.game,undefined);
  assert.equal(facts.rating,6);
  assert.equal(facts.playedVersion,"0.9");
  assert.equal(facts.installedVersion,"0.9");
  assert.equal(facts.latest,"0.10");
  assert.equal(facts.update,undefined);
  assert.equal(findGames([facts],{...gameSearch(),query:"lasting",rating:"C",play:"played",include:"strategy",update:"unknown"}).length,1);
  assert.equal(findGames([facts],{...gameSearch(),decision:"linked"}).length,0);
  assert.equal(gameFacts({...restored,accountInterest:{...restored.accountInterest,privateTracking:false}}).rating,null);
});

test("A release comparison follows the copies actually on this PC", () => {
  const row = {...watch, title:"Example", aliases:[],accountInterest:{...watch.accountInterest,
    installedVersion:"0.9",latestVersion:"0.10",hasUpdate:true,freshness:"fresh"}};
  const local = {...installed,installed:true,installations:["one"],trustedInstalledVersion:true,
    releaseState:"unknown",version:"0.9"};
  assert.equal(gameFacts(row,local).update,true);
  assert.equal(gameFacts(row,{...local,version:"0.10"}).update,undefined);
  assert.equal(gameFacts(row,{...local,trustedInstalledVersion:false}).update,undefined);
  assert.equal(gameFacts(row,{...local,version:null}).installedVersion,null);
  assert.equal(gameFacts(row,{...local,installations:["one","two"]}).update,undefined);
  assert.equal(gameFacts(row,{...local,releaseState:"on_disk",updateEvidence:{
    newerThanInstalled:true,publishedVersion:"0.10"}}).update,false);
  assert.equal(gameFacts(row,{...local,releaseState:"newer",updateEvidence:{
    newerThanInstalled:true,publishedVersion:"0.11"}}).update,undefined);
  assert.equal(gameFacts({...row,accountInterest:{...row.accountInterest,freshness:"stale"}}).update,undefined);
});
