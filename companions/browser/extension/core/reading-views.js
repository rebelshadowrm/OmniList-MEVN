import {chapterLabel} from './mangak-migration.js';

const labels={planning:'Plan to Read',planned:'Plan to Read',active:'Reading',reading:'Reading',repeating:'Rereading',
  completed:'Completed',paused:'Paused','on-hold':'On hold',dropped:'Dropped',rereading:'Rereading'};
export const statusLabel=value=>labels[value]??value;
export const formatLabel=type=>type==='WEBCOMIC'?'Webcomic':type?.toLowerCase().replaceAll('_',' ')
  .replace(/(?:^| )\p{L}/gu,x=>x.toUpperCase());
const titleSort=(a,b)=>a.title.localeCompare(b.title,undefined,{numeric:true,sensitivity:'base'});
export const readerName=position=>new URL(position.url).hostname.replace(/^www\./iu,'');
export const websites=work=>[...new Set([...work.positions,...work.seriesLinks??[]].map(readerName))];
export const hasReader=work=>Boolean(work.positions.length||work.seriesLinks?.length);
export function savedChapter(work) {
  const link=work.resume;
  if (!link) return null;
  const label=chapterLabel(link.url,link.chapter);
  const number=/^(?:(?:chapter|ch|extra)[ .-]*)?(\d+(?:\.\d+)?)(?=$|[- ])/i.exec(label);
  return number?Number(number[1]):null;
}
export function chapterMetric(work,metric) {
  if (metric==='read') return work.chaptersRead;
  if (metric==='total') return work.chapterCount;
  return savedChapter(work);
}
export const remaining=work=>Number.isFinite(work.chapterCount)&&Number.isFinite(work.chaptersRead)&&
  work.chapterCount>=work.chaptersRead&&work.chapterCount>0?work.chapterCount-work.chaptersRead:null;
const normalized=value=>value.normalize('NFKC').toLocaleLowerCase();
const viewMatch=(work,view)=>{
  switch(view) {
    case 'planning': return ['planned','planning'].includes(work.status);
    case 'paused': return ['paused','on-hold'].includes(work.status);
    case 'dropped': return work.status==='dropped';
    case 'reading': return ['reading','active','repeating','rereading'].includes(work.status);
    case 'favorites': return work.favorite;
    case 'recent': return Boolean(work.lastReadAt);
    case 'completed': return work.status==='completed';
    default: return true;
  }
};

export function filterWorks(works,{view,linked,format,website,text='',minimum,metric,published,unfinished,sort,group}={}) {
  const query=normalized(text.trim());
  const matches=works.filter(work=>viewMatch(work,view)&&(!linked||hasReader(work))&&
    (!format||work.format===format)&&(!website||websites(work).includes(website))&&
    (!minimum||chapterMetric(work,metric)>=minimum)&&(!published||work.publishedComplete)&&
    (!unfinished||work.status!=='completed')&&(!query||normalized(work.title).includes(query)));
  if (sort==='remaining') matches.sort((a,b)=>(remaining(a)??Infinity)-(remaining(b)??Infinity)||titleSort(a,b));
  else if (view==='recent') matches.sort((a,b)=>Date.parse(b.lastReadAt)-Date.parse(a.lastReadAt)||titleSort(a,b));
  else matches.sort(titleSort);
  if (!group) return matches.map(work=>({work}));
  const bySite=new Map();
  for (const work of matches) {
    // Group by one representative reader, retaining every other site in the row.
    const site=website||(work.resume?readerName(work.resume):websites(work)[0]);
    if (!bySite.has(site)) bySite.set(site,[]);
    bySite.get(site).push(work);
  }
  return [...bySite].sort(([a],[b])=>a?b?a.localeCompare(b): -1:1)
    .flatMap(([site,group])=>group.map((work,index)=>({work,
      heading:index===0?(site??'No reader website')+' · '+group.length:undefined})));
}
