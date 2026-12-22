const publishers = new Map([
    ['ongoing', 'releasing'], ['releasing', 'releasing'], ['completed', 'completed'],
    ['on-hold', 'hiatus'], ['hiatus', 'hiatus'], ['season_break', 'season_break'],
    ['abandoned', 'abandoned'], ['cancelled', 'cancelled'], ['announced', 'announced'],
])

const label = value => typeof value === 'string' && value.trim() ? value.trim() : null
const boundedNumber = (value, max) => Number.isFinite(value) && value >= 0 && value <= max ? value : null

function versionState(installed, latest) {
    if (!installed || !latest) return 'unknown'
    if (installed === latest) return 'same'
    const pattern = /^v?\d{1,9}(?:\.\d{1,9}){0,5}$/i
    if (!pattern.test(installed) || !pattern.test(latest)) return 'review'
    const [from, to] = [installed, latest].map(value => value.replace(/^v/i, '').split('.').map(Number))
    for (let i = 0; i < Math.max(from.length, to.length); i++) {
        const difference = (to[i] ?? 0) - (from[i] ?? 0)
        if (difference) return difference > 0 ? 'newer' : 'older'
    }
    return 'same'
}

function releaseSummary(record, game, item, sources, lastPlay, now = Date.now()) {
    const ownership = record.ownership ?? 'unknown'
    const installation = record.installation ?? (record.path || item?.installedVersion?.value ? 'installed' : 'unknown')
    const observedVersion = label(record.provenance?.at(-1)?.record?.versions?.owned) ?? label(record.personal?.versions?.owned)
    const localCopy = Boolean(record.path && observedVersion)
    const installedVersion = installation !== 'installed' ? null :
        (localCopy ? observedVersion : label(item?.installedVersion?.value) ?? observedVersion)
    const releases = sources.map(source => {
        const currentVersion = label(source.metadata?.currentVersion)
        const publisherStatus = publishers.get(source.metadata?.status) ?? 'unknown'
        let comparable = null
        if (installation === 'installed' && item?.installedVersion?.value && (!localCopy ||
            item.installedVersion.channel || item.installedVersion.platform || item.installedVersion.value === observedVersion)) {
            const version = item.installedVersion
            if (version.sourceRecordId && String(version.sourceRecordId) === String(source._id) && !version.channel && !version.platform) comparable = installedVersion
        } else if (installation === 'installed' && record.path && record.decision === 'source'
            && source.source === 'F95' && record.threadId === source.externalId) {
            comparable = installedVersion
        }
        return {
            id: source._id, source: source.source, externalId: source.externalId,
            ...(record.origin !== 'browser' && {url: source.url}),
            currentVersion, publisherStatus, versionState: versionState(comparable, currentVersion),
            freshness: !source.lastSuccessAt ? 'unknown' :
                !source.error?.code && +new Date(source.freshUntil) > now ? 'fresh' : 'stale',
            lastChecked: source.lastAttemptAt ?? null, lastSuccess: source.lastSuccessAt ?? null,
            error: source.error?.code ? {code: source.error.code, ...(record.origin !== 'browser' && {message: source.error.message})} : null,
        }
    })
    const statuses = [...new Set(releases.map(source => source.publisherStatus).filter(status => status !== 'unknown'))]
    const publisherStatus = publishers.get(game?.publication?.status) ?? (statuses.length > 1 ? 'mixed' : statuses[0] ?? 'unknown')
    const libraryRating = boundedNumber(item?.rating, 10)
    return {
        ownership, installation, installedVersion, observedVersion, savedVersion: label(item?.savedVersion?.value),
        lastPlayedAt: lastPlay?.occurredAt ?? null,
        lastPlayedVersion: label(lastPlay?.version?.value) ?? label(item?.playedVersion?.value),
        review: record.reviewedAt ? 'reviewed' : 'seen', followed: item?.companion?.following === true,
        personalStatus: item?.status ?? null, publisherStatus, releases,
        numericPriority: libraryRating > 0 ? libraryRating * 10 : boundedNumber(record.personal?.score, 100),
    }
}

module.exports = {releaseSummary,versionState}
