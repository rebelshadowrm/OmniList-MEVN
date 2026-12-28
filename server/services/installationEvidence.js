// A package credit is evidence about one verified work, never a developer-wide alias.
const {createHash} = require('node:crypto')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const Item = require('../models/mediaListItem')
const User = require('../models/user/user')
const {array,shape,invalid,id,gameKinds} = require('../utils/companionInput')
const {discoveryText} = require('../utils/gameInput')
const {verifiedGameSource} = require('./gamePageDetails')

const digest = text => createHash('sha256').update(text).digest('hex')
const who = owner => digest('install-credit:'+owner)
const key = s => (s || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ')
function label(value,max) {
    if (value == null) return
    let result
    try {result=discoveryText(value,'game credit',max)} catch {invalid('game credit')}
    if (/[\\/@<>=]|(?:token|cookie|password)\s*:/i.test(result) ||
        /^(?:unknown|unidentified game|developer|default\s*company|studio|unity|none|anonymous)$/i.test(result) ||
        !/[\p{L}\p{N}]/u.test(result)) invalid('game credit')
    return result
}
function parse(value) {
    const {mediaId,slot,withdraw,trackingId,thread,title,developer,steamId}=shape(value,
        ['mediaId','slot','withdraw','trackingId','thread','title','developer','steamId'],'approved installation')
    if (typeof slot!=='string' || !/^[a-f0-9]{64}$/.test(slot)) invalid('observation')
    if (withdraw===true && Object.keys(value).length===3) return {mediaId:id(mediaId),slot,withdraw}
    if (withdraw!==undefined || typeof thread!=='string' || !/^[1-9]\d{0,15}$/.test(thread) ||
        steamId!=null && (typeof steamId!=='string' || !/^[1-9]\d{2,9}$/.test(steamId) || steamId==='480' || +steamId>4294967295) ||
        !title && !developer) invalid('approved game')
    return {mediaId:id(mediaId),slot,trackingId:id(trackingId),thread,
        title:label(title,200),developer:label(developer,160),steamId:steamId || undefined}
}
const valid = (sources,thread) => sources.length===1 && sources[0].externalId===thread &&
    verifiedGameSource(sources[0]) && !sources[0].metadata.historical
async function record(owner,body) {
    const rows=array(shape(body,['rows'],'approvals').rows,25,parse,'approvals')
    if (!rows.length) invalid('approvals')
    const contributor=who(owner)
    const trusted=!!await User.exists({_id:owner,role:'ADMIN',status:{$in:['OK',null]}})
    let results
    await Entity.db.transaction(async session=>{
        results=[]
        for (const row of rows) {
            const {mediaId,slot,thread,trackingId,title,developer,steamId}=row
            const filter={_id:mediaId}
            if (row.withdraw) {
                await Entity.updateOne({...filter,installEvidence:{$elemMatch:{contributor,slot}}},
                    {$pull:{installEvidence:{contributor,slot}}},{session,timestamps:false})
                results.push('withdrawn')
                continue
            }
            results.push('pending')
            if (!await Item.exists({_id:trackingId,user:owner,catalogEntityId:mediaId,companionPrivate:{$ne:true}}).session(session)) continue
            const page=await Entity.findOne({...filter,mergedInto:null,provisionalOwner:null,kind:{$in:gameKinds}})
                .select('title +installEvidence').session(session).lean()
            if (!page) continue
            const sources=await Source.find({entityId:mediaId,source:'F95'}).limit(2).session(session).lean()
            if (!valid(sources,thread)) continue
            const meta=sources[0].metadata
            const old=page.installEvidence || []
            const next=old.filter(e=>e.contributor!==contributor || e.slot!==slot)
            const changed=title && key(title)!==key(meta.title) || developer && key(developer)!==key(meta.developer) || steamId
            if (changed) {
                if (next.length>=100 || next.filter(e=>e.contributor===contributor).length>=12) continue
                next.push({contributor,slot,thread,trusted,title,developer,steamId})
            }
            if (changed || next.length!==old.length) {
                await Entity.updateOne(filter,{$set:{installEvidence:next}},{session,timestamps:false})
            }
            results[results.length-1]=changed?'recorded':'unchanged'
        }
    })
    return {revision:1,ownerId:String(owner),results}
}

// Other users benefit from maintainer approvals or independent agreement.
// Never publish an account identifier, machine identifier or tracking handle.
function credits(page,sources,owner) {
    const records=sources.filter(s=>s.source==='F95')
    const groups=new Map()
    for (const e of page.installEvidence || []) {
        if (!valid(records,e.thread)) continue
        const pair=JSON.stringify([key(e.title),key(e.developer),e.steamId])
        if (!groups.has(pair)) groups.set(pair,{example:e,owners:new Set(),approved:false})
        const group=groups.get(pair)
        group.owners.add(e.contributor)
        if (e.trusted || owner && who(owner)===e.contributor) group.approved=true
    }
    return [...groups.values()].filter(g=>g.approved || g.owners.size>=2)
        .map(({example:{title,developer,thread,steamId}})=>({title,developer,thread,steamId}))
}
module.exports={record,credits}
