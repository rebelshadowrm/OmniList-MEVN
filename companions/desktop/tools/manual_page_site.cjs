// Node 24 tools/manual_page_site.cjs <Website> <current CLI> <0.4.42 CLI> [explicit|automatic]
// Real signed loopback commands. Only the disconnected .42 search result is seeded.
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {createRequire}=require('node:module')
const {tmpdir}=require('node:os')
const {basename,dirname,join,resolve,sep}=require('node:path')
const {mkdir,readFile,readdir,realpath,rm,writeFile}=require('node:fs/promises')
const {DatabaseSync}=require('node:sqlite')
const {withDesktopSite,withLinkedDesktop}=require('./desktop_inventory_site.cjs')
const [website,current,previous,mode='explicit']=process.argv.slice(2)
assert(['explicit','automatic'].includes(mode))
assert(website && current && previous)
assert(Number(process.versions.node.split('.')[0])>=24)
const fromSite=createRequire(join(resolve(website),'package.json'))
const api='/api/companion/v1'
const game={title:'Copper Meadow',id:'95602',creator:'Cove Studio'}
const pasted={title:'Rain Harbor',id:'95603',creator:''}
const examples=[game,pasted]
const alternatives=[
    {id:'95601',title:game.title,creator:'First Studio'},
    {id:game.id,title:game.title,creator:game.creator}
]

async function prepare(call,root) {
    const files=new Map()
    for (const example of examples) {
        const stem=example.title.replaceAll(' ','')
        const location=example.location=join(root,stem+'-1.0-pc')
        await mkdir(join(location,'game'),{recursive:true})
        await mkdir(join(location,'renpy'))
        const options='define config.name = "'+example.title+'"\ndefine config.version = "1.0"\n'
        files.set(join(location,'game','options.rpy'),options)
        files.set(join(location,'renpy','bootstrap.py'),'# synthetic')
        files.set(join(location,stem+'.exe'),'MZ synthetic launcher '+stem)
        files.set(join(location,stem+'.py'),'renpy.bootstrap.bootstrap("synthetic")\n')
        files.set(join(location,'persistent'),'synthetic save file')
        const length=Buffer.alloc(8)
        length.writeBigUInt64LE(BigInt(Buffer.byteLength(options)))
        example.fingerprint=createHash('sha256').update(length).update(options).digest('hex')
    }
    for (const [file,contents] of files) await writeFile(file,contents)
    await call('desktop_adopt',{path:root,legacy:false,enroll:false,provisional:false})
    await call('scan_root',{path:root})
    const plan=await call('desktop_link_initial',{compare_catalog:true})
    if (plan.pages.length) await call('desktop_link_pages',{media:plan.pages})
    const rows=(await call('f95_discovery')).rows
    const library=(await call('library')).media
    assert.equal(rows.length,examples.length)
    assert.equal(library.length,examples.length)
    for (const example of examples) {
        const copy=example.copy=rows.find(row=>row.path.includes(basename(example.location)))
        assert.equal(copy.fileIdentity.title,example.title)
        const card=example.card=library.find(row=>row.id===copy.media)
        assert(card.accountTracked && card.accountNeedsDetails)
        assert(card.accountTracking && card.accountEntity)
    }
    return files
}

