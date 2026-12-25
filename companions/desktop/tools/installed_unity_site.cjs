// Upgrade a split Unity game in a disposable account using the previous CLI,
// the current CLI and the project's normal Website test fixture.
const assert = require('node:assert/strict')
const {mkdir, writeFile, readFile, realpath, readdir, mkdtemp, unlink, rmdir, rename} = require('node:fs/promises')
const {join, resolve, dirname, basename, sep} = require('node:path')
const {tmpdir} = require('node:os')
const {DatabaseSync} = require('node:sqlite')
const {withDesktopSite, withLinkedDesktop} = require('./desktop_inventory_site.cjs')
const [website,binary,previous] = process.argv.slice(2)
assert.ok(website && binary && previous, 'Supply Website, updated CLI and previous CLI')
const fromSite = require('node:module').createRequire(join(resolve(website),'package.json'))
const title = 'Garden: Summer'
const developer = 'Harbor Studio'

async function run(site, fault) {
    assert.match(site.uri,/^mongodb:\/\/127\.0\.0\.1:\d+\/omnilist_recovery_disposable/)
    await site.restart(undefined,false,'http://127.0.0.1:1')
    const Entity = fromSite('./server/models/catalogEntity')
    const Source = fromSite('./server/models/entitySource')
    const {sourceIdentity} = fromSite('./server/utils/gameInput')
    const {rememberGameEvidence} = fromSite('./server/services/gameCatalog')
    await withLinkedDesktop(site,previous,async ({scratch,call,browser,restartDesktop,sync})=>{
        assert.equal(dirname(await realpath(scratch)),await realpath(tmpdir()))
        assert.match(basename(scratch),/^omnilist-pilot-/)
        const files = new Map()
        async function install(parent,version) {
            const path = join(scratch,parent)
            const folder = join(path,'Garden_Summer_'+version)
            const data = join(folder,'Garden Summer_Data')
            await mkdir(data,{recursive:true})
            for(const [file,text] of [
                [join(folder,'Garden Summer.exe'),'MZ-game'],
                [join(folder,'UnityPlayer.dll'),'runtime'],
                [join(data,'globalgamemanagers'),version],
                [join(data,'app.info'),developer+'\n'+title+'\n'],
                [join(folder,'persistent'),'untouched'],
            ]){
                files.set(file,text)
                await writeFile(file,text)
            }
            await call('desktop_adopt',{path,legacy:false,enroll:false,provisional:false})
            await call('scan_root',{path})
        }
        const current = async()=> (await site.send('/api/companion/v1/sync',browser.access_token))
            .changes.filter(c=>c.type==='tracking'&&!c.deleted)
        const track = async()=>{
            const plan = await call('desktop_link_initial',{compare_catalog:true})
            if(plan.pages.length) await call('desktop_link_pages',{media:plan.pages})
            return call('library')
        }
        await install('Stored','0244p_Windows64')
        await install('Unsorted','038')
        const before = await track()
        assert.equal(before.media.length,2,'reproduce two separate pages first')
        assert.equal((await current()).length,2)
        const old = before.entries.find(entry=>entry.path.includes('Stored'))
        const keep = before.media.find(game=>game.installations.includes(old.id))
        const page = keep.accountEntity
        const original = await Entity.findById(page).lean()
        assert.equal(original.developer,developer)
        assert.equal(original.title,title)
        const vndb = sourceIdentity('VNDB','v1055')
        await Source.create({...vndb,entityId:page,metadata:{title,developer,
            description:'A summer garden tended by two friends.'},lastSuccessAt:new Date()})
        await Entity.updateOne({_id:page},{$set:{workState:'identified',vndbLookup:{state:'verified'}},
            $unset:{'overrides.title':1},$addToSet:{classifications:'VN'},$inc:{identityRevision:1}})
        await sync()
        const known = (await call('library')).media.find(g=>g.accountEntity===page)
        assert.deepEqual(known.accountProviders,['VNDB'])
        assert.equal(known.accountNeedsDetails,false)
        const f95 = sourceIdentity('F95','91230')
        await rememberGameEvidence('F95',[{externalId:f95.externalId,metadata:{
            title,developer,threadId:f95.externalId,threadUrl:f95.url}}])
        const profiles = join(scratch,'desktop','profiles')
        const only = (await readdir(profiles)).filter(s=>/^[0-9a-f]{64}$/.test(s))
        assert.equal(only.length,1)
        const sqlite = await realpath(join(profiles,only[0],'library.sqlite3'))
        assert.ok(sqlite.startsWith(await realpath(scratch)+sep))
        async function record(folder) {
            const copy = (await call('f95_discovery')).rows.find(row=>row.path.includes(folder))
            assert.equal(copy.fileIdentity.title,title)
            const thread = {id:f95.externalId,title,creator:developer}
            const decision = {thread,reason:'file_title_match',candidates:[thread],failure:null,
                queries:[{term:title,field:'search',pages:1,results:1,limited:false}]}
            const db = new DatabaseSync(sqlite)
            try {
                const r = db.prepare('INSERT INTO f95_lookup(installation,evidence,decision) VALUES(?,?,?)')
                    .run(copy.installation,copy.evidence,JSON.stringify(decision))
                assert.equal(r.changes,1)
            } finally { db.close() }
        }
        await record('Unsorted')
        await restartDesktop(binary)
        const legacy=await call('check_installed')
        // This old build lacks directory identities. Unknown volumes must
        // remain untrusted until the user explicitly scans these two roots.
        if (legacy.warnings.length) {
            assert.equal(legacy.changed,0)
            assert.equal((await call('library')).entries.length,2)
            const scan=await call('scan')
            assert.deepEqual([scan.cancelled,scan.detected,scan.warnings],[false,2,[]])
        } else assert.equal((await call('scan_changes')).changed,false)
        const first = await call('desktop_link_initial',{compare_catalog:true})
        let view = await call('library')
        function preserved(result) {
            assert.equal(result.media.length,2,'separate tracking decisions survive upgrade')
            assert.equal(result.entries.length,2)
            assert.deepEqual(result.entries.map(e=>e.id).sort(),before.entries.map(e=>e.id).sort())
            for(const previous of before.media){
                const current=result.media.find(m=>m.accountTracking===previous.accountTracking)
                assert.ok(current,'no tracking record silently consumed')
                assert.equal(current.accountEntity,previous.accountEntity)
                assert.equal(current.accountStatus,previous.accountStatus)
                assert.equal(current.accountRating,previous.accountRating)
                assert.deepEqual(current.installations,previous.installations)
                assert.equal(current.primaryChosen,false)
                assert.deepEqual(current.accountProviders,current.accountEntity===page?['VNDB']:[])
            }
        }
        preserved(view)
        assert.equal(first.searches,1,'recheck the VNDB-only copy')
        assert.equal(first.picks.length,0)
        assert.equal((await current()).length,2)
        await record('Stored')
        view = await track()
        preserved(view)
        assert.ok(view.media.every(m=>m.identity?.state==='confirmed' && m.identity?.id===f95.externalId))
        assert.equal((await current()).length,2)
        await restartDesktop(binary)
        const reused = await call('check_installed')
        assert.equal(reused.reused,2,'both copies retained')
        assert.equal((await call('scan_changes')).changed,false)
        // A shared ID must not reassign a provider source, a rating, or a page.
        // Explicit previews still re-read authoritative per-ID evidence.
        await writeFile(join(fault,'unavailable'),'offline')
        const end = await call('desktop_link_initial',{compare_catalog:true})
        assert.deepEqual([end.installed,end.linked,end.searches,end.pages.length,end.picks.length],[2,2,0,0,0])
        for(const m of view.media)await assert.rejects(call('desktop_link_preview',{media:[m.id]}))
        await unlink(join(fault,'unavailable'))
        for(const m of view.media){
            const preview=await call('desktop_link_preview',{media:[m.id]})
            const [row]=preview.rows
            assert.deepEqual([preview.counts.total,preview.counts.linked,preview.counts.copies,preview.counts.ready],[1,1,1,0])
            assert.equal(row.media,m.id)
            assert.equal(row.tracking,m.accountTracking)
            assert.equal(row.sharedThread,true)
            assert.match(row.hold,/Separate OmniList pages/)
            assert.equal(row.needsDetails,m.accountEntity!==page)
        }
        const review=await call('desktop_link_review')
        assert.deepEqual([review.counts.total,review.counts.linked,review.counts.copies,review.counts.ready],[2,2,2,0])
        const held=await call('desktop_link_pages',{media:view.media.map(m=>m.id)})
        assert.deepEqual([held.held,held.promoted,held.linked],[2,0,0])
        assert.equal(await Source.countDocuments({entityId:page}),1)
        assert.equal(await Source.countDocuments({source:'F95',externalId:f95.externalId,entityId:page}),0)
        for(const [file,text] of files) assert.equal(await readFile(file,'utf8'),text)
        const moved='Garden_Summer_0244p_Windows64'
        const previousFolder=join(scratch,'Stored',moved)
        const nextFolder=join(scratch,'Unsorted',moved)
        await rename(previousFolder,nextFolder)
        await restartDesktop(binary)
        const check=await call('check_installed')
        assert.equal(check.changed,1)
        assert.equal((await call('scan_changes')).detected,1)
        const afterMove=await call('desktop_link_initial',{compare_catalog:true})
        assert.deepEqual([afterMove.installed,afterMove.linked,afterMove.searches,afterMove.pages.length],[2,2,0,0])
        preserved(await call('library'))
        assert.ok((await call('f95_discovery')).rows.every(row=>row.reason==='confirmed_thread'))
        assert.equal((await current()).length,2)
        for(const [file,text] of files) assert.equal(await readFile(file.replace(previousFolder,nextFolder),'utf8'),text)
        console.log('PASS: separate Unity pages, same F95 ID, both previewable, protected VNDB source, stable history and files across move')
    })
}
async function check() {
    const fault = await mkdtemp(join(tmpdir(),'omnilist-unity-check-'))
    try { await withDesktopSite(website, site=>run(site,fault),fault) }
    finally {
        await unlink(join(fault,'unavailable')).catch(e=>{if(e.code!=='ENOENT')throw e})
        await rmdir(fault)
    }
}
check().catch(e=>{console.error(e);process.exitCode=1})
