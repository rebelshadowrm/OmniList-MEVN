// Exercise the real upgrade, sync and page completion path on a private fixture.
// Supply the Website tree, current CLI and preceding CLI. Requires Node 24.
const assert = require('node:assert/strict')
const {mkdir, writeFile, readFile, readdir, realpath} = require('node:fs/promises')
const {basename, dirname, join, resolve, sep} = require('node:path')
const {tmpdir} = require('node:os')
const {createServer} = require('node:http')
const {once} = require('node:events')
const {DatabaseSync} = require('node:sqlite')
const {withDesktopSite,withLinkedDesktop} = require('./desktop_inventory_site.cjs')
const [website, binary, previous] = process.argv.slice(2)
assert(website && binary && previous)
const fromSite = require('node:module').createRequire(join(resolve(website),'package.json'))

async function run(site) {
    assert.match(site.uri,/^mongodb:\/\/127\.0\.0\.1:\d+\/omnilist_recovery_disposable/)
    const provider = createServer((req,res)=>{
        res.setHeader('Content-Type','application/json')
        if (req.url==='/fast?ids=92408') return res.end('{"92408":1700000000}')
        if (req.url==='/full/92408?ts=1700000000' && provider.update) {
            const updated = provider.update()
            return res.end(JSON.stringify({name:updated,developer:'Harbor Studio',version:'2.0',status:'2'}))
        }
        res.statusCode=404
        res.end('{}')
    }).listen(0,'127.0.0.1')
    await once(provider,'listening')
    try {
        await site.restart(undefined,false,'http://127.0.0.1:'+provider.address().port)
        await upgrade(site,provider)
    } finally { provider.close() }
}

