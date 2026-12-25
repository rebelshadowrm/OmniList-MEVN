const test = require('node:test')
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {setTimeout:delay} = require('node:timers/promises')
const mongoose = require('mongoose')
const {MongoMemoryServer} = require('mongodb-memory-server-core')
const sharp = require('sharp')
const {Artwork} = require('../models/pageArchive')
const {Source,repairGameImage,snapshotPatch} = require('../services/gameCatalog')
const {archiveGamePreviews,prefix,own} = require('../services/pageArtwork')
const {sourceIdentity} = require('../utils/gameInput')

const picture = value => sharp({create:{width:16,height:12,channels:3,
    background:{r:20,g:value,b:50}}}).png().toBuffer()
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const response = data => new Response(data,{status:200,headers:{'Content-Type':'image/png'}})
const address = n => 'https://preview.f95zone.to/fixture-'+n+'.png'
const preview = (n,image=address(n))=>{
    const ref = sourceIdentity('F95',String(80000+n))
    return {resolution:'identified',result:{externalId:ref.externalId,metadata:{
        title:'Example '+n,description:'From the fixture',threadId:ref.externalId,threadUrl:ref.url,image,
    }}}
}
const rows = (start,count) => new Map(Array.from({length:count},(_,index)=>[start+index,preview(start+index)]))

