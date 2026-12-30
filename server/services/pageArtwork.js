const {createHash} = require('node:crypto')
const {Artwork} = require('../models/pageArchive')
const {reserveArtwork} = require('./artworkBudget')
const store = require('./artworkStore')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const {verifiedGameSource} = require('./gamePageDetails')

const prefix = '/api/catalog/artwork/'
const own = /^\/api\/catalog\/artwork\/[0-9a-f]{64}$/
const approved = new Set(['s3.anilist.co','s4.anilist.co','image.tmdb.org','covers.openlibrary.org',
    'media.kitsu.io','media.kitsu.app','images.mangaupdates.com','cdn.mangaupdates.com','cdn.myanimelist.net','t.vndb.org','s2.vndb.org',
    'cdn.mangabaka.dev','img.itch.zone','preview.f95zone.to','shared.akamai.steamstatic.com','images.igdb.com'])
const maxBytes = 4 * 1024 * 1024

function publicImage(value) {
    if (typeof value !== 'string' || value.length > 1024 || /[\u0000-\u0020\\]/.test(value)) return
    let url
    try { url = new URL(value) } catch { return }
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
        !(url.hostname==='media.giphy.com' && /^\/media\/[a-zA-Z0-9]+\/giphy\.gif$/.test(url.pathname)) &&
        !approved.has(url.hostname) && !/^(?:attachments\d*|static|img)\.f95zone\.(?:to|com|ninja)$/.test(url.hostname)) return
    // Never persist a signed query, tracking information or a redirect target.
    return url.origin + url.pathname
}
function imageType(bytes) {
    if (bytes.length < 12) return
    if (bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) return 'image/png'
    if (bytes[0]===255 && bytes[1]===216 && bytes[2]===255) return 'image/jpeg'
    if (/^GIF8[79]a/.test(bytes.toString('ascii',0,6))) return 'image/gif'
    if (bytes.toString('ascii',0,4)==='RIFF' && bytes.toString('ascii',8,12)==='WEBP') return 'image/webp'
    if (['ftypavif','ftypavis'].includes(bytes.toString('ascii',4,12))) return 'image/avif'
}

async function download(source,signal,game) {
    const response = await fetch(source,{signal,credentials:'omit',redirect:'error',headers:{Accept:'image/*'}})
    const expected = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    // Some F95 attachments are animated banners. Store one bounded frame
    // when the animation does not fit in the normal page archive.
    const length=Number(response.headers.get('content-length'))
    const animated=game && expected==='image/gif' && (!length || length>maxBytes)
    if (response.status!==200 || (!animated && length>maxBytes) ||
        !/^image\/(?:png|jpeg|webp|gif|avif)$/.test(expected)) {
        await response.body?.cancel()
        throw Error('Invalid artwork response')
    }
    if (animated) {
        const frame=await require('./thumbnailImage').gifPreview(response.body,maxBytes)
        return {bytes:frame,mime:'image/jpeg'}
    }
    const chunks = []
    let size = 0
    for await (const chunk of response.body) {
        size += chunk.length
        if (size > maxBytes) throw Error('Artwork too large')
        chunks.push(chunk)
    }
    const bytes = Buffer.concat(chunks)
    const mime = imageType(bytes)
    if (mime!==expected) {
        // Some legacy AniList portraits are PNG files served as .jpg. Verify
        // the decoded raster before accepting an incorrect HTTP label.
        const raster = new Set(['image/jpeg','image/png','image/webp'])
        if (!raster.has(mime) || !raster.has(expected) ||
            !['s3.anilist.co','s4.anilist.co'].includes(new URL(source).hostname)) throw Error('Unexpected artwork type')
        const image = require('sharp')(bytes,{limitInputPixels:24000000,failOn:'warning'}).timeout({seconds:4})
        const meta = await image.metadata()
        if ('image/'+meta.format!==mime || meta.pages>1) throw Error('Unexpected artwork type')
        await image.resize(1,1).toBuffer()
    }
    return {bytes,mime}
}

// Large, still provider banners are often 4K captures. Preserve aspect
// ratio and transparency, and keep the original when conversion would grow it.
async function gameRendition(bytes,mime) {
    if (bytes.length<=130000||mime!=='image/avif') return {bytes,mime}
    const input=require('sharp')(bytes,{limitInputPixels:24000000}).timeout({seconds:4})
    const meta=await input.metadata()
    if (meta.pages>1) return {bytes,mime}
    const small=await input.rotate().resize({width:1440,height:1440,fit:'inside',withoutEnlargement:true})
        .webp({quality:84,effort:3}).toBuffer()
    if (small.length>bytes.length*0.88) return {bytes,mime}
    return {bytes:small,mime:'image/webp',originalSize:bytes.length,storedHash:createHash('sha256').update(small).digest('hex')}
}

