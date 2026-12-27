import {$,action,currentOwnerKey,dateLabel,message,node,option,reviewSelection} from './ui.js';

const actions = {
  duplicates:'Close extra open tabs',
  progress:'Close tabs for games with progress',
  tracked:'Close other games already on My List',
  installed:'Link installed or played games',
  planning:'Add to My List · Plan to Play',
};
const label = value => actions[value] ?? value;
const number = (count,thing) => count+' '+thing+(count===1?'':'s');
const summary = data => number(data.tabs,'tab')+' · '+number(data.games,'unique game');
const warning = value => node('p',{text:value?.message??value});
const occurrence = tab => ['Tab '+tab.tabId,tab.windowId!=null?'Window '+tab.windowId:'',
  tab.stack || (tab.groupId>=0?'Stack '+tab.groupId:''),tab.title,tab.url].filter(Boolean).join(' · ');

function scopeSelect(data,scan) {
  const select=node('select',{id:'inboxScope','aria-label':'F95 window or stack'},option('','All normal windows'));
  for (const window of data.windows) {
    select.append(option(window.id,'Window '+window.id+' · '+number(window.count,'tab')));
    for (const group of window.groups) {
      select.append(option(window.id+':'+group.id,'Window '+window.id+' · '+(group.title||'Stack '+group.id)+' · '+number(group.count,'tab')));
    }
  }
  const {windowId,groupId}=data.scope;
  select.value=[windowId,groupId].filter(id=>id!=null).join(':');
  select.addEventListener('change',action(()=>{
    const [windowId,groupId]=select.value.split(':').map(Number);
    return scan(select.value?{windowId,...(groupId!=null&&{groupId})}:{});
  }));
  return select;
}

const protection=tab=>tab.protected||(tab.deep?'Link to a specific page or post.':'');
const tabAction=(row,tab)=>protection(tab)?'preserved':tab.duplicateOf!=null?'duplicates':
  row.actions.find(name=>name!=='duplicates')??'review';
const tabDescription=(row,tab)=>{
  if (protection(tab)) return 'Kept open · '+protection(tab);
  if (tab.duplicateOf!=null) return 'Extra copy · Keep tab '+tab.duplicateOf;
  return row.actions.includes('duplicates')?'Main copy · '+row.reason:row.reason;
};

