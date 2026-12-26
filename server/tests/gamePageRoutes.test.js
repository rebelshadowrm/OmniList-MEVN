const test = require('node:test')
const assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto')
const {withSite} = require('./fixtures/recoverySite.cjs')
const User = require('../models/user/user')
const Item = require('../models/mediaListItem')
const {Entity,Source} = require('../services/gameCatalog')
const {sourceIdentity} = require('../utils/gameInput')

const games = '/api/catalog/games/'
const search = term => games+'search?search='+encodeURIComponent(term)
const id = value => String(value._id)
const alias = 'Rain [x]+. (I)'

test('search, profile, detail and administrator review agree on legacy game pages',async t=>{
    await withSite(async({account,send})=>{
        const owner = await account('projection-reader')
        const user = await User.findById(owner.owner).lean()
        const admin = await account('projection-author')
        await User.updateOne({_id:admin.owner},{$set:{role:'ADMIN'}})
        const profile = '/api/profile/'+user.userName
        const create = async (title, values={})=>{
            const page = await Entity.create({kind:'GAME',adult:'non-adult',title,workState:'identified',...values})
            await Item.collection.insertOne({user:user._id,title:'Stale list title',mediaType:'GAME',catalogEntityId:page._id,
                mediaIdentityId:page._id,status:'playing',rating:9,progress:64,notes:'private progress',source:'OMNILIST'})
            return page
        }
        const legacy = await create('Package Title',{workIntakeKey:'intake-internal',overrides:{title:'Package Title'},
            identityRevision:1,workState:'details-under-review',aliases:[{title:'旧タイトル',language:'ja'}]})
        const sparse = await create('Not yet described')
        const manual = await create('Hand written',{overrides:{description:'Published text'},workState:'details-under-review'})
        const titleOnly = await create('Unknown engine title')
        const wrong = await create('Unverified title')
        const ref = sourceIdentity('F95','7081')
        const thread = await Source.create({...ref,entityId:legacy._id,lastSuccessAt:new Date(),
            previousTitles:['Old Harbor'],metadata:{threadId:ref.externalId,threadUrl:ref.url,title:'Harbor Light',aliases:[alias],description:'A public summary'}})
        const vn = await Source.create({...sourceIdentity('VNDB','v7082'),entityId:titleOnly._id,lastSuccessAt:new Date(),
            metadata:{title:'Written on Water',currentVersion:'3.0',developer:'Good Studio'}})
        await Source.create({...sourceIdentity('F95','7083'),entityId:wrong._id,lastSuccessAt:new Date(),
            metadata:{title:'Foreign title',description:'Unrelated text',threadId:ref.externalId,threadUrl:ref.url}})
        const original = await Item.collection.find({user:user._id}).sort({_id:1}).toArray()
        const originalPage = await Entity.findById(legacy._id).select('+workIntakeKey').lean()
        const originalSource = await Source.findById(thread._id).lean()

        await t.test('authorized reads see current independent state without updating saved rows or exposing intake fields',async()=>{
            const own = await send(profile,owner.website)
            const rows = new Map(own.rows.map(row=>[row.externalId,row]))
            assert.equal(rows.get(id(legacy)).title,'Harbor Light')
            assert.deepEqual(rows.get(id(legacy)).gameLinks,{privatePage:false,review:false,f95:true,vndb:false})
            assert.equal(rows.get(id(titleOnly)).title,'Written on Water')
            assert.deepEqual(rows.get(id(titleOnly)).gameLinks,{privatePage:false,review:true,f95:false,vndb:true})
            assert.equal(rows.get(id(sparse)).gameLinks.review,true)
            assert.equal(rows.get(id(manual)).gameLinks.review,false)
            assert.equal(rows.get(id(wrong)).gameLinks.f95,false)
            assert.equal(rows.get(id(wrong)).gameLinks.review,true)
            const guest = await send(profile,null)
            assert.equal(guest.rows.length,5)
            assert.ok(guest.rows.every(row=>!row.gameLinks))
            for (const page of [legacy,sparse,manual,titleOnly,wrong]) {
                const detail = await send(games+id(page),null)
                assert.equal(detail.workState,rows.get(id(page)).gameLinks.review?'details-under-review':'identified')
                assert.equal(detail.title.english,rows.get(id(page)).title)
                assert.doesNotMatch(JSON.stringify(detail),/intake-internal|private progress|workIntakeKey/)
            }
            assert.deepEqual(await Entity.findById(legacy._id).select('+workIntakeKey').lean(),originalPage)
            assert.deepEqual(await Source.findById(thread._id).lean(),originalSource)
            assert.deepEqual(await Item.collection.find({user:user._id}).sort({_id:1}).toArray(),original)
        })
        await t.test('lookup handles escaped legacy source aliases, title keys, paging and visibility',async()=>{
            const catalog = require('../services/companionCatalog')
            const match = await catalog.match(user._id,{kind:'GAME',title:'Old Harbor'})
            assert.equal(match.outcome,'candidates')
            assert.ok(match.matches[0].aliases.some(row=>row.title==='Old Harbor'))
            for (const term of ['旧タイトル',alias.toUpperCase(),'Harbor Light','Package Title','Old Harbor']) {
                const found = await send(search(term),null)
                assert.deepEqual(found.map(page=>page.id),[id(legacy)])
                assert.equal(found[0].title.english,'Harbor Light')
                assert.ok(found[0].aliases.includes('Old Harbor'))
            }
            for (const term of ['.*','Foreign title']) assert.deepEqual(await send(search(term),null),[])
            const demo = {classifications:['VN'],adult:'non-adult',aliases:[{title:'Volume [#]'}]}
            await Entity.insertMany(Array.from({length:21},(_,n)=>({...demo,title:'Volume '+n})))
            await Entity.create({...demo,title:'Private',provisionalOwner:user._id})
            await Entity.create({...demo,title:'Redirect',mergedInto:legacy._id})
            await Entity.create({...demo,title:'Adult',adult:'adult'})
            await Entity.create({...demo,title:'Other genre',classifications:[]})
            await Entity.create({title:'Different',adult:'non-adult',titleKeys:['normalized search']})
            assert.equal((await send(search('normalized    search'),null)).length,1)
            const url = search('Volume [#]')+'&classification=VN&paginated=true'
            const first = await send(url,null), second = await send(url+'&page=2',null)
            assert.equal(first.results.length,20)
            assert.equal(first.more,true)
            assert.equal(second.more,false)
            assert.equal(second.results.length,1)
            assert.equal(new Set([...first.results,...second.results].map(page=>page.id)).size,21)
            assert.equal((await send(url+'&page=2&includeAdult=true',null)).results.length,2)
        })
        await t.test('reviewComplete validates discovered fields, respects overrides and reverses on loss of required content',async()=>{
            const edit = (page,patch,status=200)=>send(games+id(page),admin.website,patch,status,randomUUID(),'PATCH')
            for (const page of [sparse,titleOnly,wrong]) await edit(page,{reviewComplete:true},400)
            const complete = await edit(titleOnly,{reviewComplete:true,description:'A manual summary'})
            assert.equal(complete.workState,'identified')
            assert.equal(complete.title.english,'Written on Water')
            assert.equal(complete.provenance.title.sourceRecordId,id(vn))
            assert.equal(complete.provenance.description.manual,true)
            await edit(titleOnly,{reviewComplete:true,description:''},400)
            assert.equal((await edit(titleOnly,{description:''})).workState,'details-under-review')
            await Source.updateOne({_id:vn._id},{$set:{'metadata.description':'Provider supplied'}})
            const enriched = await edit(titleOnly,{title:'Preferred name',reviewComplete:true})
            assert.equal(enriched.description,'Provider supplied')
            assert.equal(enriched.title.english,'Preferred name')
            assert.equal(enriched.provenance.title.manual,true)
            assert.equal(enriched.workState,'identified')
            assert.equal((await edit(titleOnly,{title:''})).title.english,'Written on Water')
            assert.deepEqual((await edit(titleOnly,{classifications:['VN']})).classifications,['VN'])
            assert.deepEqual((await edit(titleOnly,{classifications:[]})).classifications,[])
            assert.equal((await edit(manual,{reviewComplete:true})).workState,'identified')
            assert.deepEqual(await Item.collection.find({user:user._id}).sort({_id:1}).toArray(),original)
        })
    })
})
