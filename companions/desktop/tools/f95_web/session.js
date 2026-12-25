visitor => {
    // Inspect provider navigation only. Never read form values or session cookies.
    const doc = document.documentElement
    const title = document.title
    if (document.readyState === 'loading') return {state:'loading'}
    if (doc.dataset.template === 'f95rl_paused' || /^too many requests/i.test(title)) return {state:'rate_limited'}
    if (/^just a moment|attention required|security verification/i.test(title) ||
        document.querySelector('#challenge-running, #challenge-stage, #cf-challenge-running')) return {state:'site_challenge'}
    const member = visitor()
    if (member) return {state:'ready',member}
    if (doc.dataset.loggedIn === 'true' || document.querySelector('a.p-navgroup-link--user'))
        return {state:'member_unavailable'}
    if (doc.dataset.loggedIn === 'false' || document.querySelector('form[action^="/login/"], a.p-navgroup-link--logIn') ||
        /^log in\s*\|/i.test(title)) return {state:'login_required'}
    return {state:'site_navigation_failed'}
}
