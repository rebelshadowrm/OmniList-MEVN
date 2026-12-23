const {test}=require('node:test')
const assert=require('node:assert/strict')
const {randomUUID}=require('node:crypto')
const {api,withSite}=require('./fixtures/recoverySite.cjs')
const {parseReviewFile,suggested,readTarget,linkFor}=require('../../shared/companion/v1/private-review.mjs')
const {parse}=require('../utils/personalReview')
const Item=require('../models/mediaListItem')
const Source=require('../models/entitySource')
const calls=api+'/personal-review'
const links=api+'/reading-links'
const games=api+'/game-interests'
const backup='/api/library-backup'
const target={provider:'F95',externalId:'99102'}
const stamp='2026-12-02T03:04:05.000Z'
const book={key:'a'.repeat(64),title:'The River',credit:'Author A',source:'reading',chapter:'205',
    url:'https://reader.example/story/river/205#verse-2',capturedAt:stamp,
    candidates:[{provider:'KITSU',externalId:'512',title:'River',credit:'Author A',evidence:['alias','creator','cached']}],
    aliases:['River']}
const game={key:'b'.repeat(64),title:'Another Patch',source:'archive',threadId:target.externalId,capturedAt:stamp,
    candidates:[{...target,title:'Another Patch',version:'1.2',evidence:['source']}],version:'1.2'}
const ambiguous={...book,key:'c'.repeat(64),title:'Two Rivers',url:'https://reader.example/two/205#verse-2',
    candidates:[...book.candidates,{provider:'MANGABAKA',externalId:'513',title:'The River',evidence:['competing']}]}
const candidate=record=>({provider:record.candidates[0].provider,externalId:record.candidates[0].externalId})
const approve=(...records)=>({confirmed:true,action:'approve',rows:records.map(record=>({baseRevision:0,record,target:candidate(record)}))})

test('a preview preserves competing evidence and never authorizes group changes for an uncertain edition',()=>{
    const records=[book,game,ambiguous],file={format:'omnilist.private-review',version:1,records}
    assert.throws(()=>parseReviewFile({...file,records:[{...book,url:'https://www.anilist.co/manga/512'}]}))
    assert.equal(linkFor({provider:'ANILIST',externalId:'512'})?.startsWith('https://anilist.co/manga/512'),true)
    assert.deepEqual(parseReviewFile(file),records)
    assert.throws(()=>parseReviewFile({...file,records:[book,book]}))
    for(const url of ['https://127.0.0.1/chapter','https://reader.example/chapter?%74oken=secret',
        'http://home.local/story','https://reader.example/download/1','https://mega.nz/chapter']){
        assert.throws(()=>parseReviewFile({...file,records:[{...book,url}]}))
    }
    assert.equal(suggested(ambiguous),null)
    assert.equal(suggested(book).externalId,'512')
    assert.equal(suggested(game).externalId,'99102')
    assert.deepEqual(readTarget('https://f95zone.to/threads/renamed-v2.2.99102/page-3#post-1','F95'),target)
    assert.equal(readTarget('https://f95zone.to.example/threads/99102/','F95'),null)
    assert.equal(readTarget('https://kitsu.io/manga/512','F95'),null)
    assert.equal(readTarget('https://kitsu.io/manga/512','KITSU').externalId,'512')
    assert.equal(linkFor({provider:'__proto__',externalId:'123'}),null)
    assert.equal(linkFor({provider:'F95',externalId:'0'}),null)
    assert.throws(()=>parse(approve(book,ambiguous)))
    assert.throws(()=>parse(approve({...book,url:'https://reader.example/one?token=secret'})))
    assert.throws(()=>parse(approve({...game,threadId:'117'})))
    assert.throws(()=>parse(approve({...book,credit:'C:\\library\\authors'})))
    assert.throws(()=>parse({...approve(book),confirmed:false}))
})

test('approval is private, creates findable pages, holds conflicts, backs up and reuses choices',()=>
    withSite(async({send,account,restart,calls:network})=>{
        const a=await account('review-origin'),b=await account('review-other')
        await send(calls,a.browser,approve(book),403)
        await send(calls,a.desktop,undefined,403)
        await send(calls,a.website,approve(book,ambiguous),400)
        assert.deepEqual((await send(calls,a.website)).rows,[])
        const key=randomUUID(),group=approve(book,game)
        const result=await send(calls,a.website,group,200,key)
        assert.equal(result.rows.length,2)
        assert.ok(result.rows.every(r=>r.state==='approved'))
        await send(calls,a.website,approve(book),409,key)
        await restart()
        assert.deepEqual(await send(calls,a.website,group,200,key),result)
        assert.deepEqual(await send(calls,a.website,group),result)
        const pages=(await send(games,a.desktop)).rows
        assert.equal(pages.length,1)
        assert.equal(pages[0].title,game.title)
        assert.equal(pages[0].state,'watchlist')
        assert.equal(pages[0].verified,false)
        assert.equal(pages[0].trackingId,null)
        assert.equal(pages[0].hasUpdate,null)
        const placed=(await send(links,a.browser)).rows
        assert.equal(placed[0].url,book.url)
        assert.equal(placed[0].readAt,undefined)
        assert.equal(placed[0].chapter,'205')
        const defer={confirmed:true,action:'defer',rows:[{record:ambiguous,baseRevision:0}]}
        const pending=(await send(calls,a.website,defer)).rows[0]
        assert.equal(pending.state,'deferred')
        assert.equal((await send(links,a.browser)).rows.length,1)
        const manual=approve(ambiguous)
        manual.rows[0].target={provider:'MANGAUPDATES',externalId:'527'}
        await send(calls,a.website,manual,409)
        manual.rows[0].baseRevision=pending.revision
        await send(calls,a.website,manual)
        assert.equal((await send(links,a.browser)).rows.length,2)
        const saved=(await send(calls,a.website)).rows
        assert.equal(saved.find(r=>r.record.key===ambiguous.key).target.externalId,'527')
        assert.equal(await Item.countDocuments(),0)
        assert.equal(await Source.countDocuments(),0)
        assert.deepEqual((await send(calls,b.website)).rows,[])
        assert.deepEqual((await send(games,b.desktop)).rows,[])
        assert.deepEqual((await send(links,b.browser)).rows,[])
        const file=await send(backup,a.website)
        assert.equal(file.library.decisions.length,3)
        const restore={backup:file,confirmed:true,ownerId:b.owner,checksum:file.checksum}
        await send(backup+'/restore',b.website,restore)
        const copy=await send(calls,b.website)
        assert.deepEqual(copy.rows.map(({id,...row})=>row),saved.map(({id,...row})=>row))
        await send(calls,b.website,group)
        assert.equal((await send(games,b.desktop)).rows.length,1)
        assert.deepEqual(network,[])
    }))
