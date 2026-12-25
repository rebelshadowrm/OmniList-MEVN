const test = require('node:test')
const assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto')
const {withSite,api} = require('./fixtures/recoverySite.cjs')
const User = require('../models/user/user')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const Item = require('../models/mediaListItem')
const Suggestion = require('../models/gameSourceSuggestion')
const {Collection,GameHistory} = require('../models/companion')
const {materializeSource,rememberGameEvidence} = require('../services/gameCatalog')
const {sourceIdentity} = require('../utils/gameInput')

const review = '/api/admin/work-review'
const games = '/api/catalog/games/'
const library = '/api/library/games/'
const row = (title,key) => ({baseRevision:0,media:{kind:'GAME',title,localKey:'desktop-install:'+key.repeat(64),
    allowPublicPlaceholder:true},patch:{status:'playing',rating:8,progress:42,notes:'Private notes',visibility:'public',
        installedVersion:{value:'1.02b'}}})
const readItem = trackingId => Item.findById(trackingId)
    .select('+companion +notes +personalTags +installedVersion +playedVersion +savedVersion +mediaIdentityId').lean()

test('only an explicit duplicate decision changes the canonical game ID',async t=>{
    await withSite(async({send,account,restart})=>{
        const reader=await account('duplicate-reader')
        const editor=await account('duplicate-admin')
        await User.updateOne({_id:editor.owner},{$set:{role:'ADMIN'}})
        const admin=editor.website
        const open=async id=>send(review+'/'+id,admin)
        const decide=async (from,to,extra={},status=200)=>send(review+'/'+from.id,admin,
            {action:'merge',baseRevision:from.revision,targetId:to.id,targetRevision:to.revision,compatibleProgress:true,
                reviewHash:from.reviewHash,targetReviewHash:to.reviewHash,...extra},status)
        const enroll=async entry=>(await send(api+'/imports',reader.desktop,{savedWorkRevision:1,existing:'skip',rows:[entry]}))
            .results[0].outcome.saved
        const put=(path,body,status=200)=>send(path,reader.website,body,status,randomUUID(),'PUT')
        const provider=async(id,title)=>String(await materializeSource(sourceIdentity('VNDB',id),
            {metadata:{title,description:'A public description',developer:'Port Games'}},editor.owner))
        const entry=row('Rain Game','4')
        const {mediaId,trackingId}=await enroll(entry)
        const a=await open(mediaId)
        const b=await open(await provider('v89101','The Rainy Harbor'))
        const original=await readItem(trackingId)
        const list=await Collection.create({owner:reader.owner,name:'Later',mediaIds:[mediaId,b.id]})
        const event={eventKey:'play-1',version:{value:'1.02b'}}
        await GameHistory.create({owner:reader.owner,trackingId,eventKey:event.eventKey,event})
        await put(library+a.id+'/favorite',{favorite:true})
        const post={mediaType:'GAME',source:'OMNILIST',sourceId:a.id,title:'Review',body:'Keep these words'}
        for (const name of ['reviews','discussions']) await send('/api/'+name,reader.website,post,201)
        const suggestion={source:'F95',externalId:'943001'}
        await send(games+a.id+'/source-suggestions',reader.website,suggestion,201)

        await t.test('preview revisions and compatibility are required before a redirect',async()=>{
            await decide(a,b,{compatibleProgress:false},409)
            await decide(a,b,{targetRevision:b.revision+1},409)
            await decide(a,b,{baseRevision:a.revision+1},409)
            await decide(a,b,{reviewHash:undefined},409)
            await Source.updateOne({entityId:b.id},{$set:{'metadata.description':'New edition found.'}})
            assert.equal((await decide(a,b,{},409)).code,'revision_conflict')
            await Source.updateOne({entityId:b.id},{$set:{'metadata.description':b.description}})
            assert.equal((await open(a.id)).mergedInto,undefined)
            assert.deepEqual(await readItem(trackingId),original)
        })
        await t.test('keep one canonical page, its former name, personal history and community references',async()=>{
            assert.equal((await decide(a,b)).mergedInto,b.id)
            assert.equal((await decide(a,b)).mergedInto,b.id)
            const canonical=await send(games+b.id)
            assert.equal((await send(games+a.id)).id,b.id)
            assert.equal(canonical.title.english,b.title)
            assert.ok(canonical.aliases.includes(a.title))
            const matches=await send(games+'search?includeAdult=true&search=Rain%20Game')
            assert.deepEqual(matches.map(item=>item.id),[b.id])
            const item=await readItem(trackingId)
            assert.equal(String(item.catalogEntityId),b.id)
            assert.equal(String(item.mediaIdentityId),b.id)
            assert.equal(item.entityRef.key,'OMNILIST:GAME:'+b.id)
            assert.equal(item.sourceId,b.id)
            assert.equal(item.externalId,b.id)
            for(const field of ['user','rating','status','progress','notes','installedVersion','companion']) {
                assert.deepEqual(item[field],original[field],field)
            }
            assert.deepEqual((await Collection.findById(list._id).lean()).mediaIds.map(String),[b.id])
            assert.deepEqual((await GameHistory.findOne({trackingId}).lean()).event,event)
            assert.equal((await send(library+b.id+'/favorite',reader.website)).favorite,true)
            for (const name of ['reviews','discussions']) {
                const posts=await send('/api/'+name+'/media/GAME/'+b.id,reader.website)
                assert.equal(posts.length,1)
                assert.equal(posts[0].body,post.body)
                assert.equal(posts[0].entityRef.key,item.entityRef.key)
            }
            assert.equal(await Suggestion.countDocuments({entityId:b.id,externalId:suggestion.externalId}),1)
        })
        await t.test('the old installation key follows the decision even after restart and a repeat sync',async()=>{
            await restart()
            const read=async()=>(await send(api+'/sync?savedWorkRevision=1',reader.desktop)).changes
                .filter(change=>change.type==='tracking')
            const changes=await read()
            assert.equal(changes.length,1)
            assert.equal(changes[0].id,trackingId)
            assert.equal(changes[0].value.mediaId,b.id)
            assert.equal(changes[0].value.tracking.status,'playing')
            const again=await enroll(entry)
            assert.equal(again.mediaId,b.id)
            assert.equal(again.trackingId,trackingId)
            assert.deepEqual(await read(),changes)
            assert.equal(await Item.countDocuments({user:reader.owner}),1)
        })
        await t.test('obsolete forms cannot silently change or delete the chosen target',async()=>{
            const before=await readItem(trackingId)
            await put(library+a.id,{rating:1},409)
            await send(library+a.id,reader.website,undefined,409,randomUUID(),'DELETE')
            await put(library+a.id+'/favorite',{favorite:false},409)
            await send(games+a.id,admin,{title:'Stale form'},409,randomUUID(),'PATCH')
            await send(games+a.id+'/refresh',reader.website,{},409)
            await send(games+a.id+'/source-suggestions',reader.website,suggestion,409)
            for (const name of ['reviews','discussions']) await send('/api/'+name,reader.website,post,409)
            assert.deepEqual(await readItem(trackingId),before)
            assert.equal((await send(library+b.id+'/favorite',reader.website)).favorite,true)
            assert.equal((await send(games+b.id)).title.english,b.title)
        })
        await t.test('two personal entries with independent history are left intact',async()=>{
            const one=await enroll(row('Twin A','5'))
            const two=await enroll(row('Twin B','6'))
            const before=await Promise.all([readItem(one.trackingId),readItem(two.trackingId)])
            const x=await open(one.mediaId),y=await open(two.mediaId)
            const refusal=await decide(x,y,{},409)
            assert.equal(refusal.code,'personal_reconciliation_required')
            assert.deepEqual(await open(x.id),x)
            assert.deepEqual(await open(y.id),y)
            assert.deepEqual(await Promise.all([readItem(one.trackingId),readItem(two.trackingId)]),before)
        })
        await t.test('a complete duplicate can contribute its sources and aliases to the elected page',async()=>{
            const incoming=await open(await provider('v89102','A Distant Beach'))
            const keep=await Entity.create({kind:'GAME',title:'Distant Beach',workState:'details-under-review',
                identityRevision:1,aliases:[{title:'Beach Project',language:'en'}]})
            const retained=await open(keep.id)
            await decide(incoming,retained)
            const entry=await send(games+incoming.id)
            assert.equal(entry.id,keep.id)
            assert.equal(entry.workState,'identified')
            assert.equal(entry.description,'A public description')
            assert.equal(entry.developer,'Port Games')
            assert.deepEqual(entry.classifications,['VN'])
            assert.ok(entry.aliases.includes('Beach Project'))
            assert.ok(entry.aliases.includes('Distant Beach'))
            assert.equal(entry.sources[0].externalId,'v89102')
            assert.equal(await Source.countDocuments({entityId:incoming.id}),0)
            const next=await open(keep.id)
            const other=await open(await provider('v89103','A Distant Beach 2'))
            assert.equal((await decide(next,other,{},409)).code,'source_conflict')
            assert.deepEqual(await open(next.id),next)
            assert.deepEqual(await open(other.id),other)
        })
        await t.test('an edited synopsis survives a duplicate that already has provider text',async()=>{
            const donor=await Entity.create({kind:'GAME',title:'Bay',workState:'identified',
                identityRevision:2,overrides:{description:'Edited overview.'},classifications:['AVN']})
            const keep=await provider('v89105','The Bay')
            await Entity.updateOne({_id:keep},{$set:{classifications:[],identityRevision:3}})
            await decide(await open(donor.id),await open(keep))
            const page=await send(games+keep)
            assert.equal(page.description,'Edited overview.')
            assert.equal(page.provenance.description.manual,true)
            assert.deepEqual(page.classifications,[])
            assert.equal(page.title.english,'The Bay')
        })
        await t.test('conflicting private favorites roll the entire redirect back, including collection and tracking writes',async()=>{
            const {mediaId,trackingId}=await enroll(row('Lost Key','7'))
            const from=await open(mediaId),to=await open(await provider('v89104','The Lost Key'))
            const prior=await readItem(trackingId)
            await put(library+from.id+'/favorite',{favorite:true})
            await put(library+to.id+'/favorite',{favorite:true})
            const list=await Collection.create({owner:reader.owner,name:'Keep',mediaIds:[mediaId]})
            assert.equal((await decide(from,to,{},409)).code,'personal_reconciliation_required')
            assert.deepEqual((await Collection.findById(list._id).lean()).mediaIds.map(String),[mediaId])
            assert.deepEqual(await open(from.id),from)
            assert.deepEqual(await open(to.id),to)
            assert.deepEqual(await readItem(trackingId),prior)
            for (const id of [from.id,to.id]) assert.equal((await send(library+id+'/favorite',reader.website)).favorite,true)
        })
    })
})

