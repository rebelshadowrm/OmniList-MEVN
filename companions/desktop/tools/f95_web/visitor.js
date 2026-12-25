() => {
    if (location.origin !== "https://f95zone.to") return null
    const doc = document.documentElement
    if (doc.dataset.loggedIn === "false") return null
    const ids = new Set()
    const add = id => { if (/^[1-9][0-9]{0,15}$/.test(String(id))) ids.add(String(id)) }
    const entry = document.querySelector("a.p-navgroup-link--user, a.p-navgroup-link[href^='/account/']")
    if (!entry) return null
    add(entry.dataset.userId)
    add(entry.querySelector("[data-user-id]")?.dataset.userId)
    add(window.XF?.config?.userId)
    add(window.XF?.visitor?.user_id)
    const avatar = entry.querySelector('img')?.getAttribute('src')
    add(avatar?.match(/\/avatars\/[a-z]+\/\d+\/(\d+)\./i)?.[1])
    const account = document.querySelector("#account-visitor-menu, .menu--account, [data-menu='account']")
    const link = account?.querySelector("a.username[href*='/members/']")
    add(link?.getAttribute('href')?.match(/\/members\/(?:[^/?#]+\.)?(\d+)\/?(?:[?#].*)?$/)?.[1])
    if (location.pathname.startsWith('/account/')) {
        const own = document.querySelector(".avatarEditor .avatar[data-user-id], .avatarWrapper .avatar[data-user-id]")
        add(own?.dataset.userId)
    }
    return ids.size === 1 ? [...ids][0] : null
}
