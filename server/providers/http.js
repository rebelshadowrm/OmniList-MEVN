const {GameError} = require('../utils/gameInput')

async function requestJson(url, options = {}) {
    let response
    try {
        response = await fetch(url, {...options, redirect: 'error', signal: AbortSignal.timeout(15000), headers: {Accept: 'application/json', 'User-Agent': 'OmniList/1.0', ...options.headers}})
        if (!response.ok) {
            const retry = response.headers.get('retry-after')
            const retryAfter = retry ? (/^\d+$/.test(retry) ? Number(retry) : Math.max(1, Math.ceil((Date.parse(retry) - Date.now()) / 1000))) : null
            throw new GameError(response.status === 404 ? 'Source record not found' : 'Source request failed', response.status === 404 ? 404 : response.status === 429 ? 429 : 502, response.status === 429 ? 'rate_limited' : response.status === 404 ? 'not_found' : 'unavailable', Number.isFinite(retryAfter) ? retryAfter : null)
        }
        const chunks = []
        let size = 0
        for await (const chunk of response.body) {
            size += chunk.length
            if (size > 2_000_000) throw new GameError('Source response too large', 502, 'schema_mismatch')
            chunks.push(Buffer.from(chunk))
        }
        const body = Buffer.concat(chunks).toString('utf8')
        try { return JSON.parse(body) } catch { throw new GameError('Source returned invalid JSON', 502, 'schema_mismatch') }
    } catch (error) {
        if (error instanceof GameError) throw error
        throw new GameError('Source is temporarily unavailable', 502, 'unavailable')
    }
}
module.exports = {requestJson}
