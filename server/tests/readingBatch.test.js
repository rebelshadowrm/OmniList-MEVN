const {test} = require('node:test')
const assert = require('node:assert/strict')
const {fork} = require('node:child_process')
const {createHash, randomUUID} = require('node:crypto')
const {once} = require('node:events')
const {mkdtemp, rm} = require('node:fs/promises')
const {tmpdir} = require('node:os')
const {join} = require('node:path')
const {setTimeout:delay} = require('node:timers/promises')
const mongoose = require('mongoose')
const {MongoMemoryReplSet} = require('mongodb-memory-server-core')
const Device = require('../models/companionDevice')
const Batch = require('../models/readingBatch')
const Cooldown = require('../models/readingProviderCooldown')
const Entity = require('../models/catalogEntity')
const Item = require('../models/mediaListItem')
const User = require('../models/user/user')
const {generateAccessToken} = require('../security/authenticateUser')

const prefix = '/api/companion/v1'
const path = prefix + '/reading-batches'
const hash = value => createHash('sha256').update(value).digest('hex')
const capture = (title, key = title) => ({
    sourceKey:hash(key), title, medium:'MANGA',
    source:{resumeUrl:'https://reader.example.test/series/fixture/chapter/12.5',
        series:'fixture', chapterPattern:'^/series/([^/]+)/chapter/([^/]+)$'},
    progress:{resumeChapter:'12.5', completedChapter:'12', observedAt:'2026-12-04T20:30:00.000Z'},
})