test('game review distinguishes catalog data from source confirmation and play history',async t=>{
    await withSite(async({send,account,restart})=>{
        const editor=await account('game-editor')
        await User.updateOne({_id:editor.owner},{$set:{role:'ADMIN'}})
        const admin=editor.website
        const reader=await account('game-reader')
        const user=await User.findById(reader.owner).lean()
        const profile=async mediaId=>(await send('/api/profile/'+user.userName,reader.website))
            .rows.find(item=>item.externalId===mediaId)
        const enroll=async entry=>(await send(api+'/imports',reader.desktop,{savedWorkRevision:1,existing:'skip',rows:[entry]}))
            .results[0].outcome.saved
        const inQueue=async id=>(await send(review,admin)).rows.some(item=>item.id===id)
        const sync=async id=>(await send(api+'/sync?savedWorkRevision=1&gameLinks=1',reader.desktop))
            .changes.find(change=>change.id===id)

        await t.test('the same edited page survives refresh without a provider, new status or a replacement row',async()=>{
            const entry=row('Internal Build','1')
            const {mediaId,trackingId}=await enroll(entry)
            const before=await readItem(trackingId)
            const path=review+'/'+mediaId
            const initial=await send(path,admin)
            assert.ok(await inQueue(mediaId))
            const action={action:'enrich',baseRevision:initial.revision,title:'The Bay',synopsis:'A story on an island.'}
            await send(path,reader.website,action,403)
            const edited=await send(path,admin,action)
            assert.equal(edited.id,mediaId)
            assert.equal(edited.workState,'identified')
            assert.deepEqual(edited.missing,[])
            assert.deepEqual(edited.externalRefs,[])
            assert.ok(edited.aliases.some(alias=>alias.title==='Internal Build'))
            await send(path,admin,action,409)
            assert.equal(await inQueue(mediaId),false)
            await restart()
            const page=await send(games+mediaId)
            assert.equal(page.title.english,'The Bay')
            assert.equal(page.description,action.synopsis)
            assert.equal(page.provenance.description.manual,true)
            assert.equal(page.workState,'identified')
            assert.equal((await send(path,admin)).description,action.synopsis)
            assert.deepEqual((await profile(mediaId)).gameLinks,{privatePage:false,review:false,f95:false,vndb:false})
            const change=await sync(trackingId)
            assert.equal(change.value.mediaId,mediaId)
            assert.equal(change.value.workState,'identified')
            assert.equal(change.value.tracking.status,'playing')
            assert.deepEqual(change.value.providerRefs,[])
            assert.equal((await sync(trackingId)).revision,change.revision)
            assert.equal((await enroll(entry)).mediaId,mediaId)
            assert.deepEqual(await readItem(trackingId),before)
        })

        await t.test('partial or placeholder text stays in review until both fields have data',async()=>{
            const {mediaId}=await enroll(row('Unidentified game','2'))
            const path=review+'/'+mediaId
            const post=async patch=>send(path,admin,{action:'enrich',baseRevision:(await send(path,admin)).revision,...patch})
            const initial=await post({synopsis:'A real description.'})
            assert.deepEqual(initial.missing,['title'])
            assert.equal(initial.workState,'details-under-review')
            assert.ok(await inQueue(mediaId))
            assert.equal((await post({title:'Harbor'})).workState,'identified')
            assert.equal((await send(games+mediaId)).description,'A real description.')
            assert.equal(await inQueue(mediaId),false)
            await send(games+mediaId,admin,{description:'Unknown'},200,randomUUID(),'PATCH')
            assert.equal((await send(games+mediaId)).workState,'details-under-review')
            assert.ok(await inQueue(mediaId))
        })

        await t.test('legacy reviewed public descriptions are readable and an explicit clear wins',async()=>{
            const {mediaId,trackingId}=await enroll(row('Fern','3'))
            await Entity.updateOne({_id:mediaId},{$set:{workState:'identified',adult:'non-adult','snapshot.description':'Old reviewed text.'},
                $inc:{identityRevision:1}})
            assert.equal((await send(games+mediaId)).description,'Old reviewed text.')
            const work=()=>send('/api/catalog/works/'+mediaId)
            assert.equal((await work()).snapshot.description,'Old reviewed text.')
            assert.equal((await profile(mediaId)).gameLinks.review,false)
            const first=await sync(trackingId)
            assert.equal(first.value.workState,'identified')
            assert.equal((await sync(trackingId)).revision,first.revision)
            const cleared=await send(games+mediaId,admin,{description:''},200,randomUUID(),'PATCH')
            assert.equal(cleared.description,'')
            assert.equal((await work()).snapshot.description,undefined)
            assert.equal(cleared.workState,'details-under-review')
            assert.equal((await profile(mediaId)).gameLinks.review,true)
            assert.equal((await sync(trackingId)).value.workState,'details-under-review')
        })
    })
})