function pickGames(data,preview,scan) {
  const {counts,comparison:check,rows}=data;
  const root=node('div',{},scopeSelect(data,scan),node('p',{class:'inbox-total',text:summary(data)}));
  if (!data.tabs) {
    root.append(node('p',{text:'No F95 threads in this scope.'}));
    return root;
  }
  const checked=new Set(),excluded=new Set();
  const active=row=>row.actions.some(name=>checked.has(name));
  const included=row=>active(row)&&!excluded.has(row.thread);
  const selected=()=>rows.filter(included);
  const countTabs=row=>row.occurrences.filter(tab=>checked.has(tabAction(row,tab))).length;
  const unavailable=check.checked<data.games;
  const noInventory=!check.complete&&check.coverage!=='partial';
  const noMatches={
    duplicates:'No removable copies in these windows.',
    progress:'No verified games with progress in these tabs.',
    tracked:unavailable?'Some My List checks failed. Scan again to retry.':check.accountMatches?
      'Account matches are protected or still need page verification.':'No tracked F95 threads matched these tabs.',
    installed:noInventory?'No current Desktop inventory is available.':unavailable?'Some My List checks failed.':
      check.desktopMatches?'Desktop matches are already tracked, protected or waiting for verification.':
      'No installed or played game has a confirmed matching F95 ID.',
    planning:unavailable?'Some My List checks failed.':'No eligible games are missing from My List.',
  };
  const descriptions={
    duplicates:'Extra copies of the same open thread. Keeps one unless it qualifies for another action.',
    progress:'Matching F95 ID and saved progress, play history or playing or completed status. Progress stays unchanged.',
    tracked:'Verified list entries without play progress, including Plan to Play.',
    installed:'Add confirmed Desktop matches to your account first.',
    planning:'No match in My List or known Desktop games. Selected entries follow your profile visibility.',
  };
  const fieldset=node('fieldset',{class:'inbox-actions'},node('legend',{text:'1 · Choose actions'}));
  for (const [name,text] of Object.entries(actions)) {
    const input=node('input',{type:'checkbox',value:name});
    input.disabled=!counts[name];
    input.addEventListener('change',()=>{
      if (input.checked) checked.add(name);
      else checked.delete(name);
      render();
    });
    fieldset.append(node('label',{class:'check'},input,node('span',{},
      node('strong',{text:text+' · '+number(counts[name]??0,'tab')}),
      node('small',{text:counts[name]?descriptions[name]:noMatches[name]}))));
  }

  const tally=node('small',{'aria-live':'polite'});
  const plan=node('button',{id:'inboxPreview',class:'primary',text:'Preview selected actions',
    click:()=>preview([...checked],selected().map(row=>String(row.thread)))});
  const bar=node('div',{class:'inbox-bar'},tally,plan);
  const search=node('input',{id:'inboxSearch',type:'search',placeholder:'Search game or thread ID','aria-label':'Search open games'});
  const filter=node('select',{id:'inboxFilter','aria-label':'Show F95 games'},
    option('all','All games · '+rows.length),option('chosen','Eligible for chosen actions'),option('selected','Selected games'),
    option('duplicates','With extra open tabs'),option('preserved','With protected tabs'),option('review','Needs review'));
  const matches=row=>{
    const query=search.value.trim().toLowerCase();
    if (query&&!row.title.toLowerCase().includes(query)&&!String(row.thread).includes(query)) return false;
    if (filter.value==='chosen') return active(row);
    if (filter.value==='selected') return included(row);
    return filter.value==='all'||row.occurrences.some(tab=>tabAction(row,tab)===filter.value);
  };
  const list=node('div',{id:'inboxGames'});
  const visible=node('small');
  const setAll=value=>{
    for (const row of rows) if (active(row)) {
      if (value) excluded.delete(row.thread);
      else excluded.add(row.thread);
    }
    render();
  };
  const all=node('button',{id:'inboxSelectAll',text:'Select all eligible'});
  const clear=node('button',{id:'inboxClear',text:'Clear selection'});
  all.addEventListener('click',()=>setAll(true));
  clear.addEventListener('click',()=>setAll(false));
  function sync() {
    const games=selected(),tabs=games.reduce((n,row)=>n+countTabs(row),0);
    tally.textContent=checked.size?number(games.length,'game')+' · '+number(tabs,'tab')+' selected':
      'Choose an action to select games.';
    plan.disabled=!tabs;
    plan.textContent=tabs?'Preview '+number(tabs,'tab'):'Preview selected actions';
    clear.disabled=!games.length;
    all.disabled=!checked.size||!rows.some(row=>active(row)&&!included(row));
  }
  function card(row) {
    const eligible=active(row);
    const article=node('article',{class:'review-row','data-thread':row.thread});
    const title=node('strong',{text:row.title||'Untitled F95 page'});
    if (eligible) {
      const box=node('input',{type:'checkbox','aria-label':'Include '+row.title});
      box.checked=included(row);
      box.addEventListener('change',()=>{
        if (box.checked) excluded.delete(row.thread);
        else excluded.add(row.thread);
        if (filter.value==='selected') render();
        else sync();
      });
      article.append(node('label',{class:'check'},box,title));
    } else article.append(title);
    const available=row.actions.filter(name=>!checked.size||checked.has(name));
    const extra=row.occurrences.filter(tab=>tab.duplicateOf!=null).length;
    const protectedTabs=row.occurrences.filter(protection);
    const held=row.occurrences.some(tab=>tabAction(row,tab)==='review');
    article.append(node('small',{text:'Thread '+row.thread+' · '+number(row.occurrences.length,'open tab')}),
      ...(available.length?[node('div',{class:'inbox-eligible',text:available.map(name=>name==='duplicates'?
        label(name)+' · '+extra:label(name)).join(' + ')})]:[]),
      node('small',{text:(held?'Needs review · ':'')+row.reason}));
    if (protectedTabs.length) article.append(node('p',{class:'inbox-kept',text:'Protected · '+
      [...new Set(protectedTabs.map(protection))].join(' ')}));
    article.append(node('details',{},node('summary',{text:'View '+number(row.occurrences.length,'tab')+' and URLs'}),
      ...row.occurrences.map(tab=>node('p',{},node('strong',{text:tabDescription(row,tab)}),
        node('small',{text:occurrence(tab)})))));
    return article;
  }
  function render() {
    sync();
    const found=rows.filter(matches);
    list.replaceChildren();
    let shown=0;
    const next=()=>{
      const page=found.slice(shown,shown+30);
      shown+=page.length;
      list.append(...page.map(card));
      visible.textContent='Showing '+shown+' of '+number(found.length,'matching game');
      if (shown<found.length) {
        const more=node('button',{text:'Show more games · '+(found.length-shown)+' remaining',click:()=>{more.remove();next();}});
        list.append(more);
      }
    };
    next();
    if (!found.length) list.append(node('p',{text:'No games match this view.'}));
  }
  search.addEventListener('input',render);
  filter.addEventListener('change',render);
  const show=(key)=>{
    filter.value=key;
    search.value='';
    render();
    filter.scrollIntoView({block:'center'});
    filter.focus({preventScroll:true});
  };
  const coverage=check.complete?'complete':({partial:'incomplete',stale:'expired','not-connected':'not received',
    'multiple-desktops':'multiple devices',unavailable:'unavailable'})[check.coverage]??'incomplete';
  root.append(
    node('small',{text:'Each unique game is one F95 thread ID. Extra tabs are copies in the selected windows.'}),
    node('div',{class:'inbox-comparison'},
      node('div',{text:'My List · '+(check.checked?check.accountMatches+(check.accountMatches===1?' match':' matches')+
        ' across '+number(check.checked,'checked thread'):'Unable to check account matches')}),
      node('div',{text:'Desktop · '+(noInventory?'Inventory '+coverage:number(check.desktopMatches,'matching ID')+' · '+coverage)}),
      ...data.warnings.map(warning)),
    node('div',{class:'buttons'},
      ...[['preserved','protected'],['review','to review']].filter(([key])=>counts[key]).map(([key,text])=>
        node('button',{'data-breakdown':key,text:counts[key]+' '+text+' · Why?',click:()=>show(key)}))),
    fieldset,node('h3',{text:'2 · Review selected games'}),
    node('small',{text:'Choosing an action checks all eligible games. Uncheck any to skip. Search only changes what you see. Preview never saves games or closes tabs.'}),
    bar,node('div',{class:'inbox-search'},search,filter),node('div',{class:'buttons'},all,clear),visible,list);
  render();
  return root;
}

