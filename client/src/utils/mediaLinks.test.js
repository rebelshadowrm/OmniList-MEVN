import {expect, test} from 'vitest'
import {accountMediaPath, aniListPath} from './mediaLinks'
import BrowseItem from '../components/BrowseItem.vue'

const id = '1234567890abcdef12345678'
const anime = {kind:'ANIME', id, provisional:false}
const ani = {domain:'ANIME', provider:'ANILIST', externalId:'17'}

test('catalog, profile and account links use a matching AniList reference', () => {
  const item = {mediaPath:'anime', id:'17', workId:id, entityRef:ani}
  const browse = BrowseItem.computed.detailPath
  expect(browse.call(item)).toBe('/anime/17')
  expect(browse.call({...item, entityRef:{...ani, provider:'MAL'}})).toBe('/works/' + id)
  expect(browse.call({...item, entityRef:{...ani, domain:'MANGA'}})).toBe('/works/' + id)
  expect(accountMediaPath({...anime, externalRefs:[ani]})).toBe('/anime/17')
  expect(aniListPath('MANGA', '17')).toBe('/manga/17')
  for (const invalid of ['0', '01', '2147483648', '17?test', '../17']) {
    expect(aniListPath('ANIME', invalid)).toBeNull()
  }
})

test('ambiguous or unrelated sources fall back to the shared work only', () => {
  for (const externalRefs of [[ani, {...ani, externalId:'23'}], [{...ani, provider:'MAL'}], [{...ani, domain:'MANGA'}]]) {
    expect(accountMediaPath({...anime, externalRefs})).toBe('/works/' + id)
    expect(accountMediaPath({...anime, externalRefs, provisional:true})).toBeNull()
  }
  expect(accountMediaPath({kind:'VN', id, provisional:false})).toBe('/games/' + id)
  expect(accountMediaPath({kind:'VN', id, provisional:true})).toBeNull()
})

test('archived films, shows and books open their original detail pages with the shared ID retained', () => {
  for (const [provider,domain,externalId,path] of [
    ['TMDB','MOVIE','52','movies'],['TMDB','TV','53','tv'],['OPENLIBRARY','BOOK','OL54W','books'],
  ]) {
    const ref={provider,domain,externalId}
    const entry={kind:domain,externalRefs:[ref],id,provisional:false}
    const item={entityRef:ref,id:externalId,workId:id,mediaPath:path}
    expect(accountMediaPath(entry)).toBe('/'+path+'/'+externalId)
    expect(BrowseItem.computed.detailPath.call(item)).toBe('/'+path+'/'+externalId)
    expect(BrowseItem.computed.detailPath.call({...item,id:'1'})).toBe('/works/'+id)
    expect(accountMediaPath({...entry,externalRefs:[{...ref,externalId:'../1'}]})).toBe('/works/'+id)
  }
  expect(BrowseItem.computed.synopsis.call({description:'<i>A &amp; B</i><br>second'})).toBe('A & B\nsecond')
})
