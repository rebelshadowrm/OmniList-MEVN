const assert = require('node:assert/strict')
const {test} = require('node:test')
const {setTimeout:delay} = require('node:timers/promises')
const {withSite,api,batches} = require('./fixtures/recoverySite.cjs')
const User = require('../models/user/user')
const {accountSave,readingProgressRequest} = require('../../shared/companion/v1/fixtures/saved-work-v1.synthetic.json')
const Batch = require('../models/readingBatch')
const Item = require('../models/mediaListItem')
const Queue = require('../models/readingMaintainerReview')
const capture = (title,key) => ({...accountSave.readingBatch.captures[0],title,sourceKey:String(key).padStart(64,'0')})
const input = (...captures) => ({savedWorkRevision:1,allowProviders:true,captures})
const waitUntil = async retryAt => {
    assert.ok(Number.isFinite(Date.parse(retryAt)))
    await delay(Math.max(0,Date.parse(retryAt)-Date.now()+5))
}

test('numbered imports acknowledge immediately, return later batches during a stalled search and resolve tickets independently', () =>
    withSite(async ({send,account,calls}) => {
        const {browser,owner}=await account('pipeline')
        const peer=(await account('other')).browser
        const importId=require('node:crypto').randomUUID()
        const request=(batchNumber,...captures)=>({importId,batchNumber,totalBatches:2,totalEntries:4,
            savedWorkRevision:1,queueProviders:true,captures})
        const seed=capture('Synthetic Direct 912',90)
        const prior=await send(batches,browser,input(seed),202)
        const mediaId=(await send(batches+'/'+prior.batchId+'/process',browser,{})).outcomes[0].mediaId
        const path=batches+'/imports/'+importId
        const first=request(1,capture('Synthetic Slow Search',1))
        const key=require('node:crypto').randomUUID()
        const a=await send(batches,browser,first,202,key)
        assert.equal(a.acceptedThrough,1)
        assert.equal(a.outcomes,undefined)
        assert.deepEqual(await send(batches,browser,first,202,key),a)
        await send(batches,browser,{...first,totalEntries:5},409,key)
        await send(path,peer,undefined,404)
        const wait=async fn=>{
            for(let n=0;n<150;n++) {
                const value=await fn()
                if(value) return value
                await delay(150)
            }
            assert.fail('missing result')
        }
        await wait(()=>calls.some(c=>c.title==='Synthetic Slow Search'))
        const b=await send(batches,browser,request(2,capture(seed.title,2),capture('Synthetic Tie 919',3),capture('Synthetic Tie 920',4)),202)
        const result=await wait(async()=>{
            const {batches:parts}=await send(path,browser)
            if(parts[1].entries[0].mediaId) return parts
        })
        assert.equal(result[0].entries[0].state,'deferred')
        assert.equal(result[1].entries[0].mediaId,mediaId)
        const batch=await wait(async()=>{
            const receipt=await send(batches+'/'+b.batchId,browser)
            if(!receipt.remaining) return receipt
        })
        const cards=(await send(batches+'/library?decisions=1',browser)).rows
        assert.equal(cards.length,2)
        for(const [index,choice] of batch.outcomes.slice(1).entries()){
            assert.equal(choice.ticket,true)
            assert.equal(choice.trackingId,undefined)
            const body={sourceKey:choice.sourceKey,choiceId:index?'new-page':choice.choices[0].choiceId,
                baseEvidenceRevision:choice.evidenceRevision}
            const review=batches+'/'+b.batchId+'/review'
            await send(review,peer,body,404)
            const saved=await send(review,browser,body)
            assert.equal(saved.saved.tracking.resumeChapter,'35')
            assert.equal(saved.saved.tracking.status,'reading')
            assert.equal(saved.state,index?'tentative':'linked')
            assert.equal((await send(review,browser,body)).mediaId,saved.mediaId)
        }
        assert.equal((await send(batches+'/library?decisions=1',browser)).rows.length,0)
        assert.equal((await send(path,browser)).batches[1].entries[2].selectedChoice,'new-page')
        assert.equal(await Item.countDocuments({user:owner}),4)
    }))

