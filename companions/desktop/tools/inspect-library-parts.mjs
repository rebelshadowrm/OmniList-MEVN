import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import assert from "node:assert/strict";
import * as current from "../src/workFamilies.ts";

// Read ONLY a previously exported library summary. No account, live database
// or game folder is opened. Reports are anonymous unless explicitly expanded.
const {positionals,values} = parseArgs({allowPositionals:true,options:{
  before:{type:"string"}, details:{type:"boolean"}, local:{type:"boolean"},
}});
if (positionals.length !== 1) {
  throw new Error("Usage: node tools/inspect-library-parts.mjs <summary.json> [--before <old checkout>] [--local] [--details]");
}
const data=JSON.parse(readFileSync(resolve(positionals[0]),"utf8").replace(/^\uFEFF/,""));
const {media, entries}=data;
const index=new Map(entries.map(e=>[e.id,e]));
const installed=entries.filter(e=>e.available && !e.embeddedIn);
const expected=media.flatMap(m=>current.installationsFor(m,index).filter(e=>e.available).map(e=>e.id)).sort();
assert.equal(new Set(expected).size,expected.length,"one installation belongs to multiple cards");
const previous=values.before && await import(pathToFileURL(resolve(values.before,"src/workFamilies.ts")));
// Remove every positive provider hint. Prior separations, custom names and
// unresolved conflicts remain vetoes even in the local-only control.
const local=values.local ? media.map(m=>({
  ...m,providers:[],accountProviders:[],accountThreads:[],accountNeedsDetails:true,
  identity:{titleSource:m.identity?.titleSource,separated:m.identity?.separated,
    grouped:m.identity?.grouped,state:m.identity?.state === "conflict" ? "conflict" : "none"},
})) : undefined;

function partition(implementation, rows) {
  const families=implementation.releaseFamilies(rows,entries);
  const {shown,stacks}=implementation.groupResults(rows,families,false);
  const members=new Map(), byMember=new Map(), assigned=[];
  let parts=0,playableParts=0,listedCopies=0,multipart=0;
  for (const g of shown) {
    const games=stacks.get(g.id) ?? [g];
    for (const row of games) {
      assert.equal(byMember.has(row.id),false,"an account row appears twice");
      byMember.set(row.id,g.id);
    }
    const copies=games.flatMap(m=>current.installationsFor(m,index));
    // Use one release parser for every partition. This describes the
    // old card boundaries and never claims the old UI displayed part counts.
    const plan=current.playableChoices(games,copies);
    for (const item of plan.rows) assigned.push(item.entry.id);
    parts+=plan.parts;
    playableParts+=plan.playableParts;
    listedCopies+=plan.copies;
    if(plan.parts>1) multipart++;
    if(games.length>1 || copies.length>1) members.set(g.id,{games,plan,family:families.get(g.id)});
  }
  assert.equal(byMember.size,rows.length,"a record disappeared");
  assert.deepEqual(assigned.sort(),expected,"an installation disappeared or was counted twice");
  const membership = new Map();
  for (const [key,group] of members) {
    const canonical=JSON.stringify(group.games.map(g=>g.id).sort());
    for (const row of group.games) membership.set(row.id,canonical);
  }
  return {members, byMember, membership, totals:{
    cards:shown.length,installedCards:shown.filter(g=>g.installed).length,
    groups:stacks.size, multipart, copies:listedCopies, parts, playableParts,
  }};
}
const before=previous && partition(previous,media);
const after=partition(current,media);
const localOnly=local && partition(current,local);
const totals={
  records:media.length, installedRecords:media.filter(g=>g.installed).length,
  availableInstallations:installed.length,representedInstallations:expected.length,
  distinctLauncherIdentities:new Set(installed.map(e=>e.launchIdentity).filter(Boolean)).size,
  launchersWithoutIdentity:installed.filter(e=>e.launcher && !e.launchIdentity).length,
  noLauncher:installed.filter(e=>!e.launcher).length,
  before:before?.totals, after:after.totals, localOnly:localOnly?.totals,
  recordsRegroupedWithoutProviders:localOnly &&
    media.filter(g=>after.membership.get(g.id)!==localOnly.membership.get(g.id)).length,
};
const cardCount=(view,games)=>view && new Set(games.map(g=>view.byMember.get(g.id))).size;
const details=values.details ? [...after.members].map(([id,{games,plan,family}])=>({
  name:family?.title || current.displayName(games.find(g=>g.id===id)),
  evidence:family?.reason || "Existing page",
  beforeCards:cardCount(before,games), localOnlyCards:cardCount(localOnly,games), afterCards:1,
  records:games.length,parts:plan.parts,copies:plan.copies,
  choices:plan.rows.map(item=>({
    text:item.label, role:item.role, detected:item.entry.detectedTitle,
    launcher:item.rawExe,creator:item.entry.packageCreator,version:item.entry.version,
    source:item.game.identity?.state,work:item.game.identity?.title,
    developer:item.game.identity?.creator,providerId:item.game.identity?.id,
    active:item.entry.id===item.game.active, opensFirst:item===plan.recommended,
  })),
})).sort((a,b)=>a.name.localeCompare(b.name)):undefined;
console.log(JSON.stringify({totals,details},null,2));
