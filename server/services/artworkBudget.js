const {Artwork} = require('../models/pageArchive')

// The hosted database has a shared quota. Reserve space for sessions, lists,
// and catalog metadata. Concurrent image workers share a single size check.
function artworkBudget(limitMiB, stats, now = Date.now) {
    if (!limitMiB) return async () => true
    const ceiling = limitMiB * 1024 * 1024
    let available = 0, expires = 0, checking
    return async (bytes = 0) => {
        if (now() >= expires) {
            checking ??= stats().then(({dataSize,indexSize}) => {
                available = ceiling - dataSize - indexSize
            }).catch(error => {
                available = 0
                console.error('Artwork storage check failed', error.name, error.code ?? '')
            }).finally(() => {
                expires = now() + 10000
                checking = null
            })
            await checking
        }
        // Account for BSON fields and indexes as well as the encoded bytes.
        const cost = bytes ? bytes + 2048 : 0
        if (!(available > cost)) {
            available = 0
            return false
        }
        available -= cost
        return true
    }
}

const limit = Number(process.env.OMNILIST_ARTWORK_CEILING_MIB || (process.env.DYNO ? 464 : 0))
const reserve = artworkBudget(limit, () => Artwork.db.db.stats())
// Only the digests and metadata consume database quota with R2 enabled.
const reserveArtwork = bytes => reserve(bytes && process.env.OMNILIST_R2_BUCKET ? 128 : bytes)
module.exports = {artworkBudget, reserveArtwork}
