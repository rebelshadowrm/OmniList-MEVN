module.exports = function siteOrigin() {
    try {
        const url = new URL(process.env.OMNILIST_SITE_ORIGIN)
        if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null
        if (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')) return url.origin
    } catch { /* An explicit site origin is required. */ }
    return null
}