test('Website reading batches stage and resume across processes, resolve, and keep source data private', {timeout:90_000}, async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'omnilist-reading-batch-'))
    process.env.MONGOMS_RUNTIME_DOWNLOAD = 'false'
    process.env.ACCESS_TOKEN_SECRET = randomUUID()
    process.env.REFRESH_TOKEN_SECRET = randomUUID()
    let replica, server, base, log = ''
    const calls = []
    const start = async ({holdTitle = '', rateLimit = true, aniList = false, providers = 'KITSU,MANGAUPDATES'} = {}) => {
        server = fork(require.resolve('../index'), [], {
            cwd, execArgv:['--require', require.resolve('./fixtures/readingBatchReplay.cjs')], silent:true,
            env:{SystemRoot:process.env.SystemRoot, PATH:process.env.PATH, TEMP:process.env.TEMP,
                HOST:'127.0.0.1', PORT:'0', MONGODB_URI:replica.getUri(),
                ACCESS_TOKEN_SECRET:process.env.ACCESS_TOKEN_SECRET, REFRESH_TOKEN_SECRET:process.env.REFRESH_TOKEN_SECRET,
                OMNILIST_READING_BATCH_PROVIDERS:providers, FIXTURE_HOLD_TITLE:holdTitle,
                FIXTURE_KEEP_RATE_LIMIT:rateLimit ? '1' : '0', OMNILIST_READING_BATCH_ANILIST_AUTHORIZED:aniList ? '1' : '0'},
        })
        server.stderr.on('data', chunk => { log += chunk })
        server.on('message', msg => { if (msg.provider) calls.push(msg) })
        const [message] = await Promise.race([once(server, 'message'),
            once(server, 'exit').then(code => { throw new Error('Website exited ' + code + ' ' + log) })])
        base = 'http://127.0.0.1:' + message.port
    }
    const stop = async () => {
        if (server?.exitCode === null && server?.signalCode === null) {
            const stopped = once(server, 'exit')
            server.kill('SIGKILL')
            await stopped
        }
        server = undefined
    }
    const send = async (route, token, body, requestKey = randomUUID(), method = body === undefined ? 'GET' : 'POST') => {
        const response = await fetch(base + route, {method, headers:{'Content-Type':'application/json',
            'Idempotency-Key':requestKey, ...(token && {Authorization:'Bearer ' + token})},
        body:body === undefined ? undefined : JSON.stringify(body), signal:AbortSignal.timeout(20_000)})
        return {status:response.status, body:await response.json(), headers:response.headers}
    }
    const ok = async (...args) => {
        const result = await send(...args)
        assert.equal(result.status, 200, JSON.stringify(result.body) + ' ' + log)
        return result.body
    }
    const issue = async (owner, clientId = 'omnilist-browser') => {
        const device = await Device.create({owner, clientId, state:'active', sessionVersion:0, expiresAt:new Date(Date.now() + 300_000)})
        return generateAccessToken({_id:owner, sessionVersion:0}, {deviceSessionId:device.id})
    }
    const register = async name => {
        const credentials = {email:name + '@example.test', password:'fixture-only-password'}
        const response = await send('/api/register', null, credentials)
        assert.equal(response.status, 201)
        const login = () => ok('/api/login', null, credentials)
        return {id:response.body._id, website:(await login()).accessToken, login}
    }
    const stage = async (token, captures, requestKey, allowProviders = true) => {
        const result = await send(path, token, {allowProviders, captures}, requestKey)
        assert.equal(result.status, 202, JSON.stringify(result.body) + ' ' + log)
        assert.equal(result.headers.get('cache-control'), 'private, no-store')
        assert.equal(result.headers.get('location'), path + '/' + result.body.batchId)
        return result.body
    }
    const processBatch = (batch, token) => ok(path + '/' + batch.batchId + '/process', token, {})
    const finish = async (batch, token) => {
        for (let i = 0; i < 12 && batch.remaining && !batch.retryAt; i++) batch = await processBatch(batch, token)
        return batch
    }
    const pub = id => prefix + '/catalog/public/' + id
    const source = (batch, item, token) => ok(path + '/' + batch.batchId + '/sources/' + item.sourceKey, token)
    const waitForCall = async title => {
        for (let i = 0; i < 100 && !calls.some(call => call.title === title); i++) await delay(25)
        assert.ok(calls.some(call => call.title === title), log)
    }
    try {
        replica = await MongoMemoryReplSet.create({replSet:{count:1, dbName:'omnilist_reading_batch_disposable', ip:'127.0.0.1'}})
        assert.match(replica.getUri(), /^mongodb:\/\/127\.0\.0\.1:/)
        await mongoose.connect(replica.getUri())
        await start({holdTitle:'Cold Fixture'})
        const alice = await register('batch-alice')
        const bob = await register('batch-bob')
        assert.equal(await Entity.countDocuments(), 0)
        const a = await issue(alice.id), b = await issue(bob.id)
        const good = capture('Cold Fixture')
        good.creators = [{name:'Private Fixture Creator', role:'writer'}]
        good.synopsis = 'Private fixture description'
        const wrong = capture('Wrong Format Fixture')
        const unknown = capture('Uncataloged Fixture')
        unknown.source = {resumeUrl:'https://reader.example.test/odd?cursor=private#current',
            series:'unverified', chapterPattern:'^unverified$'}
        const limited = capture('Rate Limited Fixture')
        const input = {allowProviders:true, captures:[good, wrong, unknown, limited]}
        assert.equal((await send(path, null, input)).status, 401)
        assert.equal((await send(path, alice.website, input)).status, 403)
        assert.equal((await send(path, await issue(alice.id, 'omnilist-desktop'), input)).status, 403)
        for (const invalid of [{...input, owner:bob.id}, {captures:[good, good]},
            {captures:[{...good, title:'https://reader.example.test/title'}]},
            {captures:Array.from({length:1001}, (_, i) => capture('Example', String(i)))}]) {
            assert.equal((await send(path, a, invalid)).status, 400)
        }
        assert.equal((await send(path, a, {captures:[], padding:'x'.repeat(4 * 1024 * 1024)})).status, 413)
        const requestKey = randomUUID()
        const batch = await stage(a, input.captures, requestKey)
        assert.equal(batch.state, 'staged')
        assert.equal(batch.total, 4)
        assert.equal(calls.length, 0)
        assert.equal(await Item.countDocuments(), 0)
        assert.deepEqual(await stage(a, input.captures, requestKey), batch)
        assert.equal((await send(path, a, {captures:[wrong]}, requestKey)).status, 409)
        assert.equal((await send(path + '/' + batch.batchId, b)).status, 404)
        assert.equal((await send(path + '/' + batch.batchId + '/process', b, {})).status, 404)
        assert.equal((await send(path + '/' + batch.batchId + '/sources/' + good.sourceKey, b)).status, 404)
        assert.equal((await send(path + '/' + batch.batchId + '/review', b, {sourceKey:good.sourceKey, choiceId:'keep-private'})).status, 404)

        const failedRequest = processBatch(batch, a).then(() => null, error => error)
        await waitForCall('Cold Fixture')
        const lease = await ok(path + '/' + batch.batchId, a)
        assert.equal(lease.state, 'processing')
        assert.equal((await processBatch(batch, a)).state, 'processing')
        await stop()
        assert.ok(await failedRequest instanceof Error)
        await start()
        const a2 = await issue(alice.id)
        // Age the real interrupted lease to exercise recovery without waiting two minutes.
        await Batch.updateOne({_id:batch.batchId}, {$set:{'lease.until':new Date(0)}})
        assert.equal((await ok(path + '/' + batch.batchId, a2)).state, 'staged')
        const firstChunk = await processBatch(batch, a2)
        assert.ok(firstChunk.remaining >= 1, 'one processing request must leave the fourth capture unprocessed')
        assert.equal(firstChunk.outcomes[0].state, 'linked')

        // Respect the real connector gap while advancing the disposable batch.
        let done = firstChunk
        for (let i = 0; i < 4 && done.outcomes.slice(1, 3).some(row => ['queued','deferred'].includes(row.state)); i++) {
            await delay(2_050)
            done = await processBatch(batch, a2)
        }
        const [linked, fallback, tentative, deferred] = done.outcomes
        assert.equal(linked.state, 'linked')
        assert.equal(fallback.state, 'linked')
        assert.equal(tentative.state, 'tentative')
        assert.equal(deferred.state, 'deferred')
        assert.ok(new Date(deferred.retryAt) > new Date())
        assert.equal(await Entity.countDocuments({provisionalOwner:null}), 2)
        assert.equal((await send(pub(tentative.mediaId))).status, 404)
        assert.equal((await ok(pub(linked.mediaId))).title, 'Cold Fixture')
        const fallbackPage = await ok(pub(fallback.mediaId))
        assert.match(fallbackPage.publication.references[0].url, /mangaupdates\.com/)
        assert.ok(fallbackPage.title.length > 240)
        assert.match(fallbackPage.title, /before the First Snow$/)
        assert.equal(fallbackPage.aliases[0].title, wrong.title)
        assert.equal(calls.filter(call => call.title === 'Rate Limited Fixture' && call.provider === 'MANGAUPDATES').length, 0)
        assert.equal((await source(batch, unknown, a2)).capture.source.resumeUrl, unknown.source.resumeUrl)
        assert.equal((await source(batch, unknown, a2)).capture.source.chapterPattern, undefined)
        const inventory = (await ok(prefix + '/reading-inventory/' + linked.trackingId, a2)).rows[0]
        assert.equal(inventory.resumeUrl, good.source.resumeUrl)
        assert.equal(inventory.pattern, good.source.chapterPattern)
        assert.equal(inventory.progress.completedChapter, '12')
        assert.doesNotMatch(JSON.stringify(calls), /reader\.example|Private Fixture|12\.5|batch-alice/)
        assert.ok(calls.every(call => !call.body || Object.keys(JSON.parse(call.body)).sort().join(',') === 'perpage,search'))

        const signedIn = await alice.login()
        const synced = await ok(prefix + '/sync', signedIn.accessToken)
        assert.match(JSON.stringify(synced), new RegExp(linked.trackingId))
        assert.doesNotMatch(JSON.stringify(synced), /reader\.example/)
        const tracked = synced.changes.find(row => row.id === linked.trackingId)
        await ok(prefix + '/mutations', signedIn.accessToken, {type:'tracking', id:tracked.id,
            baseRevision:tracked.revision, patch:{status:'reading', rating:8, resumeChapter:'14'}})
        const callsBeforeWarm = calls.length
        assert.equal(await Item.countDocuments({user:bob.id}), 0)
        const warm = await finish(await stage(b, [capture('Cold Alias', 'bob-only-source')], requestKey), b)
        assert.equal(warm.outcomes[0].mediaId, linked.mediaId)
        assert.notEqual(warm.outcomes[0].trackingId, linked.trackingId)
        assert.equal(calls.length, callsBeforeWarm)
        const localBurst = Array.from({length:5}, (_, index) => capture('Cold Alias', 'warm-burst-' + index))
        const outsideProviderPrefix = capture('Unsearched Burst Fixture')
        const burst = await processBatch(await stage(b, [
            ...localBurst.slice(0, 3), outsideProviderPrefix, ...localBurst.slice(3),
        ]), b)
        assert.equal(burst.counts.linked, 5)
        assert.equal(burst.remaining, 1)
        assert.deepEqual(burst.outcomes[3], {sourceKey:outsideProviderPrefix.sourceKey, state:'queued'})
        assert.ok(burst.outcomes.filter(row => row.state === 'linked').every(row => row.trackingId === warm.outcomes[0].trackingId))
        assert.equal(calls.length, callsBeforeWarm)
        const longWarm = await finish(await stage(b, [capture(wrong.title, 'bob-long-title-source')]), b)
        assert.equal(longWarm.outcomes[0].mediaId, fallback.mediaId)
        assert.equal((await ok(prefix + '/reading-inventory/' + longWarm.outcomes[0].trackingId, b)).rows[0].resumeUrl,
            wrong.source.resumeUrl)
        assert.equal(calls.length, callsBeforeWarm)
        const repeat = await finish(await stage(a2, [good]), a2)
        assert.equal(repeat.outcomes[0].trackingId, linked.trackingId)
        const updated = {...good, source:{resumeUrl:'https://reader.example.test/episode?exact=private'},
            progress:{resumeChapter:'13', completedChapter:'12.5', observedAt:'2026-12-04T20:45:00.000Z'}}
        await finish(await stage(a2, [updated]), a2)
        await finish(await stage(a2, [good]), a2)
        const latest = (await ok(prefix + '/reading-inventory/' + linked.trackingId, a2)).rows[0]
        assert.equal(latest.resumeUrl, updated.source.resumeUrl)
        assert.equal(latest.progress.completedChapter, '12.5')
        assert.equal(calls.length, callsBeforeWarm)
        assert.equal(await Item.countDocuments({user:alice.id, mediaIdentityId:linked.mediaId}), 1)
        assert.equal(await Entity.countDocuments({provisionalOwner:null}), 2)
        const preserved = (await ok(prefix + '/sync', signedIn.accessToken)).changes.find(row => row.id === linked.trackingId)
        assert.equal(preserved.value.rating, 8)
        assert.equal(preserved.value.resumeChapter, '14')

        await User.updateOne({_id:alice.id}, {$set:{role:'ADMIN'}})
        const shared = async (creator, role) => (await ok(prefix + '/mutations', (await alice.login()).accessToken, {
            type:'identity', baseRevision:0, media:{shared:true, title:'Two Editions', kind:'MANGA',
                publication:{editionDetails:{creators:[creator], creatorCredits:[{name:creator, role}]}}},
        })).results[0].id
        const editionA = await shared('Shared Creator', 'writer')
        const editionB = await shared('Shared Creator', 'artist')
        const tie = capture('Two Editions')
        const clear = {...capture('Two Editions', 'with-role'), creators:[{name:'Shared Creator', role:'artist'}]}
        const conflict = await finish(await stage(b, [tie, clear]), b)
        assert.equal(calls.length, callsBeforeWarm)
        const [review, disambiguated] = conflict.outcomes
        assert.equal(review.state, 'review')
        assert.equal(review.reason, 'multiple-candidates')
        assert.equal(disambiguated.mediaId, editionB)
        assert.equal((await send(pub(review.mediaId))).status, 404)
        assert.deepEqual(new Set(review.choices.map(choice => choice.mediaId)), new Set([editionA, editionB]))
        const pick = {sourceKey:tie.sourceKey, choiceId:review.choices.find(choice => choice.mediaId === editionA).choiceId}
        const reviewPath = path + '/' + conflict.batchId + '/review'
        assert.equal((await send(reviewPath, a2, pick)).status, 404)
        assert.equal((await send(reviewPath, b, {...pick, choiceId:'forged-choice'})).status, 409)
        const applied = await ok(reviewPath, b, pick)
        assert.equal(applied.mediaId, editionA)
        assert.equal(applied.trackingId, review.trackingId)
        assert.deepEqual(await ok(reviewPath, b, pick), applied)
        assert.equal((await ok(prefix + '/reading-inventory/' + applied.trackingId, b)).rows[0].resumeUrl, tie.source.resumeUrl)
        const keepPrivate = await finish(await stage(a2, [capture('Two Editions', 'keep-this-private')]), a2)
        const kept = await ok(path + '/' + keepPrivate.batchId + '/review', a2,
            {sourceKey:keepPrivate.outcomes[0].sourceKey, choiceId:'keep-private'})
        assert.equal(kept.state, 'tentative')
        assert.equal(kept.reason, 'kept-private')
        assert.equal((await send(pub(kept.mediaId))).status, 404)

        const duplicate = await finish(await stage(a2, [capture('Two Editions', 'existing-target')]), a2)
        const pending = duplicate.outcomes[0]
        assert.equal(pending.state, 'review')
        const imported = await ok(prefix + '/imports', a2, {
            rows:[{media:{id:editionB}, baseRevision:0, patch:{rating:9, resumeChapter:'21'}}],
        })
        const reassigned = await ok(path + '/' + duplicate.batchId + '/review', a2, {
            sourceKey:pending.sourceKey, choiceId:pending.choices.find(choice => choice.mediaId === editionB).choiceId,
        })
        assert.equal(reassigned.trackingId, imported.results[0].id)
        const recoveredSource = (await ok(prefix + '/reading-inventory/' + reassigned.trackingId, a2)).rows[0]
        assert.equal(recoveredSource.progress.resumeChapter, '12.5')
        assert.equal(recoveredSource.retained.resumeChapter, '12.5')
        const targetTracking = (await ok(prefix + '/sync', a2)).changes.find(row => row.id === reassigned.trackingId)
        assert.equal(targetTracking.value.resumeChapter, '21')
        assert.equal(targetTracking.value.rating, 9)

        assert.ok(await Cooldown.exists({_id:'KITSU', until:{$gt:new Date()}}))
        await stop()
        await start({rateLimit:false})
        const underCooldown = await processBatch(await stage(b, [capture('Another Fixture')]), b)
        assert.equal(underCooldown.outcomes[0].state, 'deferred')
        assert.equal(calls.length, callsBeforeWarm, 'restart must honor the persisted provider cooldown')
        await Cooldown.updateOne({_id:'KITSU'}, {$set:{until:new Date(0)}})
        await Batch.updateOne({_id:batch.batchId}, {$set:{'rows.3.retryAt':new Date(0)}})
        const recovered = await processBatch(batch, a2)
        assert.equal(recovered.state, 'complete')
        assert.equal(recovered.outcomes[3].state, 'linked')
        assert.equal(calls.at(-1).title, limited.title)

        await delay(2_050)
        const providerTie = await finish(await stage(b, [capture('Connector Tie Fixture')]), b)
        const providerReview = providerTie.outcomes[0]
        assert.equal(providerReview.state, 'review')
        assert.equal(providerReview.choices.length, 2)
        const beforeSelection = await Entity.countDocuments({provisionalOwner:null})
        const picked = await ok(path + '/' + providerTie.batchId + '/review', b, {
            sourceKey:providerReview.sourceKey, choiceId:providerReview.choices[1].choiceId,
        })
        assert.equal(picked.trackingId, providerReview.trackingId)
        assert.equal((await ok(pub(picked.mediaId))).externalRefs[0].externalId, '7105')
        assert.equal(await Entity.countDocuments({provisionalOwner:null}), beforeSelection + 1)

        await stop()
        await start({aniList:true})
        const preferred = await finish(await stage(b, [capture('Authorized Fixture')]), b)
        assert.equal(preferred.outcomes[0].state, 'linked')
        assert.deepEqual(calls.filter(call => call.title === 'Authorized Fixture').map(call => call.provider), ['ANILIST'])

        const queue = '/api/admin/reading-review'
        const adminToken = (await alice.login()).accessToken
        assert.equal((await send(queue)).status, 401)
        assert.equal((await send(queue, bob.website)).status, 403)
        assert.equal((await send(queue, a2)).status, 403, 'Browser bearer cannot administer reviews')
        const initialQueue = (await ok(queue, adminToken)).rows
        assert.deepEqual(initialQueue.map(row => row.title), [unknown.title])
        assert.deepEqual(initialQueue[0].providers, ['KITSU', 'MANGAUPDATES'])
        assert.doesNotMatch(JSON.stringify(initialQueue), /reader\.example|sourceKey|provisionalId|trackingId|owner|12\.5/)
        assert.equal((await send(queue + '/' + initialQueue[0].id, bob.website)).status, 403)
        assert.equal((await send(queue + '/' + initialQueue[0].id, bob.website, {action:'review'})).status, 403)

        await stop()
        await start({providers:'KITSU'})
        const outage = await processBatch(await stage(b, [capture('Unavailable Review Fixture')]), b)
        assert.equal(outage.outcomes[0].state, 'deferred')
        assert.equal(outage.outcomes[0].reason, 'unavailable')
        const optedOut = await finish(await stage(b, [capture('Not Requested Fixture')], randomUUID(), false), b)
        assert.equal(optedOut.outcomes[0].reason, 'providers-not-requested')
        assert.deepEqual((await ok(queue, adminToken)).rows, initialQueue)

        await delay(2_050)
        const first = {...capture('New Canonical Fixture', 'maintainer-source-one'), aliases:['New Canonical Alias']}
        const second = capture(first.title, 'maintainer-source-two')
        let forReview = await finish(await stage(b, [first, second]), b)
        for (let i = 0; i < 3 && forReview.remaining; i++) {
            await delay(2_050)
            forReview = await processBatch(forReview, b)
        }
        assert.equal(forReview.counts.tentative, 2)
        const [firstOutcome, secondOutcome] = forReview.outcomes
        const rated = (await ok(prefix + '/sync', b)).changes.find(row => row.id === firstOutcome.trackingId)
        await ok(prefix + '/mutations', bob.website, {type:'tracking', id:rated.id,
            baseRevision:rated.revision, patch:{rating:9, status:'reading', progress:12}})
        assert.equal((await ok(prefix + '/reading-inventory/' + rated.id, b)).rows[0].resumeUrl, first.source.resumeUrl)
        await finish(await stage(b, [first]), b)
        const pendingReviews = (await ok(queue, adminToken)).rows.filter(row => row.title === first.title)
        assert.equal(pendingReviews.length, 2)
        const firstReview = pendingReviews.find(row => row.aliases.includes(first.aliases[0]))
        const secondReview = pendingReviews.find(row => row.id !== firstReview.id)
        const detail = queue + '/' + firstReview.id
        assert.equal((await send(detail)).status, 401)
        assert.deepEqual(await ok(detail, adminToken), firstReview)
        assert.doesNotMatch(JSON.stringify(firstReview), /reader\.example|chapterPattern|resume|trackingId|sourceKey/)

        const canonicalId = (await ok(prefix + '/mutations', adminToken, {
            type:'identity', baseRevision:0, media:{shared:true, title:first.title, kind:'MANGA'},
        })).results[0].id
        const pagesBeforeLink = await Entity.countDocuments({provisionalOwner:null})
        const action = {action:'link', canonicalId}
        assert.equal((await send(detail, adminToken, {action:'link', canonicalId:editionA})).body.code, 'incompatible_canonical')
        assert.equal((await send(detail, adminToken, {action:'link', canonicalId:firstOutcome.mediaId})).body.code, 'incompatible_canonical')
        const liveTracking = (await ok(prefix + '/sync', b)).changes.find(row => row.id === rated.id)
        const exactPath = prefix + '/reading-resume/' + rated.id
        await ok(exactPath, b, {confirmed:true, baseRevision:liveTracking.revision, sourceRevision:0,
            resume:{url:first.source.resumeUrl, chapter:first.progress.resumeChapter,
                source:{origin:'https://reader.example.test', series:first.source.series, pattern:first.source.chapterPattern}}})
        assert.equal((await send(detail, adminToken, action)).body.code, 'reading_requires_owner_review')
        const exact = await ok(exactPath, b)
        assert.equal(exact.state, 'exact')
        assert.equal(exact.resume.url, first.source.resumeUrl)
        await ok(exactPath, b, {confirmed:true, baseRevision:liveTracking.revision, sourceRevision:exact.sourceRevision, resume:null})
        const linkResult = await ok(detail, adminToken, action)
        assert.equal(linkResult.state, 'linked')
        assert.equal(linkResult.canonicalId, canonicalId)
        assert.deepEqual(await ok(detail, adminToken, action), linkResult)
        const secondDetail = queue + '/' + secondReview.id
        assert.equal((await send(secondDetail, adminToken, action)).body.code, 'duplicate_tracking')
        assert.equal((await ok(secondDetail, adminToken)).state, 'pending')
        const reviewed = await ok(secondDetail, adminToken, {action:'review'})
        assert.equal(reviewed.state, 'reviewed')
        assert.deepEqual(await ok(secondDetail, adminToken, {action:'review'}), reviewed)
        assert.equal((await send(secondDetail, adminToken, action)).status, 409)
        assert.equal(await Entity.countDocuments({provisionalOwner:null}), pagesBeforeLink)

        await stop()
        await start({providers:''})
        const beforeDisabled = await Item.countDocuments({user:bob.id})
        const disabled = await finish(await stage(b, [capture('Disabled Review Fixture')]), b)
        assert.equal(disabled.outcomes[0].state, 'deferred')
        assert.equal(disabled.outcomes[0].reason, 'providers-disabled')
        assert.ok(new Date(disabled.retryAt) > new Date())
        assert.equal(disabled.outcomes[0].trackingId, undefined)
        assert.equal(await Item.countDocuments({user:bob.id}), beforeDisabled)
        assert.deepEqual((await ok(queue, adminToken)).rows, initialQueue)
        assert.deepEqual(await ok(detail, adminToken), linkResult)
        assert.deepEqual(await ok(secondDetail, adminToken), reviewed)
        const records = (await ok(prefix + '/sync', b)).changes
        const afterLink = records.find(row => row.id === firstOutcome.trackingId).value
        assert.equal(afterLink.media.id, canonicalId)
        assert.equal(afterLink.rating, 9)
        assert.equal(afterLink.status, 'reading')
        assert.equal(afterLink.progress, 12)
        assert.equal(afterLink.completedChapter, first.progress.completedChapter)
        assert.equal(afterLink.resumeChapter, first.progress.resumeChapter)
        assert.equal(records.find(row => row.id === secondOutcome.trackingId).value.media.provisional, true)
        const linkedInventory = (await ok(prefix + '/reading-inventory/' + firstOutcome.trackingId, b)).rows[0]
        assert.equal(linkedInventory.resumeUrl, first.source.resumeUrl)
        assert.equal(linkedInventory.pattern, first.source.chapterPattern)
        assert.equal((await send(prefix + '/reading-inventory/' + firstOutcome.trackingId, a2)).status, 404)
        assert.doesNotMatch(JSON.stringify(await ok(pub(canonicalId))), /reader\.example|chapterPattern|trackingId/)
        assert.equal(await Item.countDocuments({user:bob.id, companionPrivate:true, mediaIdentityId:canonicalId}), 1)
    } finally {
        await stop()
        await mongoose.disconnect()
        await replica?.stop()
        await rm(cwd, {recursive:true, force:true})
    }
})
