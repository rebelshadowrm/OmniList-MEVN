const authorFields = '_id userName img imgAlt'
const moderationFields = '_id userName role status updatedAt'
const pick = (record, keys) => Object.fromEntries(keys.filter(key => record?.[key] !== undefined).map(key => [key, record[key]]))

// Several legacy profile fields are Mixed. Pick scalars and known nested keys rather
// than returning provider snapshots or arbitrary properties stored in those fields.
const scalars = (record, keys) => Object.fromEntries(keys.flatMap(key => {
    const value = record?.[key]
    return value === null || ['string', 'number', 'boolean'].includes(typeof value) ? [[key, value]] : []
}))
const COLOR_KEYS = ['primaryColor', 'secondaryColor', 'accentColor']
const PALETTE_MODES = ['original', 'true', 'split', 'triadic']

function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
}

function numericProfileTheme(value) {
    if (!isObject(value) || !['basic', 'advanced'].includes(value.mode) || !PALETTE_MODES.includes(value.paletteMode)
        || !isObject(value.colorControls)) return null

    const colorControls = {}
    for (const key of COLOR_KEYS) {
        if (!Object.hasOwn(value.colorControls, key)) continue
        const color = value.colorControls[key]
        if (!isObject(color) || !Number.isInteger(color.hue) || color.hue < 0 || color.hue >= 360
            || typeof color.chroma !== 'number' || !(color.chroma >= 0 && color.chroma <= .24)) return null
        if (key !== 'primaryColor' && value.mode === 'basic') return null
        colorControls[key] = {hue: color.hue, chroma: color.chroma}
    }
    if (!colorControls.primaryColor) return null
    return {mode: value.mode, paletteMode: value.paletteMode, colorControls}
}

function theme(value) {
    if (value == null) return value
    const numeric = numericProfileTheme(value)
    if (numeric) return numeric

    // Records saved before numeric controls are read as stored, through the legacy allowlist.
    return scalars(value, ['mode', 'paletteMode', ...COLOR_KEYS])
}

const favoriteMedia = media => ({
    ...scalars(media, ['id', 'mediaId', 'animeId', 'externalId', 'sourceId', 'source', 'mediaType']),
    ...(typeof media?.title === 'string' ? {title: media.title} : {title: scalars(media?.title, ['english', 'romaji', 'native', 'userPreferred'])}),
    coverImage: scalars(media?.coverImage, ['large', 'medium', 'extraLarge']),
    ...(media?.entityRef && {entityRef: scalars(media.entityRef, ['key', 'provider', 'domain', 'externalId'])}),
})
function favoriteRows(rows, key, serialize) {
    return (rows ?? []).filter(row => row?.[key]).map(row => ({...pick(row, ['_id']), [key]: serialize(row[key])}))
}

function publicProfile(user) {
    const profile = user.userProfile
    const favorites = profile?.favorites
    return {
        ...pick(user, ['_id', 'userName', 'img', 'imgAlt', 'bgImg']),
        userPreferences: {themes: {profileTheme: theme(user.userPreferences?.themes?.profileTheme)}},
        userProfile: {
            ...pick(profile, ['bio']),
            socials: (profile?.socials ?? []).map(row => pick(row, ['_id', 'socialName', 'socialType', 'socialValue'])),
            favorites: {
                mediaFavorites: favoriteRows(favorites?.mediaFavorites, 'media', favoriteMedia),
                animeFavorites: favoriteRows(favorites?.animeFavorites, 'anime', favoriteMedia),
                characterFavorites: favoriteRows(favorites?.characterFavorites, 'character', row => scalars(row, ['id', 'img', 'alt'])),
                staffFavorites: favoriteRows(favorites?.staffFavorites, 'staff', row => scalars(row, ['id', 'img', 'alt'])),
            },
        },
    }
}

function ownerAccount(user) {
    const profile = publicProfile(user)
    const home = user.userPreferences?.dashboardLayout?.home
    if (home) profile.userPreferences.dashboardLayout = {home: {
        ...scalars(home, ['style', 'updatedAt']),
        interests: scalars(home.interests, ['anime', 'manga', 'movies', 'books', 'tv']),
    }}
    return {...profile, ...pick(user, ['profilePrivate', 'showAdultGames', 'email', 'firstName', 'lastName', 'dateOfBirth', 'role', 'status',
        'userNameChangeCount', 'userNameChangedAt', 'createdAt', 'updatedAt'])}
}

const sessionIdentity = user => pick(user, ['_id', 'userName', 'role', 'status'])
const loginAccount = user => ({...sessionIdentity(user), ...pick(user, ['email'])})
const moderationAccount = (user, isAdmin) => pick(user, ['_id', 'userName', 'role', 'status', 'updatedAt', ...(isAdmin ? ['email'] : [])])

module.exports = {numericProfileTheme, authorFields, moderationFields, publicProfile, ownerAccount, sessionIdentity, loginAccount, moderationAccount}
