// A position is not completion. Unknown labels and season-specific numbering
// are not interchangeable with the first work's continuous chapter numbers.
function chapterNumber(label) {
    const match = /^(?:ch(?:apter)?[ ._-]*)?(\d+(?:\.\d+)?)$/i.exec(label ?? '')
    if (!match) return null
    const number = Number(match[1])
    return number < Number.MAX_SAFE_INTEGER ? number : null
}

function splitBoundary(media, labels) {
    const details = media?.publication?.editionDetails
    const count = details?.chapterCount
    if (!labels.length) return null
    const numbers = labels.map(chapterNumber)
    if (details?.chapterCountBasis !== 'publisher-series-total' || !Number.isSafeInteger(count) || count < 1) return 'mixed-source'
    if (numbers.some(number => number > count)) return 'chapter-over-cap'
    return numbers.includes(null) ? 'mixed-source' : null
}

// Old browser imports can have a numbered position but zero list progress.
// Preserve manual corrections, explicit progress from imports and nonnumeric
// editions. A current page is not evidence of chapter or series completion.
function listProgress(item) {
    if (item.progressUnit !== 'chapters' || item.companion?.progressOrigin === 'manual' ||
        item.progress > 0 && item.companion?.progressOrigin !== 'reader') return item.progress
    const chapters = [item.companion?.completedChapter, item.companion?.resumeChapter]
        .map(chapterNumber).filter(value => value !== null && value <= 1e9)
    return chapters.length ? Math.max(...chapters) : item.progress
}

function publicListProgress(item) {
    if (item.progressUnit !== 'chapters' || item.companion?.progressOrigin === 'manual') return item.progress
    const progress = item.companion?.progressOrigin === 'reader' ? -1 : item.progress
    return progress > 0 ? progress : chapterNumber(item.companion?.completedChapter) ?? progress
}

module.exports = {chapterNumber, splitBoundary, listProgress, publicListProgress}
