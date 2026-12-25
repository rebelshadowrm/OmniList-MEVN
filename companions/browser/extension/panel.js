import {all, get, transaction} from './core/db.js';
import {groupColor, webUrl} from './core/archive.js';
import {compareChapters, titleKey} from './core/adapters.js';
import {accountKey} from './core/account.js';
import {visibleToAccount} from './core/account-scope.js';
import {setupAccountLibrary} from './account-library.js';
import {$, action, dateLabel, message, node, onClick, option, status} from './ui.js';
import {setupImports} from './imports.js';
import {setupGames} from './games.js';
import {setupSettings, setPreference} from './settings.js';
import {cancelFeed, refreshFeed} from './monitoring.js';

const height = 28;
const colors = {grey:'#939eaa', blue:'#6aabff', red:'#f17977', yellow:'#e6d17a', green:'#8cceaa', pink:'#ed9bbb', purple:'#bca9ff', cyan:'#6bd5e5', orange:'#edaa76'};
const collator = new Intl.Collator(undefined, {numeric: true, sensitivity: 'base'});
let entries = new Map(), collections = [], preferences = {}, rows = [], selected = 0, detailId;
let searchTimer;
const tree = $('tree');

export async function loadLibrary() {
  const {account} = await message('linked-status');
  const key = account ? accountKey(account) : null;
  const [records, folders, config] = await transaction(['entries', 'collections', 'settings'], 'readonly', store =>
    Promise.all([store('entries').all(), store('collections').all(), store('settings').get('preferences')]));
  entries = new Map(records.filter(entry => entry.kind !== 'game' && visibleToAccount(entry,key)).map(entry => [entry.id, entry]));
  collections = folders.filter(folder => visibleToAccount(folder,key))
    .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || (Math.min(...Object.values(a.members)) - Math.min(...Object.values(b.members))));
  preferences = config ?? {};
  $('sort').value = preferences.sort ?? 'collection';
  $('recordCount').textContent = new Intl.NumberFormat().format(entries.size) + (entries.size === 1 ? ' title' : ' titles');
  renderLibrary();
}

function matching(entry, query) {
  const source = (entry.references ?? []).map(ref => ref.source).filter(Boolean);
  const searchText = query.length ? titleKey([entry.title, ...entry.aliases, ...entry.tags].join(' ')) : '';
  return query.every(word => searchText.includes(word)) &&
    (!$('facet').value || titleKey([...entry.tags, ...source].join(' ')).includes(titleKey($('facet').value))) &&
    (!$('publicationFilter').value || titleKey(entry.publication || '').includes(titleKey($('publicationFilter').value))) &&
    (!$('ratingFilter').value || Number(entry.rating) >= Number($('ratingFilter').value));
}