test('an import keeps the same media ID through zero, first chapter and later progress',()=>withSite(async({send,account})=>{
    const {browser,owner}=await account('progression')
    let mediaId
    for (const chapter of ['0','1','3','2']) {
        const captureRow=capture('Synthetic Direct 451',45)
        const resumeUrl='https://mangak.io/synthetic-harbor/chapter-'+chapter
        captureRow.source={resumeUrl,series:'synthetic-harbor',observations:[
            {resumeUrl,resumeChapter:chapter,observedAt:'2026-12-06T12:00:00.000Z'}]}
        captureRow.progress={resumeChapter:chapter}
        const ack=await send(batches,browser,{importId:require('node:crypto').randomUUID(),savedWorkRevision:1,
            batchNumber:1,totalBatches:1,totalEntries:1,queueProviders:true,captures:[captureRow]},202)
        let outcome
        for(let n=0;n<75;n++){
            const result=await send(batches+'/'+ack.batchId,browser)
            if(!result.remaining){outcome=result.outcomes[0];break}
            await delay(150)
        }
        assert.equal(outcome?.associated,true)
        assert.equal(outcome.saved.tracking.status,chapter==='0'?'planning':'reading')
        assert.equal(outcome.saved.tracking.resumeChapter,chapter==='2'?'3':chapter)
        mediaId??=outcome.mediaId
        assert.equal(outcome.mediaId,mediaId)
    }
    assert.equal(await Item.countDocuments({user:owner}),1)
}))

test('background intake returns local IDs and conflicts before connector retries and survives a restart', () =>
    withSite(async ({send,account,restart}) => {
        const {browser} = await account('background')
        const direct = capture('Synthetic Direct 551',1)
        const first = await send(batches,browser,input(direct),202)
        const local = (await send(batches+'/'+first.batchId+'/process',browser,{})).outcomes[0]
        const staged = await send(batches,browser,{savedWorkRevision:1,queueProviders:true,batchNumber:1,totalBatches:1,
            captures:[direct,capture('Synthetic Retry 552',2),capture('Synthetic Tie 553',3)]},202)
        assert.equal(staged.requiresClient,false)
        assert.equal(staged.batchNumber,1)
        const path = batches+'/'+staged.batchId
        await restart()
        let result
        for (let i=0;i<65;i++) {
            result = await send(path,browser)
            if (!result.remaining) break
            if (result.counts.deferred) assert.equal(result.outcomes[0].mediaId,local.mediaId)
            await delay(250)
        }
        assert.equal(result.remaining,0,JSON.stringify(result.counts))
        assert.deepEqual(result.outcomes.map(o=>o.state),['linked','linked','review'])
        assert.equal(result.outcomes[2].conflictId,staged.batchId+':'+capture('',3).sourceKey)
        const route = batches+'/conflicts/'+result.outcomes[2].conflictId
        assert.equal((await send(route,browser)).outcome.trackingId,result.outcomes[2].trackingId)
        await send(route,(await account('unrelated')).browser,undefined,404)
        assert.equal(await Item.countDocuments({}),3)
    }))

