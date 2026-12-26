// Only preloaded by disposable tests and the explicit recovery sandbox.
// Exercise the real scheduler and matcher without using network or the adapter cache.
const connector = require('../../providers/readingCatalog')
const seen = new Set()
connector.lookupReadingProviders = async ({title, providers:[provider]}) => {
    process.send?.({provider,title})
    if (title==='Synthetic Slow Search') await new Promise(resolve=>setTimeout(resolve,3200))
    const result = (state, candidates = [], retryAfter) => ({
        state, candidates, providers:[{provider,state,retryAfter}],
    })
    const candidate = (id, name = title) => ({
        provider, title:name, kind:'MANGA', externalId:String(id),
        creators:[{name:'Author ' + id, role:'writer'}],
        attribution:{url:(provider === 'KITSU' ? 'https://kitsu.io/manga/' :
            'https://www.mangaupdates.com/series/') + id},
    })
    const row = /^Synthetic (Direct|Fallback|Tie|Empty|Incomplete|Other|Retry|Alias|Alternate) (\d+)$/.exec(title)
    const [kind,id] = row ? [row[1],100000 + Number(row[2]) * 10] : [null,8100]
    if (title === 'Synthetic Editions' || kind === 'Tie') {
        return result('candidates',Array.from({length:6},(_,i) => candidate(id+i+1)))
    }
    if (title === 'Synthetic Authentication') return result('authentication_required')
    if (title === 'Synthetic Outage') return result('unavailable',[],1)
    if (title === 'Synthetic Checkpoint' && provider === 'MANGAUPDATES') {
        return process.env.FIXTURE_RECOVERED ? result('candidates',[candidate(8200)]) : result('rate_limited',[],2)
    }
    if (kind === 'Retry' && !seen.has(title)) {
        seen.add(title)
        return result('unavailable',[],1)
    }
    if (kind === 'Incomplete') return result('incomplete')
    if (kind === 'Other') return result('candidates',[candidate(id,'Different Work')])
    if (kind === 'Direct' || kind === 'Alternate' || kind === 'Retry' || kind === 'Fallback' && provider === 'MANGAUPDATES') {
        return result('candidates',[candidate(id)])
    }
    return result('unmatched')
}
