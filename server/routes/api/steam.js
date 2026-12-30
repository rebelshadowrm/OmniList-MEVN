const express = require('express')
const {text} = require('../../utils/gameInput')
const {browseOptions} = require('../../services/gameBrowse')
const catalog = require('../../services/gameCatalog')
const providers={steam:require('../../providers/steam'),igdb:require('../../providers/igdb')}
const {storeLinks}=require('../../services/gameStoreLinks')
const {publicUrl}=require('../../providers/igdb')

module.exports = function steamRoutes(wrap) {
    const router=express.Router()
    router.get(/^\/sources\/(steam|igdb)\/search$/,wrap(async(req,res)=>{
        const search=text(req.query.search ?? '',200,'search')
        const page=Math.min(1000,Math.max(1,Number.parseInt(req.query.page,10) || 1))
        const source=req.params[0].toUpperCase()
        const data=await providers[req.params[0]].browse({search,page,includeAdult:req.query.includeAdult==='true',
            ...browseOptions(req.query)})
        const saved=await storeLinks(source,data.results)
        const direct=req.query.direct==='true'
        const available=new Map()
        if(direct && saved.size){
            const games=await catalog.Entity.find({_id:{$in:[...saved.values()]},mergedInto:null,provisionalOwner:null,
                kind:'GAME',classifications:{$nin:['VN','AVN']},...(req.query.includeAdult!=='true' && {adult:'non-adult'})}).lean()
            const sources=await catalog.Source.find({entityId:{$in:games.map(g=>g._id)}}).lean()
            for(const game of games){
                const row=catalog.summarize(game,sources.filter(s=>String(s.entityId)===String(game._id)),
                    {includeAdult:req.query.includeAdult==='true'})
                if(!row.classifications.some(c=>c==='VN'||c==='AVN'))available.set(row.id,row)
            }
        }
        res.json({...data,results:data.results.flatMap(row=>{
            const id=saved.get(row.externalId)
            if(!id)return [{...row,url:publicUrl(row)}]
            const game=available.get(String(id))
            return game?[game]:[]
        })})
    }))
    router.get(/^\/games\/(steam|igdb)-([1-9]\d{0,9})$/,wrap(async(req,res)=>{
        const externalId=req.params[1],source=req.params[0].toUpperCase()
        const includeAdult=req.query.includeAdult==='true'
        const linked=await catalog.Source.findOne({source,externalId}).select('entityId').lean()
        if (linked) return res.json(await catalog.gameDetail(linked.entityId,{includeAdult}))
        const record=await providers[req.params[0]].detail(externalId,{allAges:!includeAdult})
        const existing=(await storeLinks(source,[record])).get(externalId)
        if(existing)return res.json(await catalog.gameDetail(existing,{includeAdult}))
        const {title,developer,description,image}=record.metadata
        res.json({id:req.params[0]+'-'+externalId,providerPreview:true,coverImage:{large:image},mediaType:'GAME',source,
            title:{english:title,userPreferred:title},description,developer,classifications:[],
            sources:[{...record,url:publicUrl(record),metadata:{...record.metadata,image:undefined}}]})
    }))
    return router
}
