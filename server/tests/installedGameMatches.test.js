const test = require('node:test')
const assert = require('node:assert/strict')
const {withSite,api} = require('./fixtures/recoverySite.cjs')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const {sourceIdentity} = require('../utils/gameInput')

test('Desktop can reuse verified catalog works without F95 login, a live lookup, or ambiguous title matches', async()=>{
    await withSite(async ({account,send})=>{
        const a=await account('catalog-first')
        const url=api+'/installed-game-matches'
        const title='Harbor Trail',developer='Cedar Studio'
        const input={title,developer}
        const read=(games,token=a.desktop,status=200)=>send(url,token,{games},status)
        await read([input],null,401)
        await read([input],a.website,403)
        await read([input],a.browser,403)
        for(const invalid of [[],[{title}],Array(26).fill(input),[{...input,path:'X:\\test'}],
            [{...input,title:'X:\\test'}],[{...input,developer:'https://private.test'}]]) await read(invalid,a.desktop,400)
        const create=async(patch={})=>Entity.create({kind:'GAME',title,titleKeys:[title.toLowerCase()],workState:'identified',...patch})
        const page=await create()
        const match=async()=> (await read([input])).matches[0]
        assert.equal(await match(),null)
        const ref=sourceIdentity('F95','119003')
        const source=await Source.create({...ref,entityId:page._id,metadata:{title,developer,threadId:ref.externalId,threadUrl:ref.url}})
        assert.equal(await match(),null)
        await Source.updateOne({_id:source._id},{$set:{lastSuccessAt:new Date()}})
        const expected={mediaId:page.id,title,developer,provider:'F95',externalId:'119003'}
        assert.deepEqual(await read([input,{title,developer:'Other'},{title:title+' II',developer}]),
            {ownerId:a.owner,revision:1,matches:[expected,null,null]})
        await create({provisionalOwner:a.owner})
        await create({workState:'details-under-review'})
        await create({mergedInto:page._id})
        assert.deepEqual(await match(),expected)
        await Entity.updateOne({_id:page._id},{$set:{'overrides.title':'Harbor Trail II'}})
        assert.equal(await match(),null)
        await Entity.updateOne({_id:page._id},{$unset:{'overrides.title':1}})
        await Source.updateOne({_id:source._id},{$set:{'metadata.developer':'Unknown'}})
        assert.equal(await match(),null)
        const other=sourceIdentity('VNDB','v9941')
        await Source.create({...other,entityId:page._id,metadata:{title,developer},lastSuccessAt:new Date()})
        assert.deepEqual(await match(),{...expected,provider:'VNDB',externalId:'v9941'})
        // Older works without indexed title keys must also block an ambiguous match.
        const duplicate=await create({title:title.toUpperCase(),titleKeys:[]})
        assert.equal(await match(),null)
        await Entity.updateOne({_id:duplicate._id},{$set:{mergedInto:page._id}})
        assert.deepEqual(await match(),{...expected,provider:'VNDB',externalId:'v9941'})
        await Source.updateOne({entityId:page._id,source:'VNDB'},{$set:{'metadata.developer':'Anonymous'}})
        assert.deepEqual((await read([{title,developer:'Anonymous'}])).matches,[null])
    })
})
