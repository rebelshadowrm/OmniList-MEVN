const assert = require('node:assert/strict')
const {test} = require('node:test')
const {randomUUID} = require('node:crypto')
const {withSite,api,batches} = require('./fixtures/recoverySite.cjs')
const {accountSave:fixture} = require('../../shared/companion/v1/fixtures/saved-work-v1.synthetic.json')
const {expected} = fixture

test('shared companion examples survive lost acknowledgments, restart, fallback and account isolation', () =>
    withSite(async ({account,send,restart,loseStageResponse}) => {
        const a = await account('first'), b = await account('second')
        const {savedWork} = await send(api+'/capabilities')
        assert.equal(savedWork.revision,1)
        assert.ok(savedWork.readingBatch && savedWork.gameEnrollment && savedWork.gameSourceClaims.revision === 1)
        const key = randomUUID()
        const submit = () => send(batches,a.browser,fixture.readingBatch,202,key)
        // Lose the response at the client boundary AFTER the transaction has committed.
        await assert.rejects(loseStageResponse(a.browser,fixture.readingBatch,key),
            {name:'TimeoutError'})
        const [first,second] = await Promise.all([submit(),submit()])
        assert.equal(first.batchId,second.batchId)
        const path = batches+'/'+first.batchId
        await send(path,b.browser,undefined,404)
        await send(path+'/process',a.browser,{})
        const [review] = (await send(path,a.browser)).outcomes
        assert.partialDeepStrictEqual(review,expected.provider)
        assert.equal(review.choices.length,6)
        const {trackingId,mediaId} = review.saved
        assert.partialDeepStrictEqual(review.saved.tracking,expected.ownerTracking)
        const page = await send('/api/catalog/works/'+mediaId)
        assert.partialDeepStrictEqual(page,expected.publicWork)
        assert.doesNotMatch(JSON.stringify(page),/mangak|resume|sourceKey|trackingId/i)
        const inventory = api+'/reading-inventory/'+trackingId
        const observations = inventory+'/sources/'+review.sourceKey+'/observations'
        await send(observations,b.browser,undefined,404)
        const events = async () => (await send(observations,a.browser)).observations.map(({eventKey,...event}) => event)
        assert.deepEqual(await events(),expected.privateObservations)
        const pick = {sourceKey:review.sourceKey,choiceId:review.choices.at(-1).choiceId,
            baseEvidenceRevision:review.evidenceRevision,mediaRevision:review.saved.mediaRevision,
            trackingRevision:review.saved.trackingRevision}
        const selected = await send(path+'/review',a.browser,pick)
        assert.equal(selected.resolution,expected.selected.resolution)
        assert.equal(selected.saved.providerRefs[0].externalId,expected.selected.externalId)
        assert.equal(selected.trackingId,trackingId)
        await restart()
        assert.deepEqual(await send(path+'/review',a.browser,pick),selected)
        assert.equal((await submit()).outcomes[0].trackingId,trackingId)
        assert.deepEqual(await events(),expected.privateObservations)
        const legacy = await send(batches,b.browser,fixture.legacyBatch,202)
        const [old] = (await send(batches+'/'+legacy.batchId+'/process',b.browser,{})).outcomes
        assert.partialDeepStrictEqual(old,expected.legacy)
        await send(api+'/catalog/public/'+old.mediaId,null,undefined,404)

        const game = expected.game
        const enroll = input => send(api+'/imports',a.desktop,input).then(data => data.results[0].outcome.saved)
        const saved = await enroll(fixture.gameImport)
        assert.equal(saved.workState,game.workState)
        assert.equal(saved.tracking.status,game.status)
        let number = 0
        for (const count of fixture.claimGroups) {
            const input = structuredClone(fixture.gameImport)
            const row = input.rows[0]
            row.patch.rating = 2
            row.media.externalRefs = Array.from({length:count},() => ({
                ...row.media.externalRefs[0],externalId:String(900000000001 + number++),
            }))
            const again = await enroll(input)
            assert.equal(again.trackingId,saved.trackingId)
            assert.equal(again.tracking.rating,game.rating)
            assert.deepEqual(again.providerRefs,[])
        }
        const claims = api+'/tracking/'+saved.trackingId+'/game-source-claims'
        await send(claims,b.desktop,undefined,404)
        let cursor
        const pages = [], ids = new Set()
        do {
            const page = await send(claims+(cursor ? '?after='+cursor : ''),a.desktop)
            pages.push(page.claims.length)
            for (const claim of page.claims) {
                assert.equal(claim.verification,game.verification)
                ids.add(claim.externalId)
            }
            cursor = page.next
        } while (cursor)
        assert.equal(ids.size,number)
        assert.deepEqual(pages,game.pages)
        assert.doesNotMatch(JSON.stringify(await send('/api/catalog/games/'+saved.mediaId)),/9000000000|unverified/)
        const update = {savedWorkRevision:1,existing:'update',rows:[{media:{id:saved.mediaId},
            trackingId:saved.trackingId,baseRevision:saved.trackingRevision,patch:{status:'completed'}}]}
        assert.equal((await enroll(update)).tracking.rating,game.rating)
        assert.equal((await send(api+'/imports',a.desktop,update,409)).code,expected.staleRevision)
    }))
