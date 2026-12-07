const {createHash} = require('node:crypto')
const {appendFile, readFile, stat, writeFile} = require('node:fs/promises')

const schema = 'omnilist.reading-connector-http.v1'
const maxBodyBytes = 2 * 1024 * 1024
const maxTapeBytes = 128 * 1024 * 1024
const responseHeaders = ['content-type','retry-after','location','etag','last-modified']
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const failure = code => Object.assign(new Error(code), {code})

function describeRequest(input, options) {
    const url = new URL(input)
    const headers = new Headers(options?.headers)
    if (url.username || url.password || url.hash || options?.credentials !== 'omit' || options?.redirect !== 'error' ||
        headers.has('cookie') || headers.has('authorization') || headers.has('proxy-authorization')) {
        throw failure('tape_request_rejected')
    }
    const {method,body = null} = options
    let provider
    if (url.origin === 'https://kitsu.io' && method === 'GET' && body === null &&
        (/^\/api\/edge\/manga\/\d+$/.test(url.pathname) && url.search === '?include=staff.person' ||
         url.pathname === '/api/edge/manga' && url.searchParams.get('filter[text]') &&
            url.searchParams.get('page[limit]') === '5' &&
            [...url.searchParams.keys()].sort().join(',') === 'filter[text],page[limit]')) provider = 'KITSU'
    if (url.origin === 'https://api.mangaupdates.com' && !url.search) {
        if (method === 'GET' && body === null && /^\/v1\/series\/\d+$/.test(url.pathname)) provider = 'MANGAUPDATES'
        if (method === 'POST' && url.pathname === '/v1/series/search') {
            const query = JSON.parse(body)
            if (Object.keys(query).sort().join(',') === 'perpage,search' &&
                query.perpage === 5 && typeof query.search === 'string') provider = 'MANGAUPDATES'
        }
    }
    if (url.href === 'https://graphql.anilist.co/' && method === 'POST') {
        const query = JSON.parse(body)
        const {searchRequest} = require('../providers/readingBatchAniList')
        if (typeof query.variables?.title === 'string' &&
            JSON.stringify(query) === JSON.stringify(searchRequest(query.variables.title).body)) provider = 'ANILIST'
    }
    if (!provider) throw failure('tape_request_rejected')
    const request = {provider,method,url:url.href,body}
    return {request, requestSha256:sha256(JSON.stringify(request))}
}

async function captureBody(response) {
    if (!response.body) return {body:Buffer.alloc(0),truncated:false}
    const reader = response.body.getReader()
    const chunks = []
    let size = 0
    for (;;) {
        const {done,value} = await reader.read()
        if (done) return {body:Buffer.concat(chunks),truncated:false}
        if (size + value.byteLength > maxBodyBytes) {
            chunks.push(Buffer.from(value.subarray(0,maxBodyBytes - size)))
            await reader.cancel().catch(() => {})
            return {body:Buffer.concat(chunks),truncated:true}
        }
        chunks.push(Buffer.from(value))
        size += value.byteLength
    }
}

function reply(record, bytes) {
    return new Response(bytes.length ? bytes : null, {status:record.status,headers:record.headers})
}

// The caller supplies its already-authorized and paced outbound fetch gate.
async function startRecording(file, guardedFetch, {maxRequests}) {
    if (typeof guardedFetch !== 'function' || !Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 1000) {
        throw new Error('A bounded outbound gate is required for recording.')
    }
    const manifest = JSON.stringify({schema,maxRequests}) + '\n'
    await writeFile(file,manifest,{flag:'wx',mode:0o600})
    let sequence = 0
    let size = Buffer.byteLength(manifest)
    let stopped = false
    let writing = Promise.resolve()
    return async function record(input, options) {
        const descriptor = describeRequest(input,options)
        if (stopped || sequence >= maxRequests) throw failure('tape_budget_exhausted')
        const entry = {...descriptor,sequence:++sequence,startedAt:new Date().toISOString()}
        let bytes
        try {
            const response = await guardedFetch(input,options)
            entry.status = response.status
            entry.headers = Object.fromEntries(responseHeaders.flatMap(name =>
                response.headers.has(name) ? [[name,response.headers.get(name)]] : []))
            const capture = await captureBody(response)
            bytes = capture.body
            entry.bodyBase64 = bytes.toString('base64')
            entry.bodySha256 = sha256(bytes)
            entry.truncated = capture.truncated
        } catch {
            entry.error = entry.status ? 'response-body-unavailable' : 'transport-error'
        }
        entry.finishedAt = new Date().toISOString()
        writing = writing.then(async () => {
            const line = JSON.stringify(entry) + '\n'
            const count = Buffer.byteLength(line)
            if (size + count > maxTapeBytes) {
                stopped = true
                throw failure('tape_budget_exhausted')
            }
            await appendFile(file,line)
            size += count
        })
        try { await writing } catch (error) {
            stopped = true
            throw error
        }
        if (entry.error) throw failure(entry.error)
        if (entry.truncated) throw failure('fixture_incomplete')
        return reply(entry,bytes)
    }
}

async function openReplay(file, expectedSha256) {
    if ((await stat(file)).size > maxTapeBytes) throw new Error('The connector tape exceeds the replay size limit.')
    const buffer = await readFile(file)
    if (sha256(buffer) !== expectedSha256?.toLowerCase()) throw new Error('The connector tape digest does not match.')
    if (buffer.at(-1) !== 10) throw new Error('The connector tape ended before the last entry was sealed.')
    const [header,...rows] = buffer.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line))
    if (header.schema !== schema || !Number.isInteger(header.maxRequests) || header.maxRequests < 1 ||
        header.maxRequests > 1000 || rows.length > header.maxRequests) {
        throw new Error('Invalid connector tape manifest.')
    }
    const entries = new Map()
    for (const [index,row] of rows.sort((a,b) => a.sequence - b.sequence).entries()) {
        const key = sha256(JSON.stringify(row.request))
        if (row.sequence !== index + 1 || key !== row.requestSha256) throw new Error('Invalid connector tape ordering or request digest.')
        const bytes = row.error ? null : Buffer.from(row.bodyBase64,'base64')
        if (bytes && (bytes.length > maxBodyBytes || sha256(bytes) !== row.bodySha256)) {
            throw new Error('The recorded connector body digest does not match.')
        }
        if (!entries.has(key)) entries.set(key,[])
        entries.get(key).push({row,bytes})
    }
    return async function replay(input,options) {
        const {requestSha256} = describeRequest(input,options)
        const next = entries.get(requestSha256)?.shift()
        if (!next) throw failure('fixture_missing')
        if (next.row.error === 'transport-error') throw failure('transport-error')
        if (next.row.error || next.row.truncated) throw failure('fixture_incomplete')
        return reply(next.row,next.bytes)
    }
}

module.exports = {startRecording,openReplay,sha256}
