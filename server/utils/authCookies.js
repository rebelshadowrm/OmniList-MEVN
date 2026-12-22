const REFRESH_COOKIE_NAME = 'refresh_token'
const cookieName = () => process.env.OMNILIST_ENV === 'personal' ? 'omnilist_personal_refresh' : REFRESH_COOKIE_NAME

function cookieOptions() {
    const isProduction = process.env.NODE_ENV === 'production'

    return {
        httpOnly: true,
        sameSite: 'lax',
        secure: isProduction && process.env.OMNILIST_ENV !== 'personal',
        path: '/',
        maxAge: 1000 * 60 * 60 * 24 * 30,
    }
}

function readRefreshToken(req) {
    return readWebsiteRefreshToken(req)
        ?? req?.body?.token
        ?? req?.body?.refreshToken
        ?? null
}

const readWebsiteRefreshToken = req => req?.cookies?.[cookieName()] ?? null

function setRefreshCookie(res, refreshToken) {
    res.cookie(cookieName(), refreshToken, cookieOptions())
}

function clearRefreshCookie(res) {
    res.clearCookie(cookieName(), {
        ...cookieOptions(),
        maxAge: undefined,
    })
}

module.exports = {
    REFRESH_COOKIE_NAME,
    clearRefreshCookie,
    cookieOptions,
    readRefreshToken,
    readWebsiteRefreshToken,
    setRefreshCookie,
}
