const {isDeepStrictEqual} = require('node:util')
const {PrivateReading,Receipt} = require('../models/companion')
const {hash} = require('../utils/discoveryInput')
const {shape,revision,ApiError} = require('../utils/companionInput')
const {readingLink} = require('../utils/privateLibraryInput')
const {readingKinds} = require('../utils/companionInput')
const Item = require('../models/mediaListItem')
const Entity = require('../models/catalogEntity')
const places = require('./readingPlaces')
const {catalogUrl} = require('../utils/readerLocation')
const {transaction,fenceReadingDevice} = require('./companion')

const project = doc => ({
    id:String(doc._id),tags:[],...doc.entry,revision:doc.revision,capturedAt:new Date(doc.capturedAt).toISOString(),
})

async function list(owner,after) {
    const records = await PrivateReading.find({owner,...(after && {_id:{$gt:after}})}).sort('_id').limit(51).lean()
    return {ownerId:owner,rows:records.slice(0,50).filter(row=>!catalogUrl(row.entry.url)).map(project),next:records.length>50 ? String(records[49]._id) : null}
}

async function save(owner,device,key,body) {
    const {baseRevision=0,...fields} = shape(body,['baseRevision','title','url','chapter','tags','readAt','author','description'],'reading link')
    revision(baseRevision)
    const supplied = readingLink(fields)
    const digest = hash({mode:'private-reading-link',baseRevision,supplied})
    return transaction(owner,async ({session})=>{
        if(device)await fenceReadingDevice(owner,device,session)
        const receipt = await Receipt.findOne({owner,key}).session(session).lean()
        if(receipt) {
            if(receipt.digest !== digest)throw new ApiError(409,'idempotency_conflict','This key belongs to another request.')
            return receipt.response
        }
        const filter = {owner,digest:hash(supplied.url)}
        const current = await PrivateReading.findOne(filter).session(session).lean()
        const entry = {tags:[],...current?.entry,...supplied}
        let doc = current
        if(!current || !isDeepStrictEqual(current.entry,entry)) {
            if((current?.revision ?? 0)!==baseRevision)throw new ApiError(409,'changed_link','Reload this saved link before editing it.')
            doc = await PrivateReading.findOneAndUpdate(filter,{$set:{entry,revision:baseRevision+1},$setOnInsert:{capturedAt:new Date()}},
                {upsert:true,new:true,runValidators:true,session}).lean()
        }
        const response={ownerId:owner,row:project(doc)}
        await Receipt.create([{owner,key,digest,response}],{session})
        return response
    })
}
async function shelf(owner,after) {
    const records=await Item.find({user:owner,mediaType:{$in:readingKinds},...(after&&{_id:{$gt:after}})})
        .select('title status progress catalogEntityId +mediaIdentityId +privateExactResume +personalTags +companion')
        .sort('_id').limit(51).lean()
    const page=records.slice(0,50)
    const saved=await places.overview(owner,page)
    const mediaId=r=>r.catalogEntityId??r.mediaIdentityId
    const works=await Entity.find({_id:{$in:page.map(mediaId).filter(Boolean)},mergedInto:null,
        $or:[{provisionalOwner:null},{provisionalOwner:owner}]}).select('title aliases snapshot.genres snapshot.description publication').lean()
    const byId=new Map(works.map(w=>[String(w._id),w]))
    const rows=page.map(row=>{
        const id=String(row._id),work=byId.get(String(mediaId(row))),source=saved.get(id)
        const fallback=work && places.exactResume(row).resume
        const url=source?.url??(!source&&fallback?.url)
        const genres=Array.isArray(work?.snapshot?.genres)?work.snapshot.genres.filter(g=>typeof g==='string'):[]
        return {id,title:row.title,status:row.status,mediaId:work?String(work._id):null,
            aliases:(work?.aliases??[]).map(a=>a.title).filter(Boolean),tags:[...new Set([...(row.personalTags??[]),...genres])],
            chapter:source?.chapter??row.companion?.resumeChapter??fallback?.chapter,
            completedChapter:row.companion?.completedChapter,sourceCount:source?.sourceCount??0,
            resolution:source?.resolution??'unknown',...(typeof url==='string'&&url.startsWith('https://')&&{url}),
            ...(typeof work?.snapshot?.description==='string'&&{description:work.snapshot.description.slice(0,3000)})}
    })
    return {ownerId:owner,rows,next:records.length>50?rows.at(-1).id:null}
}
module.exports={list,save,shelf}
