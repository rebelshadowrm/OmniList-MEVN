import {$,dateLabel,message,node,onClick,option} from './ui.js';
import {cachedLinkedReading} from './core/linked-reading.js';
import {chapterLabel} from './core/mangak-migration.js';
import {chapterMetric,filterWorks,formatLabel,hasReader,readerName,remaining,statusLabel,websites} from './core/reading-views.js';

const titleCount=count=>count+(count===1?' title':' titles');
export const pathFor=work=>{
  if (/^[a-f0-9]{24}$/u.test(work.trackingId)&&work.path==='/library#tracking-'+work.trackingId) return work.path;
  if (/^\/manga\/[1-9]\d{0,12}$/u.test(work.path)) return work.path;
  if (/^[a-f0-9]{24}$/u.test(work.mediaId)) return '/manga/'+work.mediaId;
};
const shortDate=value=>new Date(value).toLocaleDateString(undefined,{month:'short',day:'numeric',year:'numeric'});
const sortName=(a,b)=>a.localeCompare(b);
function linkedCard(work,account,changed,stale) {
  const {mediaId,trackingId,resume,chapterCount,chaptersRead,favorite}=work;
  const {owner,origin}=account;
  const path=pathFor(work);
  const open=position=>message('linked-reading-open',{owner,mediaId,position});
  const series=work.seriesLinks??[];
  const destination=resume??series[0];
  const list=node('div');
  const details=node('details',{},node('summary',{'aria-label':'Reading details for '+work.title,title:'Reading details'}));
  function positions(items) {
    list.replaceChildren();
    const links=[...series,...items].filter(item=>item.url!==destination?.url);
    const seen=new Set();
    const unique=links.filter(item=>!seen.has(item.url)&&seen.add(item.url));
    let offset=0;
    function more() {
      for (const item of unique.slice(offset,offset+6)) {
        const text=item.chapter?'Chapter '+chapterLabel(item.url,item.chapter):'Series page';
        list.append(node('div',{class:'reading-position'},
          node('button',{text,title:item.url,click:()=>open(item)}),
          node('small',{text:readerName(item)+(item.local?' · On this browser':'')})));
      }
      offset+=6;
      if (offset<unique.length) {
        const next=node('button',{text:'Show more saved links',click:()=>{next.remove();more();}});
        list.append(next);
      }
    }
    more();
  }
  const starText=(favorite?'Remove star from ':'Star ')+work.title;
  const star=node('button',{class:'favorite','aria-pressed':favorite,'aria-label':starText,title:starText,
    text:favorite?'★':'☆',click:async()=>{
      const result=await message('reading-favorite',{owner,mediaId,trackingId,favorite:!favorite});
      if (!stale()) {
        work.favorite=result.favorite;
        changed();
      }
    }});
  const info=[statusLabel(work.status),
    chaptersRead!=null?(chapterCount?chaptersRead+' of '+chapterCount:chaptersRead)+' read':null,
    work.publishedComplete?'Finished publishing':null,
    $('linkedFilter').value==='recent'&&work.lastReadAt?'Read '+shortDate(work.lastReadAt):null];
  if ($('linkedSort').value==='remaining') info.push(remaining(work)==null?'Remaining unknown':remaining(work)+' left');
  const progress=node('small',{text:info.filter(Boolean).join(' · ')});
  details.append(progress);
  if (destination) details.append(node('small',{text:readerName(destination)}));
  if (series.length+work.positions.length>1) {
    positions(work.positions);
    details.append(list);
  }
  // The account already includes ten recent observations per source.
  // Request older links only when a source could have more to show.
  if (work.historyAvailable) {
    const older=node('button',{text:'Check for older saved chapters',click:async()=>{
      const history=await message('linked-reading-history',{owner,mediaId,trackingId});
      if (stale()) return;
      const before=new Set(work.positions.map(item=>item.url));
      work.positions=history;
      positions(history);
      if (!list.isConnected) details.append(list);
      older.replaceWith(node('small',{text:history.some(item=>!before.has(item.url))?
        'All saved chapters loaded.':'No older chapters saved.'}));
    }});
    details.append(older);
  }
  const heading=path?node('a',{href:origin+path,target:'_blank',rel:'noopener noreferrer',text:work.title}):work.title;
  return node('article',{class:'review-row linked-work','data-media-id':mediaId,'data-tracking-id':trackingId},
    node('div',{class:'work-title'},...(mediaId?[star]:[]),node('h3',{},heading),
      ...(destination?[node('button',{class:'resume',title:destination.url,
        text:resume?'Open Ch. '+chapterLabel(resume.url,resume.chapter):'Open series',
        'aria-label':resume?'Resume '+work.title+' at chapter '+chapterLabel(resume.url,resume.chapter):'Open series for '+work.title,
        click:()=>open(destination)})]:[])),
    ...(!hasReader(work)?[progress]:!destination?[node('small',{text:'Choose a chapter in reading details.'})]:[]),
    ...(hasReader(work)?[details]:[]));
}

