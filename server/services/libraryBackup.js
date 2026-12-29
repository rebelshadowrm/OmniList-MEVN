// Only stored account data is read here. No provider, downloader, browser session,
// device, account credentials, install path or executable participates in restore.
const {Types:{ObjectId}} = require('mongoose')
const {isDeepStrictEqual} = require('node:util')
const {transaction,accountSnapshot,listShape,editCollection,trackingValue,selected} = require('./companion')
const Catalog = require('./companionCatalog')
const Entity = require('../models/catalogEntity')
const Item = require('../models/mediaListItem')
const Source = require('../models/entitySource')
const {Observation} = require('../models/discovery')
const {Account,Receipt,Collection,PersonalDecision,ReadingObservation,ReadingRecovery,PrivateReading,GameHistory,GameSourceClaim} = require('../models/companion')
const {ApiError,identity} = require('../utils/companionInput')
const {canonicalEntityRef,catalogRef} = require('../utils/entityRef')
const {parseDiscovery,hash} = require('../utils/discoveryInput')
const {providerDetails,mergeDetails} = require('./privateGameCards')
const transfer = require('./privateTransfer')
const {seal,validate,summary,pick,personalKeys,discoveryFields,discoveryPersonal,storedIdentity} = require('../utils/libraryBackup')

const conflict = () => new ApiError(409,'restore_conflict','A work or account record has changed. No entries were overwritten.')
const workFields = ['id','kind','title','aliases','developer','externalRefs','provisional']
const occurrenceFields = ['sourceKey','eventKey','resumeUrl','resumeChapter','observedAt']
const versionFields = ['installedVersion','lastSavedVersion','lastPlayedVersion']

function portableDiscovery(row) {
    const personal = pick(row.personal,discoveryPersonal)
    if (personal.versions) personal.versions = pick(personal.versions,['owned','saved','played','latest'])
    const browserRecords = (row.provenance ?? []).filter(e=>e.importedFrom === 'omnilist.game-discovery')
        .map(e=>pick(e,['importedAt','record']))
    return {...pick(row,discoveryFields),personal,browserRecords}
}

// An enrolled game can appear in the library without a discovery. Carry the
// stored source facts as a *private* page in a portable file. Never create a
// source, mark a claim verified or change the exporting account here.
async function includeTrackedPages(discoveries,original,session) {
    const ids=original.filter(i=>i.mediaType==='GAME'&&i.catalogEntityId).map(i=>i.catalogEntityId)
    if(!ids.length)return
    const byKey=new Map(discoveries.map(d=>[d.key,d]))
    const sources=await Source.find({source:'F95',entityId:{$in:ids},lastSuccessAt:{$ne:null},
        'metadata.title':{$type:'string',$ne:''}}).select('metadata lastSuccessAt externalId entityId').sort('_id').session(session).lean()
    for(const source of sources){
        const id=source.externalId,key='F95:'+id
        const existing=byKey.get(key)
        if(existing&&(existing.decision==='rejected'||existing.entityId&&String(existing.entityId)!==String(source.entityId)||
            existing.rejectedEntities?.includes(String(source.entityId))))continue
        const capture=providerDetails(source)
        if(!capture.title)continue
        if(existing){
            existing.card={...existing.card,capture:mergeDetails(existing.card?.capture,capture)}
        }else{
            discoveries.push({key,title:capture.title,kind:'discovered',state:'discovered',provider:'F95',providerId:id,
                threadId:id,entityId:source.entityId,decision:'source',rejectedEntities:[],revision:0,personal:{},
                browserRecords:[],card:{capture}})
        }
    }
}

