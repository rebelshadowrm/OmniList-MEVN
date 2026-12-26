import {evidenceId,gameGrade,gameInbox,gameState,gameStates,importGameEvidence,matchesGameFilter} from './core/games.js';
import {describe} from './core/adapters.js';
import {get} from './core/db.js';
import {webUrl} from './core/archive.js';
import {providerHost} from './core/game-source.js';
import {cachedInterestPages,interestArchive} from './core/game-interests.js';
import {interestPlan} from './core/interest-plan.js';
import {setupInterestPages} from './interest-pages.js';
import {$, action, currentOwnerKey, message, node, onClick, onFile, option, status} from './ui.js';
import {setupBacklog} from './backlog.js';
import {feedState} from './core/feed-monitor.js';
import {releaseControls} from './monitoring.js';

const labels = {pending:'Pending', seen:'Seen', followed:'Followed', dismissed:'Dismissed'};
const pageSize = 45;

export function setupGames() {
  const refreshBacklogEvidence=setupBacklog(loadFile);
  const showPages=setupInterestPages();
  let page=0,selection=new Map(),interestOwner,timer,context={},checking,notesFor,pendingArchive;
  const selectedTabs=()=>[...$('interestTabs').selectedOptions].map(item=>selection.get(item.value)).filter(Boolean);
  function clearNotes() {
    for (const input of $('interestNotes').querySelectorAll('input,textarea')) input.value='';
    $('interestNotes').open=false;
    notesFor=undefined;
  }
  function compareSelected() {
    const plan=interestPlan(selectedTabs(),context);
    $('interestCounts').textContent=[plan.occurrences+' tabs',plan.threads+' threads',plan.installed+' known installed',
      plan.copies+' available Desktop copies'].join(' · ');
    const ids=new Set(plan.rows.filter(row=>!row.hold).map(row=>row.id));
    const thread=ids.size===1?[...ids][0]:null;
    if (thread!==notesFor) clearNotes();
    notesFor=thread;
    $('interestNotes').hidden=!thread;
    $('interestPlan').replaceChildren(...plan.rows.map(({tab,id,stack,action,reason,version,hold})=>{
      const label=['Tab '+(tab.tabId??tab.id),'Window '+tab.windowId,stack?'Stack '+stack:'',id&&'F95 '+id,version&&'v'+version]
        .filter(Boolean).join(' · ');
      const defer=()=>{
        const item=[...$('interestTabs').options].find(item=>item.value===tab.id);
        if (item) item.selected=false;
        $('interestScope').value='';
        compareSelected();
      };
      return node('article',{class:'review-row','data-tab':tab.tabId,'data-held':hold?'true':null},node('small',{text:label}),
        node('strong',{text:action}),node('p',{text:reason}),
        node('details',{},node('summary',{text:tab.title||'Inspect original link'}),
          node('a',{text:tab.url,href:tab.url,target:'_blank',rel:'noopener noreferrer'})),
        node('button',{text:'Defer this tab',click:defer}));
    }));
    return plan;
  }
  async function refreshPages() {
    const owner=await currentOwnerKey();
    if (!owner||owner!==interestOwner) throw new Error('Sign in to compare your private account.');
    const before=context;
    before.current=false;
    $('interestCheck').textContent='Checking private account pages…';
    try {
      const pages=await message('interest-refresh',{owner});
      if (owner!==interestOwner||before!==context) return;
      Object.assign(context,{pages,current:true});
      showPages(owner,pages);
      $('interestCheck').textContent='Account checked. No F95 pages fetched.';
    } catch (error) {
      if (owner===interestOwner&&before===context) $('interestCheck').textContent=error.message+' Retry Refresh account.';
    }
    if (before===context) compareSelected();
  }
  onClick('refreshInterests',()=>checking=refreshPages());
  async function loadFile(value) {
    const imported=interestArchive(value);
    await chooseTabs(imported);
    $('interestSelection').scrollIntoView({block:'start'});
  }
  onFile('interestFile',loadFile);
  onClick('listInterests',()=>chooseTabs());
  async function chooseTabs(imported) {
    const owner=await currentOwnerKey();
    const [archive,config,evidence,pages,local]=await Promise.all([imported||message('inspect'),get('settings','preferences'),
      get('settings',evidenceId(owner)),cachedInterestPages(owner),gameInbox(owner)]);
    if (owner!==interestOwner) throw new Error('The linked account changed. Open F95 Tabs again.');
    context={groups:archive.groups,keepOpen:config?.keepOpen,observations:evidence?.observations,pages,local,imported};
    const tabs=archive.tabs.filter(tab=>providerHost(webUrl(tab.url))==='F95');
    selection=new Map(tabs.map(tab=>[tab.id,tab]));
    $('interestSelection').hidden=!tabs.length;
    if (!tabs.length) throw new Error('No F95 thread tabs found.');
    $('interestSource').textContent=imported?'Saved session · Private import only. No tab closure.':'Open tabs · Local archive before saving';
    $('interestScope').replaceChildren(option('','Select individual tabs'),option('all',imported?'All F95 links in file':'All open F95 tabs'),
      ...archive.windows.filter(w=>tabs.some(t=>t.windowId===w.id)).map(w=>option(w.id,'Window '+w.id)),
      ...archive.groups.filter(g=>tabs.some(t=>t.windowId===g.windowId&&t.groupId===g.id))
        .map(g=>option(g.windowId+':'+g.id,'Stack · '+(g.title||g.id))));
    $('interestTabs').replaceChildren(...tabs.map(tab=>option(tab.id,'Tab '+(tab.tabId??tab.id)+' · '+tab.url)));
    clearNotes();
    compareSelected();
    if (owner) await (checking=refreshPages());
  }
  $('interestScope').addEventListener('change',()=>{
    const [windowId,groupId]=$('interestScope').value.split(':');
    for (const item of $('interestTabs').options) {
      const tab=selection.get(item.value);
      item.selected=windowId==='all'||Boolean(windowId)&&Number(windowId)===tab.windowId&&(!groupId||Number(groupId)===tab.groupId);
    }
    compareSelected();
  });
  $('interestTabs').addEventListener('change',()=>{$('interestScope').value='';compareSelected();});
  function showInterest(job,owner) {
    if (owner!==interestOwner) return;
    clearTimeout(timer);
    $('interestStatus').textContent=job?[
      job.stopped?'Stopped for review':job.done?'Account check finished':job.paused?'Paused':'Saved locally. Waiting for Website verification',
      job.occurrences+' archived tabs',job.saved+' private interests',job.tracked+' already tracked',job.held+' need review or were skipped',
      job.error,job.retryAt>Date.now()?'Retry after '+new Date(job.retryAt).toLocaleTimeString():null,
    ].filter(Boolean).join(' · '):'';
    $('resumeInterests').hidden=!job?.paused;
    pendingArchive=job?.paused?job.archiveId:null;
    $('holdInterests').hidden=!pendingArchive;
    if (!pendingArchive) $('holdInterests').open=false;
    $('interestRecovery').hidden=!job||job.fromFile;
    $('saveInterests').disabled=Boolean(job&&!job.done);
    if (job&&!job.done&&!job.paused) timer=setTimeout(()=>void render().catch(error=>status(error.message,true)),1000);
  }
  async function startInterest(resume) {
    const owner=await currentOwnerKey();
    if (!owner||owner!==interestOwner) throw new Error('Sign in and select tabs for the current account.');
    if (!resume) await checking;
    if (!resume&&!context.current) throw new Error('Refresh account to review the current associations before saving.');
    const tabs=resume?undefined:selectedTabs();
    if (!resume&&!tabs.length) throw new Error('Select a window, stack or individual F95 tabs.');
    const held=resume?[]:compareSelected().rows.filter(row=>row.hold).map(row=>row.tab.id);
    const notes=!resume&&notesFor?{title:$('interestTitle').value.trim(),developer:$('interestDeveloper').value.trim(),
      version:$('interestVersion').value.trim(),description:$('interestDescription').value.trim(),
      tags:$('interestTags').value.split(',').map(text=>text.trim()).filter(Boolean)}:undefined;
    $('interestStatus').textContent='Preserving your selection locally…';
    const file=!resume&&context.imported?{...context.imported,tabs:[]}:undefined;
    const job=await message('interest-start',{owner,selection:tabs,held,notes,file});
    showInterest(job,owner);
    $('interestSelection').hidden=true;
    clearNotes();
    $('gameFilter').value='';
    await render();
  }
  onClick('saveInterests',()=>startInterest(false));
  onClick('resumeInterests',()=>startInterest(true));
  onClick('stopInterests',async()=>{
    const owner=interestOwner,archiveId=pendingArchive;
    if (!owner||!archiveId) return;
    const job=await message('interest-stop',{owner,archiveId});
    if (owner!==interestOwner) return;
    context.current=false;
    compareSelected();
    showInterest(job,owner);
  });
  async function render() {
    const owner=await currentOwnerKey();
    if (interestOwner!==owner) {
      selection.clear();
      context={};
      clearNotes();
      $('interestSelection').hidden=true;
      $('interestTabs').replaceChildren();
      $('interestPlan').replaceChildren();
      $('interestScope').replaceChildren();
      $('interestCheck').textContent='';
      showPages(owner,null);
      interestOwner=owner;
    }
    const [records,job,feeds,cache]=await Promise.all([gameInbox(owner),owner&&message('interest-status',{owner}),feedState(owner),
      cachedInterestPages(owner)]);
    if (interestOwner!==owner) return;
    showInterest(job,owner);
    showPages(owner,cache);
    const filter = $('gameFilter').value;
    const rows = records.filter(record=>{
      const feed=feeds.get(record.entry.id);
      return matchesGameFilter({...record,release:feed&&feed.url===record.entry.feedUrl?feed.state:undefined},filter);
    })
      .sort((a,b) => (b.entry.createdAt ?? '').localeCompare(a.entry.createdAt ?? '') || a.entry.title.localeCompare(b.entry.title));
    const pages = Math.max(1, Math.ceil(rows.length / pageSize));
    page = Math.min(page, pages - 1);
    $('gameSummary').textContent = rows.length + ' shown · ' + records.length + ' discoveries';
    $('gamePage').textContent = (page + 1) + ' / ' + pages;
    $('gamePrevious').disabled = page <= 0;
    $('gameNext').disabled = page + 1 >= pages;
    $('gameRows').replaceChildren(...rows.slice(page * pageSize, (page + 1) * pageSize).map(({entry, assessment,interest,tracking,conflict}) => {
      const select = node('select', {'aria-label':'Review state for ' + entry.title}, ...gameStates.map(state => option(state, labels[state])));
      select.value = gameState(entry);
      select.addEventListener('change', action(async () => {
        await message('game-review-state', {id:entry.id, state:select.value});
        await render();
      }));
      const occurrences = entry.references.reduce((count, ref) => count + (ref.captures?.length ?? 0), 0);
      const reference = entry.references.find(ref => ['F95','ITCHIO'].includes(ref.source));
      const link = reference && /^https?:\/\//i.test(reference.url) ? node('button', {
        text:reference.source === 'F95' ? 'Open thread' : 'Open project', click:() => chrome.tabs.create({url:reference.url}),
      }) : '';
      const channel = value => value ? ' (' + value + ')' : '';
      const grade=gameGrade(tracking?.rating);
      const versions = [assessment.installedVersion && 'Installed version ' + assessment.installedVersion + channel(assessment.installedChannel),
        assessment.latestVersion && 'Catalog version ' + assessment.latestVersion + channel(assessment.catalogChannel)].filter(Boolean);
      const links=entry.references.filter(ref=>describe(ref.url)?.kind==='game');
      const details=node('details',{},node('summary',{text:links.length+' original links'}),
        ...links.map(ref=>node('p',{},node('a',{href:ref.url,text:ref.url,target:'_blank',rel:'noopener noreferrer'}))));
      return node('article', {class:'review-row'}, node('h3', {text:entry.title}),
        node('small', {text:[reference?.source,interest?.state==='interested'?'Private interest':interest?.state,
          conflict?'Conflicting account associations. Check the provider IDs.':tracking?.status,
          tracking?.rating!=null?'Rating '+tracking.rating+'/10'+(grade?' ('+grade+')':''):null,
          tracking?.lastPlayedVersion?.value&&'Last played '+tracking.lastPlayedVersion.value,
          assessment.label,occurrences+' archived occurrences', ...versions,assessment.note].filter(Boolean).join(' · ')}),
        node('div', {class:'buttons'}, select, link),details,
        releaseControls(entry,owner,feeds.get(entry.id),render));
    }));
  }
  $('gameFilter').addEventListener('change', action(async () => { page = 0; await render(); }));
  $('gamePrevious').addEventListener('click', action(async () => { page--; await render(); }));
  $('gameNext').addEventListener('click', action(async () => { page++; await render(); }));
  onFile('gameEvidence', async file => {
    const owner=await currentOwnerKey();
    const count = await importGameEvidence(file,owner);
    if (owner===interestOwner) {
      context.observations=(await get('settings',evidenceId(owner)))?.observations;
      compareSelected();
    }
    await message('release-feed',{owner,action:'refresh'});
    await Promise.all([render(),refreshBacklogEvidence()]);
    status(count + ' evidence records imported.');
  });
  return render;
}
