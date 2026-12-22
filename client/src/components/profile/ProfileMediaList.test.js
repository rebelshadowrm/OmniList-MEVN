import {expect, test, vi} from 'vitest'
import {createSSRApp} from 'vue'
import {renderToString} from 'vue/server-renderer'
import {createMemoryHistory, createRouter} from 'vue-router'
import ProfileMediaList from './ProfileMediaList.vue'

vi.mock('../ListComponent.vue', () => ({default:{render:() => null}}))

const url = 'https://reader.example.test/series/fixture/chapter/35?view=page#panel-2'
async function render(ownerId, location = url) {
  const router = createRouter({history:createMemoryHistory(),routes:[{path:'/:pathMatch(.*)*',component:ProfileMediaList}]})
  await router.push('/profile/example?section=list')
  const app = createSSRApp(ProfileMediaList, {ownerId, compact:true, rows:[{
    _id:'tracking', workId:'edition', mediaType:'MANGA', title:'Synthetic Editions', status:'reading',
    reading:{url:location,chapter:'35',resolution:'ambiguous',review:true,order:0},
  }]})
  app.use(router)
  return renderToString(app)
}

test('compact owner list keeps the exact resume location and the edition review route', async () => {
  const page = await render('owner')
  expect(page).toContain('Continue Reading')
  expect(page).toContain('href="' + url + '"')
  expect(page).toContain('rel="noreferrer noopener"')
  expect(page).toContain('Review edition')
  expect(page).toContain('href="/works/edition"')
})

test('visitors and non-HTTPS locations cannot render a reader link', async () => {
  expect(await render(null)).not.toContain(url)
  expect(await render('owner','http://reader.example.test')).not.toContain('Continue Reading')
})
