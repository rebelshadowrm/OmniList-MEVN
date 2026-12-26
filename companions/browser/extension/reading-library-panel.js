import {$,dateLabel,message,node,onClick,option} from './ui.js';
import {cachedLinkedReading} from './core/linked-reading.js';
import {chapterLabel} from './core/mangak-migration.js';
import {filterWorks,formatLabel,remaining,statusLabel,websites} from './core/reading-views.js';

const titleCount=count=>count+(count===1?' title':' titles');
export const pathFor=work=>{
  if (/^[a-f0-9]{24}$/u.test(work.trackingId)&&work.path==='/library#tracking-'+work.trackingId) return work.path;
  if (/^\/manga\/[1-9]\d{0,12}$/u.test(work.path)) return work.path;
  if (/^[a-f0-9]{24}$/u.test(work.mediaId)) return '/works/'+work.mediaId;
};
const shortDate=value=>new Date(value).toLocaleDateString(undefined,{month:'short',day:'numeric',year:'numeric'});
const sortName=(a,b)=>a.localeCompare(b);
function linkedCard(work,account,changed,stale) {
  const {mediaId,trackingId,resume,chapterCount,chaptersRead,favorite}=work;
  const {owner,origin}=account;
  const path=pathFor(work);
  const open=position=>message('linked-reading-open',{owner,mediaId,position});
  const list=node('div');
  function positions(items) {
    list.replaceChildren(...items.map(item=>node('div',{class:'reading-position'},
      node('button',{text:'Chapter '+chapterLabel(item.url,item.chapter),click:()=>open(item)}),
      node('small',{text:(item.local?'On this browser · ':'')+item.url}))));
  }
  positions(work.positions);
  const label='Reading details for '+work.title;
  const details=node('details',{},node('summary',{'aria-label':label,title:label}),list);
  if (work.positions.some(item=>!item.sourceKey.startsWith('exact:'))) {
    details.append(node('button',{text:'Load full history',click:async()=>{
      const history=await message('linked-reading-history',{owner,mediaId,trackingId});
      if (!stale()) positions(history);
    }}));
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
  list.before(progress);
  const heading=path?node('a',{href:origin+path,target:'_blank',rel:'noopener noreferrer',text:work.title}):work.title;
  return node('article',{class:'review-row linked-work','data-media-id':mediaId,'data-tracking-id':trackingId},
    node('div',{class:'work-title'},...(mediaId?[star]:[]),node('h3',{},heading),
      ...(resume?[node('button',{class:'resume',title:resume.url,text:'Open Ch. '+chapterLabel(resume.url,resume.chapter),
        'aria-label':'Resume '+work.title+' at chapter '+chapterLabel(resume.url,resume.chapter),click:()=>open(resume)})]:[])),
    ...(!work.positions.length?[progress]:!resume?[node('small',{text:'Choose a chapter in reading details.'})]:[]),
    ...(work.positions.length?[details]:[]));
}

const choiceIds=['linkedFilter','linkedFormat','linkedWebsite','linkedSort','linkedMinimum','linkedCustom'];
const boolIds=['linkedResume','linkedPublished','linkedUnfinished','linkedGroup'];
function resetFilters(linked) {
  $('linkedSearch').value='';
  for (const id of choiceIds) $(id).value='';
  $('linkedFilter').value=linked?'browse':'all';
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
  const [view,format,website,sort,min,custom]=choiceIds.map(id=>$(id).value);
  const [linked,published,unfinished,group]=boolIds.map(id=>$(id).checked);
  const minimum=min==='custom'?Math.max(0,Number(custom)):Number(min);
  return {view,format,website,sort,minimum,linked,published,unfinished,group,text:$('linkedSearch').value};
}

export function setupReadingLibrary({paged,statusLine}) {
  let sequence=0,library,account,pending;
  const currentOwner=()=>message('linked-reading-owner');
  function reset() {
    sequence++;
    pending=library=account=undefined;
    for (const id of ['linkedRows','recordCount','linkedStatus','linkedVisible']) $(id).replaceChildren();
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
    $('linkedVisible').textContent=rows.length+' of '+titleCount(total);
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
    const empty=!total?'No titles on this account':!works.some(work=>work.resume)&&config.linked?
      'No saved chapters yet':'No matching titles';
    const hint=!total?'Use Import reading tabs to add chapters or series.':
      empty==='No saved chapters yet'?'Use Import reading tabs to connect your open chapters, or show the full list.':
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
  async function focus() {
    const v=sequence;
    const owner=await currentOwner();
    if (v!==sequence) return;
    if (account&&owner!==account.owner) reset();
    if (owner&&!library) return loadLibrary();
  }
  function loadLibrary({afterSync=false}={}) {
    if (pending) {
      const before=sequence;
      return afterSync?pending.then(()=>before===sequence&&loadLibrary()):pending;
    }
    const v=++sequence;
    pending=refresh(v).finally(()=>{if (v===sequence) pending=undefined;});
    return pending;
  }
  async function refresh(v) {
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
        statusLine('linkedStatus',data.error+(data.checkedAt?' Showing verified links from '+dateLabel(data.checkedAt)+
          (data.accountList?'.':' only. Full list unavailable.'):''),true);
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
      if (id==='linkedFilter'&&$(id).value==='all') $('linkedResume').checked=false;
      if (id==='linkedResume'&&['all','browse'].includes($('linkedFilter').value)) {
        $('linkedFilter').value=$(id).checked?'browse':'all';
      }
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
  return {loadLibrary,focus,reset,leave:()=>{sequence++;pending=undefined;}};
}
