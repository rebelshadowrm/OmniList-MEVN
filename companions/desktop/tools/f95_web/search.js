async ({field,term,page}) => {
    if (!['search','creator'].includes(field) || typeof term !== 'string' || !term.trim() ||
        term.length > 200 || !Number.isInteger(page) || page < 1 || page > 10) throw new Error('Invalid query')
    const route = '/sam/latest_alpha/latest_data.php'
    const params = new URLSearchParams({cmd:'list', cat:'games', page, [field]:term, sort:'likes', rows:15})
    const response = await fetch(route + '?' + params, {
        credentials:'same-origin', cache:'no-store', signal:AbortSignal.timeout(20000)
    })
    const url = new URL(response.url)
    if (url.origin !== location.origin) throw new Error('Invalid origin')
    const out = {status:response.status, url:url.origin+url.pathname, body:'',
        retryAfter:response.headers.get('retry-after'), cfMitigated:response.headers.get('cf-mitigated')}
    // Only project game metadata to the matcher. Keep login/error documents in the provider view.
    const text = await response.text()
    if (/you have to be logged in to see latest updates|<title>\s*log in\s*\|\s*f95zone/i.test(text)) out.status=401
    else if (/data-template="f95rl_paused"/i.test(text)) out.status=429
    else if (/<title>\s*just a moment|_cf_chl_opt/i.test(text)) out.cfMitigated='challenge'
    else if (response.ok && url.pathname === route && text.length < 3000000) {
        let data
        try { data = JSON.parse(text) } catch { return out }
        if (data?.status === 'error') out.body = '{"status":"error"}'
        if (data?.status === 'ok' && Array.isArray(data.msg?.data) && data.msg.data.length <= 100) {
            const fields = ['thread_id','title','creator','version','cover','tags','prefixes','aliases','updated','ts','date','status','category','type','engine']
            out.body = JSON.stringify({status:'ok',msg:{data:data.msg.data.map(item =>
                Object.fromEntries(fields.filter(key=>Object.hasOwn(item,key)).map(key=>[key,item[key]])))}})
        }
    }
    return out
}
