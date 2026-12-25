// Node 24: node tools/vndb_review_site.cjs <website> <current-cli> [0.4.42-cli]
// Use a local mongod (MONGOMS_SYSTEM_BINARY or an already cached binary).
// Only the recovery fixture, synthetic package and disposable accounts are used.
const assert = require('node:assert/strict')
const {mkdir, readFile, realpath, rm, writeFile} = require('node:fs/promises')
const {createRequire} = require('node:module')
const {tmpdir} = require('node:os')
const {basename, dirname, join, resolve} = require('node:path')
const {withDesktopSite, withLinkedDesktop} = require('./desktop_inventory_site.cjs')
const [website, current, previous = current] = process.argv.slice(2)
assert(website && current && Number(process.versions.node.split('.')[0]) >= 24)
process.env.MONGOMS_RUNTIME_DOWNLOAD = 'false'
const fromSite = createRequire(join(resolve(website), 'package.json'))
const api = '/api/companion/v1'
const history = api + '/installed-game-enrichments'
const title = 'Map'
const choice = 'v93602'
const alternative = 'v93601'
const approvalPattern = /^[0-9a-f]{64}$/

async function providerFixture(site) {
    // recoverySite preloads companionLoopback.cjs. With no F95 indexer it
    // blocks every outbound provider fetch, even if a cache lookup misses.
    const restart = () => site.restart(undefined, false, undefined, undefined, true)
    await restart()
    const {rememberGameEvidence, readGameEvidence, cachedVndb} = fromSite('./server/services/gameCatalog')
    const {normalizeVn} = fromSite('./server/utils/vndbProvider')
    const Cache = fromSite('mongoose').model('GameSearchCache')
    const vn = (id, name, creator, released, aliases = []) => normalizeVn({
        id, title:name, developers:creator ? [{name:creator}] : [], released, aliases,
        description:'A complete synthetic game description for the disposable test.'
    })
    const rows = [
        vn(alternative, 'MAP', 'Meadow Games', '2018-04-06'),
        vn(choice, title, 'Harbor Trail Studio', '2023-09-15'),
        vn('v93603', 'Map 2', 'Harbor Trail Studio', '2025-01-09', [title]),
        vn('v93604', title, '', '2021-02-01')
    ]
    // Keep exact-ID evidence even while one result disappears from the
    // search. A stale selection must fail despite a still-current detail.
    await rememberGameEvidence('VNDB', rows)
    for (const row of rows) assert.deepEqual(await readGameEvidence('VNDB',row.externalId),row)
    async function search(visible = rows) {
        const result = {more:false, results:visible}
        await Cache.updateOne({_id:title.toLowerCase()+':1'},
            {$set:{result, expiresAt:new Date(Date.now()+15*60_000)}}, {upsert:true})
        assert.deepEqual(await cachedVndb(title,1),result)
        assert.deepEqual(await site.send('/api/catalog/sources/vndb/search?search='+encodeURIComponent(title)),result)
    }
    await search()
    return {restart, search, rows}
}

async function install(call, scratch) {
    const path = join(scratch,'private-vndb-test-games')
    const folder = join(path,'Map-1.0-pc')
    await mkdir(join(folder,'game'),{recursive:true})
    await mkdir(join(folder,'renpy'))
    const files = new Map([
        [join(folder,'game','options.rpy'),'define config.name = _("Map")\ndefine config.version = "1.0"\n'],
        [join(folder,'renpy','bootstrap.py'),'# synthetic test\n'],
        [join(folder,'Map.exe'),'MZ synthetic binary'],
        [join(folder,'Map.py'),'renpy.bootstrap.bootstrap("synthetic")\n'],
        [join(folder,'persistent'),'synthetic save marker']
    ])
    for (const [file, contents] of files) await writeFile(file,contents)
    await call('desktop_adopt',{path,legacy:false,enroll:false,provisional:false})
    await call('scan_root',{path})
    const plan = await call('desktop_link_initial',{compare_catalog:true})
    if (plan.pages.length) await call('desktop_link_pages',{media:plan.pages})
    const copies = (await call('f95_discovery')).rows
    assert.equal(copies.length,1)
    assert.equal(copies[0].fileIdentity.title,title)
    const cards = (await call('library')).media
    assert.equal(cards.length,1)
    const [card] = cards
    assert.equal(card.id,copies[0].media)
    assert(card.accountTracked && card.accountNeedsDetails && card.accountEntity && card.accountTracking)
    return {card, files}
}

