import {expect, test} from 'vitest'
import {createSSRApp} from 'vue'
import {renderToString} from 'vue/server-renderer'
import {createMemoryHistory, createRouter} from 'vue-router'
import ComparisonReport from './ComparisonReport.vue'
import ProfileNav from './ProfileNav.vue'
import {summary,groupScores,titles,distribution} from './comparison'

const facets = [{type:'tag',name:'Adventure'},{type:'creator',name:'Example Studio'}]
const works = [
  {title:'One',type:'GAME',workId:'a'.repeat(24),you:9.5,them:10,facets:[0,1]},
  {title:'Two',type:'VN',workId:'b'.repeat(24),you:8,them:6,facets:[0]},
  {title:'Three',type:'MANGA',workId:'c'.repeat(24),you:6,them:8,facets:[0]},
  {title:'Four',type:'ANIME',workId:'d'.repeat(24),you:8,them:null,facets:[0]},
  {title:'Five',type:'BOOK',workId:'e'.repeat(24),you:null,facets:[0]},
  {title:'Six',type:'MOVIE',workId:'f'.repeat(24),them:7,facets:[0]},
]

test('overlap counts distinct visible titles, and only paired ratings enter score stats', () => {
  expect(summary(works)).toEqual({mine:1,theirs:1,both:4,rated:3,close:1,gap:1.5,overlap:67})
  expect(summary([])).toMatchObject({overlap:null,gap:null,rated:0})
  expect(summary(works.slice(3))).toMatchObject({both:1,rated:0,gap:null})
  const {bins} = distribution(works)
  expect(bins[9]).toMatchObject({you:1,them:1})
  expect(bins[7]).toMatchObject({you:1,them:1})
  expect(bins.reduce((count,bin) => count + bin.them + bin.you,0)).toBe(6)
  expect(groupScores(works,facets)).toMatchObject([
    {name:'Adventure',count:3,gap:1.5},{name:'Example Studio',count:1,gap:0.5},
  ])
})

test('title detail distinguishes missing ratings from exclusive titles', () => {
  expect(titles(works,'closest','')[0].title).toBe('One')
  expect(titles(works,'furthest',' tW').map(v=>v.title)).toEqual(['Two'])
  expect(titles(works,'mine','').map(v=>v.title)).toEqual(['Five'])
  expect(titles(works,'theirs','').map(v=>v.title)).toEqual(['Six'])
  expect(titles(works,'both','').map(v=>v.title)).toContain('Four')
})

async function render(rows) {
  const router = createRouter({history:createMemoryHistory(),routes:[{path:'/:pathMatch(.*)*',component:ComparisonReport}]})
  await router.push('/profile/friend?section=compare')
  return renderToString(createSSRApp(ComparisonReport,{username:'friend',report:{works:rows,facets}}).use(router))
}

test('summary shows score evidence and accessible title links without overstating tiny samples', async () => {
  const html = await render(works)
  expect(html).toContain('67%')
  expect(html).toContain('Adventure')
  expect(html).toContain('1.5 / 10')
  expect(html).toContain('/games/' + works[0].workId)
  expect(await render(works.slice(0,2))).not.toContain('Adventure')
  expect(await render(works.slice(3))).toContain('No shared titles have two ratings yet.')
  expect(await render([])).toContain('There are no visible titles')
})

test('shared navigation only offers comparison when requested on another profile', async () => {
  expect(await renderToString(createSSRApp(ProfileNav))).not.toContain('Compare')
  expect(await renderToString(createSSRApp(ProfileNav,{compare:true,active:'compare'}))).toMatch(/aria-pressed="true"[^>]*>Compare/)
})