test('a recovered lookup that collides with existing progress does not strand later rows', () =>
    withSite(async ({send,account}) => {
        const {browser,owner,website} = await account('collision')
        const title = 'Synthetic Retry 551'
        const batch = await send(batches,browser,input(capture(title,1),capture(title,2),
            capture('Synthetic Direct 552',3),capture('Synthetic Direct 553',4)),202)
        const process = () => send(batches+'/'+batch.batchId+'/process',browser,{})
        const first = await process()
        const [pending,target] = first.outcomes
        assert.equal(pending.state,'deferred')
        assert.equal(target.state,'linked')
        const ownerPath = '/api/work-tracking/'+target.mediaId
        const edited = await send(ownerPath,website,{baseRevision:target.saved.trackingRevision,
            patch:{rating:9,resumeChapter:'49'}},200,undefined,'PUT')
        await waitUntil(pending.retryAt)
        const last = await process()
        assert.equal(last.remaining,0)
        assert.equal(last.outcomes[0].reason,'duplicate-tracking')
        assert.equal(last.outcomes[0].state,'review')
        assert.equal(last.outcomes[0].saved.trackingId,pending.trackingId)
        assert.equal(last.outcomes[3].state,'linked')
        assert.equal((await send('/api/work-tracking/'+pending.mediaId,website)).binding.tracking.resumeChapter,'35')
        assert.deepEqual((await send(ownerPath,website)).binding,edited.binding)
        assert.equal(await Item.countDocuments({user:owner}),4)
    }))

test('a persisted provider checkpoint resumes after restart without repeating successful terms', () =>
    withSite(async ({send,account,restart,calls}) => {
        const {browser} = await account('checkpoint')
        const batch = await send(batches,browser,input(capture('Synthetic Checkpoint',1),
            capture('Synthetic Direct 41',2),capture('Synthetic Direct 42',3),capture('Synthetic Direct 43',4)),202)
        const path = batches+'/'+batch.batchId
        const first = await send(path+'/process',browser,{})
        const waiting = first.outcomes[0]
        assert.equal(waiting.reason,'rate_limited')
        assert.equal(waiting.lookupProvider,'MANGAUPDATES')
        assert.equal(waiting.nextAction,'wait-until-retry')
        assert.equal(first.requiresClient,true)
        assert.equal((await Batch.findById(batch.batchId).lean()).rows[0].lookup.next,1)
        const later = await send(path+'/process',browser,{})
        assert.equal(later.outcomes[3].state,'linked')
        assert.equal(later.retryAt,waiting.retryAt)
        await restart(undefined,true)
        await waitUntil(later.retryAt)
        const done = await send(path+'/process',browser,{})
        assert.equal(done.remaining,0)
        assert.equal(done.outcomes[0].trackingId,waiting.trackingId)
        assert.deepEqual(calls.filter(row => row.title === 'Synthetic Checkpoint').map(row => row.provider),
            ['KITSU','MANGAUPDATES','MANGAUPDATES'])
    }))

test('explicit emptiness alone enters automatic reading review', () =>
    withSite(async ({send,account}) => {
        const {browser,website,owner} = await account('queue')
        const batch = await send(batches,browser,input(capture('Synthetic Empty 1',1),
            capture('Synthetic Other 2',2),capture('Synthetic Incomplete 3',3)),202)
        const done = await send(batches+'/'+batch.batchId+'/process',browser,{})
        assert.deepEqual((await Queue.find({state:'pending'}).lean()).map(row => row.title),['Synthetic Empty 1'])
        assert.deepEqual(done.outcomes.map(row => row.resolution),['no-match','incomplete','incomplete'])
        await User.updateOne({_id:owner},{$set:{role:'ADMIN'}})
        const [entry] = (await send('/api/admin/reading-review',website)).rows
        assert.doesNotMatch(JSON.stringify(entry),/mangak|sourceKey|trackingId|resume|owner/i)
        const canonicalId = (await send(api+'/mutations',website,{
            type:'identity',baseRevision:0,media:{shared:true,kind:'MANGA',title:entry.title},
        })).results[0].id
        const result = await send('/api/admin/reading-review/'+entry.id,website,{action:'link',canonicalId})
        assert.equal(result.state,'linked')
        const saved = await send(api+'/reading-inventory/'+done.outcomes[0].trackingId+'?savedWorkRevision=1',browser)
        assert.equal(saved.binding.mediaId,canonicalId)
        assert.equal(saved.rows[0].resumeUrl,accountSave.readingBatch.captures[0].source.resumeUrl)
    }))

