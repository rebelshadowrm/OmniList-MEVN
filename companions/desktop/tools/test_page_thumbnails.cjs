// Exercise real device linking and imports against the existing recovery site.
// The mock F95 connector and all artwork are synthetic. No installed profiles.
const {withDesktopSite,withLinkedDesktop}=require('./desktop_inventory_site.cjs')
const assert=require('node:assert/strict')
const {join,resolve}=require('node:path')
const {mkdir,writeFile}=require('node:fs/promises')
const {createServer}=require('node:http')
const {once}=require('node:events')
const [,,website,binary]=process.argv
const load=require('node:module').createRequire(join(resolve(website),'package.json'))
const sharp=load('sharp')
const {Artwork}=load('./server/models/pageArchive')
const Entity=load('./server/models/catalogEntity')
const Source=load('./server/models/entitySource')
const {createHash}=require('node:crypto')
const {sourceIdentity}=load('./server/utils/gameInput')

function art(width,height) {
    const data=Buffer.alloc(width*height*3)
    for(let i=0;i<data.length;i++) data[i]=Math.floor(i/12)%256
    return sharp(data,{raw:{width,height,channels:3}})
}

async function run(site) {
    // All provider requests go through the in-process fixture, including images.
    await site.restart(undefined,false,site.getOrigin(),'full')
    // The canned provider for 99102 identifies Archived game. A manually
    // entered number must never attach its artwork to an unrelated package.
    await withLinkedDesktop(site,binary,async({call,install})=>{
        const unrelated=await install('99102')
        const plan=await call('desktop_link_initial',{compare_catalog:true})
        assert.equal(plan.picks.length,1)
        const result=await call('desktop_link_apply',{picks:plan.picks})
        const held=result.rows.find(row=>row.media===unrelated)
        assert.ok(held && !held.linked && held.deferred)
        assert.match(held.lastAttempt,/title or creator changed/)
        const card=(await call('library')).media.find(m=>m.id===unrelated)
        assert.ok(card && !card.accountTracked && !card.accountEntity)
        assert.equal(await Entity.countDocuments({kind:'GAME'}),0)
        console.log('PASS conflicting package and provider titles kept the link and artwork off the account.')
    })
    await withLinkedDesktop(site,binary,async({call,install,scratch,restartDesktop,owner,browser})=>{
        const known=await install('99102',undefined,'Archived game')
        const dir=join(scratch,'folders'),folder=join(dir,'Unlisted Game')
        await mkdir(join(folder,'game','gui'),{recursive:true})
        await mkdir(join(folder,'renpy'))
        await writeFile(join(folder,'renpy','bootstrap.py'),'# fixture')
        await writeFile(join(folder,'game','options.rpy'),
            'define config.name = "Unlisted Game"\ndefine config.version = "8.5"\ndefine config.save_directory = None\n')
        await writeFile(join(folder,'game','gui','main_menu.png'),await art(320,180).png().toBuffer())
        await call('desktop_adopt',{path:dir,legacy:false,enroll:false,provisional:false})
        await call('scan_root',{path:dir})
        const plan=await call('desktop_link_initial',{compare_catalog:true})
        assert.equal(plan.picks.length,1)
        const applied=await call('desktop_link_apply',{picks:plan.picks})
        assert.ok(applied.rows.some(r=>r.media===known&&r.linked))
        const pages=plan.pages.filter(id=>id!==known)
        assert.equal(pages.length,1)
        const unresolved=pages[0]
        const deferred=await call('desktop_link_pages',{media:pages,await_f95:true})
        assert.equal(deferred.linked,0,'awaiting live F95 lookup')
        const added=await call('desktop_link_pages',{media:pages,await_f95:false})
        assert.equal(added.incomplete,1,'unavailable F95 and VNDB connectors')
        const entries=(await call('library')).media
        const game=entries.find(m=>m.id===unresolved)
        assert.equal(game.accountNeedsDetails,true)
        const pick=entries.find(m=>m.id===known)
        assert.deepEqual(pick.accountProviders,['F95'])
        const initial=await Artwork.findOne().select('+thumbnail')
        assert.ok(initial?.thumbnail?.length,'the connector page includes a preview before Desktop asks')
        assert.equal((await sharp(Buffer.from(initial.thumbnail)).metadata()).format,'jpeg')
        const response=()=>call('desktop_warm_covers',{retry_attachments:false,no_f95_account:true})
        const cover=media=>call('artwork_data',{media,with_source:true,mode:'preview'})
        const one=await response()
        assert.deepEqual(one.pages,[pick.accountEntity])
        assert.equal(one.more,true)
        assert.equal((await cover(known)).source,'omnilist')
        const two=await response()
        assert.deepEqual(two.pages,[game.accountEntity])
        const image=await cover(unresolved)
        assert.equal(image.source,'omnilist')
        const work=await Entity.findById(game.accountEntity).select('+packageCover').lean()
        assert.equal(work.workState,'details-under-review')
        assert.equal(work.gameEngine,"Ren'Py")
        const record=await Artwork.findById(work.packageCover.split('/').pop()).select('+bytes')
        assert.equal(image.data,'data:image/jpeg;base64,'+Buffer.from(record.bytes).toString('base64'))
        assert.equal(await Artwork.countDocuments(),2)
        assert.equal((await response()).saved,0)
        const tracking=(await site.send('/api/companion/v1/sync',browser.access_token)).changes.filter(c=>c.type==='tracking')
        assert.equal(tracking.length,2)
        assert(!JSON.stringify(tracking).includes('base64'))
        assert(!JSON.stringify(tracking).includes(scratch))
        await restartDesktop()
        await site.restart(undefined,false,site.getOrigin(),'blocked')
        assert.deepEqual(await cover(unresolved),image)
        assert.equal((await cover(known)).source,'omnilist')
        // An account-only work linked by another client is also eligible.
        const vn=await Entity.create({kind:'GAME',title:'Account Catalog',workState:'identified'})
        const bytes=await art(248,188).avif().toBuffer()
        const hash=createHash('sha256').update(bytes).digest('hex')
        await Artwork.create({_id:hash,bytes,mime:'image/avif',storedAt:new Date()})
        await Source.create({...sourceIdentity('VNDB','v9988'),entityId:vn.id,lastSuccessAt:new Date(),
            metadata:{title:vn.title,image:'/api/catalog/artwork/'+hash}})
        await site.send('/api/companion/v1/imports',browser.access_token,{savedWorkRevision:1,existing:'skip',
            rows:[{media:{kind:'GAME',id:vn.id},baseRevision:0,patch:{visibility:'public'}}]})
        await call('desktop_sync',{scan:false,enroll:false})
        const mark=site.calls.length
        assert.deepEqual((await response()).pages,[vn.id])
        const noFolder=(await call('library')).media.find(m=>m.accountEntity===vn.id)
        assert.equal((await cover(noFolder.id)).source,'omnilist')
        assert.equal(site.calls.length,mark)
        console.log('PASS catalog and F95 first, pending search held, package fallback, provider-blocked restart, account-only VNDB thumbnail.')
        // A confirmed ID can outlive the provider listing. Use an actual
        // loopback 404, never a failed request or a synthetic timeout.
        const missing=createServer((req,res)=>{
            res.writeHead(404,{'Content-Type':'application/json'})
            res.end('{}')
        }).listen(0,'127.0.0.1')
        await once(missing,'listening')
        try {
            await site.restart(undefined,false,'http://127.0.0.1:'+missing.address().port)
            const stale=await install('99103')
            const gui=join(scratch,'private-fixtures-99103','Synthetic-locally-installed','game','gui')
            await mkdir(gui,{recursive:true})
            await writeFile(join(gui,'main_menu.png'),await art(220,122).png().toBuffer())
            // This fixture added a directory after discovery. Until the
            // observer checks its new stamp, the earlier package is stale.
            const prior=await call('desktop_link_initial',{compare_catalog:true})
            assert.ok(!prior.picks.some(item=>item.media===stale))
            const refreshed=await call('check_installed')
            assert.ok(refreshed.changed>=1,'updated package observation')
            const choices=await call('desktop_link_initial',{compare_catalog:true})
            const picks=choices.picks.filter(item=>item.media===stale)
            assert.equal(picks.length,1)
            const posted=await call('desktop_link_apply',{picks})
            const held=posted.rows.find(r=>r.media===stale)
            assert.match(held.lastAttempt,/returned no game/)
            const result=await call('desktop_link_pages',{media:[stale],await_f95:true})
            assert.equal(result.incomplete,1)
            assert.equal((await response()).more,true)
            assert.equal((await response()).saved,1)
            assert.equal((await cover(stale)).source,'omnilist')
            console.log('PASS a confirmed missing F95 ID gets one flagged work and a game asset.')
        } finally {missing.close()}
    })
}
withDesktopSite(website,run).catch(error=>{console.error(error.stack);process.exitCode=1})
