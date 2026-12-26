const express = require('express')
const {searchMovies, movieGenres, searchTv, tvGenres} = require('../../utils/tmdbProvider')
const {aniListGenres, searchAniListMedia} = require('../../utils/anilistProvider')
const {bookGenres, searchBooks} = require('../../utils/openLibraryProvider')
const authenticateToken = require('../../security/authenticateToken')
const Item = require('../../models/mediaListItem')
const {Page} = require('../../models/pageArchive')
const pages = require('../../services/pageArchive')
const {comics} = require('../../utils/readingTitle')
const {normalizeDomain} = require('../../utils/entityRef')
const Catalog = require('../../services/companionCatalog')
const {supported, websiteRef, websiteSnapshot, searchWebsiteSnapshots, workSnapshot} = require('../../services/savedWork')

const router = express.Router()

function domainFromRoute(value) {
    return normalizeDomain(value)
}

router.get('/:domain/search', async (req, res) => {
    try {
        const domain = domainFromRoute(req.params.domain)
        const term = typeof req.query.search === 'string' ? req.query.search.trim() : ''
        if (supported[domain] && req.query.discovery!=='1') {
            if (term.length>500) return res.status(400).json({message:'Search text is too long'})
            const local = await searchWebsiteSnapshots(domain,term,req.query)
            if (local.length) return res.json(local)
            if (req.query.genre || req.query.exclude || req.query.year || Number(req.query.page)>1) {
                if (await Page.exists({domain,savedAt:{$ne:null}})) return res.json([])
            }
        }

        if (domain === 'ANIME' || domain === 'MANGA') {
            const data = await searchAniListMedia(domain, {
                search: req.query.search,
                genres: `${req.query.genre ?? ''}`.split(',').filter(Boolean),
                excludedGenres: `${req.query.exclude ?? ''}`.split(',').filter(Boolean),
                sort: req.query.sort,
                page: Number(req.query.page) || 1,
                perPage: Number(req.query.limit) || 20,
            })
            return res.send(data)
        }

        if (domain === 'MOVIE') {
            return res.send(await searchMovies({
                search: req.query.search,
                page: req.query.page,
                genres: req.query.genre,
                excludedGenres: req.query.exclude,
                sort: req.query.sort,
                year: req.query.year,
            }))
        }

        if (domain === 'TV') {
            return res.send(await searchTv({
                search: req.query.search,
                page: req.query.page,
                genres: req.query.genre,
                excludedGenres: req.query.exclude,
                sort: req.query.sort,
                year: req.query.year,
                includeAnime: req.query.includeAnime === 'true',
            }))
        }

        if (domain === 'BOOK') {
            return res.send(await searchBooks({
                search: req.query.search,
                genres: `${req.query.genre ?? ''}`.split(',').filter(Boolean),
                excludedGenres: `${req.query.exclude ?? ''}`.split(',').filter(Boolean),
                sort: req.query.sort,
                page: Number(req.query.page) || 1,
                limit: Number(req.query.limit) || 20,
            }))
        }

        return res.status(400).send({message: `Unsupported catalog domain: ${domain}`})
    } catch (err) {
        return res.status(502).send({message: err.message})
    }
})

router.get('/:domain/genres', async (req, res) => {
    try {
        const domain = domainFromRoute(req.params.domain)

        if (domain === 'ANIME' || domain === 'MANGA') {
            return res.send(aniListGenres().map(name => ({name})))
        }

        if (domain==='MOVIE' || domain==='TV') {
            const genres=await Page.distinct('detail.genres',{domain})
            if (genres.length) return res.json(genres.filter(name=>typeof name==='string').sort().map(name=>({name})))
        }

        if (domain === 'MOVIE') {
            return res.send(await movieGenres())
        }

        if (domain === 'TV') {
            return res.send(await tvGenres())
        }

        if (domain === 'BOOK') {
            return res.send(bookGenres().map(name => ({name})))
        }

        return res.send([])
    } catch (err) {
        return res.status(502).send({message: err.message})
    }
})

