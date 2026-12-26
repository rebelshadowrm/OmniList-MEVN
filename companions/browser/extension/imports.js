import {all, get} from './core/db.js';
import {bookmarkFolders, capturedUrl, importedArchive, webUrl} from './core/archive.js';
import {CLEANUP_QUALIFIED} from './core/browser.js';
import {accountKey, visibleToAccount} from './core/account-scope.js';
import {compareChapters,describe} from './core/adapters.js';
import {mangaKLocator} from './core/mangak-migration.js';
import {readerEntry} from './core/reader-library.js';
import {applyReview, gameRow, reviewArchive, saveArchive, saveDecision} from './core/library.js';
import {$, action, dateLabel, download, message, node, onClick, onFile, option, status} from './ui.js';

const perPage = 45;

function relativeChapter(chapter, savedChapters) {
  if (!chapter || !savedChapters.length) return 'No chapter comparison available';
  const orders = savedChapters.map(saved => compareChapters(chapter,saved));
  if (orders.includes(null)) return 'Chapter order uncertain';
  if (orders.includes(-1)) return 'Earlier than saved progress · possible reread';
  if (orders.includes(0)) return 'Same as saved progress';
  return 'Ahead of saved progress · possible next read';
}

function sourceEvidence(url, chapter, note) {
  const link = webUrl(url);
  return node('li',{},...(link ? [node('a',{href:url,target:'_blank',rel:'noopener noreferrer',text:url})] : []),
    node('span',{text:(chapter ? 'Chapter ' + chapter : 'Chapter unknown') + (note ? ' · ' + note : '')}));
}

function compareReadingSources(entry,references) {
  const {progress,website,resumeCandidate} = entry;
  const markers = [progress?.completed,progress?.current,website?.completedChapter,website?.resumeChapter]
    .filter(value => value != null && value !== '').map(String);
  const resumeUrl = [progress?.resumeUrl,resumeCandidate?.url].find(webUrl);
  const savedRef = entry.references?.find(ref => resumeUrl ? ref.url === resumeUrl : webUrl(ref.url));
  const savedUrl = resumeUrl ?? savedRef?.url;
  const resumeChapter = resumeUrl === progress?.resumeUrl ? progress?.current : resumeCandidate?.chapter;
  const savedChapter = savedRef?.chapter ?? resumeChapter;
  const captured = node('ul',{},...references.slice(0,5).map(tab =>
    sourceEvidence(capturedUrl(tab),tab.chapter,relativeChapter(tab.chapter,markers))));
  return node('div',{class:'reading-comparison'},
    node('section',{},node('h4',{text:'Captured source'}),captured,
      ...(references.length > 5 ? [node('p',{text:'See all captured links above.'})] : [])),
    node('section',{},node('h4',{text:'Saved title · ' + entry.title}),
      ...(savedUrl ? [node('ul',{},sourceEvidence(savedUrl,savedChapter))] : []),
      node('p',{text:'Local · Completed ' + (progress?.completed ?? 'unknown') + ' · Current ' + (progress?.current ?? 'unknown')}),
      ...(website ? [node('p',{text:'Website · Completed ' + (website.completedChapter ?? 'unknown') +
        ' · Resume ' + (website.resumeChapter ?? 'unknown')})] : [])));
}

