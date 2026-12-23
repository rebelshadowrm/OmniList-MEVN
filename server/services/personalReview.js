const {isDeepStrictEqual}=require('node:util')
const {PersonalDecision,PrivateReading,Receipt}=require('../models/companion')
const {Observation}=require('../models/discovery')
const {transaction}=require('./companion')
const {mergeDetails,project,storeCard}=require('./privateGameCards')
const {hash}=require('../utils/discoveryInput')
const {ApiError}=require('../utils/companionInput')
const {parse}=require('../utils/personalReview')
const {linkFor}=require('../../shared/companion/v1/private-review.mjs')
const {catalogUrl}=require('../utils/readerLocation')
const conflict=()=>new ApiError(409,'changed_review','This source has a different decision or conflicting evidence. Reload and review it separately.')

const view=row=>({id:String(row._id),record:row.record,state:row.state,revision:row.revision,...(row.target&&{target:row.target})})
async function list(owner,after){
    const rows=await PersonalDecision.find({owner,...(after&&{_id:{$gt:after}})}).sort('_id').limit(51).lean()
    return {ownerId:owner,rows:rows.slice(0,50).filter(row=>row.record.source!=='reading'||!catalogUrl(row.record.url)).map(view),
        next:rows.length>50?String(rows[49]._id):null}
}

// Preserve an already edited reading link. A decision never supplies a reading
// time, personal rating or public catalog association.
async function reading(owner,session,record,option){
    const {url,title,chapter,capturedAt}=record
    const author=record.credit??option?.credit
    const entry={url,title,tags:[],...(chapter&&{chapter}),...(author&&{author})}
    await PrivateReading.updateOne({owner,digest:hash(url)},{$setOnInsert:{entry,revision:1,capturedAt}},
        {session,upsert:true,runValidators:true})
}
async function game(owner,session,record,target,option){
    const id=target.externalId
    const filter={user:owner,key:'F95:'+id}
    const prior=await Observation.findOne(filter).select('+card').session(session).lean()
    if(prior&&(prior.kind!=='discovered'||prior.threadId!==id||prior.decision==='rejected'||prior.state==='ignored'))throw conflict()
    const title=option?.title??record.title
    const developer=option?.credit??record.credit
    const aliases=[...new Set([record.title,...(record.aliases??[])].filter(a=>a!==title))].slice(0,40)
    // A package's version is not a release check. An inventory suggestion
    // contributes an identity only, never an installation or an update.
    const version=record.source==='archive'?record.version:undefined
    const capture={title,aliases,capturedAt:record.capturedAt,...(developer&&{developer}),...(version&&{version})}
    if(prior){
        const [evidence]=await project(owner,[prior],session)
        if(evidence.conflict)throw conflict()
        const card=prior.card??{}
        const merged=mergeDetails(capture,card.capture)
        await storeCard(owner,session,prior,{...card,capture:merged})
        if(prior.state==='discovered')await Observation.updateOne(filter,{$set:{state:'watchlist'},$inc:{revision:1}},{session})
    }else{
        const [doc]=await Observation.create([{...filter,title,kind:'discovered',state:'watchlist',threadId:id,
            provider:'F95',providerId:id,card:{capture},revision:1}],{session})
        const [evidence]=await project(owner,[doc.toObject()],session)
        if(evidence.conflict)throw conflict()
    }
}
async function save(owner,key,body){
    const {action,changes}=parse(body)
    const digest=hash({mode:'private-review',action,changes})
    return transaction(owner,async ({session})=>{
        const prior=await Receipt.findOne({owner,key}).session(session).lean()
        if(prior){
            if(prior.digest!==digest)throw new ApiError(409,'idempotency_conflict','This key belongs to another operation.')
            return prior.response
        }
        const rows=[]
        for(const {record,baseRevision,target} of changes){
            const filter={owner,key:record.key}
            const current=await PersonalDecision.findOne(filter).session(session).lean()
            const state=action==='approve'?'approved':'deferred'
            if(current&&current.state===state&&isDeepStrictEqual(current.record,record)&&isDeepStrictEqual(current.target,target)){
                rows.push(view(current))
                continue
            }
            if((current?.revision??0)!==baseRevision||current&&
                (current.state==='approved'||current.record.source!==record.source||current.record.url!==record.url||
                    current.record.threadId!==record.threadId||current.record.title!==record.title))throw conflict()
            if(target){
                const option=record.candidates.find(c=>linkFor(c)===linkFor(target))
                if(record.source==='reading')await reading(owner,session,record,option)
                else await game(owner,session,record,target,option)
            }
            const doc=await PersonalDecision.findOneAndUpdate(filter,{$set:{record,state,revision:baseRevision+1,...(target&&{target})}},
                {session,runValidators:true,upsert:true,new:true}).lean()
            rows.push(view(doc))
        }
        const response={ownerId:owner,rows}
        await Receipt.create([{owner,key,digest,response}],{session})
        return response
    })
}
module.exports={list,save}