function renderLibrary(reset = false) {
  const query = titleKey($('search').value).split(' ').filter(Boolean);
  const filtered = query.length || ['facet', 'publicationFilter', 'ratingFilter'].some(id => $(id).value);
  const accepted = new Set([...entries.values()].filter(entry => matching(entry, query)).map(entry => entry.id));
  const smart = [
    ['All titles', () => true],
    ['Reading', entry => entry.progress?.lastRead],
    ['Completed chapter 50+', entry => entry.progress?.completed && [0, 1].includes(compareChapters(entry.progress.completed, '50'))],
    ['Recently read', entry => Date.now() - Date.parse(entry.progress?.lastRead) <= 30 * 86400000],
    ['Finished publication', entry => ['completed','finished'].includes(entry.publication?.toLowerCase())],
    ['Rated', entry => entry.rating != null],
    ['Tagged', entry => entry.tags.length],
    ['Followed', entry => entry.following],
    ['Priority follow', entry => entry.monitoring === 'priority'],
    ['Hiatus review due', entry => entry.monitoring === 'season' && Date.now() - Date.parse(entry.hiatusAt) >= (entry.reviewDays || 30) * 86400000],
    ...[...new Set([...entries.values()].flatMap(entry => entry.references.map(ref => ref.source).filter(Boolean)))].sort()
      .map(source => ['Source · ' + source, entry => entry.references.some(ref => ref.source === source)]),
  ].map(([name, predicate]) => ({id: 'smart/' + name, name, smart: true, predicate}));
  const sort = $('sort').value;
  const collapsed = preferences.collapsed ?? {};
  rows = [];
  for (const folder of [...collections, ...smart]) {
    const ids = folder.smart ? [...accepted].filter(id => folder.predicate(entries.get(id))) : Object.keys(folder.members).filter(id => accepted.has(id));
    if (!ids.length) continue;
    const expanded = filtered || !(collapsed[folder.id] ?? folder.collapsed ?? true);
    rows.push({folder, expanded, count: ids.length});
    if (!expanded) continue;
    const byTitle = (a, b) => collator.compare(a.title, b.title);
    const compare = {
      title: byTitle,
      recent: (a, b) => (b.progress?.lastRead ?? '').localeCompare(a.progress?.lastRead ?? '') || byTitle(a, b),
      chapter: (a, b) => compareChapters(b.progress?.completed ?? '', a.progress?.completed ?? '') || collator.compare(b.progress?.completed ?? '', a.progress?.completed ?? '') || byTitle(a, b),
      collection: (a, b) => folder.smart ? byTitle(a, b) : folder.members[a.id] - folder.members[b.id],
    }[sort] ?? byTitle;
    const ordered = ids.map(id => entries.get(id)).sort(compare);
    rows.push(...ordered.map(entry => ({entry, collectionId: folder.id})));
  }
  if (reset) {
    tree.scrollTop = 0;
    selected = 0;
  }
  selected = Math.max(0, Math.min(selected, rows.length - 1));
  $('empty').hidden = entries.size > 0;
  tree.hidden = entries.size === 0;
  if (entries.size && !rows.length) $('rows').replaceChildren(node('p', {class: 'view', text: 'No matching titles.'}));
  renderVisible();
}

function renderVisible() {
  const container = $('rows');
  container.style.height = rows.length * height + 'px';
  if (!rows.length) return;
  const start = Math.max(0, Math.floor(tree.scrollTop / height) - 5);
  const end = Math.min(rows.length, start + Math.ceil(tree.clientHeight / height) + 11);
  const items = rows.slice(start, end).map((row, offset) => {
    const index = start + offset;
    const item = node('div', {id: 'row-' + index, class: 'row ' + (row.folder ? 'folder' : 'series'), role: 'treeitem',
      'aria-level': row.folder ? '1' : '2', 'aria-selected': index === selected, 'data-index': index});
    item.style.top = index * height + 'px';
    item.toggleAttribute('data-selected', index === selected);
    if (row.folder) {
      item.setAttribute('aria-expanded', Boolean(row.expanded));
      const dot = node('span', {class:'folder-dot', 'aria-hidden':'true'});
      const color = groupColor(row.folder.color);
      dot.style.setProperty('--tint', colors[color] ?? '#739096');
      item.append(node('span', {class:'chevron', text: row.expanded ? '▾' : '▸', 'aria-hidden':'true'}), dot,
        node('span', {class:'label', text:row.folder.name}), node('span', {class:'count', text:row.count.toLocaleString()}));
      if (!row.folder.smart) item.append(node('button', {class:'more', tabindex:'-1', 'aria-label':'Edit collection ' + row.folder.name, text:'⋯', 'data-folder-details':''}));
    } else {
      const entry = row.entry;
      const source = entry.references.find(ref => ref.source)?.source;
      if (preferences.sourceIcons && source) item.append(node('span', {class:'source-icon', title:source, text:source[0]}));
      const chapter = entry.progress?.current ?? entry.progress?.completed ?? entry.resumeCandidate?.chapter ?? '—';
      item.append(node('span', {class:'label', title:entry.title, text:entry.title}),
        node('span', {class:'chapter', title: 'Chapter ' + chapter, text:chapter}),
        node('button', {class:'more', tabindex:'-1', 'aria-label':'Details for ' + entry.title, text:'⋯', 'data-details':entry.id}));
    }
    return item;
  });
  container.replaceChildren(...items);
  if (selected >= start && selected < end) tree.setAttribute('aria-activedescendant', 'row-' + selected);
  else tree.removeAttribute('aria-activedescendant');
}

