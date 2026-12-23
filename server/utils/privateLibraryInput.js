// Private, owner-scoped evidence. No URLs from here are fetched by the server.
const {safeReturnUrl} = require('../../shared/companion/v1/private-review.mjs')
const {catalogUrl} = require('./readerLocation')
const {shape,array,choice,string,invalid,revision} = require('./companionInput')
const {sourceIdOnly,sourceIdentity,privateTrackingText} = require('./gameInput')
const labelSizes = {title:240,developer:160,description:3000,version:80,author:160,chapter:80}
const metadataFields = ['title','developer','description','aliases','tags','version']
function checkedDate(value) {
    if (typeof value!=='string'||!Number.isFinite(Date.parse(value))) invalid('date')
    const iso=new Date(value).toISOString()
    // Desktop evidence v1 also has whole-second UTC timestamps.
    if(iso!==value&&iso.replace(/\.000Z$/,'Z')!==value)invalid('date')
    return iso
}
function text(value,name,max=labelSizes[name]){
    if(typeof value!=='string'||!value.trim()||value.length>max||
        /(?:\bBearer\s+|(?:^|[\s?&#])(?:access[_-]?token|token|authorization|cookie|password|session(?:id)?|signature|api[_-]?key|secret)\s*[:=])/i.test(value))
        invalid(name)
    try{return privateTrackingText(value,max,name)}catch{invalid(name)}
}
function labels(list,name) {
    const tag=name==='tags'
    const values=array(list,tag?32:40,v=>text(v,name,tag?64:240),name)
    return [...new Set(values)]
}
function externalId(value) {
    if(typeof value!=='string'||!/^[1-9]\d{0,14}$/.test(value))invalid('thread ID')
    try{return sourceIdOnly('F95',value).externalId}catch{invalid('thread ID')}
}
function address(value,thread) {
    const raw=string(value,2048,'return link')
    if(raw!==value||!safeReturnUrl(raw,!thread))invalid('private or temporary link')
    const url=new URL(raw)
    if(thread){
        for(const [key,value] of url.searchParams){
            if(!/^(?:page|post|view|reader|ref|utm_[a-z_]+)$/i.test(key)||!/^[\w.~-]{1,100}$/.test(value)||
                (/^(?:page|post)$/i.test(key)&&!/^\d+$/.test(value)))invalid('thread query')
        }
        if(url.hash&&!/^#(?:post-\d+|[a-z][\w-]{0,70})$/i.test(url.hash))invalid('thread fragment')
        try{
            if(sourceIdentity('F95',url.origin+url.pathname).externalId!==thread ||
                !/^\/threads\/[^/]+(?:\/(?:page-\d+|post-\d+|unread|latest|jump-to-new))?\/?$/i.test(url.pathname))
                invalid('thread link')
        }catch{invalid('thread link')}
    }
    return raw
}
function metadata(input,fields=metadataFields) {
    const result={}
    for(const [name,value] of Object.entries(shape(input,fields,'private details'))){
        if(name==='aliases'||name==='tags')result[name]=labels(value,name)
        else if(name==='capturedAt'||name==='readAt')result[name]=checkedDate(value)
        else result[name]=text(value,name)
    }
    return result
}
function details(input,thread){
    const {links,...fields}=shape(input,[...metadataFields,'links','capturedAt'],'private details')
    const out=metadata(fields,[...metadataFields,'capturedAt'])
    if(links!==undefined)out.links=[...new Set(array(links,50,link=>address(link,thread),'return links'))]
    return out
}
function requestedDetails(rows,identities) {
    const map=new Map()
    for(const input of array(rows??[],100,v=>v,'details')){
        const {externalId:id,...rest}=shape(input,['externalId',...metadataFields,'links','capturedAt'],'thread details')
        if(!identities.has(externalId(id))||map.has(id))invalid('unselected or duplicate thread')
        map.set(id,details(rest,id))
    }
    return map
}
function readingLink(input) {
    const allowed=['title','chapter','tags','readAt','author','description']
    const {url,...rest}=shape(input,[...allowed,'url'],'private reading link')
    if(!rest.title)invalid('reader title')
    if(catalogUrl(url))invalid('reader URL')
    return {...metadata(rest,allowed),url:address(url)}
}
function inventoryRecord(input) {
    const {source,desktop,catalog}=shape(input,['source','desktop','catalog'],'game evidence')
    shape(source,['provider','externalId'],'F95 source')
    if(source.provider!=='F95')invalid('F95 source')
    const version=v=>text(v,'version')
    const flag=v=>choice(v,[true,false],'installation flag')
    const parse=(row,parsers)=>{
        shape(row,Object.keys(parsers),'local snapshot')
        return Object.fromEntries(Object.entries(row).map(([k,v])=>[k,parsers[k](v)]))
    }
    const evidence={source:{provider:'F95',externalId:externalId(source.externalId)}}
    if(desktop)evidence.desktop=parse(desktop,{installed:flag,version,channel:version,saveOnly:flag,
        copies:rows=>array(rows,50,c=>parse(c,{version,available:flag,channel:version}),'copies')})
    if(catalog)evidence.catalog=parse(catalog,{latestVersion:version,channel:version,checkedAt:checkedDate,stale:flag})
    if(!desktop&&!catalog)invalid('missing evidence')
    if(desktop!==undefined){
        if(typeof desktop?.installed!=='boolean'||desktop.saveOnly&&desktop.installed||
            !desktop.installed&&(desktop.version||desktop.copies?.some(c=>c.available)))invalid('installation evidence')
        if(desktop.copies?.some(c=>typeof c.available!=='boolean'))invalid('copy availability')
        if(desktop.version&&desktop.copies?.some(c=>c.available&&c.version&&c.version!==desktop.version))invalid('mixed installation versions')
    }
    if(catalog!==undefined&&(!catalog?.checkedAt||!catalog.latestVersion||typeof catalog.stale!=='boolean'))
        invalid('release evidence')
    return evidence
}
function card(value,thread){
    const {capture,edits,inventory,release,checkedAt,review,queued}=shape(value,['capture','edits','inventory','release','checkedAt','review','queued'],'private game')
    if(queued!==undefined)choice(queued,[true,false],'lookup queue')
    if(capture!==undefined)details(capture,thread)
    if(edits!==undefined)metadata(edits)
    if(checkedAt!==undefined)checkedDate(checkedAt)
    if(release!==undefined){
        const parsed=inventoryRecord({source:{provider:'F95',externalId:thread},catalog:release})
        if(!checkedAt||Date.parse(parsed.catalog.checkedAt)>Date.parse(checkedAt))invalid('release date')
    }
    if(review!==undefined)choice(review,['deferred','accepted','open'],'review')
    if(inventory!==undefined){
        const {capturedAt,...fields}=shape(inventory,['source','desktop','catalog','capturedAt'],'evidence')
        checkedDate(capturedAt)
        if(inventoryRecord(fields).source.externalId!==thread)invalid('evidence identity')
    }
}

function gameFilter(value){
    const {name,criteria}=shape(value,['name','criteria'],'saved game filters')
    const terms=['query','include','exclude']
    const options={
        collection:['active','all','removed','planned','tracked','unlinked','missing','deferred','conflict'],
        installed:['any','yes','no','unknown'],play:['any','played','unstarted','unknown'],
        rating:['any','unrated','S','A','B','C','D'],update:['any','yes','no','unknown'],
        sort:['title','recent','oldest','rating','captured','thread'],
    }
    const checked={}
    for(const [field,input] of Object.entries(shape(criteria,[...terms,...Object.keys(options),'min','max','after','before'],'game criteria'))){
        if(input==='')continue
        if(terms.includes(field))checked[field]=text(input,'filter text',250)
        else if(Object.hasOwn(options,field))checked[field]=choice(input,options[field],field)
        else if(field==='min'||field==='max'){
            if(!Number.isFinite(input)||input<0||input>10)invalid('rating range')
            checked[field]=input
        }else{
            if(typeof input!=='string'||!/^\d{4}-\d\d-\d\d$/.test(input))invalid('last played date')
            checkedDate(input+'T00:00:00.000Z')
            checked[field]=input
        }
    }
    if(checked.min>checked.max||checked.after>checked.before)invalid('inverted filter range')
    return {name:text(name,'filter name',60),criteria:checked}
}
module.exports={gameFilter,metadata,details,requestedDetails,readingLink,externalId,inventoryRecord,checkedDate,card,revision,text}
