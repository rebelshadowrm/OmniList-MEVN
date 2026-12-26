import test from "node:test";
import assert from "node:assert/strict";
import {
  groupResults, installationTerms, libraryFamilies, partEdit, physicalCount,
  playableChoices, releaseFamilies,
} from "../src/workFamilies.ts";
import {savedSelection} from "../src/gameEdits.ts";

// Synthetic launcher and package fields only. No paths or database fixtures
// need to be copied from a personal profile to exercise these relationships.
function copy(id, title, exe, folder, version = null, override = {}) {
  const path = "X:/fixtures/" + folder;
  return {
    id, media:id, path, available:true, detectedTitle:title,
    launcher:exe ? path + "/" + exe + ".exe" : null,
    version, packageTitleDeclared:true,
    details:{engine:"RenPy", versionConfidence:"verified"}, ...override,
  };
}
function card(c, extra = {}) {
  return {
    id:c.media, title:c.detectedTitle, installed:true, engine:c.details.engine,
    active:c.id, installations:[c.id], providers:[], ...extra,
  };
}
function display(entries, games = entries.map(e => card(e))) {
  const families = libraryFamilies(games, entries);
  assert.equal(families, libraryFamilies(games,entries));
  return {...groupResults(games,families,false), families, games};
}
function earlier(title="Rain Clouds",code="RainClouds") {
  const old=copy("old",code,code,"RainClouds-1.0","1.0",{
    root:"X:/fixtures",available:false,packageTitleDeclared:false,
    details:{titleSource:"launcher stem",versionConfidence:"probable"}
  });
  const live=copy("live",title,code,"RainClouds-1.0","1.0",{root:"X:/fixtures",launchIdentity:"live-identity"});
  const former=card(old,{installed:false,installState:"unavailable",savesFound:true});
  const current=card(live,{accountTracked:true,accountEntity:"page",savesFound:true});
  const run=()=>display([old,live],[former,current]);
  return {old,live,former,current,run};
}
test("an earlier launcher-only record shares one current card without taking its launcher or history",()=>{
  const {old,live,former,current,run}=earlier();
  const previous=structuredClone({old,live,former,current});
  const {shown,families,stacks}=run();
  assert.deepEqual(shown,[current]);
  assert.equal(families.get(current.id).earlierRecord,former.id);
  assert.equal(stacks.get(current.id).length,2);
  assert.equal(physicalCount([old,live]),1);
  const plan=playableChoices([current,former],[old,live]);
  assert.equal(plan.parts,1);
  assert.equal(plan.rows.length,1);
  assert.equal(plan.recommended.entry.id,live.id);
  assert.deepEqual(groupResults([former],families,false).shown,[former]);
  assert.deepEqual(groupResults([former,current],families,true).shown,[former,current]);
  assert.deepEqual({old,live,former,current},previous);
  assert.equal(earlier("Rain and Mist Along the River (r3.9 beta)","RMATR").run().shown.length,1);
  assert.equal(earlier("Rain Along the River","RATR").run().shown.length,2);
});
test("an earlier record is never inferred from a name, an ambiguous path or a protected page",()=>{
  for (const [target,patch] of [
    ["old",{root:"X:/old"}],["old",{path:"X:/old/RainClouds-1.0"}],
    ["old",{launcher:"X:/old/RainClouds.exe"}],["old",{version:"0.9"}],["old",{launchIdentity:"different-file"}],
    ["old",{available:true}],["old",{packageTitleDeclared:true}],
    ["old",{partView:{family:"separate"}}],["live",{partView:{family:"separate"}}],
    ["live",{partView:{preferred:true}}],["live",{packageTitleDeclared:false}],["live",{launchIdentity:undefined}],
    ["live",{detectedTitle:"Different Game"}],["live",{details:{versionConfidence:"manual"}}],
    ["former",{accountTracked:true}],["former",{accountEntity:"older-page"}],["former",{hasHistory:true}],
    ["former",{identity:{id:"345",state:"confirmed"}}],["former",{identity:{separated:true}}],
    ["former",{rating:0}],["former",{statusChosen:true}],["former",{pendingEdits:[{}]}],
    ["former",{primaryChosen:true}],["current",{identity:{titleSource:"user"}}],
    ["current",{identity:{state:"conflict"}}],["current",{savesFound:false}],
  ]) {
    const state=earlier();
    Object.assign(state[target],patch);
    assert.equal(state.run().shown.length,2,JSON.stringify({target,patch}));
  }
  const {old,live,former,current}=earlier();
  // Normal grouping across disconnected volumes is independent of retired records.
  const detached=earlier();
  detached.old.storageUnavailable=true;
  assert.equal(detached.run().families.get(detached.former.id)?.earlierRecord,undefined);
  for (const extra of [old,live]) {
    const row={...extra,id:"another",media:"another"};
    const result=display([old,live,row],[former,current,card(row,{installed:row.available})]);
    assert.equal(result.families.has(former.id),false);
    assert.ok(result.shown.includes(former));
  }
});
function checkSeries(entries, expected, games = entries.map(e => card(e))) {
  const raw = JSON.stringify([games,entries]);
  const view = display(entries,games);
  assert.equal(view.shown.length,1,"one card");
  if (games.length > 1) assert.equal(view.stacks.get(view.shown[0].id)?.length,games.length);
  const plan = playableChoices(games,entries);
  assert.equal(plan.copies,entries.length,"retain every installation");
  assert.deepEqual(plan.rows.map(c=>c.part),expected);
  assert.equal(plan.parts,new Set(expected).size);
  assert.equal(plan.recommended,undefined,"do not pick a different chapter");
  assert.deepEqual(groupResults(games,view.families,true).shown,games);
  assert.equal(JSON.stringify([games,entries]),raw,"presentation must not mutate the library");
  return plan;
}
function work(id,title,state="confirmed",creator="Studio") {
  return {id,title,creator,state,confirmed:state==="confirmed"};
}

