import {test,expect} from 'vitest'
import {defaults,facts,filterGames,previewEvidence,threadId} from './privateGames'

const card=(externalId,other={})=>facts({externalId,provider:'F95',id:'page-'+externalId,title:'Harbor '+externalId,
  state:'watchlist',details:{tags:['strategy','card'],aliases:['Test Alias'],description:'Along the shore.'},
  ...other})
const result=(rows,criteria)=>filterGames(rows,{...defaults(),...criteria}).map(game=>game.row.externalId)

test('a combined filter works on stored fields, retaining unknown update and rating as separate choices',()=>{
  const tracking={status:'playing',rating:6,lastPlayedAt:'2026-10-02T10:00:01.000Z'}
  const rows=[card('1',{tracking,hasUpdate:true}),card('2',{tracking:{...tracking,rating:8},hasUpdate:true}),
    card('3',{tracking,hasUpdate:false}),card('4',{tracking,hasUpdate:true,conflict:true}),
    card('5',{tracking,hasUpdate:true,details:{tags:['strategy','horror']}}),card('6')]
  const filter={min:5,max:7,include:' Strategy , strategy ',exclude:'horror',update:'yes'}
  expect(result(rows,filter)).toEqual(['1'])
  expect(result(rows,{...filter,query:'along the SHORE',rating:'C',after:'2026-10-02',before:'2026-10-02'})).toEqual(['1'])
  expect(result(rows,{...filter,update:'no'})).toEqual(['3'])
  expect(result(rows,{...filter,update:'unknown'})).toEqual(['4'])
  expect(result(rows,{rating:'unrated',query:'test alias'})).toEqual(['6'])
  expect(result(rows,{collection:'planned',play:'unstarted',installed:'unknown'})).toEqual(['6'])
  expect(result(rows,{play:'played',before:'2026-10-01'})).toEqual([])
})

test('captured labels and zero progress do not stand in for release checks or a never-started status',()=>{
  const label=card('8',{tracking:{status:'caught-up',progress:0},latestVersion:'0.8',freshness:'unknown'})
  expect(label.status).toBe('Caught up')
  expect(label.played).toBe(true)
  expect(label.unstarted).toBe(false)
  expect(label.release).toBeUndefined()
  const stopped=card('9',{tracking:{status:'dropped',progress:0},installation:'installed',
    latestVersion:'0.10',checkedAt:'2026-12-01T11:00:00.000Z',freshness:'stale'})
  expect(stopped.release).toBe('0.10')
  expect(result([stopped],{play:'unstarted'})).toEqual([])
  expect(result([stopped],{play:'unknown'})).toEqual(['9'])
})

test('save-only, ignored, installed and active history stay independent and unknown dates sort last',()=>{
  const rows=[card('12',{saveOnly:true,installation:'not_installed'}),card('13',{state:'ignored'}),
    card('14',{state:'ignored',tracking:{status:'playing',lastPlayedAt:'2026-01-04T01:00:00.000Z'}}),
    card('15',{state:'discovered',installation:'installed'}),
    card('17',{installation:'installed',tracking:{status:'playing',rating:0,lastPlayedAt:'2025-12-04T01:00:00.000Z'}})]
  expect(result(rows,{sort:'oldest'})).toEqual(['17','14','12','15'])
  expect(result(rows,{sort:'recent'})).toEqual(['14','17','12','15'])
  expect(result(rows,{play:'unknown'})).toEqual(['12','15'])
  expect(result(rows,{collection:'unlinked'})).toEqual(['15'])
  expect(result(rows,{play:'unstarted'})).toEqual([])
  expect(result(rows,{collection:'removed'})).toEqual(['13','14'])
  expect(result(rows,{collection:'tracked',min:0,max:0})).toEqual(['17'])
})

test('only the numeric thread controls identity across slugs, host aliases and pagination',()=>{
  for(const url of ['99102','https://f95zone.to/threads/test-v0.7.99102/page-5?view=full#post-77',
    'https://www.f95zone.ninja/threads/99102/','http://f95zone.com/threads/test.99102/post-71'])expect(threadId(url)).toBe('99102')
  for(const url of ['0','01','https://f95zone.to.example/threads/99102','https://user@f95zone.to/threads/99102',
    'https://f95zone.to/posts/99102','file:///C:/game/99102','https://f95zone.to/threads/99102/redirect'])expect(threadId(url)).toBeNull()
})

test('Desktop v1 timestamps normalize for preview while private and conflicting fields are rejected',()=>{
  const source={provider:'F95',externalId:'99103'}
  const desktop={installed:true,version:'0.9',saveOnly:false,copies:[{available:true,version:'0.9'}]}
  const doc={format:'omnilist.game-evidence',version:1,capturedAt:'2026-10-01T01:02:03Z',records:[{source,desktop}]}
  const before=structuredClone(doc)
  const [item]=previewEvidence(doc,[{externalId:'99103',revision:7,conflict:true,title:'Saved'}])
  expect(item.conflict).toBe(true)
  expect(item.change.baseRevision).toBe(7)
  expect(item.change.inventory.capturedAt).toBe('2026-10-01T01:02:03.000Z')
  expect(doc).toEqual(before)
  for(const change of [{path:'C:\\game'},{saveOnly:true},{installed:false},{version:'1.1'},{version:'token=value'}]){
    expect(()=>previewEvidence({...doc,records:[{source,desktop:{...desktop,...change}}]},[])).toThrow()
  }
  expect(()=>previewEvidence({...doc,records:[...doc.records,...doc.records]},[])).toThrow()
  expect(()=>previewEvidence({...doc,capturedAt:'2026-02-31T01:02:03Z'},[])).toThrow()
})
