const {id, key, choice, identity, revision, shape, tracking, invalid, gameKinds} = require('./companionInput')
const {publicAliases, publicText} = require('./readingTitle')

function version(value) {
    if (value === null) return null
    const body = shape(value, ['value','channel','platform'], 'installed version')
    return tracking({lastPlayedVersion:body}).lastPlayedVersion
}

function event(value) {
    const body = shape(value, ['eventKey','occurredAt','kind','version','progress'], 'game history event')
    const time = new Date(typeof body.occurredAt === 'string' ? body.occurredAt : NaN)
    if (!Number.isFinite(+time) || time.toISOString() !== body.occurredAt) invalid('game history timestamp')
    const progress = body.progress === undefined ? undefined : tracking({progress:body.progress}).progress
    return {eventKey:key(body.eventKey), occurredAt:time.toISOString(), kind:choice(body.kind,['played','saved','completed'],'history event kind'),
        ...(body.version !== undefined && {version:version(body.version)}), ...(progress !== undefined && {progress})}
}

function enrollmentRow(value) {
    const row = shape(value, ['media','trackingId','baseRevision','patch','history','returnLinks'], 'game enrollment row')
    const {allowPublicPlaceholder, allowPrivatePlaceholder, completeGamePage, addF95Source, installedMatch, canonicalPage, aliases, engine, ...valueMedia} = shape(row.media,
        ['id','kind','title','aliases','developer','engine','externalRefs','localKey','allowPublicPlaceholder','allowPrivatePlaceholder','completeGamePage','addF95Source','installedMatch','canonicalPage'], 'game identity')
    const media = identity(valueMedia)
    if (media.kind && !gameKinds.includes(media.kind)) invalid('game media kind')
    // A Desktop install key identifies its own intake, never a route to
    // silently repoint that enrollment at another catalog entity.
    if (/^desktop-install:/i.test(media.localKey ?? '') && (media.id || media.externalRefs?.length)) invalid('mixed installed game identities')
    if (media.title) media.title = publicText(media.title, 500)
    if (media.developer) media.developer = publicText(media.developer,160)
    if (engine !== undefined) {
        if (media.kind !== 'GAME' || media.externalRefs || allowPrivatePlaceholder || completeGamePage ||
            !(media.id && row.trackingId || allowPublicPlaceholder && /^desktop-install:[a-f0-9]{64}$/.test(media.localKey))) invalid('game engine')
        media.engine = choice(engine,["Ren'Py","Unity","RPG Maker","Godot","KiriKiri","Unreal","Electron"],'game engine')
    }
    if (aliases !== undefined) media.aliases = publicAliases(aliases, media.title).map(title => ({title, language:'und'}))
    if (allowPrivatePlaceholder !== undefined && allowPrivatePlaceholder !== true) invalid('private game page')
    if (allowPrivatePlaceholder) {
        const ref = media.externalRefs?.[0]
        const create = !row.trackingId && row.baseRevision === 0 && media.title &&
            /^desktop-install:[a-f0-9]{64}$/.test(media.localKey ?? '') && !media.externalRefs
        const promote = row.trackingId && row.baseRevision > 0 && !media.localKey && !media.title &&
            media.externalRefs?.length === 1 && ref.domain === 'GAME' && ['F95','VNDB'].includes(ref.provider)
        if (allowPublicPlaceholder !== undefined || media.kind !== 'GAME' || media.id || media.aliases || media.developer ||
            !create && !promote || promote && (Object.keys(row.patch ?? {}).length || row.history !== undefined)) invalid('private game page')
    }
    let canonical
    if (canonicalPage !== undefined) {
        const target = shape(canonicalPage,['mediaId','trackingId','trackingRevision','combineParts','combineVndb'],'canonical game page')
        if (completeGamePage !== true || media.externalRefs?.[0]?.provider !== 'F95' || !installedMatch ||
            (target.trackingId === undefined) !== (target.trackingRevision === undefined) ||
            target.trackingId && !target.trackingRevision) invalid('canonical game page')
        if (target.combineParts !== undefined && (target.combineParts !== true || !target.trackingId)) invalid('game parts')
        if (target.combineVndb !== undefined && (!target.combineParts ||
            typeof target.combineVndb !== 'string' || !/^v[1-9]\d{0,15}$/.test(target.combineVndb))) invalid('VNDB page')
        canonical = {mediaId:id(target.mediaId,'canonical page'),
            ...(target.combineParts && {combineParts:true}),
            ...(target.combineVndb && {combineVndb:target.combineVndb}),
            ...(target.trackingId && {trackingId:id(target.trackingId,'canonical tracking'),
                trackingRevision:revision(target.trackingRevision)})}
    }
    let proof
    if (installedMatch !== undefined) {
        const {pageId,localKey,title,developer,projectAlias,ownerChoice,selectedThread,selectedVndb} = shape(installedMatch,
            ['pageId','localKey','title','developer','projectAlias','ownerChoice','selectedThread','selectedVndb'],'installed match')
        const selected = media.externalRefs?.[0]?.provider === 'VNDB'
        if (selectedVndb !== undefined && (!selected || canonical || typeof selectedVndb !== 'string' ||
            selectedVndb !== media.externalRefs?.[0]?.externalId)) invalid('selected VNDB entry')
        if (selectedThread !== undefined && (selected || canonical || projectAlias !== undefined ||
            typeof selectedThread !== 'string' || selectedThread !== media.externalRefs?.[0]?.externalId)) invalid('selected F95 thread')
        if (selected ? ownerChoice !== true || projectAlias !== undefined : ownerChoice !== undefined) invalid('source selection')
        if (completeGamePage !== true || typeof localKey !== 'string' || !/^desktop-install:[a-f0-9]{64}$/.test(localKey) ||
            !selected && media.externalRefs?.[0]?.provider !== 'F95' || !title || !developer && !canonical) invalid('installed match')
        // The Desktop repeats the public provider credit, never package paths or install IDs.
        if (projectAlias !== undefined && projectAlias !== true) invalid('project alias')
        proof = {pageId:id(pageId,'game page'),localKey,title:publicText(title,500),developer:developer ? publicText(developer,160) : "",
            ...(projectAlias && {projectAlias:true}),...(selected && {ownerChoice:true}),...(selectedThread && {selectedThread}),
            ...(selectedVndb && {selectedVndb})}
    }
    if (completeGamePage !== undefined || addF95Source !== undefined) {
        const ref = media.externalRefs?.[0]
        const validIntent = addF95Source === undefined ? completeGamePage === true :
            addF95Source === true && completeGamePage === undefined && ref?.provider === 'F95' && engine === undefined
        if (!validIntent || !row.trackingId || !row.baseRevision || media.kind !== 'GAME' ||
            media.id || media.title || media.localKey || media.developer || media.aliases || allowPublicPlaceholder !== undefined ||
            allowPrivatePlaceholder !== undefined || media.externalRefs?.length !== 1 || ref.domain !== 'GAME' ||
            !['F95','VNDB'].includes(ref.provider) || Object.keys(row.patch ?? {}).length || row.history !== undefined) {
            invalid('complete game page')
        }
    }
    if (!media.id && !media.externalRefs?.length && !(media.localKey && (allowPublicPlaceholder || allowPrivatePlaceholder))) invalid('exact game identity or reviewed placeholder key')
    if (allowPublicPlaceholder !== undefined && typeof allowPublicPlaceholder !== 'boolean') invalid('public placeholder permission')
    if (allowPublicPlaceholder && (!media.kind || !media.title)) invalid('placeholder kind and title')
    const allowed = ['status','rating','progress','progressTotal','progressUnit','notes','following',
        'gamePart','installedVersion','lastPlayedVersion','lastSavedVersion','visibility']
    const {status, installedVersion, visibility, ...payload} = shape(row.patch, allowed, 'game tracking patch')
    const patch = tracking({...payload, ...(status !== undefined && status !== 'caught-up' && {status})})
    if (status === 'caught-up') patch.status = 'caught-up'
    if (patch.status === 'paused') patch.status = 'on-hold'
    if (patch.progressUnit && patch.progressUnit !== 'percent') invalid('game progress unit')
    if (patch.progress > 100 || patch.progressTotal > 100) invalid('game progress')
    if (installedVersion !== undefined) patch.installedVersion = version(installedVersion)
    if (visibility !== undefined) patch.visibility = choice(visibility,['public','private'],'visibility')
    if (allowPrivatePlaceholder && patch.visibility === 'public') invalid('private game visibility')
    if (row.history !== undefined && !Array.isArray(row.history)) invalid('game history')
    const history = (row.history ?? []).map(event)
    if (new Set(history.map(value => value.eventKey)).size !== history.length) invalid('distinct game history event keys')
    let returnLinks
    if (row.returnLinks!==undefined) {
        const ref=media.externalRefs?.[0]
        if (ref?.provider!=='F95'||media.externalRefs.length!==1||media.localKey||media.id||row.trackingId||
            row.baseRevision!==0||patch.status!=='planning'||allowPrivatePlaceholder) invalid('F95 list links')
        returnLinks=require('./privateLibraryInput').details({links:row.returnLinks},ref.externalId).links
    }
    return {media,...(returnLinks?.length&&{returnLinks}), allowPublicPlaceholder:allowPublicPlaceholder === true, patch, history, baseRevision:revision(row.baseRevision),
        ...(allowPrivatePlaceholder && {privatePage:true}),
        ...(completeGamePage && {completeGamePage:true}),
        ...(addF95Source && {addF95Source:true}),
        ...(proof && {installedMatch:proof}),
        ...(canonical && {canonicalPage:canonical}),
        ...(row.trackingId !== undefined && {trackingId:id(row.trackingId,'tracking ID')})}
}

module.exports = {enrollmentRow,event}
