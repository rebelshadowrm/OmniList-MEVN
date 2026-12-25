async ({id, versions}) => {
    const response = await fetch(`/threads/${id}/`, {
        credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(20000)
    });
    const document = new DOMParser().parseFromString(await response.text(), 'text/html');
    const post = document.querySelector('article.message--post .message-body .bbWrapper');
    const heading = document.querySelector('h1.p-title-value');
    const canonical = document.querySelector('link[rel=canonical]')?.getAttribute('href') || response.url;
    const thread = new URL(canonical, response.url).pathname.match(/\/threads\/(?:[^/]+\.)?([1-9]\d*)(?:\/|$)/);
    const clues = new Map();
    if (post) {
        for (const br of post.querySelectorAll('br')) br.replaceWith('\n');
        const lines = post.textContent.slice(0, 100000).split(/\n+/).map(x => x.trim()).filter(Boolean);
        const releaseVersions = versions.map(v => v.replaceAll('.', '\\.')).join('|');
        const terms = 'book\\s*(?:one|two|three|[123])|b[123]\\b|season\\s*(?:one|two|three|[123])|s[123]\\b|(?:first|second|third)\\s+season|remake|rework|remaster|reboot|legacy|original|chapter\\s*\\d{1,2}';
        const marker = new RegExp('\\b(?:' + terms + (releaseVersions ? '|v?(?:' + releaseVersions + ')' : '') + ')\\b', 'gi');
        for (const line of lines) {
            for (const match of line.matchAll(marker)) {
                const key = match[0].toLowerCase();
                if (!clues.has(key)) clues.set(key, []);
                if (clues.get(key).length >= 3 || clues.size > 32) continue;
                const snippet = line.slice(Math.max(0, match.index - 65), match.index + 120)
                    .replace(/https?:\/\/\S+/g, '[link]');
                if (!clues.get(key).includes(snippet)) clues.get(key).push(snippet);
            }
        }
    }
    return {status: response.status, id: thread?.[1], title: heading?.textContent.trim(),
            firstPostRead: Boolean(post), clues: Object.fromEntries(clues),
            challenge: response.headers.get('cf-mitigated') === 'challenge',
            login: new URL(response.url).pathname.startsWith('/login') || /^Log in\b/i.test(document.title),
            retryAfter: response.headers.get('retry-after')};
}
