const Entity = require('../models/catalogEntity')

async function visibleGameRecords(records, includeAdult = false) {
    if (includeAdult) return records
    const idFor = item => {
        const kind = item?.mediaType ?? item?.entityRef?.domain
        if (kind && !['GAME','VN','AVN'].includes(kind)) return null
        return item?.catalogEntityId ?? (item?.entityRef?.provider === 'OMNILIST' ? item.entityRef.externalId : null)
    }
    const ids = records.map(idFor).filter(id => /^[a-f\d]{24}$/i.test(String(id ?? '')))
    if (!ids.length) return records
    const visible = new Set((await Entity.find({_id: {$in: ids}, adult: 'non-adult'}).select('_id').lean()).map(game => String(game._id)))
    return records.filter(item => !idFor(item) || visible.has(String(idFor(item))))
}
async function publicLibraryResult(req, data) {
    if (String(req.user?.user?._id) === String(req.params.id ?? req.params.userId)) return data
    const array = Array.isArray(data)
    const records = await visibleGameRecords(array ? data : data ? [data] : [], req.query.includeAdult === 'true')
    return array ? records : records[0] ?? null
}
async function publicUserResult(req, user, {management = false} = {}) {
    if (!user || String(req.user?.user?._id) === String(user._id)) return user
    const result = user.toObject ? user.toObject() : {...user}
    const favorites = result.userProfile?.favorites
    if (favorites?.mediaFavorites && req.query.includeAdult !== 'true') {
        const visible = await visibleGameRecords(favorites.mediaFavorites.map(item => item.media))
        const keep = new Set(visible)
        favorites.mediaFavorites = favorites.mediaFavorites.filter(item => keep.has(item.media))
    }
    const {_id, userName, img, imgAlt, bgImg, role, status, firstName, lastName, userProfile, userPreferences, createdAt, updatedAt} = result
    return {_id, userName, img, imgAlt, bgImg, role, status, firstName, lastName, userProfile, createdAt, updatedAt,
        ...(management && req.user?.user?.role === 'ADMIN' && {email: result.email}),
        userPreferences: {themes: {profileTheme: userPreferences?.themes?.profileTheme}}}
}
module.exports = {visibleGameRecords, publicLibraryResult, publicUserResult}