function select(index) {
  selected = Math.min(rows.length - 1, Math.max(0, index));
  if (selected < 0) return;
  const top = selected * height;
  if (top < tree.scrollTop) tree.scrollTop = top;
  if (top + height > tree.scrollTop + tree.clientHeight) tree.scrollTop = top + height - tree.clientHeight;
  const active = $('row-' + selected);
  if (!active) {
    renderVisible();
    return;
  }
  const previous = $('rows').querySelector('[data-selected]');
  previous?.removeAttribute('data-selected');
  previous?.setAttribute('aria-selected', 'false');
  active.setAttribute('data-selected', '');
  active.setAttribute('aria-selected', 'true');
  tree.setAttribute('aria-activedescendant', active.id);
}

async function resume(entry) {
  const url = [entry.progress?.resumeUrl, entry.resumeCandidate?.url, ...entry.references.map(ref => ref.url)].find(webUrl);
  if (!url) throw new Error('This title has no resume URL.');
  if (preferences.reuseTab !== false) {
    const existing = (await chrome.tabs.query({})).find(tab => tab.url === url && !tab.pendingUrl);
    if (existing) {
      await chrome.tabs.update(existing.id, {active: true});
      await chrome.windows.update(existing.windowId, {focused: true});
      return;
    }
  }
  await chrome.tabs.create({url});
}

async function toggle(row) {
  const id = row.folder.id;
  preferences = await setPreference({collapsed: {...preferences.collapsed, [id]: row.expanded}});
  renderLibrary();
}

tree.addEventListener('scroll', renderVisible, {passive: true});
new ResizeObserver(renderVisible).observe(tree);
tree.addEventListener('click', action(async event => {
  const item = event.target.closest('[data-index]');
  if (!item) return;
  const selectedRow = rows[Number(item.dataset.index)];
  const details = event.target.closest('[data-details]');
  tree.focus({preventScroll: true});
  select(Number(item.dataset.index));
  if (details) return showDetails(details.dataset.details);
  if (event.target.closest('[data-folder-details]') && selectedRow.folder) return showCollection(selectedRow.folder);
  if (selectedRow.folder) return toggle(selectedRow);
  if (preferences.clickMode !== 'double') await resume(selectedRow.entry);
}));
tree.addEventListener('dblclick', action(async event => {
  const item = event.target.closest('[data-index]');
  const row = rows[Number(item?.dataset.index)];
  if (row?.entry && preferences.clickMode === 'double' && !event.target.closest('[data-details]')) await resume(row.entry);
}));
tree.addEventListener('keydown', action(async event => {
  if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', ' ', 'F2'].includes(event.key) || !rows.length) return;
  event.preventDefault();
  const row = rows[selected];
  if (event.key === 'ArrowUp') select(selected - 1);
  if (event.key === 'ArrowDown') select(selected + 1);
  if (event.key === 'Home') select(0);
  if (event.key === 'End') select(rows.length - 1);
  if (row.folder && event.key === 'F2' && !row.folder.smart) await showCollection(row.folder);
  if (row.folder && (['Enter', ' '].includes(event.key) || event.key === 'ArrowRight' && !row.expanded || event.key === 'ArrowLeft' && row.expanded)) await toggle(row);
  if (row.entry && event.key === 'ArrowLeft') select(rows.findIndex(item => item.folder?.id === row.collectionId));
  if (row.entry && event.key === 'Enter') await resume(row.entry);
  if (row.entry && ['F2', ' '].includes(event.key)) await showDetails(row.entry.id);
}));

function detailField(form, key, label, value, type = 'text') {
  const input = node('input', {id: 'edit-' + key, type});
  input.value = value ?? '';
  form.append(node('label', {}, label, input));
  return input;
}