function oldSearch(home) {
    const db=new DatabaseSync(join(home,'library.sqlite3'))
    const catalogue=new DatabaseSync(join(home,'f95-catalogue.sqlite3'))
    try {
        for(const {copy,fingerprint} of examples) {
            const row=db.prepare("SELECT json_extract(details,'$.fingerprint') AS value FROM observation WHERE installation=?").get(copy.installation)
            assert.equal(row.value,fingerprint)
        }
        assert.equal(db.prepare('SELECT count(*) AS n FROM desktop_link_candidate').get().n,0)
        assert.equal(db.prepare('SELECT count(*) AS n FROM f95_confirmation').get().n,0)
        const decision={reason:'competing_threads',thread:null,candidates:alternatives,failure:null,
            queries:[{term:game.title,field:'search',pages:1,results:2,limited:false}]}
        db.prepare('INSERT INTO f95_lookup(installation,evidence,decision) VALUES(?,?,?)').run(
            game.copy.installation,game.copy.evidence,JSON.stringify(decision))
        // The server and native checks see the same two fresh, credited results.
        const seen=Math.floor(Date.now()/1000)
        catalogue.exec('CREATE TABLE listing(thread TEXT,title TEXT,label TEXT,metadata TEXT,seen INTEGER,PRIMARY KEY(thread,title));'+
            'CREATE TABLE receipt(lookup BLOB,ids TEXT,pages INTEGER,seen INTEGER)')
        for (const row of alternatives) {
            catalogue.prepare('INSERT INTO listing VALUES(?,?,?,?,?)').run(row.id,row.title,
                row.title.replaceAll(' ','').toLowerCase(),JSON.stringify({...row,version:'v1.0',prefixes:['7','13']}),seen)
        }
        const key=createHash('sha256').update('/sam/latest_alpha/latest_data.php:games:likes:15:search:'+game.title.toLowerCase()).digest()
        catalogue.prepare('INSERT INTO receipt VALUES(?,?,1,?)').run(key,JSON.stringify(alternatives.map(r=>r.id)),seen)
    } finally {
        catalogue.close()
        db.close()
    }
}

function checkProof(home) {
    const db=new DatabaseSync(join(home,'library.sqlite3'),{readOnly:true})
    try {
        const proofs=db.prepare('SELECT * FROM desktop_link_candidate').all()
        assert.equal(proofs.length,1,'Only a credited listing can supply page evidence')
        const [proof]=proofs
        assert.equal(proof.installation,game.copy.installation)
        assert.equal(proof.evidence,game.copy.evidence)
        assert.equal(proof.fingerprint,game.fingerprint)
        assert.equal(proof.approved,1)
        assert.equal(proof.reason,'manual_review')
        assert.deepEqual(JSON.parse(proof.thread),alternatives[1])
        for (const {copy,id,creator} of examples) {
            const row=db.prepare('SELECT thread FROM f95_confirmation WHERE installation=? AND evidence=?')
                .get(copy.installation,copy.evidence)
            assert.equal(JSON.parse(row.thread).id,id)
            assert.equal(JSON.parse(row.thread).creator,creator)
        }
    } finally { db.close() }
}

