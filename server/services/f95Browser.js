const {randomBytes} = require('node:crypto')
const {ApiError,invalid,shape,revision} = require('../utils/companionInput')
const {nonce,member,command,answer,problem,creatorProfiles} = require('./f95BrowserInput')
const Credit = require('../models/f95Credit')
const Device = require('../models/companionDevice')
const connection = require('./f95Connection')

// Only a pairing reference lives as long as its device grant. Lookup and handoff
// messages are transient on the Website's web process. A restart drops the work.
const offers = new Map(), listeners = new Map(), jobs = new Map()
const fresh = () => randomBytes(16).toString('hex')
const desktop = 'omnilist-desktop', browser = 'omnilist-browser'
const unavailable = {state:'unavailable'}
const changed = () => new ApiError(409,'connection_changed','Check the F95 connection again.')
const active = (ctx,clientId) => ({owner:ctx.owner,sessionVersion:ctx.version,clientId,state:'active',expiresAt:{$gt:new Date()}})
const room = (map,key) => {
    if (!map.has(key) && map.size >= 256) throw new ApiError(503,'busy','Browser assistance is busy.')
}
function expire(map,key,row,ms) {
    clearTimeout(row.timer)
    row.timer = setTimeout(() => {
        if (map.get(key) === row) map.delete(key)
        row.notify?.()
    },ms)
    row.timer.unref()
}
function remove(map,key) {
    const row = map.get(key)
    if (!row) return
    clearTimeout(row.timer)
    map.delete(key)
    row.notify?.()
}

function wait(row,ms,res) {
    if (row.notify) throw changed()
    return new Promise(resolve => {
        const done = () => {
            clearTimeout(timer)
            res.off('close',done)
            delete row.notify
            resolve()
        }
        const timer = setTimeout(done,ms)
        row.notify = done
        res.once('close',done)
        if (res.destroyed) done()
    })
}

async function grant(ctx, pair, browserId) {
    const row = await Device.findOne({...active(ctx,desktop),'f95Browser.browser':browserId,'f95Browser.pair':pair})
        .select('+f95Browser').lean()
    const approval = row?.f95Browser
    if (!approval) return null
    const [account,valid] = await Promise.all([connection.current(ctx.owner),
        Device.exists({...active(ctx,browser),_id:browserId})])
    if (!valid || !account.memberId || account.revision !== approval.revision) return null
    return {owner:ctx.owner,desktop:String(row._id),browser:browserId,pair,memberId:account.memberId}
}

async function start(ctx,{body}) {
    const input = shape(body,['revision','interactive','renew'],'browser check')
    if (input.renew !== undefined && !(input.renew === true && input.interactive)) invalid('renewal')
    if (typeof input.interactive !== 'boolean') invalid('interactive')
    const account = await connection.current(ctx.owner)
    if (account.revision !== revision(input.revision)) throw changed()
    const listener = listeners.get(ctx.id)
    if (!input.renew && listener?.owner === ctx.owner && listener.memberId === account.memberId &&
        await grant(ctx,listener.pair,listener.browser)) return {state:'available',pair:listener.pair}
    if (!input.interactive || !await Device.exists(active(ctx,browser))) return unavailable
    room(offers,ctx.id)
    remove(offers,ctx.id)
    const row = {owner:ctx.owner,desktop:ctx.id,revision:account.revision,id:fresh(),state:'opening',renew:input.renew}
    offers.set(ctx.id,row)
    expire(offers,ctx.id,row,12000)
    return {state:'open',id:row.id}
}

function offer(ctx,body) {
    const id = nonce(body.id)
    const row = [...offers.values()].find(o => o.owner === ctx.owner && o.id === id)
    if (!row) throw changed()
    return row
}
async function claim(ctx,{body}) {
    shape(body,['id','pair'],'browser detection')
    const row = offer(ctx,body)
    const account = await connection.current(ctx.owner)
    if (account.revision !== row.revision || !await Device.exists({...active(ctx,desktop),_id:row.desktop}) ||
        offers.get(row.desktop) !== row || row.state !== 'opening') throw changed()
    // Resume only a still-valid grant for this exact Desktop and browser.
    // A different device, explicit renewal or changed member requires approval.
    if (body.pair && !row.renew) {
        const existing = await grant(ctx,nonce(body.pair),ctx.id)
        if (offers.get(row.desktop)!==row || row.state!=='opening') throw changed()
        if (existing?.desktop===row.desktop && existing.memberId===account.memberId) {
            Object.assign(row,{browser:ctx.id,pair:existing.pair,memberId:account.memberId,
                next:account.revision,state:'ready',resuming:true})
            row.notify?.()
            return {state:'resuming',memberId:account.memberId}
        }
    }
    row.browser = ctx.id
    row.state = 'confirm'
    expire(offers,row.desktop,row,180000)
    row.notify?.()
    return {state:'confirm',memberId:account.memberId}
}