async function showDetails(id) {
  detailId = id;
  $('details').querySelector('.local-status')?.remove();
  const entry = await get('entries', id);
  const {account} = await message('linked-status');
  if (!entry || detailId !== id || !visibleToAccount(entry,account ? accountKey(account) : null)) return;
  const progress = entry.progress ?? {};
  const form = node('div', {class:'form'});
  detailField(form, 'title', 'Title', entry.title);
  detailField(form, 'aliases', 'Aliases (one per line or comma-separated)', entry.aliases.join(', '));
  detailField(form, 'tags', 'Tags (comma-separated)', entry.tags.join(', '));
  detailField(form, 'completed', 'Last completed chapter', progress.completed);
  detailField(form, 'current', 'Current chapter', progress.current);
  detailField(form, 'latest', 'Latest known chapter', progress.latest);
  detailField(form, 'resumeUrl', 'Resume URL', progress.resumeUrl, 'url');
  detailField(form, 'publication', 'Publication status', entry.publication);
  const rating = detailField(form, 'rating', 'Rating (0–10)', entry.rating, 'number');
  rating.min = '0'; rating.max = '10'; rating.step = '0.1';
  const personal = node('select', {id:'edit-personalStatus'}, option('', 'Unset'),
    ...['planning','reading','playing','completed','paused','dropped','on-hold','repeating'].map(value => option(value, value)));
  personal.value = entry.personalStatus ?? '';
  form.append(node('label', {}, 'Personal status', personal));
  const following = node('input', {id:'edit-following', type:'checkbox'});
  following.checked = Boolean(entry.following);
  form.append(node('label', {class:'check'}, following, 'Follow this title'));
  const monitoring = node('select', {id:'edit-monitoring'}, ...[['disabled','Disabled'],['priority','Priority follow'],['season','Waiting for a season to resume'],['manual','Manual refresh']].map(([key, label]) => option(key, label)));
  monitoring.value = entry.monitoring ?? 'disabled';
  form.append(node('label', {}, 'Monitoring', monitoring));
  detailField(form, 'hiatusAt', 'Hiatus marked', entry.hiatusAt, 'date');
  detailField(form, 'reviewDays', 'Review after days', entry.reviewDays ?? 30, 'number');
  detailField(form, 'feedUrl', 'Series release feed URL', entry.feedUrl, 'url');
  if (entry.account) {
    const share = node('input', {id:'edit-shareResume', type:'checkbox'});
    share.checked = Boolean(entry.shareResume);
    form.append(node('label', {class:'check'}, share, 'Include this private resume URL when I explicitly queue it for website sync'));
  }
  const root = $('entryDetails');
  root.replaceChildren(node('h2', {text: entry.title}), form);
  if (entry.resumeCandidate) root.append(node('p', {text:'Imported resume candidate · ' + (entry.resumeCandidate.chapter ?? 'Series page')}));
  if (progress.lastRead) root.append(node('p', {text:'Last read · ' + dateLabel(progress.lastRead) + (progress.position != null ? ' · ' + Math.round(progress.position * 100) + '% scrolled' : '')}));
  if (progress.unordered?.length) root.append(node('p', {text:'Other completed identifiers · ' + progress.unordered.join(', ')}));
  if (entry.website) root.append(node('p', {text:'Website · ' + entry.website.title + ' · chapter ' +
    (entry.website.completedChapter ?? entry.website.progress ?? '—') + ' · ' + (entry.website.status ?? '')}));
  if (entry.feed?.checkedAt) root.append(node('p', {text: (entry.feed.changed ? 'New feed item' : 'Feed checked') + ' · ' +
    (entry.feed.title ?? 'No listed releases') + ' · ' + dateLabel(entry.feed.checkedAt)}));
  if (entry.feedUrl && entry.monitoring !== 'disabled') root.append(node('div', {class:'buttons'},
    node('button', {text:'Check release feed', click:async () => {
      const url = webUrl(entry.feedUrl);
      if (!url) throw new Error('Enter a valid release feed URL.');
      if (!await chrome.permissions.request({origins:[url.protocol + '//' + url.hostname + '/*']})) throw new Error('Feed host permission was declined.');
      await refreshFeed(id);
      await showDetails(id);
    }}), node('button', {text:'Cancel check', click:() => cancelFeed(id)})));
  const job = await get('outbox', id);
  if (job) root.append(node('p', {text:'Sync · ' + job.status + (job.error ? ' · ' + job.error : '')}));
  if (job?.status === 'conflict' && account && job.accountKey === accountKey(account)) {
    for (const [choice, label] of [['remote','Use website values'],['local','Retry with local edits']]) {
      root.append(node('button', {text:label, click:async () => { await message('account-resolve',{id,choice}); await loadLibrary(); await showDetails(id); }}));
    }
  }
  if (account) root.append(node('button', {text:'Match to the website catalog', click:async () => {
    const result = await message('account-match',{id});
    root.append(node('p', {text:result.matches.length ? 'Select a catalog match to queue.' : 'No catalog matches found.'}));
    for (const media of result.matches) root.append(node('button', {text:media.title + ' · ' + media.kind, click:async () => {
      await message('account-queue-title',{id,mediaId:media.id});
      await showDetails(id);
    }}));
  }}), node('button', {text:'Find existing website tracking', click: async () => {
    const items = await message('account-list');
    const title = item => item.title;
    const choices = node('select', {'aria-label':'Website entry'}, option('', 'Select website entry'),
      ...items.sort((a,b) => collator.compare(title(a), title(b))).map((item, i) => option(i, title(item) + ' · ' + item.kind)));
    root.append(choices, node('button', {text:'Link selected entry', click:async () => {
      if (choices.value === '') throw new Error('Select an existing website entry.');
      await message('account-link-title',{id,remoteId:items[Number(choices.value)].id});
      await loadLibrary();
      await showDetails(id);
    }}));
  }}));
  if (account && !entry.account) root.append(node('button', {text:'Queue a private website title', click:async () => {
    await message('account-queue-title',{id});
    await showDetails(id);
  }}));
  if (entry.account && !entry.account.deleted) root.append(node('button', {text:'Queue saved progress for sync', click:async () => {
    await message('edit-local-entry',{id,changes:{},force:true});
    await showDetails(id);
  }}));
  if (!$('details').open) $('details').showModal();
}

