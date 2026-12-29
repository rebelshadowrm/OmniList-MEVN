// A completed discovery fills the same public work that Desktop enrolled.
// All provider I/O is finished before the account transaction starts.
const {createHash} = require('node:crypto')
const Device = require('../models/companionDevice')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const Item = require('../models/mediaListItem')
const {Receipt, GameHistory, GameSourceClaim, Reference} = require('../models/companion')
const {sourceIdentity} = require('../utils/gameInput')
const {canonicalEntityRef} = require('../utils/entityRef')
const {ApiError} = require('../utils/companionInput')
const {snapshotPatch,cachedVndb,readGameEvidence} = require('./gameCatalog')
const {gamePageDetails,gamePagePatch,verifiedGameSource,syntheticGameTitle} = require('./gamePageDetails')
const {canSupplement} = require('./installedGameMatches')

const fields = ['title','developer','aliases','titleKeys','classifications','workState','overrides','vndbLookup']
const selectPrivate = '+workIntakeKey +vndbLookup +packageCover'
const text = value => typeof value === 'string' ? value.normalize('NFKC').toLowerCase().trim() : ''
const key = value => text(value).replace(/&/g,'and').replace(/[^\p{L}\p{N}]/gu,'')
const credit = value => key(text(value).replace(/\s+(games?|studio|productions?)$/i,''))
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const review = () => { throw new ApiError(409,'identity_review_required','Review this game and its existing sources before linking.') }
const changed = (message='This page or its sources changed. Review them before undoing the link.') => { throw new ApiError(409,'enrichment_changed',message) }
const state = row => Object.fromEntries(fields.filter(k=>row[k] !== undefined).map(k=>[k,row[k]]))
const shared = (page,trackingId) => ({_id:{$ne:trackingId},$or:[{catalogEntityId:page},{mediaIdentityId:page}]})
// Ignore harmless refresh bookkeeping, including cooldowns. Content, provider
// and record ownership must still match exactly before an undo can proceed.
const fingerprint = (page,sources) => digest([state(page),page.packageCover,
    sources.map(({_id,source,entityId,externalId,url,linkedBy,relation,metadata,imageSource}) => {
        const content = {...metadata}
        // A verified remote image can finish archiving after the page save.
        // Keep the stable upstream identity instead of the transient cache URL.
        if (imageSource) {
            delete content.image
            delete content.imageUnavailable
        }
        return {_id,source,entityId,externalId,url,linkedBy,relation,content,imageSource}
    })])

const authorize = (owner,device) => async session => {
    if (!device?.id) throw new ApiError(403,'invalid_session','An active Desktop is required')
    const result = await Device.updateOne({_id:device.id,owner,sessionVersion:device.sessionVersion,
        clientId:'omnilist-desktop',state:'active',expiresAt:{$gt:new Date()}},{$inc:{gameRefreshFence:1}},{session})
    if (!result.matchedCount) throw new ApiError(403,'invalid_session','An active Desktop is required')
}

const findSources = (id,session) => Source.find({entityId:id}).select('+imageSource +artworkRetryAt').sort({_id:1}).session(session).lean()

// Desktop 0.4.28 created a private work at revision 1. Publishing assigned
// the intake key and a default title at revision 2. Prove the older write,
// since a plain revision 2 could be an editor's deliberate override.
async function defaultTitle(owner,page,trackingId,session) {
    if (!page.overrides?.title) return false
    if (syntheticGameTitle(page)) return true
    if (page.identityRevision > 2 && page.overrides.title === page.title &&
        await Receipt.exists({owner,gameEnrichments:{$elemMatch:{trackingId,mediaId:String(page._id),
            restoredRevision:page.identityRevision,undone:true,defaultTitle:true}}}).session(session)) return true
    if (page.identityRevision !== 2 || page.overrides.title !== page.title ||
        !await Receipt.exists({owner,'response.results':{$elemMatch:{
            'outcome.saved.trackingId':trackingId,'outcome.saved.mediaId':String(page._id),
            'outcome.saved.mediaRevision':1,'outcome.saved.workState':'details-under-review',
            'outcome.saved.tracking.visibility':'private',
        }}}).session(session)) review()
    return true
}

// The public VNDB search and ID endpoints return the same full snapshot.
// Use the fresh, canonical search row when there is no separate ID cache.
// No client-supplied title can cause a provider lookup here.
async function currentVndbChoice(proof,ref) {
    if (!proof?.ownerChoice || proof.selectedVndb || ref.provider !== 'VNDB') return
    const page = await Entity.findOne({_id:proof.pageId,kind:'GAME',provisionalOwner:null,
        mergedInto:null,workState:'details-under-review'}).select('title').lean()
    if (!page?.title) return
    const matches = (await cachedVndb(page.title))?.results?.filter(r=>r.externalId===ref.externalId) ?? []
    const [row] = matches
    if (matches.length===1 && row.source==='VNDB' && row.url===sourceIdentity('VNDB',ref.externalId).url &&
        text(row.metadata?.title)===text(proof.title) && text(row.metadata?.developer)===text(proof.developer)) return row
}

