const {test} = require('node:test')
const assert = require('node:assert/strict')
const {fork} = require('node:child_process')
const {createHash, randomUUID} = require('node:crypto')
const {once} = require('node:events')
const {mkdtemp, readFile, rm} = require('node:fs/promises')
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
const {compare,compareCatalog,needsAliasCheck,termsFor} = require('../services/readingResolution')
const {catalogRef,catalogRefKeys} = require('../utils/entityRef')
const {startRecording,openReplay,sha256} = require('../scripts/readingConnectorTape.cjs')

const prefix = '/api/companion/v1'
const path = prefix + '/reading-batches'
const hash = value => createHash('sha256').update(value).digest('hex')
const capture = (title, key = title) => ({
    sourceKey:hash(key), title, medium:'MANGA',
    source:{resumeUrl:'https://reader.example.test/series/fixture/chapter/12.5',
        series:'fixture', chapterPattern:'^/series/([^/]+)/chapter/([^/]+)$'},
    progress:{resumeChapter:'12.5', completedChapter:'12', observedAt:'2026-12-04T20:30:00.000Z'},
})

test('serial provider IDs share one namespace and wide conflicts retain their size', () => {
    const manhwa = catalogRef({provider:'ANILIST',domain:'MANHWA',externalId:'120'})
    assert.equal(manhwa.key,'ANILIST:MANGA:120')
    assert.ok(catalogRefKeys(manhwa).includes('ANILIST:MANHWA:120'))
    assert.ok(!catalogRefKeys(manhwa).includes('ANILIST:ANIME:120'))
    const decision = compare(Array.from({length:6},(_,index)=>({title:'Synthetic title',id:String(index)})),
        {rankMetadata:true,aliases:[],creators:[]})
    assert.equal(decision.state,'review')
    assert.equal(decision.candidateCount,6)
    assert.equal(decision.choicesComplete,false)
    assert.deepEqual(decision.items,[])
})

test('bilingual credits compare within the same role without confusing different native names', () => {
    const author = name => ({name,role:'Author'})
    const candidate = (id, name) => ({id,title:'Fixture Comic',creators:[author(name)]})
    const terms = {rankMetadata:true,aliases:[],creators:[author('Example Name (가나다)')]}
    for (const spelling of ['Example Name','가나다','Other Transliteration (가나다)']) {
        assert.equal(compare([candidate('exact',spelling)],terms).state,'single')
    }
    const other = candidate('different','Example Name (라마바)')
    assert.equal(compare([other],terms).item.id,'different')
    assert.equal(compare([other,candidate('exact','가나다')],terms).item.id,'exact')
    const writer = {...other,creators:[{name:'Example Name',role:'Artist'}, author('Unrelated Writer')]}
    assert.equal(compare([writer,other],terms).reason,'conflicting-credits')
    assert.equal(compare([writer,candidate('exact','가나다')],terms).item.id,'exact')
    const descriptive = {...terms,creators:[author('Example Name (artist)')]}
    assert.equal(compare([candidate('plain','Example Name'),candidate('exact','Example Name (artist)')],descriptive).item.id,'exact')
})

test('conflicting source teams remain a choice across comics but exclude novels and unsupported rivals', () => {
    const author = name => ({name,role:'Author'})
    const item = (id,kind,name) => ({id,kind,title:'Fixture Title',creators:[author(name)]})
    const terms = {rankMetadata:true,kind:'MANHWA',aliases:[],creators:[author('First Author'),author('Second Author')]}
    const expected = item('first','MANHWA','First Author')
    const rival = item('second','MANGA','Second Author')
    const novel = item('novel','BOOK','Second Author')
    const stray = item('stray','MANGA','Unrelated Author')
    assert.equal(compareCatalog([expected,novel,stray],terms).item.id,'first')
    const conflict = compareCatalog([expected,rival,novel,stray],terms)
    assert.equal(conflict.reason,'conflicting-credits')
    assert.deepEqual(conflict.items.map(value=>value.id),['first','second'])
    const splitCredits = {...terms,aliases:['Second Public Title'],
        creators:[...terms.creators,{name:'First Author',role:'Artist'},{name:'Second Author',role:'Artist'}]}
    assert.equal(needsAliasCheck(expected,splitCredits),true)
    assert.equal(needsAliasCheck(expected,{...splitCredits,creators:splitCredits.creators.filter(value=>value.name==='First Author')}),false)
    assert.equal(needsAliasCheck(expected,{...splitCredits,aliases:[]}),false)
})

test('exact serial titles cross regional labels, but distinct comics remain a choice', () => {
    const terms = {rankMetadata:true,includeAllChoices:true,title:'Sunrise Notes',kind:'MANHWA',
        aliases:['Bright Journal'],creators:[]}
    const comic = {id:'first',title:terms.title,kind:'MANGA'}
    const rival = {id:'second',title:terms.title,kind:'MANHWA'}
    const prose = {...comic,id:'prose',kind:'BOOK'}
    const show = {...comic,id:'show',kind:'ANIME'}
    const oneshot = {...comic,id:'short',format:'one-shot'}
    assert.equal(compareCatalog([comic,prose,show,oneshot],terms).item,comic)
    assert.equal(compareCatalog([prose,show,oneshot],terms).state,'miss')
    assert.equal(compareCatalog([{...comic,title:'Sunrise Notes Returns'}],terms).state,'miss')
    assert.deepEqual(compareCatalog([rival,comic],terms).items,[rival,comic])
    const viaAlias = {...comic,title:terms.aliases[0]}
    assert.equal(compareCatalog([viaAlias],terms).item,viaAlias)
})

