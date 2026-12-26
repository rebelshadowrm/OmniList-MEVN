const {publicImage} = require('./pageArtwork')
const {catalogRef} = require('../utils/entityRef')
const {Page} = require('../models/pageArchive')
const {publicText} = require('../utils/readingTitle')

const supported = provider=>['KITSU','MANGAUPDATES'].includes(provider)
function text(value,limit=160) {
    if (typeof value!=='string') return
    try { return publicText(value.replace(/\s+/g,' ').trim().slice(0,limit),limit) } catch { return }
}
function date(raw) {
    const [,year,month,day]=/^(\d{4})(?:-(\d\d)-(\d\d))?$/.exec(String(raw??''))??[]
    if (!year) return
    return {year:Number(year),month:month?Number(month):null,day:day?Number(day):null}
}
const terms=items=>Array.isArray(items)?[...new Set(items.slice(0,80).map(row=>text(row?.genre??row?.category??row?.name??row,80)).filter(Boolean))]:[]

// Only public fields of a fetched record with a matching provider and ID.
function recordDetail(provider,payload) {
    const kitsu=provider==='KITSU'
    const row=kitsu?payload.data.attributes:payload
    const image=publicImage(kitsu?row.posterImage?.large??row.posterImage?.original:row.image?.url?.original??row.image?.url?.thumb)
    const banner=kitsu?publicImage(row.coverImage?.large??row.coverImage?.original):undefined
    const score=Number(kitsu?row.averageRating:row.bayesian_rating??row.rating)
    // The most recent release can have gaps or use edition-specific labels.
    // It is not a published chapter count for this edition.
    const chapters=Number(row.chapterCount),volumes=Number(row.volumeCount)
    const genres=terms(row.genres),tags=terms(row.categories)
    return JSON.parse(JSON.stringify({description:text(row.synopsis??row.description,30000),status:text(row.status,140),
        startDate:date(row.startDate??row.year),endDate:date(row.endDate),
        ...(image&&{coverImage:{large:image}}),...(banner&&{bannerImage:banner}),
        ...(score>0&&score<=(kitsu?100:10)&&{averageScore:kitsu?score:score*10}),
        ...(Number.isSafeInteger(chapters)&&chapters>0&&{chapters,progressTotal:chapters}),
        ...(Number.isSafeInteger(volumes)&&volumes>0&&{volumes}),
        ...(genres.length&&{genres}),...(tags.length&&{tags:tags.map(name=>({name}))})}))
}

function detail(item) {
    const ref=catalogRef({provider:item.provider,domain:item.kind,externalId:item.externalId})
    const title=text(item.title,500)
    const names=(item.aliases??[]).map(row=>text(row.title??row,500)).filter(Boolean)
    const creators=(item.creators??[]).map(row=>({name:text(row.name,120),role:text(row.role,64)})).filter(row=>row.name)
    return {id:ref.externalId,source:ref.provider,entityRef:ref,mediaType:ref.domain,title:{english:title,userPreferred:title},
        synonyms:names,creators,description:text(item.synopsis,4000),format:text(item.format,80),
        progressUnit:'chapters',...item.pageDetail,
        mediaFacts:(item.publishers??[]).map(p=>({title:text(p.role,64)??'Publisher',value:text(p.name)})).filter(p=>p.value)}
}

async function load(ref) {
    const providers=require('./readingBatchProviders').configuredProviders()
    if (!providers.includes(ref.provider)) throw Error('Reading provider not enabled')
    const cooldown=await require('../models/readingProviderCooldown').exists({_id:ref.provider,until:{$gt:new Date()}})
    if (cooldown) throw Error('Reading provider cooling down')
    const reply=await require('../providers/readingCatalog').readReadingProviderRecord({provider:ref.provider,externalId:ref.externalId})
    if (reply.state!=='candidate' || !['MANGA','MANHWA','MANHUA','WEBCOMIC'].includes(reply.candidate?.kind)) throw Error('Missing exact edition')
    return detail(reply.candidate)
}

async function store(mediaId,source,session) {
    if (!source || !supported(source.source)) return
    const ref=source.entityRef
    // Save the search snapshot in the binding transaction. The archive worker
    // fetches the full record by exact ID even when search returned no art.
    await Page.updateOne({_id:ref.key},{$setOnInsert:{mediaId,domain:ref.domain,reference:ref,revision:1,attempts:0,
        savedAt:new Date(),enrich:true,nextAttempt:new Date(),detail:source}},{upsert:true,session})
}
module.exports={recordDetail,detail,supported,load,store}
