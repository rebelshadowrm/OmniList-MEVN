// A portable owner document, never a MongoDB dump. Unknown keys are a hard
// error, even when the file has a valid (non-authenticating) checksum.
const {createHash} = require('node:crypto')
const {ApiError,array,choice,gameKinds,id,identity,invalid,number,readingKinds,revision,shape,string,tracking} = require('./companionInput')
const {sourceIdOnly} = require('./gameInput')
const {event} = require('./gameEnrollmentInput')
const {inventoryRow} = require('./readingInventoryInput')
const {readingResume,checkedPattern} = require('./readingResumeInput')
const {observation,sourceKey,validateSeriesObservation} = require('./readingBatchInput')
const {parseDiscovery} = require('./discoveryInput')
const privateInput = require('./privateLibraryInput')

const format = 'omnilist.library-backup'
const version = 1
const maxBytes = 20_000_000
const parts = ['works','items','collections','sources','observations','history','claims','discoveries']
const sha = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const optionalParts = ['readingLinks','gameFilters','decisions']
const summary = library => Object.fromEntries([...parts,...optionalParts].filter(name=>library[name]).map(name=>[name,library[name].length]))
const pick = (object,keys) => Object.fromEntries(keys.filter(key=>object?.[key] !== undefined).map(key=>[key,object[key]]))
const bool = value => choice(value,[true,false],'flag')
const date = value => {
    const d = new Date(typeof value === 'string' ? value : NaN)
    if (!Number.isFinite(+d) || d.toISOString() !== value) invalid('date')
    return value
}
const distinct = (list,key) => {
    if (new Set(list.map(key)).size !== list.length) invalid('duplicate entry')
}
function guard(value,depth=0) {
    if (depth > 14) invalid('nesting')
    if (typeof value === 'string') {
        if (value.length > 10000 || /(?:^|[\s?&#])(?:access[_-]?token|token|authorization|refresh[_-]?token|cookie|password|session(?:id)?|signature|api[_-]?key|x-amz-signature)\s*[:=]|\bBearer\s+[a-z0-9_.-]{12,}|(?:^|[\s"'])\w:[\\/]|\bfile:\/\//i.test(value)) invalid('private credential or path')
        if (/^https?:\/\//i.test(value)) {
            const url = new URL(value)
            if (url.username || url.password || [...url.searchParams.keys()].some(key =>
                /^(?:token|session|cookie|password|access_token|api_key|signature|key|secret|auth)$/i.test(key))) invalid('link credentials')
        }
    } else if (value && typeof value === 'object') {
        for (const [key,field] of Object.entries(value)) {
            if (key.startsWith('$') || key.includes('.') || ['__proto__','prototype','constructor'].includes(key)) invalid('field')
            guard(field,depth+1)
        }
    }
}
const personalKeys = ['gamePart','progressVolumes','status','rating','progress','progressTotal','progressUnit','completedChapter','resumeChapter',
    'lastPlayedVersion','lastSavedVersion','following','monitoring','readingSources','visibility','notes','personalTags','installedVersion']
// The catalog can accumulate more aliases than a single 30-alias client
// mutation. Keep every stored synonym and use the same validation per alias.
function storedIdentity({aliases,...fields}) {
    const work = identity(fields)
    work.aliases = array(aliases,20000,entry=>identity({aliases:[entry]}).aliases[0],'stored aliases')
    return work
}
function validatePersonal(personal,required = false) {
    shape(personal,personalKeys,'personal fields')
    if (required && personalKeys.some(key=>key!=='gamePart' && key!=='lastSavedVersion' && key!=='progressVolumes' && !Object.hasOwn(personal,key))) invalid('missing personal field')
    const {installedVersion,lastPlayedVersion,lastSavedVersion,personalTags,visibility,status,...other} = personal
    if (status !== 'caught-up' && status !== undefined) tracking({status})
    tracking(other)
    if (visibility !== undefined) choice(visibility,['private','public'],'visibility')
    if (personalTags !== undefined) array(personalTags,200,value=>string(value,200,'tag'),'tags')
    for (const value of [installedVersion,lastPlayedVersion,lastSavedVersion]) {
        if (value == null) continue
        const {sourceRecordId,...fields} = shape(value,['sourceRecordId','value','channel','platform'],'version')
        if (sourceRecordId !== undefined) id(sourceRecordId)
        tracking({lastPlayedVersion:fields})
    }
}
function exact(value) {
    shape(value,['resume','revision','stale','completedChapter','progress'],'exact place')
    readingResume(value.resume)
    revision(value.revision)
    bool(value.stale)
    tracking({completedChapter:value.completedChapter,progress:value.progress})
}
function checkSource(row) {
    shape(row,['trackingId','sourceKey','sourceRevision','splitSource','resolution','capture','retained'],'source')
    sourceKey(row.sourceKey)
    revision(row.sourceRevision)
    bool(row.splitSource)
    choice(row.resolution,[null,'identified','ambiguous','incomplete','not-searched','no-match','authentication-required','retryable'],'resolution')
    const capture = shape(row.capture,['title','series','origin','pattern','observations','progress','chosenAt','resumeUrl','resumeChapter'],'reading capture')
    const {resumeUrl,resumeChapter,chosenAt,progress,...details} = capture
    inventoryRow({...details,sourceKey:row.sourceKey,series:capture.series ?? 'unstructured'})
    if (capture.pattern != null && !(capture.origin === 'https://www.viz.com' && capture.pattern === 'viz-shonen-jump')) {
        if (checkedPattern(capture.pattern) !== capture.pattern) invalid('reader pattern')
    }
    if (resumeUrl !== undefined) {
        const current = observation({resumeUrl,resumeChapter:resumeChapter ?? null,observedAt:progress?.observedAt ?? '2000-01-01T00:00:00.000Z'})
        if (capture.series && (capture.origin === 'https://mangak.io' || (capture.pattern && current.resumeChapter))) {
            validateSeriesObservation(current,capture)
        }
        if (new URL(resumeUrl).origin !== capture.origin ||
            !capture.observations.some(entry=>entry.url === resumeUrl && (entry.displayChapter ?? entry.chapter ?? null) === (resumeChapter ?? null))) invalid('resume link')
    }
    if (progress !== undefined) {
        const {observedAt,...fields} = shape(progress,['resumeChapter','completedChapter','observedAt'],'source progress')
        if (observedAt !== undefined) date(observedAt)
        tracking(fields)
    }
    if (chosenAt !== undefined) date(chosenAt)
    if (row.retained) {
        const {exactResume,aliases,legacy,...personal} = row.retained
        if (legacy !== undefined) bool(legacy)
        if (exactResume) readingResume(exactResume)
        if (aliases) array(aliases,100,alias=>string(alias,500,'alias'),'aliases')
        validatePersonal(personal)
    }
}
const discoveryFields = ['key','title','kind','state','origin','provider','providerId','threadId','entityId','decision',
    'rejectedEntities','reviewedAt','ownership','installation','createdAt','updatedAt','revision','card']
const discoveryPersonal = ['score','personalTier','notes','status','aliases','versions']
function checkDiscovery(row) {
    shape(row,[...discoveryFields,'personal','browserRecords'],'discovery')
    string(row.title,500,'title')
    if (row.origin !== undefined) choice(row.origin,['browser'],'origin')
    choice(row.kind,['discovered','installed'],'discovery kind')
    choice(row.state,['discovered','watchlist','ignored','installed'],'decision')
    choice(row.decision,['source','manual','unresolved','rejected'],'match')
    if (row.ownership !== undefined) choice(row.ownership,['unknown','owned','not_owned'],'ownership')
    if (row.installation !== undefined) choice(row.installation,['unknown','installed','not_installed'],'installation')
    if (row.entityId != null) id(row.entityId)
    array(row.rejectedEntities,1000,value=>id(value),'rejected matches')
    if (row.revision !== undefined) revision(row.revision)
    if (row.provider || row.providerId) {
        choice(row.provider,['F95','ITCHIO'],'provider')
        if (sourceIdOnly(row.provider,row.providerId).externalId !== row.providerId) invalid('provider ID')
    }
    if (row.threadId != null && (sourceIdOnly('F95',row.threadId).externalId !== row.threadId ||
        (row.provider && (row.provider !== 'F95' || row.threadId !== row.providerId)))) invalid('thread')
    if (row.provider === 'F95' && row.threadId !== row.providerId) invalid('missing thread')
    if (row.card !== undefined) {
        if (row.kind !== 'discovered' || row.provider !== 'F95') invalid('private game identity')
        privateInput.card(row.card, row.threadId)
    }
    if (row.kind === 'installed') {
        if (!/^local:[a-f0-9]{64}$/.test(row.key)) invalid('local observation')
    } else {
        const provider = row.provider ?? 'F95'
        const externalId = row.providerId ?? row.threadId
        if (!externalId || row.key !== provider + ':' + externalId) invalid('discovery key')
    }
    for (const field of ['createdAt','updatedAt','reviewedAt']) if (row[field] != null) date(row[field])
    const p = shape(row.personal,discoveryPersonal,'discovery preferences')
    if (p.score != null) number(p.score,100,'score')
    for (const key of ['personalTier','status']) if (p[key]) string(p[key],100,key)
    if (p.notes != null) tracking({notes:p.notes})
    if (p.aliases) array(p.aliases,100,value=>string(value,500,'alias'),'aliases')
    if (p.versions) {
        shape(p.versions,['owned','saved','played','latest'],'versions')
        for (const v of Object.values(p.versions)) if (v != null) string(v,160,'version')
    }
    array(row.browserRecords,5000,entry=>{
        shape(entry,['record','importedAt'],'browser occurrence')
        date(entry.importedAt)
        const rows=parseDiscovery({format:'omnilist.game-discovery',version:1,exportedAt:entry.importedAt,records:[entry.record]})
        if (rows.length !== 1 || rows[0].error || rows[0].key !== row.key) invalid('browser observation')
    },'browser provenance')
}
function checkLibrary(library) {
    shape(library,[...parts,...optionalParts],'library')
    if (library.decisions !== undefined) {
        const entries=array(library.decisions,20000,require('./personalReview').decision,'private decisions')
        distinct(entries,row=>row.record.key)
    }
    if (library.gameFilters !== undefined) {
        const parsed = array(library.gameFilters,30,privateInput.gameFilter,'saved game filters')
        distinct(parsed,row=>row.name)
        if(JSON.stringify(library.gameFilters)!==JSON.stringify(parsed))invalid('saved filter values')
    }
    if (library.readingLinks !== undefined) {
        array(library.readingLinks,20000,row=>{
            const {entry,capturedAt,revision:value}=shape(row,['entry','capturedAt','revision'],'private reading link')
            date(capturedAt)
            if (!revision(value)) invalid('private reading revision')
            privateInput.readingLink(entry)
        },'private reading links')
        distinct(library.readingLinks,row=>row.entry.url)
    }
    for (const name of parts) {
        const entries = library[name]
        if (!Array.isArray(entries) || entries.length > (['history','observations'].includes(name) ? 100000 : 20000)) invalid(name)
    }
    const works = new Map()
    for (const work of library.works) {
        const {provisional,...fields} = shape(work,['id','kind','title','aliases','developer','externalRefs','provisional'],'work')
        bool(provisional)
        const parsed = storedIdentity(fields)
        if (!parsed.id || !parsed.kind || !parsed.title || !parsed.externalRefs || works.has(work.id)) invalid('work identity')
        distinct(parsed.externalRefs,ref=>ref.key)
        works.set(work.id,work)
    }
    const items = new Map()
    for (const item of library.items) {
        shape(item,['id','workId','title','createdAt','updatedAt','personal','gameLinks','resumeSourceKey','exactResume','catalogued'],'entry')
        id(item.id)
        if (!works.has(item.workId) || items.has(item.id)) invalid('tracking identity')
        bool(item.catalogued)
        string(item.title,500,'list title')
        if (item.createdAt != null) date(item.createdAt)
        if (item.updatedAt != null) date(item.updatedAt)
        validatePersonal(item.personal,true)
        if (item.exactResume) exact(item.exactResume)
        if (item.gameLinks!==undefined) {
            const work=works.get(item.workId)
            if (!gameKinds.includes(work.kind)||!item.gameLinks||typeof item.gameLinks!=='object'||Array.isArray(item.gameLinks))
                invalid('game links')
            for (const [thread,links] of Object.entries(item.gameLinks)) {
                privateInput.externalId(thread)
                privateInput.details({links},thread)
            }
        }
        if (item.resumeSourceKey) sourceKey(item.resumeSourceKey)
        items.set(item.id,works.get(item.workId))
    }
    const sources = new Map()
    for (const row of library.sources) {
        if (!readingKinds.includes(items.get(row.trackingId)?.kind) || sources.has(row.sourceKey)) invalid('source association')
        checkSource(row)
        sources.set(row.sourceKey,row)
    }
    for (const item of library.items) {
        if (item.resumeSourceKey && sources.get(item.resumeSourceKey)?.trackingId !== item.id) invalid('selected source')
    }
    for (const row of library.observations) {
        const {sourceKey:key,eventKey,...fields} = shape(row,['sourceKey','eventKey','resumeUrl','resumeChapter','observedAt'],'observation')
        const source = sources.get(key)
        if (!source) invalid('orphan observation')
        const parsed = observation(fields)
        if (sha(parsed) !== eventKey) invalid('observation identity')
        validateSeriesObservation(parsed,source.capture)
    }
    distinct(library.observations,row=>row.sourceKey+row.eventKey)
    for (const row of library.history) {
        shape(row,['trackingId','event'],'history')
        if (!gameKinds.includes(items.get(row.trackingId)?.kind)) invalid('history entry')
        event(row.event)
    }
    distinct(library.history,row=>row.trackingId + ':' + row.event.eventKey)
    for (const row of library.claims) {
        shape(row,['trackingId','ref'],'claim')
        if (!gameKinds.includes(items.get(row.trackingId)?.kind) || row.ref.domain !== 'GAME' ||
            !['F95','STEAM','IGDB','ITCHIO','VNDB'].includes(row.ref.provider)) invalid('source claim')
        identity({externalRefs:[row.ref]})
    }
    distinct(library.claims,row=>[row.trackingId,row.ref.provider,row.ref.externalId].join(':'))
    for (const row of library.collections) {
        shape(row,['name','mediaIds'],'collection')
        string(row.name,200,'collection')
        array(row.mediaIds,20000,value=>{ if (!works.has(value)) invalid('collection member') },'members')
        distinct(row.mediaIds,value=>value)
    }
    for (const row of library.discoveries) checkDiscovery(row)
    distinct(library.discoveries,row=>row.key)
    return library
}

function seal(library,exportedAt = new Date().toISOString()) {
    const body = {format,version,exportedAt,library}
    return {...body,checksum:sha(body)}
}
function validate(file) {
    try {
        guard(file)
        shape(file,['format','version','exportedAt','library','checksum'],'file')
        if (file.format !== format || file.version !== version) invalid('format')
        date(file.exportedAt)
        if (Buffer.byteLength(JSON.stringify(file)) > maxBytes) invalid('size')
        if (seal(file.library,file.exportedAt).checksum !== file.checksum) invalid('checksum')
        return checkLibrary(file.library)
    } catch {
        throw new ApiError(400,'invalid_backup','This backup is damaged, unsupported, too large or contains unsafe fields.')
    }
}

module.exports = {seal,validate,summary,personalKeys,discoveryFields,discoveryPersonal,pick,maxBytes,storedIdentity}