test("Bad Hero and Being a DIK work across roots with mixed evidence and with no provider", () => {
  const hero = [
    copy("main","Bad Hero","BadHero","Unsorted/BadHero-2.0","2.0"),
    copy("ep2","Bad Hero Ep2","BadHeroEp2","Unstarted/BadHeroEp2-v3.0","v3.0"),
  ];
  const seasons = [
    copy("s2","Being a DIK","BeingADIK","Unstarted/Season 2/BeingADIK-0.10-pc"),
    copy("s1","BeingADIK","BeingADIK","Unsorted/Season 1/BeingADIK-0.8-pc","0.8"),
  ];
  for (const [entries,id,title,names] of [
    [hero,"19961","Bad Hero",["","Episode 2"]],
    [seasons,"101","Being a DIK",["Season 1","Season 2"]],
  ]) {
    checkSeries(entries,names);
    const games = entries.map((e,i) => card(e,{identity:work(id,title,i?"suggestion":"confirmed")}));
    checkSeries(entries,names,games);
    assert.equal(display(entries,games).families.get(games[0].id).thread,id);
    assert.ok(installationTerms(entries[1]).includes(entries[1].launcher));
  }
});

test("expanded parent and independent package evidence identify all four DMD chapters, including nested extracts", () => {
  const chapters = [3,4,1,2].map(n => copy("ch"+n, n===4 ? "DMD Chapter 4" : "DMD.CH"+n, "DMD.CH"+n,
    "Dating My Daughter/" + (n<3?"DMDCH"+n+"-pc/":"") + "DMD.CH"+n+"-pc", n===4?"1.00":"0."+n));
  const plan = checkSeries(chapters,["Chapter 1","Chapter 2","Chapter 3","Chapter 4"]);
  assert.equal(plan.rows.at(-1).entry.version,"1.00");
  assert.equal(display(chapters.map(e=>({...e,path:"X:/Games/"+e.id}))).shown.length,4,
    "an uncorroborated acronym is insufficient");
});

test("SS, separate epilogue and Fashion Business episode labels retain optional raw versions", () => {
  const ss = [copy("base","SS","SecretSummer","SecretSummer/SecretSummer-1.0BETA-pc","1.0BETA"),
    copy("end","SS","SecretSummer","SecretSummer/SecretSummer-EPILOGUE-pc","EPILOGUE")];
  checkSeries(ss, ["","Epilogue"]);
  const episodes = ["EP1COMPLETED720p","EP2-v16-720p","EP2.2-v3-720p","EP3-v15-Extra"]
    .map((v,i) => copy("fb"+i,"FashionBusiness","FashionBusiness","Unsorted/FashionBusiness-"+v+"-pc",v));
  const result = checkSeries(episodes,["Episode 1","Episode 2","Episode 2.2","Episode 3"]);
  assert.deepEqual(result.rows.map(r=>r.entry.version),episodes.map(e=>e.version));
});

test("Roommate and Revelations are selectable on one media row and on two provider-free rows", () => {
  const parent = copy("t","The Roommate","The_Roommate","The Roommate/The_Roommate-0.12-pc","0.12");
  const child = copy("r","The Roommate","Revelations","The Roommate/The_Roommate-Revelations-0.0.8-pc/Revelations-0.0.8-pc","0.0.8");
  checkSeries([parent,child],["","Revelations"]);
  checkSeries([parent,{...child,media:"t"}],["","Revelations"],[card(parent,{installations:["t","r"]})]);
  assert.equal(display([parent,{...child,path:"X:/games/Revelations-pc"}]).shown.length,2);
});

