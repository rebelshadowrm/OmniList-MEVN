const {sourceIdentity} = require('../utils/gameInput')

const clean = value => typeof value === 'string' ? value.trim() : ''
const key = value => clean(value).normalize('NFKC').toLowerCase().replace(/\s+/g,' ')
const placeholder = /^(?:F95 \d+|VNDB v\d+|unidentified game(?:\s.*)?)$/i
const emptyDescription = /^(?:---|unknown|untitled|n\/a)$/i
const gameKinds = ['GAME','VN','AVN']

// Older saved-work reviews stored their public synopsis in the work snapshot.
// Respect a subsequent explicit clear, and never use provisional/private data.
function reviewedDescription(game) {
    const value = game.overrides?.description ?? (
        !game.provisionalOwner && gameKinds.includes(game.kind) && game.identityRevision >= 2 &&
        game.workState === 'identified' ? game.snapshot?.description : '')
    const description = clean(value)
    return emptyDescription.test(description) ? '' : description
}

// Only the original, untouched Desktop intake wrote a default title into
// overrides. An admin can deliberately choose the same title as a provider.
function syntheticGameTitle(game) {
    return game.workState === 'details-under-review' && !!clean(game.workIntakeKey) &&
        game.identityRevision === 1 && !game.provisionalOwner && !!clean(game.title) &&
        game.overrides?.title === game.title && !clean(game.overrides.description)
}

// Last good snapshots remain usable through expiry and transient errors.
// A saved link, a candidate, or metadata for another thread is insufficient.
function verifiedGameSource(row) {
    const title = clean(row?.metadata?.title)
    if (!title || title.length > 500 || placeholder.test(title) || !row.lastSuccessAt ||
        !Number.isFinite(+new Date(row.lastSuccessAt)) || !['VNDB','F95','STEAM','IGDB'].includes(row.source)) return false
    let identity
    try { identity = sourceIdentity(row.source,row.externalId) } catch { return false }
    return identity.externalId === row.externalId && identity.url === row.url &&
        (row.source !== 'F95' || row.metadata.threadId === row.externalId && row.metadata.threadUrl === row.url)
}

function gamePageDetails(game, sources = [], {addVn = false, extraAliases = []} = {}) {
    const verified = sources.filter(row => verifiedGameSource(row) &&
        (!game._id || !row.entityId || String(row.entityId) === String(game._id)))
        .sort((a,b) => Number(b.source === 'F95') - Number(a.source === 'F95') ||
            a.externalId.localeCompare(b.externalId))
    function choose(field) {
        const manual = field === 'description' ? reviewedDescription(game) : clean(game.overrides?.[field])
        if (manual && !(field === 'title' && syntheticGameTitle(game))) {
            return {value:manual,sourceRecordId:null,manual:true}
        }
        const src = verified.find(row => {
            const value = clean(row.metadata[field])
            return value && !(field === 'description' && emptyDescription.test(value))
        })
        return {value:src ? clean(src.metadata[field]) : field === 'title' ? clean(game.title) : '',
            sourceRecordId:src?._id ? String(src._id) : null}
    }
    const provenance = {title:choose('title'),description:choose('description')}
    const title = provenance.title.value, description = provenance.description.value
    const missing = []
    if (!title || placeholder.test(title)) missing.push('title')
    if (!description) missing.push('description')
    const aliases = [...(game.aliases ?? [])]
    const names = new Set([key(title),...aliases.map(alias => key(alias?.title))])
    function remember(value) {
        const name = clean(typeof value === 'string' ? value : value?.title)
        if (!name || name.length > 500 || placeholder.test(name) || names.has(key(name))) return
        names.add(key(name))
        const language = clean(value?.language)
        aliases.push({title:name,...(language && {language})})
    }
    remember(game.title)
    extraAliases.forEach(remember)
    let developer = clean(game.developer)
    const classifications = [...(game.classifications ?? [])]
    for (const {source,metadata,previousTitles} of verified) {
        remember(metadata.title)
        if (Array.isArray(previousTitles)) previousTitles.forEach(remember)
        if (Array.isArray(metadata.aliases)) metadata.aliases.forEach(remember)
        const credit = clean(metadata.developer)
        if (!developer && credit.length <= 160) developer = credit
        // VN is the default at intake. A later administrator can remove it.
        if (addVn && source === 'VNDB' && !classifications.includes('VN')) classifications.push('VN')
    }
    const titleKeys = [...(game.titleKeys ?? [])]
    const existingKeys = new Set(titleKeys)
    for (const name of names) if (name && !existingKeys.has(name)) titleKeys.push(name)
    return {title,description,developer,aliases,titleKeys,classifications,provenance,missing,
        workState:missing.length ? 'details-under-review' : 'identified'}
}

// Patch only the catalog projection. Callers own the identity/revision guard,
// link transaction and any removal of an untouched synthetic override.
function gamePagePatch(game,sources = [],options) {
    const next = gamePageDetails(game,sources,options)
    const $set = {}, $addToSet = {}
    for (const field of ['title','developer','workState']) {
        if (next[field] && game[field] !== next[field]) $set[field] = next[field]
    }
    for (const field of ['aliases','titleKeys','classifications']) {
        const added = next[field].slice(game[field]?.length ?? 0)
        if (added.length) $addToSet[field] = {$each:added}
    }
    return {...(Object.keys($set).length && {$set}),...(Object.keys($addToSet).length && {$addToSet})}
}

