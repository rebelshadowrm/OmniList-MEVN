const mongoose = require('mongoose')
const {createHash, randomUUID} = require('node:crypto')
const Item = require('../models/mediaListItem')
const Draft = require('../models/listImport')
const {parseTransfer, defaults, writeCsv} = require('../utils/listTransferFormats')
const {canonicalEntityRef} = require('../utils/entityRef')
const {GameError, sourceIdentity, gameRef, libraryPatch} = require('../utils/gameInput')
const {Entity, Source, materializeSource} = require('./gameCatalog')
const {requestJson} = require('../providers/http')
const {budgeted} = require('../providers/budget')

const lockSchema = new mongoose.Schema({_id: mongoose.Schema.Types.ObjectId, token: String, until: Date}, {collection: 'listImportLocks'})
const Lock = mongoose.model('ListImportLock', lockSchema)
const privateFields = '+notes +personalTags +installedVersion +playedVersion'
const editable = ['status', 'progress', 'progressTotal', 'progressUnit', 'rating', 'notes', 'personalTags', 'installedVersion', 'playedVersion']
const fingerprint = item => createHash('sha256').update(JSON.stringify(editable.map(k => item[k] ?? null))).digest('hex')
const validId = id => /^[a-f\d]{24}$/i.test(String(id ?? ''))

function identityQuery(user, entry) {
    if (entry.catalogEntityId) return {user, catalogEntityId: entry.catalogEntityId}
    const legacy = [{externalId: entry.externalId, source: entry.source, mediaType: entry.mediaType}]
    if (/^[1-9]\d*$/.test(entry.externalId)) {
        legacy.push({mediaId: Number(entry.externalId), source: entry.source, mediaType: entry.mediaType})
        if (entry.mediaType === 'ANIME' && entry.source === 'ANILIST') legacy.push({animeId: Number(entry.externalId), mediaType: {$in: ['ANIME', null]}})
    }
    return {user, $or: [{'entityRef.key': entry.entityRef.key}, ...legacy]}
}

