// Only named, read-only game lookups cross between the two approved devices.
// Both ends construct their own URLs. The relay accepts no form, header, or page data.
const {shape,invalid,string,choice,array} = require('../utils/companionInput')

function nonce(value) {
    if (typeof value !== 'string' || !/^[a-f\d]{32}$/.test(value)) invalid('request ID')
    return value
}
function member(value) {
    if (typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value)) invalid('provider ID')
    return value
}
function text(value, limit=200) {
    const s = string(value, limit, 'game text')
    if (/[<>\\]|\b(?:https?|ftp|file):|\/\/|\bBearer\s|\b(?:password|token|cookie|session)\s*=/i.test(s))
        invalid('game text')
    return s
}

function query(value) {
    const term = text(value)
    if (/[/@:=>]/.test(term)) invalid('search term')
    return term
}

function command(operation, args) {
    if (operation === 'member') {
        shape(args, [], 'account check')
        return {}
    }
    if (operation === 'thread') {
        const {id,versions} = shape(args,['id','versions'],'thread')
        return {id:member(id),versions:array(versions,24,value => {
            if (typeof value !== 'string' || value.length > 48 || !/^\d+(?:\.\d+){1,5}[a-z]?$/i.test(value)) invalid('version')
            return value
        },'versions')}
    }
    const page = args?.page
    if (!Number.isInteger(page) || page < 1 || page > 10) invalid('search page')
    if (operation === 'search') {
        const {field,term} = shape(args,['field','term','page'],'game search')
        return {field:choice(field,['search','creator'],'field'),term:query(term),page}
    }
    if (operation === 'forum') {
        const {mode,term} = shape(args,['mode','term','page'],'forum search')
        return {mode:choice(mode,['forum'],'mode'),term:query(term),page}
    }
    invalid('lookup')
}

const scalar = ['creator','version','engine','status','updated']
const lists = ['tags','aliases','prefixes']
function listing(record) {
    shape(record,['thread_id','title','cover',...scalar,...lists],'game')
    const result = {thread_id:member(record.thread_id), title:text(record.title,600)}
    for (const key of scalar) if (record[key] !== undefined) result[key] = text(record[key],400)
    for (const key of lists) if (record[key] !== undefined)
        result[key] = array(record[key],64,value => text(value,180),key)
    if (record.cover !== undefined) {
        if (typeof record.cover !== 'string' || record.cover.length > 2048 ||
            !/^https:\/\/(preview|attachments)\.f95zone\.to\/[^?#\\\s]+$/.test(record.cover)) invalid('game cover')
        result.cover = record.cover
    }
    return result
}

function creatorProfiles(profiles) {
    return [...new Set(array(profiles,16,value => {
        if (typeof value !== 'string' ||
            !/^(?:(?:patreon|subscribestar):[a-z0-9_-]{3,72}|itch:[a-z0-9][a-z0-9-]{2,62}|x:[a-z0-9_]{3,15})$/.test(value))
            invalid('creator profile')
        return value
    },'creator profiles'))]
}

function answer(request, data) {
    if (request.operation === 'member') return shape(data, [], 'member check')
    if (request.operation === 'search') {
        shape(data,['items'],'game results')
        return {items:array(data.items, 15, listing, 'game results')}
    }
    if (request.operation === 'forum') {
        const {items,more} = shape(data,['items','more'],'forum results')
        if (typeof more !== 'boolean') invalid('pagination')
        return {more, items:array(items,100,row => {
            if (!Array.isArray(row) || row.length !== 2) invalid('thread')
            return [member(row[0]),text(row[1],180)]
        }, 'threads')}
    }
    const {id,title,firstPostRead,clues} = shape(data,['id','title','firstPostRead','clues','profiles'],'thread results')
    if (id !== request.args.id || typeof firstPostRead !== 'boolean' || !clues || typeof clues !== 'object' ||
        Array.isArray(clues) || Object.keys(clues).length>40) invalid('thread details')
    const out = Object.create(null)
    for (const [key,lines] of Object.entries(clues)) {
        if (!/^[a-z0-9. ]{1,50}$/i.test(key)) invalid('edition')
        out[key] = array(lines,3,line => text(line,240),'edition clues')
    }
    const result = {id,title:text(title,600),firstPostRead,clues:out}
    if (data.profiles !== undefined) {
        if (!firstPostRead) invalid('creator profiles')
        result.profiles = creatorProfiles(data.profiles)
    }
    return result
}
const problem = value => choice(value,['login_required','site_challenge','rate_limited','member_mismatch',
    'member_unavailable','access_denied','provider_http_error','provider_error','parser_failure',
    'request_interrupted','unavailable','declined'],'lookup status')

module.exports = {nonce, member, command, answer, problem, creatorProfiles}
