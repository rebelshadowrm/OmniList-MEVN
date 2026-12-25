// Complete Desktop pilot against the Website's loopback recovery fixture.
// No user profile, games, provider services or production requests required.
const assert=require('node:assert/strict')
const {createHash,randomUUID}=require('node:crypto')
const {createServer}=require('node:http')
const {once}=require('node:events')
const {mkdir,mkdtemp,writeFile,readFile,unlink,realpath,rm}=require('node:fs/promises')
const {tmpdir}=require('node:os')
const {join,resolve,dirname,basename}=require('node:path')
const {DatabaseSync}=require('node:sqlite')
const {withDesktopSite,withLinkedDesktop}=require('./desktop_inventory_site.cjs')

const titles=[
    'A Lantern at Dusk','After the Monsoon','Almanac of Stars','Amber Station','Ashfield County','Autumn Signal',
    'Bluebird Express','Bridges of Alton','Cedar & Salt','City of Paper','Cloud Atlas North','Coastal Radio',
    'Days Between Trains','Distant Skylines','Echoes of the Harbor','Evening Tide','Fern Hollow','Fields of Glass',
    'Fifth Season','Forgotten Routes','Greywater','Halfway Home','Island Letters','Jade Crossing','June Parade',
    'Kingfisher Bay','Last Tram to Willow','Lost Map Society','Moonlit Library','Northbound','Old Harbor Journal',
    'Orchard Summer','Paper Wings','Quiet Observatory','Riverstone',
]
const id=n=>String(487310+n)
const raw=n=>({name:titles[n],developer:['Copper Lane Studio','Pine Press','Harbor Workshop'][n%3],
    description:'A paper map, a midnight ferry, and a letter that changes the route home.',
    version:'2.'+(n%9),status:'2',unknown_tags:['Adventure','Mystery']})
const API='/api/companion/v1'
const ref=n=>({domain:'GAME',provider:'F95',externalId:id(n)})
const payload=(indices,extra={})=>({savedWorkRevision:1,existing:'skip',rows:indices.map(n=>({
    baseRevision:0,media:{kind:'GAME',externalRefs:[ref(n)]},patch:{visibility:'private',...extra}}))})
const review=call=>call('desktop_link_review')
const preview=(call,rows)=>call('desktop_link_preview',{media:rows.map(row=>row.media)})
const apply=(call,rows)=>call('desktop_link_apply',{picks:rows.map(({media,approval})=>({media,approval}))})
const thread=(view,n)=>view.rows.find(row=>row.thread===id(n))