function cooldown(body) {
    if (body.retryAfter!==undefined && (!Number.isSafeInteger(body.retryAfter) ||
        body.retryAfter < 0 || body.retryAfter > 86400 || body.failure!=='rate_limited')) invalid('cooldown')
    return body.retryAfter
}

async function decide(ctx,{body}) {
    shape(body,['id','memberId','failure','retryAfter'],'browser approval')
    const retryAfter = cooldown(body)
    const row = offer(ctx,body)
    if (row.browser !== ctx.id || row.state !== 'confirm') throw changed()
    if (body.failure !== undefined) {
        if (body.memberId !== undefined) invalid('browser approval')
        row.state = problem(body.failure)
        row.retryAfter = retryAfter
        row.notify?.()
        return {state:row.state}
    }
    const memberId = member(body.memberId)
    const account = await connection.current(ctx.owner)
    if (account.revision !== row.revision || (account.memberId && account.memberId !== memberId) ||
        !await Device.exists({...active(ctx,desktop),_id:row.desktop}) || offers.get(row.desktop)!==row ||
        row.state!=='confirm') throw changed()
    // Wait for the native member confirmation before recording any pairing.
    const pair = fresh(), next = account.memberId ? row.revision : row.revision + 1
    Object.assign(row,{state:'ready',pair,memberId,next})
    row.notify?.()
    return {state:'ready',pair,memberId,revision:next}
}

async function activate(ctx,{body}) {
    shape(body,['id','pair'],'confirmation')
    const row = offer(ctx,body)
    if (row.desktop!==ctx.id || row.pair!==nonce(body.pair) || row.state!=='ready') throw changed()
    const account = await connection.current(ctx.owner)
    if (account.revision!==row.next || account.memberId!==row.memberId ||
        !await Device.exists({...active(ctx,browser),_id:row.browser}) || offers.get(ctx.id)!==row ||
        row.state!=='ready') throw changed()
    row.state = 'authorizing'
    if (row.resuming) {
        const current = await grant(ctx,row.pair,row.browser)
        if (current?.desktop!==ctx.id || current.memberId!==row.memberId || offers.get(ctx.id)!==row) throw changed()
        remove(offers,ctx.id)
        return {state:'active'}
    }
    const ref = {browser:row.browser,revision:row.next,pair:row.pair}
    const result = await Device.updateOne({...active(ctx,desktop),_id:ctx.id},{$set:{f95Browser:ref}})
    if (!result.modifiedCount || offers.get(ctx.id)!==row) {
        await Device.updateOne({_id:ctx.id,'f95Browser.pair':row.pair},{$unset:{f95Browser:1}})
        throw changed()
    }
    remove(listeners,ctx.id)
    remove(jobs,ctx.id)
    remove(offers,ctx.id)
    return {state:'active'}
}

async function status(ctx,{body},res) {
    shape(body,['id'],'browser step')
    const row = offers.get(ctx.id)
    if (!row || row.id!==nonce(body.id) || row.owner!==ctx.owner) return unavailable
    if (['opening','confirm','authorizing'].includes(row.state)) await wait(row,1200,res)
    if (offers.get(ctx.id)!==row) return unavailable
    if (['opening','confirm','authorizing'].includes(row.state)) return {state:row.state}
    if (row.state!=='ready') remove(offers,ctx.id)
    return {state:row.state, memberId:row.memberId, pair:row.pair, retryAfter:row.retryAfter}
}

async function revoke(ctx,pair) {
    const row = await Device.findOneAndUpdate({...active(ctx,desktop),'f95Browser.browser':ctx.id,'f95Browser.pair':pair},
        {$unset:{f95Browser:1}}).select('+f95Browser').lean()
    if (row?.f95Browser) {
        const id = String(row._id)
        if (listeners.get(id)?.pair === pair) remove(listeners,id)
        if (jobs.get(id)?.pair === pair) remove(jobs,id)
    }
    return unavailable
}

async function listen(ctx,{body},res) {
    shape(body,['pair'],'browser listener')
    const pair = nonce(body.pair)
    const link = await grant(ctx,pair,ctx.id)
    if (!link) {
        const pending = [...offers.values()].some(o => o.browser===ctx.id && o.pair===pair && o.owner===ctx.owner)
        return pending ? {state:'pending'} : unavailable
    }
    const id = link.desktop
    room(listeners,id)
    remove(listeners,id)
    listeners.set(id,link)
    // Stay within both Heroku's router timeout and the MV3 fetch limit.
    expire(listeners,id,link,26000)
    if (!jobs.get(id)?.input) await wait(link,21000,res)
    if (res.destroyed && listeners.get(id)===link) remove(listeners,id)
    if (listeners.get(id)!==link || res.destroyed) return {state:'idle'}
    const job = jobs.get(id)
    if (!job?.input || job.pair!==pair || job.browser!==ctx.id) {
        // After an empty response the extension may park until the next handoff.
        remove(listeners,id)
        return {state:'idle'}
    }
    const allowed = await grant(ctx,pair,ctx.id)
    if (!allowed || allowed.memberId!==link.memberId || listeners.get(id)!==link ||
        jobs.get(id)!==job || !job.input || res.destroyed) return {state:'idle'}
    const request = job.input
    delete job.input
    job.sent = true
    return {state:'lookup',id:job.id,memberId:link.memberId,...request}
}

