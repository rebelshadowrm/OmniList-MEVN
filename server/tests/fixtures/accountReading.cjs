const assert = require('node:assert/strict')
const mongoose = require('mongoose')
const Item = require('../../models/mediaListItem')
const Entity = require('../../models/catalogEntity')
const {Reference} = require('../../models/companion')
const {canonicalEntityRef} = require('../../utils/entityRef')
const {catalogTitleKeys} = require('../../services/companionCatalog')

// Model the binding shape produced by list imports, without looking up any live titles.
async function seedReading(owner, entries) {
    assert.equal(mongoose.connection.host,'127.0.0.1')
    assert.equal(mongoose.connection.name,'omnilist_recovery_disposable')
    const works = await Entity.insertMany(entries.map(({title,kind='MANGA',format,chapterCount,publishedComplete,creators=[]})=>({
        title,kind,titleKeys:catalogTitleKeys(kind,title),workState:'identified',identityRevision:1,
        publication:{format:format??kind,status:publishedComplete?'finished':'ongoing',editionDetails:{
            creators,creatorCredits:creators.map(name=>({name,role:'writer'})),
            ...(chapterCount && {chapterCount,chapterCountBasis:'publisher-series-total'}),
        }},
    })))
    const references = entries.map(({kind='MANGA',anilistId},i)=>canonicalEntityRef({
        provider:anilistId?'ANILIST':'OMNILIST',domain:kind,externalId:anilistId?String(anilistId):works[i].id,
    }))
    const shared = references.flatMap((ref,i)=>ref.provider==='ANILIST'?[{...ref,owner:null,mediaId:works[i]._id}]:[])
    if (shared.length) await Reference.insertMany(shared)
    const items=await Item.insertMany(entries.map(({title,kind='MANGA',format,status='planning',progress=-1,rating=-1,
        chapterCount=-1,lastReadAt},i)=>({
        user:owner,catalogEntityId:works[i]._id,mediaIdentityId:works[i]._id,mediaType:kind,title,status,rating,
        format:format??kind,companionPrivate:true,progress,progressUnit:'chapters',progressTotal:chapterCount,
        source:references[i].provider,entityRef:references[i],externalId:references[i].externalId,
        ...(lastReadAt && {companion:{lastReadAt}}),
    })))
    return items.map((item,i)=>({mediaId:works[i].id,trackingId:item.id}))
}

module.exports={seedReading}
