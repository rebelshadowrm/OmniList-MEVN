import {expect, test, vi} from 'vitest'
import {createSSRApp} from 'vue'
import {renderToString} from 'vue/server-renderer'
import {createMemoryHistory, createRouter} from 'vue-router'
import MediaDetailView from '../components/media/MediaDetailView.vue'
import MediaComponent from '../components/media/MediaComponent.vue'
import CatalogService from '../services/CatalogService'
import {accountMediaPath, aniListPath} from './mediaLinks'
import BrowseItem from '../components/BrowseItem.vue'

const id = '1234567890abcdef12345678'
const anime = {kind:'ANIME', id, provisional:false}
const ani = {domain:'ANIME', provider:'ANILIST', externalId:'17'}

test('catalog, profile and account links use a matching AniList reference', () => {
  const item = {mediaPath:'anime', id:'17', workId:id, entityRef:ani}
  const browse = BrowseItem.computed.detailPath
  expect(browse.call(item)).toBe('/anime/17')
  expect(browse.call({...item, entityRef:{...ani, provider:'MAL'}})).toBe('/anime/' + id)
  expect(browse.call({...item, entityRef:{...ani, domain:'MANGA'}})).toBe('/anime/' + id)
  expect(accountMediaPath({...anime, externalRefs:[ani]})).toBe('/anime/17')
  expect(aniListPath('MANGA', '17')).toBe('/manga/17')
  for (const invalid of ['0', '01', '2147483648', '17?test', '../17']) {
    expect(aniListPath('ANIME', invalid)).toBeNull()
  }
})

test('ambiguous or unrelated sources fall back to the shared work only', () => {
  for (const externalRefs of [[ani, {...ani, externalId:'23'}], [{...ani, provider:'MAL'}], [{...ani, domain:'MANGA'}]]) {
    expect(accountMediaPath({...anime, externalRefs})).toBe('/anime/' + id)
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
    expect(BrowseItem.computed.detailPath.call({...item,id:'1'})).toBe('/'+path+'/'+id)
    expect(accountMediaPath({...entry,externalRefs:[{...ref,externalId:'../1'}]})).toBe('/'+path+'/'+id)
  }
  expect(BrowseItem.computed.synopsis.call({description:'<i>A &amp; B</i><br>second'})).toBe('A & B\nsecond')
})

test('old work links resolve to the normal manga page with or without an AniList number', async () => {
  const work={kind:'MANHWA',id,provisional:false,title:'Shared',externalRefs:[]}
  const replace=vi.fn()
  const view={...MediaDetailView.data(),...MediaDetailView.methods,id,mediaType:'LEGACY',byOmniListId:true,
    $route:{path:'/works/'+id,hash:'#places',query:{}},$router:{replace}}
  const detail=vi.spyOn(CatalogService,'detail')
  try {
    for (const [externalRefs,expected] of [[[],id],[[{...ani,domain:'MANGA'}],'17']]) {
      detail.mockResolvedValueOnce({...work,externalRefs})
      await view.loadMedia()
      expect(replace).toHaveBeenCalledWith({path:'/manga/'+expected,hash:'#places',query:{}})
    }
  } finally { detail.mockRestore() }
})

test('a saved comic renders the media grid, synopsis and credits without borrowing an AniList ID',async()=>{
  const view={...MediaDetailView.data(),...MediaDetailView.methods,mediaType:'MANGA',byOmniListId:true}
  view.media=MediaDetailView.computed.media.call(view)
  view.dataSetup({kind:'MANHUA',workId:id,id:'17',source:'KITSU',title:{english:'Shared title'},
    description:'Saved description',creators:[{name:'Author'}],externalRefs:[{provider:'KITSU',externalId:'17'}]})
  expect(view.data.entityRef.key).toBe('OMNILIST:MANGA:'+id)
  const router=createRouter({history:createMemoryHistory(),routes:[{path:'/:pathMatch(.*)*',component:MediaComponent}]})
  await router.push('/manga/'+id)
  const html=await renderToString(createSSRApp(MediaComponent,{data:view.data,info:view.infoArr,
    reviews:[],discussions:[]}).use(router))
  for (const text of ['media-grid','Shared title','Saved description','Author','Kitsu','Overview']) expect(html).toContain(text)
  expect(html).not.toContain('AniList')
})