onClick('saveDetails', async () => {
  const value = name => $('edit-' + name).value.trim();
  const list = name => [...new Set(value(name).split(/[,\n]+/).map(s => s.trim()).filter(Boolean))];
  const rating = value('rating') === '' ? null : Number(value('rating'));
  if (!value('title') || rating != null && (rating < 0 || rating > 10)) throw new Error('Enter a title and use a rating from 0 to 10.');
  const monitoring = value('monitoring');
  const feedUrl = value('feedUrl');
  if (feedUrl && !webUrl(feedUrl)) throw new Error('Use a valid HTTP or HTTPS feed URL.');
  await message('edit-local-entry',{id:detailId,changes:{
    completed: value('completed'), current: value('current'), latest: value('latest'), resumeUrl: value('resumeUrl'),
    details: {title: value('title'), aliases: list('aliases'), tags: list('tags'), publication: value('publication'), rating,
      personalStatus:value('personalStatus'), following:$('edit-following').checked,
      monitoring, hiatusAt: value('hiatusAt') || (monitoring === 'season' ? new Date().toISOString().slice(0, 10) : null),
      reviewDays: Math.max(1, Number(value('reviewDays')) || 30), feedUrl,
      shareResume:Boolean($('edit-shareResume')?.checked)},
  }});
  $('details').close();
  await loadLibrary();
});
onClick('closeDetails', () => $('details').close());