test('alias evidence can narrow six editions to two without taking the first hit', () => {
    const terms = {rankMetadata:true,includeAllChoices:true,title:'Ocean Signal',kind:'MANGA',
        aliases:['Maritime Radio'],creators:[]}
    const rows = Array.from({length:6},(_,id)=>({id,kind:terms.kind,title:terms.title,
        aliases:id===1 || id===4 ? terms.aliases : []}))
    assert.deepEqual(compareCatalog(rows,terms).items,[rows[1],rows[4]])
    assert.equal(compareCatalog(rows,{...terms,aliases:[]}).items.length,6)
    const credit = {role:'writer',name:'North Studio'}
    rows[4].creators = [credit]
    assert.equal(compareCatalog(rows,{...terms,creators:[credit]}).item,rows[4])
    const competing = {role:'writer',name:'Other Studio'}
    rows[5].creators = [competing]
    const split = compareCatalog(rows,{...terms,creators:[competing]})
    assert.equal(split.state,'review')
    assert.ok(split.items.includes(rows[5]) && split.items.includes(rows[1]))
})

test('alias-only retrieval distinguishes a shared name from several unique spellings', () => {
    const shared = Array.from({length:4},(_,n)=>({kind:'MANGA',title:'Story '+n,aliases:['Moon']}))
    const target = {kind:'MANHWA',title:'Midnight Garden',aliases:['The Last Gardener']}
    const terms = {rankMetadata:true,includeAllChoices:true,title:'Flowers at Midnight',
        aliases:['Moon',target.title,'The Last Gardener'],creators:[]}
    const rows = [...shared,target]
    assert.equal(compareCatalog(rows,terms).item,target)
    assert.equal(compareCatalog(rows,{...terms,aliases:['Moon',target.title,'Midnight Garden!']}).state,'review')
    assert.equal(compareCatalog(rows,{...terms,aliases:[...terms.aliases,'Story 2']}).state,'review')
    assert.equal(compareCatalog(rows,{...terms,title:'Story 2'}).state,'review')
    shared[1].creators=[{role:'artist',name:'A Studio'}]
    assert.equal(compareCatalog(rows,{...terms,creators:shared[1].creators}).state,'review')
})

test('reader origin mismatches need comic identity evidence, and upload labels are search-only', () => {
    const artist = name => ({name,role:'Artist'})
    const base = {rankMetadata:true,title:'Original Saga Comic',kind:'MANHWA',aliases:['原文題名'],creators:[artist('Known Artist')]}
    const visual = {kind:'MANHUA',title:'Original Saga',aliases:['原文題名']}
    assert.equal(compareCatalog([visual],base).item,visual)
    assert.equal(compareCatalog([{...visual,kind:'BOOK'}],base).state,'miss')
    assert.equal(compareCatalog([{...visual,oneShot:true}],base).state,'miss')
    assert.equal(compareCatalog([{...visual,aliases:[]}],base).state,'miss')
    const writerBacked = {...visual,creators:[artist('Known Artist')]}
    const bare = {...base,title:'Original Saga',aliases:[]}
    assert.equal(compareCatalog([writerBacked],bare).item,writerBacked)
    assert.equal(compareCatalog([{...visual,creators:[artist('Other Artist')]}],bare).state,'miss')
    assert.deepEqual(termsFor({...base,title:'Example (Reuploaded)'}).names,['Example (Reuploaded)','原文題名','Example'])
    assert.deepEqual(termsFor({...base,title:'Example (Remake)'}).names,['Example (Remake)','原文題名'])
})

