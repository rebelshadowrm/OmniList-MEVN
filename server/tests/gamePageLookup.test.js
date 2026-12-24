const test = require('node:test')
const assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto')
const {withSite,api} = require('./fixtures/recoverySite.cjs')
const User = require('../models/user/user')
const {Entity,Source} = require('../services/gameCatalog')
const {runPageLookup,queueVndb,evaluate} = require('../services/gamePageLookup')
const {normalizeVn} = require('../utils/vndbProvider')

const vn = (title,id='v531',name='Sunset Studio') =>
    normalizeVn({id,title,developers:[{name}],description:'Verified details'})
const result = (...results)=>({results,more:false})

test('a partial list, a generic studio or a title alone never establishes a VNDB identity',()=>{
    const page = {title:'Test Game',developer:'Sunset Studio'}
    const hit = vn('Test Game')
    for (const evidence of [{results:[hit],more:true}, {results:[hit],more:null},
        result(hit,vn('Test Game','v512')),result(vn('Test Game','v531','Other')),result()]) {
        assert.equal(evaluate(page,evidence).verified,null)
    }
    assert.equal(evaluate({title:page.title},result(hit)).verified,null)
    assert.equal(evaluate({...page,developer:'Unknown'},result(vn('Test Game','v532','Unknown'))).verified,null)
    assert.equal(evaluate(page,result(hit)).verified.externalId,hit.externalId)
})

test('the game worker enriches queued public Desktop pages in place, preserving ambiguity and admin edits',async()=>{
    const old=process.env.OMNILIST_GAME_ENROLLMENT_PROVIDERS
    process.env.OMNILIST_GAME_ENROLLMENT_PROVIDERS='VNDB'
    try {
        await withSite(async ({account,send,restart})=>{
            await restart(undefined,false,undefined,undefined,true)
            const user=await account('page-lookup'),admin=await account('admin-lookup')
            await User.updateOne({_id:admin.owner},{$set:{role:'ADMIN'}})
            assert.equal(queueVndb('C:\\Users\\private'),undefined)
            assert.equal(queueVndb('Unidentified game'),undefined)
            const create=async (title,letter,developer,legacy=false) => {
                const row = {baseRevision:0,media:{kind:'GAME',title,localKey:'desktop-install:'+letter.repeat(64),
                    ...(legacy ? {allowPrivatePlaceholder:true} : {allowPublicPlaceholder:true,engine:'Unity',developer})},
                    patch:{visibility:legacy?'private':'public',status:'playing',rating:9,notes:'secret note'}}
                return (await send(api+'/imports',user.desktop,{savedWorkRevision:1,existing:'skip',rows:[row]})).results[0].outcome.saved
            }
            const page = id=>'/api/catalog/games/'+id
            const info = async id=>(await Entity.findById(id).select('+vndbLookup').lean()).vndbLookup
            const stage=await create('Hidden Legacy','a',undefined,true)
            assert.equal(await info(stage.mediaId),undefined)
            assert.equal(await runPageLookup(()=>{throw Error('unexpected lookup')}),false)
            const first=await create('Lakeside','b','Sunset Studio')
            assert.equal((await info(first.mediaId)).state,'queued')
            let query
            assert.equal(await runPageLookup(async (...args)=>{query=args;return result(vn('Lakeside'))}),true)
            assert.deepEqual(query,['Lakeside',1])
            assert.equal((await info(first.mediaId)).state,'verified')
            const game=await send(page(first.mediaId),null)
            assert.equal(game.workState,'identified')
            assert.equal(game.description,'Verified details')
            assert.equal(game.provenance.title.sourceRecordId,game.sources[0].id)
            assert.doesNotMatch(JSON.stringify(game),/secret note|vndbLookup|desktop-install|workIntakeKey/)
            const sync=await send(api+'/sync?savedWorkRevision=1&gameLinks=1',user.desktop)
            assert.deepEqual(sync.gameLinks.byMedia[first.mediaId],['VNDB'])
            const linked=sync.changes.find(row=>row.id===first.trackingId)
            assert.equal(linked.value.tracking.rating,9)
            assert.equal(linked.value.workState,'identified')
            const second=await create('Wide Waters','c')
            await runPageLookup(()=>result(vn('Wide Waters','v900')))
            assert.equal((await info(second.mediaId)).state,'review')
            assert.equal((await send(page(second.mediaId),null)).sources.length,0)
            const pending=page(second.mediaId)+'/source-suggestions'
            await send(pending,user.website,undefined,403)
            const suggestions=await send(pending,admin.website)
            assert.equal(suggestions[0].externalId,'v900')
            assert.equal(suggestions[0].developer,'Sunset Studio')
            const third=await create('No Candidate','d')
            await runPageLookup(()=>result())
            assert.equal((await info(third.mediaId)).state,'no-match')
            const delta=await send(api+'/sync?savedWorkRevision=1&gameLinks=1&after='+sync.cursor,user.desktop)
            assert.deepEqual(delta.gameLinks.vndbLookups,{[second.mediaId]:'review',[third.mediaId]:'no-match'})
            assert.doesNotMatch(JSON.stringify(delta.gameLinks),/v900|Sunset Studio/)
            const duplicate=await create('Lakeside','e','Sunset Studio')
            await runPageLookup(()=>result(vn('Lakeside')))
            const other=await send(page(duplicate.mediaId)+'/source-suggestions',admin.website)
            assert.equal(other[0].otherGameId,first.mediaId)
            const reviewed=await create('Reviewed','f','Sunset Studio')
            await runPageLookup(async ()=>{
                await send(page(reviewed.mediaId),admin.website,
                    {reviewComplete:true,description:'Admin verified'},200,randomUUID(),'PATCH')
                return result(vn('Reviewed','v613'))
            })
            assert.equal((await send(page(reviewed.mediaId),null)).description,'Admin verified')
            assert.equal(await Source.countDocuments({}),1)
            const published=(await send(api+'/imports',user.desktop,{savedWorkRevision:1,existing:'skip',rows:[
                {trackingId:stage.trackingId,baseRevision:stage.trackingRevision,media:{kind:'GAME',id:stage.mediaId},patch:{visibility:'public'}}
            ]})).results[0].outcome.saved
            assert.equal((await info(published.mediaId)).state,'queued')
            await runPageLookup(async()=>{throw new Error('provider down')})
            assert.equal((await info(published.mediaId)).state,'waiting')
            assert.equal(await runPageLookup(),false)
        })
    } finally {
        if (old===undefined) delete process.env.OMNILIST_GAME_ENROLLMENT_PROVIDERS
        else process.env.OMNILIST_GAME_ENROLLMENT_PROVIDERS=old
    }
})
