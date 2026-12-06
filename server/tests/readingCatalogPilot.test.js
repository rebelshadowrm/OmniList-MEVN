const {test} = require('node:test')
const assert = require('node:assert/strict')
const {once} = require('node:events')
const {randomUUID} = require('node:crypto')
const express = require('express')
const mongoose = require('mongoose')
const {MongoMemoryReplSet} = require('mongodb-memory-server-core')
const User = require('../models/user/user')
const AccountTitle = require('../models/mediaListItem')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const ReadingCatalog = require('../providers/readingCatalog')
const Device = require('../models/companionDevice')
const {generateAccessToken} = require('../security/authenticateUser')
const models = require('../models/companion')
const curated = require('../../shared/companion/v1/fixtures/reading-publisher-pilot.json')

test('publisher catalog and private reading round-trip using only a disposable DB', async t => {
    process.env.MONGOMS_RUNTIME_DOWNLOAD = 'false'
    process.env.ACCESS_TOKEN_SECRET = randomUUID()
    process.env.REFRESH_TOKEN_SECRET = randomUUID()
    delete process.env.OMNILIST_ENV
    let replica, http, origin
    const prefix = '/api/companion/v1'
    const start = async () => {
        const app = express()
        app.use(prefix, require('../routes/api/companion'))
        app.use(express.json())
        for (const route of ['login', 'register', 'mediaList']) {
            app.use('/api/' + (route === 'mediaList' ? 'media-list' : route), require('../routes/api/' + route))
        }
        http = app.listen(0, '127.0.0.1')
        await once(http, 'listening')
        origin = 'http://127.0.0.1:' + http.address().port
    }
    const stop = async () => {
        if (!http) return
        const server = http
        http = undefined
        const finish = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        server.closeAllConnections()
        await finish
    }
    const send = async (path, token, body, requestKey = randomUUID()) => {
        const response = await fetch(origin + path, {
            method: body === undefined ? 'GET' : 'POST',
            headers: {'Content-Type': 'application/json', 'Idempotency-Key': requestKey,
                ...(token && {Authorization: 'Bearer ' + token})},
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(5000),
        })
        return {status: response.status, body: await response.json()}
    }
    const exact = (token, externalRef) => send(prefix + '/catalog/match', token, {externalRefs: [externalRef]})
    const loginBody = name => ({email: name + '@example.test', password: 'fixture-only-password'})
    const login = async name => {
        const result = await send('/api/login', null, loginBody(name))
        assert.equal(result.status, 200)
        return result.body.accessToken
    }
    const register = async (name, admin = false) => {
        const result = await send('/api/register', null, loginBody(name))
        assert.equal(result.status, 201)
        if (admin) await User.updateOne({_id: result.body._id}, {$set: {role: 'ADMIN'}})
        return {token: await login(name), userId: result.body._id}
    }
    try {
        replica = await MongoMemoryReplSet.create({replSet: {count: 1, dbName: 'reading_catalog_pilot_disposable'}})
        const connect = () => mongoose.connect(replica.getUri())
        await connect()
        await Promise.all([User, AccountTitle, Entity, Source, ...Object.values(models)].map(model => model.init()))
        await start()
        const admin = await register('publisher-admin', true)
        const owner = await register('reader-one')
        const other = await register('reader-two')
        assert.equal(curated.rows.length, 4)
        const ids = new Map()
        for (const row of curated.rows) {
            const {media, creditEvidence} = row
            const ref = media.externalRefs[0]
            assert.equal(creditEvidence.url, media.publication.officialSources[0].url)
            assert.ok(creditEvidence.credits.length)
            assert.ok(ref.provider === 'WEBTOON' || ref.provider === 'TAPAS')
            const publicUrl = new URL(creditEvidence.url)
            assert.equal(publicUrl.protocol, 'https:')
            assert.equal(publicUrl.hostname, ref.provider === 'WEBTOON' ? 'www.webtoons.com' : 'tapas.io')
            assert.equal(ref.externalId, ref.provider === 'WEBTOON' ? publicUrl.searchParams.get('title_no') : publicUrl.pathname.split('/')[2])
            assert.equal((await exact(admin.token, ref)).body.outcome, 'unmatched')
            const operation = {type: 'identity', baseRevision: 0, media}
            assert.equal((await send(prefix + '/mutations', owner.token, operation)).status, 403)
            const key = randomUUID()
            const applied = await send(prefix + '/mutations', admin.token, operation, key)
            assert.equal(applied.status, 200)
            const id = applied.body.results[0].id
            assert.deepEqual(await send(prefix + '/mutations', admin.token, operation, key), applied)
            assert.equal((await send(prefix + '/mutations', admin.token, operation)).status, 409)
            const found = await exact(other.token, ref)
            assert.equal(found.body.outcome, 'exact')
            assert.equal(found.body.matches[0].id, id)
            const payload = await send(prefix + '/catalog/public/' + id)
            assert.equal(payload.status, 200)
            assert.equal(payload.body.title, media.title)
            assert.deepEqual(payload.body.externalRefs, [ref])
            assert.deepEqual(payload.body.publication.officialSources, media.publication.officialSources)
            ids.set(media.title, id)
        }
        const alias = await send(prefix + '/catalog/match', owner.token, {title: 'Lore Olympus', kind: 'WEBCOMIC'})
        assert.equal(alias.body.outcome, 'candidates', 'Name alone never grants an exact merge')

        const candidatePath = prefix + '/catalog/reading-candidates'
        assert.equal((await send(candidatePath, undefined, {title: 'Lore Olympus'})).status, 401)
        assert.equal((await send(candidatePath, owner.token, {title: 'Lore Olympus', site: 'discarded'})).status, 400)
        assert.equal((await send(candidatePath, owner.token, {title: 'https://reader.example.test/fixture'})).status, 400)
        assert.deepEqual((await send(candidatePath, owner.token, {title: 'Lore Olympus'})).body.matches.map(match => match.id),
            [ids.get('Lore Olympus')])

        const providerPath = prefix + '/catalog/reading-provider-candidates'
        const requests = []
        t.mock.method(ReadingCatalog,'lookupReadingProviders',async input => {
            requests.push(input)
            return {state:'partial',candidates:[],providers:[
                {provider:'KITSU',state:'unmatched'},{provider:'MANGAUPDATES',state:'rate_limited',retryAfter:3},
            ]}
        })
        assert.equal((await send(providerPath,undefined,{title:'Lore Olympus'})).status,401)
        for (const body of [
            {title:'https://private.example.test/series'},{title:'private.example.test/series'},
            {title:'Valid Title', chapter:'4'},{title:'Valid Title',providers:['KITSU']},{title:'x'.repeat(181)},
        ]) assert.equal((await send(providerPath,owner.token,body)).status,400)
        assert.deepEqual(requests,[])
        const providerResult = await send(providerPath,owner.token,{title:'Lore Olympus'})
        assert.equal(providerResult.status,200)
        assert.equal(providerResult.body.state,'partial')
        assert.deepEqual(requests,[{title:'Lore Olympus',providers:['KITSU','MANGAUPDATES']}])

        const distinct = 'Fixture-only unpublished comic'
        const localKey = 'pilot-unmatched-title'
        // Test-only host. No URL is requested or opened by this server acceptance test.
        const link = 'https://reader.example.test/editions/fixture/chapter-12.5'
        const chapter = {completedChapter: '12', resumeChapter: '12.5', status: 'reading'}
        const readingSources = [{label: 'OmniList Browser resume', url: link}]
        const applied = await send(prefix + '/imports', owner.token, {rows: [
            {media: {id: ids.get('The Mafia Nanny')}, baseRevision: 0, patch: chapter},
            {media: {kind: 'WEBCOMIC', title: distinct, localKey}, baseRevision: 0, patch: chapter},
        ]})
        assert.equal(applied.status, 200)
        const [linkedRow, privateRow] = applied.body.results
        assert.notEqual(linkedRow.id, privateRow.id)
        assert.equal((await send(prefix + '/sync')).status, 401)
        // Model both device sessions as already authorized by ordinary browser sign-in.
        const createBrowser = async user => {
            const device = await Device.create({clientId: 'omnilist-browser', owner: user.userId, sessionVersion: 0,
                state: 'active', expiresAt: new Date(Date.now() + 60_000)})
            return {id: device.id, token: generateAccessToken({_id: user.userId, sessionVersion: 0}, {deviceSessionId: device.id})}
        }
        const sourceBrowser = await createBrowser(owner)
        const foreignBrowser = await createBrowser(other)
        const inventory = prefix + '/reading-inventory'
        const capture = {sourceKey:'a'.repeat(64),mediaId:ids.get('The Mafia Nanny'),title:'Fixture observed series',
            origin:'https://reader.example.test',series:'fixture',resumeChapter:'12.5',
            observations:[{url:link,alternateUrl:link.replace('reader.example.test','alternate.example.test'),
                chapter:'12.5',availability:'replacement-review'}]}
        assert.equal((await send(inventory,sourceBrowser.token,{confirmed:false,rows:[capture]})).status,400)
        assert.equal((await send(inventory,owner.token,{confirmed:true,rows:[capture]})).status,403)
        const appliedInventory = await send(inventory,sourceBrowser.token,{confirmed:true,rows:[capture]})
        assert.equal(appliedInventory.status,200)
        assert.equal(appliedInventory.body.results[0].id,linkedRow.id)
        assert.equal((await send(inventory,sourceBrowser.token,{confirmed:true,rows:[capture]})).body.results[0].skipped,true)
        assert.equal((await send(inventory+'/'+linkedRow.id,foreignBrowser.token)).status,404)
        const inventoryReadback = await send(inventory+'/'+linkedRow.id,sourceBrowser.token)
        assert.equal(inventoryReadback.status,200)
        assert.equal(inventoryReadback.body.rows[0].observations[0].url,link)
        assert.equal((await send(inventory,sourceBrowser.token,{confirmed:true,rows:[{...capture,title:'Changed title'}]})).status,409)
        const rowFor = (response, id) => response.body.changes.find(change => change.id === id)
        await t.test('reviewed inventory promotion preserves the original tracking row and private observations',async () => {
            const {mediaId:unused,...privateCapture} = {...capture,sourceKey:'b'.repeat(64),title:'Synthetic promotion control'}
            const saved = await send(inventory,sourceBrowser.token,{confirmed:true,rows:[privateCapture]})
            assert.equal(saved.status,200)
            const trackingId = saved.body.results[0].id
            const beforePromotion = rowFor(await send(prefix+'/sync',sourceBrowser.token),trackingId)
            assert.equal(beforePromotion.value.media.provisional,true)
            const [newMedia] = [...ids.values()].filter(id => id !== capture.mediaId)
            const operation = {type:'tracking',id:trackingId,mediaId:newMedia,baseRevision:beforePromotion.revision,patch:{}}
            assert.equal((await send(prefix+'/mutations',foreignBrowser.token,operation)).status,404)
            assert.equal((await send(prefix+'/mutations',sourceBrowser.token,{...operation,mediaId:capture.mediaId})).status,409)
            const promoted = await send(prefix+'/mutations',sourceBrowser.token,operation)
            assert.equal(promoted.status,200)
            assert.equal(promoted.body.results[0].id,trackingId)
            const replay = await send(inventory,sourceBrowser.token,{confirmed:true,rows:[{...privateCapture,mediaId:newMedia}]})
            assert.equal(replay.status,200)
            assert.equal(replay.body.results[0].id,trackingId)
            assert.equal(replay.body.results[0].skipped,true)
            const readback = rowFor(await send(prefix+'/sync',sourceBrowser.token),trackingId)
            assert.equal(readback.value.media.id,newMedia)
            assert.equal(readback.value.resumeChapter,beforePromotion.value.resumeChapter)
            assert.equal(readback.value.status,beforePromotion.value.status)
            assert.equal((await send(inventory+'/'+trackingId,sourceBrowser.token)).body.rows[0].observations[0].url,link)
            assert.equal((await send(prefix+'/mutations',sourceBrowser.token,{type:'tracking',id:trackingId,baseRevision:readback.revision,delete:true})).status,200)
        })
        for (const entry of [linkedRow, privateRow]) {
            const before = rowFor(await send(prefix + '/sync', sourceBrowser.token), entry.id)
            assert.deepEqual(before.value.readingSources, [], 'Sign-in and reading progress do not opt into URL sharing')
            const attach = {type: 'tracking', id: entry.id, baseRevision: before.revision, patch: {readingSources}}
            assert.equal((await send(prefix + '/mutations', foreignBrowser.token, attach)).status, 404)
            const result = await send(prefix + '/mutations', sourceBrowser.token, attach)
            assert.equal(result.status, 200)
            assert.equal(result.body.results[0].id, entry.id)
            const saved = rowFor(await send(prefix + '/sync', sourceBrowser.token), entry.id)
            assert.equal(saved.value.media.id, before.value.media.id)
            assert.equal(saved.value.completedChapter, before.value.completedChapter)
            assert.equal(saved.value.resumeChapter, before.value.resumeChapter)
            assert.deepEqual(saved.value.readingSources, readingSources)
        }
        const hidden = await send(prefix + '/catalog/match', owner.token, {localKey})
        assert.equal(hidden.body.outcome, 'exact')
        const privateIdentity = hidden.body.matches[0].id
        assert.equal(hidden.body.matches[0].provisional, true)

        const route = prefix + '/reading-resume/' + linkedRow.id
        const tracked = rowFor(await send(prefix + '/sync', sourceBrowser.token), linkedRow.id)
        const bound = {source:{origin:'https://reader.example.test', series:'fixture',
            pattern:'^/editions/([^/]+)/chapter-([^/]+)/?$'}, chapter:'12.5', url:link + '/'}
        const review = {confirmed:true, baseRevision:tracked.revision, sourceRevision:0, resume:bound}
        assert.equal((await send(route)).status, 401)
        assert.equal((await send(route, owner.token)).status, 403)
        assert.deepEqual((await send(route, sourceBrowser.token)).body, {state:'unmatched', sourceRevision:0, resume:null})
        assert.equal((await send(route, foreignBrowser.token, review)).status, 404)
        for (const url of ['https://other.example.test/editions/fixture/chapter-12.5/',
            'http://reader.example.test/editions/fixture/chapter-12.5/',
            bound.url + '?token=sensitive', bound.url + '#fragment', link.replace('12.5', '14'),
            'https://reader.example.test/editions/different/chapter-12.5/']) {
            assert.equal((await send(route, sourceBrowser.token, {...review,resume:{...bound,url}})).status, 400)
        }
        assert.equal((await send(route, sourceBrowser.token, {...review,confirmed:false})).status, 400)
        assert.equal((await send(route, sourceBrowser.token, {...review,baseRevision:tracked.revision-1})).status, 409)
        const idempotency = randomUUID()
        const written = await send(route, sourceBrowser.token, review, idempotency)
        assert.equal(written.status, 200, JSON.stringify(written.body))
        assert.equal(written.body.sourceRevision, 1)
        assert.deepEqual(await send(route, sourceBrowser.token, review, idempotency), written)
        assert.equal((await send(route, sourceBrowser.token, review)).status, 409)
        assert.equal((await send(route, foreignBrowser.token)).status, 404)
        assert.doesNotMatch(JSON.stringify((await send(prefix + '/sync', sourceBrowser.token)).body), /reading-resume|reader\.example\.test[^"]*12\.5\//)
        assert.doesNotMatch(JSON.stringify((await send(prefix + '/export', owner.token)).body), /reading-resume|reader\.example\.test[^"]*12\.5\//)


        const siteEntry = await send('/api/media-list', owner.token, {user:owner.userId, mediaType:'MANGA', source:'ANILIST',
            mediaId:815003, title:'Site-created reading fixture', status:'reading', progress:3, progressUnit:'chapters'})
        assert.equal(siteEntry.status,201)
        const siteId = siteEntry.body._id
        const sitePath = prefix + '/reading-resume/' + siteId
        const siteOriginal = rowFor(await send(prefix + '/sync',sourceBrowser.token),siteId)
        assert.equal(siteOriginal.value.progress,3)
        assert.equal(siteOriginal.value.resumeChapter,null)
        const siteProgress = await send(prefix + '/mutations',sourceBrowser.token,{
            type:'tracking',id:siteId,baseRevision:siteOriginal.revision,patch:{completedChapter:'3',resumeChapter:'4'},
        })
        assert.equal(siteProgress.status,200)
        const siteSource = {source:{...bound.source,series:'website-entry'},chapter:'4',
            url:'https://reader.example.test/editions/website-entry/chapter-4/'}
        const siteAttach = await send(sitePath,sourceBrowser.token,{confirmed:true,sourceRevision:0,
            baseRevision:siteProgress.body.results[0].revision,resume:siteSource})
        assert.equal(siteAttach.status,200)
        assert.equal(siteAttach.body.id,siteId)
        assert.deepEqual((await send(sitePath,sourceBrowser.token)).body,{state:'exact',sourceRevision:1,resume:siteSource})
        assert.equal(rowFor(await send(prefix + '/sync',sourceBrowser.token),siteId).value.media.id,siteOriginal.value.media.id)


        // Stop/recreate the HTTP listener and close/reopen the DB connection before a fresh login.
        await stop()
        await mongoose.disconnect()
        await connect()
        await start()
        const freshToken = await login('reader-one')
        const freshBrowser = await createBrowser(owner)
        const freshRead = await send(route, freshBrowser.token)
        assert.equal(freshRead.status, 200)
        assert.deepEqual(freshRead.body, {state:'exact',sourceRevision:1,resume:bound})

        const readback = await send(prefix + '/sync', freshBrowser.token)
        assert.equal(readback.body.changes.filter(change => !change.deleted && change.type === 'tracking').length, 3)
        assert.deepEqual((await send(sitePath, freshBrowser.token)).body,{state:'exact',sourceRevision:1,resume:siteSource})
        const foreignWebsite = await send('/api/media-list/' + owner.userId, other.token)
        assert.doesNotMatch(JSON.stringify(foreignWebsite.body), /reader\.example\.test|privateExactResume/)
        assert.equal((await send(prefix + '/export', sourceBrowser.token)).status,403)

        assert.equal(readback.status, 200)
        for (const result of [linkedRow, privateRow]) {
            const record = readback.body.changes.find(change => change.id === result.id)?.value
            assert.ok(record)
            assert.equal(record.completedChapter, '12')
            assert.equal(record.resumeChapter, '12.5')
            assert.deepEqual(record.readingSources, readingSources)
        }
        for (const reader of [freshToken, other.token]) {
            assert.deepEqual((await send(candidatePath, reader, {title: distinct})).body,
                {outcome: 'unmatched', matches: [], truncated: false})
        }
        const leakage = new RegExp('fixture-only unpublished comic|reader\\.example\\.test|chapter-12\\.5', 'i')
        for (const view of [
            await send(prefix + '/catalog/public/' + ids.get('The Mafia Nanny')),
            await send(prefix + '/catalog/public/' + privateIdentity),
            await send(prefix + '/catalog/identities/' + privateIdentity, other.token),
            await send(prefix + '/sync', other.token),
            await send('/api/media-list/' + owner.userId, other.token),
        ]) assert.doesNotMatch(JSON.stringify(view.body), leakage)
        const foreignRead = await send(prefix + '/sync', foreignBrowser.token)
        assert.equal(foreignRead.status, 200)
        assert.doesNotMatch(JSON.stringify(foreignRead.body), leakage)
        const stale = rowFor(readback, linkedRow.id)
        assert.equal((await send(prefix + '/mutations', freshBrowser.token, {
            type: 'tracking', id: linkedRow.id, baseRevision: stale.revision, patch: {resumeChapter: '13'},
        })).status, 200)
        const current = rowFor(await send(prefix + '/sync', freshBrowser.token), linkedRow.id)
        assert.equal(current.value.resumeChapter, '13')
        assert.deepEqual(current.value.readingSources, readingSources, 'Legacy links are not guaranteed to be the current chapter')
        assert.deepEqual((await send(route, freshBrowser.token)).body, {state:'stale',sourceRevision:1,resume:null})
        assert.equal((await send(route, freshBrowser.token, {...review,baseRevision:current.revision,sourceRevision:1})).status,409)
        const lower = {source:bound.source,chapter:'11',url:'https://reader.example.test/editions/fixture/chapter-11/'}
        const reread = await send(route, freshBrowser.token, {...review,baseRevision:current.revision,sourceRevision:1,resume:lower})
        assert.equal(reread.status,409)
        assert.equal(reread.body.code,'resume_chapter_changed')
        const kept = rowFor(await send(prefix + '/sync', freshBrowser.token),linkedRow.id)
        assert.equal(kept.value.resumeChapter,'13')
        assert.equal(kept.value.completedChapter,'12')
        assert.equal((await send(prefix + '/mutations', freshBrowser.token, {
            type: 'tracking', id: linkedRow.id, baseRevision: kept.revision, patch: {resumeChapter:'12.5'},
        })).status,200)
        assert.deepEqual((await send(route,freshBrowser.token)).body,{state:'stale',sourceRevision:1,resume:null},
            'progress returning to its previous value must not resurrect old exact evidence')
        const corrected = rowFor(await send(prefix + '/sync',freshBrowser.token),linkedRow.id)
        assert.equal((await send(route, freshBrowser.token, {...review,baseRevision:corrected.revision,sourceRevision:1,resume:null})).status,200)
        assert.deepEqual((await send(route, freshBrowser.token)).body, {state:'unmatched',sourceRevision:2,resume:null})

        await Device.updateOne({_id: freshBrowser.id}, {$set: {state: 'revoked'}})
        assert.equal((await send(prefix + '/sync', freshBrowser.token)).status, 403)
        assert.equal((await send(sitePath, freshBrowser.token)).status, 403)
        assert.equal((await send(sitePath, freshBrowser.token, review)).status, 403)
        assert.deepEqual((await send(sitePath,sourceBrowser.token)).body,
            {state:'exact',sourceRevision:1,resume:siteSource})
        assert.equal((await send(prefix + '/catalog/public/' + privateIdentity)).status, 404)
        assert.equal((await send(prefix + '/catalog/identities/' + privateIdentity, other.token)).status, 404)
    } finally {
        await stop()
        await mongoose.disconnect()
        await replica?.stop()
    }
})