test('Website reading batches stage and resume across processes, resolve, and keep source data private', {timeout:90_000}, async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'omnilist-reading-batch-'))
    process.env.ACCESS_TOKEN_SECRET = randomUUID()
    process.env.REFRESH_TOKEN_SECRET = randomUUID()
    const databaseName = 'omnilist_reading_batch_disposable'
    let replica, server, base, log = ''
    const calls = []
    const start = async ({holdTitle = '',rateLimit = true,aniList = false,providers = 'KITSU,MANGAUPDATES',details = false,tape} = {}) => {
        const preloads = ['--require',require.resolve('./fixtures/readingBatchReplay.cjs')]
        if (tape) preloads.push('--require',require.resolve('../scripts/replayReadingConnectorTape.cjs'))
        server = fork(require.resolve('../index'), [], {
            cwd, execArgv:preloads, silent:true,
            env:{SystemRoot:process.env.SystemRoot, PATH:process.env.PATH, TEMP:process.env.TEMP,
                HOST:'127.0.0.1', PORT:'0', MONGODB_URI:replica.getUri(databaseName),
                OMNILIST_SITE_ORIGIN:'http://127.0.0.1',
                ACCESS_TOKEN_SECRET:process.env.ACCESS_TOKEN_SECRET, REFRESH_TOKEN_SECRET:process.env.REFRESH_TOKEN_SECRET,
                OMNILIST_READING_BATCH_PROVIDERS:providers, FIXTURE_HOLD_TITLE:holdTitle,
                OMNILIST_READING_BATCH_MANGAUPDATES_DETAILS:details?'1':'0',
                FIXTURE_KEEP_RATE_LIMIT:rateLimit ? '1' : '0', OMNILIST_READING_BATCH_ANILIST_AUTHORIZED:aniList ? '1' : '0',
                ...(tape && {OMNILIST_READING_CONNECTOR_TAPE:tape.file,OMNILIST_READING_CONNECTOR_TAPE_SHA256:tape.digest})},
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
        replica = await MongoMemoryReplSet.create({replSet:{count:1, dbName:databaseName, ip:'127.0.0.1'}})
        assert.match(replica.getUri(), /^mongodb:\/\/127\.0\.0\.1:/)
        await mongoose.connect(replica.getUri(databaseName))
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
        const shared = async (creator, role, title='Two Editions', aliases=[]) => (await ok(prefix + '/mutations', (await alice.login()).accessToken, {
            type:'identity', baseRevision:0, media:{shared:true, title, aliases, kind:'MANGA',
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

        const charlie = await register('batch-charlie')
        const cDevice = await issue(charlie.id)
        await ok(prefix + '/imports', cDevice, {rows:[{media:{id:editionA}, baseRevision:0, patch:{status:'reading'}}]})
        const matching = await finish(await stage(cDevice, [
            {...clear, sourceKey:hash('known-owner-homonym')},
            {...capture('Different Source Display', 'late-alias'), aliases:[
                'First Display Variant', 'Second Display Variant', 'Third Display Variant',
                'Fourth Display Variant', 'Fifth Display Variant', 'Cold Alias',
            ]},
        ]), cDevice)
        assert.equal(matching.outcomes[0].mediaId, editionB)
        assert.equal(matching.outcomes[1].mediaId, linked.mediaId)
        assert.equal(calls.length, callsBeforeWarm)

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
        const preferred = await finish(await stage(b, [{...capture('Authorized Fixture'),
            creators:[{name:'Example Confirmed Writer',role:'writer'}]}]), b)
        assert.equal(preferred.outcomes[0].state, 'linked')
        const preferredPage = await ok(pub(preferred.outcomes[0].mediaId))
        assert.equal(preferredPage.externalRefs[0].externalId, '7302')
        assert.ok(preferredPage.aliases.some(alias => alias.title === 'Authorized Alias 25'))
        assert.deepEqual(preferredPage.publication.editionDetails.creatorCredits, [{name:'Example Confirmed Writer',role:'Story'}])
        assert.match(JSON.parse(calls.at(-1).body).query, /staff\(page: 1, perPage: 20\)/)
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

        const v1Stage = async (input, allowProviders = true, requestKey = randomUUID()) => {
            const result = await send(path, cDevice, {savedWorkRevision:1, allowProviders, captures:[input]}, requestKey)
            assert.equal(result.status, 202)
            return result.body
        }
        const catalogueName = 'Synthetic Conflicting Writer'
        const claimedAlias = 'Fixture Misattributed Alias'
        const wrongWriter = await shared('Different Writer','writer',catalogueName,[{title:claimedAlias,language:'en'}])
        const compatible = await shared('Example Artist','artist',catalogueName)
        await ok(prefix + '/imports',cDevice,{rows:[{media:{id:wrongWriter},baseRevision:0,patch:{rating:7}}]})
        const matchingCalls = calls.length
        const contradicted = await processBatch(await v1Stage({...capture(catalogueName), aliases:[claimedAlias],
            creators:[{name:'Observed Writer',role:'writer'}]}),cDevice)
        assert.equal(contradicted.outcomes[0].mediaId,compatible)
        assert.equal(calls.length,matchingCalls)
        const split = {...capture('Synthetic Scoped Publication'),
            synopsis:'Two story arcs. **Original Webtoon:** S1-2: [Publisher]( S3: [Publisher]( **Translations:** S1: [English]('}
        const splitBatch = await processBatch(await v1Stage(split),cDevice)
        assert.equal(splitBatch.outcomes[0].state,'review')
        assert.equal(splitBatch.outcomes[0].reason,'mixed-source')
        assert.equal(calls.length,matchingCalls)
        {
            const title = 'Synthetic Collected Arcs'
            const first = (await ok(prefix + '/mutations', (await alice.login()).accessToken, {
                type:'identity', baseRevision:0, media:{shared:true,title,kind:'MANGA',publication:{
                    editionDetails:{chapterCount:40,chapterCountBasis:'publisher-series-total'}}},
            })).results[0].id
            const combined = (slug,chapter)=>({...capture(title,slug),synopsis:split.synopsis,
                source:{series:slug,resumeUrl:'https://mangak.io/'+slug+(chapter?'/chapter-'+chapter:'')},
                progress:chapter?{resumeChapter:chapter}:{}})
            const check = async input=>(await processBatch(await v1Stage(input),cDevice)).outcomes[0]
            const unstarted = await check(combined('arc-root'))
            assert.equal(unstarted.mediaId,first)
            assert.equal(unstarted.saved.tracking.status,'planning')
            assert.equal(unstarted.saved.tracking.resumeChapter,null)
            const inside = await check(combined('arc-first','40'))
            assert.equal(inside.state,'linked')
            assert.equal(inside.trackingId,unstarted.trackingId)
            assert.equal(inside.saved.tracking.resumeChapter,'40')
            assert.equal(inside.saved.tracking.completedChapter,null)
            const older = await check(combined('arc-earlier','12.5'))
            assert.equal(older.saved.tracking.resumeChapter,'40')
            const saved = await ok(prefix+'/reading-inventory/'+inside.trackingId+'?savedWorkRevision=1',cDevice)
            assert.equal(saved.rows.length,3)
            assert.equal(saved.rows.find(r=>r.sourceKey===older.sourceKey).progress.resumeChapter,'12.5')
            const progress = await send(prefix+'/reading-inventory/'+inside.trackingId+'/sources/'+inside.sourceKey+'/progress',cDevice,{
                baseTrackingRevision:saved.binding.trackingRevision,
                baseSourceRevision:saved.rows.find(r=>r.sourceKey===inside.sourceKey).sourceRevision,
                observation:{resumeChapter:'41',resumeUrl:'https://mangak.io/arc-first/chapter-41',observedAt:'2026-12-05T12:02:00.000Z'}})
            assert.equal(progress.status,409)
            assert.equal(progress.body.code,'reading_scope_conflict')
            const past = await check(combined('arc-over','40.5'))
            assert.equal(past.state,'review')
            assert.equal(past.reason,'chapter-over-cap')
            assert.equal(past.saved.tracking.resumeChapter,'40.5')
            assert.equal((await check(combined('arc-extra','special'))).reason,'mixed-source')
        }
        {
            // A retry now finds the exact work imported through another source.
            const title='Waiting for a Shared Work'
            const pending = capture(title,'queued-duplicate')
            const request = await v1Stage(pending)
            const first = (await processBatch(request,cDevice)).outcomes[0]
            assert.equal(first.state,'deferred')
            const mediaId = await shared('Example Writer','writer',title)
            const other = {...capture(title,'other-route'),source:{resumeUrl:'https://reader.example.test/book/5'},
                progress:{resumeChapter:'5',completedChapter:'4'}}
            const second = (await processBatch(await v1Stage(other),cDevice)).outcomes[0]
            assert.equal(second.mediaId,mediaId)
            await Batch.updateOne({_id:request.batchId},{$set:{'rows.0.retryAt':new Date(0)}})
            const attached = (await processBatch(request,cDevice)).outcomes[0]
            assert.equal(attached.state,'linked')
            assert.equal(attached.trackingId,second.trackingId)
            assert.equal(attached.saved.tracking.resumeChapter,'12.5')
            assert.equal(attached.saved.tracking.completedChapter,'12')
            assert.equal(await Item.countDocuments({_id:first.trackingId}),0)
            const pathToRead=prefix+'/reading-inventory/'+second.trackingId+'?savedWorkRevision=1'
            const after=await ok(pathToRead,cDevice)
            assert.deepEqual(after.rows.map(r=>r.resumeUrl).sort(),[other.source.resumeUrl,pending.source.resumeUrl].sort())
            assert.equal((await processBatch(request,cDevice)).outcomes[0].trackingId,second.trackingId)
            await ok('/api/work-tracking/'+mediaId,charlie.website,{baseRevision:after.binding.trackingRevision,
                patch:{rating:8,resumeChapter:'8'}},randomUUID(),'PUT')
            const corrected = (await processBatch(await v1Stage(capture(title,'late-duplicate')),cDevice)).outcomes[0]
            assert.equal(corrected.saved.tracking.rating,8)
            assert.equal(corrected.saved.tracking.resumeChapter,'8')
            assert.equal((await ok(pathToRead,cDevice)).rows.length,3)
        }
        {
            const title='Late Redirect'
            await shared('Writer','author',title)
            const root='https://mangak.io/earliest'
            const original={...capture(title,'arrival'),source:{resumeUrl:root+'/chapter-7',series:'earliest'},
                progress:{resumeChapter:'chapter-7'}}
            const first=(await processBatch(await v1Stage(original),cDevice)).outcomes[0]
            const event={resumeUrl:root+'/chapter-18.5#panel',resumeChapter:'chapter-18.5',observedAt:'2026-12-05T12:00:00.000Z'}
            const extra={...original,source:{...original.source,observations:[event]}}
            const attached=(await processBatch(await v1Stage(extra),cDevice)).outcomes[0]
            assert.equal(attached.trackingId,first.trackingId)
            assert.equal(attached.saved.tracking.resumeChapter,event.resumeChapter)
            assert.equal(attached.saved.tracking.completedChapter,null)
            const result=await ok(prefix+'/reading-inventory/'+first.trackingId+'?savedWorkRevision=1',cDevice)
            assert.equal(result.rows[0].resumeUrl,event.resumeUrl)
            assert.ok(result.rows[0].observations.some(o=>o.url===original.source.resumeUrl))
            assert.equal((await processBatch(await v1Stage(original),cDevice)).outcomes[0].saved.tracking.resumeChapter,event.resumeChapter)
        }
        const root = 'https://mangak.io/synthetic-harbor'
        const observedAt = '2026-12-05T12:01:00.000Z'
        const durable = {...capture('Synthetic Public Placeholder'), status:'reading',
            source:{series:'synthetic-harbor', resumeUrl:root + '/chapter-34', observations:[
                {resumeUrl:root, resumeChapter:null, observedAt:'2026-12-05T12:00:00.000Z'},
                {resumeUrl:root + '/chapter-34', resumeChapter:'34', observedAt},
            ]},
            progress:{completedChapter:'34', resumeChapter:'34', observedAt}}
        const wrongSeries = structuredClone(durable)
        wrongSeries.source.observations[0].resumeUrl = 'https://mangak.io/different-series'
        assert.equal((await send(path, cDevice, {savedWorkRevision:1, allowProviders:true,captures:[wrongSeries]})).status, 400)
        const revisionKey = randomUUID()
        const stagedV1 = await v1Stage(durable, true, revisionKey)
        const waitingV1 = await processBatch(stagedV1,cDevice)
        const waitingRow = waitingV1.outcomes[0]
        assert.equal(waitingRow.state,'deferred')
        assert.equal(waitingRow.resolution,'retryable')
        assert.equal(waitingRow.reason,'providers-disabled')
        assert.equal(waitingRow.saved.tracking.status,'reading')
        const profilePath = '/api/profile/batch-charlie'
        const visibleTo = async token => (await ok(profilePath, token)).rows.find(r=>r._id === waitingRow.trackingId)
        assert.equal((await visibleTo()).workId,waitingRow.mediaId)
        assert.equal((await visibleTo(bob.website)).status,'reading')
        assert.doesNotMatch(JSON.stringify(await visibleTo()),/mangak\.io|resumeUrl|readingSources|resumeChapter/)
        assert.equal((await visibleTo(charlie.website)).workId, waitingRow.mediaId)
        assert.equal(waitingRow.saved.tracking.visibility,'public')
        assert.equal((await v1Stage(durable,true,revisionKey)).outcomes[0].trackingId,waitingRow.trackingId)
        const currentPage = await ok('/api/catalog/works/' + waitingRow.mediaId)
        assert.equal(currentPage.workState,'details-under-review')
        assert.doesNotMatch(JSON.stringify(currentPage), /mangak\.io|resumeUrl|trackingId/)

        await stop()
        await start({providers:'KITSU'})
        await Batch.updateOne({_id:stagedV1.batchId},{$set:{'rows.0.retryAt':new Date(0)}})
        const genuineMiss = (await processBatch(stagedV1,cDevice)).outcomes[0]
        assert.equal(genuineMiss.resolution,'no-match')
        assert.equal(genuineMiss.trackingId,waitingRow.trackingId)
        assert.equal(genuineMiss.mediaId,waitingRow.mediaId)

        assert.equal((await ok(prefix + '/capabilities')).savedWork.readingProgress.revision,1)
        const updatedV1 = genuineMiss
        const inventoryPath = prefix + '/reading-inventory/' + updatedV1.trackingId
        const sourcePath = inventoryPath + '/sources/' + durable.sourceKey
        const historyPath = sourcePath + '/observations'
        const progressPath = sourcePath + '/progress'
        const ownerPath = '/api/work-tracking/' + updatedV1.mediaId
        const readInventory = () => ok(inventoryPath + '?savedWorkRevision=1',cDevice)
        const firstBinding = await readInventory()
        const exactObservedUrl = root + '/chapter-35?view=synthetic#page-2'
        const updateAt = '2026-12-05T12:02:00.000Z'
        const advance = {baseTrackingRevision:firstBinding.binding.trackingRevision,
            baseSourceRevision:firstBinding.rows[0].sourceRevision,
            observation:{resumeUrl:exactObservedUrl,resumeChapter:'35',observedAt:updateAt}}
        assert.equal((await send(progressPath,b,advance)).status,404)
        assert.equal((await send(progressPath,charlie.website,advance)).status,403)
        const corrected = (await ok(ownerPath,charlie.website,{baseRevision:advance.baseTrackingRevision,
            patch:{resumeChapter:'36',rating:9}},randomUUID(),'PUT')).binding
        const rejected = await send(progressPath,cDevice,advance)
        assert.equal(rejected.status,409)
        assert.equal(rejected.body.code,'revision_conflict')
        assert.equal((await ok(ownerPath,charlie.website)).resume,undefined)
        const lateCapture = {...durable, status:'completed', source:{...durable.source, resumeUrl:exactObservedUrl, observations:[]},
            progress:{resumeChapter:'35',completedChapter:'35',observedAt:updateAt}}
        assert.equal((await processBatch(await v1Stage(lateCapture,false),cDevice)).outcomes[0].saved.tracking.resumeChapter,'36')
        assert.equal((await ok(historyPath,cDevice)).observations.length,2)
        const revision = (await ok(ownerPath,charlie.website,{baseRevision:corrected.trackingRevision,
            patch:{resumeChapter:'34'}},randomUUID(),'PUT')).binding.trackingRevision
        const request = {...advance,baseTrackingRevision:revision}
        const bad = {...request,observation:{...request.observation,resumeUrl:'https://mangak.io/wrong-series/chapter-35#page-2'}}
        assert.equal((await send(progressPath,cDevice,bad)).status,400)
        const key = randomUUID()
        const advanced = await ok(progressPath,cDevice,request,key)
        assert.equal(advanced.projected,true)
        assert.equal(advanced.binding.tracking.completedChapter,'34')
        assert.equal(advanced.binding.tracking.resumeChapter,'35')
        assert.equal(advanced.binding.tracking.status,'reading')
        assert.equal(advanced.binding.tracking.rating,9)
        assert.equal(advanced.binding.trackingId,updatedV1.trackingId)
        assert.equal(advanced.sourceRevision,advance.baseSourceRevision + 1)
        assert.deepEqual(await ok(progressPath,cDevice,request,key),advanced)
        const stale = await send(progressPath,cDevice,{...request,baseTrackingRevision:advanced.binding.trackingRevision})
        assert.equal(stale.status,409)
        assert.equal(stale.body.code,'source_revision_conflict')
        assert.deepEqual((await ok(historyPath,cDevice)).observations.map(row => row.resumeChapter),[null,'34','35'])
        assert.equal((await ok(historyPath,cDevice)).observations.at(-1).eventKey,advanced.eventKey)
        assert.equal((await send(historyPath,b)).status,404)
        assert.equal((await send('/api/admin/work-review',bob.website)).status,403)
        const queueV1 = await ok('/api/admin/work-review',adminToken)
        assert.ok(queueV1.rows.some(row => row.id === updatedV1.mediaId))
        assert.doesNotMatch(JSON.stringify(queueV1), /mangak\.io|resumeUrl|trackingId/)

        const readOwner = await ok(ownerPath,charlie.website)
        assert.equal(readOwner.resume.url,exactObservedUrl)
        assert.deepEqual(await ok(ownerPath,bob.website),{binding:null})
        const target = await ok('/api/catalog/works/' + canonicalId)
        const mergePath = '/api/admin/work-review/' + updatedV1.mediaId
        const detailV1 = await ok(mergePath,adminToken)
        const command = {action:'merge',baseRevision:detailV1.revision,targetRevision:target.revision,
            targetId:canonicalId,compatibleProgress:true}
        const merged = await ok(mergePath,adminToken,command)
        assert.equal(merged.mergedInto,canonicalId)
        assert.deepEqual(await ok(mergePath,adminToken,command),merged)
        assert.equal((await ok('/api/catalog/works/' + updatedV1.mediaId)).id,canonicalId)
        const authoritative = await ok('/api/work-tracking/' + canonicalId,(await charlie.login()).accessToken)
        assert.equal(authoritative.binding.trackingId,updatedV1.trackingId)
        assert.equal(authoritative.binding.tracking.rating,9)
        assert.equal(authoritative.binding.tracking.completedChapter,'34')
        assert.equal(authoritative.binding.tracking.resumeChapter,'35')
        assert.equal(authoritative.resume.url,exactObservedUrl)
        assert.equal((await ok(historyPath,cDevice)).observations.length,3)
        const bindingAfterMerge = await ok(prefix + '/reading-inventory/' + updatedV1.trackingId + '?savedWorkRevision=1',cDevice)
        assert.equal(bindingAfterMerge.binding.mediaId,canonicalId)
        assert.equal(bindingAfterMerge.binding.tracking.resumeChapter,'35')

        const darren = await register('batch-darren')
        const dDevice = await issue(darren.id)
        const shelf = path + '/library'
        assert.equal((await send(shelf,darren.website)).status,403)
        assert.equal((await send(shelf,await issue(darren.id,'omnilist-desktop'))).status,403)
        assert.equal((await send(shelf+'?after=wrong',dDevice)).status,400)
        assert.deepEqual(await ok(shelf,dDevice),{ownerId:darren.id,rows:[],next:null})
        const stagedReview = await send(path,dDevice,{savedWorkRevision:1,captures:[capture('Two Editions','v1-reader-review')]})
        assert.equal(stagedReview.status,202)
        const afterReview = await processBatch(stagedReview.body,dDevice)
        const publicReview = afterReview.outcomes[0]
        assert.equal(publicReview.resolution,'ambiguous')
        assert.equal(publicReview.candidateCount,2)
        assert.equal(publicReview.choicesComplete,true)
        assert.equal((await ok('/api/catalog/works/' + publicReview.mediaId)).workState,'details-under-review')
        const choose = {sourceKey:publicReview.sourceKey,choiceId:publicReview.choices.find(choice => choice.mediaId === editionB).choiceId,
            mediaRevision:publicReview.saved.mediaRevision,trackingRevision:publicReview.saved.trackingRevision,
            baseEvidenceRevision:publicReview.evidenceRevision}
        const decidePath = path + '/' + stagedReview.body.batchId + '/review'
        const fromAnotherBrowser = await issue(darren.id)
        const pendingShelf = await ok(shelf,fromAnotherBrowser)
        const decisionPage = shelf+'?decisions=1'
        const decisions = await ok(decisionPage,fromAnotherBrowser)
        assert.equal(decisions.rows.length,1)
        assert.equal(decisions.rows[0].batchId,stagedReview.body.batchId)
        assert.equal(decisions.rows[0].capture.sourceKey,publicReview.sourceKey)
        assert.equal(decisions.rows[0].outcome.choices.length,2)
        assert.equal(decisions.rows[0].outcome.saved.workState,'details-under-review')
        assert.equal(decisions.rows[0].outcome.saved.tracking,undefined)
        const savedRevision = 'rows.0.outcome.saved.mediaRevision'
        await Batch.updateOne({_id:stagedReview.body.batchId},{$set:{[savedRevision]:choose.mediaRevision+1}})
        const unavailable = await ok(decisionPage,dDevice)
        assert.equal(unavailable.unavailable,1)
        assert.deepEqual(unavailable.rows,[])
        await Batch.updateOne({_id:stagedReview.body.batchId},{$set:{[savedRevision]:choose.mediaRevision}})
        assert.deepEqual((await ok(decisionPage+'&after='+publicReview.sourceKey,dDevice)).rows,[])
        assert.equal((await ok(decisionPage,cDevice)).rows.some(row=>row.batchId===stagedReview.body.batchId),false)
        assert.equal(pendingShelf.rows.length,1)
        assert.equal(pendingShelf.rows[0].identified,false)
        assert.equal(pendingShelf.rows[0].sources[0].batchId,stagedReview.body.batchId)
        assert.equal(pendingShelf.rows[0].sources[0].sourceKey,publicReview.sourceKey)
        assert.equal(pendingShelf.rows[0].sources[0].chapter,'12.5')
        assert.equal((await ok(shelf,cDevice)).rows.some(row=>row.trackingId===publicReview.trackingId),false)
        assert.equal((await send(decidePath,dDevice,{...choose,trackingRevision:choose.trackingRevision + 1})).status,409)
        const busy = {token:randomUUID(),until:new Date(Date.now()+30000)}
        await Batch.updateOne({_id:stagedReview.body.batchId},{$set:{lease:busy}})
        const chosen = await ok(decidePath,dDevice,choose)
        assert.equal((await Batch.findById(stagedReview.body.batchId)).lease.token,busy.token)
        const rival = publicReview.choices.find(choice=>choice.choiceId!==choose.choiceId)
        assert.equal((await send(decidePath,dDevice,{...choose,choiceId:rival.choiceId})).status,409)
        assert.equal(chosen.mediaId,editionB)
        assert.equal(chosen.trackingId,publicReview.trackingId)
        assert.deepEqual(await ok(decidePath,dDevice,choose),chosen)
        const afterChoice = await ok(shelf,fromAnotherBrowser)
        assert.deepEqual((await ok(decisionPage,dDevice)).rows,[])
        assert.equal(afterChoice.rows.length,1)
        assert.equal(afterChoice.rows[0].mediaId,editionB)
        assert.equal(afterChoice.rows[0].identified,true)
        assert.equal(afterChoice.rows[0].sources[0].resolution,'identified')
        assert.equal(afterChoice.rows[0].sources[0].batchId,undefined)
        assert.equal(afterChoice.rows[0].sources[0].url,capture('Two Editions').source.resumeUrl)
        assert.deepEqual((await ok(shelf+'?after='+publicReview.trackingId,dDevice)).rows,[])
        {
            const separate = await register('batch-separate')
            const token = await issue(separate.id)
            const item = capture('Two Editions','unrelated-work')
            const stageSeparate = async()=>processBatch((await send(path,token,{savedWorkRevision:1,captures:[item]})).body,token)
            const staged = await stageSeparate()
            const [original] = staged.outcomes
            const keep = {sourceKey:item.sourceKey,choiceId:'keep-separate',mediaRevision:original.saved.mediaRevision,
                trackingRevision:original.saved.trackingRevision,baseEvidenceRevision:original.evidenceRevision}
            const review = path+'/'+staged.batchId+'/review'
            assert.equal((await send(review,dDevice,keep)).status,404)
            assert.equal((await send(review,token,{...keep,baseEvidenceRevision:keep.baseEvidenceRevision+1})).status,409)
            const kept = await ok(review,token,keep)
            assert.equal(kept.resolution,'separate')
            assert.equal(kept.mediaId,original.mediaId)
            assert.equal(kept.trackingId,original.trackingId)
            assert.deepEqual((await ok(decisionPage,token)).rows,[])
            assert.deepEqual(await ok(review,token,keep),kept)
            assert.equal((await stageSeparate()).outcomes[0].resolution,'separate')
            const retained = await ok(shelf,token)
            assert.equal(retained.rows.length,1)
            assert.equal(retained.rows[0].sources[0].resolution,'separate')
            assert.equal(retained.rows[0].sources[0].batchId,undefined)
            assert.equal(retained.rows[0].sources[0].url,item.source.resumeUrl)
        }

        {
            // A maintainer can fill in a genuine miss without reassigning the reader.
            const standalone = capture('New Untitled Field Edition','owner-field-miss')
            const draft = await v1Stage(standalone)
            let [empty] = (await processBatch(draft,cDevice)).outcomes
            if (empty.reason === 'cooldown') {
                await delay(Math.max(0, Date.parse(empty.retryAt) - Date.now()) + 100)
                empty = (await processBatch(draft,cDevice)).outcomes[0]
            }
            assert.equal(empty.resolution,'no-match')
            const pagePath = '/api/catalog/works/' + empty.mediaId
            const page = await ok(pagePath)
            assert.equal(page.workState,'details-under-review')
            const patch = {action:'enrich',baseRevision:page.revision,title:'Fully Documented Field Edition',aliases:[],
                synopsis:'Verified description for the disposable page.'}
            const revised = await ok('/api/admin/work-review/'+empty.mediaId,adminToken,patch)
            assert.equal(revised.workState,'identified')
            assert.equal((await ok(pagePath)).title,patch.title)
            const beforeLookup = calls.length
            const replayed = (await processBatch(await v1Stage(standalone),cDevice)).outcomes[0]
            assert.equal(calls.length,beforeLookup)
            assert.equal(replayed.state,'linked')
            assert.equal(replayed.trackingId,empty.trackingId)
            assert.equal(replayed.mediaId,empty.mediaId)
            assert.equal(replayed.saved.tracking.visibility,'public')
            assert.equal(replayed.saved.tracking.resumeChapter,'12.5')
            assert.equal(replayed.saved.tracking.completedChapter,'12')
            const recovered = await ok(prefix+'/reading-inventory/'+empty.trackingId+'?savedWorkRevision=1',cDevice)
            assert.equal(recovered.rows[0].resumeUrl,standalone.source.resumeUrl)
            const listed=(await ok(profilePath)).rows.find(row=>row._id===empty.trackingId)
            assert.equal(listed.progress,12)
            assert.doesNotMatch(JSON.stringify(listed),/mangak\.io|resumeUrl|12\.5|readingSources|resumeChapter/)
            assert.doesNotMatch(JSON.stringify(await ok(pagePath)), /reader\.example|trackingId|resumeUrl/)
        }
        {
            await stop()
            await start({providers:'MANGAUPDATES',details:true})
            const count = await Entity.countDocuments({mergedInto:null})
            const sample = capture('Garden Under the Moon')
            const staged = await v1Stage(sample)
            const wait = (await processBatch(staged,cDevice)).outcomes[0]
            assert.equal(wait.reason,'cooldown')
            assert.equal(wait.state,'deferred')
            await delay(Math.max(0,Date.parse(wait.retryAt)-Date.now())+150)
            const linked = (await processBatch(staged,cDevice)).outcomes[0]
            assert.equal(linked.state,'linked')
            assert.equal(linked.trackingId,wait.trackingId)
            assert.equal(linked.mediaId,wait.mediaId)
            assert.equal(linked.saved.tracking.visibility,'public')
            assert.equal((await Item.findById(linked.trackingId)).title,'Moonlit Garden')
            assert.equal((await processBatch(staged,cDevice)).outcomes[0].mediaId,wait.mediaId)
            const after = await ok(prefix+'/reading-inventory/'+linked.trackingId+'?savedWorkRevision=1',cDevice)
            assert.equal(after.rows[0].resumeUrl,sample.source.resumeUrl)
            assert.equal(linked.saved.tracking.resumeChapter,'12.5')
            assert.equal(linked.saved.tracking.completedChapter,'12')
            assert.equal(calls.filter(c=>c.detail==='7209').length,1)
            assert.equal(calls.filter(c=>c.title===sample.title).length,1)
            assert.equal((await ok('/api/catalog/works/'+linked.mediaId)).title,'Moonlit Garden')
            assert.equal(await Entity.countDocuments({mergedInto:null}),count+1,'a delayed connector must not leave a second page')
        }
        const recordedTitle = 'Synthetic Tape Work'
        const file = join(cwd,'connector-tape.private.jsonl')
        const body = JSON.stringify({results:[{record:{series_id:7901,title:recordedTitle,type:'Manga'}}]})
        const record = await startRecording(file,async () => new Response(body,{headers:{
            'content-type':'application/json','set-cookie':'fixture-discarded=1',
        }}),{maxRequests:1})
        const response = await record('https://api.mangaupdates.com/v1/series/search',{
            method:'POST',credentials:'omit',redirect:'error',body:JSON.stringify({search:recordedTitle,perpage:5}),
        })
        assert.equal(await response.text(),body)
        const bytes = await readFile(file)
        assert.doesNotMatch(bytes.toString(),/fixture-discarded/)
        await assert.rejects(openReplay(file,'0'.repeat(64)),/digest/)
        await stop()
        await start({providers:'MANGAUPDATES',tape:{file,digest:sha256(bytes)}})
        const frozenBatch = await v1Stage(capture(recordedTitle),true)
        const hit = (await processBatch(frozenBatch,cDevice)).outcomes[0]
        assert.equal(hit.resolution,'identified')
        assert.equal((await ok('/api/catalog/works/' + hit.mediaId)).title,recordedTitle)
        await delay(3_050)
        const missingTape = await v1Stage(capture('Synthetic Unrecorded Title'),true)
        const incomplete = (await processBatch(missingTape,cDevice)).outcomes[0]
        assert.equal(incomplete.state,'deferred')
        assert.equal(incomplete.reason,'fixture_missing')
        assert.equal(incomplete.resolution,'incomplete')
        assert.equal((await ok('/api/catalog/works/' + incomplete.mediaId)).workState,'details-under-review')
    } finally {
        await stop()
        await mongoose.disconnect()
        await replica?.stop()
        await rm(cwd, {recursive:true, force:true})
    }
})
