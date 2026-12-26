import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";

const result = buildSync({ entryPoints:["src/externalMatches.ts"], bundle:true, format:"esm", write:false });
const { pageMatch, pageMatches, familyMatches, confirmedThread, reviewQueue } =
  await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64"));
const game = (id,extra={})=>({id,installed:true,providers:[],...extra});
const confirmed = game("a",{accountEntity:"page-a",accountTracked:true,accountNeedsDetails:true,
  identity:{state:"confirmed",confirmed:true,local:true,id:"21"}});
const observed = (props={})=>({id:"copy",media:"a",available:true,...props});
const suggestion = observed({f95Reason:"filename_match",f95Work:{id:"31",title:"Garden"}});
test("shortlists, exhausted searches and incomplete lookups are separate decisions",()=>{
  const classify=(props,copy={})=>reviewQueue(pageMatch(game("x",props),[observed(copy)],false));
  const missing={f95Lookup:"no-match",vndbLookup:"no-match"};
  assert.equal(classify(missing),"research");
  assert.equal(classify({...missing,vndbLookup:"waiting"}),"pending");
  assert.equal(classify({...missing,f95Lookup:"interrupted"}),"pending");
  assert.equal(classify({...missing,vndbLookup:"review"}),"vndb");
  assert.equal(classify(missing,{f95Choices:["31","32"]}),"multiple");
  assert.equal(classify(missing,{...suggestion,f95Candidates:[{id:"31"},{id:"32"}],f95Choices:["31"]}),"single");
  assert.equal(classify({accountThreads:["32"]},suggestion),"conflict");
});
test("a confirmed ID and a page awaiting enrichment are independent",()=>{
  for (const entry of [confirmed,{...confirmed,accountTracked:false},{...confirmed,vndbLookup:"review"},
    game("b",{accountProviders:["VNDB"]}),game("c",{providers:[{provider:"F95",id:"8"}]})]) {
    assert.equal(pageMatch(entry,[],false).state,"linked");
  }
  for(const entry of [game("a",{accountTracked:true,accountNeedsDetails:false}),
    game("b",{identity:{state:"none",metadataFrom:["F95"],release:{version:"1"}}}),
    game("c",{installed:false,hasHistory:true,accountTracked:true}),
    game("d",{f95Lookup:"interrupted"}),game("e",{f95Lookup:"no-match"})]) {
    assert.equal(pageMatch(entry,[],false).state,"unlinked");
  }
});
test("a search winner is actionable even when complete thread metadata is supplied",()=>{
  for(const reason of ["filename_match","file_title_match","similar_titles","forum_suggestions"]) {
    assert.equal(confirmedThread({reason,thread:{id:"31"}}), undefined);
    assert.equal(pageMatch(game("a"),[{...suggestion,f95Reason:reason}],false).action,"thread");
  }
  for(const reason of ["confirmed_thread","bundled_thread","recorded_link"]) {
    assert.equal(confirmedThread({reason,thread:{id:"31"}}),"31");
    assert.equal(pageMatch(game("a"),[{...suggestion,f95Reason:reason}],false).state,"linked");
  }
  assert.equal(confirmedThread({reason:"recorded_link",savedThread:"33",thread:{id:"31"}}),"33");
});
test("conflicts and suggestions have specific review targets",()=>{
  assert.equal(pageMatch(confirmed,[suggestion],false).state,"review");
  assert.equal(pageMatch(confirmed,[{...suggestion,available:false}],false).state,"linked");
  assert.equal(pageMatch(confirmed,[{...suggestion,embeddedIn:"other"}],false).state,"linked");
  assert.equal(pageMatch(game("n",{vndbLookup:"review"}),[],false).action,"page");
  assert.equal(pageMatch(game("n",{accountThreads:["1","2"]}),[],false).state,"review");
  assert.equal(pageMatch(confirmed,[],true).action,"parts");
  const held=pageMatch(game("q"),[observed(),{...suggestion,id:"new"}],false);
  assert.equal(held.copy.id,"new");
  assert.equal(held.state,"review");
  assert.equal(pageMatch(confirmed,[{...suggestion,f95Work:{id:"21"}}],false).state,"linked");
});
test("mixed series belongs to one bucket and opens its unresolved part",()=>{
  const open=game("b"), games=[confirmed,open];
  const family={id:"pair",games,grouped:true};
  const relations=new Map(games.map(m=>[m.id,family]));
  const pages=pageMatches(games,()=>[]);
  const collapsed=familyMatches(pages,relations);
  assert.deepEqual([...collapsed.values()].map(v=>[v.state,v.target.id]),[["review","b"],["review","b"]]);
  assert.deepEqual([...pages.values()].map(v=>v.state),["linked","unlinked"]);
  family.grouped=false;
  assert.deepEqual(familyMatches(pages,relations),pages);
  const suggestionPage=game("b",{identity:{state:"suggestion",id:"31"}});
  family.grouped=true;
  const withEvidence=pageMatches([confirmed,suggestionPage],g=>g.id==="b"?[suggestion]:[]);
  assert.equal(familyMatches(withEvidence,relations).get("a").target.id,"b");
});
test("separate pages sharing an established local work stay in review",()=>{
  const games=[confirmed,{...confirmed,id:"b",accountEntity:"page-b"}];
  const proposed=pageMatches(games,()=>[]);
  assert.deepEqual([...proposed.values()].map(v=>v.state),["review","review"]);
  games[1].accountEntity="page-a";
  assert.deepEqual([...pageMatches(games,()=>[]).values()].map(v=>v.state),["linked","linked"]);
});

