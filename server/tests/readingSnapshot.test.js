const {test}=require('node:test')
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {mkdtemp,rm,writeFile}=require('node:fs/promises')
const {tmpdir}=require('node:os')
const {join}=require('node:path')
const {zstdCompressSync}=require('node:zlib')
const {build}=require('../scripts/indexReadingCatalog.cjs')
const Snapshot=require('../providers/readingSnapshot')
const Providers=require('../services/readingBatchProviders')
const Connector=require('../providers/readingCatalog')
const Cooldown=require('../models/readingProviderCooldown')
const Resolution=require('../services/readingResolution')

test('read-only third catalog follows failed searches, respects exact matches, conflicts, pins and cooldowns',async t=>{
    const dir=await mkdtemp(join(tmpdir(),'reading-snapshot-'))
    const source=join(dir,'catalog.zst'),file=join(dir,'index.sqlite')
    const work=(id,title,other={})=>({id,title,canonical_url:'https://mangabaka.org/manga/'+id+'/title',
        state:'active',type:'manga',...other})
    const bytes=zstdCompressSync(Buffer.from([
        work(1,'River Code',{native_title:'川の暗号',authors:['Studio One'],total_chapters:1}),
        work(2,'River Code',{tags:['One-Shot']}),work(3,'River Code',{type:'novel'}),
        work(4,'River Code',{state:'merged'}),work(5,'River Code',{canonical_url:'https://other.example/manga/5/test'}),
        work(6,'unknown title (please report to the catalog)',{titles:[{title:'River Code'}]}),
        work(7,'Summer Night'),work(8,'Summer Night'),
    ].map(x=>JSON.stringify(x)).join('\n')))
    const pin=createHash('sha256').update(bytes).digest('hex')
    t.after(async()=>{Snapshot.close();await rm(dir,{recursive:true,force:true})})
    await writeFile(source,bytes)
    await assert.rejects(build(source,file,'0'.repeat(64)),/Unverified/)
    await build(source,file,pin)
    const env={OMNILIST_MANGABAKA_INDEX:file,OMNILIST_MANGABAKA_SHA256:pin,
        OMNILIST_READING_BATCH_ANILIST_AUTHORIZED:'0',OMNILIST_READING_BATCH_MANGAUPDATES_DETAILS:'0',
        OMNILIST_READING_BATCH_PROVIDERS:'KITSU,MANGAUPDATES,MANGABAKA'}
    for(const [key,value] of Object.entries(env)){
        const old=process.env[key]
        process.env[key]=value
        t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old})
    }
    const calls=[]
    const local=Snapshot.lookup
    t.mock.method(Snapshot,'lookup',title=>{calls.push(['local',title]);return local(title)})
    t.mock.method(Cooldown,'findOne',()=>({lean:async()=>null}))
    t.mock.method(Connector,'lookupReadingProviders',async({providers:[provider],title})=>{
        calls.push([provider,title])
        const isEarly=title==='Primary'||(title==='Second'&&provider==='MANGAUPDATES')
        const state=isEarly?'candidates':title==='Wait'?'cooldown':title==='Missing'?'unmatched':'incomplete'
        const url=provider==='KITSU'?'https://kitsu.io/manga/11':'https://api.mangaupdates.com/v1/series/11'
        return {state,retryAfter:17,candidates:isEarly?[{provider,title,kind:'MANHWA',externalId:'11',attribution:{url}}]:[],
            providers:[{state,provider}]}
    })
    const find=async (title,aliases=[])=>{
        calls.length=0
        const terms={title,aliases,creators:[],rankMetadata:true,includeAllChoices:true}
        return Providers.fallback(terms,Resolution.termsFor(terms),{connectorIdentity:Resolution.connectorIdentity,
            compare:Resolution.compareCatalog,findExisting:async()=>[]})
    }
    assert.equal((await find('Primary')).item.provider,'KITSU')
    assert.equal(calls.length,1)
    assert.equal((await find('Second')).item.provider,'MANGAUPDATES')
    assert.equal(calls.length,2)
    assert.equal((await find('Wait')).state,'deferred')
    assert.equal(calls.length,1)
    const result=await find('River Cipher',['川の暗号'])
    assert.equal(result.item.provider,'MANGABAKA')
    assert.equal(result.item.externalId,'1')
    assert.deepEqual(calls.map(x=>x[0]),['KITSU','KITSU','MANGAUPDATES','MANGAUPDATES','local','local'])
    assert.equal((await find('River Code')).item.externalId,'1')
    assert.equal((await find('Summer Night')).items.length,2)
    assert.equal((await find('River Code II')).reason,'incomplete')
    assert.equal((await find('Missing')).reason,'no-catalog-match')
    // A complete local title can nominate an otherwise buried public result for
    // inspection. The remote record must still independently match the reader.
    process.env.OMNILIST_READING_BATCH_MANGAUPDATES_DETAILS='1'
    process.env.OMNILIST_READING_BATCH_PROVIDERS='MANGAUPDATES,MANGABAKA'
    const row=(id,title)=>({provider:'MANGAUPDATES',externalId:String(id),kind:'MANGA',title,
        attribution:{url:'https://api.mangaupdates.com/v1/series/'+id}})
    const rows=[row(11,'Unrelated'),row(12,'Sea'),row(13,'Cloud'),row(14,'River Code'),row(15,'Rock')]
    const inspected=[]
    Connector.lookupReadingProviders.mock.mockImplementation(async()=>({state:'incomplete',candidates:rows}))
    let associated='Other Work'
    t.mock.method(Connector,'readReadingProviderRecord',async({externalId})=>{
        inspected.push(externalId)
        return {state:'candidate',candidate:{...row(externalId,'River Code'),aliases:[associated]}}
    })
    const other=local('River Code').candidates[0].aliases[0]
    assert.equal((await find(other)).item.provider,'MANGABAKA')
    assert.deepEqual(inspected,['14'])
    associated=other
    assert.equal((await find(other)).item.provider,'MANGAUPDATES')
    assert.deepEqual(inspected,['14','14'])
    assert.equal((await find('Summer Night')).items.length,2)
    assert.equal(inspected.length,2)
    process.env.OMNILIST_MANGABAKA_SHA256='f'.repeat(64)
    assert.equal((await find('Missing')).reason,'incomplete')
})