async function resolveIdentity(entry) {
    if (entry.mediaType !== 'GAME') {
        if (entry.source === 'MAL' && ['ANIME', 'MANGA'].includes(entry.mediaType)) {
            if (!/^[1-9]\d{0,8}$/.test(entry.externalId)) throw new GameError('Invalid MAL ID')
            return {issue: 'MAL ID needs an AniList match. Resolve IDs, or enter the matching AniList ID.'}
        }
        if (entry.source !== defaults[entry.mediaType][0]) throw new GameError('Unsupported source for this media type')
        if (entry.source === 'OPENLIBRARY') {
            entry.externalId = entry.externalId.replace(/^\/works\//, '')
            if (!/^OL[1-9]\d*W$/.test(entry.externalId)) throw new GameError('Use an Open Library work ID such as OL45804W')
        } else if (!/^[1-9]\d{0,8}$/.test(entry.externalId)) throw new GameError('Invalid catalog ID')
        entry.entityRef = canonicalEntityRef({provider: entry.source, domain: entry.mediaType, externalId: entry.externalId})
        return {}
    }
    let id = entry.source === 'OMNILIST' && validId(entry.externalId) ? entry.externalId : null
    if (id && !await Entity.exists({_id: id, kind: {$in: ['GAME', 'VN', 'AVN', null]}, provisionalOwner: null, mergedInto: {$exists: false}})) id = null
    if (entry.source !== 'OMNILIST') {
        const identity = sourceIdentity(entry.source, entry.externalId)
        const record = await Source.findOne({source: identity.source, externalId: identity.externalId}).lean()
        if (record) id = String(record.entityId)
        else if (identity.source === 'F95') {
            // Explicit manual import: save a link without relying on forum access.
            for (const key of ['installedVersion', 'playedVersion']) if (entry[key]?.source) {
                const versionSource = sourceIdentity(entry[key].source.source, entry[key].source.externalId)
                if (versionSource.source !== identity.source || versionSource.externalId !== identity.externalId) throw new GameError('Version source must match this new F95 link; attach other sources through the game page')
            }
            entry.pendingSource = identity
            return {notice: 'Will create an unclassified F95 game link. No metadata fetch or AVN classification is implied.'}
        }
    }
    if (!id) {
        for (const ref of entry.sources ?? []) {
            const identity = sourceIdentity(ref.source, ref.externalId)
            const source = await Source.findOne({source: identity.source, externalId: identity.externalId}).lean()
            if (!source) continue
            if (id && id !== String(source.entityId)) throw new GameError('Source references point to different games')
            id = String(source.entityId)
        }
    }
    if (!id) return {issue: 'Import this game into the catalog first, or use its F95 source ID for a manual link.'}
    const game = await Entity.findById(id).lean()
    if (!game || game.mergedInto) return {issue: 'Game identity is missing or moved. Use a current local game or source ID.'}
    for (const ref of entry.sources ?? []) {
        const identity = sourceIdentity(ref.source, ref.externalId)
        const source = await Source.findOne({source: identity.source, externalId: identity.externalId}).lean()
        if (source && String(source.entityId) !== id) throw new GameError('Source references point to different games')
    }
    entry.catalogEntityId = id
    entry.source = 'OMNILIST'
    entry.externalId = id
    entry.entityRef = gameRef(id)
    for (const key of ['installedVersion', 'playedVersion']) if (entry[key]?.source) {
        const identity = sourceIdentity(entry[key].source.source, entry[key].source.externalId)
        if (!await Source.exists({entityId: id, source: identity.source, externalId: identity.externalId})) throw new GameError('Version source is not attached to this game')
    }
    return {}
}

function rowKey(entry) {
    return entry.entityRef?.key ?? `${entry.source}:${entry.mediaType}:${entry.pendingSource?.externalId ?? entry.externalId}`
}

async function prepareRows(rows, user) {
    const seen = new Set()
    for (const row of rows) {
        if (!row.entry) { row.state = 'invalid'; continue }
        delete row.issue; delete row.notice; delete row.existingId; delete row.existingFingerprint
        try {
            const resolution = await resolveIdentity(row.entry)
            Object.assign(row, resolution)
            if (row.issue) { row.state = 'unmatched'; continue }
            const key = rowKey(row.entry)
            if (seen.has(key)) { row.state = 'duplicate'; row.issue = 'Duplicate identity in this file; first entry is kept'; continue }
            seen.add(key)
            const matches = row.entry.entityRef ? await Item.find(identityQuery(user, row.entry)).select(privateFields).lean() : []
            if (matches.length > 1) { row.state = 'invalid'; row.issue = 'Multiple existing entries have this identity; resolve them before importing'; continue }
            if (matches[0]) {
                row.state = 'existing'; row.existingId = String(matches[0]._id); row.existingFingerprint = fingerprint(matches[0])
            } else row.state = 'ready'
        } catch (error) { row.state = 'invalid'; row.issue = error.message }
    }
    return rows
}

async function getDraft(id, user) {
    if (!validId(id)) throw new GameError('Import preview not found', 404)
    const draft = await Draft.findOne({_id: id, user, expiresAt: {$gt: new Date()}})
    if (!draft) throw new GameError('Import preview expired or not found; upload again', 404)
    return draft
}

function preview(draft) {
    return {id: String(draft._id), format: draft.format, warning: draft.warning, expiresAt: draft.expiresAt, state: draft.state,
        rows: draft.rows.map(({existingFingerprint, ...row}) => row), result: draft.result}
}

async function createPreview(user, content, format, options) {
    const parsed = await parseTransfer(content, format, options)
    const rows = await prepareRows(parsed.rows, user)
    return preview(await Draft.create({user, format, warning: parsed.warning, rows, expiresAt: new Date(Date.now() + 60 * 60_000)}))
}

async function withOwnerLock(user, operation) {
    const token = randomUUID(), now = new Date()
    try { await Lock.updateOne({_id: user}, {$setOnInsert: {until: new Date(0)}}, {upsert: true}) } catch (e) { if (e.code !== 11000) throw e }
    if (!await Lock.findOneAndUpdate({_id: user, until: {$lte: now}}, {$set: {token, until: new Date(+now + 10 * 60_000)}})) throw new GameError('Another import operation is running; try again shortly', 409)
    try { return await operation() } finally { await Lock.updateOne({_id: user, token}, {$set: {until: new Date(0)}}) }
}

async function resolveMal(user, id, request = requestJson) {
    return withOwnerLock(user, async () => {
        const draft = await getDraft(id, user)
        if (draft.state !== 'preview') throw new GameError('This import has already been applied', 409)
        const type = draft.rows.find(r => r.state === 'unmatched' && r.entry.source === 'MAL' && !r.malAttempted)?.entry.mediaType
        if (!type) return preview(draft)
        const ids = [...new Set(draft.rows.filter(r => r.state === 'unmatched' && r.entry.source === 'MAL' && r.entry.mediaType === type && !r.malAttempted).map(r => Number(r.entry.externalId)))].slice(0, 50)
        const data = await budgeted('ANILIST_IMPORT', () => request('https://graphql.anilist.co', {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({query: 'query($ids:[Int],$type:MediaType){Page(perPage:50){pageInfo{hasNextPage} media(idMal_in:$ids,type:$type){id idMal}}}', variables: {ids, type}}),
        }))
        if (data.errors?.length || !Array.isArray(data.data?.Page?.media)) throw new GameError('AniList could not resolve these IDs; retry later', 502)
        if (data.data.Page.pageInfo?.hasNextPage) throw new GameError('AniList returned ambiguous mappings; supply reviewed IDs manually', 409)
        const byMal = new Map()
        for (const media of data.data.Page.media) {
            if (!ids.includes(media.idMal) || !Number.isSafeInteger(media.id) || media.id <= 0) continue
            byMal.set(media.idMal, byMal.has(media.idMal) ? null : media.id)
        }
        for (const row of draft.rows) if (row.entry?.source === 'MAL' && row.entry.mediaType === type && ids.includes(Number(row.entry.externalId))) {
            row.malAttempted = true
            if (byMal.get(Number(row.entry.externalId))) {
                row.entry.source = 'ANILIST'; row.entry.externalId = String(byMal.get(Number(row.entry.externalId)))
            }
        }
        draft.rows = await prepareRows(draft.rows, user)
        draft.markModified('rows'); await draft.save()
        return preview(draft)
    })
}

async function mapRow(user, id, rowNumber, externalId) {
    return withOwnerLock(user, async () => {
        const draft = await getDraft(id, user)
        if (draft.state !== 'preview') throw new GameError('This import has already been applied', 409)
        const row = draft.rows.find(r => r.row === rowNumber)
        if (!row?.entry || row.state !== 'unmatched') throw new GameError('Only unmatched rows can be mapped')
        const entry = {...row.entry, externalId, source: defaults[row.entry.mediaType][0]}
        const resolution = await resolveIdentity(entry)
        if (resolution.issue) throw new GameError(resolution.issue)
        row.entry = entry
        draft.rows = await prepareRows(draft.rows, user)
        draft.markModified('rows'); await draft.save()
        return preview(draft)
    })
}

async function applyPreview(user, id, selectedRows, mode) {
    if (!['skip', 'update'].includes(mode)) throw new GameError('Choose skip or update for existing entries')
    if (!Array.isArray(selectedRows) || selectedRows.length > 1000 || !selectedRows.every(Number.isInteger)) throw new GameError('Invalid row selection')
    return withOwnerLock(user, async () => {
        const draft = await getDraft(id, user)
        if (draft.state === 'done') return draft.result
        const selected = new Set(selectedRows)
        if (!selected.size) throw new GameError('Select at least one entry')
        if (selected.size !== selectedRows.length || [...selected].some(n => !draft.rows.some(r => r.row === n && ['ready', 'existing'].includes(r.state)))) throw new GameError('Selection contains invalid or unmatched rows')
        const result = {added: 0, updated: 0, skipped: 0, failed: 0, rows: []}
        for (const row of draft.rows.filter(r => selected.has(r.row))) {
            try {
                const entry = {...row.entry}
                if (entry.pendingSource) {
                    entry.catalogEntityId = String(await materializeSource(entry.pendingSource, null, user))
                    entry.source = 'OMNILIST'; entry.externalId = entry.catalogEntityId; entry.entityRef = gameRef(entry.catalogEntityId)
                }
                const matches = await Item.find(identityQuery(user, entry)).select(privateFields).lean()
                if (matches.length > 1) throw new GameError('Multiple existing entries have this identity')
                const existing = matches[0]
                if (existing && (mode === 'skip' || !row.existingId)) { result.skipped++; result.rows.push({row: row.row, state: 'skipped'}); continue }
                if (row.existingId && (!existing || String(existing._id) !== row.existingId || fingerprint(existing) !== row.existingFingerprint)) throw new GameError('Entry changed since preview; upload again before updating it')
                const patch = Object.fromEntries(editable.filter(k => entry[k] !== undefined).map(k => [k, entry[k]]))
                if (entry.mediaType === 'GAME') {
                    const game = await Entity.findById(entry.catalogEntityId).lean()
                    if (!game || game.mergedInto) throw new GameError('Game identity changed; upload again')
                    const sources = await Source.find({entityId: entry.catalogEntityId}).lean()
                    for (const key of ['installedVersion', 'playedVersion']) if (patch[key]) {
                        const version = {...patch[key]}, ref = version.source
                        delete version.source
                        if (ref) {
                            const identity = sourceIdentity(ref.source, ref.externalId)
                            const source = sources.find(s => s.source === identity.source && s.externalId === identity.externalId)
                            if (!source) throw new GameError('Version source is not attached to this game')
                            version.sourceRecordId = String(source._id)
                        }
                        patch[key] = version
                    }
                    Object.assign(patch, libraryPatch(patch, sources.map(s => s._id)))
                    entry.title = game.overrides?.title || game.title
                    patch.progressTotal = 100
                }
                if (existing) {
                    // Use a snapshot condition so concurrent edits are not overwritten.
                    const filter = {_id: existing._id, user}
                    for (const key of editable) filter[key] = existing[key] === undefined ? {$exists: false} : existing[key]
                    const update = await Item.updateOne(filter, {$set: {...patch, updatedAt: new Date()}}, {runValidators: true})
                    if (!update.matchedCount) throw new GameError('Entry changed during import; upload again')
                    result.updated++; result.rows.push({row: row.row, state: 'updated'})
                } else {
                    await Item.create({user, mediaType: entry.mediaType, source: entry.source, externalId: entry.externalId, sourceId: entry.externalId,
                        entityRef: entry.entityRef, catalogEntityId: entry.catalogEntityId, title: entry.title,
                        status: 'planning', progress: 0, rating: 0, progressTotal: 0, totalEpisodes: patch.progressTotal ?? 0, progressUnit: defaults[entry.mediaType][1],
                        ...patch})
                    result.added++; result.rows.push({row: row.row, state: 'added'})
                }
            } catch (error) { result.failed++; result.rows.push({row: row.row, state: 'failed', message: error.status ? error.message : 'Entry could not be saved'}) }
        }
        draft.state = 'done'; draft.result = result; await draft.save()
        return result
    })
}

async function exportList(user, format) {
    if (!['json', 'csv'].includes(format)) throw new GameError('Choose JSON or CSV')
    const items = await Item.find({user}).select(privateFields).sort({_id: 1}).lean()
    const sourceRecords = await Source.find({entityId: {$in: items.filter(i => i.catalogEntityId).map(i => i.catalogEntityId)}}).lean()
    const entries = items.map(item => {
        const mediaType = item.catalogEntityId ? 'GAME' : item.mediaType ?? 'ANIME'
        const sources = sourceRecords.filter(s => String(s.entityId) === String(item.catalogEntityId))
        const entry = {mediaType, source: item.source ?? 'ANILIST', externalId: item.catalogEntityId ? String(item.catalogEntityId) : item.entityRef?.externalId ?? item.externalId ?? item.sourceId ?? String(item.mediaId ?? item.animeId ?? ''), title: item.title}
        for (const key of editable) if (item[key] !== undefined) entry[key] = item[key]
        for (const key of ['progress', 'rating', 'progressTotal']) if (entry[key] < 0) entry[key] = 0
        if (item.catalogEntityId) {
            entry.source = 'OMNILIST'; entry.sources = sources.map(s => ({source: s.source, externalId: s.externalId}))
            for (const key of ['installedVersion', 'playedVersion']) if (entry[key]) {
                const version = entry[key], source = sources.find(s => String(s._id) === String(version.sourceRecordId))
                entry[key] = {value: version.value ?? '', channel: version.channel ?? '', platform: version.platform ?? '', ...(source ? {source: source.source, externalId: source.externalId} : {})}
            }
        }
        return entry
    })
    if (entries.length > 1000) throw new GameError('Export currently supports up to 1000 entries; larger-library export is a later increment')
    return format === 'csv' ? writeCsv(entries) : JSON.stringify({format: 'omnilist-list', version: 1, exportedAt: new Date().toISOString(), entries}, null, 2)
}

module.exports = {Draft, Lock, preview, getDraft, createPreview, resolveMal, mapRow, applyPreview, exportList}