test('account list and fresh choices retain exact owner progress after concurrent writes', () =>
    withSite(async ({account,send,restart}) => {
        const a = await account('reader'), b = await account('visitor')
        const batch = await send(batches,a.browser,accountSave.readingBatch,202)
        const [row] = (await send(batches+'/'+batch.batchId+'/process',a.browser,{})).outcomes
        const path = '/api/work-tracking/'+row.mediaId
        const {editionReview} = await send(path,a.website)
        assert.equal(editionReview.choices.length,6)
        const pick = {batchId:batch.batchId,sourceKey:row.sourceKey,choiceId:editionReview.choices[4].choiceId,
            baseEvidenceRevision:row.evidenceRevision,trackingRevision:row.saved.trackingRevision,mediaRevision:row.saved.mediaRevision}
        await send(path+'/review',b.website,pick,404)
        await send(path+'/review',a.browser,pick,403)
        const progress = api+'/reading-inventory/'+row.trackingId+'/sources/'+row.sourceKey+'/progress'
        const update = {...readingProgressRequest,baseSourceRevision:1,baseTrackingRevision:row.saved.trackingRevision}
        const other = {...update,observation:{...update.observation,resumeChapter:'37',
            resumeUrl:update.observation.resumeUrl.replace('chapter-36','chapter-37')}}
        const results = await Promise.allSettled([send(progress,a.browser,update),send(progress,a.browser,other)])
        const accepted = results.filter(r => r.status === 'fulfilled')
        assert.equal(accepted.length,1)
        assert.match(results.find(r => r.status === 'rejected').reason.message,/revision_conflict/)
        const latest = accepted[0].value.binding
        const url = latest.tracking.resumeChapter === '36' ? update.observation.resumeUrl : other.observation.resumeUrl
        const profile = '/api/profile/reader'
        const own = await send(profile,a.website)
        assert.equal(own.rows[0].reading,undefined)
        assert.ok(!JSON.stringify(own).includes(url))
        for (const token of [null,b.website]) {
            assert.doesNotMatch(JSON.stringify(await send(profile,token)),/mangak|sourceKey|chapter-3|reviewBatchId/i)
        }
        assert.deepEqual(await send(path,b.website),{binding:null})
        await send(path+'/review',a.website,pick,409)
        const fresh = {...pick,trackingRevision:latest.trackingRevision}
        const selected = await send(path+'/review',a.website,fresh)
        assert.equal(selected.binding.trackingId,row.trackingId)
        assert.equal(selected.binding.tracking.resumeChapter,latest.tracking.resumeChapter)
        await restart()
        assert.deepEqual(await send(path+'/review',a.website,fresh),selected)
        assert.equal((await send('/api/work-tracking/'+selected.binding.mediaId,a.website)).resume.url,url)
        assert.equal((await send(batches+'/'+batch.batchId,a.browser)).outcomes[0].state,'linked')
        assert.equal(await Item.countDocuments({user:a.owner}),1)
    }))

test('configuration, authentication and outage have distinct actions and stay out of automatic review', () =>
    withSite(async ({send,account,restart,calls}) => {
        const {browser} = await account('operator')
        const stage = async (title,k) => {
            const batch = await send(batches,browser,input(capture(title,k)),202)
            return (await send(batches+'/'+batch.batchId+'/process',browser,{})).outcomes[0]
        }
        const auth = await stage('Synthetic Authentication',1)
        const outage = await stage('Synthetic Outage',2)
        assert.equal(auth.resolution,'authentication-required')
        assert.equal(auth.nextAction,'authenticate-provider')
        assert.equal(outage.reason,'unavailable')
        assert.equal(outage.nextAction,'wait-until-retry')
        await restart('')
        const disabled = await stage('Synthetic Direct 1',3)
        assert.equal(disabled.nextAction,'configure-providers')
        assert.ok([disabled,auth,outage].every(row => row.state === 'deferred' && row.saved && row.retryAt))
        assert.equal(calls.length,2)
        assert.equal(await Queue.countDocuments(),0)
    }))

