const {shape,invalid,choice,array,revision}=require('./companionInput')
const input=require('./privateLibraryInput')
const {validateReviewRecord,linkFor,suggested}=require('../../shared/companion/v1/private-review.mjs')

function validateRecord(record){
    try{
        validateReviewRecord(record)
        const {title,aliases,credit,url,chapter,version,capturedAt}=record
        input.checkedDate(capturedAt)
        if(record.source==='reading'){
            input.readingLink({title,url,...(chapter&&{chapter}),...(credit&&{author:credit})})
        }
        if(aliases)input.metadata({aliases})
        input.text(title,'title')
        for(const item of [record,...record.candidates]){
            input.text(item.title,'title')
            if(item.credit)input.text(item.credit,'author')
            if(item.publisher)input.text(item.publisher,'publisher',160)
            if(item.version)input.text(item.version,'version')
        }
        if(version&&record.source==='reading')invalid('reading version')
        return record
    }catch{invalid('private review evidence')}
}
function validateTarget(record,target){
    shape(target,['provider','externalId'],'review target')
    if(!linkFor(target)||(record.source==='reading')===(target.provider==='F95')||
        record.source==='archive'&&record.threadId!==target.externalId)invalid('review identity')
    return {provider:target.provider,externalId:target.externalId}
}
function decision(value){
    const {record,state,target,revision:rev}=shape(value,['record','state','target','revision'],'review decision')
    validateRecord(record)
    choice(state,['approved','deferred'],'review decision')
    if(!revision(rev))invalid('decision revision')
    if(state==='approved')validateTarget(record,target)
    else if(target!==undefined)invalid('deferred target')
    return value
}
function parse(body){
    const {rows,confirmed,action}=shape(body,['rows','confirmed','action'],'review')
    if(confirmed!==true)invalid('explicit review confirmation')
    choice(action,['approve','defer'],'personal review')
    const changes=array(rows,50,value=>{
        const {record,baseRevision,target}=shape(value,['record','baseRevision','target'],'review row')
        const row={record:validateRecord(record),baseRevision:revision(baseRevision)}
        if(action==='approve'){
            row.target=validateTarget(record,target)
            if(rows.length>1&&linkFor(suggested(record))!==linkFor(target))invalid('review one ambiguous choice at a time')
        }else if(target!==undefined)invalid('defer')
        return row
    },'review group')
    if(!changes.length||new Set(changes.map(v=>v.record.key)).size!==changes.length)invalid('duplicate review key')
    return {changes,action}
}
module.exports={parse,decision}
