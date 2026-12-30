const {GameError, sourceIdentity} = require('../utils/gameInput')
const {requestJson} = require('./http')
const {budgeted} = require('./budget')

// Steam Store's public, keyless JSON services. No account, cookies or client
// credentials. Keep changes in the Store wire format isolated from saved pages.
const base = 'https://api.steampowered.com/'
const context = {language:'english', country_code:'US'}
const data_request = {include_assets:true, include_release:true, include_basic_info:true,
    include_tag_count:20, include_reviews:true}
const visualNovel = 3799
const sensitive = [6650,9130,12095,40500]
const pageSize = 20, batchSize = 100
const unavailable = () => new GameError('Unexpected Steam catalog response',502,'schema_mismatch')
const missing = () => new GameError('No matching Steam game for this filter',404,'not_found')
const clean = (value,max) => typeof value === 'string' ? value.trim().slice(0,max) : ''
const key = value => value.toLowerCase().trim()

function cover(id,assets) {
    const file = assets?.library_capsule || assets?.header
    if (typeof file !== 'string' || !/^(?:[a-f0-9]{40}\/)?[a-zA-Z0-9_-]+\.(?:jpg|png|webp)$/.test(file)) return ''
    return 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/'+id+'/'+file
}

function normalize(item, tags) {
    if (item?.success !== 1 || item.item_type !== 0 || item.type !== 0 || !item.visible ||
        !Number.isSafeInteger(item.appid) || item.id !== item.appid || item.id <= 0 ||
        !Array.isArray(item.tagids) || !item.tagids.length || !item.tagids.every(Number.isInteger) ||
        item.tagids.includes(visualNovel)) return null
    const title = clean(item.name,500)
    if (!title) return null
    const descriptors = item.content_descriptorids ?? []
    const allAges = Array.isArray(descriptors) && !descriptors.length && !item.tagids.some(id=>sensitive.includes(id))
    const externalId = String(item.appid)
    const reviews = item.reviews?.summary_filtered
    const average = reviews?.percent_positive
    const release = item.release?.steam_release_date
    const names = item.tagids.map(id=>tags.get(id)).filter(Boolean)
    return {...sourceIdentity('STEAM',externalId), allAges, schemaVersion:1, fetchedVia:'steam-store',
        metadata:{title, description:clean(item.basic_info?.short_description,3000),
            developer:clean(item.basic_info?.developers?.[0]?.name,160),
            image:cover(externalId,item.assets), genres:names.slice(0,5), tags:names,
            ...(Number.isInteger(release) && release > 0 && release <= 4294967295 &&
                {releaseDate:new Date(release*1000).toISOString().slice(0,10)}),
            ...(Number.isInteger(average) && average>=0 && average<=100 && Number.isSafeInteger(reviews.review_count) &&
                reviews.review_count>0 && {rating:{average,scale:100,count:reviews.review_count}})}}
}

function createSteamProvider(request,limit) {
    // Only normalized public responses are retained. An opened card and its
    // subsequent import share the same snapshot. Never cache a failed request.
    const cache = new Map()
    const pending = new Map()
    function remember(id,value,ttl=10*60_000) {
        cache.delete(id)
        if (cache.size>=650) cache.delete(cache.keys().next().value)
        cache.set(id,{value,until:Date.now()+ttl})
        return value
    }
    async function cached(id,load,ttl) {
        const hit=cache.get(id)
        if (hit?.until>Date.now()) return hit.value
        if (!pending.has(id)) pending.set(id,load().then(value=>remember(id,value,ttl)).finally(()=>pending.delete(id)))
        return pending.get(id)
    }
    const dictionary = () => cached('tags',async()=>{
        const rows=(await request(base+'IStoreService/GetTagList/v1/?language=english'))?.response?.tags
        if (!Array.isArray(rows)) throw unavailable()
        const tags=new Map(rows.filter(t=>Number.isInteger(t?.tagid) && clean(t.name,100)).map(t=>[t.tagid,t.name.trim()]))
        if (!tags.has(visualNovel)) throw unavailable()
        return tags
    },24*60*60_000)
    async function call(method,query) {
        const url=base+method+'/v1/?input_json='+encodeURIComponent(JSON.stringify({...query,context,data_request}))
        const result=await limit('STEAM',()=>request(url))
        if (!result?.response || result.response.store_items != null && !Array.isArray(result.response.store_items)) throw unavailable()
        return result.response
    }
    async function detail(externalId,{allAges=false}={}) {
        if (!/^[1-9]\d{0,9}$/.test(externalId) || Number(externalId)>4294967295) throw missing()
        const record=await cached('app:'+externalId,async()=>{
            const [tags,data]=await Promise.all([dictionary(),call('IStoreBrowseService/GetItems',{ids:[{appid:Number(externalId)}]})])
            const item=normalize(data.store_items?.[0],tags)
            if (!item || item.externalId!==externalId) throw missing()
            return item
        })
        if (allAges && !record.allAges) throw missing()
        return record
    }
    async function browse({search='',page=1,includeAdult=false,genre=[],exclude=[],sort}={}) {
        const tags=await dictionary()
        const genres=[...tags].filter(([id])=>id!==visualNovel && (includeAdult || !sensitive.includes(id)))
        const lookup=new Map(genres.map(([id,name])=>[key(name),id]))
        const result={genres:genres.map(([,name])=>name).sort(),results:[],more:false}
        const required=genre.map(name=>lookup.get(key(name)))
        const banned=[visualNovel,...(includeAdult ? [] : sensitive),...exclude.map(name=>lookup.get(key(name))).filter(Boolean)]
        if (required.some(id=>!id || banned.includes(id))) return result
        const filters={type_filters:{include_games:true},tagids_exclude:banned,
            tagids_must_match:required.map(id=>({tagids:[id]})),
            ...(!includeAdult && {content_descriptors_excluded:[1,2,3,4,5]})}
        // Steam suggestions have no offset. Page through their bounded results
        // once. Browsing has an offset and can continue past the first batch.
        const offset=(page-1)*pageSize
        const start=search ? 0 : Math.floor(offset/batchSize)*batchSize
        const params=search ? {filters,search_term:search,max_results:batchSize}
            : {query:{filters:{...filters,released_only:true},sort:sort==='title'?1:11,start,count:batchSize}}
        const data=await cached(JSON.stringify(params),async()=>{
            const reply=await call('IStoreQueryService/'+(search?'SearchSuggestions':'Query'),params)
            const records=new Map()
            for (const item of reply.store_items ?? []) {
                const row=normalize(item,tags)
                if (!row || !includeAdult && !row.allAges || banned.some(id=>item.tagids.includes(id)) ||
                    required.some(id=>!item.tagids.includes(id))) continue
                records.set(row.externalId,remember('app:'+row.externalId,row))
            }
            return {rows:[...records.values()],more:!search && start+batchSize<reply.metadata?.total_matching_records}
        })
        const rows=[...data.rows]
        if (sort==='score') rows.sort((a,b)=>(b.metadata.rating?.average ?? -1)-(a.metadata.rating?.average ?? -1))
        if (sort==='title') rows.sort((a,b)=>a.metadata.title.localeCompare(b.metadata.title))
        const cursor=offset-start
        result.results=rows.slice(cursor,cursor+pageSize)
        result.more=cursor+pageSize<rows.length || data.more
        return result
    }
    return {browse,detail}
}

module.exports = {createSteamProvider,...createSteamProvider(requestJson,budgeted)}
