import {test,expect} from 'vitest'
import {inGameView,inReadingView,personalGrade,nextGameAction} from './pilotFilters'

test('reading views separate length, completion, choice, status and review', () => {
  const row={reading:{chapterCount:118,position:3.5,completedChapter:'12',resolution:'identified',
    publishedComplete:true,url:'https://example.test'},status:'planning',rating:-1}
  for (const key of ['fifty','hundred','finish','planned']) expect(inReadingView(row,key)).toBe(true)
  for (const key of ['rate','review','current']) expect(inReadingView(row,key)).toBe(false)
  row.status='completed'
  row.reading.resolution='ambiguous'
  row.reading.chapterCount=undefined
  row.reading.position=50.5
  expect(inReadingView(row,'fifty')).toBe(true)
  expect(inReadingView(row,'hundred')).toBe(false)
  expect(inReadingView(row,'finish')).toBe(false)
  expect(inReadingView(row,'rate')).toBe(true)
  expect(inReadingView({...row,rating:0},'rate')).toBe(false)
  expect(inReadingView({...row,rating:null},'rate')).toBe(true)
  expect(inReadingView(row,'review')).toBe(true)
  expect(inReadingView({...row,reading:null},'all')).toBe(false)
})

test('personal grade, fresh update and play filters require independent evidence', () => {
  const row={state:'watchlist',decision:'unresolved',installation:'unknown',sources:[]}
  expect(inGameView(row,'interested')).toBe(true)
  expect(inGameView(row,'unrated')).toBe(true)
  for (const key of ['installed','uninstalled','unstarted','updates']) expect(inGameView(row,key)).toBe(false)
  expect(nextGameAction(row)).toMatch(/source ID/)
  Object.assign(row,{entityId:'1',decision:'source',personalStatus:'planning',library:{rating:6,progress:0},
    installation:'installed',sources:[{freshness:'stale',versionState:'newer'}]})
  expect(inGameView(row,'unstarted')).toBe(true)
  expect(inGameView(row,'unrated')).toBe(false)
  expect(inGameView({...row,library:{rating:0}},'unrated')).toBe(false)
  expect(personalGrade({library:{rating:0},personal:{personalTier:'A'}})).toBe('')
  expect(inGameView(row,'updates')).toBe(false)
  expect(inGameView(row,'unresolved')).toBe(true)
  expect(nextGameAction(row)).toMatch(/stale/)
  row.sources[0].freshness='fresh'
  expect(inGameView(row,'updates')).toBe(true)
  row.lastPlayedAt='2026-01-01'
  expect(inGameView(row,'unstarted')).toBe(false)
  expect([9,8,7,6,5,10].map(rating=>personalGrade({library:{rating}}))).toEqual(['S','A','B','C','D',''])
  expect(personalGrade({personal:{personalTier:'_S'}})).toBe('S')
})
