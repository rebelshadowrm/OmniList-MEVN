const express = require('express')
const {searchMovies, movieDetail, movieGenres, searchTv, tvDetail, tvGenres} = require('../../utils/tmdbProvider')
const {aniListDetail, aniListGenres, searchAniListMedia} = require('../../utils/anilistProvider')
const {bookDetail, bookGenres, searchBooks} = require('../../utils/openLibraryProvider')
const {normalizeDomain} = require('../../utils/entityRef')
const Catalog = require('../../services/companionCatalog')
const {supported, websiteRef, websiteSnapshot, searchWebsiteSnapshots} = require('../../services/savedWork')

const router = express.Router()

function domainFromRoute(value) {
    return normalizeDomain(value)
}

router.get('/:domain/search', async (req, res) => {
    try {
        const domain = domainFromRoute(req.params.domain)
        const term = typeof req.query.search === 'string' ? req.query.search.trim() : ''
        if (supported[domain] && term && term.length <= 500 && Number(req.query.page ?? 1) === 1 &&
            !req.query.genre && !req.query.exclude && !req.query.year) {
            const local = await searchWebsiteSnapshots(domain,term)
            if (local.length) return res.json(local.slice(0,Math.min(20,Math.max(1,Number(req.query.limit) || 20))))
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
    res.json({...work, workState:media.workState ?? 'identified', snapshot:media.snapshot ?? {},
        ...(String(media._id) !== req.params.id && {redirectedFrom:req.params.id})})
})

// Only a full media page opts into enrichment. Sync, lists, and saved work
// lookups retain their provider-independent reads.
async function fullAniListPage(snapshot, domain, externalId) {
    let detail
    try {
        detail = await aniListDetail(domain, externalId)
    } catch {
        return snapshot
    }
    if (detail?.entityRef?.key !== snapshot.entityRef.key) return snapshot
    return {
        ...snapshot, ...detail,
        workId: snapshot.workId, workState: snapshot.workState,
        title: {...snapshot.title, ...detail.title,
            english:detail.title?.english || detail.title?.romaji || snapshot.title.english,
            userPreferred:detail.title?.userPreferred || snapshot.title.userPreferred},
        coverImage: detail.coverImage?.large ? detail.coverImage : snapshot.coverImage,
        description: detail.description || snapshot.description,
        format: detail.format === domain && snapshot.format ? snapshot.format : detail.format,
        genres: detail.genres?.length ? detail.genres : snapshot.genres,
        tags: detail.tags?.length ? detail.tags : snapshot.tags,
        progressTotal: detail.progressTotal || snapshot.progressTotal,
        synonyms: [...new Set([...(detail.synonyms ?? []), ...(snapshot.synonyms ?? [])])],
    }
}

router.get('/:domain/:externalId', async (req, res) => {
    try {
        const domain = domainFromRoute(req.params.domain)
        const externalId = `${req.params.externalId}`
        if (supported[domain]) {
            const ref = websiteRef(domain, supported[domain], externalId)
            const snapshot = await websiteSnapshot(ref)
            if (snapshot && req.query.detail === 'full' && ref.provider === 'ANILIST') {
                return res.send(await fullAniListPage(snapshot, domain, externalId))
            }
            if (snapshot) return res.send(snapshot)
        }

        if (domain === 'ANIME' || domain === 'MANGA') {
            return res.send(await aniListDetail(domain, externalId))
        }

        if (domain === 'MOVIE') {
            return res.send(await movieDetail(externalId))
        }

        if (domain === 'TV') {
            return res.send(await tvDetail(externalId))
        }

        if (domain === 'BOOK') {
            return res.send(await bookDetail(externalId))
        }

        return res.status(400).send({message: `Unsupported catalog domain: ${domain}`})
    } catch (err) {
        return res.status(err.status ?? 502).send({code:err.code, message:err.message})
    }
})

module.exports = router
