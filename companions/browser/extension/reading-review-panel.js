import {$,currentOwnerKey,dateLabel,message,node,onClick,reviewSelection} from './ui.js';

import {chapterLabel} from './core/mangak-migration.js';

const quantity=(n,unit)=>n+' '+unit+(n===1?'':'s');
const label={ready:'Ready to save',unmatched:'No catalog match',series:'Series without a chapter',
  ambiguous:'Several editions',decision:'Choose an edition',failed:'Needs another check',held:'Kept open',
  saved:'Saved to My List',verified:'Saved and verified',skipped:'Not selected'};
const choices={
  ready:{id:'readingSave',mode:'save',title:'Save selected matches',all:'Save all confident matches',
    hint:'Each checked title will be linked to its matching page. You can clear the selection and pick individual titles.'},
  unmatched:{id:'readingCreate',mode:'create',title:'Create selected pages',
    hint:'Save the selected chapters to My List and create missing OmniList pages. Catalog details may need review. Tabs stay open.'},
  series:{id:'readingPlanSeries',mode:'plan',title:'Add to Plan to Read',
    hint:'Add selected titles without setting a chapter. Missing pages will be created. Existing list progress stays intact.'},
  ambiguous:{id:'readingSendDecisions',mode:'decisions',title:'Save to compare editions',
    hint:'Save selected sources privately to compare editions in Conflicts. OmniList may create catalog pages. Tabs stay open.'},
};