export function setupImports(onChanged) {
  async function ownerKey() {
    const {account} = await message('linked-status');
    return account ? accountKey(account) : null;
  }
  let activeId, cleanupId, cleanupAction, previewToken, previewVersion=0, bookmarkTree = [], page = 0, pending = Promise.resolve();
  let entryMap = new Map();
  let captureChoices = new Map();
  const decisions = new Map();
  let restoreId,restoreInbox,restoreReading;
  function previewRestore({archive,gameInbox,readingRecovery}) {
    const pages=archive.tabs.filter(tab=>webUrl(capturedUrl(tab)));
    const windows=new Set(pages.map(tab=>tab.windowId));
    restoreId=archive.id;
    restoreInbox=Boolean(gameInbox);
    restoreReading=Boolean(readingRecovery);
    $('restoreSummary').textContent=pages.length+' web pages across '+windows.size+' windows from '+
      dateLabel(archive.capturedAt)+'. '+(archive.tabs.length-pages.length)+' unsupported tabs will be skipped.';
    $('confirmRestore').disabled=!pages.length;
    $('restoreSession').showModal();
  }
  onClick('cancelRestore',()=>$('restoreSession').close());
  $('restoreSession').addEventListener('close',()=>{restoreId=undefined;});
  onClick('confirmRestore',async()=>{
    if (!restoreId||!$('restoreSession').open) return;
    const id=restoreId;
    $('restoreSession').close();
    const result=await message('restore',{id,inbox:restoreInbox,reading:restoreReading,owner:archiveOwner});
    await download(result,'omnilist-restoration-receipt.omnilist.json');
    status(result.tabs.filter(tab=>tab.state==='restored').length+' tabs opened. Check the receipt for unsupported pages and stack warnings.');
  });

  let archiveOwner, archiveGeneration=0;
  async function archives() {
    const generation=++archiveGeneration;
    const [archives,receipts,current]=await Promise.all([all('archives'),all('receipts'),ownerKey()]);
    const recoveries=current?await message('inbox-recovery-list',{owner:current}):[];
    if (current) recoveries.push(...await message('reading-recovery-list',{owner:current}));
    if (generation!==archiveGeneration) return;
    if (archiveOwner!==undefined&&archiveOwner!==current) {
      for (const id of ['cleanup','restoreSession']) if ($(id).open) $(id).close();
      $('review').hidden=true;
      $('captureTabs').replaceChildren();
      $('captureScope').replaceChildren();
      $('entryChoices').replaceChildren();
      captureChoices.clear();
      decisions.clear();
      activeId=undefined;
    }
    archiveOwner=current;
    const records=[...archives.filter(record=>!record.gameInbox&&!record.readingRecovery&&visibleToAccount(record,current)),...recoveries]
      .sort((a,b)=>b.archive.capturedAt.localeCompare(a.archive.capturedAt));
    const latestCleanup=new Map();
    for (const receipt of receipts.filter(row=>row.kind==='cleanup').sort((a,b)=>a.startedAt.localeCompare(b.startedAt))) {
      latestCleanup.set(receipt.archiveId,receipt);
    }
    $('archives').replaceChildren(...records.map(record => {
      const {archive} = record;
      const buttons = node('div', {class:'buttons'},
        node('button', {text:'Save JSON', click:() => exportArchive(archive)}));
      if ((record.gameInbox||record.readingRecovery)&&record.recoveryVerifiedAt) {
        buttons.append(node('button',{text:'Restore in new windows',click:()=>previewRestore(record)}));
      } else if (record.verifiedAt) {
        buttons.append(node('button', {text:'Review', click:() => openReview(record.id)}),
          node('button', {text:'Restore in new windows', click:()=>previewRestore(record)}));
        if (CLEANUP_QUALIFIED && record.liveCapture && archive.source.kind === 'browser' && !archive.source.previewOnly) {
          buttons.append(node('button',{'data-view':'gameInbox',text:'Review open game tabs'}));
          buttons.append(node('button',{text:'Close saved reading tabs',click:()=>openCleanup(record,'saved-reading')}));
        }
      }
      const cleanup=latestCleanup.get(record.id);
      if (cleanup) buttons.append(node('button',{text:cleanup.finishedAt?'Save cleanup receipt':'Save interrupted cleanup receipt',
        click:()=>download(cleanup,'omnilist-cleanup-receipt.omnilist.json')}));
      const failed=[...(cleanup?.keptOpen??[]),...(cleanup?.tabs.filter(row=>row.state!=='closed')??[])];
      return node('article', {class:'archive','data-archive':archive.id}, node('strong', {text:archive.tabs.length.toLocaleString() + ' tabs · ' + archive.source.kind}),
        node('div', {class:'muted', text: dateLabel(archive.capturedAt) + ' · ' + (record.gameInbox?'F95 Tabs recovery verified':
          record.readingRecovery?'Reading recovery verified':record.verifiedAt ? 'JSON verified' : 'Awaiting file verification')}), buttons,
        ...(failed.length?[node('details',{},node('summary',{text:failed.length+' not confirmed closed'}),
          ...(cleanup?.action==='saved-reading'&&record.verifiedAt&&record.liveCapture?[node('button',{text:'Retry with fresh preview',
            click:()=>openCleanup(record,cleanup.action)})]:[]),
          node('ul',{},...failed.map(row=>node('li',{text:'Tab '+row.tabId+' · '+(row.reason??'Interrupted. Check the open tabs.')}))))]:[]));
    }));
  }

  function exportArchive(archive) {
    return download(archive, 'omnilist-session-' + archive.capturedAt.slice(0, 10) + '-' + archive.id.slice(0, 8) + '.omnilist.json');
  }

  async function saved(record) {
    const downloadId = await exportArchive(record.archive);
    await archives();
    status('Archive captured. Select the downloaded JSON file to verify it.');
    return downloadId;
  }

  onClick('capture', async () => saved(await message('capture')));
  onClick('captureGames', async () => saved(await message('capture', {mode:'games'})));
  $('captureScope').addEventListener('change',()=>{
    const [windowId,groupId]=$('captureScope').value.split(':');
    for (const item of $('captureTabs').options) {
      const tab=captureChoices.get(item.value);
      item.selected=Boolean(windowId)&&tab.windowId===Number(windowId)&&(!groupId||tab.groupId===Number(groupId));
    }
  });
  $('captureTabs').addEventListener('change',()=>{$('captureScope').value='';});
  onClick('loadCaptureTabs', async () => {
    const archive = await message('inspect');
    const groups = new Map(archive.groups.map(group => [group.windowId + ':' + group.id, group.title]));
    captureChoices = new Map(archive.tabs.map(tab => [tab.id, tab]));
    $('captureScopeLabel').hidden=false;
    $('captureScope').replaceChildren(option('','Select individual tabs'),
      ...archive.windows.map(window=>option(window.id,'Window '+window.id)),
      ...archive.groups.map(group=>option(group.windowId+':'+group.id,'Stack · '+(group.title||group.id))));
    const select = $('captureTabs');
    select.replaceChildren(...archive.tabs.map(tab => {
      const group = groups.get(tab.windowId + ':' + tab.groupId);
      return option(tab.id, [group, tab.title, capturedUrl(tab)||'Unavailable tab'].filter(Boolean).join(' · '));
    }));
    select.hidden = false;
    $('captureSelected').disabled = !archive.tabs.length;
    $('syncSelectedTabs').disabled=!archive.tabs.length;
  });
  onClick('captureSelected', async () => {
    const selection = [...$('captureTabs').selectedOptions].map(item => captureChoices.get(item.value))
      .map(({tabId, url, pendingUrl, windowId, groupId}) => ({tabId, url, pendingUrl, windowId, groupId}));
    await saved(await message('capture', {mode:'selected', selection}));
  });
  onClick('syncSelectedTabs',async()=>{
    const selection=[...$('captureTabs').selectedOptions].map(item=>captureChoices.get(item.value));
    if (!selection.length) throw new Error('Select at least one tab.');
    if (selection.some(tab=>describe(tab.url,tab.title)?.source==='F95')&&
        !confirm('Enroll selected F95 threads as planned games? This can create public pages. Use F95 Tabs for a cleanup preview.')) return;
    if (selection.some(item=>{const url=webUrl(item.url);return url&&mangaKLocator(url);})&&
        !await chrome.permissions.request({origins:['https://mangak.io/*'],permissions:['webRequest']})) {
      throw new Error('MangaK access was declined. No sync was started.');
    }
    const owner=await ownerKey();
    if (!owner) throw new Error('Sign in to OmniList to save the selected tabs.');
    status('Preserving the selected tabs locally, then checking Website access…');
    const job=await message('manifest-start',{owner,selection,allowProviders:$('readingBatchProviders').checked});
    await archives();
    status(job.error??'Selected tabs frozen. Scan & Sync continues in Settings.',Boolean(job.error));
  });
  onClick('inspect', async () => {
    const data = await message('inspect');
    const groups = new Map();
    for (const tab of data.tabs) {
      const key = tab.windowId + ':' + tab.groupId;
      groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    const diagnostic = {
      api: data.source.capabilities, visibleWindows: data.windows.length, visibleTabs: data.tabs.length,
      discardedTabs: data.tabs.filter(tab => tab.discarded).length,
      discardedTabsWithUrl: data.tabs.filter(tab => tab.discarded && tab.url).length,
      tabsWithoutUrl: data.tabs.filter(tab => !tab.url && !tab.pendingUrl).length,
      groupedTabs: data.tabs.filter(tab => tab.groupId >= 0).length,
      groups: data.groups.map(group => ({...group, members:groups.get(group.windowId + ':' + group.id) ?? 0})),
    };
    $('diagnostic').textContent = JSON.stringify(diagnostic, null, 2);
    $('diagnostic').hidden = false;
  });
  onClick('bookmarks', async () => {
    if (!await chrome.permissions.request({permissions:['bookmarks']})) throw new Error('Bookmark permission was declined.');
    bookmarkTree = await chrome.bookmarks.getTree();
    const choices = [option('', 'All bookmark folders')];
    function walk(nodes, depth = 0) {
      for (const item of nodes) if (item.children) {
        if (item.title) choices.push(option(item.id, '· '.repeat(depth) + item.title));
        walk(item.children, depth + (item.title ? 1 : 0));
      }
    }
    walk(bookmarkTree);
    $('bookmarkFolder').replaceChildren(...choices);
    $('folderChoice').hidden = false;
  });
  onClick('captureBookmarks', async () => {
    const folders = bookmarkFolders(bookmarkTree, $('bookmarkFolder').value);
    if (!folders.length) throw new Error('This bookmark folder has no links.');
    await saved(await saveArchive(importedArchive('bookmarks', folders)));
  });
  onClick('captureList', async () => {
    const name = $('listName').value.trim();
    const urls = $('listUrls').value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (!name || !urls.length || urls.some(url => !webUrl(url))) throw new Error('Enter a collection name and one valid HTTP or HTTPS URL per line.');
    await saved(await saveArchive(importedArchive('url-list', [{name, links:urls.map(url => ({url}))}])));
  });
  onFile('archiveFile', async archive => {
    const record = await saveArchive(archive, true,{owner:await ownerKey()});
    await archives();
    await openReview(record.id);
    status('Session JSON verified. Review the proposed titles before ingestion.');
  });

  async function openReview(id) {
    await pending;
    activeId = id;
    page = 0;
    decisions.clear();
    const key = await ownerKey();
    const entries = (await all('entries')).map(readerEntry).filter(entry => entry && visibleToAccount(entry,key));
    entryMap = new Map(entries.map(entry => [entry.id, entry]));
    $('entryChoices').replaceChildren(...entries.map(entry => option(entry.title + ' [' + entry.id + ']', entry.title)));
    $('review').hidden = false;
    await reviewArchive(id,key);
    await renderReview();
  }

  function updateDecision(row, changes) {
    const id = activeId;
    const previous = decisions.get(row.id) ?? row.decision ?? {choice:row.choice, title:row.title};
    const choice = {...previous,...changes};
    if (choice.choice !== previous.choice) delete choice.resumeUrl;
    decisions.set(row.id, choice);
    pending = pending.catch(() => {}).then(() => saveDecision(id, row.id, choice));
    pending.catch(error => status(error.message, true));
  }

  async function renderReview() {
    const id = activeId;
    const review = await get('reviews', id);
    if (!review || id !== activeId) return;
    const readingRows = review.rows.filter(row => !gameRow(row));
    const gamePending = review.rows.filter(row => gameRow(row) && !review.applied[row.id]).length;
    const filtered = readingRows.filter(row => !$('reviewFilter').value || row.status === $('reviewFilter').value);
    const count = Math.max(1, Math.ceil(filtered.length / perPage));
    page = Math.min(page, count - 1);
    $('reviewSummary').textContent = readingRows.length + ' library candidates · ' + readingRows.filter(row => review.applied[row.id]).length +
      ' ingested · ' + gamePending + ' game discoveries ready for inbox review';
    $('queueGames').hidden = !gamePending;
    $('reviewPage').textContent = (page + 1) + ' / ' + count;
    $('reviewPrevious').disabled = page === 0;
    $('reviewNext').disabled = page + 1 >= count;
    $('reviewRows').replaceChildren(...filtered.slice(page * perPage, (page + 1) * perPage).map(row => {
      const applied = review.applied[row.id];
      row.decision = review.decisions[row.id];
      const original = decisions.get(row.id) ?? row.decision ?? {choice:row.choice, title:row.title};
      const select = node('select', {'aria-label':'Decision for ' + row.title},
        option('', 'Leave pending'), option('$new', 'Track as new title'),
        ...[...new Set([...row.matches, original.choice])].filter(key => entryMap.has(key)).map(key => option(key, 'Link to ' + entryMap.get(key).title)));
      select.value = original.choice;
      select.addEventListener('change', () => {
        updateDecision(row, {choice:select.value});
        void renderReview().catch(error => status(error.message,true));
      });
      const title = node('input', {'aria-label':'Imported title', value:original.title});
      title.addEventListener('input', () => updateDecision(row, {title:title.value}));
      const manualLink = node('input', {list:'entryChoices', placeholder:'Find another local title', 'aria-label':'Search existing title'});
      manualLink.addEventListener('change', () => {
        const match = /\[([^\]]+)\]$/.exec(manualLink.value);
        if (!entryMap.has(match?.[1])) return;
        const found = entryMap.get(match[1]);
        if (![...select.options].some(value => value.value === found.id)) select.append(option(found.id, 'Link to ' + found.title));
        select.value = found.id;
        updateDecision(row, {choice:found.id});
        void renderReview().catch(error => status(error.message,true));
      });
      const references = [...new Map(row.tabs.filter(tab => capturedUrl(tab))
        .map(tab => [capturedUrl(tab),tab])).values()];
      const evidence = node('details', {}, node('summary', {text:references.length + ' unique URLs · ' +
        (row.tabs.length - references.length) + ' duplicate or unavailable tabs'}));
      evidence.addEventListener('toggle', () => {
        if (evidence.open && evidence.childElementCount === 1) evidence.append(...references.map(tab =>
          node('p', {text:[tab.title, capturedUrl(tab), tab.chapter ? 'Ch. ' + tab.chapter : null].filter(Boolean).join(' · ')})));
      });
      const progress = [];
      if (row.metadata?.kind === 'reading') {
        const entry = entryMap.get(applied ?? original.choice);
        const website = entry?.website;
        const chapters = [...new Set(references.map(tab => tab.chapter).filter(Boolean))];
        const possible = ['Possible alias','Ambiguous'].includes(row.status);
        if (possible) {
          const candidates = entry ? [entry] : row.matches.map(id => entryMap.get(id)).filter(Boolean);
          progress.push(node('p',{text:'Possible same series. Check the links and chapter numbers before linking.'}),
            ...candidates.map(candidate => compareReadingSources(candidate,references)));
        } else progress.push(node('p',{text:'Captured chapters · ' + (chapters.join(', ') || 'Unknown')}),
          node('p',{text:'Account progress · ' + (website?.completedChapter ?? website?.progress ?? 'No linked progress') +
            (website?.resumeChapter ? ' · Resume ' + website.resumeChapter : '')}),
          node('p',{text:'Local progress · ' + (entry?.progress?.completed ?? 'No completed chapter')}));
        if (!applied && (!possible || original.choice)) {
          const resume = node('select',{'aria-label':'Resume choice for ' + row.title},
            option('','Keep saved progress and resume'),...references.filter(tab => webUrl(capturedUrl(tab))).map(tab =>
              option(capturedUrl(tab),'Use this URL for local resume · ' + (tab.chapter ? 'Chapter ' + tab.chapter : capturedUrl(tab)))));
          resume.value = original.resumeUrl ?? '';
          resume.addEventListener('change',() => updateDecision(row,{resumeUrl:resume.value}));
          progress.push(resume);
        }
      }
      return node('article', {class:'review-row'}, node('h3', {text:row.title}),
        node('small', {text: applied ? 'Ingested' : row.status + (row.metadata ? ' · ' + row.metadata.source : '')}),
        evidence, ...progress, ...(applied ? [] : [node('div', {class:'form'}, title, select, manualLink)]));
    }));
  }

  $('reviewFilter').addEventListener('change', action(async () => { page = 0; await renderReview(); }));
  $('reviewPrevious').addEventListener('click', action(async () => { page--; await renderReview(); }));
  $('reviewNext').addEventListener('click', action(async () => { page++; await renderReview(); }));
  onClick('apply', async () => {
    await pending;
    const {applied} = await applyReview(activeId,{accountKey:await ownerKey()});
    status(applied + ' review decisions saved to the library.');
    await onChanged();
    await openReview(activeId);
  });
  onClick('queueGames', async () => {
    const {applied} = await applyReview(activeId,{games:true,accountKey:await ownerKey()});
    await renderReview();
    status(applied ? applied + ' game discoveries added or updated in the inbox.' : 'No games could be added. Exact source conflicts need review.');
  });

  async function openCleanup(record,action) {
    $('cleanup').querySelector('.local-status')?.remove();
    cleanupId = record.id;
    cleanupAction=action;
    previewToken = null;
    $('confirmCleanup').disabled = true;
    $('closeList').replaceChildren();
    const owner=await ownerKey();
    const [folders,entries]=action==='saved-reading'?
      await Promise.all([all('collections'),all('entries')]):[[],[]];
    const scope = node('select', {id:'cleanupScope', 'aria-label':'Cleanup scope'}, option('', 'Select a window, collection or titles'),
      option('all', 'All eligible tabs in this capture'),
      ...record.archive.windows.map(window => option('window:' + window.id, 'Window ' + window.id)),
      ...record.archive.groups.map(group=>option('stack:'+group.windowId+':'+group.id,'Stack · '+(group.title||group.id))),
      ...folders.filter(folder => folder.archiveId === cleanupId&&visibleToAccount(folder,owner)).map(folder => option('collection:' + folder.id, 'Collection · ' + folder.name)),
      ...(action==='saved-reading'?[option('selected', 'Selected titles')]:[]));
    const titles = node('select', {id:'cleanupEntries', multiple:'', 'aria-label':'Select titles', hidden:''},
      ...entries.filter(entry=>entry.kind==='reading'&&readerEntry(entry)&&visibleToAccount(entry,owner)).map(entry => option(entry.id, entry.title)));
    scope.onchange = () => {
      titles.hidden = scope.value !== 'selected';
      $('survivors').replaceChildren();
      invalidate();
    };
    titles.onchange = invalidate;
    const name={duplicates:'Duplicate tabs', 'existing-progress':'Tracked with saved progress',
      'tracked-games':'Already tracked', 'saved-interests':'Saved private interests', 'saved-reading':'Saved reading'}[action];
    $('cleanupScopes').replaceChildren(node('strong',{text:name}),scope,titles,node('div',{id:'survivors'}));
    $('cleanup').showModal();
  }
  function invalidate() {
    previewVersion++;
    previewToken = null;
    $('confirmCleanup').disabled = true;
    $('closeList').replaceChildren();
  }
  onClick('previewCleanup', async () => {
    const selected = $('cleanupScope').value;
    if (!selected) throw new Error('Select a cleanup scope.');
    const scope = {action:cleanupAction};
    if (cleanupAction==='duplicates') scope.keep=[...$('survivors').querySelectorAll('select')].map(item=>Number(item.value));
    if (selected.startsWith('collection:')) scope.collectionId = selected.slice(11);
    else if (selected.startsWith('window:')) scope.windowId = Number(selected.slice(7));
    else if (selected.startsWith('stack:')) [,scope.windowId,scope.groupId]=selected.split(':').map(Number);
    else if (selected === 'selected') {
      scope.entryIds = [...$('cleanupEntries').selectedOptions].map(item => item.value);
      if (!scope.entryIds.length) throw new Error('Select one or more titles.');
    }
    invalidate();
    const version=previewVersion;
    const {token,tabs,keptOpen,choices} = await message('cleanup-preview', {id:cleanupId, scope});
    if (!$('cleanup').open||version!==previewVersion||selected!==$('cleanupScope').value) return;
    previewToken = token;
    if (choices) {
      $('survivors').replaceChildren(...choices.map(({keep,items})=>{
        const select=node('select',{'aria-label':'Choose unchanged survivor'},...items.map(tab=>
          option(tab.tabId,'Tab '+tab.tabId+' · Window '+tab.windowId+' · '+tab.url)));
        select.value=String(keep);
        select.addEventListener('change',()=>{
          invalidate();
          $('closeList').textContent='Survivor changed. Preview again to verify this selection.';
        });
        return node('label',{},'Keep open ',select);
      }));
    }
    const automatic=tabs.filter(tab=>!tab.pendingMatch).length;
    const updateSelection=()=>{
      const count=$('closeList').querySelectorAll('input[data-close]:checked').length;
      $('confirmCleanup').disabled=!cleanupAction||!count;
      $('confirmCleanup').textContent='Close '+count+' selected '+(count===1?'tab':'tabs');
    };
    const eligible=tabs.map(tab=>{
      const label=['Tab '+tab.tabId,'Window '+tab.windowId,tab.groupId>=0?'Stack '+tab.groupId:'',tab.title,tab.url,tab.catalog].filter(Boolean).join(' · ');
      const optIn=node('input',{type:'checkbox','data-close':tab.tabId,'data-pending':tab.pendingMatch?tab.tabId:null});
      optIn.checked=!tab.pendingMatch;
      optIn.addEventListener('change',updateSelection);
      return node('li',{},node('label',{},optIn,label+(tab.pendingMatch?' · Close despite pending catalog match':'')));
    });
    $('closeList').replaceChildren(node('p', {text:cleanupAction==='duplicates' ?
      tabs.length + ' duplicate tabs eligible. Keep one unchanged copy of each distinct page or post.' :
      tabs.length+' tabs verified against your account and session file. '+(tabs.length-automatic)+' pending matches require individual selection.'}),
      node('ol', {}, ...eligible));
    updateSelection();
    if (keptOpen.length) $('closeList').append(node('details', {}, node('summary', {text:keptOpen.length + ' kept open'}),
      node('ul', {}, ...keptOpen.map(tab => node('li', {text:'Tab '+tab.tabId+' · '+(tab.title || 'Browser tab') + ' · ' + tab.reason})))));
  });
  onClick('confirmCleanup', async () => {
    if (!previewToken || !confirm('Close the exact eligible tabs shown in this preview?')) return;
    const token = previewToken;
    const selectedPending=[...$('closeList').querySelectorAll('input[data-pending]:checked')].map(box=>Number(box.dataset.pending));
    const selectedTabs=[...$('closeList').querySelectorAll('input[data-close]:checked')].map(box=>Number(box.dataset.close));
    invalidate();
    const receipt = await message('cleanup-close', {token,selectedPending,selectedTabs});
    $('cleanup').close();
    await archives();
    const closed=receipt.tabs.filter(tab=>tab.state==='closed').length;
    status(closed+' tabs closed. '+(receipt.tabs.length-closed+(receipt.keptOpen?.length??0))+
      ' kept open or unconfirmed. See the archive receipt for details.');
  });
  onClick('cancelCleanup', () => { invalidate(); $('cleanup').close(); });
  $('cleanup').addEventListener('close', invalidate);
  archives.invalidate=async()=>{
    if (archiveOwner!==undefined&&archiveOwner!==await ownerKey()) await archives();
  };
  return archives;
}
