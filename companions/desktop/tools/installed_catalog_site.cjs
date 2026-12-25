// Two disposable Desktop profiles on a single Website account. Only the first
// has a thread ID. The second uses the package's own title and studio.
const {withDesktopSite,withLinkedDesktop}=require('./desktop_inventory_site.cjs')
const {library}=require('./automatic_linking_site.cjs')
const assert=require('node:assert/strict')
const {mkdir,mkdtemp,writeFile}=require('node:fs/promises')
const {join,resolve}=require('node:path')
const {tmpdir}=require('node:os')
const {once}=require('node:events')
const {createServer}=require('node:http')
const [website,binary]=process.argv.slice(2)
const title='Synthetic Installation 99104'
const studio='Dawn Harbor Studio'

function client(call){
    const db=library(async (command,args)=>{
        if(command==='f95_status')return {enabled:true}
        assert.equal(command,'library_action','Known games must not require an F95 session')
        const {op,...fields}=args.request
        return call(op,fields)
    })
    db.setAccount({state:'connected',generation:'fixture',user:'local'})
    return db
}

async function run(site) {
    let providerRequests=0
    const provider=createServer((req,res)=>{
        providerRequests++
        res.setHeader('Content-Type','application/json')
        if (req.url==='/fast?ids=99104') return res.end(JSON.stringify({'99104':1700000000}))
        if (req.url==='/full/99104?ts=1700000000') return res.end(JSON.stringify({name:title,
            developer:studio,version:'2.0',description:'Synthetic provider page.',status:'2'}))
        res.statusCode=404
        res.end('{}')
    }).listen(0,'127.0.0.1')
    await once(provider,'listening')
    try {
        await site.restart(undefined,false,'http://127.0.0.1:'+provider.address().port)
        await withLinkedDesktop(site,binary,async ({call,install,browser,origin,credentials,owner})=>{
            const tracking=async()=>(await site.send('/api/companion/v1/sync',browser.access_token)).changes
                .filter(x=>x.type==='tracking'&&!x.deleted)
            const first=client(call)
            const media=await install('99104','1.0')
            await call('organize',{media,collection:'',rating:8.5,tags:[],aliases:[],category:''})
            await first.refresh()
            await first.linkInstalled()
            const before=await tracking()
            assert.equal(before.length,1,first.linkSummary+' '+first.linkHint)
            const saved=before[0]
            assert.equal(saved.value.media.externalRefs[0].externalId,'99104')
            assert.equal(saved.value.status,'playing')
            assert.equal(saved.value.rating,8.5)
            assert.ok(providerRequests>0)
            const count=providerRequests
            const {start,link}=await import('./pilot-account.mjs')
            const scratch=await mkdtemp(join(tmpdir(),'omnilist-pilot-'))
            const next=await start(scratch,origin,resolve(binary))
            try {
                assert.equal(await link(next.call,{origin,...credentials}),owner)
                const root=join(scratch,'games')
                const folder=join(root,'different-folder')
                await mkdir(join(folder,'game'),{recursive:true})
                await mkdir(join(folder,'renpy'))
                await writeFile(join(folder,'renpy','bootstrap.py'),'# fixture')
                await writeFile(join(folder,'game','options.rpy'),
                    'define config.name = "'+title+'"\ndefine config.version = "1.5"\n'+
                    'define gui.about = _p("""Created by '+studio+'""")\ndefine config.save_directory = None\n')
                await next.call('desktop_adopt',{path:root,legacy:false,enroll:false,provisional:false})
                const second=client(next.call)
                await second.refresh()
                await second.linkInstalled(true,true,false,true)
                const game=second.media.find(g=>g.installed)
                assert.ok(game,second.linkSummary+' '+second.linkHint)
                assert.equal(game.accountTracking,saved.id,second.linkSummary+' '+second.linkHint)
                assert.equal(game.accountEntity,saved.value.media.id)
                assert.deepEqual(game.accountThreads,['99104'])
                assert.equal(game.accountNeedsDetails,false)
                assert.equal(second.f95Setup,false)
                assert.equal(second.needsF95SignIn,false)
                assert.equal((await next.call('desktop_link_initial',{compare_catalog:true})).search,false)
                assert.deepEqual(await tracking(),before)
                assert.equal(providerRequests,count)
                console.log('Fresh profile reused the game page, progress and rating without any provider request.')
            } finally {
                try {await next.call('device_disconnect')} finally {await next.close()}
            }
        })
    } finally {provider.close()}
}
withDesktopSite(website,run).catch(error=>{console.error(error);process.exitCode=1})