test("a named series supports independent sequels and mixed external coverage without coalescing uncorroborated numbers", () => {
  const series = [copy("main","Garden","Garden","Garden/Garden-pc"),
    copy("two","Garden 2","Garden2","Garden/Garden2-pc","1.3")];
  checkSeries(series,["","Part 2"]);
  const separate = series.map(e=>({...e,path:e.path.replace("/Garden/","/Unsorted/")}));
  assert.equal(display(separate).shown.length,2);
  const numberedIds=series.map((e,i)=>card(e,{identity:work(String(830+i),e.detectedTitle)}));
  assert.equal(display(series,numberedIds).shown.length,2,"bare sequel numbers cannot override two listings");
  const weeks = [1,2,3].map(i=>copy("w"+i,"Fetish Locator"+(i===1?"":" Week "+i),
    "FetishLocator"+(i===1?"":"Week"+i),"Fetish Locator/Fetish_Locator_Week"+i+"_pc"));
  checkSeries(weeks,["Week 1","Week 2","Week 3"],weeks.map((e,i)=>card(e,i?{}:{identity:work("35068","Fetish Locator")})));
});

test("a roman part with one omitted interior letter needs an exact neighbour and consistent title, launcher and package",()=>{
  const game=copy("base","Valley Of Lanterns","ValleyOfLanterns","Valley Of Lanterns/ValleyOfLanterns-1.0-pc","1.0");
  const extra=copy("part","Valley Of Lanerns II","ValleyOfLanernsII","Valley Of Lanterns/ValleyOfLanernsII-2.0-pc","2.0");
  const entries=[game,extra];
  const plan=checkSeries(entries,["","Part II"]);
  assert.equal(plan.rows[1].label,"Part II · 2.0");
  assert.equal(display(entries).families.get("base").title,game.detectedTitle);
  for (const change of [
    {detectedTitle:"Valley Of Lanerns"},{detectedTitle:"Valley Of Lanerns 2"},
    {launcher:"X:/different/title.exe"},{packageTitleDeclared:false},
    {path:"Y:/fixtures/Valley Of Lanterns/ValleyOfLanernsII-2.0-pc"},
    {path:"X:/fixtures/Valley Of Lanterns/Another-package"},
    {f95Reason:"competing_threads"},{f95Reason:"conflicting_file_titles"},
    {partView:{family:"separate"}},
  ]) assert.equal(display([game,{...extra,...change}]).shown.length,2,JSON.stringify(change));
  const tooFar=copy("two","Valley Of Larns II","ValleyOfLarnsII","Valley Of Lanterns/ValleyOfLarnsII-2.0");
  assert.equal(display([game,tooFar]).shown.length,2);
  const mismatch=entries.map((e,i)=>card(e,{identity:work(String(i+40),e.detectedTitle)}));
  assert.equal(display(entries,mismatch).shown.length,2);
  assert.equal(display(entries,[card(game,{identity:{separated:true}}),card(extra)]).shown.length,2);
  assert.equal(display(entries,[card(game,{identity:{titleSource:"user"}}),card(extra)]).shown.length,2);
});

test("a named side release stays playable and keeps its edition, evidence and separate progress",()=>{
  const game=copy("base","RiverChronicles","RiverChronicles","RiverChronicles/Base/RiverChronicles-win","0.1");
  const extra=copy("part","RiverChronicles_Origins","RiverChronicles_Origins","RiverChronicles/RiverChronicles_Origins-Episode_2-win","Episode_2");
  const entries=[game,extra], games=[
    card(game,{accountRating:8,accountProgress:90}),
    card(extra,{displayTitle:"River Chronicles - Origins",identity:work("345","River Chronicles - Origins"),accountRating:6,accountProgress:12}),
  ];
  const plan=checkSeries(entries,["","Origins · Episode 2"],games);
  assert.equal(plan.rows[1].label,"Origins · Episode 2","the repeated raw version remains in the entry only");
  assert.equal(plan.rows[1].entry.version,"Episode_2");
  assert.deepEqual(plan.rows.map(e=>e.game.accountRating),[8,6]);
  assert.equal(display(entries,games).families.get("base").title,"River Chronicles");
  for (const change of [
    {path:"X:/fixtures/RiverChronicles/RiverChronicles_Origins-win"},
    {path:extra.path.replace("/RiverChronicles/","/Different/")},
    {detectedTitle:"RiverChronicles_Extras"},{packageTitleDeclared:false},
    {partView:{family:"separate"}},
  ]) assert.equal(display([game,{...extra,...change}]).shown.length,2,JSON.stringify(change));
  assert.equal(display([game,{...extra,packageCreator:"Other team"}],games).shown.length,2);
});