// Keep the original URL identity, animation, resolution and pixel values.
async function pageRendition(bytes,mime) {
    if (mime!=='image/png' || bytes.length<6500 || bytes.includes('acTL')) return {bytes,mime}
    const sharp=require('sharp')
    const input=sharp(bytes,{limitInputPixels:24000000}).timeout({seconds:4})
    const meta=await input.metadata()
    if (meta.pages>1 || meta.depth!=='uchar' || meta.orientation>1 || meta.hasProfile) return {bytes,mime}
    const small=await input.webp({lossless:true,effort:3}).toBuffer()
    if (small.length>bytes.length*0.94) return {bytes,mime}
    return {bytes:small,mime:'image/webp',originalSize:bytes.length,storedHash:createHash('sha256').update(small).digest('hex')}
}

async function storeImage(source,{game=false,refresh=false,signal=AbortSignal.timeout(4500),checked=false}={}) {
    const old = checked ? null : await Artwork.findOne({source}).sort({storedAt:-1}).select('_id general').lean()
    if (!refresh && old) {
        if (!game && !old.general) await Artwork.updateOne({_id:old._id},{$set:{general:true}})
        return prefix+old._id
    }
    try {
        if (!await reserveArtwork()) return old && prefix+old._id
        const {bytes,mime} = await download(source,signal,game)
        const hash = createHash('sha256').update(bytes).digest('hex')
        const display = store.enabled() ? {bytes,mime} : await (game ? gameRendition : pageRendition)(bytes,mime).catch(()=>({bytes,mime}))
        const insert = {...display,source,storedAt:new Date()}
        // Build a companion-sized image at the same time as the provider
        // page. A decoder failure must not discard the archived original.
        if (game) {
            const jpeg=await require('./thumbnailImage').thumbnail(bytes).catch(()=>null)
            if (jpeg) insert.thumbnail=jpeg
        }
        if (!await reserveArtwork(store.enabled()?1:display.bytes.length+(insert.thumbnail?.length??0))) return old && prefix+old._id
        await Artwork.updateOne({_id:hash},{$setOnInsert:await store.prepare(insert),...(!game && {$set:{general:true}})},{upsert:true})
        return prefix+hash
    } catch {
        if (old) return prefix+old._id
    }
}

async function serve(req,res) {
    if (!/^[a-f0-9]{64}$/.test(req.params.hash)) return res.sendStatus(404)
    const row = await Artwork.findById(req.params.hash).select('+bytes').exec()
    if (!row) return res.sendStatus(404)
    if (!row.general) {
        // Respect the same cover-visibility boundary as the normal game page.
        const ids = await Source.distinct('entityId',{'metadata.image':prefix+row.id})
        // The explicit opt-in is carried on this image URL only. A hash
        // remains inaccessible without a current public entity reference.
        const visible={kind:{$in:['GAME','VN','AVN',null]},provisionalOwner:null,mergedInto:null,
            ...(req.query?.includeAdult !== 'true' && {adult:'non-adult'})}
        if (!await Entity.exists({...visible,_id:{$in:ids}})) {
            const works=await Entity.find({...visible,kind:'GAME',
                packageCover:prefix+row.id}).select('_id').lean()
            if (!works.length) return res.sendStatus(404)
            // Match pageCover even for incomplete snapshots and shared hashes.
            const sources = await Source.find({entityId:{$in:works.map(work=>work._id)}})
                .select('entityId source externalId url lastSuccessAt metadata.title metadata.threadId metadata.threadUrl').lean()
            const replaced = new Set(sources.filter(verifiedGameSource).map(source=>String(source.entityId)))
            if (works.every(work=>replaced.has(String(work._id)))) return res.sendStatus(404)
        }
    }
    const image=await store.display(row,req.query?.w).catch(()=>null)
    if (!image) return res.set('Retry-After','30').sendStatus(503)
    res.set({'Content-Type':image.mime,'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'",
        'Cache-Control':row.general?'public, max-age=31536000, immutable':'private, no-store'}).send(image.bytes)
}

// Traverse only display image slots, never links, descriptions or arbitrary URLs.
function slots(detail) {
    const out=[]
    const add=(obj,key)=>{ if (typeof obj?.[key]==='string' && obj[key]) out.push([obj,key]) }
    for (const key of ['large','extraLarge','medium']) add(detail.coverImage,key)
    add(detail,'bannerImage')
    for (const collection of [detail.staff,detail.characters,detail.studios]) {
        for (const edge of collection?.edges??[]) {
            for (const person of [edge.node,...(edge.voiceActors??[])]) {
                for (const key of ['large','medium']) add(person?.image,key)
            }
        }
    }
    return out
}

