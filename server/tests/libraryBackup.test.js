const {test} = require('node:test')
const assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto')
const {withSite,api,batches} = require('./fixtures/recoverySite.cjs')
const {accountSave} = require('../../shared/companion/v1/fixtures/saved-work-v1.synthetic.json')
const {seal,summary,validate} = require('../utils/libraryBackup')
const {Receipt,ReadingObservation} = require('../models/companion')
const {Observation} = require('../models/discovery')
const Item = require('../models/mediaListItem')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const path = '/api/library-backup'
const date = '2026-01-12T12:00:00.000Z'

async function seed(a,send) {
    const batch = structuredClone(accountSave.readingBatch)
    const stage = await send(batches,a.browser,batch,202)
    const [saved] = (await send(batches + '/' + stage.batchId + '/process',a.browser,{})).outcomes
    const game = structuredClone(accountSave.gameImport)
    Object.assign(game.rows[0].patch,{rating:6,following:true,notes:'Fixture note\nsecond line',visibility:'private',
        lastSavedVersion:{value:'0.95'},progress:24,progressUnit:'percent'})
    const {outcome} = (await send(api+'/imports',a.desktop,game)).results[0]
    const play = outcome.saved
    await send(api+'/mutations',a.website,{type:'collection',baseRevision:0,
        patch:{name:'Next up',mediaIds:[saved.saved.mediaId,play.mediaId]}})
    const row = await Item.findOne({user:a.owner,_id:saved.trackingId}).select('+companion').lean()
    await Item.updateOne({_id:row._id},{$set:{rating:0,notes:'Earlier place',personalTags:['weekend'],
        'companion.monitoring':{releases:true,versions:false},'companion.following':true,
        'companion.resumeSourceKey':saved.sourceKey,updatedAt:new Date(date)}})
    const content = {format:'omnilist.game-discovery',version:1,exportedAt:date,records:['99101','99102'].map(externalId=>({
        title:'Same title',id:randomUUID(),aliases:['Fixture'],discoveredAt:date,sources:[{provider:'F95',externalId}]}))}
    const interests = await send(api+'/game-interests',a.browser,{confirmed:true,archiveById:false,content})
    const item = interests.rows[1]
    await send('/api/discovery/'+item.id,a.website,{action:'state',state:'ignored',revision:item.revision},200,randomUUID(),'PATCH')
    const draft = await send('/api/discovery/preview',a.website,{content:[{path:'X:\\Fixture\\Only',title:'Synthetic install',
        versions:{owned:'0.9'},password:'fixture-only-must-not-export',personalTier:'D'}]})
    await send('/api/discovery/imports/'+draft.id+'/apply',a.website,{})
    return {reading:saved,game:play}
}