test("a paired folder alias needs two matching season labels, never a bare number or unrelated title",()=>{
  const s1=copy("one","City Lights Season 1","CityLightsS1-32","Winter Skies __ City Lights/City Lights Season 1",null,{packageTitleDeclared:false});
  const s2=copy("two","CityLights2","CityLights2","Winter Skies __ City Lights/City_Lights_S2E7/CityLights2-S2E7-pc",null,{packageTitleDeclared:false});
  const plan=checkSeries([s1,s2],["Season 1","Season 2 · Episode 7"]);
  assert.equal(plan.rows[1].entry.id,"two");
  assert.equal(display([s1,s2]).families.get("one").title,"City Lights");
  for (const change of [
    {path:"X:/fixtures/Winter Skies __ City Lights/CityLights2-pc"},
    {detectedTitle:"CityLights12"},{launcher:"X:/fixtures/CityLights20.exe"},
    {path:s2.path.replaceAll("S2E7","S3E7")},
    {path:s2.path.replace("Winter Skies","Another Name")},{partView:{family:"separate"}},
  ]) assert.equal(display([s1,{...s2,...change}]).shown.length,2,JSON.stringify(change));
});

test("the same physical launcher counts once, different IDs in nested equal-version folders remain distinct", () => {
  const a = copy("outer","Depravity","Depravity","Depravity-0.61-pc","0.61",{launchIdentity:"file-a"});
  const b = copy("inner","Depravity","Depravity","Depravity-0.61-pc/Depravity-0.61-pc","0.61",{launchIdentity:"file-b"});
  const original = [a,b], games = original.map(e=>card(e));
  const plan=playableChoices(games,original);
  assert.equal(display(original).shown.length,1);
  assert.equal(plan.copies,2);
  assert.equal(plan.recommended,undefined);
  assert.equal(plan.rows[0].role,"Same version, different copy");
  assert.notEqual(plan.rows[0].label,plan.rows[1].label);
  const mirror = {...b,launchIdentity:a.launchIdentity};
  assert.equal(physicalCount([a,mirror]),1);
  assert.equal(physicalCount([a,{...b,launcher:a.launcher.toLowerCase(),launchIdentity:undefined}]),1);
  const alias = playableChoices(games,[a,mirror]);
  assert.equal(alias.copies,1);
  assert.equal(alias.rows.length,2,"record histories remain inspectable");
  assert.equal(alias.rows.filter(r=>r.sameFile).length,1);
  assert.equal(physicalCount([{...a,embeddedIn:"other"},{...b,available:false}]),0);
});

test("short episode launchers need independent full title, part and package fields", () => {
  const newPart = copy("latest","University Days S1 Episode 16","universitydays","Unfinished/universitydays-16.0-pc","16.0");
  const first = copy("nb","University Days S1 Episode 8.2 NB","UniDays0.8.2.NB","Unstarted/UniDays0.8.2.NB-8.2-pc","8.2");
  checkSeries([newPart,first],["Season 1 · Episode 8.2","Season 1 · Episode 16"]);
  for (const change of [{packageTitleDeclared:false},{path:"X:/Other/Unrelated"},{detectedTitle:"University Days"}])
    assert.equal(display([newPart,{...first,...change}]).shown.length,2);
  const project = copy("p","Harbor","Harbor","Unsorted/Unrelated",null,{packageTitleDeclared:false});
  assert.equal(display([project,{...project,id:"q",media:"q",path:"X:/Different",launcher:"X:/Different/Harbor.exe"}]).shown.length,2);
});

test("cross-engine ports need an expanded acronym, a named creator and an independent full-name package", () => {
  const base = copy("base","Long Story Short","LongStoryShort","Other/LongStoryShort-0.4-build-12-pc");
  const alternate = copy("port","lss","lss","Unsorted/Long_Story_Short-V0.11b/V0.11b","1.0.0",
    {packageCreator:"Fixture",details:{engine:"Electron",versionConfidence:"verified"}});
  const plan=checkSeries([base,alternate],["",""]);
  assert.ok(plan.rows.every(item=>item.role==="Alternative build"));
  for (const change of [{packageCreator:null},{packageTitleDeclared:false},{path:"X:/Other/ABC"},{detectedTitle:"Other"}])
    assert.equal(display([base,{...alternate,...change}]).shown.length,2);
  assert.equal(display([{...base,packageCreator:"Unrelated"},alternate]).shown.length,2);
});

