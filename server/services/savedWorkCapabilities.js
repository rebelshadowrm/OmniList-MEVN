const {ApiError} = require('../utils/companionInput')
const {gameStatuses} = require('../utils/gameInput')
const {limits:gameRefreshLimits} = require('./companionGameRefresh')

function enabled() {
    return process.env.NODE_ENV !== 'production' || process.env.OMNILIST_SAVED_WORK_V1_ENABLED === '1'
}

function requireRevision() {
    if (!enabled()) throw new ApiError(409,'saved_work_unavailable','This server has not enabled saved-work revision 1.')
}

const gameRefreshEnabled = () => process.env.NODE_ENV !== 'production' ||
    process.env.OMNILIST_COMPANION_GAME_REFRESH_ENABLED === '1'

function requireGameRefresh() {
    requireRevision()
    if (!gameRefreshEnabled()) throw new ApiError(409,'game_refresh_unavailable','Companion game refresh is not enabled.')
}

function describe(available) {
    if (!available || !enabled()) return undefined
    return {revision:1, readingBatch:true, readingProgress:{revision:1}, gameEnrollment:true, gameTrackingStatuses:gameStatuses, publicPage:true,
        gameSourceClaims:{revision:1}, gameLookup:{revision:1},
        ...(gameRefreshEnabled() && {gameRefresh:{revision:1,...gameRefreshLimits}}),limits:{
        readingBatchBytes:4*1024*1024, readingBatchCaptures:1000, gameImportBytes:512*1024,
        gameImportRows:100, observationsPerSourcePerRequest:50,
    }}
}

module.exports = {describe,requireRevision,requireGameRefresh}