function previewContents(plan,run) {
  const {token,eligible,kept,save,phase}=plan;
  const selected=new Set(eligible.map(row=>row.tabId));
  const close=node('button',{id:'inboxClose',class:'primary',click:()=>run('close',{token,selectedTabIds:[...selected]})});
  const update=()=>{
    close.textContent='Close '+number(selected.size,'selected tab');
    close.disabled=!selected.size;
  };
  const selection=reviewSelection('inboxCloseSelection',eligible.map(row=>row.tabId),selected,update);
  const controls=eligible.map(tab=>{
    if (phase!=='ready'||plan.stale) return node('div',{class:'review-row'},
      node('strong',{text:label(tab.action)}),node('small',{text:occurrence(tab)}));
    const box=node('input',{type:'checkbox','data-close':tab.tabId});
    selection.bind(box,tab.tabId);
    return node('label',{class:'check'},box,node('span',{},node('strong',{text:label(tab.action)}),
      node('small',{text:occurrence(tab)})));
  });
  const preview=node('div',{},node('h3',{text:phase==='ready'?'Review before closing':'Preview'}),
    node('p',{text:summary({tabs:eligible.length+kept.length,games:new Set([...eligible,...kept].map(tab=>tab.thread)).size})}),
    ...(plan.warnings??[]).map(warning));
  if (phase==='ready'&&save.length) preview.append(node('p',{text:
    number(save.filter(item=>item.verified).length,'game')+' verified in My List. Open Desktop → Library → Plan to Play to find planned games.'}));
  if (save.length) preview.append(node('details',{},node('summary',{text:number(save.length,'game')+
    (phase==='prepare'?' to save':' in the save request')+' · Review games'}),
    ...save.map(item=>node('p',{text:[item.title,'Thread '+item.thread,label(item.action)].join(' · ')}))));
  if (phase==='prepare') preview.append(
    node('p',{text:save.length?'Entries follow your profile visibility. Shared game pages may be created. No tabs will close.':
      'Verify the current evidence and create a recovery archive. No tabs will close.'}),
    node('button',{id:'inboxApply',class:'primary',text:save.length?'Save and verify games':'Verify and prepare archive',click:()=>run('apply',{token})}));
  if (phase==='pending') preview.append(node('p',{text:'Waiting for verification. Tabs stay open.'+
    (plan.retryAt?' Next check '+dateLabel(plan.retryAt)+'.':'')}),
    node('button',{text:'Check saved games',click:()=>run('resume')}));
  if (phase==='ready'&&plan.stale) preview.append(node('p',{text:'This preview expired. Scan again to check current tabs. The recovery archive is still available.'}));
  else if (phase==='ready'&&eligible.length) preview.append(
    node('p',{text:'Review the checked URLs below. Only tabs that pass the final check will close. Restore them from Settings → Advanced → Session archives.'}),
    node('div',{class:'inbox-bar'},...(eligible.length>1?[selection.toggle]:[]),close));
  preview.append(node('h4',{text:number(eligible.length,'tab')+(phase==='ready'?' eligible to close':' already verified')}),
    ...controls,node('details',{},node('summary',{text:number(kept.length,'tab')+' staying open · Show reasons'}),
    ...kept.map(tab=>node('div',{class:'review-row'},node('strong',{text:tab.reason}),node('small',{text:occurrence(tab)})))));
  preview.append(node('div',{class:'buttons'},node('button',{text:phase==='pending'?'Stop retries and clear preview':'Clear preview',
    click:()=>run('discard',{token})})),node('small',{text:'Clearing keeps saved games, recovery archives and tabs.'}));
  return preview;
}

