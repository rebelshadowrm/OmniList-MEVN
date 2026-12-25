// Drive the real store with a deterministic clock, without a browser or account.
const assert = require('node:assert/strict')
const test = require('node:test')
const {readFileSync} = require('node:fs')
const {join} = require('node:path')
const ts = require('typescript')
const {createPinia, setActivePinia} = require('pinia')
const code = ts.transpileModule(readFileSync(join(__dirname,'../src/library.ts'),'utf8'),
    {compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText

function fixture(count, {cooldown=4, search=false, searchWait=0, interrupt, timeout=false, covers, firstRun, folders, connection, read}={}) {
    let now=1_000_000, remaining=count, deadline=0, running=false
    const calls=[], out={}
    class Clock extends Date { static now(){return now} }
    const wait=(f,ms)=>{ now+=ms; if(interrupt) interrupt(db); setImmediate(f) }
    const invoke=async (command,args)=>{
        if(command==='f95_start') {running=true;return}
        if(command==='f95_status') return {enabled:true,job:searchWait
            ?{state:'failed',failure:'rate_limited',completed:0,retryAt:searchWait}
            :running?{state:'paused',completed:0,retryAt:0}:null}
        const op=args.request.op
        calls.push(op)
        switch(op) {
            case 'desktop_f95_connection':return connection ? connection() : firstRun?{revision:0,memberId:null,ownerId:'fixture'}:{revision:1,memberId:'1000'}
            case 'desktop_sync':return {changedMedia:[],inventory:{complete:true,count:1}}
            case 'desktop_link_initial':
                if(timeout)throw Error('OmniList sync page timed out. Refresh to resume from the last saved page: /api/companion/v1/sync?after=12')
                deadline=remaining?now+cooldown*1000:0
                return {inventory:null,picks:[],pages:firstRun?['new-game']:[],installed:count,linked:count,needsDetails:remaining,
                    searches:search?1:0,search,confirmations:remaining,retryAt:deadline/1000,confirmationAt:deadline/1000,
                    confirmationQueue:Array.from({length:remaining},(_,i)=>[String(count-remaining+i+1),'fixture'])}
            case 'desktop_link_pages':
                firstRun.push(args.request.await_f95)
                return {linked:0,incomplete:0,corrected:0,promoted:0,held:0,retryAt:0}
            case 'desktop_link_confirm':
                assert.ok(now>=deadline,'early verification')
                assert.equal(args.request.thread,String(count-remaining+1))
                assert.equal(args.request.snapshot,'fixture')
                deadline=(--remaining)?now+cooldown*1000:0
                return {repeat:false,confirmed:1,retryAt:deadline/1000}
            case 'scan':
            case 'check_installed':
            case 'scan_changes':return folders ? folders(op,db) : {cancelled:false,warnings:[]}
            case 'desktop_warm_covers':return covers?covers(args.request):{saved:0,more:false,threads:[]}
            case 'library_summary':
            case 'library_detail':
            case 'library':return read ? read(args.request) : {media:firstRun?[{id:'new-game',installed:true}]:[],entries:[],roots:['fixture']}
            default:throw Error(op)
        }
    }
    const prefs=new Map()
    new Function('exports','require','Date','setTimeout','localStorage',code)(out,
        name=>name==='@tauri-apps/api/core'?{invoke}:require(name),Clock,wait,
        {getItem:key=>prefs.get(key),setItem:(key,value)=>prefs.set(key,value)})
    setActivePinia(createPinia())
    const db=out.useLibrary()
    db.setAccount({state:'connected',generation:'fixture',user:'local'})
    db.roots=['fixture']
    return {db,calls}
}

test('restore compares the cached inventory without scheduling a second disk pass',async()=>{
    const {db,calls}=fixture(0)
    await db.linkInstalled("saved",true,false,true)
    assert.equal(db.linkHint,'')
    assert.equal(calls.filter(x=>x==='desktop_link_initial').length,1)
    assert.deepEqual(calls.filter(x=>x.includes('scan')||x==='check_installed'),[])
    assert.equal(db.syncing,false)
    assert.equal(db.linking,false)
})
test('a pending F95 connection does not block local summary reads',async()=>{
    let release
    const {db,calls}=fixture(0,{connection:()=>new Promise(resolve=>{release=resolve})})
    const opening=db.linkInstalled("saved",true,false,true)
    await db.refresh(false)
    assert.ok(db.loaded)
    assert.ok(!calls.includes('desktop_link_initial'))
    release({revision:1,memberId:'1000'})
    await opening
    assert.ok(calls.includes('desktop_link_initial'))
    assert.ok(!calls.includes('scan'))
})
test('no-op sync retains card references and summary bursts read each changed ID once',async()=>{
    const keys=[]
    const {db,calls}=fixture(0,{read:req=>{
        keys.push(req.media)
        return {media:(req.media||['a','b','c']).map(id=>({id})),entries:[],roots:['fixture']}
    }})
    await Promise.all([db.refresh(),db.refresh(false)])
    const [a,b,c]=db.media
    await db.syncAccount(false)
    assert.equal(db.media[0],a)
    assert.equal(calls.filter(x=>x==='library_summary').length,1)
    await Promise.all([db.refresh(false,['a']),db.refresh(false,['a','b']),db.refresh(false,[])])
    assert.deepEqual(keys,[undefined,['a','b']])
    assert.notEqual(db.media[0],a)
    assert.notEqual(db.media[1],b)
    assert.equal(db.media[2],c)
})
test('snapshot replacement updates filters, copies and detail without deep Vue proxies',async()=>{
    const {computed,isReactive,watch,nextTick}=require('vue')
    let revision=1
    const {db}=fixture(0,{read:req=>{
        const keys=req.op==='library_detail'?[req.media]:req.media||['a','b']
        return {
            media:keys.map(id=>({id,identity:{confirmed:id==='a' && revision>1}})),
            entries:keys.map(media=>({id:'exe-'+media,media,available:media==='b'||revision===1,
                summary:req.op!=='library_detail'})),
            roots:['fixture']
        }
    }})
    const filter=computed(()=>db.media.filter(g=>g.identity.confirmed).map(g=>g.id))
    const count=computed(()=>db.entries.filter(i=>i.available).length)
    const observed=[]
    const stop=watch([filter,count],([games,n])=>observed.push([games,n]))
    await db.refresh(false)
    await nextTick()
    const second=db.media[1], copy=db.entries[1]
    assert.equal(isReactive(db.media[0].identity),false)
    assert.equal(isReactive(copy),false)
    revision++
    await db.refresh(false,['a'])
    await nextTick()
    assert.deepEqual(observed,[[[],2],[['a'],1]])
    assert.equal(db.media[1],second)
    assert.equal(db.entries[1],copy)
    assert.equal(await db.detail('a'),true)
    assert.equal(db.entries[0].summary,false)
    assert.equal(db.entries[1],copy)
    db.setAccount({state:'disconnected'})
    await nextTick()
    assert.deepEqual(observed.at(-1),[[],0])
    stop()
})
test('a second committed change cannot reuse an older detail read',async()=>{
    let release, n=0
    const snapshot=title=>({media:[{id:'a',title}],entries:[],roots:['fixture']})
    const {db,calls}=fixture(0,{read:req=>{
        if(req.op==='library_detail' && ++n===1) return new Promise(ok=>{release=()=>ok(snapshot('old'))})
        return snapshot('new')
    }})
    db.media=snapshot('old').media
    const opening=Promise.all([db.detail('a'),db.detail('a')])
    await db.refresh(false,['a'])
    release()
    assert.deepEqual(await opening,[true,true])
    assert.equal(calls.filter(x=>x==='library_detail').length,2)
    assert.equal(db.media[0].title,'new')
})
test('manual scan stays exhaustive and a sync timeout never triggers a full rescan',async()=>{
    const manual=fixture(0)
    await manual.db.linkInstalled()
    assert.deepEqual(manual.calls.filter(x=>x.includes('scan') || x==='check_installed'),['scan'])
    const {db,calls}=fixture(0,{timeout:true})
    await db.linkInstalled("saved",true,false,true)
    assert.equal(db.syncFailed,true)
    assert.equal(db.rescanOnRetry,false)
    await db.linkInstalled(db.rescanOnRetry,true,true)
    assert.deepEqual(calls.filter(x=>x.includes('scan') || x==='check_installed'),[])
})
test('manual scan respects cancellation and cannot finish against a different profile',async()=>{
    for (const stop of ['scan','switch']) {
        const {db,calls}=fixture(2,{folders:(op,store)=>{
            if(stop==='switch')store.setAccount({state:'connected',generation:'other',user:'next'})
            return {cancelled:op===stop,warnings:[]}
        }})
        await db.linkInstalled(true,true,false,true)
        assert.equal(calls.includes('desktop_link_initial'),false)
        assert.equal(calls.includes('desktop_link_confirm'),false)
        assert.equal(db.linking,false)
        assert.equal(db.syncing,false)
        assert.equal(db.nextLinkCheck,0)
        if(stop==='switch')assert.equal(db.linkSummary,'')
        else assert.match(db.linkSummary,/cancelled/)
    }
})
test('continuing without F95 immediately resumes catalog and package handling without rescanning',async()=>{
    const firstRun=[],fallback=[]
    const {db,calls}=fixture(0,{firstRun,search:true,covers:r=>{
        fallback.push(r.no_f95_account)
        return {saved:0,more:false,threads:[]}
    }})
    await db.linkInstalled(true,true,false,true)
    assert.equal(db.f95Setup,true)
    assert.deepEqual(firstRun,[true])
    assert(!fallback.includes(true))
    db.skipF95()
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(db.f95Setup,false)
    assert.deepEqual(firstRun,[true,false])
    assert.equal(calls.filter(x=>x==='scan').length,1)
    assert.equal(fallback.at(-1),true)
    await db.linkInstalled(false,true,false,true)
    assert.deepEqual(firstRun,[true,false,false])
})
test('a delayed or failed scan and account refresh cannot gate cached covers',async()=>{
    const batches=[]
    let release
    const {db,calls}=fixture(1,{timeout:true,covers:req=>{
        batches.push(req.retry_attachments)
        if(batches.length===1)return new Promise(resolve=>{release=resolve})
        return {saved:1,more:false,threads:['23']}
    }})
    await db.linkInstalled(true)
    assert.ok(calls.indexOf('desktop_warm_covers')>=0)
    assert.ok(calls.indexOf('desktop_warm_covers')<calls.indexOf('scan'))
    assert.ok(db.syncFailed)
    assert.deepEqual(batches,[true])
    release({saved:1,more:true,threads:['42']})
    await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(batches,[true,false])
    assert.deepEqual({...db.coverUpdates},{'42':1,'23':1})
    assert.equal(db.coverRevision,1)
    assert.equal(db.loadingCovers,'')
})
test('page thumbnails update only the requested OmniList game, including VNDB-only games',async()=>{
    const page='5'.repeat(24)
    const {db}=fixture(1,{covers:()=>({saved:1,more:false,threads:[],pages:[page]})})
    await db.warmF95Covers()
    assert.deepEqual({...db.coverUpdates},{[page]:1})
    assert.equal(db.coverRevision,0)
})
test('changing account while images load discards all old cover results',async()=>{
    let release
    const {db}=fixture(1,{covers:()=>new Promise(resolve=>{release=resolve})})
    const previous=db.warmF95Covers()
    db.setAccount({generation:'another',user:'second',state:'connected'})
    release({saved:1,more:true,threads:['42']})
    await previous
    assert.deepEqual({...db.coverUpdates},{})
    assert.equal(db.coverRevision,0)
    assert.equal(db.coversStarted,false)
})
test('a new checkpoint during the last cover batch is handled without a second downloader',async()=>{
    let release,started=0
    const {db}=fixture(1,{covers:()=>++started===1?
        new Promise(resolve=>{release=resolve}):{saved:1,more:false,threads:['12']}})
    const first=db.warmF95Covers()
    await db.warmF95Covers()
    assert.equal(started,1)
    release({saved:0,more:false,threads:[]})
    await first
    assert.equal(started,2)
    assert.equal(db.coverUpdates['12'],1)
})
test('scrolling cancels queued cover loads and visible cards precede background reads',async()=>{
    const queue={}
    const source=ts.transpileModule(readFileSync(join(__dirname,'../src/coverQueue.ts'),'utf8'),
        {compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText
    new Function('exports',source)(queue)
    const started=[], finish=[]
    const schedule=(id,low=false)=>queue.scheduleCover(()=>new Promise(resolve=>{
        started.push(id);finish.push(resolve)
    }),low)
    schedule(0,true)
    const cancelled=Array.from({length:12},(_,i)=>schedule(1+i))
    await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(started,[1,2,3,4])
    for(const cancel of cancelled)cancel()
    schedule(14)
    finish.shift()()
    await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(started,[1,2,3,4,14])
    finish.shift()()
    await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(started,[1,2,3,4,14,0])
    for(const resolve of finish)resolve()
})

test('an automatic refresh clears a sync timeout and continues a stalled linking run without a scan',async()=>{
    const {db,calls}=fixture(1,{timeout:true})
    db.linkRetries=3
    await db.linkInstalled(false,true,true)
    assert.equal(db.syncFailed,true)
    assert.equal(db.nextLinkCheck,0)
    assert.match(db.linkHint,/sync timed out/)
    assert.doesNotMatch(db.linkHint,/after=/)
    db.message=db.linkHint
    await db.syncAccount(false)
    assert.equal(db.syncFailed,false,db.message)
    assert.equal(db.linkHint,'')
    assert.equal(db.message,'')
    assert.ok(db.nextLinkCheck>0)
    assert.equal(db.rescanOnRetry,false)
    assert.equal(calls.includes('scan'),false)
})
test('sync recovery respects a deliberate pause and leaves unrelated messages alone',async()=>{
    const {db}=fixture(1,{timeout:true})
    await db.linkInstalled(false)
    db.pauseRequested=true
    db.nextLinkCheck=0
    db.message='Other action'
    await db.syncAccount(false)
    assert.equal(db.linkHint,'')
    assert.equal(db.message,'Other action')
    assert.equal(db.nextLinkCheck,0)
})
test('ordinary provider waits finish multiple batches without spending the error budget',async()=>{
    const {db,calls}=fixture(16)
    await db.linkInstalled(false)
    assert.equal(db.syncFailed,false,db.linkHint)
    assert.equal(calls.filter(x=>x==='desktop_link_confirm').length,16)
    assert.equal(db.pendingConfirmations,0)
    assert.equal(db.nextLinkCheck,0)
    assert.equal(db.linkRetries,0)
    assert.match(db.linkSummary,/16 identified pages/)
})
test('a genuine provider cooldown is scheduled without an early request',async()=>{
    const {db,calls}=fixture(5,{cooldown:120})
    db.linkRetries=3
    await db.linkInstalled(false,true,true)
    assert.equal(calls.includes('desktop_link_confirm'),false)
    assert.ok(db.nextLinkCheck>=1120000)
    assert.equal(db.linkRetries,3)
})
test('a paused forum search still allows settled ID checks at the separate Website',async()=>{
    const {db,calls}=fixture(5,{search:true,searchWait:1200})
    await db.linkInstalled(false)
    assert.equal(calls.filter(x=>x==='desktop_link_confirm').length,5)
    assert.ok(db.nextLinkCheck>=1200000)
    assert.match(db.linkSummary,/5 identified pages/)
})
test('switching accounts stops the previous queue before another ID is checked',async()=>{
    const {db,calls}=fixture(6,{interrupt:db=>db.setAccount({state:'disconnected'})})
    await db.linkInstalled(false)
    assert.equal(calls.includes('desktop_link_confirm'),false)
    assert.equal(db.nextLinkCheck,0)
})
const familyTools = {}
new Function('exports', ts.transpileModule(readFileSync(join(__dirname,'../src/workFamilies.ts'),'utf8'),
    {compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText)(familyTools)
test('same release under two roots shows only the necessary folders on the local detail page',()=>{
    const rows=[
        {id:'a',label:'0.61',path:'E:\\Private\\Kept\\Title'},
        {id:'b',label:'0.61',path:'E:/Private/Incoming/Title/'},
        {id:'c',label:'Epilogue',path:'E:/Private/Kept/Title'},
    ]
    const labels=familyTools.releaseLabels(rows)
    assert.deepEqual([...labels.values()],['0.61 · Kept\\Title','0.61 · Incoming\\Title','Epilogue'])
    assert.equal(rows[0].label,'0.61')
    const noPath=[{id:'second',label:'Unknown'},{id:'first',label:'Unknown'}]
    const ordered=familyTools.releaseLabels(noPath)
    assert.equal(new Set(ordered.values()).size,2)
    assert.deepEqual(ordered,familyTools.releaseLabels(noPath.reverse()))
})
test('suggested stacks preserve each entry when filtered, separated or conflicting',()=>{
    const game=(id)=>({id,installed:true,providers:[],identity:{id:'100',title:'Title',creator:'Studio',
        aliasSupported:true,state:'suggestion',confirmed:false,titleSource:'suggestion'}})
    const pair=[game('first'),game('second')]
    const families=familyTools.releaseFamilies(pair)
    const view=familyTools.groupResults(pair,families,false)
    assert.deepEqual(view.shown,[pair[0]])
    assert.deepEqual(view.stacks.get('first'),pair)
    assert.deepEqual(familyTools.groupResults([pair[1]],families,false).shown,[pair[1]])
    assert.deepEqual(familyTools.groupResults(pair,families,true).shown,pair)
    assert.equal(familyTools.hasProvider(pair[0]),false)
    pair[0].identity.grouped=false
    assert.equal(familyTools.releaseFamilies(pair).get('first').grouped,false)
    pair[1].identity.creator='Other'
    assert.equal(familyTools.releaseFamilies(pair).size,0)
})

test('a paused search does not restart behind the user',async()=>{
    const {db,calls}=fixture(3,{search:true})
    await db.linkInstalled(false)
    assert.equal(db.nextLinkCheck,0)
    assert.equal(calls.includes('desktop_link_confirm'),false)
})