async function snapshot(context,readOnly,{includeCatalog=true}={}) {
    const {owner,session} = context
    const stored = readOnly ?? await accountSnapshot(context)
    const original = await Item.find({user:owner}).select('title mediaType createdAt updatedAt catalogEntityId +companion +privateExactResume').session(session).lean()
    const details = new Map(original.map(item=>[String(item._id),item]))
    const items = stored.tracking.map(({id,value})=>{
        const item = details.get(id)
        const exact = item.privateExactResume
        const exactResume = exact?.resume && {...pick(exact,['revision','resume','completedChapter','progress']),
            stale:Boolean(exact.stale || exact.mediaId !== value.media.id)}
        return {id,workId:value.media.id,title:item.title,catalogued:Boolean(item.catalogEntityId),
            createdAt:item.createdAt ?? null,updatedAt:item.updatedAt ?? null,personal:pick(value,personalKeys),
            ...(item.companion?.gameLinks && {gameLinks:item.companion.gameLinks}),
            ...(item.companion?.resumeSourceKey && {resumeSourceKey:item.companion.resumeSourceKey}),
            ...(exactResume && {exactResume})}
    })
    const collections = stored.collections.map(row=>pick(row.value,['name','mediaIds']))
    const read = (Model,query,fields) => Model.find(query).select(fields).sort('_id').session(session).lean()
    const active = {owner,trackingId:{$in:original.map(item=>item._id)}}
    const sources = (await read(ReadingRecovery,active,'-owner -_id -__v -enrichment -reviewBatchId -importTrackingRevision'))
        .map(row=>({...pick(row,['trackingId','sourceKey','capture','retained']),splitSource:Boolean(row.splitSource),
            sourceRevision:row.sourceRevision ?? 0,resolution:row.resolution ?? null}))
    const observations = (await read(ReadingObservation,{owner,sourceKey:{$in:sources.map(row=>row.sourceKey)}},occurrenceFields.join(' ')))
        .map(row=>pick(row,occurrenceFields))
    const history = (await read(GameHistory,active,'trackingId event')).map(row=>pick(row,['trackingId','event']))
    const claims = (await read(GameSourceClaim,active,'trackingId provider domain externalId'))
        .map(row=>({trackingId:row.trackingId,ref:pick(row,['provider','domain','externalId'])}))
    const discoveries = (await read(Observation,{user:owner},'+card -path -user')).map(portableDiscovery)
    if(includeCatalog)await includeTrackedPages(discoveries,original,session)
    const decisions = await read(PersonalDecision,{owner},'-_id record state target revision')
    const gameFilters = (await Account.findById(owner).select('+gameFilters').session(session).lean())?.gameFilters ?? []
    const readingLinks = await read(PrivateReading,{owner},'-_id entry revision capturedAt')
    // A decision can refer to a public game that the owner has never tracked.
    const works = stored.identities.map(work=>pick(work,workFields))
    const ids = new Set(works.map(work=>work.id))
    const more = new Set(discoveries.flatMap(row=>[row.entityId,...row.rejectedEntities])
        .filter(Boolean).map(String).filter(value=>!ids.has(value)))
    if (more.size) {
        const additional = await read(Entity,{_id:{$in:[...more]},provisionalOwner:null,mergedInto:null},'-snapshot')
        for (const media of (await Catalog.describeAll(additional,session)).values()) works.push(pick(media,workFields))
    }
    // Dates and ObjectIds must already have their wire representation when sealed.
    const document = seal(JSON.parse(JSON.stringify({works,items,collections,sources,observations,history,claims,discoveries,
        ...(readingLinks.length && {readingLinks}),...(gameFilters.length && {gameFilters}),...(decisions.length && {decisions})})),stored.exportedAt)
    try { validate(document) } catch {
        throw new ApiError(422,'unexportable_library','Some library fields could not be safely exported. No partial backup was created.')
    }
    return document
}

function backup(owner) {
    return transaction(owner,context=>snapshot(context))
}