function retainedArtwork(detail,previous,latest) {
    const used = new Set(slots(detail).map(([obj,key])=>obj[key]))
    const records = new Map()
    for (const entry of [...(previous??[]),...latest]) {
        if (used.has(entry.path||entry.source)) records.set(entry.source,entry)
    }
    return [...records.values()]
}

async function archiveArtwork(detail,previous=[],refresh=false) {
    const fields = slots(detail)
    const required = new Set(fields.map(([obj,key])=>publicImage(obj[key])).filter(Boolean))
    const results = new Map(previous.filter(item=>item.path).map(item=>[item.source,item.path]))
    const pending = [...required].filter(url=>refresh || !results.get(url))
    const signal = AbortSignal.timeout(7000)
    // Largest visible images go first. Remaining work can resume from stored
    // URLs without a new catalog lookup even after a process restart.
    async function save() {
        while (pending.length && !signal.aborted) {
            const url = pending.shift()
            const path = await storeImage(url,{signal,refresh}).catch(()=>null)
            if (path) results.set(url,path)
        }
    }
    await Promise.all(Array.from({length:Math.min(4,pending.length)},save))
    for (const [obj,key] of fields) {
        if (own.test(obj[key])) continue
        const url = publicImage(obj[key])
        obj[key] = results.get(url) || url || ''
    }
    const used = new Set(fields.map(([obj,key])=>obj[key]))
    for (const [url,path] of results) if (used.has(path)) required.add(url)
    return [...required].map(source=>({source,path:results.get(source)??null}))
}

function withGameImage(result,source,path) {
    if (!source) return {...result,metadata:{...result.metadata,image:'',imageUnavailable:true}}
    return {...result,metadata:{...result.metadata,image:path||source,imageUnavailable:!path},imageSource:source}
}

async function gameArtwork(result,refresh=false) {
    const image = result.metadata?.image
    if (!image || own.test(image)) return result
    const source = publicImage(image)
    const path = source && await storeImage(source,{game:true,refresh}).catch(()=>null)
    return withGameImage(result,source,path)
}

// One import can have 100 retained provider snapshots. Read the archive once,
// then spend at most one normal image timeout on the entire uncached set.
// Keep sanitized URLs for the existing leased repair path, with no new jobs.
async function archiveGamePreviews(previews,{signal,timeoutMs=4500}={}) {
    const paths = new Map(), urls = new Set(), results = new Map(previews)
    const requests = []
    for (const [key,preview] of previews) {
        const image = preview.result?.metadata?.image
        if (!image || own.test(image)) continue
        const source = publicImage(image)
        if (source) urls.add(source)
        requests.push({key,preview,source})
    }
    if (urls.size && !signal?.aborted) {
        const controller = new AbortController()
        const budget = signal ? AbortSignal.any([controller.signal,signal]) : controller.signal
        const timer = setTimeout(()=>controller.abort(),timeoutMs)
        let stop
        const expired = new Promise(resolve=>{
            stop = resolve
            budget.addEventListener('abort',stop,{once:true})
        })
        async function load() {
            const cached = await Artwork.aggregate([
                {$match:{source:{$in:[...urls]}}},{$sort:{source:1,storedAt:-1}},
                {$group:{_id:'$source',hash:{$first:'$_id'}}},
            ])
            if (budget.aborted) return
            for (const {_id,hash} of cached) paths.set(_id,prefix+hash)
            const pending = [...urls].filter(url=>!paths.has(url)).slice(0,8)
            async function save() {
                while (pending.length && !budget.aborted) {
                    const url = pending.shift()
                    const path = await storeImage(url,{game:true,checked:true,signal:budget}).catch(()=>null)
                    if (path && !budget.aborted) paths.set(url,path)
                }
            }
            await Promise.all(Array.from({length:Math.min(2,pending.length)},save))
        }
        // Local decoding or storage can finish after cancellation. Snapshot
        // the result below so that a late completion cannot mutate a receipt.
        try { await Promise.race([load().catch(()=>{}),expired]) }
        finally {
            clearTimeout(timer)
            budget.removeEventListener('abort',stop)
        }
    }
    for (const {key,preview,source} of requests) {
        results.set(key,{...preview,result:withGameImage(preview.result,source,paths.get(source))})
    }
    return results
}
module.exports = {gameRendition,pageRendition,archiveArtwork,retainedArtwork,gameArtwork,archiveGamePreviews,serve,publicImage,own,prefix,imageType}