// An explicit VNDB choice is tied to the current public search, not just
// a pasted ID. Confirm the title, edition, credit and enrollment again using
// server records. An expired result requires another comparison.
async function selectedVndb(page,ref,metadata,proof,intake,session,trackingId,owner) {
    if (!proof.ownerChoice || ref.provider !== 'VNDB' || proof.pageId !== String(page._id) ||
        intake(proof.localKey) !== page.workIntakeKey ||
        ['','na','unknown','uncredited','none','anonymous','default','developer','studio','defaultcompany'].includes(credit(metadata.developer)) ||
        text(metadata.developer) !== text(proof.developer) || text(metadata.title) !== text(proof.title)) return false
    if (page.developer && ![metadata.developer,...metadata.developer.split(',')]
        .some(name=>credit(page.developer) && credit(name)===credit(page.developer))) {
        // Unity company strings can differ from the credited studio. Only
        // an explicit ID on an untouched intake may replace a package credit.
        if (!proof.selectedVndb || !(page.identityRevision === 1 && !page.overrides?.title ||
            await defaultTitle(owner,page,trackingId,session))) return false
    }
    // An owner can identify an internal project name using the credited
    // record returned by the provider. Never fall back to title search here.
    if (proof.selectedVndb) {
        const row = await readGameEvidence('VNDB',ref.externalId,session)
        return proof.selectedVndb === ref.externalId && row?.externalId === ref.externalId &&
            row.source === 'VNDB' && row.url === sourceIdentity('VNDB',ref.externalId).url &&
            text(row.metadata?.title) === text(metadata.title) &&
            text(row.metadata?.developer) === text(metadata.developer) &&
            (row.metadata?.releaseDate ?? null) === (metadata.releaseDate ?? null)
    }
    if (key(page.title) !== key(metadata.title) || key(page.title).length < 3) return false
    const snapshot = await cachedVndb(page.title,1,session)
    const selected = snapshot?.results?.filter(v=>v.externalId===ref.externalId) ?? []
    return selected.length===1 && text(selected[0].metadata?.developer)===text(metadata.developer) &&
        text(selected[0].metadata?.title)===text(metadata.title) &&
        (selected[0].metadata?.releaseDate ?? null)===(metadata.releaseDate ?? null)
}

const projectQualifiers = new Set([
    'chapter','episode','part','season','book','volume','vol','week','act','remake','remaster','remastered',
    'redux','deluxe','extended','expanded','edition','definitive','collector','premium','prologue','epilogue',
    'demo','prequel','sequel','standalone','patch','beta','preview','alpha','special','complete','final',
    'version','build','trial','bonus','expansion','uncut','uncensored','one','two','three','four','five',
    'six','seven','eight','nine','ten','first','second','third','fourth','fifth','sixth','seventh','eighth','ninth','tenth',
])
const projectQualifier = word => /^[ivxlcdm]+$/.test(word) || projectQualifiers.has(word)

