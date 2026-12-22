// Convert an approved local copy of manami-project/anime-offline-database.
const {readFile, stat, writeFile} = require('node:fs/promises')

function convert(data) {
    if (data?.repository !== 'https://github.com/manami-project/anime-offline-database' || !Array.isArray(data.data)) {
        throw new Error('Expected the published anime-offline-database JSON document')
    }
    const works = []
    for (const item of data.data) {
        if (!item || !Array.isArray(item.sources) || typeof item.title !== 'string' || !item.title.trim() ||
            item.title.length > 500 || /[\u0000-\u001f\u007f]|https?:\/\/|[a-z]:\\/i.test(item.title)) continue
        const ids = {mal: new Set(), anilist: new Set()}
        for (const source of item.sources) {
            if (typeof source !== 'string') continue
            const match = /^https:\/\/(myanimelist\.net|anilist\.co)\/anime\/([1-9]\d{0,9})\/?$/.exec(source)
            if (match && Number(match[2]) <= 2_147_483_647) ids[match[1] === 'myanimelist.net' ? 'mal' : 'anilist'].add(Number(match[2]))
        }
        if (!ids.mal.size && !ids.anilist.size) continue
        // Keep conflicting associations as separate evidence so the resolver marks them ambiguous.
        for (const mal of ids.mal.size ? ids.mal : [undefined]) {
            for (const anilist of ids.anilist.size ? ids.anilist : [undefined]) {
                works.push({mediaType: 'ANIME', title: item.title, mal, anilist})
            }
        }
    }
    const revision = typeof data.lastUpdate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.lastUpdate) ? data.lastUpdate : undefined
    return {format: 'omnilist.import-catalog.v1', source: data.repository, ...(revision && {revision}), kinds: ['ANIME'], works}
}

async function main() {
    const [source, output] = process.argv.slice(2)
    if (!source || !output || (await stat(source)).size > 96 * 1024 * 1024) throw new Error('Provide a local snapshot up to 96 MiB and a new output filename')
    const catalog = convert(JSON.parse(await readFile(source, 'utf8')))
    await writeFile(output, JSON.stringify(catalog), {flag: 'wx'})
    console.log(`Prepared ${catalog.works.length} anime catalog records.`)
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1 })
module.exports = {convert}
