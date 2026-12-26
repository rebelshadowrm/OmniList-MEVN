import assert from 'node:assert/strict';
import test from 'node:test';
import {checkPrivateAliases,extractPrivateAliases,privateAliasCache,privateAliasSources,readPrivateAliasPage,rememberPrivateAliasMetadata} from '../extension/core/private-aliases.js';

const reader = 'https://mangak.io';
const thunder = 'https://en-thunderscans.com';
function entry(origin = reader, slug = 'paper-moon') {
  const url = origin === thunder ? origin+'/comics/'+slug+'/chapter-6' : origin+'/'+slug+'/chapter-6';
  const host = new URL(origin).hostname;
  return {kind:'reading',title:'Paper Moon',references:[{url}],identities:['reading:'+host+':'+slug]};
}
function savedRule(origin = reader, owner='private-a') {
  const prefix = origin === thunder ? '/comics' : '';
  return {rules:[{kind:'reading',host:new URL(origin).hostname,origin,owner,path:'^'+prefix+'/([^/]+)(?:/([^/]+))?/?$'}]};
}
const source = (origin = reader) => privateAliasSources(entry(origin),savedRule(origin),'private-a')[0];
const html = (slug = 'paper-moon',names = ['Paper Moon','Paper Moons','Paper, Moon','종이달','paper moons','javascript://injected']) =>
  '<script type="application/json" id="__NEXT_DATA__">'+JSON.stringify({query:{slug},props:{pageProps:{initialManga:{altNames:names.map(name=>({name}))}}}})+'</script>';
const response = contents => new Response(contents,{headers:{'Content-Type':'text/html; charset=utf-8'}});

test('Private alias probe requires an exact saved source and its durable identity', () => {
  assert.equal(source().url,reader+'/paper-moon');
  assert.equal(source(thunder).url,thunder+'/comics/paper-moon/');
  assert.deepEqual(privateAliasSources(entry(),savedRule(),'private-b'),[]);
  assert.deepEqual(privateAliasSources(entry(),{},'private-a'),[]);
  assert.deepEqual(privateAliasSources({...entry(),account:{mediaId:'existing'}},savedRule(),'private-a'),[]);
  assert.deepEqual(privateAliasSources({...entry(), identities:['reading:mangak.io:other']},savedRule(),'private-a'),[]);
  assert.deepEqual(privateAliasSources({...entry(), references:[{url:reader+':444/paper-moon'}]},savedRule(),'private-a'),[]);
  const withPrivateParts = {...entry(),references:[{url:reader+'/paper-moon/chapter-6?hidden=bookmark#note'}]};
  assert.equal(privateAliasSources(withPrivateParts,savedRule(),'private-a')[0].url,reader+'/paper-moon');
  const legacy = {...entry(),references:[{url:'https://mangabuddy.com/paper-moon/chapter-6'}]};
  assert.deepEqual(privateAliasSources(legacy,savedRule(),'private-a'),[]);
  const configured = savedRule();
  configured.rules[0].alias = {origin:'https://mangabuddy.com',path:'^/([^/]+)(?:/([^/]+))?$'};
  assert.deepEqual(privateAliasSources(legacy,configured,'private-a'),[{...source(),mapped:true}]);
  assert.deepEqual(privateAliasSources(legacy,configured,'private-b'),[]);
  assert.deepEqual(privateAliasSources({...legacy,identities:['reading:mangabuddy.com:paper-moon']},configured,'private-a'),[]);
});

test('MangaK exact slug and Thunder title check reject unrelated metadata', () => {
  assert.deepEqual(extractPrivateAliases(html(),source(),'Paper Moon'),{status:'aliases',aliases:['Paper Moons','종이달']});
  assert.deepEqual(extractPrivateAliases(html('other'),source(),'Paper Moon'),{status:'identity-mismatch',aliases:[]});
  const sample='<h1 class="entry-title" itemprop="name">Paper Moon</h1><div class="alternative">Paper Moon | 달 | 标题，逗号 | A &amp; B</div>';
  assert.deepEqual(extractPrivateAliases(sample,source(thunder),'Paper Moon'),{status:'aliases',aliases:['달','标题，逗号','A & B']});
  assert.equal(extractPrivateAliases(sample.replace('Paper Moon','Different Series'),source(thunder),'Paper Moon').status,'identity-mismatch');
  assert.equal(extractPrivateAliases(sample.replace('class="alternative"','class="other"'),source(thunder),'Paper Moon').status,'alias-absent');
  assert.equal(extractPrivateAliases(sample+sample,source(thunder),'Paper Moon').status,'metadata-unavailable');
});