// Some Ren'Py packages declare the subtitle and use the complete
// possessive character name on the package. Require Desktop's fresh check
// of that exact package, its build initials and a unique original search.
// An arbitrary leading phrase or suffix match is not an alternate title.
function namedProject(page,metadata,proof,provider) {
    if (provider !== 'F95' || proof.projectAlias !== true || page.gameEngine !== "Ren'Py" ||
        page.aliases?.length || metadata.aliases?.length || metadata.engine != null && metadata.engine !== "Ren'Py" ||
        metadata.gameEngine != null && metadata.gameEngine !== "Ren'Py" ||
        proof.title !== metadata.title || proof.developer !== metadata.developer ||
        page.developer && page.developer !== metadata.developer ||
        !/^[A-Za-z]+(?: [A-Za-z]+)*$/.test(metadata.developer) || key(metadata.developer).length < 4 ||
        ['unknown','uncredited','none','anonymous','default','developer','studio','defaultcompany'].includes(credit(metadata.developer))) return false
    const match = /^([A-Z][a-z]{2,24}) ((?:[A-Z]')?[A-Z][a-z]{2,24})'s ([A-Z][A-Za-z]{2,31}(?: [A-Z][A-Za-z]{2,31}){1,3})$/.exec(metadata.title)
    if (!match || match[3] !== page.title || key(page.title).length < 8 || metadata.title.length < 19) return false
    const words = [match[1],match[2].replace("'",""),...match[3].split(' ')].map(w=>w.toLowerCase())
    return !['the','our','new'].includes(words[0]) && !words.some(word=>projectQualifier(word) ||
        /^(?:parts|episodes|game|games|project|developer|studio|default|test|untitled|unknown|launcher|renpy|update|plus|dlc)$/.test(word))
}

// A Unity product name can be the first word of the title. The enrolled
// engine and publisher must agree with Desktop's separate, complete package
// and listing check. A shared title prefix or a shortened studio name alone
// is never enough. Keep the normal credit/alias rules unchanged elsewhere.
function unityProject(page,metadata,proof,provider) {
    if (provider !== 'F95' || proof.projectAlias !== true || page.gameEngine !== 'Unity' ||
        page.aliases?.length || metadata.aliases?.length || metadata.engine != null && metadata.engine !== 'Unity' ||
        metadata.gameEngine != null && metadata.gameEngine !== 'Unity' ||
        proof.title !== metadata.title || proof.developer !== metadata.developer ||
        !/^[a-z]{6,40}$/i.test(page.title) || !/^[a-z]{6,40}(?: [a-z]{3,32}){2,5}$/i.test(metadata.title)) return false
    const parts = metadata.title.toLowerCase().split(' ')
    if (parts[0] !== page.title.toLowerCase() || parts.join('').length < 15 ||
        /^(?:thenewgame|newgame|gamename|project|untitled|godotengine|launcher|defaultcompany)$/.test(parts[0]) ||
        parts.some(projectQualifier)) return false
    const publisher = name => typeof name === 'string' && /^[a-z]+(?: [a-z]+)*$/i.test(name)
        ? name.replaceAll(' ','').toLowerCase() : ''
    const original = publisher(page.developer)
    return original.length >= 10 && original === publisher(metadata.developer) &&
        !['defaultcompany','unitytechnologies','unknowncompany','mycompanyname','uncredited'].includes(original)
}

function corroborated(page,metadata,proof,intake,provider) {
    if (!proof) return false
    const primary = key(metadata.title)
    const names = [page.title,...(page.aliases ?? []).map(a=>a.title)]
    const abbr = text(metadata.title).split(/\s+/u).map(w=>w[0]).join('')
    // For an engine product code, Desktop checked the full folder name,
    // matching launcher and two single-result searches. Verify both public
    // credits and the entire initialism again. Never strip arbitrary prefixes.
    const creditedCode = /^[A-Z]{4,10}$/.test(page.title) && text(page.title)===abbr &&
        /^[a-z]{6,}$/i.test(page.developer ?? '') && /^[\p{L}\s]+$/u.test(metadata.title) &&
        text(proof.title)===text(metadata.title) && text(proof.developer)===text(metadata.developer) &&
        text(metadata.developer)==='team'+text(page.developer)
    if (!primary || !key(page.title)) return false
    // An ID from a second, verified package check covers engine names and
    // translated titles. Its enrollment token and public credit must both match.
    if (proof.pageId !== String(page._id) || intake(proof.localKey) !== page.workIntakeKey ||
        primary !== key(proof.title) || !credit(proof.developer) || credit(proof.developer) !== credit(metadata.developer)) return false
    // The owner selected this exact credited listing on the enrolled installation.
    // Its original name can be a launcher, a localized title or an earlier release.
    if (proof.selectedThread !== undefined) {
        return provider === 'F95' && proof.selectedThread === metadata.threadId &&
            text(proof.title) === text(metadata.title) && text(proof.developer) === text(metadata.developer) &&
            !['unknown','uncredited','anonymous','defaultcompany'].includes(credit(metadata.developer))
    }
    if (unityProject(page,metadata,proof,provider) || namedProject(page,metadata,proof,provider)) return true
    if (page.developer && !creditedCode && credit(page.developer) !== credit(metadata.developer)) return false
    if (key(page.title) === primary) return true
    // Normalize explicit package build suffixes only. Removing a free number
    // here would make a sequel or a separately playable chapter look exact.
    const stripBuild = name => text(name)
        .replace(/(?:\bv(?:ersion)?\s*\d+(?:[.-]\d+){2,}|[-_](?:0(?:-\d+){2,}|\d+(?:\.\d+){2,}))(?:[-._](?:beta|pc|mac|win|linux))*$/g,'')
        .replace(/\bv(?:ersion)?\s*\d+(?:\.\d+)+[\da-z.-]*$/g,'').trim()
    const partial = stripBuild(page.title)
    if (key(partial) === primary) return true
    // Some package titles credit the studio in the name. Match the entire
    // literal title and credit against both sources before removing anything.
    const line = s => text(s).replace(/\s+/g,' ')
    if (line(page.title) === line(metadata.title) + ' by ' + line(metadata.developer) &&
        line(proof.title) === line(metadata.title) && line(proof.developer) === line(metadata.developer)) return true
    // Desktop verified an exact package title repeated in config.version,
    // its project name and a unique provider listing. Require literal
    // agreement again, keeping plain numbers and named editions distinct.
    if (proof.projectAlias === true && primary.length>=10 &&
        /^[a-z]+(?: [a-z]+)+$/.test(line(metadata.title)) &&
        /^(.+) \.\d{2,4}$/.exec(line(page.title))?.[1] === line(metadata.title) &&
        line(proof.title) === line(metadata.title) && line(proof.developer) === line(metadata.developer)) return true
    const markers = name => text(name).match(/\d+|\b(?:ii|iii|iv|epilogue|remake|remaster(?:ed)?|re-render|prologue|dlc)\b/g)?.join(':') ?? ''
    if (markers(partial) !== markers(metadata.title)) return false
    if (names.some(name=>key(name)===primary) || Array.isArray(metadata.aliases) &&
        metadata.aliases.some(name=>key(name?.title ?? name)===key(partial))) return true
    const short = key(partial)
    if (short.length>=8 && /^(?:a|an|the|my)\s+/i.test(metadata.title) &&
        key(metadata.title.replace(/^(?:a|an|the|my)\s+/i,''))===short) return true
    const initials = text(metadata.title).match(/[\p{L}\p{N}]+/gu)?.map(word=>word[0]).join('')
    if (initials?.length >= 3 && key(partial.replace(/[-_](?:a|alpha|b|beta)$/i,'')) === initials) return true
    // For a non-Latin config title, require the authenticated Desktop's
    // separate project-name check. No raw local hints or paths are accepted.
    return proof.projectAlias === true && /\p{L}/u.test(partial) && !/\p{Script=Latin}/u.test(partial)
        && /\p{Script=Latin}/u.test(metadata.title) && primary.length>=6
}

async function enrich(context,row,previous,preview,intake,fromPlanning=false) {
    const {owner,session} = context
    const {trackingId,installedMatch} = row
    const old = previous.value.media
    const [ref] = row.media.externalRefs
    if (old.kind !== 'GAME' || old.provisional || previous.value.visibility !== 'public' ||
        preview?.resolution !== 'identified' || !preview.result) review()
    const identity = sourceIdentity(ref.provider,ref.externalId)
    const probed = {...identity,metadata:preview.result.metadata,lastSuccessAt:new Date()}
    if (!verifiedGameSource(probed) || preview.result.externalId != null && preview.result.externalId !== ref.externalId) review()
    const saved = await Item.findOne({_id:trackingId,user:owner,catalogEntityId:old.id,companionPrivate:{$ne:true}})
        .select('+companion').session(session).lean()
    const proof = saved?.companion?.gameIntake
    if (!proof || await Item.exists(shared(old.id,trackingId)).session(session)) review()
    const filter = {_id:old.id,kind:'GAME',workIntakeKey:proof,provisionalOwner:null,mergedInto:null,
        identityRevision:old.revision}
    const page = await Entity.findOne(filter).select(selectPrivate).session(session).lean()
    if (!page || page.title !== old.title || page.overrides?.description || page.snapshot ||
        await Source.exists({source:ref.provider,externalId:ref.externalId}).session(session) ||
        await Reference.exists({key:ref.key}).session(session) ||
        await GameSourceClaim.exists({owner,key:ref.key,trackingId:{$ne:trackingId}}).session(session) ||
        await Receipt.exists({owner,gameEnrichments:{$elemMatch:{trackingId,provider:ref.provider,
            externalId:ref.externalId,undone:true}}}).session(session)) review()

    const previousSources = await findSources(page._id,session)
    let removeDefault = false
    if (row.addF95Source) {
        if (old.externalRefs?.length !== 1 || old.externalRefs[0].provider !== 'VNDB' ||
            old.externalRefs[0].externalId !== previousSources[0]?.externalId ||
            !await canSupplement(owner,page,probed,previousSources,session)) review()
    } else {
        // Pre-review clients sent only a provider ID. Keep these pages intact
        // until a current Desktop can supply installation or selection proof.
        if (!row.completeGamePage || old.workState !== 'details-under-review' ||
            old.externalRefs?.length || previousSources.length || page.metadataSnapshot?.attribution) review()
        if (fromPlanning) {
            // Only the server's unique, owner-scoped intake lookup can enter here.
            if (ref.provider!=='F95' || !key(page.developer) || key(page.developer)!==key(probed.metadata.developer) ||
                key(page.title)!==key(probed.metadata.title)) review()
        } else if (!installedMatch || !(installedMatch.ownerChoice
              ? await selectedVndb(page,ref,probed.metadata,installedMatch,intake,session,trackingId,owner)
              : corroborated(page,probed.metadata,installedMatch,intake,ref.provider))) review()
        removeDefault = await defaultTitle(owner,page,trackingId,session)
    }
    const [created] = await Source.create([{...identity,entityId:page._id,linkedBy:owner,
        ...snapshotPatch(preview.result,undefined,identity)}],{session})
    const sources = await findSources(page._id,session)
    // The package's Unity company name can be a shortened credit. For an
    // untouched enrollment the verified provider's credit is authoritative.
    // Preserve manual catalog edits and retain the original credit for undo.
    const defaultCredit = removeDefault || page.identityRevision === 1 && !page.overrides?.title
    const basis = defaultCredit ? {...page,overrides:{},developer:undefined} : page
    const patch = gamePagePatch(basis,sources,{addVn:ref.provider === 'VNDB'})
    if (removeDefault) patch.$unset = {'overrides.title':1}
    if (ref.provider === 'VNDB') {
        patch.$set ??= {}
        patch.$set.vndbLookup = {state:'verified'}
    } else if (['queued','waiting'].includes(page.vndbLookup?.state)) {
        patch.$set ??= {}
        patch.$set.vndbLookup = {state:'skipped'}
    }
    const entity = await Entity.findOneAndUpdate(filter,{...patch,$inc:{identityRevision:1}},
        {new:true,session,runValidators:true}).select(selectPrivate).lean()
    if (!entity) review()
    const claim = {owner,trackingId,key:ref.key}
    let claimId
    if (!await GameSourceClaim.exists(claim).session(session)) {
        const [added] = await GameSourceClaim.create([{...claim,provider:ref.provider,domain:ref.domain,
            externalId:ref.externalId}],{session})
        claimId = String(added._id)
    }
    const recovery = {trackingId,mediaId:old.id,provider:ref.provider,externalId:ref.externalId,
        title:entity.title,sourceId:String(created._id),...(claimId && {claimId}),before:state(page),
        revision:entity.identityRevision,after:fingerprint(entity,sources),defaultTitle:removeDefault}
    context.gameEnrichments ??= []
    context.gameEnrichments.push(recovery)
    // A verified identifier resolves identity even if the description is absent.
    return {entity,resolution:'identified',recovery}
}

// A user can play several parts of one game before its source is known.
// Compare explicit story positions, never release numbers or install times.
function partOrder(label) {
    const parts = [...(label ?? '').matchAll(/\b(week|chapter|season|episode|part|book|volume)\s+(\d+(?:\.\d+)?)/ig)]
    return parts.map(([,unit,n])=>[unit.toLowerCase(),Number(n)])
}
function laterPart(a,b) {
    const left = partOrder(a.companion?.gamePart), right = partOrder(b.companion?.gamePart)
    for (let i=0;i<Math.min(left.length,right.length);i++) {
        if (left[i][0] !== right[i][0]) break
        if (left[i][1] !== right[i][1]) return left[i][1] > right[i][1]
    }
    return (a.updatedAt ?? a.createdAt) > (b.updatedAt ?? b.createdAt)
}
function combineProgress(keep,prior) {
    const played = row => row.companion?.gamePart || row.playedVersion?.value ||
        row.progress > 0 || row.status && row.status !== 'planning'
    const [latest,other] = played(prior) && (!played(keep) || laterPart(prior,keep)) ? [prior,keep] : [keep,prior]
    const progress = latest.progress >= 0 ? latest : other
    const count = row => row.rating >= 0 ? row.companion?.ratingCount || 1 : 0
    const ratingCount = count(keep) + count(prior)
    const notes = [...new Set([keep.notes,prior.notes].filter(Boolean))].join('\n\n')
    const tags = [...new Set([...(keep.personalTags ?? []),...(prior.personalTags ?? [])])]
    if (notes.length>10000 || tags.length>200 || prior.privateExactResume ||
        prior.companion?.readingSources?.length || prior.progressVolumes != null) {
        throw new ApiError(409,'personal_reconciliation_required','Review personal fields before combining these parts.')
    }
    const patch = {
        status:latest.status === 'planning' && other.status !== 'planning' ? other.status : latest.status,
        gamePart: latest.companion?.gamePart || other.companion?.gamePart,
        following:Boolean(keep.companion?.following || prior.companion?.following),
        monitoring:keep.companion?.monitoring ?? prior.companion?.monitoring,
        notes, personalTags:tags,
    }
    if (progress.progress >= 0) Object.assign(patch,{progress:progress.progress,progressUnit:progress.progressUnit,
        progressTotal:progress.progressTotal ?? progress.totalEpisodes ?? -1})
    for (const [field,name] of [['playedVersion','lastPlayedVersion'],['savedVersion','lastSavedVersion'],['installedVersion','installedVersion']]) {
        const v = latest[field]?.value ? latest[field] : other[field]
        if (v?.value) patch[name] = v
    }
    if (ratingCount) patch.rating = ((keep.rating ?? 0)*count(keep)+(prior.rating ?? 0)*count(prior))/ratingCount
    return {patch,ratingCount}
}

// Only the two selected account entries may use these provider pages.
// A thread shared by several games is insufficient evidence on its own.
function providerTitle(title) {
    const match = /^([A-Z]{2,10})\s*\(([^()]+)\)$/.exec(title)
    if (match && match[2].split(/\s+/).map(word=>word[0]).join('').toUpperCase() === match[1]) return key(match[2])
    return key(title)
}

async function combineSources(context,old,page,target,source,canonicalPage,trackingId) {
    const {owner,session} = context
    const vndb = canonicalPage.combineVndb
    const identity = canonicalEntityRef({domain:'GAME',provider:'VNDB',externalId:vndb})
    const thread = canonicalEntityRef({domain:'GAME',provider:'F95',externalId:source.externalId})
    const sources = await Source.find({entityId:{$in:[page._id,target._id]}}).session(session).lean()
    const vn = sources.find(s=>String(s.entityId)===old.id && s.source==='VNDB' && s.externalId===vndb)
    if (sources.length!==2 || !verifiedGameSource(vn) || !canonicalPage.trackingId ||
        target.kind!=='GAME' || target.mergedInto || (page.adult??'unknown')!==(target.adult??'unknown') ||
        !credit(vn.metadata.developer) || credit(vn.metadata.developer)!==credit(source.metadata.developer) ||
        !providerTitle(source.metadata.title) || providerTitle(source.metadata.title)!==providerTitle(vn.metadata.title) ||
        await Item.exists(shared(target._id,canonicalPage.trackingId)).session(session) ||
        await Reference.exists({$or:[{mediaId:old.id,key:{$ne:identity.key}},
            {mediaId:target._id,key:{$ne:thread.key}}]}).session(session) ||
        await GameSourceClaim.exists({trackingId,$or:[{owner:{$ne:owner}},{key:{$ne:identity.key}}]}).session(session)) review()
    const moved = await Source.updateOne({_id:vn._id,entityId:page._id},{$set:{entityId:target._id}},{session,timestamps:false})
    if (moved.matchedCount!==1) review()
    await Reference.updateMany({mediaId:old.id,key:identity.key},{$set:{mediaId:target._id}},{session})
    await GameSourceClaim.updateMany({owner,trackingId,key:identity.key},{$set:{trackingId:canonicalPage.trackingId}},{session})
    const patch = gamePagePatch(target,[source,{...vn,entityId:target._id}],
        {extraAliases:[page.title,...(page.aliases??[])]})
    const updated = await Entity.findOneAndUpdate({_id:target._id,mergedInto:null},
        {...patch,$inc:{identityRevision:1}},{session,new:true,runValidators:true}).lean()
    if (!updated) review()
    Object.assign(target,updated)
}

async function reconcile(context,row,previous,tracking,{gameIntakeKey,selected,editTracking,redirectCollections,verifiedIntake}) {
    const {owner,session} = context
    const {trackingId,installedMatch,canonicalPage} = row
    const vn = canonicalPage.combineVndb
    const old = previous.value.media
    const {fenceSharedWork,byId,serialize} = require('./companionCatalog')
    const {untouched} = require('./installedGameCopies')
    const {hasPageActivity} = require('./gameDuplicates')
    const [ref] = row.media.externalRefs
    const identity = sourceIdentity('F95',ref.externalId)
    const source = await Source.findOne({source:'F95',externalId:identity.externalId}).session(session).lean()
    const target = source && await byId(null,source.entityId,session)
    if (!verifiedGameSource(source) || !target || target.provisionalOwner ||
        !['GAME','VN','AVN'].includes(target.kind) ||
        String(source.entityId) !== canonicalPage.mediaId || String(target._id) !== canonicalPage.mediaId ||
        text(source.metadata.title) !== text(installedMatch.title) ||
        credit(source.metadata.developer) !== credit(installedMatch.developer) ||
        old.id === canonicalPage.mediaId || old.kind !== 'GAME' || old.provisional ||
        (vn ? old.externalRefs?.length!==1 || old.externalRefs[0].provider!=='VNDB' || old.externalRefs[0].externalId!==vn
            : old.workState !== 'details-under-review' || old.externalRefs?.length) ||
        previous.value.visibility !== 'public' || installedMatch.pageId !== old.id) review()
    const intake = verifiedIntake ?? gameIntakeKey(owner,installedMatch.localKey)
    const oldFilter = {_id:old.id,kind:'GAME',provisionalOwner:null,mergedInto:null,
        identityRevision:vn && old.revision===0 ? {$in:[0,null]} : old.revision,
        ...(!vn && {workIntakeKey:intake,workState:'details-under-review'})}
    const page = await Entity.findOne(oldFilter).select(selectPrivate).session(session).lean()
    const prior = await Item.findOne({_id:trackingId,user:owner,catalogEntityId:old.id,mediaIdentityId:old.id,
        ...(!vn && {'companion.gameIntake':intake})}).select(selected+' +privateExactResume').session(session).lean()
    if (!page || !prior || page.overrides?.description ||
        page.overrides?.title && !await defaultTitle(owner,page,trackingId,session) ||
        page.snapshot || page.publication ||
        await Item.exists(shared(old.id,trackingId)).session(session) ||
        !vn && (await Source.exists({entityId:old.id}).session(session) ||
            await Reference.exists({$or:[{mediaId:old.id},{key:ref.key,mediaId:{$ne:target._id}}]}).session(session) ||
            await GameSourceClaim.exists({owner,trackingId,key:{$ne:ref.key}}).session(session)) ||
        await hasPageActivity(page._id,session)) review()

    const rows = await tracking.byMedia(canonicalPage.mediaId)
    const [destination] = rows
    if (rows.length > 1 || (destination && String(destination.resourceId)) !== canonicalPage.trackingId ||
        destination && (destination.sequence !== canonicalPage.trackingRevision || destination.value.visibility !== "public")) review()
    await fenceSharedWork(page._id,session)
    await fenceSharedWork(target._id,session)
    // Preserve prior public names, including a base game listed under a sequel.
    // The original page redirects to the established provider owner.
    if (vn) await combineSources(context,old,page,target,source,canonicalPage,trackingId)
    const names = gamePageDetails(target,[source],{extraAliases:[page.title,...(page.aliases ?? [])]})
    if (!vn && names.aliases.length > (target.aliases?.length ?? 0)) {
        const fields = {aliases:names.aliases,titleKeys:names.titleKeys}
        await Entity.updateOne({_id:target._id},{$set:fields,$inc:{identityRevision:1}},{session,runValidators:true})
        Object.assign(target,fields,{identityRevision:(target.identityRevision ?? 0)+1})
    }
    const media = await serialize(target,session)
    let retained = trackingId
    if (destination) {
        retained = canonicalPage.trackingId
        const keep = await Item.findOne({_id:retained,user:owner,catalogEntityId:target._id,mediaIdentityId:target._id})
            .select(selected).session(session).lean()
        const promote = prior.status === 'playing' && keep?.status === 'planning' && !keep.companion?.statusChosen
        if (!keep || !canonicalPage.combineParts && !untouched(prior,promote ? {...keep,status:'playing'} : keep)) {
            throw new ApiError(409,'personal_reconciliation_required',
                'Both entries have personal data. Review the two list entries before combining them.')
        }
        // Event keys are idempotent across retries. The transaction rejects
        // a collision without dropping either history.
        try {
            await GameHistory.updateMany({owner,trackingId},{$set:{trackingId:retained}},{session})
        } catch (error) {
            if (error.code !== 11000) throw error
            throw new ApiError(409,'personal_reconciliation_required','Both entries contain the same play-history key. Review their history before combining.')
        }
        await GameSourceClaim.deleteMany({owner,trackingId,key:ref.key},{session})
        if (canonicalPage.combineParts) {
            const {patch,ratingCount} = combineProgress(keep,prior)
            await editTracking(context,{baseRevision:destination.sequence,patch},destination,media,{publicTracking:true})
            if (ratingCount>1) await Item.updateOne({_id:keep._id,user:owner},
                {$set:{'companion.ratingCount':ratingCount}},{session})
        } else if (promote) await editTracking(context,{baseRevision:destination.sequence,patch:{status:'playing'}},
            destination,media,{publicTracking:true})
        context.retiredGames ??= []
        context.retiredGames.push({item:prior,retainedTrackingId:keep._id,retainedMediaId:target._id,
            originalRevision:old.revision,retiredAt:new Date()})
        if (!(await Item.deleteOne({_id:prior._id,user:owner,catalogEntityId:page._id},{session})).deletedCount) review()
    } else {
        await editTracking(context,row,previous,media,{publicTracking:true})
    }
    await redirectCollections(page._id,target._id,session)
    if (!(await Entity.updateOne(oldFilter,{$set:{mergedInto:target._id},$inc:{identityRevision:1}},{session})).matchedCount) review()
    return {entity:target,trackingId:retained}
}

async function recent(owner,before) {
    // Private recovery fields never leave this service. A receipt may cover
    // several independent pages. The user can undo one of them at a time.
    const receipts = await Receipt.find({owner,...(before && {_id:{$lt:before}}),
        gameEnrichments:{$elemMatch:{undone:{$ne:true}}}})
        .select('key gameEnrichments').sort({_id:-1}).limit(26).lean()
    return {revision:1,ownerId:String(owner),...(receipts.length>25 && {before:String(receipts[24]._id)}),
        entries:receipts.slice(0,25).flatMap(({key,gameEnrichments}) =>
        gameEnrichments.filter(entry=>!entry.undone).map(({trackingId,mediaId,title,provider,externalId,trackingRevision}) =>
            ({receipt:key,trackingId,mediaId,title,provider,externalId,trackingRevision})))}
}

async function undo(owner,device,key,request,{mutate,saveTrackingBinding,selected}) {
    return mutate(owner,key,request,'undo-installed-game-enrichment',async (context,tracking) => {
        const {session} = context
        const {trackingId,receipt,baseRevision} = request
        const original = await Receipt.findOne({owner,key:receipt}).select('+gameEnrichments').session(session).lean()
        const entry = original?.gameEnrichments?.find(r=>r.trackingId === trackingId)
        const current = await tracking.get(trackingId)
        if (!entry || entry.undone || entry.trackingRevision !== baseRevision) changed('No active receipt matches this change.')
        if (current?.sequence !== baseRevision || current.value.media.id !== entry.mediaId ||
            current.value.media.revision !== entry.revision) changed('The tracking entry changed. Sync and review the game.')
        const item = await Item.findOne({_id:trackingId,user:owner,catalogEntityId:entry.mediaId})
            .select(selected).session(session).lean()
        const proof = item?.companion?.gameIntake
        if (!proof || await Item.exists(shared(entry.mediaId,trackingId)).session(session)) changed('The page is shared or no longer attached to this enrollment.')
        const filter = {_id:entry.mediaId,kind:'GAME',workIntakeKey:proof,provisionalOwner:null,
            mergedInto:null,identityRevision:entry.revision}
        const entity = await Entity.findOne(filter).select(selectPrivate).session(session).lean()
        const sources = await findSources(entry.mediaId,session)
        if (!entity || fingerprint(entity,sources) !== entry.after) changed()
        const before = {...entry.before}
        // Undo must not put this work straight back in the resolver queue.
        if (entry.provider === 'VNDB' && ['queued','waiting'].includes(before.vndbLookup?.state)) {
            before.vndbLookup = {state:'review'}
        }
        const restored = {$set:before,$inc:{identityRevision:1}}
        const missing = fields.filter(k=>!Object.hasOwn(before,k))
        if (missing.length) restored.$unset = Object.fromEntries(missing.map(k=>[k,1]))
        const page = await Entity.findOneAndUpdate(filter,restored,{new:true,session,runValidators:true}).lean()
        if (!page) changed()
        // Only remove the records inserted by this exact operation. A
        // pre-existing source, list item, history event or claim is untouched.
        const removed = await Source.deleteOne({_id:entry.sourceId,linkedBy:owner,entityId:entry.mediaId,
            source:entry.provider,externalId:entry.externalId},{session})
        if (removed.deletedCount !== 1) changed('The added source changed.')
        if (entry.claimId) {
            const gone = await GameSourceClaim.deleteOne({_id:entry.claimId,owner,trackingId,
                provider:entry.provider,externalId:entry.externalId},{session})
            if (gone.deletedCount !== 1) changed('The saved source reference changed.')
        }
        entry.undone = true
        entry.restoredRevision = page.identityRevision
        await Receipt.updateOne({_id:original._id,owner},{$set:{gameEnrichments:original.gameEnrichments}},{session})
        const saved = await saveTrackingBinding(context,item,page)
        return [{revision:saved.trackingRevision,state:'restored',saved}]
    },authorize(owner,device))
}

module.exports = {reconcile,enrich,recent,undo,authorize,currentVndbChoice}