test("verified, comparable versions may open first, never another edition or a replacement for an explicit choice", () => {
  const a = copy("early","Harbor","Harbor","Unstarted/Harbor-0.3","0.3");
  const b = copy("later","Harbor","Harbor","Unsorted/Harbor-0.4","0.4");
  const games=[card(a),card(b)];
  const plan = (left,right,rows=games) => playableChoices(rows,[left,right]);
  assert.equal(plan(a,b).recommended.entry.id,"later");
  assert.equal(display([a,b]).shown[0].id,"later");
  assert.equal(plan(a,b,[card(a,{primaryChosen:true}),card(b)]).recommended.entry.id,"early");
  const choice = {...a,partView:{family:null,label:null,preferred:true}};
  assert.equal(plan(choice,b,[card(a),card(b,{primaryChosen:true})]).recommended.entry.id,"early");
  assert.equal(display([choice,b]).shown[0].id,"early");
  assert.equal(plan({...choice,available:false},b).recommended,undefined);
  assert.equal(plan(a,b,[card(a,{primaryMissing:true}),card(b)]).recommended,undefined);
  for (const change of [
    {version:null},{version:"1.00b"},{version:"0.09"},{version:"0.4-dev"},
    {details:{...b.details,versionConfidence:"probable"}},
    {path:b.path+"-extended"},{path:b.path+"-GOLD"},{path:b.path+"-Beta"},
    {launcher:b.launcher.replace("Harbor.exe","Another.exe")},
    {details:{...b.details,engine:"Unity"}},{launcher:null},
  ]) assert.equal(plan(a,{...b,...change}).recommended,undefined,JSON.stringify(change));
  const named = [a,b].map((e,i) => ({...e,path:"X:/Season "+(i+1)+"/Harbor",partView:{family:null,label:"Same label",preferred:false}}));
  assert.equal(plan(...named).parts,2);
  assert.equal(plan(...named).recommended,undefined);
});

function collectionPair() {
  return [
    copy("base","Autumn Falls","AutumnFalls","Autumn Falls/AutumnFalls-0.14-pc","0.14",
      {f95Reason:"competing_threads"}),
    copy("pack","Autumn Falls","Autumn_Falls","Autumn Falls/AutumnFalls-Chapters1-12-pc",
      "Chapters1-12",{f95Reason:"competing_threads"}),
  ];
}
test("a competing lookup doesn't split two declarations under one exact title directory",()=>{
  const [a,b]=collectionPair();
  const games=[card(a,{accountEntity:"A",rating:5}),card(b,{accountEntity:"B",rating:9})];
  const before=structuredClone({a,b,games});
  const {shown,families,stacks}=display([a,b],games);
  assert.equal(shown.length,1);
  assert.equal(families.get("pack").title,"Autumn Falls");
  assert.equal(families.get("pack").thread,undefined);
  const plan=playableChoices(stacks.get(shown[0].id),[a,b]);
  assert.equal(plan.parts,2);
  assert.equal(plan.copies,2);
  assert.equal(plan.recommended,undefined);
  assert.equal(plan.rows.find(r=>r.entry.id==="pack").label,"Chapters 1–12");
  assert.equal(plan.rows.find(r=>r.entry.id==="base").label,"Main game · 0.14");
  assert.ok(installationTerms(b).includes("Chapters1-12"));
  assert.ok(installationTerms(b).includes("Chapters 1–12"));
  assert.deepEqual(groupResults(games,families,true).shown,games);
  assert.deepEqual({a,b,games},before);
  const chosen={...b,partView:partEdit(b,{preferred:true,label:"Earlier chapters"}).after};
  const selected=display([a,chosen],games);
  assert.equal(selected.shown[0].id,"pack");
  assert.equal(playableChoices(games,[a,chosen]).recommended.part,"Earlier chapters");
  assert.deepEqual(groupResults([games[0]],selected.families,false).shown,[games[0]]);
  assert.equal(display([a,{...chosen,partView:{...chosen.partView,family:"separate"}}]).shown.length,2);
  const threads = [a,b].map((entry,i) => ({
    ...entry, f95Reason:"confirmed_thread",
    f95Work:{id:String(100+i),title:"Autumn Falls",creator:"Studio " + i},
  }));
  const matched = games.map((game,i) => ({...game,accountThreads:[threads[i].f95Work.id]}));
  assert.deepEqual(display(threads,matched).shown.map(game=>game.id).sort(),["base","pack"]);
});

