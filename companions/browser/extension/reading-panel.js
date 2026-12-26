import {$,currentOwnerKey,message,node,onClick,status,reviewSelection} from './ui.js';

import {setupReadingLibrary} from './reading-library-panel.js';
import {setupReviewMatches} from './reading-review-panel.js';
import {formatLabel} from './core/reading-views.js';
import {chapterLabel} from './core/mangak-migration.js';

const chapter=value=>value==null?'Saved page':'Chapter '+value;
const link=(url,text)=>node('a',{href:url,target:'_blank',rel:'noopener noreferrer',text});
const label=(value,count)=>count+' '+value+(count===1?'':'s');
const format=values=>Object.entries(values).map(([name,value])=>{
  const title=name.replace(/[A-Z]/gu,key=>' '+key.toLowerCase());
  const display=value==null?'Not set':typeof value==='object'?JSON.stringify(value):String(value);
  return node('div',{},node('strong',{text:title+' '}),display);
});

function paged(element,rows,render) {
  let count=0;
  element.replaceChildren();
  const next=()=>{
    const slice=rows.slice(count,count+30);
    count+=slice.length;
    const more=node('button',{text:'Show more · '+(rows.length-count)+' remaining',click:()=>{more.remove();next();}});
    element.append(...slice.map(render),...(count<rows.length?[more]:[]));
  };
  next();
}

function editionPages(choices) {
  const result=[];
  for (let i=0;i<choices.length;) {
    const size=choices.length-i===4?4:3;
    result.push(choices.slice(i,i+size));
    i+=size;
  }
  return result;
}

function conflictCard(card,choose,origin) {
  const article=node('article',{class:'review-row','data-conflict':card.type},node('h3',{text:card.title}));
  const pick=(text,choice)=>node('button',{text,click:()=>choose(card,choice)});
  if (card.deferred) {
    article.append(node('p',{text:'Deferred. This decision is still open.'}),pick('Review now','return'));
    return article;
  }
  if (card.type==='edition') {
    const original=card.position;
    const source=node('div',{class:'source-links'});
    if (original.seriesUrl) source.append(link(original.seriesUrl,'Series page ↗'));
    if (original.url) source.append(link(original.url,chapter(chapterLabel(original.url,original.chapter))+' ↗'));
    const reader=new URL(original.url??original.seriesUrl).hostname;
    article.append(node('small',{text:[reader,original.creators?.map(person=>person.name??person).join(', ')]
      .filter(Boolean).join(' · ')}),source,node('p',{text:original.url?'Which edition should keep this chapter and reading history?':'Which edition belongs on your list?'}));
    const options=node('div'),pages=editionPages(card.choices);
    function display(index) {
      options.replaceChildren();
      for (const row of pages[index]) {
        const page=row.mediaId?origin+'/manga/'+row.mediaId:row.urls[0];
        const details=[row.existingTrackingId?'Already in your list':null,formatLabel(row.format??row.kind),...row.publisher,...row.refs];
        const rendered=node('section',{class:'edition'},node('strong',{},page?link(page,row.title+' ↗'):row.title),
          node('div',{class:'author',text:row.creator.length?row.creator.join(', '):'Author unavailable'}),
          node('small',{text:details.filter(Boolean).join(' · ')}),
          ...(row.aliases.length?[node('p',{text:'Also known as '+row.aliases.join(', ')})]:[]),
          ...(row.summary?[node('p',{text:row.summary})]:[]),
          ...(row.conflicts.length?[node('p',{text:row.conflicts.join(' · ')})]:[]),
          pick('Choose edition '+(row.index+1),row.choiceId));
        options.append(rendered);
      }
      if (pages.length>1) options.append(node('div',{class:'buttons'},
        ...(index>0?[node('button',{text:'Previous',click:()=>display(index-1)})]:[]),
        node('small',{text:'Page '+(index+1)+' of '+pages.length}),
        ...(index+1<pages.length?[node('button',{text:'Next editions',click:()=>display(index+1)})]:[])));
    }
    if (pages.length) display(0);
    article.append(options);
    if (card.canCreate) article.append(pick('Create a new OmniList page','new-page'));
    if (card.canSeparate) {
      const other=pick('Keep separate','keep-separate');
      other.title='Keep the current page and all positions without matching an edition.';
      article.append(other);
    }
  } else if (card.type==='verification') {
    article.append(node('p',{text:'The previous choice still needs verification. '+card.reason}),pick('Retry verification','verify'));
  } else {
    const position=card.type==='position';
    article.append(node('p',{text:position?'The reading position changed on another device.':card.reason||'The Website changed during sync.'}));
    const values=node('div',{class:'reading-comparison'});
    for (const [key,title,effect] of [
      ['account','Website',position?'Keep the account position. Preserve the local URL as an alternative.':'Use the Website values and discard the competing local edit.'],
      ['local','This browser',position?'Make this the current chapter. Keep the other position in history.':'Write these edits to the Website and verify the result.'],
    ]) {
      const source=card[key];
      values.append(node('section',{},node('h4',{text:title}),
        ...(position?[node('p',{text:chapter(source.resumeChapter)}),node('small',{text:source.resumeUrl})]:format(source)),
        node('p',{text:effect}),pick(key==='account'?'Use Website':'Use local',key==='account'?'remote':'local')));
    }
    article.append(values);
  }
  article.append(node('div',{class:'buttons'},pick('Defer','defer')));
  return article;
}