test("a saved shortlist does not hide the search cap or the same-title conflict",()=>{
  for (const [flag, message] of [["f95Limited",/limit.*#31/],["f95SameTitle",/Compare developers/]]) {
    const copy={...suggestion,f95Reason:"file_title_match",[flag]:true};
    for (const e of [copy,{...copy,summary:false,f95Candidates:[{id:"31"}]}]) {
      const task=pageMatch(game("a"),[e],false);
      assert.equal(task.state,"review");
      assert.equal(task.action,"thread");
      assert.equal(task.copy,e);
      assert.match(task.reason,message);
    }
  }
});

test("a limited exact result opens that copy without becoming a link or hiding an existing provider", () => {
  const copy=observed({f95Reason:"search_limited",f95Limited:true,
    f95ReviewHit:{id:"56",title:"Morning Train",creator:"West Park"}});
  for (const status of ["review","pending"]) {
    const match=pageMatch(game("a",{f95Lookup:"interrupted",vndbLookup:status}),[copy],false);
    assert.equal(match.state,"review");
    assert.equal(match.action,"thread");
    assert.equal(match.copy,copy);
    assert.match(match.reason,/limited search.*#56/);
    assert.equal(copy.f95Work,undefined);
  }
  assert.equal(pageMatch(confirmed,[copy],false).state,"linked");
  assert.equal(pageMatch(game("a",{accountProviders:["VNDB"]}),[copy],false).state,"linked");
  assert.equal(pageMatch(game("a"),[{...copy,f95ReviewHit:undefined}],false).state,"unlinked");
});

test("a supplemental public listing stays in review without creating a link",()=>{
  const reference={id:"314",title:"Beyond the South Coast",creator:"Bay Studio"};
  const copy=observed({f95Reference:reference,f95Reason:"forum_suggestions"});
  for (const state of ["review","no-match","interrupted"]) {
    const before=pageMatch(game("a",{vndbLookup:"review",f95Lookup:state}),[copy],false);
    assert.equal(before.state,"review");
    assert.equal(before.action,"thread");
    assert.match(before.reason, /#314.*Found by ID/);
    const withDetails=pageMatch(game("a",{vndbLookup:"review",f95Lookup:state}),[
      {...copy,f95Candidates:[{...reference,byId:true}]}],false);
    assert.equal(withDetails.reason,before.reason);
    assert.match(pageMatch(game("a"),[{...copy,f95Limited:true}],false).reason,/#314.*limit/);
    assert.equal(pageMatch(game("a"),[{...copy,available:false}],false).state,"unlinked");
  }
  assert.equal(confirmedThread({thread:reference,reason:"forum_suggestions"}),undefined);
  assert.equal(pageMatch(game("a"),[copy],true).action,"parts");
});