test("chapter ranges never consume a build number or percentage",()=>{
  const [a,b]=collectionPair();
  for(const [version,expected] of [
    ["Chapters_1-8","Chapters 1–8"],["Chapters 2–10","Chapters 2–10"],
    ["Chapters01-012","Chapters 1–12"],["Chapters 2 to 4","Chapters 2–4"],
    ["Chapters 8-2","Chapter 8"],["CH1-0.14.5","Chapter 1"],
    ["Chapters4-1.01","Chapter 4"],["Parts 1 - 100%","Part 1"],
  ]){
    const row={...b,version};
    assert.equal(playableChoices([card(a),card(row)],[a,row]).rows.find(r=>r.entry===row).part,expected,version);
  }
});

test("strong local declarations still obey opposed sources, user decisions and unrelated roots",()=>{
  const [a,b]=collectionPair();
  const rows=(l={},r={})=>[card(a,l),card(b,r)];
  for(const change of [
    {available:false},{packageTitleDeclared:false},{launcher:null},{launcher:b.launcher.replace("Autumn_Falls","Game")},
    {detectedTitle:"Autumn Falls II"},{path:b.path.replace("X:/","Y:/")},
    {path:b.path.replace("Autumn Falls/","Library/")},{path:b.path.replace("AutumnFalls-","Other-")},
    {details:{engine:"Unity"}},{partView:{family:"separate"}},{f95Reason:"conflicting_file_titles"},
    {f95Work:{id:"10",title:"Another Title",creator:"Studio"}},
  ]) assert.equal(display([a,{...b,...change}],rows()).shown.length,2,JSON.stringify(change));
  for(const identity of [{titleSource:"user"},{state:"conflict"},{separated:true},{grouped:false},{title:"Different"}])
    assert.equal(display([a,b],rows({identity})).shown.length,2);
  for(const opposed of [
    rows({identity:work("11","Autumn Falls")},{identity:work("12","Autumn Falls")}),
    rows({accountThreads:["11"]},{accountThreads:["12"]}),
    rows({providers:[{provider:"VNDB",id:"v101"}]},{providers:[{provider:"VNDB",id:"v102"}]}),
    rows({identity:{creator:"One"}},{identity:{creator:"Two"}}),
  ]) {
    assert.equal(display([a,b],opposed).shown.length,2);
    const resolved=[a,b].map(copy=>({...copy,f95Reason:"confirmed_thread"}));
    assert.equal(display(resolved,opposed).shown.length,2,"resolving the lookup cannot bypass the catalog veto");
  }
  assert.equal(display([a,{...b,packageCreator:"Two"}],rows({identity:{creator:"One"}})).shown.length,2);
  assert.equal(display([{...a,launchIdentity:"same"},{...b,launchIdentity:"same"}]).shown.length,2);
});

test("cross-engine edition needs two declarations and matching launcher stems and parent path",()=>{
  const a=copy("normal","Autumn Falls","AutumnFalls","Autumn Falls/AutumnFalls10_pc/AutumnFalls-1.0-pc","1.0");
  const b=copy("deluxe","Autumn Falls Deluxe","Autumn_Falls","Autumn Falls/AutumnFallsDeluxe_8_6_windows",null,
    {details:{engine:"Other"}});
  const rows=[card(a,{identity:work("91","Autumn Falls")}),card(b)];
  for(const games of [rows,[card(a),card(b)]]) {
    const {shown,families}=display([b,a],games);
    assert.equal(shown.length,1);
    assert.equal(families.get("deluxe").title,"Autumn Falls");
    const plan=playableChoices(games,[b,a]);
    assert.equal(plan.parts,1);
    assert.equal(plan.copies,2);
    assert.equal(plan.recommended,undefined);
    assert.ok(plan.rows.every(r=>r.role==="Alternative build"));
    assert.match(plan.rows.find(r=>r.entry===b).label,/Deluxe/);
    const withVersion=playableChoices(games,[{...b,version:"2.0"},a]);
    assert.equal(withVersion.recommended,undefined);
    assert.equal(withVersion.rows.find(r=>r.entry.id==="deluxe").label,"Deluxe · 2.0");
  }
  for(const change of [{detectedTitle:"Autumn Falls"},{detectedTitle:"Autumn Falls Origins"},
    {path:b.path.replace("X:/","Y:/")},{path:b.path.replace("Autumn Falls/","Other/")},
    {packageTitleDeclared:false},{launcher:b.launcher.replace("Autumn_Falls","Other")},
    {partView:{family:"separate"}},{packageCreator:"Another studio"},{f95Work:{id:"92",title:"Autumn Falls",creator:"Studio"}}]) {
    assert.equal(display([a,{...b,...change}],rows).shown.length,2,JSON.stringify(change));
  }
});

