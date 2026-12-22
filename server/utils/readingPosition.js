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

module.exports = {chapterNumber, splitBoundary}
