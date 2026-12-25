// Real .42 -> current native consent, signed review and guarded undo. Supply
// the Website checkout, current CLI and .42 CLI. Use Node 24 and local mongod.
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {once} = require('node:events')
const {mkdir, writeFile, readFile, readdir, realpath, rm} = require('node:fs/promises')
const {createServer} = require('node:http')
const {createRequire} = require('node:module')
const {tmpdir} = require('node:os')
const {basename, dirname, join, resolve, sep} = require('node:path')
const {DatabaseSync} = require('node:sqlite')
const {withDesktopSite,withLinkedDesktop} = require('./desktop_inventory_site.cjs')
const [website,current,previous] = process.argv.slice(2)
assert(website && current && previous)
assert(Number(process.versions.node.split('.')[0]) >= 24)
const fromSite = createRequire(join(resolve(website),'package.json'))
const developer = 'Harbor Studio'
const fixtures = [
    {id:'93401',title:'Garden Walk',alias:'夜の散歩'},
    {id:'93402',title:'River Harbor',cached:true},
    {id:'93400',title:'Evening Meadow',credited:true},
    {id:'93403',title:'Sea Adventures',stale:true},
    {id:'93404',title:'Hidden Bridges',conflict:true}
]
const accepted = fixtures.slice(0,3)
const ids = rows => rows.map(item=>item.id).sort()

async function setup(call,root) {
    const files = new Map()
    for (const item of fixtures) {
        const stem = item.stem = item.title.replaceAll(' ','')
        const game = join(root,stem+'-1.0-pc')
        await mkdir(join(game,'game'),{recursive:true})
        await mkdir(join(game,'renpy'))
        item.asset = join(game,'game','options.rpy')
        const identity = item.alias ? [
            'define config.name = _("'+item.alias+'")',
            'define build.name = "'+stem+'"',
            'define config.save_directory = "'+stem+'-1678923547"'
        ] : item.credited ? ['define config.name = _("'+item.title+' by '+developer+'")'] : []
        files.set(item.asset,[...identity,'define config.version = "1.0"',''].join('\n'))
        files.set(join(game,'renpy','bootstrap.py'),'# synthetic test')
        files.set(join(game,stem+'.exe'),'MZ synthetic binary')
        files.set(join(game,stem+'.py'),'renpy.bootstrap.bootstrap("synthetic")\n')
        files.set(join(game,'persistent'),'synthetic save marker')
    }
    for (const [path,body] of files) await writeFile(path,body)
    await call('desktop_adopt',{path:root,legacy:false,enroll:false,provisional:false})
    await call('scan_root',{path:root})
    const plan = await call('desktop_link_initial',{compare_catalog:true})
    if (plan.pages.length) await call('desktop_link_pages',{media:plan.pages})
    const rows = (await call('library')).media
    const copies = (await call('f95_discovery')).rows
    assert.equal(rows.length,fixtures.length)
    for (const item of fixtures) {
        item.copy = copies.find(copy=>copy.path.includes(item.stem+'-1.0-pc'))
        assert(item.copy)
        item.before = rows.find(row=>row.id===item.copy.media)
        assert(item.before.accountTracked && item.before.accountNeedsDetails)
        if (item.credited) assert.equal(item.copy.fileIdentity.title,item.title+' by '+developer)
        if (item.alias) {
            assert.equal(item.copy.fileIdentity.title,item.alias)
            assert.deepEqual(item.copy.fileIdentity.hints,[item.stem])
        }
    }
    return files
}