test('owner backup, preview, copy into empty account and fresh read preserve decisions without providers',()=>
    withSite(async ({account,send,restart,calls})=>{
        const a = await account('backup-source'),b = await account('backup-target')
        await send(path,null,undefined,401)
        await send(path+'/download',null,undefined,403)
        await send(path+'/download',a.desktop,undefined,403)
        await send(path,a.browser,undefined,403)
        await send(path+'/preview',a.desktop,{},403)
        const seedResult = await seed(a,send)
        const providersBefore = calls.length
        await restart('')
        const backup = await send(path,await a.login())
        const source = validate(backup)
        const serialized = JSON.stringify(backup)
        assert.ok(!serialized.includes(a.owner))
        assert.doesNotMatch(serialized,/fixture-only-must-not-export|password|X:\\|secret|deviceSession|Bearer /i)
        assert.equal(source.items.length,2)
        assert.equal(source.history.length,1)
        assert.equal(source.claims.length,1)
        assert.equal(source.sources.length,1)
        assert.equal(source.observations.length,3)
        assert.equal(source.discoveries.length,3)
        assert.equal(source.collections.length,1)
        assert.equal(source.items.find(item=>item.id===seedResult.reading.trackingId).personal.rating,0)
        const review = await send(path+'/preview',b.website,{backup})
        assert.equal(review.ownerId,b.owner)
        assert.equal(review.state,'ready')
        assert.deepEqual(review.counts,summary(source))
        assert.equal((await send(path+'/preview',a.website,{backup})).state,'conflict')
        assert.equal(await Item.countDocuments({user:b.owner}),0)
        const body = {backup,checksum:review.checksum,confirmed:true,ownerId:review.ownerId}
        await send(path+'/restore',a.website,body,400)
        await send(path+'/restore',a.website,{...body,ownerId:a.owner},409)
        await send(path+'/restore',b.browser,body,403)
        await send(path+'/restore',b.website,{...body,confirmed:false},400)
        await send(path+'/restore',b.website,{...body,checksum:'000'},400)
        const corrupt = structuredClone(backup)
        corrupt.library.items[0].personal.rating=8
        await send(path+'/preview',b.website,{backup:corrupt},400)
        for (const mutate of [
            data=>data.sources[0].capture.resumeUrl='file:///secret',
            data=>data.sources[0].capture.pattern='(unsafe)+',
            data=>data.sources[0].capture.series='different-series',
            data=>data.discoveries.find(row=>row.threadId).threadId='99999',
            data=>data.observations[0].resumeUrl='https://example.test/unsupported',
            data=>data.items[0].personal.$set={status:'completed'},
            data=>data.history[0].event.credential='fixture',
            data=>data.history.push(data.history[0]),
            data=>data.discoveries[0].personal.password='fixture',
            data=>data.collections[0].mediaIds.push('bad'),
            data=>data.items[0].personal.notes='token=example',
            data=>data.items[0].personal.notes='https://example.test/?auth=example',
        ]) {
            const data = structuredClone(source)
            mutate(data)
            const bad = seal(data)
            await send(path+'/restore',b.website,{...body,backup:bad,checksum:bad.checksum},400)
        }
        assert.equal(await Item.countDocuments({user:b.owner}),0)
        const changed = structuredClone(source)
        changed.works[0].kind='ANIME'
        const bad = seal(changed)
        await send(path+'/preview',b.website,{backup:bad},400)
        const result = await send(path+'/restore',b.website,body)
        assert.equal(result.state,'restored')
        await restart('')
        const fresh = await b.login()
        for (const route of ['preview','restore']) {
            assert.equal((await send(path+'/'+route,fresh,route==='preview'?{backup}:body)).state,'already-restored')
        }
        const other = (await send(path,fresh)).library
        assert.deepEqual(summary(other),summary(source))
        const ids = new Map(other.items.map(item=>[item.id,source.items.find(x=>x.workId===item.workId).id]))
        for (const key of ['items','history','claims','sources']) {
            for (const row of other[key]) {
                const field=key==='items'?'id':'trackingId'
                row[field]=ids.get(row[field])
            }
        }
        assert.deepEqual(other,source)
        assert.equal(await Item.countDocuments({user:b.owner}),2)
        assert.equal(await Observation.countDocuments({user:b.owner}),3)
        assert.equal(await ReadingObservation.countDocuments({owner:b.owner}),3)
        const receipts = await Receipt.find({owner:b.owner}).lean()
        assert.equal(receipts.length,1)
        assert.doesNotMatch(JSON.stringify(receipts),/mangak|Same title|Earlier place/)
        const restoredGame = await Item.findOne({user:b.owner,mediaType:'GAME'}).lean()
        const history = await send(api+'/tracking/'+restoredGame._id+'/history',b.desktop)
        assert.deepEqual(history.events,source.history.map(h=>h.event))
        const restoredReading = await Item.findOne({user:b.owner,mediaType:'MANGA'}).lean()
        const events = await send(api+'/reading-inventory/'+restoredReading._id+'/sources/'+source.sources[0].sourceKey+'/observations',b.browser)
        assert.equal(events.observations.length,3)
        assert.equal(calls.length,providersBefore)
        const privateWorks = await Entity.countDocuments({provisionalOwner:b.owner})
        assert.equal(privateWorks,review.privateWorks)
    }))