test("no title-only, incompatible developer, generic executable, collision, rejection or automatic user-title merge", () => {
  const a = copy("one","A New Beginning","Beginning","Unstarted/One");
  const b = copy("two","A New Beginning","Beginning","Unsorted/Two");
  const m = identity => card(a,{identity}), n=identity => card(b,{identity});
  assert.equal(display([a,{...b,launcher:"X:/Two/Unrelated.exe"}]).shown.length,2);
  assert.equal(display([a,b].map(e=>({...e,launcher:e.path+"/Game.exe"}))).shown.length,2);
  assert.equal(display([a,b].map((e,i)=>({...e,packageCreator:"Studio "+i}))).shown.length,2);
  assert.equal(display([a,{...b,f95Reason:"competing_threads"}]).shown.length,2);
  const proposal = work("101","Origin","suggestion");
  for (const stop of [{titleSource:"user"},{separated:true},{state:"conflict"},{grouped:false}]) {
    assert.equal(display([a,b],[m({...proposal,...stop}),n(proposal)]).shown.length,2);
  }
  assert.equal(display([a,b],[m(proposal),n(work("101","Origin","suggestion","Other"))]).shown.length,2);
  assert.equal(display([a,b],[m(work("101","Origin")),n(work("102","Origin"))]).shown.length,2);
  assert.equal(display([a,b],[m(proposal),n(work("101","Totally different","suggestion"))]).shown.length,2);
});

test("the same verified F95 thread stacks across provider editions and saved presentation preferences", () => {
  const a = copy("w1","Fetish Locator","FetishLocator","Fetish Locator/Week 1", "1.2");
  const b = copy("w2","Fetish Locator Week 2","FetishLocatorWeek2","Fetish Locator/Week 2", "2.1",
    {partView:{family:"separate",label:null,preferred:false}});
  const c = copy("w3","Fetish Locator Week 3","FetishLocatorWeek3","Fetish Locator/Week 3","3.3");
  const games = [
    card(a,{accountThreads:["35068"],identity:work("35068","Fetish Locator")}),
    card(b,{identity:{...work("35068","Fetish Locator Week 2"),grouped:false},
      providers:[{provider:"VNDB",id:"v32646"}]}),
    card(c,{identity:work("35068","Fetish Locator Week 3"),
      providers:[{provider:"VNDB",id:"v32647"}]}),
  ];
  const {shown,families} = display([a,b,c],games);
  assert.equal(shown.length,1);
  assert.equal(families.get(a.media).title,"Fetish Locator");
  assert.equal(families.get(b.media).confirmedThread,true);
  assert.deepEqual(playableChoices(games,[a,b,c]).rows.map(row => row.part),["Week 1","Week 2","Week 3"]);
});

test("group, rename, separate and restore change local presentation only, never the surviving filter target", () => {
  const a=copy("a","Seaside","Seaside","Unsorted/Harbor","1.0");
  const b=copy("b","Arrival","Arrival","Other/Arrival","2.0");
  const family="cd82982b-7fc8-42c1-9469-b290d0749099";
  const edit=partEdit(a,{family,label:"Vacation",preferred:true});
  assert.equal(edit.before,null);
  const grouped=[{...a,partView:edit.after},{...b,partView:partEdit(b,{family}).after}];
  const {families,games,shown}=display(grouped);
  assert.deepEqual(shown,[games[0]]);
  assert.equal(playableChoices(games,grouped).parts,2);
  assert.ok(installationTerms(grouped[0]).includes("Vacation"));
  assert.deepEqual(groupResults([games[1]],families,false).shown,[games[1]]);
  const split=partEdit(grouped[0],{family:"separate"});
  assert.deepEqual(split.before,edit.after);
  assert.equal(display([{...a,partView:split.after},grouped[1]]).shown.length,2);
  assert.equal(partEdit(grouped[0],{family:null,label:null,preferred:false}).after,null);
});

test("reopening during an offline sync reflects accepted current edits only, preserving the account record", () => {
  const saved = {accountTracked:true,accountRevision:7,accountRating:6,accountPersonalState:"unstarted",
    accountPlayedVersion:"0.5",accountFollowing:true,pendingEdits:[
      {revision:7,state:"waiting",patch:{rating:0,status:"playing",lastPlayedVersion:{value:"0.6"},following:false}},
      {revision:7,state:"conflict",patch:{rating:9}},
      {revision:6,state:"waiting",patch:{status:"completed"}},
      {history:true,revision:7,state:"waiting",patch:{following:true}},
    ]};
  assert.deepEqual(savedSelection(saved),{rating:0,progress:{status:"in_progress",played:"0.6",following:false}});
  assert.equal(saved.accountRating,6);
  assert.equal(saved.accountPlayedVersion,"0.5");
});