export function setupGameInbox() {
  const root=$('inboxBody'),notice=$('inboxMessage'),refresh=$('inboxRefresh');
  let owner,version=0,scope={},active,busy=false,scanId;
  function reset() {
    version++;
    owner=null;
    scanId=null;
    active=null;
    refresh.textContent='Scan again';
    scope={};
    busy=false;
    notice.textContent='';
    root.replaceChildren();
  }
  const available=v=>version===v&&!$('gameInbox').hidden;
  async function run(mode,payload={}) {
    if (busy) return;
    const v=++version;
    busy=true;
    if (mode==='scan') root.replaceChildren();
    root.inert=true;
    refresh.disabled=true;
    notice.toggleAttribute('data-error',false);
    notice.textContent=({scan:'Starting F95 scan…',plan:'Checking the combined preview…',
      apply:'Saving and verifying games…',close:'Rechecking selected tabs…',discard:'Clearing preview…'})[mode]??'Checking saved games…';
    try {
      const current=await currentOwnerKey();
      if (!available(v)) return;
      if (!current || owner && owner!==current) {
        root.replaceChildren();
        owner=null;
        throw Error(current?'The connected account changed. Scan again.':'Sign in to OmniList and scan again.');
      }
      owner=current;
      const send=(action,fields)=>message('inbox-'+action,{owner,...fields});
      if (mode==='scan') {
        $('gameInbox').scrollTop=0;
        scope=payload.scope??{};
        scanId=crypto.randomUUID();
        const {result,saved}=await send('scan',{scope,scanId});
        if (!available(v)) return;
        if (!saved) {
          active=null;
          refresh.textContent='Scan again';
          root.replaceChildren(pickGames(result,(actions,selection)=>run('plan',{scope,actions,selection}),scope=>run('scan',{scope})));
          notice.textContent='';
          return;
        }
        active=saved;
      } else {
        const result=await send(mode,payload);
        if (!available(v)) return;
        if (mode==='close') {
          active=null;
          refresh.textContent='Scan again';
          notice.textContent=number(result.closed.length,'tab')+' closed · '+number(result.kept.length,'selected tab')+' kept open';
          root.replaceChildren(...result.kept.map(tab=>warning('Tab '+tab.tabId+' · '+tab.reason)),
            node('button',{'data-view':'archivesView',text:'Open recovery archives'}));
          return;
        }
        if (mode==='discard'||!result) {
          active=null;
          busy=false;
          return run('scan',{scope});
        }
        active=result;
      }
      root.replaceChildren(previewContents(active,run));
      refresh.textContent=active.phase==='pending'?'Check now':'Scan again';
      notice.textContent='';
      $('gameInbox').scrollTop=0;
    } catch (error) {
      if (available(v)) {
        notice.textContent=error.message;
        notice.toggleAttribute('data-error',true);
      }
    } finally {
      if (version===v) {
        scanId=null;
        busy=false;
        root.inert=false;
        refresh.disabled=false;
      }
    }
  }
  refresh.addEventListener('click',()=>{
    if (active?.phase==='pending') return run('resume');
    if (active) return run('discard',{token:active.token});
    return run('scan',{scope});
  });
  chrome.runtime.onMessage.addListener((event,sender)=>{
    if (sender.id===chrome.runtime.id&&event?.type==='inbox-progress'&&scanId&&event.scanId===scanId&&event.owner===owner) {
      notice.textContent='Checking '+number(event.threads,'F95 thread')+' against My List · Batch '+event.batch+' of '+event.batches;
    }
    if (sender.id===chrome.runtime.id&&event?.type==='inbox-preview-changed'&&event.owner===owner&&
        !$('gameInbox').hidden&&active?.phase==='pending') void run('resume');
  });
  return {reset,open:()=>{reset();return run('scan');}};
}
