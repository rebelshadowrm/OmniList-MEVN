// Dry-run first. Only existing, confirmed source mappings are eligible.
require('dotenv').config()
const fs = require('node:fs')
const database = require('../database')
const Item = require('../models/mediaListItem')
const Review = require('../models/review')
const Discussion = require('../models/discussion')
const User = require('../models/user/user')
const {Source, requireGame} = require('../services/gameCatalog')
const {sourceIdentity, gameRef} = require('../utils/gameInput')

const fields = ['catalogEntityId', 'mediaType', 'source', 'sourceId', 'externalId', 'entityRef']
function beforeState(row) { return Object.fromEntries(fields.map(key => [key, row[key] ?? null])) }
async function mapping(row) {
    if (row.catalogEntityId) return String((await requireGame(row.catalogEntityId))._id)
    const provider = row.entityRef?.provider ?? row.source
    const externalId = row.entityRef?.externalId ?? row.externalId ?? row.sourceId ?? row.subjectId ?? row.mediaId ?? row.id
    if (provider === 'OMNILIST') return String((await requireGame(externalId))._id)
    const identity = sourceIdentity(provider, String(externalId ?? ''))
    const source = await Source.findOne({source: identity.source, externalId: identity.externalId}).lean()
    return source ? String((await requireGame(source.entityId))._id) : null
}
function patchFor(id) {
    return {catalogEntityId: id, mediaType: 'GAME', source: 'OMNILIST', sourceId: id, externalId: id, entityRef: gameRef(id)}
}
async function audit() {
    const report = {createdAt: new Date().toISOString(), patches: [], conflicts: [], unmapped: [], favoritesNeedingReview: []}
    const seen = new Map()
    for (const [name, Model] of [['listItems', Item], ['reviews', Review], ['discussions', Discussion]]) {
        for await (const row of Model.find({$or: [{mediaType: {$in: ['GAME', 'VN', 'AVN']}}, {'entityRef.domain': {$in: ['GAME', 'VN', 'AVN']}}]}).lean().cursor()) {
            let id
            try { id = await mapping(row) } catch { id = null }
            if (!id) { report.unmapped.push({collection: name, id: row._id, reason: 'No confirmed source mapping or invalid identifier'}); continue }
            if (name === 'listItems') {
                const key = `${row.user}:${id}`
                if (seen.has(key)) report.conflicts.push({entityId: id, recordIds: [seen.get(key), row._id]})
                else seen.set(key, row._id)
            }
            const patch = patchFor(id)
            if (name !== 'listItems') delete patch.externalId
            if (String(row.catalogEntityId ?? '') === id && row.entityRef?.key === patch.entityRef.key && row.mediaType === 'GAME') continue
            report.patches.push({collection: name, id: row._id, before: beforeState(row), after: patch})
        }
    }
    // Embedded favorite rewrites can overwrite concurrent profile edits. Report
    // them explicitly for a reviewed migration instead of silently losing changes.
    for await (const user of User.find({'userProfile.favorites.mediaFavorites.media.mediaType': {$in: ['GAME', 'VN', 'AVN']}}).select('userProfile.favorites.mediaFavorites').lean().cursor()) {
        for (const {media} of user.userProfile?.favorites?.mediaFavorites ?? []) {
            if (!['GAME', 'VN', 'AVN'].includes(media?.mediaType) || media.entityRef?.provider === 'OMNILIST') continue
            let id
            try { id = await mapping(media) } catch { id = null }
            report.favoritesNeedingReview.push({userId: user._id, oldRef: media.entityRef ?? null, entityId: id, sourceId: media.sourceId ?? media.id})
        }
    }
    return report
}

async function main() {
    const apply = process.argv.includes('--apply')
    const at = process.argv.indexOf('--audit-file')
    const file = at >= 0 ? process.argv[at + 1] : null
    if (apply && !file) throw new Error('--apply requires --audit-file PATH for a before-state record')
    await database.connect()
    const report = await audit()
    if (file) fs.writeFileSync(file, JSON.stringify(report, null, 2), {flag: 'wx'})
    console.log(JSON.stringify(report, null, 2))
    if (apply) {
        if (report.conflicts.length || report.unmapped.length || report.favoritesNeedingReview.length) throw new Error('Resolve reported conflicts, unmapped records and favorites before applying')
        const models = {listItems: Item, reviews: Review, discussions: Discussion}
        for (const entry of report.patches) {
            const query = {_id: entry.id, ...entry.before}
            const result = await models[entry.collection].updateOne(query, {$set: entry.after})
            if (result.matchedCount !== 1) throw new Error(`Record changed during migration: ${entry.collection}/${entry.id}; stop and inspect audit`)
        }
        await Item.createIndexes()
        console.log('Applied canonical game mappings; numeric legacy IDs retained.')
    }
}
if (require.main === module) main().catch(error => {console.error(error.message); process.exitCode = 1}).finally(() => database.disconnect())
module.exports = {audit, patchFor}