const choiceIds=['linkedFilter','linkedFormat','linkedWebsite','linkedSort','linkedMinimum','linkedCustom','linkedMetric'];
const boolIds=['linkedResume','linkedPublished','linkedUnfinished','linkedGroup'];
function resetFilters(linked) {
  $('linkedSearch').value='';
  for (const id of choiceIds) $(id).value='';
  $('linkedFilter').value='all';
  $('linkedMetric').value='saved';
  for (const id of boolIds) $(id).checked=false;
  $('linkedResume').checked=linked;
  $('linkedOptions').hidden=$('linkedCustomField').hidden=true;
  $('linkedFilters').setAttribute('aria-expanded','false');
  $('linkedFilters').textContent='Filters';
}
function selectChoices(id,heading,list,label=value=>value) {
  const prior=$(id).value;
  const values=[...new Set(list.filter(Boolean))].sort(sortName);
  $(id).replaceChildren(option('',heading),...values.map(x=>option(x,label(x))));
  if (values.includes(prior)) $(id).value=prior;
}
function parameters() {
  const [view,format,website,sort,min,custom,metric]=choiceIds.map(id=>$(id).value);
  const [linked,published,unfinished,group]=boolIds.map(id=>$(id).checked);
  const minimum=min==='custom'?Math.max(0,Number(custom)):Number(min);
  return {view,format,website,sort,minimum,metric,linked,published,unfinished,group,text:$('linkedSearch').value};
}