function planRow(row,selection,origin) {
  const title=row.url?node('a',{href:row.url,target:'_blank',rel:'noopener noreferrer',text:row.title}):row.title;
  const source=row.tabCount?quantity(row.tabCount,'open tab'):'Earlier capture';
  const chapter=row.chapter?'Ch. '+chapterLabel(row.url,row.chapter):null;
  const work=['saved','verified','decision'].includes(row.state)&&/^[0-9a-f]{24}$/u.test(row.mediaId);
  const identity=row.state==='ready'?(row.existing?'In your list':'New title'):null;
  const input=node('input',{type:'checkbox','aria-label':'Include '+row.title});
  selection?.bind(input,row.sourceKey);
  return node('article',{class:'review-row match-row','data-match':row.state},
    node('div',{class:'match-title'},...(selection?[input]:[]),node('h3',{},title),node('span',{text:chapter??''})),
    node('small',{text:[row.site,source,row.positions>1?quantity(row.positions,'position'):null,identity].filter(Boolean).join(' · ')}),
    ...(work?[node('a',{class:'work-link',href:origin+'/works/'+row.mediaId,target:'_blank',rel:'noopener noreferrer',text:'Open OmniList page ↗'})]:[]),
    ...(row.reason&&row.state!=='series'&&row.state!=='ambiguous'?[node('p',{text:row.reason})]:[]),
    ...(row.converted?[node('p',{text:'Converted to MangaK. The original MangaBuddy tab stays open.'})]:[]));
}
function skippedRows(rows) {
  return node('details',{},node('summary',{text:rows.length+' kept open'}),
    ...rows.map(row=>node('p',{text:[row.title,row.reason].filter(Boolean).join(' · ')})));
}
export function setupReviewMatches({paged,statusLine,refresh}) {
  let current,owner,sequence=0,busy=false;
  const selections=new Map();
  const info=(text,error=false)=>statusLine('readingPlanStatus',text,error);
  const panel=$('readingPlan');
  const button=(id,text,work,primary=false)=>node('button',{id,text,class:primary?'primary':'',click:()=>run(work)});
  async function run(work) {
    if (!owner||busy) return;
    const v=sequence;
    const same=()=>v===sequence;
    busy=true;
    $('bulkReading').inert=true;
    try {
      if (owner!==await currentOwnerKey()||!same()) throw Error('Check the connected account again.');
      await work(same);
    } catch (error) {
      if (!same()) return;
      const saved=await message('reading-match-current',{owner}).catch(()=>null);
      if (!same()) return;
      display(saved??current);
      info(error.message,true);
    } finally {
      if (same()) {
        $('bulkReading').inert=false;
        busy=false;
      }
    }
  }
  async function advance(mode,same,selection) {
    const token=current.token;
    const allowProviders=$('readingAllowProviders')?.checked===true;
    let result;
    do {
      info(mode==='stop'?'Stopping…':'Saving and checking the account… '+(result?.saved??current.saved)+' verified');
      result=await message('reading-match-save',{owner,token,mode,...(!result&&selection&&{selection:[...selection],allowProviders})});
      if (!same()) return;
    } while (result.task);
    display(result);
    busy=false;
    await refresh();
  }
  async function closePreview(same) {
    info('Checking the account, exact chapters and recovery copy…');
    const token=current.token;
    const {token:closeToken,tabs,keptOpen}=await message('reading-close-preview',{owner,token});
    if (!same()) return;
    const selected=new Set(tabs.map(tab=>tab.tabId));
    const actions=node('div',{class:'buttons'});
    const text=()=>'Close '+quantity(selected.size,'selected tab');
    const close=button('readingCloseConfirm',text(),async valid=>{
      info('Rechecking each selected tab…');
      const {closed,skipped}=await message('reading-close-confirm',{owner,token,closeToken,selectedTabs:[...selected]});
      if (!valid()) return;
      if (closed) {
        current.closed={count:closed,skipped};
        display(current);
      } else {
        display(current);
        panel.prepend(skippedRows(skipped));
        info('Nothing closed. Check the changed tabs.',true);
      }
    });
    const selection=reviewSelection('readingCloseSelection',tabs.map(t=>t.tabId),selected,()=>{
      close.textContent=text();
      close.disabled=!selected.size;
    });
    const checkboxes=tabs.map(tab=>{
      const input=node('input',{type:'checkbox','data-tab':tab.tabId});
      selection.bind(input,tab.tabId);
      return node('label',{class:'check close-reading'},input,node('span',{},
        node('strong',{text:tab.title||'Saved chapter'}),node('small',{text:tab.url})));
    });
    const cancel=button('readingCancelClose','Back to matches',()=>display(current));
    if (tabs.length) actions.append(close);
    actions.append(cancel);
    panel.replaceChildren(node('h3',{text:'Verified reading tabs'}),...(tabs.length>1?[selection.toggle]:[]),
      ...checkboxes,...(keptOpen.length?[skippedRows(keptOpen)]:[]),actions);
    info(tabs.length?'The exact chapters and a recovery copy were verified. Uncheck any tab you want to keep.':
      'There are no eligible tabs to close.');
  }
  function groupSelection(state,items,controls) {
    const {id,mode,title,all}=choices[state];
    const values=items.map(row=>row.sourceKey);
    const remembered=selections.get(state);
    const keys=new Set(values.filter(key=>remembered?remembered.has(key):state==='ready'));
    selections.set(state,keys);
    const action=button(id,'',same=>advance(mode,same,keys),true);
    const selection=reviewSelection(id+'Selection',values,keys,()=>{
      action.textContent=(all&&keys.size===values.length?all:title)+' · '+keys.size;
      action.disabled=!keys.size;
    });
    controls.append(action);
    if (items.length>1) controls.append(selection.toggle);
    return selection;
  }
  function display(plan) {
    if (!plan||plan.token!==current?.token) selections.clear();
    current=plan;
    panel.replaceChildren();
    info('');
    $('readingPreview').hidden=Boolean(plan?.task);
    $('readingPreview').textContent=plan?'Scan again':'Scan open tabs';
    $('readingPreview').className=plan?'':'primary';
    $('readingEarlier').disabled=Boolean(plan?.task);
    const scan=plan?.scan;
    $('readingMetadata').disabled=Boolean(plan?.task);
    $('readingMetadata').textContent=scan?.deferred?'Check next MangaK titles':'Check MangaK metadata';
    $('readingEarlier').checked=Boolean(scan?.includeEarlier);
    $('readingScope').textContent=scan?[
      quantity(scan.chapters,'chapter tab'),quantity(scan.series,'series tab'),
      scan.requests?((scan.recovered??0)+' of '+scan.requests+' MangaK lookups returned metadata'):null,
      scan.deferred?quantity(scan.deferred,'lookup remaining'):null,
      scan.unsupported?quantity(scan.unsupported,'unrecognized reader tab'):null,
      scan.includeEarlier?'Earlier captures included':'Open tabs only',
    ].filter(Boolean).join(' · '):'';
    if (!plan) return;
    const {rows,task,closed}=plan;
    if (!rows.length) {
      info(scan?.series?'No new series to add. Open a chapter to save a reading position.':
        'No matching chapters or series found. Check Reader rules or include earlier captures.');
      return;
    }
    const groups=Object.keys(label).map(state=>[state,rows.filter(row=>row.state===state)]).filter(([,items])=>items.length);
    const counts=Object.fromEntries(groups.map(([state,items])=>[state,items.length]));
    if (closed) {
      info(quantity(closed.count,'tab')+' closed. Recovery is available in Settings under Advanced.');
      panel.append(node('button',{'data-view':'archivesView',text:'View recovery copies'}));
      if (closed.skipped.length) panel.append(skippedRows(closed.skipped));
    } else {
      const summary=[counts.ready&&counts.ready+' ready',counts.verified&&counts.verified+' verified',
        counts.saved&&counts.saved+' saved',counts.ambiguous&&counts.ambiguous+' ambiguous',
        counts.decision&&counts.decision+' in Conflicts',counts.unmatched&&counts.unmatched+' unmatched',
        counts.series&&counts.series+' series',counts.held&&counts.held+' held',counts.failed&&counts.failed+' failed',
        counts.skipped&&counts.skipped+' skipped'];
      panel.append(node('div',{class:'match-counts',title:'Previewed '+dateLabel(plan.createdAt),text:summary.filter(Boolean).join(' · ')}));
      const actions=node('div',{class:'buttons'});
      if (task) {
        info('An unfinished save can be resumed. Verified matches will be kept.');
        actions.append(button('readingResumeSave','Retry save and verification',same=>advance(task,same),true),
          button('readingStopSave','Stop save',same=>advance('stop',same)));
      } else {
        if (counts.decision||counts.ambiguous) actions.append(node('button',{'data-view':'conflicts',text:'View Conflicts'}));
        if (rows.some(row=>row.state==='verified'&&row.tabCount)) {
          actions.append(button('readingCheckClose','Check tabs for safe close',closePreview));
        }
      }
      if (actions.children.length) panel.append(actions);
      if (!task&&(counts.unmatched||counts.series)) panel.append(node('label',{class:'check scan-hint'},
        node('input',{type:'checkbox',id:'readingAllowProviders'}),'Also look up new titles in external catalogs when saving'));
    }
    const jump=node('div',{class:'buttons match-jump'});
    if (groups.length>1&&rows.length>8&&!closed) panel.append(jump);
    for (const [state,items] of groups) {
      const section=node('section',{class:'match-section'});
      const controls=node('div',{class:'buttons match-actions'});
      const selection=!task&&!closed&&choices[state]?groupSelection(state,items,controls):null;
      const heading=node('h4',{text:label[state]+' · '+items.length,tabindex:-1});
      jump.append(node('button',{text:label[state],click:()=>{heading.focus();heading.scrollIntoView({block:'start'});}}));
      section.append(heading);
      if (selection) section.append(node('p',{class:'scan-hint',text:choices[state].hint}),controls);
      const list=node('div');
      section.append(list);
      panel.append(section);
      paged(list,items,row=>planRow(row,selection,owner.split('|')[0]));
    }
  }
  const preview=(includeEarlier,lookupMangaK=false)=>run(async same=>{
    info(includeEarlier?'Comparing open tabs and earlier captures with My List…':'Comparing open reading tabs with My List…');
    const result=await message('reading-match-preview',{owner,includeEarlier,lookupMangaK});
    if (same()) display(result);
  });
  onClick('readingMetadata',async()=>{
    if (await chrome.permissions.request({origins:['https://mangak.io/*'],permissions:['webRequest']})) {
      await preview($('readingEarlier').checked,true);
    } else info('MangaK access declined. Your saved links are unchanged.');
  });
  onClick('readingPreview',()=>preview($('readingEarlier').checked));
  $('readingEarlier').addEventListener('change',()=>preview($('readingEarlier').checked));
  const reset=()=>{
    sequence++;
    busy=false;
    owner=null;
    $('bulkReading').hidden=true;
    $('bulkReading').inert=false;
    display(null);
  };
  return {reset,preview,busy:()=>busy,load:(key,plan)=>{
    if (owner!==key) reset();
    owner=key;
    $('bulkReading').hidden=!key;
    if (!busy) display(plan);
  }};
}