test('imports share one bounded artwork pass and retain independently retryable sources',async t=>{
    const mongo = await MongoMemoryServer.create()
    const previous = global.fetch
    t.after(async()=>{
        global.fetch = previous
        await mongoose.disconnect()
        await mongo.stop()
    })
    await mongoose.connect(mongo.getUri())
    await Promise.all([Artwork.init(),Source.init()])
    const older = await picture(1), newer = await picture(2)
    for (const [index,bytes] of [older,newer].entries()) {
        await Artwork.create({_id:hash(bytes),bytes,source:address('saved'),storedAt:new Date(1+index),mime:'image/png'})
    }
    await t.test('100 rows reuse stored paths and deduplicate sanitized URLs with limited parallelism',async()=>{
        const previews = rows(10,100)
        previews.set(10,preview(10,address('saved')+'?signature=private'))
        previews.set(11,preview(11,prefix+hash(older)))
        previews.set(12,preview(12,'https://example.test/file.png'))
        previews.set(13,preview(13,address(14)+'?signature=private'))
        previews.set(15,{resolution:'retryable',reason:'provider-budget'})
        const calls = [], operations = []
        let active = 0, peak = 0
        global.fetch = async (url,options)=>{
            calls.push({url,options})
            peak = Math.max(peak,++active)
            try {
                await delay(12)
                return response(await picture(Number(url.match(/(\d+)\.png$/)[1])))
            } finally { active-- }
        }
        let output
        mongoose.set('debug',(collection,operation)=>{
            if (collection === Artwork.collection.name) operations.push(operation)
        })
        try { output = await archiveGamePreviews(previews) }
        finally { mongoose.set('debug',false) }
        assert.equal(operations.filter(op=>op==='aggregate').length,1)
        assert.equal(operations.includes('findOne'),false)
        assert.equal(peak,2)
        assert.equal(calls.length,8)
        assert.equal(new Set(calls.map(call=>call.url)).size,8)
        assert.ok(calls.every(({url,options})=>url.startsWith('https://preview.f95zone.to/fixture-') &&
            !url.includes('?') && options.credentials==='omit' && options.redirect==='error'))
        assert.equal(output.size,100)
        assert.equal(output.get(10).result.metadata.image,prefix+hash(newer))
        assert.equal(output.get(11).result.metadata.image,prefix+hash(older))
        assert.equal(output.get(12).result.metadata.image,'')
        assert.equal(output.get(13).result.metadata.image,output.get(14).result.metadata.image)
        assert.match(output.get(13).result.metadata.image,own)
        assert.deepEqual(output.get(15),previews.get(15))
        assert.equal(output.get(109).result.metadata.image,address(109))
        assert.equal(output.get(109).result.metadata.imageUnavailable,true)
        assert.doesNotMatch(JSON.stringify([...output]),/signature|example\.test/)
        assert.match(previews.get(13).result.metadata.image,/signature/)
    })
    await t.test('stalled requests share a deadline and never erase a retained original',async()=>{
        const requests = []
        global.fetch = (url,{signal})=>new Promise((resolve,reject)=>{
            requests.push({url,signal})
            signal.addEventListener('abort',()=>reject(Error('controlled cancellation')),{once:true})
        })
        const start = performance.now()
        const output = await archiveGamePreviews(rows(120,30),{timeoutMs:120})
        assert.ok(performance.now()-start < 1500)
        assert.equal(requests.length,2)
        assert.ok(requests.every(row=>row.signal.aborted))
        const current = output.get(120).result
        assert.equal(current.metadata.imageUnavailable,true)
        assert.equal(current.imageSource,address(120))
        const identity = sourceIdentity('F95',current.externalId)
        const retained = snapshotPatch(current,{image:prefix+hash(older)},identity)
        assert.equal(retained.metadata.image,prefix+hash(older))
        assert.equal(retained.metadata.imageUnavailable,false)
        const source = await Source.create({...identity,entityId:new mongoose.Types.ObjectId(),
            ...snapshotPatch(current,undefined,identity)})
        let repairs = 0
        const data = await picture(160)
        global.fetch = async ()=>{ repairs++; await delay(10); return response(data) }
        await Promise.all(Array.from({length:5},()=>repairGameImage(source)))
        assert.equal(repairs,1)
        const ready = await Source.findById(source._id).select('+artworkRetryAt').lean()
        assert.equal(ready.metadata.image,prefix+hash(data))
        assert.equal(ready.metadata.imageUnavailable,false)
        assert.equal(ready.artworkRetryAt,undefined)
        const art = await Artwork.findById(hash(data)).select('+bytes +thumbnail')
        assert.deepEqual(Buffer.from(art.bytes),data)
        assert.ok(art.thumbnail.length>0)
    })
    await t.test('cover repairs require an unchanged verified identity and current lease',async()=>{
        const data=await picture(194)
        let requests=0
        const replacementLease=new Date(Date.now()+7200000)
        for (const [index,change] of [{'metadata.threadId':'99998'},{artworkRetryAt:replacementLease}].entries()) {
            const raw=preview(200+index).result
            const ref=sourceIdentity('F95',raw.externalId)
            const source=await Source.create({...ref,entityId:new mongoose.Types.ObjectId(),
                ...snapshotPatch(raw,undefined,ref)})
            const read=()=>Source.findById(source._id).select('+artworkRetryAt').lean()
            global.fetch=async()=>{
                requests++
                await Source.updateOne({_id:source._id},{$set:change})
                return response(data)
            }
            const stale=source.toObject()
            stale.metadata.threadId='99999'
            await repairGameImage(stale)
            assert.equal(requests,index)
            assert.equal((await read()).artworkRetryAt,undefined)
            await repairGameImage(source)
            const after=await read()
            assert.equal(requests,index+1)
            assert.equal(after.metadata.image,raw.metadata.image)
            assert.equal(source.metadata.image,raw.metadata.image)
            if (change.artworkRetryAt) assert.equal(+after.artworkRetryAt,+replacementLease)
            else assert.equal(after.metadata.threadId,change['metadata.threadId'])
        }
    })
    await t.test('external cancellation ends a stalled pass and preserves the retry lease',async()=>{
        const controller = new AbortController()
        let attempts = 0
        global.fetch = (url,{signal})=>new Promise((resolve,reject)=>{
            attempts++
            signal.addEventListener('abort',()=>reject(Error('cancelled')),{once:true})
            if (attempts===2) controller.abort()
        })
        const output = await archiveGamePreviews(rows(160,10),{signal:controller.signal})
        assert.equal(attempts,2)
        await archiveGamePreviews(rows(160,10),{signal:controller.signal})
        assert.equal(attempts,2)
        const result = output.get(160).result
        const ref = sourceIdentity('F95',result.externalId)
        const record = await Source.create({...ref,entityId:new mongoose.Types.ObjectId(),
            ...snapshotPatch(result,undefined,ref)})
        global.fetch = async ()=>{ attempts++; throw Error('controlled outage') }
        await repairGameImage(record)
        await repairGameImage(record)
        assert.equal(attempts,3)
        const pending = await Source.findById(record._id).select('+artworkRetryAt').lean()
        assert.equal(pending.metadata.image,address(160))
        assert.ok(+pending.artworkRetryAt>Date.now())
    })
})