// For an external, one-shot job with a read-only database role. No account
// fence, sync repair, token access, web server or provider is required.
async function storedBackup(owner,session) {
    if (!session?.inTransaction() || !await require('../models/user/user').exists({_id:owner}).session(session)) throw conflict()
    const items = await Item.find({user:owner}).select(selected).sort('_id').session(session).lean()
    const groups = await Collection.find({owner}).sort('_id').session(session).lean()
    const ids = items.map(item=>item.catalogEntityId ?? item.mediaIdentityId)
    if (ids.some(id=>!id)) throw conflict() // Legacy rows need a manual account sync first.
    const media = await Entity.find({mergedInto:null,$or:[{provisionalOwner:owner},
        {provisionalOwner:null,_id:{$in:[...ids,...groups.flatMap(group=>group.mediaIds)]}}]}).sort('_id').session(session).lean()
    const works = await Catalog.describeAll(media,session)
    const tracking = items.map((item,i)=>{
        const work = works.get(String(ids[i]))
        if (!work) throw conflict()
        return {id:String(item._id),value:trackingValue(item,work)}
    })
    const collections = groups.map(row=>({value:{name:row.name,mediaIds:row.mediaIds.map(String)}}))
    return snapshot({owner,session},{tracking,collections,identities:[...works.values()],exportedAt:new Date().toISOString()})
}

async function populated({owner,session}) {
    for (const [model,filter] of [[Item,{user:owner}],[Observation,{user:owner}],[Collection,{owner}],
        [Account,{_id:owner,'gameFilters.0':{$exists:true}}],[PersonalDecision,{owner}],[PrivateReading,{owner}],[ReadingRecovery,{owner}],[GameHistory,{owner}],[GameSourceClaim,{owner}],[ReadingObservation,{owner}],
        [Entity,{provisionalOwner:owner,mergedInto:null}]]) {
        if (await model.exists(filter).session(session)) return true
    }
    return false
}

// A file cannot assert that a public work exists or attach a new provider to it.
// Only bind to already present exact IDs. Missing works become private identities.
async function resolveWorks(context,library) {
    const {session,owner} = context
    const shared = await Entity.find({_id:{$in:library.works.filter(w=>!w.provisional).map(w=>w.id)},
        provisionalOwner:null,mergedInto:null}).session(session).lean()
    const known = await Catalog.describeAll(shared,session)
    const resolved = new Map()
    const taken = new Set()
    for (const work of library.works) {
        let media = known.get(work.id)
        const {externalRefs} = identity({externalRefs:work.externalRefs})
        if (!media && externalRefs.length && !work.provisional) {
            const matches = await Catalog.exact(owner,{externalRefs},session,true)
            if (matches.length > 1) throw conflict()
            if (matches.length) media = await Catalog.serialize(matches[0],session)
        }
        if (!media) continue
        const refs = new Set(media.externalRefs.map(ref=>catalogRef(ref).key))
        if (media.kind !== work.kind || taken.has(media.id) || externalRefs.some(ref=>!refs.has(ref.key)) ||
            (!externalRefs.length && work.title !== media.title)) throw conflict()
        resolved.set(work.id,media)
        taken.add(media.id)
    }
    return resolved
}

async function inspect(context,file,library) {
    const {owner,session} = context
    // The reserved slash cannot occur in a client-supplied idempotency key.
    const key = 'library-restore/' + file.checksum
    const receipt = await Receipt.findOne({owner,key}).session(session).lean()
    const result = {ownerId:String(owner),checksum:file.checksum,counts:summary(library),
        publicEntries:library.items.filter(item=>item.personal.visibility === 'public').length}
    if (receipt) return {result:{...receipt.response,state:'already-restored'}}
    if (await populated(context)) return {result:{...result,state:'conflict'}}
    const resolved = await resolveWorks(context,library)
    const sources = new Map((await Source.find({entityId:{$in:[...resolved.values()].map(media=>media.id)}})
        .select('entityId').session(session).lean()).map(row=>[String(row._id),String(row.entityId)]))
    const unboundVersions = library.items.reduce((sum,item)=>sum+versionFields.filter(field=>{
        const id = item.personal[field]?.sourceRecordId
        return id && (!sources.has(id) || sources.get(id) !== resolved.get(item.workId)?.id)
    }).length,0)
    return {result:{...result,state:'ready',privateWorks:library.works.length-resolved.size,unboundVersions},resolved,key,sources}
}

