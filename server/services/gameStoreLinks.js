const Source=require('../models/entitySource')
const {verifiedGameSource}=require('./gamePageDetails')

// A single explicit Steam store URL can resolve a second catalogue hit.
// Never equate editions by title, or pick a winner among ambiguous mappings.
async function storeLinks(source,records){
    if(!records.length)return new Map()
    const ids=records.map(r=>r.externalId)
    const steamIds=source==='STEAM'?ids:records.map(r=>r.metadata?.steamAppId).filter(Boolean)
    const candidates=await Source.find({$or:[{source,externalId:{$in:ids}},
        ...(steamIds.length?[{source:'STEAM',externalId:{$in:steamIds}},
            {source:'IGDB','metadata.steamAppId':{$in:steamIds}}]:[])]})
        .select('entityId source externalId url lastSuccessAt metadata.title metadata.steamAppId').lean()
    const result=new Map()
    for(const record of records){
        const direct=candidates.find(c=>c.source===source && c.externalId===record.externalId)
        const steam=source==='STEAM'?record.externalId:record.metadata?.steamAppId
        const matches=steam?candidates.filter(c=>verifiedGameSource(c) &&
            (source==='STEAM'?c.source==='IGDB' && c.metadata.steamAppId===steam:
                c.source==='STEAM' && c.externalId===steam)):[]
        if(direct || matches.length===1)result.set(record.externalId,(direct||matches[0]).entityId)
    }
    return result
}
module.exports={storeLinks}