router.get('/:domain/:externalId/updates', async (req, res) => {
    try {
        const domain = domainFromRoute(req.params.domain)

        res.send({
            domain,
            externalId: `${req.params.externalId}`,
            status: 'source_unavailable',
            latestVersion: null,
            installedVersion: req.query.installedVersion ?? null,
        })
    } catch (err) {
        res.status(502).send({message: err.message})
    }
})

router.get('/works/:id', async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.sendStatus(404)
    const media = await Catalog.byId(null, req.params.id, null)
    if (!media || (['GAME','VN','AVN'].includes(media.kind ?? 'GAME') && media.adult !== 'non-adult')) return res.sendStatus(404)
    const work = await Catalog.serialize(media, null)
    res.json({...work, workState:work.workState ?? 'identified', snapshot:await workSnapshot(media,work,{full:req.query.detail==='full'}),
        ...(String(media._id) !== req.params.id && {redirectedFrom:req.params.id})})
})

router.get('/artwork/:hash',require('../../services/pageArtwork').serve)

const mediaDomain = kind => comics.includes(kind) ? 'MANGA' : kind

async function refreshWork(req,res) {
    const id=req.params.id ?? req.params.externalId
    if (!/^[a-f0-9]{24}$/i.test(id) || !await Item.exists({user:req.user.user._id,
        $or:[{catalogEntityId:id},{mediaIdentityId:id}]})) return res.sendStatus(404)
    const media=await Catalog.byId(null,id,null)
    if (!media || String(media._id)!==id || ['GAME','VN','AVN'].includes(media.kind??'GAME')) return res.sendStatus(404)
    if (req.params.domain && domainFromRoute(req.params.domain)!==mediaDomain(media.kind)) return res.sendStatus(404)
    try {
        const snapshot=await workSnapshot(media,await Catalog.serialize(media,null),{refresh:true})
        if (!snapshot.archive) return res.sendStatus(409)
        res.json(req.params.domain ? snapshot : {id,snapshot})
    } catch (error) {
        res.status(error.status??502).json({code:error.code,message:'Saved details are still available.'})
    }
}

router.post('/works/:id/refresh',authenticateToken,refreshWork)

router.post('/:domain/:externalId/refresh',authenticateToken,async (req,res)=>{
    if (/^[a-f0-9]{24}$/i.test(req.params.externalId)) return refreshWork(req,res)
    try {
        const domain=domainFromRoute(req.params.domain)
        const ref=websiteRef(domain,supported[domain],req.params.externalId)
        const saved=await websiteSnapshot(ref)
        if (!saved || !await Item.exists({user:req.user.user._id,
            $or:[{catalogEntityId:saved.workId},{mediaIdentityId:saved.workId}]})) return res.sendStatus(404)
        res.json(await websiteSnapshot(ref,{refresh:true}))
    } catch (error) {
        res.status(error.status??502).json({code:error.code,message:error.message})
    }
})

router.get('/:domain/:externalId', async (req,res)=>{
    try {
        const domain=domainFromRoute(req.params.domain)
        if (!supported[domain]) return res.status(400).json({message:'Unsupported catalog domain'})
        if (/^[a-f0-9]{24}$/i.test(req.params.externalId)) {
            const media = await Catalog.byId(null,req.params.externalId,null)
            if (!media || mediaDomain(media.kind)!==domain) return res.status(404).json({message:'Title not found'})
            const work = await Catalog.serialize(media,null)
            const detail = await workSnapshot(media,work,{full:req.query.detail==='full'})
            return res.json(detail)
        }
        const ref=websiteRef(domain,supported[domain],req.params.externalId)
        const saved=await websiteSnapshot(ref,{full:req.query.detail==='full'})
        if (saved) return res.json(saved)
        // Unsaved discovery is the only routine path through a live connector.
        res.json(await pages.lookup(ref))
    } catch (error) {
        res.status(error.status??502).json({code:error.code,message:error.message})
    }
})

module.exports = router
