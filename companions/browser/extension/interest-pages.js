import {gameGrade} from './core/games.js';
import {exactReturnLinks} from './core/private-links.js';
import {WEBSITE_ORIGIN} from './core/website.js';
import {$,currentOwnerKey,dateLabel,node,onClick} from './ui.js';

const perPage=10;
const displayVersion=value=>typeof value==='string'?value:value?.value;
const needsReview=row=>row.conflict!==false||row.trackingId&&!row.verified||row.state==='ignored';
const missing=row=>!row.details?.description||!row.details?.tags?.length||!row.details?.developer;
const text=value=>String(value??'').toLocaleLowerCase();

function match(row,query,filter) {
  const details=row.details??{};
  if (query&&![row.title,row.externalId,details.title,details.description,details.developer,...(details.aliases??[]),
      ...(details.tags??[]),...exactReturnLinks(row)].some(value=>text(value).includes(query))) return false;
  if (filter==='watchlist') return !needsReview(row)&&!row.trackingId&&row.state==='watchlist';
  if (filter==='tracked') return row.trackingId&&!needsReview(row);
  if (filter==='missing') return missing(row);
  if (filter==='update') return row.hasUpdate===true;
  if (filter==='review') return needsReview(row);
  return true;
}

export function setupInterestPages() {
  let pages,owner,page=0;
  const open=async(url,expected)=>{
    if (!expected||await currentOwnerKey()!==expected) throw new Error('Refresh games for the current account.');
    await chrome.tabs.create({url});
  };
  function renderPage() {
    const query=text($('privateGameSearch').value.trim()), filter=$('privateGameFilter').value;
    const matches=(pages?.rows??[]).filter(row=>match(row,query,filter));
    const total=Math.max(1,Math.ceil(matches.length/perPage));
    page=Math.min(Math.max(page,0),total-1);
    $('privateGameCount').textContent=pages?matches.length+' shown · '+pages.rows.length+' account games · Last checked '+
      dateLabel(pages.checkedAt):owner?'Refresh account to load saved games.':'Sign in to see My List.';
    $('privateGamePager').hidden=total<=1;
    $('privateGamePage').textContent=(page+1)+' / '+total;
    $('privateGameBack').disabled=page===0;
    $('privateGameNext').disabled=page+1===total;
    const expected=owner;
    $('privateGameRows').replaceChildren(...matches.slice(page*perPage,(page+1)*perPage).map(row=>{
      const details=row.details??{}, tracking=row.tracking??{};
      const title=details.title||row.title||'F95 thread '+row.externalId;
      const links=exactReturnLinks(row),grade=gameGrade(tracking.rating);
      const state=needsReview(row)?'Review source':row.trackingId?tracking.status||'Tracked':
        row.state==='watchlist'?'Saved link':row.state;
      const installed=displayVersion(row.installedVersion)||displayVersion(tracking.installedVersion);
      const played=displayVersion(tracking.lastPlayedVersion);
      const version=displayVersion(row.latestVersion)||details.version;
      const summary=['F95 '+row.externalId,state,details.developer,tracking.rating!=null?'Rating '+tracking.rating+'/10'+
        (grade?' ('+grade+')':''):null,tracking.progress!=null?'Progress '+tracking.progress:null,
        installed&&'Installed '+installed,played&&'Last played '+played,version&&'Release '+version,
        row.hasUpdate===true?'Has update':row.hasUpdate===false?'Up to date':'Update unknown',
        details.tags?.join(', ')].filter(Boolean).join(' · ');
      const record=WEBSITE_ORIGIN+(row.mediaId?'/games/'+row.mediaId:'/discovery/games/'+row.externalId);
      const canonical='https://f95zone.to/threads/'+row.externalId+'/';
      const actions=node('div',{class:'buttons'},node('button',{text:row.mediaId?'Open OmniList page':'Review source',click:()=>open(record,expected)}),
        node('button',{text:'Open thread',click:()=>open(canonical,expected)}));
      const originals=node('details',{},node('summary',{text:links.length+' saved return '+(links.length===1?'link':'links')}),
        ...links.map(url=>node('button',{text:url,click:()=>open(url,expected)})));
      const meta=[details.aliases?.length?'Also known as '+details.aliases.join(', '):null,
        details.capturedAt?'Captured '+dateLabel(details.capturedAt):'',missing(row)?'Incomplete metadata':''].filter(Boolean).join(' · ');
      return node('article',{class:'review-row','data-thread':row.externalId},node('h3',{text:title}),node('small',{text:summary}),
        details.description?node('p',{text:details.description}):'',meta?node('small',{text:meta}):'',actions,
        links.length?originals:node('small',{text:'Save an open tab to keep its exact return link.'}));
    }));
  }
  for (const id of ['privateGameSearch','privateGameFilter']) $(id).addEventListener('input',()=>{page=0;renderPage();});
  onClick('privateGameBack',()=>{page--;renderPage();});
  onClick('privateGameNext',()=>{page++;renderPage();});
  return (scope,cache)=>{
    if (scope!==owner) {
      $('privateGameSearch').value='';
      $('privateGameFilter').value='';
      page=0;
    }
    owner=scope;
    pages=cache;
    renderPage();
  };
}