// Seed only the disposable old client's search decisions. All confirmations,
// catalog changes, account mutations and reversals run through native commands.
function searches(home) {
    const db = new DatabaseSync(join(home,'library.sqlite3'))
    const catalog = new DatabaseSync(join(home,'f95-catalogue.sqlite3'))
    try {
        catalog.exec('CREATE TABLE listing(thread TEXT,title TEXT,label TEXT,metadata TEXT,seen INTEGER,PRIMARY KEY(thread,title));'+
            'CREATE TABLE receipt(lookup BLOB,ids TEXT,pages INTEGER,seen INTEGER)')
        for (const item of fixtures) {
            const {id,title,stem,copy,cached} = item
            const thread = {id,title,creator:developer,...(item.credited?{tags:['Story']}:{})}
            const decision = {thread:cached?null:thread,reason:cached?'no_title_candidate':item.credited?'file_title_match':'filename_match',
                candidates:[thread],failure:null,queries:[{term:title,field:'search',pages:1,results:1,limited:false}]}
            db.prepare('INSERT INTO f95_lookup VALUES(?,?,?)').run(copy.installation,copy.evidence,JSON.stringify(decision))
            const seen = Math.floor(Date.now()/1000)
            catalog.prepare('INSERT INTO listing VALUES(?,?,?,?,?)').run(id,title,stem.toLowerCase(),
                JSON.stringify({...thread,prefixes:['7','13'],tags:['Story'],version:'v1.0'}),seen)
            if (cached || item.credited) {
                const key=createHash('sha256').update('/sam/latest_alpha/latest_data.php:games:likes:15:search:'+title.toLowerCase()).digest()
                catalog.prepare('INSERT INTO receipt VALUES(?,?,1,?)').run(key,JSON.stringify([id]),seen)
            }
        }
    } finally { catalog.close(); db.close() }
}

