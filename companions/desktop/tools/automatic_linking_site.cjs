// Exercise the production Pinia action, native commands and Website transaction together.
// The activity, approvals and folder paths below belong solely to the existing loopback fixture.
const {withDesktopSite,withLinkedDesktop}=require('./desktop_inventory_site.cjs')
const assert=require('node:assert/strict')
const {readFileSync}=require('node:fs')
const {mkdir,writeFile,rename}=require('node:fs/promises')
const {join}=require('node:path')
const {once}=require('node:events')
const {setTimeout:delay}=require('node:timers/promises')
const {createServer}=require('node:http')
const ts=require('typescript')
const {createPinia,setActivePinia}=require('pinia')
const website=process.argv[2],binary=process.argv[3]

function library(invoke){
    const source=readFileSync(join(__dirname,'../src/library.ts'),'utf8')
    const code=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText
    const out={}
    new Function('exports','require','localStorage',code)(out,name=>name==='@tauri-apps/api/core'?{invoke}:require(name),{getItem:()=>null,setItem:()=>{}})
    setActivePinia(createPinia())
    return out.useLibrary()
}

async function run(site) {
    const provider=createServer((req,res)=>{
        res.setHeader('Content-Type','application/json')
        const fast=req.url.match(/^\/fast\?ids=(9910[234])$/)
        if (fast) return res.end(JSON.stringify({[fast[1]]:1700000000}))
        const full=req.url.match(/^\/full\/(9910[234])\?ts=1700000000$/)
        if (full) return res.end(JSON.stringify({name:'Synthetic Installation '+full[1],version:'2.0',
            description:'Synthetic provider page.',status:'2'}))
        res.statusCode=404
        res.end('{}')
    }).listen(0,'127.0.0.1')
    await once(provider,'listening')
    try {
        await site.restart(undefined,false,'http://127.0.0.1:'+provider.address().port)
        await withLinkedDesktop(site,binary,async ({call,scratch,install,read,browser,restartDesktop})=>{
            const tracking=async()=>(await site.send('/api/companion/v1/sync',browser.access_token)).changes
                .filter(x=>x.type==='tracking'&&!x.deleted)
            const events=[]
            const db=library(async (command,args)=>{
                if(command==='f95_status')return {enabled:true,job:events.at(-1)==='f95_start'?
                    {state:'blocked',failure:'login_required',retryAt:0,completed:0}:null}
                if(command==='f95_start'){assert.equal(args.automatic,true);events.push(command);return}
                assert.equal(command,'library_action')
                const {op,...fields}=args.request
                events.push(op)
                return call(op,fields)
            })
            async function check(mode = true){
                db.setAccount({state:'connected',generation:'fixture',user:'local'})
                if(mode==='saved'){
                    events.push('desktop_watch')
                    const watched=await call('desktop_watch')
                    assert.ok(watched.roots.length)
                }
                await db.refresh()
                await db.linkInstalled(mode)
                assert.equal(db.syncFailed,false,db.linkHint)
                assert.equal(db.linking,false)
                assert.equal(db.syncing,false)
                return tracking()
            }
            // A fast restore can reach the next provider request before the
            // Website's cooldown expires. Resume it exactly as App.vue does.
            async function continueWhenAllowed(rows) {
                for (let i=0;i<3 && db.nextLinkCheck;i++) {
                    assert.equal(db.rescanOnRetry,false,db.linkHint)
                    assert(db.nextLinkCheck-Date.now() < 10000)
                    await delay(Math.max(1,db.nextLinkCheck-Date.now()))
                    await db.linkInstalled(db.rescanOnRetry,true,true)
                    rows=await tracking()
                }
                return rows
            }
            assert.equal((await check()).length,0)
            const first=await install('99102','1.2')
            const root=join(scratch,'games'),folder=join(root,'unfinished')
            await mkdir(join(folder,'game'),{recursive:true})
            await mkdir(join(folder,'renpy'))
            await writeFile(join(folder,'renpy','bootstrap.py'),'# fixture')
            await writeFile(join(folder,'UnidentifiedSample.exe'),'MZ-test data')
            await writeFile(join(folder,'game','options.rpy'),
                'define config.name = "Unidentified Sample"\ndefine config.version = "1.4"\ndefine config.save_directory = None\n')
            await call('desktop_adopt',{path:root,legacy:false,enroll:false,provisional:false})
            const fresh=await check()
            assert.equal(fresh.length,2,db.linkSummary)
            assert.equal(db.f95?.memberId,null)
            assert.equal(events.includes('f95_start'),false)
            assert.equal(db.needsF95SignIn,false) // unlinked and expired are different states
            assert.match(db.linkSummary,/1 identified page · 1 page needs details/)
            const owned=db.media.find(m=>m.id===first)
            assert.equal(owned.accountTracked,true)
            assert.deepEqual(owned.accountProviders,['F95'])
            const pending=db.media.find(m=>m.accountNeedsDetails)
            assert.equal(pending?.accountPrivatePage,false)
            const publicGame=await site.send('/api/catalog/games/'+pending.accountEntity,null)
            assert.equal(publicGame.workState,'details-under-review')
            assert.equal(publicGame.engine,"Ren'Py")
            assert.equal(publicGame.title.userPreferred,'Unidentified Sample')
            assert.equal(pending.accountTracked,true)
            assert.match(pending.accountTracking,/^[a-f0-9]{24}$/)
            assert.equal(fresh.every(row=>row.value.visibility==='public'),true)
            assert(!JSON.stringify(fresh).includes(scratch))
            assert.equal((await read()).records.length,1)
            const tracked=fresh.find(row=>row.id===owned.accountTracking)
            await site.send('/api/companion/v1/mutations',browser.access_token,
                {type:'tracking',id:tracked.id,baseRevision:tracked.revision,patch:{rating:9}})
            const extra=await install('99103')
            db.setAccount({state:'disconnected'})
            await restartDesktop()
            const start=events.length
            const partial=await continueWhenAllowed(await check('saved'))
            assert.deepEqual(events.slice(start).filter(op=>op==='desktop_watch'||op==='check_installed'||op.includes('scan')),['desktop_watch'])
            assert.equal(partial.length,3,db.linkSummary)
            assert.equal(partial.find(row=>row.id===tracked.id).value.rating,9)
            assert.equal(db.media.find(m=>m.id===extra).accountTracked,true)
            assert.equal(db.media.find(m=>m.id===pending.id).accountTracking,pending.accountTracking)
            const copy=(await call('f95_discovery')).rows.find(item=>item.media===pending.id)
            // The provider calls 99104 "Synthetic Installation 99104".
            // A bare number cannot replace the existing Unidentified Sample page.
            // The positive credited-listing transition is exercised by manual_page_site.
            const choice={installation:copy.installation,evidence:copy.evidence,reference:'99104'}
            const reference=await call('f95_review_thread',{...choice,mode:'preview'})
            assert.equal(reference.fromSearch,false)
            assert.equal(reference.canEnrich,false)
            await call('f95_review_thread',{...choice,mode:'confirm',reviewToken:reference.reviewToken})
            const upgraded=await continueWhenAllowed(await check())
            assert.equal(upgraded.length,3)
            const details=upgraded.find(row=>row.id===pending.accountTracking)
            assert.equal(details.value.media.provisional,false,db.linkSummary+' '+db.linkHint)
            assert.equal(details.value.media.id,pending.accountEntity)
            assert.equal(details.value.media.workState,'details-under-review')
            assert.equal(details.value.media.externalRefs.length,0)
            assert.equal(db.media.find(m=>m.id===pending.id).accountNeedsDetails,true)
            const held=await call('desktop_link_initial',{compare_catalog:true})
            assert.deepEqual(held.pages,[])
            assert.deepEqual(held.picks,[])
            const before=events.length
            assert.deepEqual(await check('saved'),upgraded)
            assert.equal(events.slice(before).filter(name=>name==='desktop_link_initial').length,1)
            assert(!events.slice(before).some(name=>['desktop_link_pages','desktop_link_apply','f95_start'].includes(name)))
            assert.equal((await read()).records.length,3)
            const later=db.media.find(m=>m.id===extra)
            assert.equal(later.accountStatus,'planning')
            const saves=join(scratch,'private-fixtures-99103','Synthetic-locally-installed','game','saves')
            await mkdir(saves,{recursive:true})
            await writeFile(join(saves,'2-1-LT1.save'),'synthetic progress')
            const afterPlay=await check('saved')
            const changed=afterPlay.find(row=>row.id===later.accountTracking)
            assert.equal(changed.value.media.id,later.accountEntity)
            assert.equal(changed.value.status,'playing',db.linkSummary+' '+db.linkHint)
            assert(!changed.value.playedVersion)
            assert.deepEqual(await check(),afterPlay)

            // Import the score stored in a LocalGen export, even for an old placeholder.
            // A local path, duplicate score, pending edit or old review must never force a rating.
            const path=join(scratch,'export.json')
            const score=(id,score)=>({path:join(scratch,'private-fixtures-'+id,'Synthetic-locally-installed'),score})
            const file=items=>writeFile(path,JSON.stringify({format:'omnilist.avn-local-import.v1',items}))
            const ratings=(...selected)=>call('desktop_rating_import',{path,selected})
            const input=[score('99102',75),score('99103',85),{path:folder,score:65},{path:join(scratch,'missing'),score:95}]
            await file([...input,score('99103',80)])
            const firstReview=await ratings()
            assert.equal(firstReview.duplicate,2)
            assert.equal(firstReview.rated,1)
            assert.equal(firstReview.unmatched,1)
            assert.equal(firstReview.rows.length,1)
            await file(input)
            await assert.rejects(ratings(firstReview.rows[0].review))
            const preview=await ratings()
            assert.equal(preview.rows.length,2)
            const picked=preview.rows.find(row=>row.media===extra)
            assert.equal(picked.rating,8.5)
            const unpicked=preview.rows.find(row=>row.media!==extra)
            assert.equal(unpicked.rating,6.5)
            await assert.rejects(ratings(picked.review,picked.review))
            assert.deepEqual(await tracking(),afterPlay)
            const result=await ratings(picked.review)
            assert.equal(result.saved,1,result.error)
            await assert.rejects(ratings(picked.review))
            const post=await tracking()
            assert.equal(post.length,3)
            assert.equal(post.find(row=>row.id===owned.accountTracking).value.rating,9)
            const imported=post.find(row=>row.id===later.accountTracking)
            assert.equal(imported.value.rating,8.5)
            assert.equal(imported.value.status,changed.value.status)
            assert.equal(post.find(row=>row.id===pending.accountTracking).value.rating ?? null,null)
            assert(!JSON.stringify(post).includes(scratch))
            assert.equal((await ratings()).rows.length,1)
            // A new folder created outside Desktop must be picked up in the
            // background, without asking the user to scan existing installs.
            const newGame=join(root,'shelf','added')
            await mkdir(join(newGame,'game'),{recursive:true})
            await mkdir(join(newGame,'renpy'))
            await writeFile(join(newGame,'renpy','bootstrap.py'),'# fixture')
            await writeFile(join(newGame,'FreshlyUnpacked.exe'),'MZ-test data')
            await writeFile(join(newGame,'game','options.rpy'),'define config.name = "Freshly Unpacked"\ndefine config.version = "2.7"\n')
            const restore=events.length
            const withNew=await check('saved')
            const startup=events.slice(restore)
            assert.equal(withNew.length,4,db.linkHint)
            assert.deepEqual(startup.filter(name=>name==='desktop_watch'||name.includes('scan')||name==='check_installed'),['desktop_watch'])
            assert.equal(startup.filter(name=>name==='desktop_link_initial').length,1)
            assert.deepEqual(await check('saved'),withNew)
            const freshGame=db.media.find(m=>m.title==='Freshly Unpacked')
            assert.ok(freshGame?.accountTracking)
            await rename(newGame,join(root,'moved'))
            await restartDesktop()
            const afterMove=await check('saved')
            assert.equal(afterMove.length,withNew.length,'a moved installation must not create a second page')
            assert.equal(db.media.find(m=>m.installed && m.title==='Freshly Unpacked')?.accountTracking,freshGame.accountTracking)
            assert.equal(afterMove.find(row=>row.id===tracked.id).value.rating,9)
            assert(!JSON.stringify(afterMove).includes('directoryKey') && !JSON.stringify(afterMove).includes('installStamp'))
            console.log('Saved paths restored, later save recognized, new folder added once, move kept the original page.')
            console.log('LocalGen scores retained decimals and protected rated / unselected, duplicate, stale and missing entries.')
            console.log('A save first observed on a later scan updates the verified game without adding history.')
            console.log(JSON.stringify({empty:0,initial:fresh.length,partial:partial.length,rating:9,unverifiedReferenceHeld:true,originalPage:true,
                duplicateWrites:0,inventory:3,summary:db.linkSummary}))
        })
        // Previous Beta also hid tracking for an already verified public
        // game. Upgrading it should only fix visibility, not relink the game.
        if (process.argv[4]) for (const enrolled of [true,false]) await withLinkedDesktop(site,process.argv[4],async ({call,install,restartDesktop,browser,scratch})=>{
            const media=await install('99102','1.2')
            if(enrolled) {
                const path=join(scratch,'private-fixtures-99102')
                await call('desktop_adopt',{path,legacy:false,enroll:true,provisional:false})
                await call('desktop_sync',{scan:false,enroll:true})
            } else {
                const plan=await call('desktop_link_initial')
                assert.equal(plan.picks.length,1)
                const prior=await call('desktop_link_apply',{picks:plan.picks})
                assert.equal(prior.counts.linked,1)
            }
            const history=async()=> (await site.send('/api/companion/v1/sync',browser.access_token)).changes
                .find(row=>row.type==='tracking'&&!row.deleted)
            const before=await history()
            assert.equal(before.value.visibility,'private')
            await site.send('/api/companion/v1/mutations',browser.access_token,
                {type:'tracking',id:before.id,baseRevision:before.revision,patch:{rating:8,status:'completed'}})
            await restartDesktop(binary)
            const repair=await call('desktop_link_initial')
            assert.equal(repair.linked,1)
            if(!enrolled) {
                // No persisted Desktop enrollment means a pre-existing private
                // Browser record cannot be ruled out. Leave the row alone.
                assert.deepEqual(repair.pages,[])
                assert.equal((await history()).value.visibility,'private')
                console.log('Unproven prior association left alone.')
                return
            }
            assert.deepEqual(repair.pages,[media])
            assert.equal(repair.needsDetails,0)
            const receipt=await call('desktop_link_pages',{media:repair.pages})
            assert.equal(receipt.corrected,1)
            const confirmed=await history()
            assert.equal(confirmed.value.visibility,'public')
            assert.equal(confirmed.id,before.id)
            assert.equal(confirmed.value.media.id,before.value.media.id)
            assert.equal(confirmed.value.rating,8)
            assert.equal(confirmed.value.status,'completed')
            assert.equal(confirmed.value.media.externalRefs[0].externalId,'99102')
            assert.deepEqual((await call('desktop_link_initial')).pages,[])
            console.log('Prior Beta verified F95 game keeps its page, status and rating. No duplicate correction.')
        })
    }finally{provider.close()}
}

async function switched(){
    let resume
    const pending=new Promise(resolve=>{resume=resolve})
    const seen=[]
    const store=library(async (cmd,{request})=>{
        seen.push(request.op)
        await pending
        if (request.op==='desktop_warm_covers') return {saved:1,more:true,threads:['99102'],pages:['first-page']}
        if (request.op==='desktop_f95_connection') return {ownerId:'first',revision:1,memberId:'123'}
        throw Error('unexpected operation')
    })
    store.setAccount({state:'connected',generation:'A',user:'first'})
    store.roots=['fixture']
    const start=store.linkInstalled()
    await store.linkInstalled()
    store.setAccount({state:'connected',generation:'B',user:'second'})
    resume()
    await start
    assert.deepEqual(seen,['desktop_warm_covers','desktop_f95_connection'])
    assert.deepEqual(store.coverUpdates,{})
    assert.equal(store.coversStarted,false)
    assert.equal(store.f95,null)
    assert.equal(store.linkSummary,'')
    assert.equal(store.nextLinkCheck,0)
    console.log('Account switch and concurrent login protected.')
}
module.exports={library}
if(require.main===module) switched().then(()=>withDesktopSite(website,run)).catch(error=>{console.error(error);process.exitCode=1})