async function showCollection(folder) {
  $('collection').querySelector('.local-status')?.remove();
  const root = $('collectionForm');
  const {account} = await message('linked-status');
  const name = node('input', {'aria-label':'Collection name', value:folder?.name ?? '', maxlength:160});
  const members = node('select', {'aria-label':'Collection members', multiple:'', size:8},
    ...[...entries.values()].sort((a,b) => collator.compare(a.title, b.title)).map(entry => option(entry.id, entry.title)));
  for (const item of members.options) item.selected = Boolean(folder && Object.hasOwn(folder.members, item.value));
  root.replaceChildren(node('h2', {text:folder?.name ?? 'New collection'}),
    node('label', {}, 'Name', name),
    node('label', {}, 'Titles (Ctrl or Shift to select multiple)', members),
    node('button', {class:'primary', text:'Save collection', click:async () => {
      if (!name.value.trim()) throw new Error('Enter a collection name.');
      const hidden = Object.entries(folder?.members ?? {}).filter(([id]) => !entries.has(id));
      const values = [...hidden, ...[...members.selectedOptions].map((item, index) => [item.value, folder?.members[item.value] ?? index + 100000])];
      await transaction(['collections'], 'readwrite', store => store('collections').put({
        ...folder, id:folder?.id ?? crypto.randomUUID(), name:name.value.trim(), collapsed:folder?.collapsed ?? false,
        createdAt:folder?.createdAt ?? new Date().toISOString(), members:Object.fromEntries(values),
        dirty:!!folder?.account, editedAt:new Date().toISOString(),
      }));
      $('collection').close();
      await loadLibrary();
    }}));
  if (folder && account) root.append(node('button', {text:'Queue saved collection for website sync', click:async () => {
    await message('account-queue-collection',{id:folder.id});
    $('collection').close();
    status('Collection queued.');
  }}));
  const job = folder && await get('outbox', 'collection|' + folder.id);
  if (job?.status === 'conflict' && account && job.accountKey === accountKey(account)) {
    root.append(node('p', {text:job.error ?? 'The website collection changed.'}));
    for (const [choice,label] of [['remote','Use website collection'],['local','Retry with local collection']]) {
      root.append(node('button', {text:label, click:async () => {
        await message('account-resolve',{id:folder.id,choice,collection:true});
        $('collection').close();
        await loadLibrary();
      }}));
    }
  }
  $('collection').showModal();
}
onClick('newCollection', () => showCollection(null));
onClick('closeCollection', () => $('collection').close());
onClick('filterButton', () => {
  $('filters').hidden = !$('filters').hidden;
  $('filterButton').setAttribute('aria-expanded', !$('filters').hidden);
});
for (const id of ['search', 'facet', 'publicationFilter', 'ratingFilter']) $(id).addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => renderLibrary(true), 80);
});
$('sort').addEventListener('change', action(async () => {
  preferences = await setPreference({sort:$('sort').value});
  renderLibrary(true);
}));

const imports = setupImports(loadLibrary);
const gameInbox = setupGames();
const settings = setupSettings(loadLibrary,() => showView('settings'));
const accountLibrary = setupAccountLibrary();
chrome.runtime.onMessage.addListener((event,sender) => {
  if (sender.id !== chrome.runtime.id || event?.type !== 'linked-account-changed') return;
  for (const id of ['details','collection']) if ($(id).open) $(id).close();
  $('review').hidden = true;
  void Promise.all([loadLibrary(),accountLibrary(),gameInbox(),settings()]).catch(error => status(error.message,true));
});
async function showView(view) {
  for (const id of ['library', 'accountLibrary', 'imports', 'gameInbox', 'settings']) $(id).hidden = id !== view;
  for (const tab of document.querySelectorAll('nav button')) {
    const destination = {accountLibrary:'library',imports:'settings'}[view] ?? view;
    if (tab.dataset.view === destination) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  status('');
  if (view === 'library') await loadLibrary();
  if (view === 'accountLibrary') await accountLibrary();
  if (view === 'imports') await imports();
  if (view === 'gameInbox') await gameInbox();
  if (view === 'settings') await settings();
}
document.addEventListener('click', action(async event => {
  const view = event.target.closest('[data-view]')?.dataset.view;
  if (view) await showView(view);
}));
window.addEventListener('focus', action(() => { if (!$('library').hidden && !$('details').open) return loadLibrary(); }));
loadLibrary().catch(error => status(error.message, true));
settings().catch(error => status(error.message, true));
void message('account-resume-profile').catch(() => {});
