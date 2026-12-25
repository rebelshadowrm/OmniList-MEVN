async ({mode, term, page}) => {
    const watched = mode === "watched";
    const options = {credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(20000)};
    let path;
    if (watched) {
        path = '/watched/threads?tab=games&unread=0&page=' + page;
    } else {
        path = '/search/search/';
        const token = document.querySelector('input[name="_xfToken"]')?.value || document.documentElement.dataset.csrf;
        if (!token) return {failure: 'login_required'};
        options.method = 'POST';
        options.body = new URLSearchParams({_xfToken:token, keywords:term, search_type:'post',
             'c[title_only]':'1','c[nodes][0]':'2','c[child_nodes]':'1',order:'relevance'});
    }
    const response = await fetch(path, options);
    const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
    const url = new URL(response.url);
    if (response.status === 429 || doc.querySelector('[data-template="f95rl_paused"]'))
        return {failure:'rate_limited', retry:response.headers.get('retry-after')};
    if (response.headers.get('cf-mitigated') === 'challenge' || /just a moment/i.test(doc.title))
        return {failure:'site_challenge'};
    if (url.pathname.startsWith('/login') || response.status === 401 || /^log in/i.test(doc.title))
        return {failure:'login_required'};
    if (!response.ok || url.origin !== location.origin)
        return {failure:response.status === 403 ? 'access_denied' : 'provider_http_error'};
    const main = doc.querySelector('.p-body-main') || doc.querySelector('.p-body');
    if (!main) return {failure:'parser_failure'};
    const empty = /no results found|no results were found|you (?:are not|aren't) watching any threads|no watched threads/i;
    const rows = main.querySelectorAll(watched ? '.structItem--thread .structItem-title' : '.contentRow-title');
    const items = [];
    for (const row of rows) {
        const link = [...row.querySelectorAll('a[href]')].find(a =>
            new URL(a.getAttribute('href'),url).pathname.startsWith('/threads/'));
        if (!link) continue;
        const dest = new URL(link.getAttribute('href'), url);
        const id = dest.pathname.match(/^\/threads\/(?:[^/]+\.)?([1-9]\d{0,15})(?:\/|$)/)?.[1];
        const title = link.textContent.trim().replace(/\s+/g, ' ');
        if (id && title && dest.origin === location.origin) items.push([id, title.slice(0, 180)]);
    }
    if (watched && (url.pathname.replace(/\/$/, '') !== '/watched/threads' ||
        url.searchParams.get('tab') !== 'games' || items.length !== rows.length))
        return {failure:'parser_failure'};
    if (!items.length && !empty.test(main.textContent)) {
        return {failure:/wait \d+ seconds|try again later/i.test(main.textContent) ? 'rate_limited' : 'parser_failure'};
    }
    return {items, more:Boolean(main.querySelector('.pageNav-jump--next, a[rel="next"]'))};
}