function preview(owner,file) {
    const library = validate(file)
    return transaction(owner,async context=>{
        const {result}=await inspect(context,file,library)
        if(result.state==='conflict'){
            try{
                const destination=await storedBackup(owner,context.session)
                result.additions=transfer.plan(library,destination.library)
            }catch(error){
                if(!['restore_conflict','unexportable_library'].includes(error.code))throw error
                result.needsBackup=true
            }
        }
        return result
    })
}

function copyPrivate(owner,file,keys){
    const library=validate(file)
    return transaction(owner,context=>transfer.copy(context,library,file.checksum,keys,async()=>
        (await storedBackup(owner,context.session)).library))
}

function toItem(owner,work,item) {
    const p = item.personal
    const companion = {...pick(p,['gamePart','following','monitoring','readingSources','completedChapter','resumeChapter']),
        ...(item.gameLinks && {gameLinks:item.gameLinks}),
        ...(item.resumeSourceKey && {resumeSourceKey:item.resumeSourceKey})}
    const row = {...listShape(work),_id:new ObjectId(),user:owner,title:item.title,mediaIdentityId:work.id,
        companionPrivate:work.provisional || p.visibility === 'private',
        ...(!work.provisional && item.catalogued && {catalogEntityId:work.id}),companion,
        status:p.status,rating:p.rating ?? -1,progress:p.progress ?? -1,progressUnit:p.progressUnit,
        ...(p.progressVolumes != null && {progressVolumes:p.progressVolumes}),
        progressTotal:p.progressTotal ?? -1,totalEpisodes:p.progressTotal ?? -1,
        notes:p.notes ?? '',personalTags:p.personalTags,playedVersion:p.lastPlayedVersion ?? undefined,
        savedVersion:p.lastSavedVersion ?? undefined,installedVersion:p.installedVersion ?? undefined,
        ...(item.createdAt && {createdAt:new Date(item.createdAt)}),
        ...(item.updatedAt && {updatedAt:new Date(item.updatedAt)})}
    if (item.exactResume) row.privateExactResume = {...item.exactResume,mediaId:work.id}
    return row
}

function toDiscovery(owner,row,works) {
    const {browserRecords,personal,entityId,rejectedEntities,...details} = row
    const provenance = browserRecords.map(({importedAt,record})=>{
        const [parsed] = parseDiscovery({format:'omnilist.game-discovery',version:1,exportedAt:importedAt,records:[record]})
        return {...parsed.evidence,importedAt:new Date(importedAt)}
    })
    const game = works.get(entityId)
    const observation = {...details,user:owner,personal,provenance,
        rejectedEntities:rejectedEntities.map(value=>works.get(value)?.id ?? value)}
    if (game && !game.provisional) observation.entityId = game.id
    else if (entityId && ['manual','source'].includes(observation.decision)) observation.decision = 'unresolved'
    return observation
}