async function withScenario(website,binary,run) {
    const fault=await mkdtemp(join(tmpdir(),'omnilist-link-fault-'))
    let profile
    const provider=createServer((req,res)=>{
        const [,path,thread]=req.url.match(/^\/(fast\?ids=|full\/)(\d+)/)??[]
        const n=Number(thread)-487310
        res.setHeader('Content-Type','application/json')
        if (!titles[n] || n===30) {res.statusCode=404;return res.end('{}')}
        res.end(JSON.stringify(path.startsWith('fast')?{[thread]:1700000000}:raw(n)))
    })
    provider.listen(0,'127.0.0.1')
    await once(provider,'listening')
    try {
        await withDesktopSite(website,async site=>{
            const providerUrl='http://127.0.0.1:'+provider.address().port
            await site.restart(undefined,false,providerUrl)
            const {normalizeThread}=require(join(website,'server/providers/f95'))
            const {rememberGameEvidence}=require(join(website,'server/services/gameCatalog'))
            const seed=indices=>rememberGameEvidence('F95',indices.map(n=>({externalId:id(n),...normalizeThread(raw(n),id(n),'fixture')})))
            const other=await site.account('catalog-archivist')
            const shared=Array.from({length:28},(_,i)=>i)
            await seed([...shared,28,29])
            for (let start=0;start<shared.length;start+=14){
                const first=await site.send(API+'/imports',other.desktop,payload(shared.slice(start,start+14)))
                assert(first.results.every(r=>r.outcome.state==='linked'))
            }
            await withLinkedDesktop(site,binary,async ctx=>{
                const {scratch,owner,browser,origin,call}=ctx
                profile=scratch
                const initial=await site.send(API+'/imports',browser.access_token,payload([0],{status:'completed',rating:9,
                    lastPlayedVersion:{value:'1.1'},installedVersion:{value:'1.2'}}))
                const hash=createHash('sha256').update(origin+'/\0'+owner).digest('hex')
                const root=join(scratch,'Sample Games')
                for (const n of [...Array.from({length:34},(_,i)=>i),-1]){
                    const name=n<0?'After the Monsoon - second copy':titles[n]
                    const path=join(root,name)
                    await mkdir(join(path,'game'),{recursive:true})
                    await mkdir(join(path,'renpy'))
                    await writeFile(join(path,'renpy','bootstrap.py'),'# disposable')
                    await writeFile(join(path,'game','options.rpy'),'define config.name = "'+(n<0?titles[1]:name)+'"\ndefine config.version = "'+(n<0?'1.8':'1.5')+'"\ndefine config.save_directory = None\n')
                }
                await call('desktop_adopt',{path:root,legacy:false,enroll:false,provisional:false})
                await call('scan_root',{path:root})
                const records=(await call('f95_discovery')).rows
                assert.equal(records.length,35)
                const db=new DatabaseSync(join(scratch,'desktop','profiles',hash,'library.sqlite3'),{open:true,readOnly:false})
                const hints=[]
                try {
                    const observation=db.prepare("select json_extract(details,'$.fingerprint') as fingerprint from observation where installation=?")
                    for (const local of records) {
                        const n=titles.indexOf(local.title)
                        assert(n>=0,'Unexpected local title')
                        const {fingerprint}=observation.get(local.installation)
                        assert(fingerprint)
                        if(n<=31) hints.push({installation:local.installation,thread:id(n),title:titles[n],creator:raw(n).developer,
                            reason:n===31?'filename_match':'file_title_match',corroborated:true,fingerprint})
                        if(n===0||n===2) {
                            db.prepare('insert or replace into personal(media_id,rating,progress) values(?,?,?)').run(local.media,n===0?4:8,'60')
                            await call('progress',{media:local.media,state:'in_progress',played_version:'0.9',followed:true})
                        }
                        if(n===2) {
                            db.prepare("insert into session(id,installation,started,state,seconds) values(?,?,'2026-01-04 07:33:15','process tree exited',3400)").run(randomUUID(),local.installation)
                        }
                    }
                    const trace=randomUUID(),saves=join(scratch,'sample-save-only')
                    await mkdir(saves)
                    await writeFile(join(saves,'1-1-LT1.save'),'disposable save')
                    db.prepare('insert into media values(?,?)').run(trace,titles[34])
                    db.prepare("insert into provider_ref values('GAME','F95',?,?)").run(id(34),trace)
                    db.prepare("insert into historical_save values(?, 'sample', ?, '[]')").run(saves,trace)
                } finally {db.close()}
                const path=join(scratch,'reviewed-matches.json')
                await writeFile(path,JSON.stringify({format:'omnilist.desktop-reviewed-matches',revision:1,rows:hints}))
                const confirm=async()=>{
                    const first=await call('desktop_link_evidence',{path})
                    assert.equal(first.games,31,'Incorrect eligible games '+JSON.stringify(first.rows.slice(0,1)))
                    assert.equal(first.copies,32)
                    assert.equal(first.suggestions,1)
                    assert.equal(first.held,0)
                    assert.equal((await call('f95_discovery')).rows.filter(r=>r.reason==='confirmed_thread').length,0)
                    await call('desktop_link_evidence',{path,approval:first.approval})
                }
                await run({...ctx,site,seed,other,path,confirm,initial,records,fault,root})
            },'riley')
        },fault)
    } finally {
        provider.close()
        for (const [path,prefix] of [[fault,'omnilist-link-fault-'],[profile,'omnilist-pilot-']]){
            if(!path) continue
            const resolved=await realpath(path)
            assert.equal(dirname(resolved),await realpath(tmpdir()))
            assert.equal(basename(resolved),basename(path))
            assert(basename(resolved).startsWith(prefix))
            await rm(resolved,{recursive:true,force:true,maxRetries:3})
        }
    }
}