export function setupReadingLibrary({paged,statusLine}) {
  let sequence=0,library,account,pending,retryTimer,retryAt;
  function cancelRetry() {
    clearTimeout(retryTimer);
    retryAt=undefined;
  }
  const currentOwner=()=>message('linked-reading-owner');
  function reset() {
    cancelRetry();
    sequence++;
    pending=library=account=undefined;
    for (const id of ['linkedRows','recordCount','linkedStatus','linkedVisible','linkedBreakdown']) $(id).replaceChildren();
    $('linkedAll').hidden=true;
    resetFilters(true);
    selectChoices('linkedFormat','All formats',[]);
    selectChoices('linkedWebsite','All websites',[]);
  }
  function filter() {
    if (!library) return;
    const config=parameters(),works=library.works,total=works.length;
    const rows=filterWorks(works,config);
    const active=['format','website','sort','minimum','published','unfinished','group'].filter(key=>config[key]).length;
    $('linkedFilters').textContent='Filters'+(active?' · '+active:'');
    const chapters=rows.filter(({work})=>work.positions.length).length;
    const series=rows.filter(({work})=>!work.positions.length&&work.seriesLinks?.length).length;
    const unmatched=rows.length-chapters-series;
    const filtered=rows.length!==total;
    $('linkedVisible').textContent=filtered?titleCount(rows.length)+' shown':titleCount(total)+' on your account';
    const counts=[chapters&&chapters+' with chapters',series&&series+' with series pages',
      unmatched&&unmatched+' without a confirmed reader link'];
    if (config.minimum) {
      const unknown=works.filter(w=>chapterMetric(w,config.metric)==null);
      const omitted=filterWorks(unknown,{...config,minimum:0}).length;
      const metric=$('linkedMetric').selectedOptions[0].textContent;
      counts.unshift(metric+' ≥ '+config.minimum);
      if (omitted) counts.push(omitted+' unknown, excluded');
    }
    $('linkedBreakdown').textContent=counts.filter(Boolean).join(' · ');
    $('linkedAll').hidden=rows.length===total;
    $('linkedAll').textContent='Show all '+titleCount(total);
    paged($('linkedRows'),rows,({work,heading})=>{
      const row=linkedCard(work,account,filter,()=>works!==library?.works);
      if (!heading) return row;
      const group=document.createDocumentFragment();
      group.append(node('h3',{class:'reader-group',text:heading}),row);
      return group;
    });
    if (rows.length) return;
    const empty=!total?'No titles on this account':!works.some(hasReader)&&config.linked?
      'No saved reader links yet':'No matching titles';
    const hint=!total?'Open a supported chapter or series to sync it automatically.':
      empty==='No saved reader links yet'?'Open a supported reader or show the full list.':
      'Try a different title or clear the filters.';
    $('linkedRows').append(node('div',{class:'reading-empty'},node('h3',{text:empty}),node('p',{text:hint})));
  }
  function show(owner,data) {
    account={owner,origin:owner.split('|')[0]};
    $('recordCount').textContent=titleCount(data.works.length)+(data.accountList?'':' cached');
    if (library&&JSON.stringify(library.works)===JSON.stringify(data.works)) return;
    library=data;
    selectChoices('linkedFormat','All formats',data.works.map(work=>work.format),formatLabel);
    selectChoices('linkedWebsite','All websites',data.works.flatMap(websites));
    filter();
  }
  async function focus(online=false) {
    const v=sequence;
    const owner=await currentOwner();
    if (v!==sequence) return;
    if (account&&owner!==account.owner) reset();
    if (owner&&(!library||retryAt&&(online||Date.now()>=retryAt))) return loadLibrary();
  }
  function loadLibrary({afterSync=false,automaticRetry=false}={}) {
    if (pending) {
      const before=sequence;
      return afterSync?pending.then(()=>before===sequence&&loadLibrary()):pending;
    }
    cancelRetry();
    const v=++sequence;
    pending=refresh(v,automaticRetry).finally(()=>{if (v===sequence) pending=undefined;});
    return pending;
  }
  async function refresh(v,automaticRetry) {
    statusLine('linkedStatus','Checking your reading list…');
    $('linkedRefresh').textContent='Refresh';
    try {
      const owner=await currentOwner();
      if (v!==sequence) return;
      if (!owner) {
        reset();
        $('recordCount').textContent='Sign in to view your list';
        return;
      }
      if (account&&account.owner!==owner) {
        reset();
        return loadLibrary();
      }
      if (!library) {
        const cache=await cachedLinkedReading(owner).catch(()=>null);
        if (v!==sequence) return;
        if (cache?.works?.length&&cache.accountList) {
          if (owner!==await currentOwner()||v!==sequence) return;
          show(owner,cache);
          statusLine('linkedStatus','Showing saved titles while checking for updates…');
        }
      }
      const data=await message('linked-reading',{owner});
      if (v!==sequence) return;
      const active=await currentOwner();
      if (v!==sequence) return;
      if (owner!==active) return reset();
      if (data.error) {
        const saved=data.checkedAt?' Showing saved data from '+dateLabel(data.checkedAt)+'.':'';
        const warning=data.legacyLinks?' This copy omits series-only links.':'';
        const retry=data.retryable&&!automaticRetry&&navigator.onLine!==false;
        statusLine('linkedStatus',data.error+saved+warning+(retry?' Retrying in 15 seconds.':''),true);
        if (data.retryable) retryAt=Date.now()+15000;
        if (retry) retryTimer=setTimeout(()=>{
          if (v===sequence && !document.hidden) void loadLibrary({automaticRetry:true});
        },15000);
        $('linkedRefresh').textContent='Retry';
      } else statusLine('linkedStatus','');
      if (!data.works) return;
      show(owner,data);
    } catch (error) {
      if (v!==sequence) return;
      $('linkedRefresh').textContent='Retry';
      statusLine('linkedStatus',error.message,true);
    }
  }
  for (const id of [...choiceIds,...boolIds,'linkedSearch']) {
    $(id).addEventListener(['linkedSearch','linkedCustom'].includes(id)?'input':'change',()=>{
      $('linkedCustomField').hidden=$('linkedMinimum').value!=='custom';
      filter();
    });
  }
  onClick('linkedFilters',()=>{
    const show=$('linkedOptions').hidden;
    $('linkedOptions').hidden=!show;
    $('linkedFilters').setAttribute('aria-expanded',String(show));
  });
  onClick('linkedAll',()=>{resetFilters(false);filter();});
  onClick('linkedRefresh',loadLibrary);
  return {loadLibrary,focus,reset,leave:()=>{cancelRetry();sequence++;pending=undefined;}};
}