async function apply(context,library,resolved,sources) {
    const {owner,session} = context
    for (const work of library.works) {
        if (resolved.has(work.id)) continue
        const input = storedIdentity({...pick(work,['kind','title','aliases','developer','externalRefs']),localKey:'restore:' + work.id})
        const media = await Catalog.importIdentity(owner,input,session)
        if (String(media.provisionalOwner) !== String(owner) || media.localKey !== input.localKey) throw conflict()
        resolved.set(work.id,await Catalog.serialize(media,session))
    }
    const insert = async (model,rows) => {
        if (rows.length) await model.insertMany(rows,{session,ordered:true,timestamps:false})
    }
    // A database record ID is local to a catalog. Preserve the version label,
    // channel, platform and provider IDs, but do not attest to a foreign source.
    const normalized = library.items.map(item=>{
        const personal = {...item.personal}
        const work = resolved.get(item.workId)
        for (const key of versionFields) {
            if (!personal[key]?.sourceRecordId) continue
            const {sourceRecordId,...value} = personal[key]
            if (sources.get(sourceRecordId) !== work.id) personal[key] = value
        }
        return {...item,personal}
    })
    const rows = normalized.map(item=>toItem(owner,resolved.get(item.workId),item))
    const byId = new Map(library.items.map((item,index)=>[item.id,rows[index]._id]))
    await insert(Item,rows)
    await insert(ReadingRecovery,library.sources.map(row=>({...row,owner,trackingId:byId.get(row.trackingId)})))
    if(library.gameFilters?.length)await Account.updateOne({_id:owner},
        {$set:{gameFilters:library.gameFilters},$inc:{gameFilterRevision:1}},{session})
    await insert(PersonalDecision,(library.decisions ?? []).map(row=>({...row,owner,key:row.record.key})))
    await insert(PrivateReading,(library.readingLinks ?? []).map(row=>({...row,owner,digest:hash(row.entry.url)})))
    await insert(ReadingObservation,library.observations.map(row=>({...row,owner})))
    await insert(GameHistory,library.history.map(({trackingId,event})=>({owner,trackingId:byId.get(trackingId),eventKey:event.eventKey,event})))
    await insert(GameSourceClaim,library.claims.map(({trackingId,ref})=>({owner,trackingId:byId.get(trackingId),...canonicalEntityRef(ref)})))
    await insert(Observation,library.discoveries.map(row=>toDiscovery(owner,row,resolved)))
    for (const row of library.collections) {
        await editCollection(context,{baseRevision:0,name:row.name,mediaIds:row.mediaIds.map(old=>resolved.get(old).id)})
    }
    // Rebuild the ordinary sync projection inside the same transaction and
    // read through the exporter before committing. Any discrepancy rolls back.
    // Compare imported fields against the file before projecting any newer
    // catalog data available on the destination (including legacy backups).
    const check = await snapshot(context,null,{includeCatalog:false})
    for (const [key,count] of Object.entries(summary(library))) {
        if ((check.library[key]?.length ?? 0) !== count && key !== 'works') throw conflict()
    }
    for (const name of ['sources','history','claims']) {
        const expected = library[name].map(row=>({...row,trackingId:String(byId.get(row.trackingId))}))
        if (!isDeepStrictEqual(check.library[name],expected)) throw conflict()
    }
    if (!isDeepStrictEqual(check.library.observations,library.observations) ||
        !isDeepStrictEqual(check.library.decisions ?? [],library.decisions ?? []) ||
        !isDeepStrictEqual(check.library.gameFilters ?? [],library.gameFilters ?? []) ||
        !isDeepStrictEqual(check.library.readingLinks ?? [],library.readingLinks ?? [])) throw conflict()
    const restoredCards = new Map(check.library.discoveries.map(row=>[row.key,row.card]))
    for(const row of library.discoveries)if(!isDeepStrictEqual(row.card,restoredCards.get(row.key)))throw conflict()
    const restored = new Map(check.library.items.map(row=>[row.id,row]))
    for (const item of normalized) {
        const stored = restored.get(String(byId.get(item.id)))
        if (!stored) throw conflict()
        const expected = {...item,id:String(byId.get(item.id)),workId:resolved.get(item.workId).id}
        if (resolved.get(item.workId).provisional) {
            expected.catalogued = false
            expected.personal = {...expected.personal,visibility:'private'}
        }
        if (item.createdAt === null) expected.createdAt = stored.createdAt
        if (!isDeepStrictEqual(stored,expected)) throw conflict()
    }
}

function restore(owner,file) {
    const library = validate(file)
    return transaction(owner,async context=>{
        const {result,resolved,key,sources} = await inspect(context,file,library)
        if (result.state === 'already-restored') return result
        if (result.state !== 'ready') throw conflict()
        await apply(context,library,resolved,sources)
        const response = {...result,state:'restored'}
        await Receipt.create([{owner,key,digest:file.checksum,response}],{session:context.session})
        return response
    })
}

module.exports = {backup,preview,restore,storedBackup,copyPrivate}
