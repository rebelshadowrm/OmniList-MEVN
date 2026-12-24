const Connection = require('../models/f95Connection')
const {ApiError,invalid,shape} = require('../utils/companionInput')

function changed() {
    return new ApiError(409,'connection_changed','The F95 connection changed. Refresh it and try again.')
}

function state(owner, row) {
    return {ownerId:String(owner),revision:row?.revision ?? 0, memberId:row?.memberId ?? null,
        linkedAt:row?.linkedAt ?? null, checkedAt:row?.checkedAt ?? null}
}

function input(body, unlink=false) {
    const {revision,memberId} = shape(body,unlink ? ['revision'] : ['revision','memberId'],'F95 connection')
    if (!Number.isSafeInteger(revision) || revision < 0) invalid('connection revision')
    if (!unlink && (typeof memberId !== 'string' || !/^[1-9][0-9]{0,15}$/.test(memberId))) invalid('F95 member')
    return {revision,memberId}
}

async function current(owner) {
    return state(owner,await Connection.findById(owner).lean())
}

// Only an approved Desktop can report the member shown by its signed-in
// browser. That observation grants no permissions or ownership of F95 data.
async function link(owner, body) {
    const {revision,memberId} = input(body)
    const now = new Date()
    try {
        const row = await Connection.findOneAndUpdate(
            {_id:owner,revision,memberId:{$exists:false}},
            {$set:{memberId,linkedAt:now,checkedAt:now},$inc:{revision:1}},
            {new:true,upsert:revision === 0,setDefaultsOnInsert:false}
        ).lean()
        if (!row) throw changed()
        return state(owner,row)
    } catch (error) {
        if (error.code === 11000) throw changed()
        throw error
    }
}

async function check(owner, body) {
    const {revision,memberId} = input(body)
    const row = await Connection.findOneAndUpdate({_id:owner,revision,memberId},
        {$set:{checkedAt:new Date()}}, {new:true}).lean()
    if (!row) throw changed()
    return state(owner,row)
}

async function unlink(owner, body) {
    const {revision} = input(body,true)
    const row = await Connection.findOneAndUpdate({_id:owner,revision,memberId:{$exists:true}},
        {$unset:{memberId:1,linkedAt:1,checkedAt:1},$inc:{revision:1}}, {new:true}).lean()
    if (!row) throw changed()
    return state(owner,row)
}

module.exports = {current,link,check,unlink}