async function upgrade(site,provider) {
    const {rememberGameEvidence} = fromSite('./server/services/gameCatalog')
    const {sourceIdentity} = fromSite('./server/utils/gameInput')
    const Source = fromSite('./server/models/entitySource')
    const Entity = fromSite('./server/models/catalogEntity')
    await withLinkedDesktop(site, previous, async ({scratch,call,browser,restartDesktop,sync}) => {
        const base = await realpath(scratch)
        assert.equal(dirname(base),await realpath(tmpdir()))
        assert.match(basename(base),/^omnilist-pilot-/)
        const root = join(scratch,'private-test-games')
        const files = new Map()
        const developer = 'Harbor Studio'
        const items = [
            {id:'92401',name:'Evening Garden',nested:true},
            {id:'92402',name:'Cloudy Afternoon'},
            {id:'92403',name:'Amber Sunrise',limited:true},
            {id:'92404',name:'Sea Adventures',changed:true},
            {id:'92405',name:'Whispering Leaves',undo:true},
            {id:'92406',name:'Old Lighthouse',wrong:true},
            {id:'92407',name:'Hidden Bridges',other:true},
            {id:'92408',name:'Changing Horizon',inFlight:true},
            {id:'92409',name:'Maple Forest',multiple:true},
            {id:'92409',name:'Maple Woodland',multiple:true},
        ]
        for (const item of items) {
            const stem = item.name.replaceAll(' ','')
            const game = join(root,stem+'-1.0-pc')
            const scripts = item.nested ? join(game,'game','scripts') : join(game,'game')
            await mkdir(scripts,{recursive:true})
            await mkdir(join(game,'renpy'))
            item.asset = join(scripts,item.nested?'story.rpy':'options.rpy')
            files.set(item.asset,item.nested?'# nested content\n':'define config.version = "1.0"\n')
            files.set(join(game,'renpy','bootstrap.py'),'# fixture')
            files.set(join(game,stem+'.exe'),'MZ synthetic binary')
            files.set(join(game,stem+'.py'),'renpy.bootstrap.bootstrap("synthetic")\n')
            files.set(join(game,'persistent'),'private fixture')
        }
        for (const [path,data] of files) await writeFile(path,data)
        await call('desktop_adopt',{path:root,legacy:false,enroll:false,provisional:false})
        await call('scan_root',{path:root})
        const refresh = async () => {
            const plan = await call('desktop_link_initial',{compare_catalog:true})
            if (plan.pages.length) await call('desktop_link_pages',{media:plan.pages})
            return (await call('library')).media
        }
        const tracking = async () => (await site.send('/api/companion/v1/sync',browser.access_token))
            .changes.filter(c=>c.type==='tracking'&&!c.deleted)
        const original = await refresh()
        assert.equal(original.length,items.length)
        assert(original.every(m=>m.accountTracked && m.accountNeedsDetails))
        const discovered = (await call('f95_discovery')).rows
        const profiles = join(scratch,'desktop','profiles')
        const only = (await readdir(profiles)).filter(name=>/^[a-f0-9]{64}$/.test(name))
        assert.equal(only.length,1)
        const home = await realpath(join(profiles,only[0]))
        assert(home.startsWith(base+sep))
        const db = new DatabaseSync(join(home,'library.sqlite3'))
        const catalogue = new DatabaseSync(join(home,'f95-catalogue.sqlite3'))
        try {
            catalogue.exec('CREATE TABLE listing(thread TEXT,title TEXT,label TEXT,metadata TEXT,seen INTEGER,PRIMARY KEY(thread,title))')
            for (const item of items) {
                const thread = {id:item.id,title:item.multiple?'Maple Forest':item.name,creator:developer}
                const stem = item.name.replaceAll(' ','')
                item.copy = discovered.find(row=>row.path.includes(stem+'-1.0-pc'))
                assert(item.copy,item.name)
                assert.equal(item.copy.fileIdentity.title,null)
                item.before = original.find(m=>m.id===item.copy.media)
                const evidence = {thread,reason:'filename_match',candidates:[thread],failure:null,
                    queries:[{term:item.name,field:'search',pages:1,results:1,limited:!!item.limited}]}
                db.prepare('INSERT INTO f95_lookup(installation,evidence,decision) VALUES(?,?,?)')
                    .run(item.copy.installation,item.copy.evidence,JSON.stringify(evidence))
                catalogue.prepare('INSERT OR IGNORE INTO listing VALUES(?,?,?,?,unixepoch())').run(
                    item.id,thread.title,stem.toLowerCase(),JSON.stringify({...thread,prefixes:[item.wrong?'3':'7','13']}))
            }
        } finally { catalogue.close();db.close() }
        await rememberGameEvidence('F95',items.filter(item=>!item.inFlight && item.name!=='Maple Woodland').map(item=>({
            externalId:item.id,metadata:{title:item.other?'A Different Game':item.name,developer,
                description:item.id==='92402' ? '' : 'A fixture with a complete description.',
                threadId:item.id,threadUrl:sourceIdentity('F95',item.id).url}
        })))
        const [first,second,,,undo] = items
        const prior = (await tracking()).find(row=>row.id===first.before.accountTracking)
        await site.send('/api/companion/v1/mutations',browser.access_token,
            {type:'tracking',id:prior.id,baseRevision:prior.revision,patch:{rating:9}})
        await sync()
        // .42 already has a background link writer. Verify its initial stored
        // state before handing the pending package queue to the new binary.
        assert((await call('library')).media.every(m=>m.accountNeedsDetails),'the .42 account pages are pending')
        await restartDesktop(binary)
        const check = await call('check_installed')
        assert.equal(check.reused,items.length)
        assert.equal((await call('scan_changes')).changed,false)
        // An explicit undo must survive subsequent automatic retries.
        const choice = {installation:undo.copy.installation,evidence:undo.copy.evidence,reference:undo.id}
        await call('f95_review_thread',{...choice,mode:'confirm'})
        await call('f95_review_thread',{...choice,mode:'undo'})
        // Simulate the package changing after the saved-path check.
        const change = items.find(item=>item.changed)
        files.set(change.asset,'define config.name = "Replaced Game"\n')
        await writeFile(change.asset,files.get(change.asset))
        // A different result arrives with the same ID while the remote
        // provider check is in flight. Never approve the older suggestion.
        const race = items.find(item=>item.inFlight)
        let updates = 0
        provider.update = () => {
            const writer = new DatabaseSync(join(home,'library.sqlite3'))
            try {
                updates += Number(writer.prepare("UPDATE f95_lookup SET decision=json_set(decision,'$.queries[0].limited',json('true')) WHERE installation=?")
                    .run(race.copy.installation).changes)
                return race.name
            } finally { writer.close() }
        }
        const after = await refresh()
        assert.equal(updates,1)
        assert.equal((await call('f95_discovery')).rows.find(r=>r.installation===race.copy.installation).reason,'filename_match')
        const updated = await tracking()
        assert.equal(updated.length,items.length)
        assert.equal(after.length,items.length)
        for (const item of items) {
            const m = after.find(m=>m.id===item.before.id)
            assert.equal(m.accountTracking,item.before.accountTracking)
            const valid = item===first || item===second
            assert.deepEqual(m.accountProviders,valid?['F95']:[],item.name)
            assert.equal(m.accountNeedsDetails,!valid || item===second)
            const source = await Source.findOne({source:'F95',externalId:item.id})
            const old = await Entity.findById(item.before.accountEntity)
            if (valid) {
                assert.equal(String(source.entityId),m.accountEntity)
                assert.equal(old.mergedInto,undefined)
                assert.equal(String(old._id),m.accountEntity)
                assert.equal(m.accountEntity,item.before.accountEntity)
            } else {
                assert(!source)
                assert(!old.mergedInto)
                assert.equal(m.accountEntity,item.before.accountEntity)
            }
        }
        assert.equal(updated.find(row=>row.id===prior.id).value.rating,9)
        assert(!JSON.stringify(updated).includes('private-test-games'))
        assert(!JSON.stringify(updated).includes('linkFingerprint'))
        await restartDesktop(binary)
        await refresh()
        assert.deepEqual(await tracking(),updated)
        for (const [file,text] of files) assert.equal(await readFile(file,'utf8'),text)
        const changes=await call('desktop_page_review',{mode:'preview'})
        assert.equal(changes.supported,true)
        assert.equal(changes.recent.length,2)
        assert.equal(changes.candidates.length,0)
        assert.equal(changes.recent.every(r=>r.current),true)
        const a=changes.recent.find(r=>r.id===first.id)
        await assert.rejects(call('desktop_page_review',{mode:'undo',receipt:'0'.repeat(64)}))
        assert.equal((await call('desktop_page_review',{mode:'undo',receipt:a.receipt})).restored,true)
        await restartDesktop(binary)
        const reverted=await refresh()
        assert.equal((await call('desktop_page_review',{mode:'preview'})).recent.length,1)
        const restored=reverted.find(m=>m.id===first.before.id)
        assert.deepEqual(restored.accountProviders,[])
        assert.equal(restored.accountEntity,first.before.accountEntity)
        assert.equal(restored.accountTracking,first.before.accountTracking)
        assert.equal(restored.accountNeedsDetails,true)
        assert.equal((await tracking()).find(row=>row.id===prior.id).value.rating,9)
        assert.equal(await Source.countDocuments({externalId:first.id}),0)
        console.log('PASS: two in-place F95 updates, one incomplete, stable tracking IDs, page IDs and rating. Incomplete searches, changed, undone, wrong-engine, conflicting, concurrent and duplicate suggestions held. Repeat was idle and undo survived reopen.')
    })
}
withDesktopSite(website,run).catch(e=>{console.error(e);process.exitCode=1})
