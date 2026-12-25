// Node 24 tools/media_identity_site.cjs <Website> <verified installer extraction>
// Synthetic installed game, real signed-in Desktop worker and loopback API.
// No user database, live provider, personal device or hosted account is used.
const assert = require('node:assert/strict')
const {createHash,randomUUID} = require('node:crypto')
const {createRequire} = require('node:module')
const {tmpdir} = require('node:os')
const {basename,dirname,join,resolve} = require('node:path')
const {mkdir,readFile,realpath,rm,writeFile} = require('node:fs/promises')
const {withDesktopSite,withLinkedDesktop} = require('./desktop_inventory_site.cjs')

const [website,extraction] = process.argv.slice(2)
assert(website && extraction && Number(process.versions.node.split('.')[0]) >= 24)
const siteRequire = createRequire(join(resolve(website),'package.json'))
const api = '/api/companion/v1'
const review = '/api/admin/work-review/'
let stage = 'verify package'

async function test(site,{call,sync,browser,scratch,restartDesktop,origin}) {
    const User=siteRequire('./server/models/user/user')
    const {materializeSource}=siteRequire('./server/services/gameCatalog')
    const {sourceIdentity}=siteRequire('./server/utils/gameInput')
    const editor=await site.account('catalog-editor')
    await User.updateOne({_id:editor.owner},{$set:{role:'ADMIN'}})
    const root=join(scratch,'games')
    const folder=join(root,'CobaltShore-1.0-pc')
    await mkdir(join(folder,'game'),{recursive:true})
    await mkdir(join(folder,'renpy'))
    const files = new Map([
        [join(folder,'game','options.rpy'),'define config.name = "Cobalt Shore"\ndefine config.version = "1.0"\n'],
        [join(folder,'renpy','bootstrap.py'),'# disposable'],
        [join(folder,'CobaltShore.exe'),'MZ synthetic launcher'],
        [join(folder,'CobaltShore.py'),'renpy.bootstrap.bootstrap("synthetic")\n'],
        [join(folder,'persistent'),'synthetic save'],
    ])
    for (const [file,data] of files) await writeFile(file,data)
    stage='enroll one installation'
    await call('desktop_adopt',{path:root,legacy:false,enroll:false,provisional:false})
    await call('scan_root',{path:root})
    const plan=await call('desktop_link_initial',{compare_catalog:true})
    assert.equal(plan.pages.length,1)
    await call('desktop_link_pages',{media:plan.pages,await_f95:false})
    const [media]=plan.pages
    const read=async()=>{
        const items=(await call('library')).media
        assert.equal(items.length,1)
        assert.equal(items[0].id,media)
        assert.ok(items[0].accountTracked && items[0].accountTracking)
        return items[0]
    }
    const card=await read()
    const original=card.accountEntity, tracking=card.accountTracking
    assert.ok(original && card.accountNeedsDetails)
    const change=async()=>{
        const {changes}=await site.send(api+'/sync?savedWorkRevision=1',browser.access_token)
        const rows=changes.filter(row=>row.type==='tracking'&&!row.deleted)
        assert.equal(rows.length,1)
        assert.equal(rows[0].id,tracking)
        return rows[0].value
    }
    const binding=await change()
    const intent={rating:8,status:'playing',progress:42,notes:'Keep the original entry'}
    await site.send(api+'/imports',browser.access_token,{savedWorkRevision:1,existing:'skip',rows:[
        {media:{kind:'GAME',id:original},trackingId:tracking,baseRevision:binding.trackingRevision,patch:intent},
    ]})
    await sync()
    const personal=(await change()).tracking
    for (const [field,value] of Object.entries(intent)) assert.deepEqual(personal[field],value,field)
    stage='cache the placeholder'
    assert.equal((await call('catalog_link',{origin,media,entity:original})).id,original)
    const open=id=>site.send(review+id,editor.website)
    const before=await open(original)
    stage='fill the existing page'
    const filled=await site.send(review+original,editor.website,{action:'enrich',baseRevision:before.revision,
        synopsis:'An account-independent public description.'})
    assert.equal(filled.id,original)
    assert.equal(filled.workState,'identified')
    await sync()
    const manual=await read()
    assert.equal(manual.accountEntity,original)
    assert.equal(manual.accountTracking,tracking)
    assert.equal(manual.accountNeedsDetails,false)
    assert.deepEqual(manual.accountProviders,[])
    assert.deepEqual((await change()).tracking,personal)
    assert.equal((await call('catalog_refresh',{media})).description,filled.description)

    stage='review a separate connector page'
    const identity=sourceIdentity('VNDB','v94851')
    const published=String(await materializeSource(identity,{metadata:{title:'The Cobalt Shore',
        description:'Provider description.',developer:'Bay Games',currentVersion:'1.1'}},editor.owner))
    const target=await open(published)
    assert.notEqual(target.id,original)
    assert.equal(target.workState,'identified')
    const decision={action:'merge',baseRevision:filled.revision,targetId:target.id,targetRevision:target.revision,
        reviewHash:filled.reviewHash,targetReviewHash:target.reviewHash,compatibleProgress:true}
    assert.equal((await site.send(review+original,editor.website,decision)).mergedInto,published)
    assert.equal((await site.send('/api/catalog/games/'+original)).id,published)
    await site.send('/api/library/games/'+original,editor.website,{rating:1},409,randomUUID(),'PUT')

    let observed
    for (let pass=0;pass<3;pass++) {
        stage='canonical sync '+pass
        if (pass===1) { await site.restart(); await restartDesktop() }
        if (pass===2) {
            await call('scan_root',{path:root})
            const repeat=await call('desktop_link_initial',{compare_catalog:true})
            assert.equal(repeat.pages.length,0)
        }
        await sync()
        const item=await read()
        assert.equal(item.accountEntity,published)
        assert.equal(item.accountTracking,tracking)
        assert.equal(item.accountNeedsDetails,false)
        assert.deepEqual(item.accountProviders,['VNDB'])
        const selected=await change()
        assert.deepEqual(selected.tracking,personal)
        assert.equal(selected.mediaId,published)
        if (observed) assert.deepEqual(selected,observed)
        observed=selected
        stage='refresh canonical catalog '+pass
        assert.equal((await call('catalog_refresh',{media})).id,published)
        const copies=(await call('f95_discovery')).rows
        assert.equal(copies.length,1)
        assert.equal(copies[0].media,media)
    }
    for (const [file,data] of files) assert.equal(await readFile(file,'utf8'),data)
    console.log(JSON.stringify({ok:true,originalIdRetained:true,manualWithoutProvider:true,
        reviewedDuplicate:true,trackingIdRetained:true,syncs:3,reopened:true,rescanned:true,
        preserved:['media','installation','save','rating','progress','notes','play status']}))
}

async function main() {
    const directory=await realpath(extraction)
    const receipt=JSON.parse((await readFile(join(directory,'checked.json'),'utf8')).replace(/^\uFEFF/,''))
    assert.equal(receipt.id,'app.omnilist.desktop')
    assert.ok(receipt.signatureVerified && receipt.publicKeyMatches)
    const cli=join(directory,'omnilist.exe')
    assert.equal(await realpath(cli),cli)
    assert.equal(createHash('sha256').update(await readFile(cli)).digest('hex'),receipt.files['omnilist.exe'])
    stage='disposable site'
    await withDesktopSite(website,async site=>{
        assert.match(site.uri,/^mongodb:\/\/127\.0\.0\.1:\d+\/omnilist_recovery_disposable/)
        let fixture
        try {
            await withLinkedDesktop(site,cli,async session=>{
                const root=await realpath(session.scratch)
                assert.equal(dirname(root),await realpath(tmpdir()))
                assert.match(basename(root),/^omnilist-pilot-[\w-]{6}$/)
                fixture=root
                return test(site,session)
            })
        } finally {
            if (fixture) await rm(fixture,{recursive:true,force:true,maxRetries:3})
        }
    })
}
main().catch(error=>{console.error(stage,error);process.exitCode=1})
