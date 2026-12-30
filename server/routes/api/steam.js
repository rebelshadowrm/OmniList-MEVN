const express = require('express')
const {text} = require('../../utils/gameInput')
const {browseOptions} = require('../../services/gameBrowse')
const catalog = require('../../services/gameCatalog')
const steam = require('../../providers/steam')

module.exports = function steamRoutes(wrap) {
    const router=express.Router()
    router.get('/sources/steam/search',wrap(async(req,res)=>{
        const search=text(req.query.search ?? '',200,'search')
        const page=Math.min(1000,Math.max(1,Number.parseInt(req.query.page,10) || 1))
        const data=await steam.browse({search,page,includeAdult:req.query.includeAdult==='true',
            ...browseOptions(req.query)})
        const saved=await catalog.Source.distinct('externalId',{source:'STEAM',externalId:{$in:data.results.map(row=>row.externalId)}})
        res.json({...data,results:data.results.filter(row=>!saved.includes(row.externalId))})
    }))
    router.get(/^\/games\/steam-([1-9]\d{0,9})$/,wrap(async(req,res)=>{
        const externalId=req.params[0]
        const includeAdult=req.query.includeAdult==='true'
        const linked=await catalog.Source.findOne({source:'STEAM',externalId}).select('entityId').lean()
        if (linked) return res.json(await catalog.gameDetail(linked.entityId,{includeAdult}))
        const record=await steam.detail(externalId,{allAges:!includeAdult})
        const {title,developer,description,image}=record.metadata
        res.json({id:'steam-'+externalId,providerPreview:true,coverImage:{large:image},mediaType:'GAME',source:'STEAM',
            title:{english:title,userPreferred:title},description,developer,classifications:[],
            sources:[{...record,metadata:{...record.metadata,image:undefined}}]})
    }))
    return router
}
