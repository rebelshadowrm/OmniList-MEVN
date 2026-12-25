// Real Desktop commands and disposable Website. Simulate only the F95 browser and the match it reports.
const assert=require('node:assert/strict')
const {mkdir,writeFile}=require('node:fs/promises')
const {join}=require('node:path')
const {withDesktopSite,withLinkedDesktop}=require('./desktop_inventory_site.cjs')
const {library}=require('./automatic_linking_site.cjs')
const website=process.argv[2],binary=process.argv[3]
const endpoint='/api/companion/v1/f95-connection'

const {createServer}=require('node:http')
const {once}=require('node:events')
const provider=createServer((req,res)=>{
    res.setHeader('Content-Type','application/json')
    const url=new URL(req.url,'http://127.0.0.1')
    if(url.pathname==='/fast' && url.searchParams.get('ids')==='99104') return res.end(JSON.stringify({'99104':1700000000}))
    if(url.pathname==='/full/99104') return res.end(JSON.stringify({name:'Synthetic Installation 99104',version:'2.4',description:'A matched game.',status:'2'}))
    res.writeHead(404);res.end('{}')
}).listen(0,'127.0.0.1')
withDesktopSite(website,async site=>{
    if(!provider.listening) await once(provider,'listening')
    await site.restart(undefined,false,'http://127.0.0.1:'+provider.address().port)
    return withLinkedDesktop(site,binary,async({call,scratch,owner,credentials,browser,restartDesktop})=>{
    const Device=require(join(website,'server/models/companionDevice'))
    const {generateAccessToken}=require(join(website,'server/security/authenticateUser'))
    const device=await Device.create({owner,clientId:'omnilist-desktop',state:'active',
        sessionVersion:0,expiresAt:new Date(Date.now()+600000)})
    const desktop=generateAccessToken({_id:owner,sessionVersion:0},{deviceSessionId:device.id})
    const login=await site.send('/api/login',null,credentials)
    const tracking=async()=>(await site.send('/api/companion/v1/sync',browser.access_token)).changes
        .filter(x=>x.type==='tracking'&&!x.deleted)
    const root=join(scratch,'games'),folder=join(root,'unidentified')
    await mkdir(join(folder,'game'),{recursive:true})
    await mkdir(join(folder,'renpy'))
    await writeFile(join(folder,'renpy','bootstrap.py'),'# fixture')
    await writeFile(join(folder,'SyntheticGame.exe'),'MZ-test data')
    await writeFile(join(folder,'game','options.rpy'),
        'define config.name = "Synthetic Installation 99104"\ndefine config.version = "1.4"\ndefine config.save_directory = None\n')
    await call('desktop_adopt',{path:root,legacy:false,enroll:false,provisional:false})
    // Adding a folder explicitly in Settings includes its first authorized scan.
    assert.equal((await call('scan_root',{path:root})).cancelled,false)
    const memberId='817261'
    let job,signins=0,searches=0
    const db=library(async(command,args)=>{
        if(command==='f95_status') return {enabled:true, job}
        if(command==='f95_start'){
            assert.equal(args.automatic,true)
            const account=await call('desktop_f95_connection')
            if(args.interactive){
                signins++
                assert.equal(args.setupRevision,0)
                assert(!('browser' in args) && !('previousSignIn' in args))
                await site.send(endpoint,desktop,{memberId,revision:args.setupRevision},200,undefined,'PUT')
                job={state:'finished',completed:0,retryAt:0}
                return
            }
            assert.equal(account.memberId,memberId)
            await site.send(endpoint+'/check',desktop,{memberId,revision:account.revision})
            searches++
            if(searches===1){
                // A different signed-in member must be recoverable, without changing the link.
                job={state:'blocked',failure:'member_mismatch',completed:0,retryAt:0}
                return
            }
            assert.equal(searches,2)
            const copy=(await call('f95_discovery')).rows[0]
            const {DatabaseSync}=require('node:sqlite')
            const fs=require('node:fs'),p=require('node:path'),os=require('node:os')
            assert.match(site.getOrigin(),/^http:\/\/127\.0\.0\.1:\d+/)
            assert.match(site.uri,/^mongodb:\/\/127\.0\.0\.1:\d+\/omnilist_recovery_disposable/)
            assert.equal(p.dirname(fs.realpathSync(scratch)),fs.realpathSync(os.tmpdir()))
            assert.match(p.basename(scratch),/^omnilist-pilot-/)
            const where=join(scratch,'desktop','profiles')
            const list=fs.readdirSync(where).filter(s=>/^[0-9a-f]{64}$/.test(s))
            assert.equal(list.length,1)
            const sqlite=fs.realpathSync(join(where,list[0],'library.sqlite3'))
            assert(sqlite.startsWith(fs.realpathSync(scratch)+p.sep))
            const conn=new DatabaseSync(sqlite)
            try {
              const name='Synthetic Installation 99104'
              assert.equal(copy.fileIdentity.title,name)
              const thread={id:'99104',title:name,creator:''}
              const lookup={thread,reason:'file_title_match',candidates:[thread],queries:[{term:name,field:'search',pages:1,results:1,limited:false}],failure:null}
              const injected=conn.prepare('insert into f95_lookup(installation,evidence,decision) values(?,?,?)').run(copy.installation,copy.evidence,JSON.stringify(lookup))
              assert.equal(injected.changes,1)
            } finally{conn.close()}
            const discovered=(await call('f95_discovery')).rows.find(row=>row.installation===copy.installation)
            assert.equal(discovered.reason,'file_title_match')
            console.log('Synthetic title search result recorded in disposable profile. Calling the normal sync without manual confirmation.')

            job={state:'finished',completed:1,more:false,retryAt:0}
            return
        }
        assert.equal(command,'library_action')
        const {op,...fields}=args.request
        return call(op,fields)
    })
    async function open(){
        db.setAccount({state:'connected',generation:'fixture-'+searches,accountId:owner,user:'Fixture'})
        // App.vue starts the real root watcher separately from account linking.
        assert.equal((await call('desktop_watch')).roots.length,1)
        await db.refresh()
        await db.linkInstalled("saved",true,false,true)
        assert(!db.syncFailed,db.linkHint)
    }
    await open()
    assert.equal(db.f95.memberId,null)
    assert.equal(searches,0)
    assert.equal(db.f95Setup,true)
    // On first run the Website waits for the optional F95 lookup. Continue
    // without F95 to exercise upgrading a real, already enrolled placeholder.
    assert.equal((await tracking()).length,0)
    db.skipF95()
    const limit=Date.now()+20000
    while(db.linking && Date.now()<limit) await require('node:timers/promises').setTimeout(25)
    assert.equal(db.linking,false)
    assert.equal(db.syncFailed,false,db.linkHint)
    const [pending]=await tracking()
    assert(pending,db.linkSummary)
    assert.equal(db.media.find(m=>m.accountTracked).accountNeedsDetails,true)
    await db.connectF95()
    assert.equal(db.f95Setup,false)
    assert.equal(db.f95?.memberId,memberId,db.f95Message)
    assert.equal(searches,1)
    assert.match(db.f95Message,/different F95 member/i)
    assert.equal((await site.send(endpoint,login.accessToken)).memberId,memberId)
    db.setAccount({state:'disconnected'})
    assert.equal(db.f95,null)
    await restartDesktop()
    job=null
    await open()
    assert.equal(db.f95Setup,false)
    assert.equal(signins,1)
    assert.equal(searches,2,db.linkHint)
    if(db.nextLinkCheck) {
        const remaining=db.nextLinkCheck-Date.now()
        assert(remaining<10000)
        await require('node:timers/promises').setTimeout(Math.max(10,remaining))
        await db.linkInstalled(false,true,true)
    }
    const final=await tracking()
    assert.equal(final.length,1)
    assert.equal(final[0].id,pending.id)
    const publicPage=await site.send('/api/catalog/games/'+final[0].value.media.id,null)
    assert.equal(publicPage.workState,'identified')
    const original=await site.send('/api/catalog/games/'+pending.value.media.id,null)
    assert.deepEqual(original,publicPage)
    assert.equal(final[0].value.media.externalRefs[0]?.externalId,'99104')
    assert.equal(db.media.find(m=>m.accountTracked).accountNeedsDetails,false,db.linkHint)
    await site.send(endpoint,login.accessToken,{revision:1},200,undefined,'DELETE')
    await db.syncAccount(false)
    assert.equal(db.f95?.memberId,null)
    assert.equal(db.offerF95Setup(),false)
    assert.equal(db.f95.revision,2)
    assert.deepEqual(await tracking(),final)
    console.log('PASS Account link, wrong member, restart, automatic title result, old link resolves, same tracking, Website disconnect.')
    })
}).finally(()=>provider.close()).catch(error=>{console.error(error);process.exitCode=1})
