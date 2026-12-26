// Run from Desktop with node --test tools/f95-review.test.mjs. No network or app instance.
import assert from "node:assert/strict";
import {test} from "node:test";
import {build} from "esbuild";

const compiled = await build({
  entryPoints:["src/f95Review.ts"], bundle:true, format:"esm", write:false,
  plugins:[{name:"local-review", setup(build) {
    build.onResolve({filter:/^\.\/library$/}, () => ({namespace:"fake", path:"action"}));
    build.onLoad({filter:/.*/,namespace:"fake"}, () => ({
      contents:"export const action=(...args)=>globalThis.omniListTestAction(...args)",
    }));
  }}],
});
const review = await import("data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].contents).toString("base64"));
const number = {thread:{id:"314",title:"Internal project",creator:""},fromSearch:false,
  byId:false,listingSource:"local",canLookup:true,canEnrich:false,reviewToken:"offline"};
const external = {thread:{id:"314",title:"The Garden",creator:"Blue Studio"},fromSearch:false,
  byId:true,listingSource:"checker-cache",listedVersion:"2.1",canLookup:false,canEnrich:false,
  reviewToken:"live", expiresAt:Math.floor(Date.now()/1000)+300};

test("preview stays offline and only an explicit check names the number", async t => {
  const calls=[];
  globalThis.omniListTestAction = (op,args) => {
    calls.push({op,...args});
    return args.mode==="preview" ? number : external;
  };
  t.after(()=>{delete globalThis.omniListTestAction});
  const seen=await review.previewThread("one","stamp","https://f95zone.to/threads/314/");
  assert.deepEqual(calls,[{op:"f95_review_thread",mode:"preview",installation:"one",evidence:"stamp",
    reference:"https://f95zone.to/threads/314/"}]);
  const result=await review.lookupThread("one","stamp",seen);
  assert.deepEqual(calls[1],{op:"f95_review_thread",mode:"lookup",installation:"one",evidence:"stamp",
    reference:"314",reviewToken:"offline"});
  assert.match(review.sourceLabel(result),/F95Checker.*2.1/);
  assert.match(review.confirmationEffect(result),/local link/);
  assert.match(review.lookupDisclosure,/Only the F95 thread number/);
  await assert.rejects(review.lookupThread("one","stamp",result));
  assert.equal(calls.length,2);
  globalThis.omniListTestAction=()=>({...external,canEnrich:true});
  assert.match(review.confirmationEffect(await review.lookupThread("one","stamp",seen)),/existing page/);
});

test("saved and searched alternatives cannot issue a public lookup or share approval", async t => {
  t.after(()=>{delete globalThis.omniListTestAction});
  for (const byId of [false,true]) {
    const saved = {thread:external.thread,byId,fromSearch:true,listingSource:byId?"saved-id":"search",
      canEnrich:!byId,canLookup:false,reviewToken:"saved"};
    let calls=0;
    globalThis.omniListTestAction=()=>{calls++;return saved};
    const result=await review.previewThread("one","stamp","314");
    await assert.rejects(review.lookupThread("one","stamp",result));
    assert.equal(calls,1);
    assert.equal(review.sourceLabel(result),byId?"Saved F95 listing by number":"Saved F95 search");
    assert.match(review.confirmationEffect(result),byId?/local link/:/combine a placeholder/);
    assert.equal(review.cluesFor(result.thread,[{...result.thread,byId}]),byId?"Saved F95 listing by number":"");
  }
});

test("a mismatched, expired, uncredited or promoted title check cannot replace a preview",async t=>{
  t.after(()=>{delete globalThis.omniListTestAction});
  for (const change of [
    {thread:{...external.thread,id:"315"}},{thread:{...external.thread,creator:""}},{thread:null},
    {reviewToken:"offline"},{reviewToken:""},{expiresAt:1},{canEnrich:"yes"},{fromSearch:true},
    {listingSource:"search"},{canLookup:true},{byId:false},
  ]) {
    globalThis.omniListTestAction=()=>({...external,...change});
    await assert.rejects(review.lookupThread("one","stamp",number));
  }
  globalThis.omniListTestAction=()=>({...external,listingSource:"saved-id",fromSearch:true,canEnrich:true});
  await assert.rejects(review.previewThread("one","stamp","314"));
  globalThis.omniListTestAction=()=>({...external,listingSource:"saved-id",fromSearch:true,canEnrich:true,expiresAt:undefined});
  assert.match(review.confirmationEffect(await review.previewThread("one","stamp","314")),/fill in the existing page/);
  assert.equal(number.reviewToken,"offline");
});