test('fresh database keeps versions, claim IDs, collections and play history without trusting foreign catalog IDs',async ()=>{
    let backup
    await withSite(async ({account,send})=>{
        const a=await account('portable-one')
        const {game}=await seed(a,send)
        const aliases=Array.from({length:43},(_,i)=>({title:'Name '+i,language:'und'}))
        await Entity.updateOne({_id:game.mediaId},{$set:{aliases}})
        const source=await Source.create({entityId:game.mediaId,source:'F95',externalId:'99101',
            url:'https://f95zone.to/threads/99101/',metadata:{title:'Synthetic Game'},lastSuccessAt:new Date(date)})
        await Item.updateOne({_id:game.trackingId},{$set:{'installedVersion.sourceRecordId':source._id,
            'companion.gameLinks.99101':['https://f95zone.to/threads/99101/page-2']}})
        backup=await send(path,a.website)
        const entry=backup.library.items.find(row=>row.id===game.trackingId)
        assert.deepEqual(backup.library.works.find(work=>work.kind==='GAME').aliases,aliases)
        assert.equal(entry.personal.installedVersion.sourceRecordId,String(source._id))
    })
    await withSite(async ({account,send,calls,restart})=>{
        await restart('')
        const b=await account('portable-two'),c=await account('portable-three')
        const review=await send(path+'/preview',b.website,{backup})
        assert.equal(review.state,'ready')
        assert.equal(review.privateWorks,backup.library.works.length)
        assert.equal(review.unboundVersions,1)
        const body={backup,ownerId:b.owner,confirmed:true,checksum:review.checksum}
        assert.equal((await send(path+'/restore',b.website,body)).state,'restored')
        const copy=(await send(path,await b.login())).library
        assert.deepEqual(summary(copy),summary(backup.library))
        const item=copy.items.find(row=>row.personal.installedVersion)
        assert.equal(item.personal.visibility,'private')
        assert.deepEqual(item.gameLinks,{'99101':['https://f95zone.to/threads/99101/page-2']})
        assert.deepEqual(item.personal.installedVersion,{value:'1.0'})
        assert.deepEqual(item.personal.lastPlayedVersion,{value:'0.9'})
        assert.deepEqual(item.personal.lastSavedVersion,{value:'0.95'})
        assert.deepEqual(copy.works.find(row=>row.id===item.workId).externalRefs,
            backup.library.works.find(row=>row.kind==='GAME').externalRefs)
        assert.deepEqual(copy.works.find(row=>row.id===item.workId).aliases,
            backup.library.works.find(row=>row.kind==='GAME').aliases)
        assert.equal(copy.claims[0].ref.externalId,backup.library.claims[0].ref.externalId)
        assert.ok(copy.collections[0].mediaIds.includes(item.workId))
        const tracking=api+'/tracking/'+item.id
        assert.deepEqual((await send(tracking+'/history',b.desktop)).events,backup.library.history.map(row=>row.event))
        assert.equal((await send(tracking+'/game-source-claims',b.desktop)).claims[0].verification,'unverified')
        const page=(await send(api+'/game-interests',b.website)).rows.find(row=>row.externalId==='99101')
        assert.ok(page.privateTracking&&page.conflict&&!page.verified)
        assert.equal(page.tracking.rating,6)
        assert.equal(page.tracking.lastPlayedVersion,'0.9')
        assert.equal(page.trackingId,null)
        assert.equal(page.mediaId,null)
        await send(tracking+'/history',c.desktop,undefined,404)
        assert.equal(await Source.countDocuments(),0)
        assert.equal(calls.length,0)
        // A concurrent write between preview and apply must win.
        assert.equal((await send(path+'/preview',c.website,{backup})).state,'ready')
        await send(api+'/imports',c.desktop,accountSave.gameImport)
        await send(path+'/restore',c.website,{...body,ownerId:c.owner},409)
        assert.equal(await Item.countDocuments({user:c.owner}),1)
        assert.equal(await ReadingObservation.countDocuments({owner:c.owner}),0)
    })
})

test('unstarted chapterless places and multiple sources survive a restore with no catalog or providers',async ()=>{
    let backup
    await withSite(async ({account,send})=>{
        const a=await account('chapterless-a')
        const captures=Array.from({length:3},(_,n)=>({
            sourceKey:String(n+1).repeat(64),title:'Synthetic Direct '+(18102+n),medium:'MANGA',
            source:{resumeUrl:'https://mangak.io/blank-'+n,series:'blank-'+n},
        }))
        const stage=await send(batches,a.browser,{captures,savedWorkRevision:1,allowProviders:true},202)
        await send(batches+'/'+stage.batchId+'/process',a.browser,{})
        backup=await send(path,a.website)
        assert.equal(backup.library.sources.length,3)
    })
    await withSite(async ({account,send,restart,calls})=>{
        await restart('')
        const b=await account('chapterless-b')
        const review=await send(path+'/preview',b.website,{backup})
        assert.equal(review.privateWorks,3)
        const body={backup,ownerId:b.owner,checksum:review.checksum,confirmed:true}
        assert.equal((await send(path+'/restore',b.website,body)).state,'restored')
        const verified=(await send(path,await b.login())).library
        assert.equal(verified.items.length,3)
        assert.equal(verified.works.filter(work=>work.provisional).length,3)
        const strip=rows=>rows.map(({trackingId,...row})=>row)
        assert.deepEqual(strip(verified.sources),strip(backup.library.sources))
        assert.equal(calls.length,0)
    })
})
