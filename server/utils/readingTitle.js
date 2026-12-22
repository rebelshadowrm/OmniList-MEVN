const {invalid,string} = require('./companionInput')

const comics = ['MANGA','MANHWA','MANHUA','WEBCOMIC']
const catalogTitleLimit = 500
const titleKey = value => String(value ?? '').normalize('NFKD')
    .replace(/(\p{Script=Latin})\p{M}+/gu,'$1').normalize('NFC').toLowerCase()
    .replace(/(?<=\p{Script=Latin})['\u2018\u2019](?=\p{Script=Latin})/gu,'')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu,' ').trim()

function publicText(value, limit=180) {
    const text=string(value,limit,'public reading text')
    if (!/[\p{L}\p{N}]/u.test(text) || /^\s*\//u.test(text) ||
        /[\p{Cc}\p{Cf}<>\\]|:\/\/|\b(?:https?|ftp|file):|www\.|(?:[a-z0-9-]+\.)+[a-z]{2,24}[/#?]|\b(?:token|password|cookie)\s*=/iu.test(text)) {
        invalid('public reading text')
    }
    return text
}

function publicAliases(value, title) {
    if (!Array.isArray(value)) invalid('public aliases')
    const seen = new Set([titleKey(title)])
    return value.map(alias => publicText(alias, catalogTitleLimit)).filter(alias => {
        const key = titleKey(alias)
        if (seen.has(key)) return false
        seen.add(key)
        return true
    })
}

const names=item=>[item.title,...(item.aliases??[]).map(alias=>alias?.title??alias)]
const sameTitle=(item, term)=>names(item).some(value=>titleKey(value)===titleKey(term))

function serialComic(item, medium) {
    if (!comics.includes(item?.kind) || medium && medium!==item.kind && ![medium,item.kind].includes('WEBCOMIC')) return false
    const labels=[item.format,item.publication?.format,...(item.classifications??[])]
    return item.oneShot!==true && item.publication?.oneShot!==true &&
        !labels.some(value=>['one shot','oneshot','novel','light novel','web novel','anime'].includes(titleKey(value)))
}

module.exports = {catalogTitleLimit,comics,names,publicAliases,publicText,sameTitle,serialComic,titleKey}
