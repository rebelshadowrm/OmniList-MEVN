const {createHash} = require('node:crypto')
const {Artwork} = require('../models/pageArchive')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')

const prefix = '/api/catalog/artwork/'
const own = /^\/api\/catalog\/artwork\/[0-9a-f]{64}$/
const approved = new Set(['s3.anilist.co','s4.anilist.co','image.tmdb.org','covers.openlibrary.org',
    'media.kitsu.io','media.kitsu.app','images.mangaupdates.com','cdn.mangaupdates.com','cdn.myanimelist.net','t.vndb.org','s2.vndb.org',
    'cdn.mangabaka.dev','img.itch.zone','preview.f95zone.to'])
const maxBytes = 4 * 1024 * 1024

function publicImage(value) {
    if (typeof value !== 'string' || value.length > 1024 || /[\u0000-\u0020\\]/.test(value)) return
    let url
    try { url = new URL(value) } catch { return }
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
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
    if (imageType(bytes)!==expected) throw Error('Unexpected artwork type')
    return {bytes,mime:expected}
}

async function storeImage(source,{game=false,refresh=false,signal=AbortSignal.timeout(4500)}={}) {
    const old = await Artwork.findOne({source}).sort({storedAt:-1}).select('_id general').lean()
    if (!refresh && old) {
        if (!game && !old.general) await Artwork.updateOne({_id:old._id},{$set:{general:true}})
        return prefix+old._id
    }
    try {
        const {bytes,mime} = await download(source,signal,game)
        const hash = createHash('sha256').update(bytes).digest('hex')
        const insert = {bytes,mime,source,storedAt:new Date()}
        // Build a companion-sized image at the same time as the provider
        // page. A decoder failure must not discard the archived original.
        if (game) {
            const jpeg=await require('./thumbnailImage').thumbnail(bytes).catch(()=>null)
            if (jpeg) insert.thumbnail=jpeg
        }
        await Artwork.updateOne({_id:hash},{$setOnInsert:insert,...(!game && {$set:{general:true}})},{upsert:true})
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
        const visible={adult:'non-adult',provisionalOwner:null,mergedInto:null}
        if (!await Entity.exists({...visible,_id:{$in:ids}})) {
            const work=await Entity.findOne({...visible,kind:'GAME',workState:'details-under-review',
                packageCover:prefix+row.id}).select('_id').lean()
            if (!work || await Source.exists({entityId:work._id,lastSuccessAt:{$ne:null}})) return res.sendStatus(404)
        }
    }
    res.set({'Content-Type':row.mime,'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'",
        'Cache-Control':row.general?'public, max-age=31536000, immutable':'private, no-store'}).send(Buffer.from(row.bytes))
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

async function gameArtwork(result,refresh=false) {
    const image = result.metadata?.image
    if (!image || own.test(image)) return result
    const source = publicImage(image)
    if (!source) return {...result,metadata:{...result.metadata,image:'',imageUnavailable:true}}
    const path = await storeImage(source,{game:true,refresh}).catch(()=>null)
    return {...result,metadata:{...result.metadata,image:path||source,imageUnavailable:!path},imageSource:source}
}
module.exports = {archiveArtwork,retainedArtwork,gameArtwork,serve,publicImage,own,prefix,imageType}
