const mongoose = require('mongoose')
const {GameError} = require('../utils/gameInput')
const schema = new mongoose.Schema({_id: String, nextAt: Date}, {collection: 'gameProviderBudgets'})
const Budget = mongoose.model('GameProviderBudget', schema)

// Atomic across Express and refresh-worker processes. No request waits in memory.
async function reserve(provider, session) {
    const now = new Date()
    try { await Budget.updateOne({_id: provider}, {$setOnInsert: {nextAt: new Date(0)}}, {upsert: true,session}) } catch (e) {
        if (e.code !== 11000 || session) throw e
    }
    const spacing = provider === 'VNDB' ? 2000 : 3000
    const slot = await Budget.findOneAndUpdate({_id: provider, nextAt: {$lte: now}}, {$set: {nextAt: new Date(+now + spacing)}}, {new:true,session})
    if (!slot) {
        const hold = await Budget.findById(provider).select('nextAt').session(session).lean()
        const seconds = Math.max(1,Math.ceil(((+hold?.nextAt || +now + spacing) - Date.now()) / 1000))
        throw new GameError('Source is cooling down; try again shortly',429,'rate_limited',seconds)
    }
}
const providerWaits = async providers => new Map((await Budget.find({_id:{$in:providers}})
    .select('nextAt').lean()).map(row => [row._id,row.nextAt]))
async function cooldown(provider, seconds = 60) {
    await Budget.updateOne({_id: provider}, {$max: {nextAt: new Date(Date.now() + Math.max(1, seconds) * 1000)}}, {upsert: true})
}
async function budgeted(provider, operation) {
    await reserve(provider)
    try { return await operation() } catch (e) {
        if (e.code === 'rate_limited') await cooldown(provider, e.retryAfter ?? 60)
        throw e
    }
}
module.exports = {budgeted, reserve, cooldown, providerWaits}
