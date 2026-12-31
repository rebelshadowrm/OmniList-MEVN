const assert = require('node:assert/strict')
const {fork} = require('node:child_process')
const {randomUUID} = require('node:crypto')
const {once} = require('node:events')
const {mkdtemp, rm} = require('node:fs/promises')
const {tmpdir} = require('node:os')
const {join} = require('node:path')
const test = require('node:test')
const {MongoMemoryReplSet} = require('mongodb-memory-server-core')
const {MongoClient} = require('mongodb')
const {audit,localTarget} = require('../scripts/auditSavedWorks')

test('ordinary adds and file imports keep shared work pages and personal tracking across an API restart', {timeout:90_000}, async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'omnilist-saved-work-'))
    let replica, uri, server, base, log = ''
    const calls = []
    const vndbQueries = []
    const secrets = {ACCESS_TOKEN_SECRET:randomUUID(), REFRESH_TOKEN_SECRET:randomUUID()}
    const start = async ({gameProviders = false, f95Access = 'denied'} = {}) => {
        server = fork(require.resolve('../index'), [], {
            cwd, silent:true, execArgv:['--require', require.resolve('./fixtures/readingBatchReplay.cjs')],
            env:{SystemRoot:process.env.SystemRoot, PATH:process.env.PATH, TEMP:process.env.TEMP,
                HOST:'127.0.0.1', PORT:'0', MONGODB_URI:uri, OMNILIST_SITE_ORIGIN:'http://127.0.0.1',
                F95_PROVIDER:gameProviders ? 'self-hosted' : 'disabled',
                ...(gameProviders && {F95_INDEXER_URL:'http://127.0.0.1:1',OMNILIST_GAME_ENROLLMENT_PROVIDERS:'F95,VNDB',
                    FIXTURE_F95_AUTH:f95Access,FIXTURE_VNDB_LOOKUP:'1'}), ...secrets},
        })
        server.stderr.on('data', chunk => { log += chunk })
        server.on('message', msg => {
            if (msg.provider) calls.push(msg.provider)
            if (msg.provider === 'VNDB') vndbQueries.push(msg.filters)
        })
        const [message] = await Promise.race([once(server, 'message'),
            once(server, 'exit').then(code => { throw new Error('Website exited ' + code + ': ' + log) })])
        base = 'http://127.0.0.1:' + message.port
    }
    const stop = async () => {
        if (!server || server.exitCode !== null || server.signalCode !== null) return
        const exited = once(server, 'exit')
        server.kill()
        await exited
    }
    const request = async (path, token, body, status = 200, method = body === undefined ? 'GET' : 'POST', requestKey = randomUUID()) => {
        const response = await fetch(base + '/api' + path, {method, signal:AbortSignal.timeout(10_000), headers:{
            'Content-Type':'application/json', 'Idempotency-Key':requestKey, ...(token && {Authorization:'Bearer ' + token}),
        }, body:body === undefined ? undefined : JSON.stringify(body)})
        const payload = await response.text()
        assert.equal(response.status, status, payload + ' ' + log)
        return payload ? JSON.parse(payload) : undefined
    }
    const register = async name => {
        const credentials = {email:name + '@example.test', password:'synthetic-website-test'}
        const user = await request('/register', null, credentials, 201)
        const login = () => request('/login', null, credentials)
        return {id:user._id, login, token:(await login()).accessToken}
    }
    const apply = async (token, format, content, options) => {
        const draft = await request('/list-transfer/preview', token, {format, content, ...options}, 201)
        const body = {mode:'skip', rows:[1]}
        const path = '/list-transfer/' + draft.id + '/apply'
        const result = await request(path, token, body)
        assert.equal(result.failed, 0, JSON.stringify(result))
        assert.deepEqual(await request(path, token, body), result)
        return result.rows[0].binding
    }
    try {
        replica = await MongoMemoryReplSet.create({replSet:{count:1, dbName:'omnilist_saved_work_disposable', ip:'127.0.0.1'}})
        uri = replica.getUri('omnilist_saved_work_disposable')
        assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/)
        // The preceding requests can outlast the real three-second cooldown on CI.
        // Control the fixture clock boundary and still require an actual reservation.
        async function setF95AvailableAt(nextAt) {
            const client = await new MongoClient(uri, {directConnection:true}).connect()
            try {
                const result = await client.db(localTarget(uri)).collection('gameProviderBudgets')
                    .updateOne({_id:'F95'}, {$set:{nextAt}})
                assert.equal(result.matchedCount, 1)
            } finally { await client.close() }
        }
        await start()
        const {savedWork} = await request('/companion/v1/capabilities')
        assert.equal(savedWork.revision,1)
        assert.equal(savedWork.readingBatch,true)
        assert.equal(savedWork.gameEnrollment,true)
        assert.ok(savedWork.gameTrackingStatuses.includes('caught-up'))
        assert.equal(savedWork.gameLookup.revision,1)
        assert.ok((await request('/companion/v1/saved-work.schema.json')).$defs.ownerHistory)
        const alice = await register('canonical-alice')
        const bob = await register('canonical-bob')
        const gameLookup = '/companion/catalog/resolve'
        const titleLookup = {items:[{key:'title-only',title:'Synthetic VNDB Title',developer:'Example Studio'}]}
        const explicitLookup = {...titleLookup,allowProviders:true}
        assert.equal((await request(gameLookup,alice.token,explicitLookup)).items[0].lookup.state,'not-configured')
        const editions = [
            ['ANIME','ANILIST','901','episodes'], ['MANGA','ANILIST','901','chapters'],
            ['BOOK','OPENLIBRARY','OL901W','books'], ['TV','TMDB','901','episodes'], ['MOVIE','TMDB','901','movie'],
        ]
        const payload = ([mediaType,source,mediaId,progressUnit]) => ({mediaType,source,mediaId,progressUnit,
            title:'Synthetic ' + mediaType, status:mediaType === 'MANGA' || mediaType === 'BOOK' ? 'reading' : 'watching',
            progress:3, rating:8, genres:['Adventure'], catalogEvidence:{
                aliases:['Alternate ' + mediaType], synopsis:'The synthetic plot is permanently saved.',
                creators:[{name:'Example Creator',role:'writer'}],
            }})
        const [a,b] = await Promise.all([alice,bob].map(account => request('/media-list', account.token, payload(editions[0]), 201)))
        assert.equal(a.binding.mediaId, b.binding.mediaId)
        assert.notEqual(a.binding.trackingId, b.binding.trackingId)
        assert.deepEqual((await request('/media-list', alice.token, {...payload(editions[0]),rating:9})).binding, a.binding)
        const saved = [a.binding]
        for (const edition of editions.slice(1)) saved.push((await request('/media-list', alice.token, payload(edition), 201)).binding)
        assert.equal(new Set(saved.map(binding => binding.mediaId)).size, editions.length)

        // A chapter from the reader belongs to the same owner-scoped list
        // row as a website rating. No private reader URL is needed to edit it.
        const trackingPath = '/work-tracking/' + saved[1].mediaId
        const reader = (await request(trackingPath,bob.token,{baseRevision:0,
            patch:{status:'reading',resumeChapter:'96'}},200,'PUT')).binding
        assert.equal(reader.tracking.progress,96)
        assert.equal(reader.tracking.completedChapter,null)
        const summary = await request(trackingPath+'?summary=1',bob.token)
        assert.deepEqual(Object.keys(summary).sort(),['binding','ownerId'])
        const rated = (await request(trackingPath,bob.token,{baseRevision:reader.trackingRevision,
            patch:{rating:8.5}},200,'PUT')).binding
        assert.equal(rated.tracking.rating,8.5)
        assert.equal(rated.tracking.progress,96)
        await request(trackingPath,bob.token,{baseRevision:reader.trackingRevision},409,'DELETE')
        const corrected = (await request(trackingPath,bob.token,{baseRevision:rated.trackingRevision,
            patch:{progress:0}},200,'PUT')).binding
        assert.equal(corrected.tracking.progress,0)
        await request(trackingPath,bob.token,{baseRevision:corrected.trackingRevision},204,'DELETE')
        assert.equal((await request(trackingPath,bob.token)).binding,null)
        assert.equal((await request(trackingPath,alice.token)).binding.tracking.progress,3)

        const xml = '<myanimelist><anime><series_animedb_id>9901</series_animedb_id><series_title>Synthetic MAL</series_title>' +
            '<my_status>Watching</my_status><my_score>9</my_score><my_watched_episodes>4</my_watched_episodes></anime></myanimelist>'
        const mal = await apply(alice.token,'mal-xml',xml)
        assert.equal(mal.workState, 'details-under-review')
        assert.deepEqual([mal.tracking.status,mal.tracking.progress,mal.tracking.rating], ['watching',4,9])
        const ani = {data:{MediaListCollection:{lists:[{entries:[{mediaId:9902, status:'CURRENT', private:true, score:9, progress:5,
            media:{type:'MANGA',title:{english:'Synthetic private tracking'},description:'Persisted description.'}}]}]}}}
        const imported = await apply(alice.token,'anilist-json',JSON.stringify(ani),{scoreFormat:'POINT_10'})
        assert.equal(imported.tracking.visibility, 'private')
        const csv = 'mediaType,source,externalId,title,status,progress,rating\nBOOK,OPENLIBRARY,OL9903W,Synthetic CSV,reading,1,8'
        const native = await apply(alice.token,'omnilist-csv',csv)
        assert.equal(native.tracking.status, 'reading')
        assert.equal(native.workState,'details-under-review')
        const enriched = (await request('/media-list',bob.token,{
            ...payload(['BOOK','OPENLIBRARY','OL9903W','books']),title:'Synthetic CSV',
        },201)).binding
        assert.equal(enriched.mediaId,native.mediaId)
        assert.notEqual(enriched.trackingId,native.trackingId)
        assert.equal(enriched.workState,'identified')
        assert.equal((await request('/work-tracking/' + native.mediaId,alice.token)).binding.tracking.progress,1)

        await stop()
        await start()
        const fresh = (await alice.login()).accessToken
        for (const binding of [...saved,mal,imported,enriched]) {
            const work = await request('/catalog/works/' + binding.mediaId)
            assert.equal(work.id, binding.mediaId)
            assert.equal(work.workState, binding.workState)
            assert.doesNotMatch(JSON.stringify(work), /trackingId|resumeUrl|companionPrivate|owner/)
        }
        const enrichedPage = await request('/catalog/works/' + native.mediaId)
        assert.equal(enrichedPage.snapshot.description,'The synthetic plot is permanently saved.')
        assert.deepEqual(enrichedPage.aliases,[{title:'Alternate BOOK',language:'und'}])
        const page = await request('/catalog/anime/901')
        assert.equal(page.workId, a.binding.mediaId)
        assert.equal(page.description, 'The synthetic plot is permanently saved.')
        assert.deepEqual(page.creators, [{name:'Example Creator',role:'writer'}])
        assert.deepEqual(page.synonyms, ['Alternate ANIME'])
        const discovery = await request('/catalog/anime/search?search=Alternate%20ANIME')
        assert.equal(discovery[0].workId,a.binding.mediaId)
        const grid = await request('/catalog/anime/search?cards=1&search=Alternate%20ANIME')
        assert.equal(grid[0].workId,a.binding.mediaId)
        assert.deepEqual(grid[0].entityRef,discovery[0].entityRef)
        assert.equal(grid[0].description,page.description)
        const ownerRows = await request('/media-list/' + alice.id, fresh)
        const visitorRows = await request('/media-list/' + alice.id, bob.token)
        assert.ok(ownerRows.some(row => row._id === imported.trackingId))
        assert.ok(visitorRows.some(row => row._id === a.binding.trackingId))
        assert.ok(!visitorRows.some(row => row._id === imported.trackingId))
        assert.deepEqual(calls, [])

        await stop()
        await start({gameProviders:true})
        const owner = (await alice.login()).accessToken
        const other = (await bob.login()).accessToken
        const at = '2026-12-06T12:00:00.000Z'
        const firstEvent = {eventKey:'desktop:confirmed-play',occurredAt:at,kind:'played',version:{value:'0.9'}}
        const enrollment = {savedWorkRevision:1,existing:'skip',rows:[{baseRevision:0,
            media:{kind:'GAME',title:'Synthetic F95 input',allowPublicPlaceholder:true,externalRefs:[{provider:'F95',domain:'GAME',externalId:'99021'}]},
            patch:{status:'caught-up',rating:9,progress:100,installedVersion:{value:'1.0'},lastPlayedVersion:{value:'0.9'}},
            history:[firstEvent]}]}
        const importPath = '/companion/v1/imports'
        const enrollKey = randomUUID()
        const enrolled = await request(importPath,owner,enrollment,200,'POST',enrollKey)
        assert.deepEqual(await request(importPath,owner,enrollment,200,'POST',enrollKey), enrolled)
        assert.deepEqual(calls,['F95','F95'])
        const game = enrolled.results[0].outcome.saved
        assert.equal(savedWork.gameSourceClaims.revision,1)
        assert.equal(game.tracking.status,'caught-up')
        assert.equal(game.tracking.visibility,'public')
        assert.equal(enrolled.results[0].outcome.resolution,'identified')
        assert.deepEqual(enrolled.results[0].acceptedEventKeys,[firstEvent.eventKey])
        assert.equal(game.tracking.installedVersion.value,'1.0')
        assert.equal(game.tracking.lastPlayedVersion.value,'0.9')
        const publicGame = await request('/catalog/games/' + game.mediaId)
        assert.equal(publicGame.description,'Synthetic public F95 synopsis.')
        assert.deepEqual(publicGame.sources[0].metadata.tags,['cheating','dystopian setting','Synthetic tag'])
        assert.deepEqual(publicGame.sources[0].metadata.tagIds,[42,50])
        assert.equal(publicGame.sources[0].metadata.currentVersion,'1.1')
        assert.equal((await request('/catalog/games/import',owner,{source:'F95',externalId:'99021'},201)).binding.trackingId,game.trackingId)
        assert.deepEqual(calls,['F95','F95'])
        const interest = await request('/discovery/preview',owner,{content:[{threadId:'99021',title:'Synthetic F95 interest'}]})
        await request('/discovery/imports/' + interest.id + '/apply',owner,{})
        const observation = (await request('/discovery',owner)).find(row => row.threadId === '99021')
        assert.equal(observation.entityId,game.mediaId)
        await request('/discovery/' + observation._id + '/library',other,{},404)
        const promoted = await request('/discovery/' + observation._id + '/library',owner,{})
        assert.equal(promoted.binding.trackingId,game.trackingId)
        assert.equal(promoted.binding.tracking.status,'caught-up')
        const gameCsv = 'mediaType,source,externalId,title,status,progress,rating\nGAME,F95,99199,Synthetic native game,planning,0,8'
        const nativeGame = await apply(other,'omnilist-csv',gameCsv)
        assert.equal(nativeGame.tracking.rating,8)
        assert.equal((await request('/catalog/games/' + nativeGame.mediaId)).workState,'details-under-review')
        assert.equal((await request('/library/games/' + nativeGame.mediaId,other))._id,nativeGame.trackingId)
        assert.deepEqual(calls,['F95','F95'])
        const gameClaims = trackingId => '/companion/v1/tracking/' + trackingId + '/game-source-claims'
        assert.deepEqual((await request(gameClaims(game.trackingId),owner)).claims,
            [{provider:'F95',domain:'GAME',externalId:'99021',verification:'verified'}])
        await request(gameClaims(game.trackingId),other,undefined,404)

        const nextEvent = {eventKey:'desktop:confirmed-later-play',occurredAt:'2026-12-06T12:05:00.000Z',kind:'played'}
        const basedOnId = {savedWorkRevision:1,existing:'skip',rows:[{media:{id:game.mediaId},baseRevision:0,
            patch:{status:'planning'},history:[nextEvent]}]}
        const skipped = (await request(importPath,owner,basedOnId)).results[0]
        assert.equal(skipped.state,'skipped')
        assert.deepEqual(skipped.skippedEventKeys,[nextEvent.eventKey])
        const history = '/companion/v1/tracking/' + game.trackingId + '/history'
        assert.deepEqual((await request(history,owner)).events,[firstEvent])
        await request(history,other,undefined,404)
        const gamePath = '/library/games/' + game.mediaId
        const readDesktopGame = async token => (await request('/companion/v1/sync?savedWorkRevision=1',token)).changes
            .find(change => change.value?.mediaId === game.mediaId).value
        const empty = await request(gamePath,other,{status:'planning'},200,'PUT')
        const defaultBinding = await readDesktopGame(other)
        // Website storage uses the same unset sentinel as other media. Desktop receives null.
        assert.equal(empty.rating,-1)
        assert.equal(defaultBinding.tracking.rating,null)
        assert.equal(defaultBinding.tracking.status,'planning')
        assert.equal(defaultBinding.tracking.lastPlayedVersion,null)
        assert.notEqual(defaultBinding.trackingId,game.trackingId)
        const approvedEvent = {eventKey:'desktop:approved-play',occurredAt:at,kind:'played',version:{value:'1.0'}}
        const selectedPatch = {status:'caught-up',rating:7,lastPlayedVersion:{value:'1.0'}}
        const approved = {savedWorkRevision:1,existing:'update',rows:[{media:{id:game.mediaId},
            trackingId:defaultBinding.trackingId,baseRevision:defaultBinding.trackingRevision,
            patch:selectedPatch,history:[approvedEvent]}]}
        const approvedKey = randomUUID()
        const approvedImport = await request(importPath,other,approved,200,'POST',approvedKey)
        assert.deepEqual(await request(importPath,other,approved,200,'POST',approvedKey),approvedImport)
        assert.deepEqual(approvedImport.results[0].acceptedEventKeys,[approvedEvent.eventKey])
        assert.deepEqual(approvedImport.results[0].skippedEventKeys,[])
        const actualDefault = approvedImport.results[0].outcome.saved
        assert.equal(actualDefault.trackingId,defaultBinding.trackingId)
        assert.equal(actualDefault.mediaId,game.mediaId)
        assert.equal(actualDefault.tracking.rating,7)
        assert.equal(actualDefault.tracking.lastPlayedVersion.value,'1.0')
        assert.equal((await request(gamePath,other)).status,'caught-up')

        await request(gamePath,other,{status:'completed',rating:10,playedVersion:{value:'1.1'}},200,'PUT')
        const ownerEdit = await readDesktopGame(other)
        assert.equal(ownerEdit.tracking.status,'completed')
        const stale = {savedWorkRevision:1,existing:'update',rows:[{...approved.rows[0],
            baseRevision:actualDefault.trackingRevision,history:[nextEvent]}]}
        assert.equal((await request(importPath,other,stale,409)).code,'revision_conflict')
        const skippedConflict = (await request(importPath,other,basedOnId)).results[0]
        assert.equal(skippedConflict.state,'skipped')
        assert.deepEqual(skippedConflict.acceptedEventKeys,[])
        assert.deepEqual(skippedConflict.skippedEventKeys,[nextEvent.eventKey])
        assert.equal(skippedConflict.outcome.saved.tracking.rating,10)
        const otherHistory = '/companion/v1/tracking/' + defaultBinding.trackingId + '/history'
        assert.deepEqual((await request(otherHistory,other)).events,[approvedEvent])
        const selectedRetry = {savedWorkRevision:1,existing:'update',rows:[{media:{id:game.mediaId},
            trackingId:defaultBinding.trackingId,baseRevision:ownerEdit.trackingRevision,patch:{rating:8},history:[nextEvent]}]}
        const selectedKey = randomUUID()
        const reconciled = await request(importPath,other,selectedRetry,200,'POST',selectedKey)
        assert.deepEqual(await request(importPath,other,selectedRetry,200,'POST',selectedKey),reconciled)
        assert.deepEqual(reconciled.results[0].acceptedEventKeys,[nextEvent.eventKey])
        assert.equal(reconciled.results[0].outcome.saved.tracking.status,'completed')
        assert.equal(reconciled.results[0].outcome.saved.tracking.lastPlayedVersion.value,'1.1')
        const revised = (await request(importPath,owner,{savedWorkRevision:1,existing:'update',rows:[
            {media:{id:game.mediaId},trackingId:game.trackingId,baseRevision:game.trackingRevision,patch:{rating:8},history:[nextEvent]},
        ]})).results[0].outcome.saved
        assert.equal(revised.trackingId,game.trackingId)
        assert.equal(revised.tracking.status,'caught-up')
        assert.deepEqual((await request(history,owner)).events,[firstEvent,nextEvent])
        const sync = await request('/companion/v1/sync?savedWorkRevision=1',owner)
        const gameSync = sync.changes.find(change => change.id === game.trackingId).value
        assert.equal(gameSync.tracking.rating,8)
        assert.equal(gameSync.tracking.lastPlayedVersion.value,'0.9')
        const oldSync = await request('/companion/v1/sync',owner)
        const legacyGame = oldSync.changes.find(change => change.id === game.trackingId)
        assert.equal(legacyGame.value.status,'playing')
        await request('/companion/v1/mutations',owner,{type:'tracking',id:game.trackingId,
            baseRevision:legacyGame.revision,patch:{status:'playing'}})
        assert.equal((await readDesktopGame(owner)).tracking.status,'caught-up')

        const denied = structuredClone(enrollment)
        denied.rows[0].media.externalRefs[0].externalId = '99022'
        await setF95AvailableAt(new Date(Date.now() + 60_000))
        const waiting = (await request(importPath,owner,denied)).results[0].outcome
        assert.equal(waiting.resolution,'retryable')
        assert.equal(waiting.reason,'rate_limited')
        const claimPath = gameClaims(waiting.saved.trackingId)
        const claimed = {provider:'F95',domain:'GAME',externalId:'99022',verification:'unverified'}
        assert.deepEqual((await request(claimPath,owner)).claims,[claimed])
        await request(claimPath,other,undefined,404)
        await request(claimPath,null,undefined,401)
        assert.doesNotMatch(JSON.stringify(await request('/catalog/games/' + waiting.saved.mediaId)),/99022|unverified/)
        assert.deepEqual(calls,['F95','F95'])
        await setF95AvailableAt(new Date(0))
        const blocked = (await request(importPath,owner,denied)).results[0].outcome
        assert.equal(blocked.resolution,'authentication-required')
        assert.equal(blocked.saved.workState,'details-under-review')
        assert.equal(blocked.saved.trackingId,waiting.saved.trackingId)
        assert.deepEqual((await request(claimPath,owner)).claims,[claimed])
        assert.equal((await request('/catalog/games/' + blocked.saved.mediaId)).workState,'details-under-review')
        assert.deepEqual(calls,['F95','F95','F95'])
        await stop()
        await start({gameProviders:true,f95Access:'available'})
        await setF95AvailableAt(new Date(0))
        const restored = (await alice.login()).accessToken
        const restoredOther = (await bob.login()).accessToken
        const savedA = await readDesktopGame(restored)
        const savedB = await readDesktopGame(restoredOther)
        assert.deepEqual([savedA.trackingId,savedA.tracking.status,savedA.tracking.rating,savedA.tracking.lastPlayedVersion.value],
            [game.trackingId,'caught-up',8,'0.9'])
        assert.deepEqual([savedB.trackingId,savedB.tracking.status,savedB.tracking.rating,savedB.tracking.lastPlayedVersion.value],
            [defaultBinding.trackingId,'completed',8,'1.1'])
        assert.deepEqual((await request(otherHistory,restoredOther)).events,[approvedEvent,nextEvent])
        assert.deepEqual((await request(claimPath,restored)).claims,[claimed])
        const resolved = (await request(importPath,restored,denied)).results[0].outcome
        assert.equal(resolved.resolution,'identified')
        assert.equal(resolved.saved.trackingId,blocked.saved.trackingId)
        assert.equal(resolved.saved.mediaId,blocked.saved.mediaId,'a recovered connector must fill the original page')
        const recoveredPage = await request('/catalog/games/'+waiting.saved.mediaId)
        assert.equal(recoveredPage.id,waiting.saved.mediaId)
        assert.equal(recoveredPage.sources[0].externalId,claimed.externalId)
        const repeated = (await request(importPath,restored,denied)).results[0].outcome.saved
        assert.equal(repeated.mediaId,resolved.saved.mediaId)
        assert.equal(repeated.trackingRevision,resolved.saved.trackingRevision)
        assert.equal(resolved.saved.tracking.rating,9)
        assert.equal(resolved.saved.tracking.installedVersion.value,'1.0')
        assert.deepEqual((await request(claimPath,restored)).claims,[{...claimed,verification:'verified'}])
        assert.deepEqual((await request('/companion/v1/tracking/' + blocked.saved.trackingId + '/history',restored)).events,[firstEvent])
        assert.equal((await request(gameLookup,restored,titleLookup)).items[0].state,'unmatched')
        assert.deepEqual(vndbQueries,[])
        const offer = (await request(gameLookup,restored,explicitLookup)).items[0]
        assert.equal(offer.state,'provider')
        assert.equal(offer.lookup.state,'candidates')
        assert.deepEqual(vndbQueries,[['search','=','Synthetic VNDB Title']])
        const ref = {provider:offer.lookup.provider,domain:'GAME',externalId:offer.lookup.candidates[0].externalId}
        const selectedOffer = {savedWorkRevision:1,rows:[{media:{externalRefs:[ref]},baseRevision:0,patch:{status:'planning'}}]}
        const selectedGame = (await request(importPath,restored,selectedOffer)).results[0].outcome.saved
        assert.equal(selectedGame.workState,'identified')
        assert.equal(selectedGame.tracking.visibility,'public')
        assert.equal((await request('/catalog/games/' + selectedGame.mediaId)).description,'Snapshot from the first lookup.')
        assert.equal((await request(gameLookup,restoredOther,explicitLookup)).items[0].candidates[0].omniListId,selectedGame.mediaId)
        assert.deepEqual(vndbQueries,[['search','=','Synthetic VNDB Title']])
        const client = await new MongoClient(uri,{directConnection:true}).connect()
        try {
            const plan = await audit(client.db(localTarget(uri)))
            assert.equal(plan.thinRows,0)
            assert.equal(plan.orphanedBindings,0)
            // Only the reading import explicitly requested privacy.
            assert.equal(plan.privateRows,1)
            assert.equal(plan.rows,plan.attached)
        } finally { await client.close() }
    } finally {
        await stop()
        await replica?.stop()
        await rm(cwd,{recursive:true,force:true})
    }
})