async function verify({call,site,seed,other,browser,initial,confirm,read,restartDesktop,fault,path,records,origin,root}){
    const original=await readFile(path,'utf8')
    const file=JSON.parse(original)
    const sample=file.rows.find(row=>row.thread===id(3))
    const entry=records.find(r=>r.installation===sample.installation)
    const packageFile=join(entry.path,'game','options.rpy')
    const packageText=await readFile(packageFile,'utf8')
    await writeFile(path,JSON.stringify({...file,rows:[sample,sample]}))
    await assert.rejects(call('desktop_link_evidence',{path}),/Native request failed/)
    await writeFile(path,JSON.stringify({...file,rows:[{...sample,creator:'Different Studio'}]}))
    const inconsistent=await call('desktop_link_evidence',{path})
    assert.equal(inconsistent.games,0)
    assert.equal(inconsistent.suggestions,1)
    await writeFile(path,original)
    const beforeChange=await call('desktop_link_evidence',{path})
    await writeFile(packageFile,packageText+'\n# changed after review\n')
    const stale=await call('desktop_link_evidence',{path})
    assert.equal(stale.held,1)
    await assert.rejects(call('desktop_link_evidence',{path,approval:beforeChange.approval}),/Native request failed/)
    await writeFile(packageFile,packageText)
    await confirm()
    // Restoring matching bytes does not restore the observed package stamp.
    // An ordinary rescan must restore readiness without dropping the decision.
    const beforeRescan=await review(call)
    assert.equal(thread(beforeRescan,3).copies,0)
    assert.equal(thread(beforeRescan,3).ready,false)
    await call('scan_root',{path:root})
    let view=await review(call)
    assert.equal(thread(view,3).copies,1)
    assert.equal(thread(view,3).ready,true)
    console.log('preview counts',view.counts)
    assert(view.known,'Account did not refresh')
    assert.equal(view.counts.total,35)
    assert.equal(view.counts.copies,35)
    assert.equal(view.counts.linked,1)
    assert.equal(view.counts.ready,30)
    assert.equal(view.counts.identify,3)
    assert.equal(thread(view,1).copies,2)
    assert.equal(thread(view,34).saveOnly,true)
    assert.equal(thread(view,34).ready,false)
    assert.equal(thread(view,0).accountRating,9)
    assert.equal(thread(view,0).rating,4)
    assert.equal(thread(view,0).status,'completed')
    assert.equal(thread(view,0).tracking,initial.results[0].outcome.saved.trackingId)
    const old=await preview(call,[thread(view,3)])
    await call('progress',{media:entry.media,state:'completed',played_version:'1.0',followed:false})
    assert.equal((await apply(call,old.rows)).counts.linked,0)
    assert.equal((await review(call)).counts.linked,1)
    const inventory=await read()
    assert.equal(inventory.complete,false)
    const duplicate=inventory.records.find(r=>r.externalId===id(1))
    assert.equal(duplicate.ambiguous,false)
    assert.equal(duplicate.version,undefined)
    assert.equal(inventory.records.find(r=>r.externalId===id(34)).saveOnly,true)
    const planned=await preview(call,view.rows.filter(row=>row.ready))
    assert.equal(planned.counts.ready,30)
    assert.equal(planned.counts.copies,31)
    assert.equal(planned.rows.filter(r=>r.pageState==='available').length,27)
    assert.equal(planned.rows.filter(r=>r.pageState==='missing').length,3)
    const first=planned.rows.slice(0,19)
    await writeFile(join(fault,'interrupt'),'drop committed response')
    await assert.rejects(apply(call,first).then(result=>{
        console.log('Unexpected import response',result.counts,result.rows[0]?.lastAttempt,result.rows[0]?.hold)
    }),/Native request failed/)
    await restartDesktop()
    view=await review(call)
    assert.equal(view.counts.linked,20)
    assert.equal(view.counts.ready,11)
    assert.equal(thread(view,3).status,'completed')
    const accountLibrary=await call('library')
    const represented=accountLibrary.media.filter(row=>row.accountEntity===thread(view,1).entity)
    // The library projects one account entry with both copies. Verify
    // each original install ID survives the interrupted-response recovery.
    assert.equal(represented.length,1)
    assert.equal(represented[0].accountTracked,true)
    const both=records.filter(r=>r.title===titles[1]).map(r=>r.installation).sort()
    assert.equal(both.length,2)
    assert.deepEqual([...represented[0].installations].sort(),both)
    assert.deepEqual(accountLibrary.entries.filter(r=>both.includes(r.id)).map(r=>r.id).sort(),both)
    const scored=thread(view,2)
    console.log('history readback',scored.status,scored.accountRating,scored.accountInstalled,scored.accountPlayed,scored.latest,scored.hold)
    assert.equal(scored.accountRating,8)
    assert.equal(scored.status,'playing')
    assert.equal(scored.accountInstalled,'1.5')
    assert.equal(scored.accountPlayed,'0.9')
    assert.equal(scored.latest,'2.2')
    assert.equal(scored.verified,true)
    assert.equal((await site.send(API+'/tracking/'+scored.tracking+'/history',browser.access_token)).events.length,1)
    const remaining=await preview(call,view.rows.filter(row=>row.ready))
    const next=await apply(call,remaining.rows)
    assert.equal(next.counts.linked,10)
    assert.equal(next.counts.deferred,1)
    assert(thread(next,30).lastAttempt)
    await restartDesktop()
    const interrupted=await review(call)
    assert.equal(interrupted.counts.unlinked,5)
    assert.equal(interrupted.counts.deferred,1)
    assert.equal(interrupted.counts.linked,30)
    await seed([30,31])
    assert.equal(interrupted.counts.ready,0)
    const retry=await preview(call,interrupted.rows.filter(row=>row.retryable))
    assert.equal(retry.counts.ready,1)
    assert.equal((await apply(call,retry.rows)).counts.linked,1)
    view=await review(call)
    assert.equal(view.counts.linked,31)
    assert.equal(view.counts.unlinked,4)
    assert.equal(view.counts.ready,0)
    assert.equal(view.counts.identify,3)
    const shared=await site.send(API+'/imports',other.desktop,payload([31]))
    const {searchChoices}=require('../src/linkGames.ts')
    const search=await call('catalog_search',{origin,query:titles[31]})
    const searched=searchChoices(search.results)
    assert.equal(searched.length,1)
    assert.equal(searched[0].id,id(31))
    assert.equal(searched[0].entity,shared.results[0].outcome.saved.mediaId)
    assert.equal(searched[0].creator,raw(31).developer)
    const changed=structuredClone(search.results)
    changed[0].sources[0].metadata.threadId=id(32)
    assert.deepEqual(searchChoices(changed),[])
    assert.deepEqual(searchChoices([{...search.results[0],workState:'details-under-review'}]),[])
    const unresolved=view.rows.filter(row=>row.identify)
    const candidates=await call('desktop_link_candidates',{media:unresolved.map(row=>row.media)})
    const candidate=candidates.matches.find(r=>r.id===id(31))
    assert.equal(candidate?.entity,shared.results[0].outcome.saved.mediaId)
    const pasted={installation:candidate.installation,evidence:candidate.evidence}
    const manual=await call('f95_review_thread',{...pasted,mode:'preview',reference:'https://f95zone.to/threads/example.'+id(31)+'/'})
    assert.equal(manual.thread.id,id(31))
    await call('f95_review_thread',{...pasted,mode:'confirm',reference:manual.thread.id,reviewToken:manual.reviewToken})
    view=await review(call)
    assert.equal(view.counts.ready,1)
    assert.equal(view.counts.identify,2)
    await writeFile(join(fault,'unavailable'),'fail account proof')
    const failed=await review(call)
    assert.equal(failed.known,false)
    assert.equal(failed.counts.unlinked,0)
    assert.equal(failed.counts.ready,0)
    assert.equal(failed.counts.unknown,35)
    await unlink(join(fault,'unavailable'))
    view=await review(call)
    const tracked=view.rows.filter(row=>row.linked)
    assert.equal(tracked.length,31)
    assert.equal(new Set(tracked.map(row=>row.tracking)).size,tracked.length)
    // The seeded Browser record keeps its previous visibility. Every new
    // Desktop enrollment uses the normal profile rules.
    assert.equal(thread(view,0).visibility,'private')
    assert.equal(tracked.filter(row=>row.visibility==='public').length,30)
    assert.equal(thread(view,0).accountRating,9)
    assert.equal(thread(view,0).status,'completed')
    assert.equal((await site.send(API+'/tracking/'+scored.tracking+'/history',browser.access_token)).events.length,1)
    console.log('Desktop verified',view.counts)
}
if(require.main===module) {
    withScenario(resolve(process.argv[2]),resolve(process.argv[3]),verify).catch(error=>{console.error(error);process.exitCode=1})
}
module.exports={withScenario,review,preview,apply,payload,id,titles}