// The in-app webview can read the same developer line without a paired browser.
async function credit(ctx,{body}) {
    const {memberId,id,profiles} = shape(body,['memberId','id','profiles'],'creator evidence')
    const account = await connection.current(ctx.owner)
    if (account.memberId !== member(memberId)) throw changed()
    const checked = creatorProfiles(profiles)
    if (!checked.length) invalid('creator profiles')
    await Credit.updateOne({_id:member(id)},{$set:{profiles:checked,observedAt:new Date()}},{upsert:true})
    return {state:'received'}
}

async function result(ctx,{body}) {
    shape(body,['pair','id','data','failure','memberId','retryAfter'],'browser result')
    const pair = nonce(body.pair), id = nonce(body.id)
    const link = await grant(ctx,pair,ctx.id)
    const job = link && jobs.get(link.desktop)
    if (!job || job.browser!==ctx.id || job.id!==id || job.pair!==pair || !job.sent || job.response) throw changed()
    if (body.failure!==undefined) {
        if (body.data!==undefined || body.memberId!==undefined) invalid('browser error')
        job.response = {state:problem(body.failure),retryAfter:cooldown(body)}
    } else {
        if (member(body.memberId)!==link.memberId || body.retryAfter!==undefined) throw changed()
        const data = answer(job,body.data)
        if (job.operation === 'thread' && data.profiles?.length) {
            await Credit.updateOne({_id:data.id},{$set:{profiles:data.profiles,observedAt:new Date()}},{upsert:true})
            if (jobs.get(link.desktop)!==job || job.response) throw changed()
        }
        job.response = {state:'ready',memberId:link.memberId,data}
    }
    job.notify?.()
    return {state:'received'}
}

async function deliver(ctx,job,res) {
    if (!job.response) await wait(job,1700,res)
    if (jobs.get(ctx.id)!==job) return unavailable
    if (!job.sent && !job.response) {
        remove(jobs,ctx.id)
        return unavailable
    }
    if (!job.response) return {state:'waiting',id:job.id}
    remove(jobs,ctx.id)
    const link = await grant(ctx,job.pair,job.browser)
    return link?.desktop===ctx.id ? job.response : unavailable
}

async function lookup(ctx,{body},res) {
    shape(body,['pair','operation','args'],'lookup')
    const pair = nonce(body.pair)
    const args = command(body.operation,body.args)
    const listener = listeners.get(ctx.id)
    if (listener?.pair!==pair || listener.owner!==ctx.owner) return unavailable
    const link = await grant(ctx,pair,listener.browser)
    if (link?.desktop!==ctx.id || listeners.get(ctx.id)?.pair!==pair) return unavailable
    room(jobs,ctx.id)
    if (jobs.has(ctx.id)) throw changed()
    const job = {...link,id:fresh(),operation:body.operation,args,input:{operation:body.operation,args}}
    jobs.set(ctx.id,job)
    expire(jobs,ctx.id,job,24000)
    listeners.get(ctx.id).notify?.()
    return deliver(ctx,job,res)
}
async function poll(ctx,{body},res) {
    shape(body,['id'],'poll')
    const job = jobs.get(ctx.id)
    if (!job || job.id!==nonce(body.id) || job.owner!==ctx.owner) return unavailable
    return deliver(ctx,job,res)
}
async function cancel(ctx,{body}) {
    shape(body,['id'],'cancel')
    const id = nonce(body.id)
    for (const map of [offers,jobs]) if (map.get(ctx.id)?.id===id) remove(map,ctx.id)
    return {state:'cancelled'}
}
async function stop(ctx,{body}) {
    shape(body,['pair'],'disable')
    return revoke(ctx,nonce(body.pair))
}

const actions = {credit,start,status,activate,lookup,poll,cancel,claim,decide,listen,result,stop}
async function handle(req,res) {
    const name = req.params.action
    if (!Object.hasOwn(actions,name)) invalid('browser operation')
    const required = ['start','status','activate','lookup','poll','cancel','credit'].includes(name) ? desktop : browser
    if (req.companionSession?.clientId!==required)
        throw new ApiError(403,'insufficient_scope','An approved device of the correct type is required.')
    const ctx = {id:String(req.companionSession._id),owner:String(req.account._id),version:req.user.sessionVersion}
    const reply = await actions[name](ctx,req,res)
    if (!res.destroyed) res.json(reply)
}
module.exports = {handle}