test('exact provider intake is idempotent and cannot take a different owner’s source',async()=>{
    await withSite(async({account,send,restart})=>{
        const alice=await account('provider-reader')
        const bob=await account('provider-creator')
        const request=id=>({savedWorkRevision:1,existing:'skip',rows:[{baseRevision:0,media:{kind:'GAME',
            title:'Archive title',allowPublicPlaceholder:true,externalRefs:[{domain:'GAME',provider:'F95',externalId:id}]},
            patch:{status:'playing',progress:19,rating:7}}]})
        const write=async (id,reader=alice,status=200)=>send(api+'/imports',reader.browser,request(id),status)
        const prior=await write('987402')
        const held=await write('987403')
        const a=prior.results[0].outcome.saved,b=held.results[0].outcome.saved
        const before=await readItem(a.trackingId)
        const unchanged=await readItem(b.trackingId)
        const evidence=(id,description)=>({externalId:id,metadata:{
            title:'The Archive',developer:'Archival Studio',aliases:['Years Ago'],threadId:id,
            threadUrl:sourceIdentity('F95',id).url,description}})
        await restart(undefined,false,'http://127.0.0.1:1')
        await rememberGameEvidence('F95',[evidence('987401','Authored text.'),evidence('987402','Authored text.'),
            evidence('987403','Another page.'),evidence('987404','N/A')])
        const fresh=(await write('987401')).results[0].outcome
        assert.equal(fresh.resolution,'identified')
        const restored=await Promise.all([write('987402'),write('987402')])
        for (const answer of restored) {
            const {resolution,saved}=answer.results[0].outcome
            assert.equal(resolution,'identified')
            assert.equal(saved.trackingId,a.trackingId)
            assert.equal(saved.mediaId,a.mediaId)
            assert.equal(saved.workState,'identified')
        }
        const first=await send(games+fresh.saved.mediaId)
        const late=await send(games+a.mediaId)
        for (const key of ['title','description','developer','workState','classifications']) assert.deepEqual(first[key],late[key])
        assert.ok(late.aliases.includes('Archive title') && late.aliases.includes('Years Ago'))
        assert.deepEqual(await readItem(a.trackingId),before)
        assert.equal(await Source.countDocuments({externalId:'987402'}),1)
        const competitor=(await write('987403',bob)).results[0].outcome.saved
        assert.notEqual(competitor.mediaId,b.mediaId)
        const refusal=await write('987403',alice,409)
        assert.equal(refusal.code,'identity_review_required')
        assert.deepEqual(await readItem(b.trackingId),unchanged)
        assert.equal((await send(games+b.mediaId)).id,b.mediaId)
        assert.equal((await send(games+b.mediaId)).sources.length,0)
        const sparse=(await write('987404')).results[0].outcome
        assert.equal(sparse.resolution,'identified')
        assert.equal(sparse.saved.workState,'details-under-review')
        assert.deepEqual((await send(games+sparse.saved.mediaId)).missing,['description'])
        assert.equal(await Entity.countDocuments(),5)
    })
})