test('choosing an already tracked edition rejects the merge and keeps both personal records', () =>
    withSite(async ({account,send}) => {
        const {browser,website,owner} = await account('editions')
        await User.updateOne({_id:owner},{$set:{role:'ADMIN'}})
        const title = 'Synthetic Editions'
        const editions = []
        for (const name of ['One','Two']) {
            const response = await send(api+'/mutations',website,{type:'identity',baseRevision:0,
                media:{shared:true,kind:'MANGA',title,publication:{editionDetails:{creators:[name]}}}})
            editions.push(response.results[0].id)
        }
        const targetPath = '/api/work-tracking/'+editions[0]
        const existing = await send(targetPath,website,{baseRevision:0,patch:{rating:8,resumeChapter:'71'}},200,undefined,'PUT')
        const batch = await send(batches,browser,accountSave.readingBatch,202)
        const path = batches+'/'+batch.batchId
        const [row] = (await send(path+'/process',browser,{})).outcomes
        const pick = {sourceKey:row.sourceKey,choiceId:row.choices.find(c => c.mediaId === editions[0]).choiceId,
            baseEvidenceRevision:row.evidenceRevision,trackingRevision:row.saved.trackingRevision,mediaRevision:row.saved.mediaRevision}
        assert.equal((await send(path+'/review',browser,pick,409)).code,'duplicate_tracking')
        assert.deepEqual((await send(targetPath,website)).binding,existing.binding)
        const pending = await send('/api/work-tracking/'+row.mediaId,website)
        assert.equal(pending.binding.tracking.resumeChapter,'35')
        assert.equal(pending.editionReview.choices.length,2)
        assert.equal(await Item.countDocuments({user:owner}),2)
    }))

test('a provider time budget resumes at the first unacknowledged alias', async t => {
    const providers = require('../services/readingBatchProviders')
    const connector = require('../providers/readingCatalog')
    const cooldown = require('../models/readingProviderCooldown')
    const previous = process.env.OMNILIST_READING_BATCH_PROVIDERS
    const authorized = process.env.OMNILIST_READING_BATCH_ANILIST_AUTHORIZED
    t.after(() => {
        if (previous === undefined) delete process.env.OMNILIST_READING_BATCH_PROVIDERS
        else process.env.OMNILIST_READING_BATCH_PROVIDERS = previous
        if (authorized === undefined) delete process.env.OMNILIST_READING_BATCH_ANILIST_AUTHORIZED
        else process.env.OMNILIST_READING_BATCH_ANILIST_AUTHORIZED = authorized
    })
    process.env.OMNILIST_READING_BATCH_PROVIDERS = 'KITSU'
    delete process.env.OMNILIST_READING_BATCH_ANILIST_AUTHORIZED
    let time = Date.now(), lookup
    const calls = []
    t.mock.method(Date,'now',() => time)
    t.mock.method(cooldown,'findOne',() => ({lean:async () => null}))
    t.mock.method(connector,'lookupReadingProviders',async ({title}) => {
        calls.push(title)
        time += 10001
        return {state:'unmatched',candidates:[],providers:[{provider:'KITSU',state:'unmatched'}]}
    })
    const run = () => providers.fallback({},{names:['Primary','Alternate']},{compare:() => ({state:'miss'})},
        {lookup,checkpoint:async value => { lookup = structuredClone(value) }})
    assert.equal((await run()).reason,'provider-budget')
    assert.equal(lookup.next,1)
    assert.deepEqual((await run()).confirmedEmptyProviders,['KITSU'])
    assert.deepEqual(calls,['Primary','Alternate'])
})