async function verify(site,{scratch,browser,call,sync,restartDesktop},reopenSite) {
    const {rememberGameEvidence} = fromSite('./server/services/gameCatalog')
    const {sourceIdentity} = fromSite('./server/utils/gameInput')
    const Source = fromSite('./server/models/entitySource')
    const Entity = fromSite('./server/models/catalogEntity')
    const local = (mode,extra={})=>call('desktop_link_safe',{mode,...extra})
    const pages = (mode,extra={})=>call('desktop_page_review',{mode,...extra})
    const tracking = async () => (await site.send('/api/companion/v1/sync',browser.access_token))
        .changes.filter(row=>row.type==='tracking' && !row.deleted)
    const files = await setup(call,join(scratch,'private-test-games'))
    const profiles = join(scratch,'desktop','profiles')
    const names = (await readdir(profiles)).filter(name=>/^[a-f0-9]{64}$/.test(name))
    assert.equal(names.length,1)
    const home = await realpath(join(profiles,names[0]))
    assert(home.startsWith((await realpath(scratch))+sep))
    searches(home)
    await rememberGameEvidence('F95',fixtures.map(({id,title,conflict,cached})=>({
        externalId:id,metadata:{title:conflict?'A Different Game':title,developer,description:cached?'':'A complete synthetic description.',
            threadId:id,threadUrl:sourceIdentity('F95',id).url}
    })))
    const first = fixtures[0]
    const prior = (await tracking()).find(row=>row.id===first.before.accountTracking)
    await site.send('/api/companion/v1/mutations',browser.access_token,
        {type:'tracking',id:prior.id,baseRevision:prior.revision,patch:{rating:9}})
    await sync()
    const original = await tracking()
    assert.equal(original.length,fixtures.length)
    assert.equal(original.find(row=>row.id===first.before.accountTracking).value.media.title,first.alias)
    const credited = accepted.find(item=>item.credited)
    assert.equal(original.find(row=>row.id===credited.before.accountTracking).value.media.title,credited.title+' by '+developer)
    await restartDesktop(current)
    const old = await local('preview')
    const stale = fixtures.find(item=>item.stale)
    assert(old.candidates.some(row=>row.thread===stale.id))
    files.set(stale.asset,'define config.name = "Replaced Game"\n')
    await writeFile(stale.asset,files.get(stale.asset))
    await assert.rejects(local('apply',{approval:old.digest}))
    const review = await local('preview')
    assert.equal(review.holds.some(row=>row.thread===stale.id),true)
    assert.deepEqual(review.candidates.map(row=>row.thread),['93400','93401','93402','93404'])
    assert.notEqual(old.digest,review.digest)
    const preview = await pages('preview')
    assert.equal(preview.supported,true)
    assert.deepEqual(ids(preview.candidates),ids(accepted))
    assert(preview.candidates.every(row=>row.pending))
    const selection = preview.candidates.map(({media,id})=>({media,selected:id!==first.id}))
    const hold = pages=>call('desktop_page_hold',{pages})
    await assert.rejects(hold([selection[0],selection[0]]))
    await assert.rejects(hold([selection[0],{media:'missing',selected:false}]))
    assert((await pages('preview')).candidates.every(row=>!row.deferred))
    assert.equal((await hold(selection)).held,accepted.length)
    const started = await local('apply',{approval:review.digest})
    assert.equal(started.confirmed,1)
    assert.equal(started.pending,3)
    assert.deepEqual(await tracking(),original)
    const receipt = started.receipt
    await restartDesktop(current)
    const recovered = await local('preview')
    assert.deepEqual(recovered,started)
    await assert.rejects(local('apply',{approval:review.digest}))
    const next = await local('resume',{receipt})
    assert.equal(next.confirmed,2)
    const last = await local('resume',{receipt})
    assert.equal(last.confirmed,3)
    const done = await local('resume',{receipt})
    assert.equal(done.confirmed,3)
    assert.equal(done.pending,0)
    assert.equal(done.held,1)
    assert.deepEqual(await local('resume',{receipt}),done)
    const checked = await local('preview')
    assert.equal(checked.count,0)
    assert.deepEqual(checked.holds.map(row=>row.thread).sort(),['93403','93404'])
    assert.deepEqual(await tracking(),original)
    const ready = await pages('preview')
    assert.deepEqual(ids(ready.candidates),ids(accepted))
    assert.deepEqual(ids(ready.candidates.filter(row=>row.deferred)),[first.id])
    // A background run must respect both an unchecked page and an explicit
    // batch paused between local confirmation and page approval.
    const automatic=await call('desktop_link_pages',{media:selection.map(r=>r.media)})
    assert.equal(automatic.promoted,0)
    assert.equal(automatic.held,accepted.length)
    assert.deepEqual(await tracking(),original)
    for (const item of accepted) {
        const offer = preview.candidates.find(row=>row.id===item.id)
        const fresh = ready.candidates.find(row=>row.id===item.id)
        assert(!fresh.pending)
        assert.equal(fresh.approval,offer.approval)
        assert.equal(fresh.media,item.copy.media)
    }
    // An edit on the second page invalidates only that approval. Verify the
    // stale update does not touch any page or overwrite the new rating.
    const second = accepted[1]
    const oldPage = ready.candidates.find(row=>row.id===second.id)
    const secondEntry = original.find(row=>row.id===second.before.accountTracking)
    await site.send('/api/companion/v1/mutations',browser.access_token,
        {type:'tracking',id:secondEntry.id,baseRevision:secondEntry.revision,patch:{rating:7}})
    await sync()
    const baseline = await tracking()
    assert.equal(baseline.find(row=>row.id===secondEntry.id).value.rating,7)
    await assert.rejects(pages('apply',{media:oldPage.media,approval:oldPage.approval}))
    assert.deepEqual(await tracking(),baseline)
    const revised = await pages('preview')
    assert.deepEqual(ids(revised.candidates),ids(accepted))
    for (const item of accepted) {
        const offer = revised.candidates.find(row=>row.id===item.id)
        const originalOffer = preview.candidates.find(row=>row.id===item.id)
        assert.equal(offer.approval===originalOffer.approval,item!==second)
        const selection = {approval:offer.approval,media:offer.media}
        assert.equal((await pages('apply',selection)).promoted,1)
        await assert.rejects(pages('apply',selection))
    }
    const updated=await tracking()
    assert.equal(updated.length,original.length)
    const recheck=async (entries,restored)=>{
        assert.equal(entries.length,original.length)
        const desktop=(await call('library')).media
        assert.equal(desktop.length,fixtures.length)
        for (const item of fixtures) {
            const {accountEntity,accountTracking}=item.before
            const current=entries.find(row=>row.id===accountTracking)
            const before=baseline.find(row=>row.id===accountTracking)
            assert.equal(current.value.media.id,accountEntity)
            assert.equal(current.value.rating,before.value.rating)
            assert.equal(current.value.status,before.value.status)
            const promoted=accepted.includes(item)
            const card=desktop.find(m=>m.id===item.copy.media)
            assert.equal(card.accountTracking,accountTracking)
            assert.equal(card.accountEntity,accountEntity)
            assert.deepEqual(card.accountProviders,promoted && !restored?['F95']:[])
            assert.equal(card.accountNeedsDetails,!promoted || !!item.cached || restored)
            if (promoted) assert(current.revision>before.revision)
            else assert.equal(current.revision,before.revision)
            const entity=await Entity.findById(accountEntity)
            assert.equal(entity.mergedInto,undefined)
            const source=await Source.findOne({source:'F95',externalId:item.id})
            if (promoted && !restored) {
                assert.equal(String(source.entityId),accountEntity)
                assert.equal(entity.title,item.title)
                assert.deepEqual(current.value.media.externalRefs.filter(ref=>ref.provider==='F95').map(ref=>ref.externalId),[item.id])
            } else {
                assert(!source)
                assert.equal(entity.title,before.value.media.title)
            }
        }
        assert.equal(entries.find(row=>row.id===prior.id).value.rating,9)
        assert.equal(entries.find(row=>row.id===secondEntry.id).value.rating,7)
        assert(!/private-test-games|linkFingerprint|1678923547|synthetic save marker/.test(JSON.stringify(entries)))
    }
    await recheck(updated,false)
    // A sync can cache standalone interests between page enrichment and
    // undo. Restore the original binding before undoing local confirmations.
    await sync()
    await recheck(await tracking(),false)
    await reopenSite()
    await restartDesktop(current)
    const history=await pages('preview')
    assert.equal(history.candidates.length,0)
    assert.deepEqual(ids(history.recent),ids(accepted))
    assert(history.recent.every(row=>row.current))
    for (const row of history.recent) {
        const restored=await pages('undo',{receipt:row.receipt})
        assert.equal(restored.restored,true)
        assert.equal(restored.refreshRequired,false)
        await assert.rejects(pages('undo',{receipt:row.receipt}))
    }
    const reverted=await tracking()
    await recheck(reverted,true)
    const undo=await local('undo',{receipt})
    assert.equal(undo.undone,3)
    assert.equal(undo.protected,0)
    assert.equal((await local('undo',{receipt})).undone,0)
    await restartDesktop(previous)
    assert.equal((await call('library')).media.length,fixtures.length)
    await restartDesktop(current)
    assert.equal((await call('desktop_link_initial')).confirmations,0)
    assert.equal((await local('preview')).count,0)
    assert.equal((await pages('preview')).recent.length,0)
    assert.deepEqual(await tracking(),reverted)
    for (const [path,data] of files) assert.equal(await readFile(path,'utf8'),data)
    console.log(JSON.stringify({ok:true,initialPages:5,confirmed:3,reopened:true,alias:true,creditedTitle:true,fromCachedSearch:1,
        staleAndConflictingHeld:2,stalePageRejected:true,websiteRestart:true,oldClientReopen:true,
        inPlace:3,restoredPages:3,undoneLocal:3,stableRatings:true,stableFiles:true}))
}

async function run(site) {
    assert.match(site.uri,/^mongodb:\/\/127\.0\.0\.1:\d+\/omnilist_recovery_disposable/)
    const provider=createServer((_,res)=>{res.statusCode=404;res.end('{}')}).listen(0,'127.0.0.1')
    await once(provider,'listening')
    let disposable
    try {
        const reopen=()=>site.restart(undefined,false,'http://127.0.0.1:'+provider.address().port)
        await reopen()
        await withLinkedDesktop(site, previous, async session=>{
            const root=await realpath(session.scratch)
            assert.equal(dirname(root),await realpath(tmpdir()))
            assert.match(basename(root),/^omnilist-pilot-[\w-]{6}$/)
            disposable=root
            return verify(site,session,reopen)
        })
    } finally {
        provider.close()
        if(disposable) await rm(disposable,{recursive:true,force:true,maxRetries:3})
    }
}
withDesktopSite(website,run).catch(error=>{console.error(error);process.exitCode=1})