// Bulk reads require the same outcome without shipping a full description for
// every library row. The compact text marker is for internal projections only.
const trimmed = path => ({$trim:{input:{$cond:[{$eq:[{$type:path},'string']},path,'']}}})
const present = path => ({$ne:[trimmed(path),'']})
const validTitle = path => ({$and:[present(path),{$not:[{$regexMatch:{input:trimmed(path),regex:placeholder}}]}]})
const validDescription = path => ({$and:[present(path),{$not:[{$regexMatch:{input:trimmed(path),regex:emptyDescription}}]}]})
function gameDescriptionProjection(path) {
    return {$cond:[validDescription(path),'1','']}
}

function reviewedDescriptionExpression(work) {
    const legacy = {$and:[{$not:[work+'.provisionalOwner']},{$in:[work+'.kind',gameKinds]},
        {$gte:[work+'.identityRevision',2]},{$eq:[work+'.workState','identified']}]}
    return {$ifNull:[work+'.overrides.description',{$cond:[legacy,work+'.snapshot.description','']}]}
}

// Project inside the EntitySource lookup. Use the indexed entityId join, so
// evidence for a different work cannot contribute to a page.
function gameEvidenceProjection(prefix = '$') {
    const id = trimmed(prefix+'externalId')
    const title = {$and:[
        {$eq:[{$type:prefix+'lastSuccessAt'},'date']},validTitle(prefix+'metadata.title'),
        {$lte:[{$strLenCP:trimmed(prefix+'metadata.title')},500]},{$eq:[prefix+'externalId',id]},{$lte:[{$strLenCP:id},500]},
        {$or:[
            {$and:[{$eq:[prefix+'source','VNDB']},{$regexMatch:{input:id,regex:/^v[1-9]\d*$/}},
                {$eq:[prefix+'url',{$concat:['https://vndb.org/',id]}]}]},
            {$and:[{$eq:[prefix+'source','IGDB']},{$regexMatch:{input:id,regex:/^[1-9]\d{0,9}$/}},
                {$lte:[{$convert:{input:id,to:'long',onError:null}},4294967295]},
                {$eq:[prefix+'url',{$concat:['https://api.igdb.com/v4/games/',id]}]}]},
            {$and:[{$eq:[prefix+'source','STEAM']},{$regexMatch:{input:id,regex:/^[1-9]\d{0,14}$/}},
                {$eq:[prefix+'url',{$concat:['https://store.steampowered.com/app/',id,'/']}]}]},
            {$and:[{$eq:[prefix+'source','F95']},{$regexMatch:{input:id,regex:/^[1-9]\d{0,14}$/}},
                {$eq:[prefix+'url',{$concat:['https://f95zone.to/threads/',id,'/']}]},
                {$eq:[prefix+'metadata.threadId',id]},{$eq:[prefix+'metadata.threadUrl',prefix+'url']}]},
        ]},
    ]}
    return {title,description:validDescription(prefix+'metadata.description')}
}

function manualGameTitle(work) {
    const manual = work+'.overrides.title'
    const initial = {$and:[{$eq:[work+'.workState','details-under-review']},present(work+'.workIntakeKey'),
        {$eq:[work+'.identityRevision',1]},{$not:[work+'.provisionalOwner']},{$eq:[manual,work+'.title']},
        {$not:[present(work+'.overrides.description')]}]}
    return {$and:[present(manual),{$not:[initial]}]}
}

// The source lookup sorts by provider and external ID. Choose the first
// verified title for each provider, applying the same priority as detail reads.
function gameTitleExpression(work = '$work', providers = '$providers') {
    const first = name => ({$first:{$filter:{input:providers,as:'row',cond:{$and:[
        {$eq:['$$row.provider',name]},'$$row.evidence.title',
    ]}}}})
    return {$cond:[manualGameTitle(work),trimmed(work+'.overrides.title'),
        {$let:{vars:{vn:first('VNDB'),thread:first('F95')},in:{$trim:{input:{
            $ifNull:['$$thread.title','$$vn.title',trimmed(work+'.title')],
        }}}}}]}
}

function gameWorkStateExpression(work = '$work', providers = '$providers') {
    const fromSource = {$anyElementTrue:[{$map:{input:providers,as:'row',in:{$and:[
        '$$row.evidence.title','$$row.evidence.description',
    ]}}}]}
    const title = {$cond:[manualGameTitle(work),validTitle(work+'.overrides.title'),
        {$or:[validTitle(work+'.title'),{$in:[true,providers+'.evidence.title']}]}]}
    return {$cond:[{$and:[title,{$or:[validDescription(reviewedDescriptionExpression(work)),fromSource]}]},
        'identified','details-under-review']}
}

module.exports = {gamePageDetails,gamePagePatch,verifiedGameSource,syntheticGameTitle,reviewedDescriptionExpression,
    gameDescriptionProjection,gameEvidenceProjection,gameTitleExpression,gameWorkStateExpression}