async function verify(site, provider, {owner,browser,scratch,call,sync,restartDesktop}) {
    const {Entity,Source} = fromSite('./server/services/gameCatalog')
    const Item = fromSite('./server/models/mediaListItem')
    const {Receipt} = fromSite('./server/models/companion')
    const {card,files} = await install(call,scratch)
    const {accountEntity:page,accountTracking:tracking,id:media} = card
    const review = (mode, fields={}) => call('desktop_page_review',{mode,...fields})
    const choose = approval => review('choose-vndb',{media,approval})
    const read = async () => {
        const changes = (await site.send(api+'/sync',browser.access_token)).changes
        const entries = changes.filter(row=>row.type==='tracking' && !row.deleted)
        assert.equal(entries.length,1)
        const [entry] = entries
        assert.equal(entry.id,tracking)
        assert.equal(entry.value.media.id,page)
        assert.equal(entry.value.visibility,'public')
        assert.equal(entry.value.media.provisional,false)
        assert.equal(entry.value.media.title,title)
        assert.doesNotMatch(JSON.stringify(entry),/private-vndb-test-games|linkFingerprint|synthetic save marker|options\.rpy/)
        return entry
    }
    const original = await read()
    assert.equal(original.value.media.workState,'details-under-review')
    assert.deepEqual(original.value.media.externalRefs,[])
    async function rate(rating) {
        const before = await read()
        await site.send(api+'/mutations',browser.access_token,
            {type:'tracking',id:tracking,baseRevision:before.revision,patch:{rating}})
        await sync()
        const result = await read()
        assert.equal(result.value.rating,rating)
        assert(result.revision>before.revision)
        return result
    }
    async function preview() {
        const result = await review('vndb',{media})
        assert.equal(result.supported,true)
        assert.equal(result.title,title)
        assert.equal(result.more,false)
        const offers = result.candidates.filter(row=>row.approval)
        assert.deepEqual(offers.map(row=>row.id).sort(),[alternative,choice])
        assert.equal(new Set(offers.map(row=>row.approval)).size,2)
        for (const row of offers) {
            const listing = provider.rows.find(v=>v.externalId===row.id)
            assert.match(row.approval,approvalPattern)
            assert.equal(row.title,listing.metadata.title)
            assert.equal(row.developer,listing.metadata.developer)
            assert.equal(row.releaseDate,listing.metadata.releaseDate)
        }
        return Object.fromEntries(offers.map(row=>[row.id,row.approval]))
    }
    async function refuse(approval, expected) {
        // The native API may report a held choice or reject a stale digest.
        // Neither outcome may have created a duplicate or modified the page.
        await choose(approval).then(result=>{
            assert.equal(result.promoted,0)
            assert(result.held>0)
        },error=>assert.equal(error.message,'Native request failed'))
        assert.deepEqual(await read(),expected)
        assert.equal(await Item.countDocuments({user:owner}),1)
        assert.equal(await Entity.countDocuments({kind:'GAME'}),1)
    }
    async function check(linked, rating) {
        const entry = await read()
        assert.equal(entry.value.rating,rating)
        assert.equal(entry.value.status,original.value.status)
        assert.equal(entry.value.media.workState,linked?'identified':'details-under-review')
        const refs = linked ? [['VNDB',choice]] : []
        const publicPage = await site.send(api+'/catalog/public/'+page,null)
        for (const game of [entry.value.media,publicPage]) {
            assert.equal(game.title,title)
            assert.deepEqual(game.externalRefs.map(ref=>[ref.provider,ref.externalId]),refs)
        }
        assert.equal(await Item.countDocuments({user:owner}),1)
        assert.equal(await Entity.countDocuments({kind:'GAME'}),1)
        assert.equal((await Entity.findById(page).lean()).mergedInto,undefined)
        assert.equal(await Source.countDocuments({}),Number(linked))
        if (linked) {
            assert.equal(publicPage.developer,'Harbor Trail Studio')
            const source = await Source.findOne({source:'VNDB',externalId:choice}).lean()
            assert.equal(String(source.entityId),page)
            assert.equal(String(source.linkedBy),owner)
        }
        const cards = (await call('library')).media
        assert.equal(cards.length,1)
        const [saved] = cards
        assert.equal(saved.id,media)
        assert.equal(saved.accountEntity,page)
        assert.equal(saved.accountTracking,tracking)
        assert.equal(saved.accountNeedsDetails,!linked)
        assert.deepEqual(saved.accountProviders,linked?['VNDB']:[])
        return entry
    }

    await rate(8)
    await restartDesktop(current)
    const stale = await preview()
    const baseline = await rate(7)
    await refuse(stale[choice],baseline)
    const offers = await preview()
    assert.notEqual(offers[choice],stale[choice])
    await provider.search(provider.rows.filter(row=>row.externalId!==alternative))
    await refuse(offers[alternative],baseline)
    await provider.search()
    await check(false,7)
    const fresh = await preview()
    // A real public title search does not populate a separate detail cache.
    // The exact selected result must be sufficient without a second lookup.
    const removed = await fromSite('mongoose').model('GameSearchCache').deleteOne({_id:'verified:VNDB:'+choice})
    assert.equal(removed.deletedCount,1)
    const applied = await choose(fresh[choice])
    assert.equal(applied.promoted,1)
    assert.equal(applied.held,0)
    const updated = await check(true,7)
    assert(updated.revision>baseline.revision)
    await refuse(fresh[choice],updated)

    // History is bound to the original owner, even with the correct raw
    // receipt key, tracking ID and revision from this disposable test.
    const other = await site.account('other-vndb-review')
    const record = await Receipt.findOne({owner,'gameEnrichments.externalId':choice}).select('key').lean()
    assert(record?.key)
    assert.deepEqual((await site.send(history,other.desktop)).entries,[])
    await site.send(history+'/undo',other.desktop,
        {receipt:record.key,trackingId:tracking,baseRevision:updated.revision},409)
    assert.deepEqual(await read(),updated)

    await provider.restart()
    await restartDesktop(current)
    assert.deepEqual(await check(true,7),updated)
    const pageHistory = await review('preview')
    assert.equal(pageHistory.recent.length,1)
    const [row] = pageHistory.recent
    assert.equal(row.provider,'VNDB')
    assert.equal(row.id,choice)
    assert.equal(row.current,true)
    assert.match(row.receipt,approvalPattern)
    assert.equal((await review('undo',{receipt:row.receipt})).restored,true)
    await assert.rejects(review('undo',{receipt:row.receipt}))
    const restored = await check(false,7)
    assert(restored.revision>updated.revision)
    await refuse(fresh[choice],restored)
    await restartDesktop(current)
    await sync()
    assert.deepEqual((await review('preview')).recent,[])
    assert.deepEqual(await check(false,7),restored)
    for (const [file,contents] of files) assert.equal(await readFile(file,'utf8'),contents)
    console.log(JSON.stringify({ok:true,alternatives:2,explicitChoice:true,staleRejected:true,
        missingChoiceRejected:true,wrongOwnerRejected:true,websiteRestart:true,desktopRestart:true,
        originalPage:true,originalTracking:true,rating:7,restored:true,duplicateImports:0,unchangedFiles:true}))
}

async function run(site) {
    assert.match(site.uri,/^mongodb:\/\/127\.0\.0\.1:\d+\/omnilist_recovery_disposable/)
    assert.match(site.getOrigin(),/^http:\/\/127\.0\.0\.1:\d+$/)
    const provider = await providerFixture(site)
    let disposable
    try {
        await withLinkedDesktop(site,previous,async session=>{
            const root = await realpath(session.scratch)
            assert.equal(dirname(root),await realpath(tmpdir()))
            assert.match(basename(root),/^omnilist-pilot-[\w-]{6}$/)
            disposable = root
            return verify(site,provider,session)
        })
    } finally {
        if (disposable) await rm(disposable,{recursive:true,force:true,maxRetries:3})
    }
}
withDesktopSite(website,run).catch(error=>{console.error(error);process.exitCode=1})
