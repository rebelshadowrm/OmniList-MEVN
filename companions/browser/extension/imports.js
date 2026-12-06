import {all, get} from './core/db.js';
import {bookmarkFolders, capturedUrl, importedArchive, webUrl} from './core/archive.js';
import {CLEANUP_QUALIFIED} from './core/browser.js';
import {accountKey, visibleToAccount} from './core/account-scope.js';
import {compareChapters} from './core/adapters.js';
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
  let activeId, cleanupId, previewToken, bookmarkTree = [], page = 0, pending = Promise.resolve();
  let entryMap = new Map();
  let captureChoices = new Map();
  const decisions = new Map();

  async function archives() {
    const records = (await all('archives')).sort((a,b) => b.archive.capturedAt.localeCompare(a.archive.capturedAt));
    $('archives').replaceChildren(...records.map(record => {
      const {archive} = record;
      const buttons = node('div', {class:'buttons'},
        node('button', {text:'Save JSON', click:() => exportArchive(archive)}));
      if (record.verifiedAt) {
        buttons.append(node('button', {text:'Review', click:() => openReview(record.id)}),
          node('button', {text:'Restore in new windows', click:async () => {
            if (!confirm('Open archived web URLs in new windows? Pages may load from their original websites.')) return;
            const result = await message('restore', {id: record.id});
            await download(result, 'omnilist-restoration-receipt.omnilist.json');
            status(result.tabs.filter(tab => tab.state === 'restored').length + ' tabs opened. The receipt lists tabs or groups that could not be restored.');
          }}));
        if (CLEANUP_QUALIFIED && archive.source.kind === 'browser' && !archive.source.previewOnly) {
          buttons.append(node('button', {text:'Cleanup preview', click:() => openCleanup(record)}));
        }
      }
      return node('article', {class:'archive'}, node('strong', {text:archive.tabs.length.toLocaleString() + ' tabs · ' + archive.source.kind}),
        node('div', {class:'muted', text: dateLabel(archive.capturedAt) + ' · ' + (record.verifiedAt ? 'JSON verified' : 'Awaiting file verification')}), buttons);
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
  onClick('loadCaptureTabs', async () => {
    const archive = await message('inspect');
    const groups = new Map(archive.groups.map(group => [group.windowId + ':' + group.id, group.title]));
    captureChoices = new Map(archive.tabs.map(tab => [tab.id, tab]));
    const select = $('captureTabs');
    select.replaceChildren(...archive.tabs.map(tab => {
      const group = groups.get(tab.windowId + ':' + tab.groupId);
      return option(tab.id, [group, tab.title || capturedUrl(tab) || 'Unavailable tab'].filter(Boolean).join(' · '));
    }));
    select.hidden = false;
    $('captureSelected').disabled = !archive.tabs.length;
  });
  onClick('captureSelected', async () => {
    const selection = [...$('captureTabs').selectedOptions].map(item => captureChoices.get(item.value))
      .map(({tabId, url, pendingUrl, windowId, groupId}) => ({tabId, url, pendingUrl, windowId, groupId}));
    await saved(await message('capture', {mode:'selected', selection}));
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
    const record = await saveArchive(archive, true);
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
    const entries = (await all('entries')).filter(entry => entry.kind !== 'game' && visibleToAccount(entry,key));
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

  async function openCleanup(record) {
    $('cleanup').querySelector('.local-status')?.remove();
    cleanupId = record.id;
    previewToken = null;
    $('confirmCleanup').disabled = true;
    $('closeList').replaceChildren();
    const [folders, entries] = await Promise.all([all('collections'), all('entries')]);
    const scope = node('select', {id:'cleanupScope', 'aria-label':'Cleanup scope'}, option('', 'Select a window, collection or titles'),
      option('all', 'All eligible tabs in this capture'),
      ...record.archive.windows.map(window => option('window:' + window.id, 'Window ' + window.id)),
      ...folders.filter(folder => folder.archiveId === cleanupId).map(folder => option('collection:' + folder.id, 'Collection · ' + folder.name)),
      option('selected', 'Selected titles'));
    const titles = node('select', {id:'cleanupEntries', multiple:'', 'aria-label':'Select titles', hidden:''},
      ...entries.map(entry => option(entry.id, entry.title)));
    scope.onchange = () => {
      titles.hidden = scope.value !== 'selected';
      invalidate();
    };
    titles.onchange = invalidate;
    $('cleanupScopes').replaceChildren(scope, titles);
    $('cleanup').showModal();
  }
  function invalidate() {
    previewToken = null;
    $('confirmCleanup').disabled = true;
    $('closeList').replaceChildren();
  }
  onClick('previewCleanup', async () => {
    const selected = $('cleanupScope').value;
    if (!selected) throw new Error('Select a cleanup scope.');
    const scope = {};
    if (selected.startsWith('collection:')) scope.collectionId = selected.slice(11);
    else if (selected.startsWith('window:')) scope.windowId = Number(selected.slice(7));
    else if (selected === 'selected') {
      scope.entryIds = [...$('cleanupEntries').selectedOptions].map(item => item.value);
      if (!scope.entryIds.length) throw new Error('Select one or more titles.');
    }
    const {token, tabs, keptOpen} = await message('cleanup-preview', {id:cleanupId, scope});
    previewToken = token;
    $('confirmCleanup').disabled = true;
    $('closeList').replaceChildren(node('p', {text:tabs.length + ' eligible tabs. Closing is disabled in this pilot.'}),
      node('ol', {}, ...tabs.map(tab => node('li', {text:'Window ' + tab.windowId + ' · ' + (tab.title || tab.url) + ' · ' + tab.url}))));
    if (keptOpen.length) $('closeList').append(node('details', {}, node('summary', {text:keptOpen.length + ' kept open'}),
      node('ul', {}, ...keptOpen.map(tab => node('li', {text:(tab.title || 'Browser tab') + ' · ' + tab.reason})))));
  });
  onClick('confirmCleanup', async () => {
    if (!previewToken || !confirm('Close the exact eligible tabs shown in this preview?')) return;
    const token = previewToken;
    invalidate();
    const receipt = await message('cleanup-close', {token});
    await download(receipt, 'omnilist-cleanup-receipt.omnilist.json');
    $('cleanup').close();
    status(receipt.tabs.filter(tab => tab.state === 'closed').length + ' tabs closed. Use the verified archive to recover them.');
  });
  onClick('cancelCleanup', () => { invalidate(); $('cleanup').close(); });
  $('cleanup').addEventListener('close', invalidate);
  return archives;
}