export function setupReadingPanel({openDetails,syncOptions}) {
  let version=0,processing=false;
  const statusLine=(id,text,error=false)=>{
    $(id).textContent=text;
    $(id).toggleAttribute('data-error',error);
  };
  const library=setupReadingLibrary({paged,statusLine});
  const bulk=setupReviewMatches({paged,statusLine,refresh:()=>review()});
  function reset() {
    version++;
    library.reset();
    bulk.reset();
    processing=false;
    for (const id of ['conflictRows','readingQueue','conflictStatus','reviewCounts','issueRows','issueStatus',
      'readingPlan','readingPlanStatus','pendingEditions','automaticIssues']) $(id).replaceChildren();
    $('editReview').hidden=true;
    $('tabChoices').replaceChildren();
    $('tabSummary').textContent='';
  }
  async function reviewTabs() {
    const ticket=++version;
    const panel=$('tabChoices');
    panel.replaceChildren();
    statusLine('tabSummary','Comparing open tabs with your saved chapters…');
    try {
      const owner=await currentOwnerKey();
      if (!owner) throw Error('Sign in to check saved chapters.');
      const {rows,counts}=await message('reading-tabs-review',{owner});
      if (ticket!==version) return;
      const confirmed=rows.filter(row=>row.proof);
      statusLine('tabSummary',counts.chapter+' chapter tabs · '+counts.series+' series pages · '+counts.other+' other reader pages');
      panel.append(node('p',{text:confirmed.length+' chapter tabs have an exact saved position. Checking tabs does not change your list or progress.'}));
      if (counts.legacy) {
        const permission={origins:['https://mangak.io/*'],permissions:['webRequest']};
        const granted=await chrome.permissions.contains(permission);
        if (ticket!==version) return;
        if (!granted) panel.append(node('p',{text:'Allow MangaK access to verify renamed series from older MangaBuddy tabs.'}),
          node('button',{text:'Allow MangaK access',click:async()=>{
            if (await chrome.permissions.request(permission)) {
              await message('reader-refresh');
              status('Checking MangaK redirects. Reopen this review after sync finishes.');
            }
          }}));
      }
      const selected=new Set();
      if (confirmed.length) {
        const close=node('button',{id:'closeSavedTabs',class:'primary',click:async()=>{
          const selection=confirmed.filter(row=>selected.has(row.tabId));
          if (!selection.length||ticket!==version) return;
          panel.inert=true;
          try {
            statusLine('tabSummary','Rechecking your selection…');
            const result=await message('reading-tabs-close',{owner,selection});
            if (ticket!==version) return;
            panel.replaceChildren(node('button',{'data-view':'archivesView',text:'Restore closed tabs'}));
            statusLine('tabSummary',result.closed+' closed · '+result.kept+' kept open because they changed or are protected.');
          } finally {panel.inert=false;}
        }});
        const selection=reviewSelection('selectSavedTabs',confirmed.map(row=>row.tabId),selected,()=>{
          close.textContent='Close selected tabs · '+selected.size;
          close.disabled=!selected.size;
        });
        const list=node('div');
        panel.append(node('div',{class:'buttons'},selection.toggle,close),list);
        paged(list,confirmed,row=>{
          const box=node('input',{type:'checkbox'});
          selection.bind(box,row.tabId);
          return node('label',{class:'check review-row'},box,row.title+' · '+chapter(row.chapter)+(row.proof.target!==row.url?' · Saved on MangaK':''));
        });
      }
      const kept=rows.filter(row=>row.reason);
      if (kept.length) {
        const list=node('div');
        panel.append(node('details',{},node('summary',{text:'Staying open · '+kept.length}),list));
        paged(list,kept,row=>node('p',{},link(row.url,row.title),' · '+row.reason));
      }
      if (counts.other) panel.append(node('button',{'data-view':'settings',text:'Add a reading site'}));
    } catch(error) {
      if (ticket===version) statusLine('tabSummary',error.message,true);
    }
  }
  async function conflicts() {
    if (processing) return;
    const v=++version;
    const root=$('conflictRows'),pending=$('pendingEditions');
    root.replaceChildren();
    pending.replaceChildren();
    $('automaticIssues').replaceChildren();
    $('conflictHint').hidden=true;
    $('conflictRefresh').textContent='Refresh';
    statusLine('conflictStatus','Checking unresolved decisions…');
    try {
      const owner=await currentOwnerKey();
      if (!owner) throw new Error('Sign in to OmniList to check conflicts.');
      const {cards,errors}=await message('reading-decisions',{owner});
      const edits=await message('reading-issues',{owner}).catch(error=>({cards:[],errors:[error.message]}));
      errors.push(...edits.errors);
      const auto=await message('automatic-status',{owner});
      const issues=auto.enabled?auto.issues:[];
      const plan=await message('reading-match-current',{owner}).catch(failure=>{errors.push(failure.message);return null;});
      if (v!==version||owner!==await currentOwnerKey()||v!==version) return;
      const saved=new Set(cards.map(card=>card.review?.sourceKey));
      const staged=plan?.rows.filter(row=>row.state==='ambiguous'&&!saved.has(row.sourceKey))??[];
      paged($('automaticIssues'),issues,row=>node('article',{class:'review-row'},
        node('h3',{text:row.title}),node('p',{text:row.reason}),
        ...(row.url?[link(row.url,'Original link ↗')]:[]),
        row.kind==='game'?node('button',{'data-view':'gameInbox',text:'Review F95 Tabs'}):
          node('button',{'data-view':'imports','data-scan':'open',text:'Review reading tabs'})));
      const summary=[issues.length&&label('uncertain link',issues.length),cards.length&&label('edition choice',cards.length),edits.cards.length&&label('sync issue',edits.cards.length),
        staged.length&&label('unsaved edition choice',staged.length)].filter(Boolean).join(' · ');
      if (errors.length) {
        $('conflictRefresh').textContent='Retry';
        statusLine('conflictStatus',(summary?summary+'. ':'')+'Could not check all decisions. '+errors.join(' · '),true);
      } else statusLine('conflictStatus',summary||'No conflicts.');
      $('conflictHint').hidden=Boolean(summary||errors.length);
      const apply=async(text,work)=>{
        if (processing||v!==version) return;
        processing=true;
        root.inert=pending.inert=true;
        statusLine('conflictStatus',text);
        try {
          await work();
        } catch (error) {
          if (v===version) {
            statusLine('conflictStatus',error.message,true);
            $('conflictRefresh').textContent='Retry';
          }
          return;
        } finally {
          processing=false;
          root.inert=pending.inert=false;
        }
        if (v===version) await conflicts();
      };
      const choose=({key,review},choice)=>apply(choice==='defer'?'Deferring…':'Verifying your choice…',
        ()=>message('reading-decide',{owner,key,review,choice}));
      if (staged.length) {
        pending.append(node('h3',{text:'From the last reading scan'}));
        if (plan.task||plan.closed) pending.append(node('p',{text:plan.task?
          'Finish the pending save in Library → Import reading tabs first.':'Scan again in Library before saving more titles.'}));
        else pending.append(node('p',{class:'scan-hint',text:'These sources are not saved yet. Save one privately to compare editions here. OmniList may create a catalog page. The tab stays open.'}));
        const list=node('div');
        pending.append(list);
        paged(list,staged,row=>{
          const article=node('article',{class:'review-row'},node('h3',{text:row.title}));
          const links=node('div',{class:'source-links'});
          if (row.root) links.append(link(row.root,'Series page ↗'));
          if (row.url) links.append(link(row.url,chapter(chapterLabel(row.url,row.chapter))+' ↗'));
          article.append(links);
          if (!plan.task&&!plan.closed) article.append(node('button',{text:'Save to compare editions',
            click:()=>apply('Saving this source and checking available editions…',async()=>{
              let result;
              do {
                result=await message('reading-match-save',{owner,token:plan.token,mode:'decisions',
                  ...(!result&&{selection:[row.sourceKey]})});
                if (v!==version) return;
              } while (result.task);
              const savedRow=result.rows.find(item=>item.sourceKey===row.sourceKey);
              if (savedRow?.state!=='decision') throw Error(savedRow?.reason??'Scan this title again in Library.');
            })}));
          return article;
        });
      }
      paged(root,[...cards,...edits.cards],card=>conflictCard(card,choose,owner.split('|')[0]));
    } catch (error) {
      if (v!==version) return;
      $('conflictRefresh').textContent='Retry';
      statusLine('conflictStatus','Could not check conflicts. '+error.message,true);
    }
  }
  async function issues(owner,v) {
    if (!owner) return;
    let cards,errors;
    try { ({cards,errors}=await message('reading-issues',{owner})); }
    catch (error) {cards=[];errors=[error.message];}
    if (v!==version||owner!==await currentOwnerKey()||v!==version) return;
    $('editReview').hidden=!cards.length&&!errors.length;
    statusLine('issueStatus',errors.join(' · '),errors.length>0);
    const choose=async({key,review:values},choice)=>{
      if (processing||v!==version) return;
      processing=true;
      $('issueRows').inert=true;
      statusLine('issueStatus','Verifying your choice…');
      try {
        await message('reading-decide',{owner,key,review:values,choice});
      } catch (error) {
        if (v===version) statusLine('issueStatus',error.message,true);
        return;
      } finally {processing=false;$('issueRows').inert=false;}
      if (v===version) await review();
    };
    paged($('issueRows'),cards,card=>conflictCard(card,choose,owner.split('|')[0]));
  }
  async function review(scan=false) {
    if (processing||bulk.busy()) return;
    $('editReview').hidden=true;
    const v=++version;
    $('readingQueue').replaceChildren();
    statusLine('reviewCounts','Checking your OmniList account…');
    let owner,result;
    try {
      owner=await currentOwnerKey();
      if (v!==version) return;
      if (!owner) {
        bulk.reset();
        statusLine('reviewCounts','Sign in to OmniList to compare and import reading tabs.');
        return;
      }
      const plan=await message('reading-match-current',{owner});
      if (v!==version) return;
      bulk.load(owner,plan);
      statusLine('reviewCounts','');
      if (scan===true) {
        if (!plan?.task) await bulk.preview(false);
        return;
      }
      result=await message('reading-review-list',{owner});
      if (v!==version||owner!==await currentOwnerKey()||v!==version) return;
    } catch (failure) {
      if (v!==version) return;
      $('reviewRefresh').textContent='Retry';
      statusLine('reviewCounts','Could not check reading tabs. '+failure.message,true);
      return;
    }
    const {queue,error}=result;
    $('bulkReading').hidden=!owner;
    bulk.load(owner,result.plan);
    $('reviewRefresh').textContent=error?'Retry':'Refresh';
    statusLine('reviewCounts',error||'',Boolean(error));
    paged($('readingQueue'),queue.filter(row=>!row.edit),row=>node('article',{class:'review-row'},node('h3',{text:row.title}),node('p',{text:row.reason}),
      node('div',{class:'buttons'},
        ...(row.entryId?[node('button',{text:'Review capture',click:()=>openDetails(row.entryId)})]:[]),
        row.conflict?node('button',{'data-view':'conflicts',text:'Compare choices'}):
          row.manual?node('button',{text:'Retry private link',click:()=>$('manualReader').click()}):
            row.retrySync?node('button',{text:'Retry sync',click:async()=>{
              if (owner!==await currentOwnerKey()) throw Error('The linked account changed.');
              const outcomes=await message('reading-retry-edit',{owner,entryId:row.entryId,sourceKey:row.sourceKey});
              status(outcomes.join(' · ')||'No edits are due for retry.');
              await review();
            }}):node('button',{text:'Retry with sync options',click:syncOptions}))));
    await issues(owner,v);
  }
  onClick('conflictRefresh',conflicts);
  onClick('reviewRefresh',()=>review());
  onClick('openReadingSync',syncOptions);
  return {reset,reviewTabs,loadLibrary:library.loadLibrary,focusLibrary:library.focus,conflicts,review,leave:()=>{version++;library.leave();bulk.reset();}};
}