test('MangaK capture retains source evidence past the current transport caps',()=>{
  const record={slug:'paper-moon',name:'Paper Moon',
    altNames:Array.from({length:62},(_,index)=>({name:'Edition label '+index})),
    authors:Array.from({length:13},(_,index)=>({name:'Author '+index})),
    artists:[{name:'Artist'}]};
  const page='<script id="__NEXT_DATA__">'+JSON.stringify({query:{slug:record.slug},
    props:{pageProps:{initialManga:record}}})+'</script>';
  const result=extractPrivateAliases(page,source(),'Paper Moon');
  assert.equal(result.aliases.length,62);
  assert.equal(result.metadata.authors.length,13);
  assert.deepEqual(result.metadata.artists,['Artist']);
});

test('Network probe checks only a canonical landing without credentials, referrer or redirects; bounded HTML',async () => {
  const fetcher = async (url,options) => {
    assert.equal(url,reader+'/paper-moon');
    assert.equal(options.credentials,'omit');
    assert.equal(options.redirect,'error');
    assert.equal(options.referrerPolicy,'no-referrer');
    assert.ok(options.signal instanceof AbortSignal);
    return response(html());
  };
  assert.equal((await readPrivateAliasPage(source(),'Paper Moon',fetcher)).status,'aliases');
  assert.equal((await readPrivateAliasPage(source(),'Paper Moon',async () => response('x'.repeat(400000)))).status,'too-large');
});

test('Permission gate, owner cache isolation, and cooldown on a denied domain',async () => {
  let requests=0;
  const ok=async () => {requests++;return response(html());};
  const go=async (owner,fetcher=ok,grant=async()=>true,now=2000) => checkPrivateAliases(source(),'Paper Moon',owner,{fetcher,grant,now});
  assert.equal((await go('owner-a',ok,async()=>false)).status,'permission-needed');
  assert.equal(requests,0);
  assert.equal((await go('owner-a')).status,'aliases');
  assert.equal((await go('owner-a')).cached,true);
  assert.equal((await go('owner-b')).cached,undefined);
  assert.equal((await go('owner-a',ok,async()=>false)).status,'permission-needed');
  assert.equal(requests,2);
  assert.equal((await go('owner-c',async () => new Response('',{status:429}))).status,'blocked');
  assert.equal((await go('owner-d')).status,'blocked');
  assert.equal(requests,2);
});

test('Batch metadata reuse is exact, bounded, and expires from the original capture',async()=>{
  const now=Date.now(), owner='batch-fixture', title='Fixture title';
  const results=Array.from({length:65},(_,i)=>{
    const slug='cache-fixture-'+i;
    const source={origin:reader,kind:'mangak',slug,url:reader+'/'+slug};
    const usable=html(slug).replace('"altNames"','"name":"Fixture title","altNames"');
    return {source,title,result:extractPrivateAliases(usable,source,title),time:now};
  });
  await rememberPrivateAliasMetadata(owner,results);
  const latest=results.at(-1);
  assert.ok(latest.result.metadata);
  assert.deepEqual(privateAliasCache(owner,latest.source,title,now),latest.result);
  assert.equal(privateAliasCache(owner,results[0].source,title,now),null);
  assert.equal(privateAliasCache('other-owner',latest.source,title,now),null);
  assert.equal(privateAliasCache(owner,latest.source,'Changed source title',now),null);
  await rememberPrivateAliasMetadata(owner,[latest]);
  assert.deepEqual(privateAliasCache(owner,latest.source,title,now+30*60_000-1),latest.result);
  assert.equal(privateAliasCache(owner,latest.source,title,now+30*60_000),null);
});
