// Only the disposable Browser harness loads this synthetic external HTTP substitute.
// No catalog insertion, outcome mapping, source keys or Website matcher changes.
const catalogs = {
    KITSU: [
        [51001,'Salt Clock'],
        [51002,'Bridges of Paper'],
        [51003,'Night Baker','East Studio'],
        [51004,'Night Baker','West Studio'],
        [51005,'Plum Garden Returns'],
        [51006,'Autumn Glass',null,'NOVEL'],
        [51007,'Quiet Atlas'],
        [51008,'Pine Courier'],
    ],
    MANGAUPDATES: [[61001,'Brass Lake']],
}
const {performance} = require('node:perf_hooks')
function install(connector, trace) {
    const seen = new Set()
    connector.lookupReadingProviders = async input => {
        const {providers,title} = input
        if (Object.keys(input).sort().join() !== 'providers,title' || providers?.length !== 1 ||
            !Object.hasOwn(catalogs,providers[0]) || !/^[A-Za-z ]{1,80}$/.test(title)) {
            throw Error('Unexpected diagnostic query fields or non-fixture input')
        }
        const provider = providers[0]
        const started = performance.now()
        const candidates = catalogs[provider].filter(([,name]) => name.startsWith(title))
            .map(([id,name,writer,kind='MANGA']) => ({
                provider,externalId:String(id),title:name,kind,
                creators:writer ? [{role:'writer',name:writer}] : [],
                attribution:{url:'https://'+(provider==='KITSU'?'kitsu.io/manga/':'www.mangaupdates.com/series/')+id},
            }))
        const retry = provider==='KITSU' && title==='Pine Courier' && !seen.has(title)
        seen.add(title)
        const state = retry ? 'unavailable' : title==='Island Caravan' ? 'incomplete' :
            candidates.length ? 'candidates' : 'unmatched'
        const returned = retry ? [] : candidates
        trace.push({provider,query:title,state,elapsedMs:performance.now()-started,
            candidates:returned.map(({attribution,...row})=>row)})
        return {state,candidates:returned,providers:[{provider,state,...(retry&&{retryAfter:1})}]}
    }
}
module.exports = {install}