async function exercise(site,{call,sync,browser,scratch,restartDesktop},reopen) {
    const {rememberGameEvidence}=fromSite('./server/services/gameCatalog')
    const {sourceIdentity}=fromSite('./server/utils/gameInput')
    const Source=fromSite('./server/models/entitySource')
    const Entity=fromSite('./server/models/catalogEntity')
    const Item=fromSite('./server/models/mediaListItem')
    const tracking=async()=>(await site.send(api+'/sync',browser.access_token)).changes
        .filter(row=>row.type==='tracking' && !row.deleted)
    const page=(mode,params={})=>call('desktop_page_review',{mode,...params})
    const files=await prepare(call,join(scratch,'manual-fixtures'))
    const profiles=join(scratch,'desktop','profiles')
    const names=(await readdir(profiles)).filter(name=>/^[a-f0-9]{64}$/.test(name))
    assert.equal(names.length,1)
    const home=await realpath(join(profiles,names[0]))
    assert(home.startsWith((await realpath(scratch))+sep))
    oldSearch(home)
    await rememberGameEvidence('F95',alternatives.map(({id,title,creator})=>({
        externalId:id,metadata:{threadId:id,threadUrl:sourceIdentity('F95',id).url,
            title,developer:creator,description:'A synthetic archived description.',currentVersion:'1.0'}
    })))
    const original=await tracking()
    assert.equal(original.length,examples.length)
    for (const {card,title} of examples) {
        const row=original.find(row=>row.id===card.accountTracking)
        assert.equal(row.value.visibility,'public')
        assert.equal(row.value.media.id,card.accountEntity)
        assert.equal(row.value.media.title,title)
        assert.equal(row.value.media.workState,'details-under-review')
    }
    await restartDesktop(current)
    const discovery=(await call('f95_discovery')).rows
    const tied=discovery.find(r=>r.installation===game.copy.installation)
    assert.equal(tied.reason,'competing_threads')
    assert.deepEqual(tied.candidates,alternatives)
    assert.equal((await page('preview')).candidates.length,0)
    for (const {copy,id,title,creator} of examples) {
        const request={installation:copy.installation,evidence:copy.evidence,reference:id}
        const preview=await call('f95_review_thread',{...request,mode:'preview'})
        assert.equal(preview.fromSearch,Boolean(creator))
        assert.deepEqual(preview.thread,{id,title,creator})
        const confirmation={...request,reviewToken:preview.reviewToken,mode:'confirm'}
        await assert.rejects(call('f95_review_thread',{...confirmation,evidence:'stale'}))
        if (preview.reviewToken) {
            await assert.rejects(call('f95_review_thread',{...confirmation,reviewToken:'0'.repeat(64)}))
        }
        const result=await call('f95_review_thread',confirmation)
        assert.deepEqual(result,preview.thread)
    }
    checkProof(home)
    const offer=async()=>{
        const preview=await page('preview')
        assert.equal(preview.supported,true)
        assert.deepEqual(preview.candidates.map(r=>r.id),[game.id])
        const [entry]=preview.candidates
        assert.equal(entry.media,game.copy.media)
        assert.equal(entry.providerTitle,game.title)
        assert.equal(entry.developer,game.creator)
        assert.equal(entry.manual,true)
        assert(!entry.pending)
        assert.match(entry.approval,/^[a-f0-9]{64}$/)
        return {media:entry.media,approval:entry.approval}
    }
    const old=await offer()
    assert.deepEqual(await tracking(),original)
    const automatic=()=>call('desktop_link_pages',{media:examples.map(e=>e.copy.media)})
    if(mode==='explicit') {
        const held=await call('desktop_page_hold',{pages:[{media:game.copy.media,selected:true}]})
        assert.equal(held.held,1)
        assert.equal((await automatic()).promoted,0)
        assert.deepEqual(await tracking(),original)
    }
    const edit={rating:9,notes:'Keep my note',progress:37,status:'playing'}
    const prior=original.find(r=>r.id===game.card.accountTracking)
    await site.send(api+'/mutations',browser.access_token,
        {type:'tracking',id:prior.id,baseRevision:prior.revision,patch:edit})
    await sync()
    const edited=await tracking()
    const before=edited.find(r=>r.id===prior.id)
    assert(before.revision>prior.revision)
    await assert.rejects(page('apply',old))
    const fresh=await offer()
    assert.notEqual(fresh.approval,old.approval)
    await assert.rejects(page('apply',{...fresh,media:pasted.copy.media}))
    assert.deepEqual(await tracking(),edited)
    const planned=await call('desktop_link_initial',{compare_catalog:true})
    assert.deepEqual(planned.pages,mode==='explicit'?[]:[game.copy.media])
    assert.deepEqual(planned.picks,[])
    const outcome=mode==='explicit' ? await page('apply',fresh) :
        await call('desktop_link_pages',{media:planned.pages})
    assert.equal(outcome.promoted,1)
    await assert.rejects(page('apply',fresh))
    const verify=async promoted=>{
        const rows=await tracking()
        const desktop=(await call('library')).media
        assert.equal(rows.length,examples.length)
        assert.equal(desktop.length,examples.length)
        assert.equal(await Entity.countDocuments({kind:'GAME'}),examples.length)
        assert.equal(await Item.countDocuments({mediaType:'GAME'}),examples.length)
        assert.equal(await Source.countDocuments({source:'F95'}),promoted?1:0)
        for (const {card,copy,title,id} of examples) {
            const {accountEntity:media,accountTracking:trackingId}=card
            const tracked=rows.find(r=>r.id===trackingId)
            const local=desktop.find(d=>d.id===copy.media)
            const enriched=promoted && id===game.id
            assert.equal(local.accountTracking,trackingId)
            assert.equal(local.accountEntity,media)
            assert.deepEqual(local.accountProviders,enriched?['F95']:[])
            assert.equal(local.accountNeedsDetails,!enriched)
            assert.equal(tracked.value.media.id,media)
            assert.equal(tracked.value.media.title,title)
            assert.equal(tracked.value.visibility,'public')
            assert.equal(tracked.value.media.workState,enriched?'identified':'details-under-review')
            const refs=tracked.value.media.externalRefs.filter(ref=>ref.provider==='F95')
            assert.deepEqual(refs.map(ref=>ref.externalId),enriched?[game.id]:[])
            const entity=await Entity.findById(media)
            assert.equal(entity.mergedInto,undefined)
            if(id===pasted.id) assert.deepEqual(tracked,original.find(r=>r.id===trackingId))
            else {
                const item=await Item.findById(trackingId).select('+notes').lean()
                for (const [field,value] of Object.entries(edit)) assert.equal(item[field],value,field)
                assert.equal(String(item.catalogEntityId),media)
                if(enriched) {
                    const source=await Source.findOne({source:'F95',entityId:media})
                    assert.equal(source.externalId,game.id)
                    assert.equal(source.metadata.developer,game.creator)
                }
            }
        }
        assert(!/manual-fixtures|synthetic save file|linkFingerprint|options\.rpy/.test(JSON.stringify(rows)))
        checkProof(home)
        return rows.find(r=>r.id===prior.id).revision
    }
    const changed=await verify(true)
    assert(changed>before.revision)
    await reopen()
    await restartDesktop(current)
    assert.equal(await verify(true),changed)
    const history=await page('preview')
    assert.equal(history.candidates.length,0)
    assert.deepEqual(history.recent.map(r=>r.id),[game.id])
    const [row]=history.recent
    assert.equal(row.current,true)
    assert.equal((await page('undo',{receipt:row.receipt})).restored,true)
    await assert.rejects(page('undo',{receipt:row.receipt}))
    const restored=await verify(false)
    assert(restored>changed)
    await restartDesktop(current)
    assert.equal((await page('preview')).recent.length,0)
    assert.equal((await automatic()).promoted,0)
    assert.equal(await verify(false),restored)
    for(const [path,body] of files) assert.equal(await readFile(path,'utf8'),body)
    console.log(JSON.stringify({ok:true,mode,publicPlaceholders:2,selectedSecondOfTwo:true,manual:true,
        staleEditsHeld:true,pastedLocalOnly:true,promoted:1,restored:1,reopened:true,
        preserved:['tracking IDs','page IDs','rating','notes','progress','status','files','local confirmations']}))
}

async function run(site) {
    assert.match(site.uri,/^mongodb:\/\/127\.0\.0\.1:\d+\/omnilist_recovery_disposable/)
    const reopen=()=>site.restart(undefined,false,'http://127.0.0.1:1','blocked')
    await reopen()
    let disposable
    try {
        await withLinkedDesktop(site,previous,async session=>{
            const root=await realpath(session.scratch)
            assert.equal(dirname(root),await realpath(tmpdir()))
            assert.match(basename(root),/^omnilist-pilot-[\w-]{6}$/)
            disposable=root
            return exercise(site,session,reopen)
        })
    } finally {
        if(disposable) await rm(disposable,{recursive:true,force:true,maxRetries:3})
    }
}
withDesktopSite(website,run).catch(error=>{console.error(error);process.exitCode=1})
