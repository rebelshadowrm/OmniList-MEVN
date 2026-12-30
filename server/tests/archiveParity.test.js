const {test} = require('node:test')
const assert = require('node:assert/strict')
const https = require('node:https')
const {EventEmitter} = require('node:events')
const {withSite} = require('./fixtures/recoverySite.cjs')
const {Page,Artwork} = require('../models/pageArchive')
const Entity = require('../models/catalogEntity')
const {Reference} = require('../models/companion')
const {canonicalEntityRef} = require('../utils/entityRef')
const pages = require('../services/pageArchive')

test('a verified detail survives a restart between binding and artwork capture',t=>withSite(async()=>{
    const ref = canonicalEntityRef({provider:'ANILIST',domain:'MANGA',externalId:'15426'})
    const work = await Entity.create({kind:'MANGA',title:'Edition'})
    await Reference.create({...ref,owner:null,mediaId:work._id})
    const poster='https://s4.anilist.co/poster.png'
    const hash='a'.repeat(64)
    await Artwork.create({_id:hash,source:poster,bytes:Buffer.from('fixture'),mime:'image/png',general:true})
    const calls=t.mock.method(https,'request',(_url,_options,callback)=>{
        const request=new EventEmitter()
        request.write=()=>{}
        request.end=()=>{
            const response=Object.assign(new EventEmitter(),{statusCode:200})
            callback(response)
            response.emit('data',JSON.stringify({data:{Media:{
                id:15426,title:{english:'Edition',romaji:'Title'},coverImage:{large:poster+'?token=private'},
                description:'Verified story',chapters:42,volumes:6,genres:['Drama'],status:'FINISHED',
                staff:{edges:[{node:{id:75,name:{userPreferred:'Creator'}},role:'Art'}]},
                characters:{edges:[{node:{id:56,name:{userPreferred:'Character'}},role:'MAIN'}]},
            }}}))
            response.emit('end')
        }
        return request
    })
    const preview = await pages.lookup(ref)
    assert.equal(await Page.countDocuments(),0)
    preview.description = 'Outside change'
    await pages.queue(ref,work._id)
    const pending=await Page.findById(ref.key).lean()
    assert.equal(pending.detail.description,'Verified story')
    assert.equal(pending.detail.coverImage.large,poster)
    assert.equal(pending.savedAt,undefined)
    // Skip onSave entirely. The leased worker has only the database record.
    await pages.repairNext()
    const page=await Page.findById(ref.key).lean()
    assert.ok(page.savedAt)
    assert.equal(page.nextAttempt,null)
    assert.equal(page.detail.coverImage.large,'/api/catalog/artwork/'+hash)
    assert.equal(page.detail.staff.edges[0].node.profilePath,'/person/anilist/75')
    assert.equal(page.detail.characters.edges[0].node.profilePath,'/character/anilist/56')
    assert.equal(page.detail.progressTotal,42)
    assert.equal(calls.mock.callCount(),1)
    const old=new Date(0)
    await Page.updateOne({_id:ref.key},{$set:{savedAt:old}})
    await pages.queue(ref,work._id)
    assert.equal((await Page.findById(ref.key)).nextAttempt,null)
    await Page.updateOne({_id:ref.key},{$set:{'detail.description':'<p>No synopsis available yet.</p>'}})
    await pages.queue(ref,work._id)
    const retry=await Page.findById(ref.key).lean()
    assert.equal(retry.enrich,true)
    assert.ok(retry.nextAttempt)
    await pages.queue(ref,work._id)
    assert.deepEqual((await Page.findById(ref.key)).nextAttempt,retry.nextAttempt)
    await pages.repairNext()
    assert.equal((await Page.findById(ref.key)).detail.description,'Verified story')
    assert.equal(calls.mock.callCount(),2)
}))

test('partial responses retain translated titles, usable synopsis, counts and cast',()=>{
    const saved={title:{english:'Translated',userPreferred:'Translated',romaji:'Title'},
        description:'Synopsis',chapters:21,volumes:3,characters:{edges:[{node:{id:61},role:'MAIN'}]}}
    const partial={title:{romaji:'Title',userPreferred:'Title'},description:'<p>No synopsis available.</p>',
        chapters:0,volumes:0,characters:{edges:[]},popularity:21}
    assert.deepEqual(pages.mergeGood(saved,partial),{...saved,popularity:21})
})

test('a stale MangaUpdates poster renews via the attached ID on the third retry',t=>withSite(async()=>{
    const ref=canonicalEntityRef({provider:'MANGAUPDATES',domain:'MANGA',externalId:'1234567'})
    const work=await Entity.create({kind:'MANGA',title:'Edition'})
    await Reference.create({...ref,owner:null,mediaId:work._id})
    const old='https://cdn.mangaupdates.com/image/old.jpg',newUrl='https://cdn.mangaupdates.com/image/new.jpg'
    await Page.create({_id:ref.key,mediaId:work._id,reference:ref,savedAt:new Date(),nextAttempt:new Date(0),
        attempts:3,detail:{title:{english:'Edition'},coverImage:{large:old},description:'Saved'},
        artwork:[{source:old,path:null}]})
    t.mock.method(require('../services/readingPage'),'load',async value=>{
        assert.equal(value.key,ref.key)
        return {id:ref.externalId,source:ref.provider,mediaType:'MANGA',title:{english:'Edition'},coverImage:{large:newUrl}}
    })
    const bytes=await require('sharp')({create:{width:8,height:8,channels:3,background:'white'}}).jpeg().toBuffer()
    t.mock.method(global,'fetch',async url=>{
        assert.equal(url,newUrl)
        return new Response(bytes,{headers:{'content-type':'image/jpeg'}})
    })
    await pages.repairNext()
    const result=await Page.findById(ref.key).lean()
    assert.match(result.detail.coverImage.large,/^\/api\/catalog\/artwork\//)
    assert.equal(result.detail.description,'Saved')
    assert.equal(result.nextAttempt,null)
    assert.equal(result.artwork[0].source,newUrl)
}))
