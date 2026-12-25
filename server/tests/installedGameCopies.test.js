const test = require('node:test')
const assert = require('node:assert/strict')
const {randomUUID,createHash} = require('node:crypto')
const {withSite,api} = require('./fixtures/recoverySite.cjs')
const {Receipt,Collection,GameHistory} = require('../models/companion')
const Item = require('../models/mediaListItem')
const Entity = require('../models/catalogEntity')

test('Desktop copies retain the original game, private recovery and one live profile entry', async()=>{
    await withSite(async ({account,send})=>{
        const a=await account('copies'),b=await account('other-copies')
        const localKey=()=> 'desktop-install:'+createHash('sha256').update(randomUUID()).digest('hex')
        const create=async (title,patch={},extra={})=>{
            const media={kind:'GAME',localKey:localKey(),allowPublicPlaceholder:true,title,engine:"Ren'Py",...extra}
            const write={savedWorkRevision:1,existing:'skip',rows:[{media,baseRevision:0,patch:{visibility:'public',...patch}}]}
            const saved=(await send(api+'/imports',a.desktop,write)).results[0].outcome.saved
            return {saved,write,link:{localKey:media.localKey,baseRevision:saved.trackingRevision,trackingId:saved.trackingId}}
        }
        const legacy=async status=>{
            const local=localKey()
            const save=async row=>(await send(api+'/imports',a.desktop,{savedWorkRevision:1,existing:'skip',rows:[row]})).results[0].outcome.saved
            const original=await save({baseRevision:0,media:{kind:'GAME',localKey:local,allowPrivatePlaceholder:true,title:'Earlier Garden'},
                patch:{visibility:'private',status:'planning'}})
            const saved=await save({baseRevision:original.trackingRevision,trackingId:original.trackingId,
                media:{kind:'GAME',id:original.mediaId,engine:"Ren'Py"},patch:{visibility:'public',...(status && {status})}})
            return {trackingId:saved.trackingId,baseRevision:saved.trackingRevision,localKey:local}
        }
        const keep=await create('Open Garden',{status:'playing',rating:8,notes:'retained',progress:42})
        const second=await create('Open Garden',{installedVersion:{value:'Extra installation'}})
        const third=await create('Open Garden')
        const combine=(copies,token=a.desktop,status=200,key=randomUUID(),primary=keep.link)=>
            send(api+'/installed-game-copies',token,{groups:[{keep:primary,copies}]},status,key)
        const review = async (copy,token,primary) => {
            const response=await combine([second.link,copy],token,200,randomUUID(),primary)
            assert.equal(response.results[0].state,'review')
            assert.ok(await Item.exists({_id:second.link.trackingId}))
            assert.equal((await Entity.findById(second.saved.mediaId).lean()).mergedInto,undefined)
        }
        const played=await legacy('playing'),unstarted=await legacy()
        const corrected=await combine([unstarted],a.desktop,200,randomUUID(),played)
        assert.equal(corrected.results[0].state,'combined')
        assert.equal((await Item.findById(played.trackingId).lean()).status,'playing')
        await combine([second.link],a.browser,403)
        await combine([second.link],a.website,403)
        await combine([second.link,second.link],a.desktop,400)
        await combine([{...second.link,path:'private'}],a.desktop,400)
        await review(third.link,b.desktop)
        await review({...third.link,localKey:localKey()})
        await review({...third.link,baseRevision:0})
        await review({...third.link,baseRevision:third.link.baseRevision+1})
        await review(third.link,a.desktop,{...keep.link,baseRevision:keep.link.baseRevision+1})
        await review((await create('Open Garden II')).link)
        await review((await create('Open Garden',{}, {engine:'Unity'})).link)
        await review((await create('Open Garden',{rating:0})).link)
        await review((await create('Open Garden',{progress:10})).link)
        await review((await create('Open Garden',{notes:'must survive'})).link)
        await review((await create('Open Garden',{lastSavedVersion:{value:'Save version'}})).link)
        const chosen=await create('Open Garden')
        await Item.updateOne({_id:chosen.link.trackingId},{$set:{'companion.statusChosen':true}})
        await review(chosen.link)
        const history=await create('Open Garden')
        await GameHistory.create({owner:a.owner,trackingId:history.link.trackingId,eventKey:'user-activity',event:{kind:'played'}})
        await review(history.link)
        const member=await create('Open Garden')
        await Collection.create({mediaIds:[member.saved.mediaId],owner:a.owner,name:'keep'})
        await review(member.link)
        const favorite=await create('Open Garden')
        await send('/api/library/games/'+favorite.saved.mediaId+'/favorite',b.website,{favorite:true},200,randomUUID(),'PUT')
        await review(favorite.link)
        const cover=await create('Open Garden')
        await Entity.updateOne({_id:cover.saved.mediaId},{$set:{packageCover:'/api/catalog/artwork/'+'a'.repeat(64)}})
        await review(cover.link)
        const shared=await create('Open Garden')
        await send(api+'/imports',b.desktop,{savedWorkRevision:1,existing:'skip',rows:[
            {baseRevision:0,media:{kind:'GAME',id:shared.saved.mediaId},patch:{visibility:'public'}}]})
        await review(shared.link)
        const before=await create('Open Garden')
        await Item.updateOne({_id:before.link.trackingId},{$set:{rating:7}})
        await review(before.link)
        const key=randomUUID(), copies=[second.link,third.link]
        const result=await combine(copies,a.desktop,200,key)
        const [row]=result.results
        assert.equal(row.state,'combined')
        assert.equal(row.id,keep.saved.trackingId)
        assert.equal(row.mediaId,keep.saved.mediaId)
        assert.deepEqual(row.copies,copies.map(c=>c.trackingId))
        assert.deepEqual(await combine(copies,a.desktop,200,key),result)
        await combine([second.link],a.desktop,409,key)
        const check=await combine(copies.map(c=>({...c,baseRevision:0})))
        assert.equal(check.results[0].state,'combined')
        const wrong=await combine([{...second.link,baseRevision:0,trackingId:third.link.trackingId}])
        assert.equal(wrong.results[0].state,'review')
        assert.doesNotMatch(JSON.stringify(result),/desktop-install|retained|Extra installation|retiredGames/)
        assert.equal((await Receipt.findOne({key})).retiredGames,undefined)
        const saved=(await Receipt.findOne({key}).select('+retiredGames').lean()).retiredGames
        assert.equal(saved.length,2)
        assert.equal(saved[0].item.installedVersion.value,'Extra installation')
        const survivor=await Item.findById(keep.link.trackingId).select('+notes').lean()
        assert.equal(survivor.rating,8)
        assert.equal(survivor.progress,42)
        assert.equal(survivor.status,'playing')
        assert.equal(survivor.notes,'retained')
        const {changes}=await send(api+'/sync',a.desktop)
        for (const entry of [second,third]) {
            assert.equal(await Item.exists({_id:entry.link.trackingId}),null)
            assert.ok(changes.some(c=>c.id===entry.link.trackingId && c.deleted))
            const page=await send('/api/catalog/games/'+entry.saved.mediaId,null)
            assert.equal(page.id,keep.saved.mediaId)
            assert.doesNotMatch(JSON.stringify(page),/desktop-install|retained|Extra installation|retiredGames|workIntakeKey/)
            const again=await send(api+'/imports',a.desktop,entry.write)
            assert.equal(again.results[0].outcome.saved.trackingId,keep.link.trackingId)
        }
    })
})