test("AIR rendering choices share one part and keep separate launchers and preferences", () => {
  const renderer = (mode, suffix, v) => copy(mode,"Moon Harbor","Moon Harbor","Moon Harbor-125-WINDOWS/Moon Harbor - Windows"+suffix,v,{
    packageTitleDeclared:false,launchIdentity:mode,details:{engine:"Adobe AIR",
      titleSource:"Adobe AIR application descriptor · "+mode,versionConfidence:"unresolved"}});
  const a=renderer("direct","",null), b=renderer("software"," (Software Mode)",null);
  const {games,shown}=display([a,b]);
  const plan=playableChoices(games,[a,b]);
  assert.equal(shown.length,1);
  assert.equal(plan.parts,1);
  assert.equal(plan.copies,2);
  assert.ok(plan.rows.every(s=>s.role==="Alternative build"));
  assert.ok(plan.rows.some(s=>s.label.includes("Software rendering")));
  assert.ok(plan.rows.some(s=>s.label.includes("Direct rendering")));
  assert.equal(plan.recommended,undefined);
  assert.equal(playableChoices(games,[a,{...b,partView:{preferred:true}}]).recommended.entry.id,"software");
  assert.equal(display([a,{...b,partView:{family:"separate"}}]).shown.length,2);
});
test("generic local HTML entry points cannot group unrelated stories", () => {
  const story=(id,name) => ({...copy(id,name,"game",id,null,{details:{engine:"Twine"}}),
    launcher:"X:/fixtures/"+id+"/index.html"});
  assert.equal(display([story("first","New Story"),story("second","New Story")]).shown.length,2);
});

test("numbered games in different roots need full package support and stay independently playable", () => {
  const original = copy("1","Mountain Railroad","Mountain_Railroad","Sorted/mountain-railroad-v2.1-pc","2.1");
  const second = copy("2","Mountain Railroad 2","MountainRailroad2","Unsorted/Mountain Railroad 2");
  const entries = [second,original];
  checkSeries(entries,["","Part 2"]);
  const pages = entries.map(e=>card(e,{identity:work(e.id,e.detectedTitle)}));
  const plan = checkSeries(entries,["","Part 2"],pages);
  assert.equal(plan.rows[0].game.id,"1");
  assert.equal(plan.rows[1].game.id,"2");
  assert.equal(plan.rows[1].entry.launcher,second.launcher);
  assert.equal(display(entries,pages).families.get("2").title,"Mountain Railroad");
  for (const changed of [
    {packageTitleDeclared:false},{partView:{family:"separate"}},
    {launcher:"X:/fixtures/launcher.exe"},{path:"X:/fixtures/Mountain Railroad 2 Beta"},
    {path:"X:/fixtures/Mountain Railroad 2-4.3-pc"},
    {f95SameTitle:true},{f95Reason:"conflicting_file_titles"},
    {detectedTitle:"Mountain Railroad 3"},{detectedTitle:"Mountain Railroad II"},
  ]) assert.equal(display([original,{...second,...changed}]).shown.length,2,JSON.stringify(changed));
  for (const changed of [
    {identity:work("1","Unrelated Adventure")},{identity:work("1","Mountain Railroad","confirmed","Other Studio")},
    {identity:{titleSource:"user"}},{identity:{grouped:false}},{engine:"Other"},
  ]) assert.equal(display(entries,[pages[0],{...pages[1],...changed}]).shown.length,2,JSON.stringify(changed));
  const missing = copy("3","Mountain Railroad 3","MountainRailroad3","Mountain Railroad 3");
  assert.equal(display([original,missing]).shown.length,2);
  checkSeries([original,second,missing],["","Part 2","Part 3"]);
});

test("a raw version that already names its part appears once",()=>{
  for(const version of ["Chapter 01", "Part 1 - 100%"]) {
    const e=copy("launch","Garden Heights","GardenHeights","Garden Heights",version);
    const row=playableChoices([card(e)],[e]).rows[0];
    assert.equal(row.label,version);
    assert.equal(row.entry.version,version);
    const labelled={...e,partView:{label:"My copy"}};
    assert.equal(playableChoices([card(labelled)],[labelled]).rows[0].label,"My copy · "+version);
  }
});
