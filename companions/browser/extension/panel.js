import {all, get, transaction} from './core/db.js';
import {aniListUrl, groupColor, webUrl} from './core/archive.js';
import {readerEntry} from './core/reader-library.js';
import {entryPosition} from './core/reader-position.js';
import {compareChapters, titleKey} from './core/adapters.js';
import {compareLastRead,lastReadTime,readAtLeast,readingView,readingViews} from './core/reading-filters.js';
import {manualReadingEntry,readingLinkCache} from './core/reading-links.js';
import {setupReadingLinks} from './reading-links.js';
import {accountKey} from './core/account.js';
import {privateRulesForAccount,visibleToAccount} from './core/account-scope.js';
import {setupAccountLibrary} from './account-library.js';
import {setupReadingPanel} from './reading-panel.js';
import {setupGameInbox} from './inbox-panel.js';
import {$, action, currentOwnerKey, dateLabel, message, node, onClick, option, status} from './ui.js';
import {setupImports} from './imports.js';
import {setupGames} from './games.js';
import {setupSettings, setPreference} from './settings.js';
import {feedState} from './core/feed-monitor.js';
import {releaseControls} from './monitoring.js';

const height = 28;
const colors = {grey:'#939eaa', blue:'#6aabff', red:'#f17977', yellow:'#e6d17a', green:'#8cceaa', pink:'#ed9bbb', purple:'#bca9ff', cyan:'#6bd5e5', orange:'#edaa76'};
const collator = new Intl.Collator(undefined, {numeric: true, sensitivity: 'base'});
let entries = new Map(), collections = [], preferences = {}, rows = [], selected = 0, detailId;
let searchTimer;
const tree = $('tree');
document.title=chrome.runtime.getManifest().name;
const manualReader=setupReadingLinks(loadLibrary);
$('localReadingFilter').replaceChildren(option('','All reading titles'),...readingViews.map(([id,label])=>option(id,label)));
let libraryGeneration=0,readerRules=[];

export async function loadLibrary() {
  const generation=++libraryGeneration;
  const {account} = await message('linked-status');
  const key = account ? accountKey(account) : null;
  const [records, folders, config, sources, pending] = await transaction(['entries', 'collections', 'settings'], 'readonly', store =>
    Promise.all([store('entries').all(), store('collections').all(), store('settings').get('preferences'),
      key?store('settings').prefixed('reading-batch|'+key+'|source|'):[],
      key?store('settings').prefixed('saved-reading-progress|'+key+'|'):[]]));
  const [feeds,manual]=await Promise.all([feedState(key),readingLinkCache(key)]);
  if (generation!==libraryGeneration) return;
  entries = new Map(records.map(readerEntry).filter(entry => entry && visibleToAccount(entry,key)).map(entry => [entry.id, entry]));
  $('manualReader').hidden=!key;
  for (const row of manual?.rows??[]) {
    const entry=manualReadingEntry(row,key);
    if (entry) entries.set(entry.id,entry);
  }
  const conflicts=new Set(pending.filter(row=>row.state==='conflict').map(row=>row.sourceKey));
  for (const source of sources) {
    for (const id of source.entryIds??[]) {
      const row=entries.get(id);
      if (!row) continue;
      if (!source.binding||source.binding.state!=='linked'||source.resumeChoiceNeeded||
          conflicts.has(source.binding.sourceKey)) row.needsReview=true;
      if (row.savedReading&&row.savedReading.trackingId!==source.binding?.trackingId) {
        row.needsReview=true;
        row.savedReading=null;
      } else if (row.savedReading!==null) row.savedReading=source.binding;
    }
  }
  const selected=$('localStackFilter').value;
  const stacks=new Set();
  for (const entry of entries.values()) {
    const feed=feeds.get(entry.id);
    entry.newRelease=feed?.url===entry.feedUrl&&feed?.state?.changed===true;
  }
  for (const entry of entries.values()) for (const ref of entry.references??[]) {
    for (const capture of ref.captures??[]) if (capture.stackTitle) stacks.add(capture.stackTitle);
  }
  $('localStackFilter').replaceChildren(option('','All stacks'),...[...stacks].sort(collator.compare).map(name=>option(name,name)));
  if (stacks.has(selected)) $('localStackFilter').value=selected;
  collections = folders.filter(folder => visibleToAccount(folder,key))
    .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || (Math.min(...Object.values(a.members)) - Math.min(...Object.values(b.members))));
  preferences = config ?? {};
  readerRules=privateRulesForAccount(config,key);
  $('sort').value = preferences.sort ?? 'collection';
  $('localCount').textContent = new Intl.NumberFormat().format(entries.size) + (entries.size === 1 ? ' local title' : ' local titles');
  renderLibrary();
}

function reviewedAccountSave(id,selection) {
  const preview = node('div',{role:'status'});
  async function review(includeAlternate = false) {
    preview.replaceChildren(node('p',{text:'Preparing reading save…'}));
    const draft = await message('reading-save-review',{id,selection:{...selection,includeAlternate}});
    if (detailId !== id) return;
    const {source,url,chapter,alternateUrl} = draft.fields.resume;
    preview.replaceChildren(node('p',{text:selection.mediaId ? 'Verified catalog edition · '+draft.title : 'Private reading title · '+draft.title}),
      node('p',{text:'Resume chapter '+chapter+' · '+url}),
      node('p',{text:'Source pattern · '+source.pattern}),
      node('p',{text:'Furthest completed · '+(draft.fields.patch.completedChapter ?? 'Not set')+' · '+draft.fields.patch.status}),
      node('p',{text:'The exact link is available only to signed-in OmniList Browser devices on this account. Existing account progress is preserved.'}));
    if (draft.alternate) preview.append(node('p',{text:'Captured alternate · '+draft.alternate}),
      node('button',{text:alternateUrl ? 'Keep just the original link' : 'Include this exact alternate host',click:() => review(!alternateUrl)}));
    preview.append(node('button',{text:'Confirm account reading save',click:async () => {
      if (detailId !== id) return;
      const result = await message('reading-save-confirm',{id,review:draft.review});
      if (detailId === id) preview.replaceChildren(node('p',{text:'Saved to your OmniList account.'+
        (result.libraryReady ? '' : ' Refresh Account library to verify readback.')}));
    }}));
  }
  return {preview,review};
}

function setupPrivateReading(root, id) {
  const section = node('section', {'aria-label':'Private reading on OmniList'});
  root.append(section);
  const fields = (values) => node('dl', {}, ...Object.entries(values).flatMap(([name,value]) =>
    [node('dt',{text:name}),node('dd',{text:value ?? 'Unset'})]));
  const labels = {status:'Status',rating:'Rating',completedChapter:'Completed chapter',resumeChapter:'Current chapter'};
  const progressLabels = patch => Object.fromEntries(Object.entries(patch).map(([field,value]) => [labels[field],value ?? 'Clear']));
  async function showReview(review) {
    const {body,action,canonical,website} = review;
    const label = {import:'Save private reading to my account',link:'Link this edition',progress:'Save reviewed progress',
      source:body.source ? 'Save private source' : 'Remove private source'}[action];
    section.replaceChildren(node('h3',{text:review.retry ? 'Retry the same approved request' : 'Review before sending'}),
      node('p',{text:'Local title · ' + review.localTitle}));
    if (body.media) section.append(fields({Title:body.media.title,Kind:body.media.kind,
      'Approved aliases':body.media.aliases?.map(alias => alias.title).join(', ') ?? 'None',
      'Opaque ID':body.media.localKey,'Source identifiers':'None'}));
    if (website) section.append(node('h4',{text:'Current website values'}),fields(progressLabels(website)));
    if (body.patch) section.append(node('h4',{text:'Values to save'}),fields(progressLabels(body.patch)));
    if (body.source) section.append(node('h4',{text:'Private source fields to save'}),
      fields({'Source origin':body.source.origin,'Series segment':body.source.series,'Chapter path pattern':body.source.pattern}));
    else if (action === 'source') section.append(node('p',{text:'Remove the source recipe from this account and keep the local source.'}));
    if (body.correctChapters?.length) section.append(node('p',{text:'Explicit chapter correction · ' +
      body.correctChapters.map(field => labels[field]).join(', ')}));
    if (canonical) {
      section.append(fields({'Selected catalog edition':canonical.title,Kind:canonical.kind,
        'Publisher identifiers':canonical.externalRefs.map(ref => ref.provider+' '+ref.externalId).join(', ') || 'None',
        'Catalog ID':canonical.id,'Catalog revision':canonical.revision}),
      node('p',{text:'Confirm that this is the same edition or adaptation. The link keeps the account’s current progress, rating and private title.'}));
    }
    section.append(node('p',{text:body.source ? 'The selected source recipe stays private to your account. Full reader URLs and tab history stay local.' :
      'Full reader URLs and tab history stay local.'}),
      node('button',{text:review.retry ? 'Retry approved request' : label,click:async () => {
        const result = await message('private-reading-confirm',{id,key:review.key});
        await loadLibrary();
        await showDetails(id);
        if (result.skipped) status('Already saved to this account. The website kept its existing values.');
        else status(result.libraryReady
          ? 'Saved to your OmniList account.' : 'The website confirmed the save. Refresh Account library to read it back.');
      }}),
      review.retry ? node('button',{text:'Close review',click:() => $('details').close()})
        : node('button',{text:'Back to private reading',click:open}));
  }
  const review = async (action,values = {}) => showReview(await message('private-reading-review',{id,action,...values}));
  async function selectProgress() {
    const options = await message('private-reading-progress-options',{id});
    section.replaceChildren(node('h3',{text:'Choose progress fields'}),
      node('p',{text:'Only selected changes will be sent. To lower, clear, or replace a chapter that cannot be compared, select its correction explicitly.'}));
    const choices = options.map(item => {
      const input = node('input',{type:'checkbox','data-progress-field':item.field});
      input.disabled = !item.supported;
      input.checked = item.selected;
      const name = (item.correction ? 'Correct ' : 'Send ') + labels[item.field] +
        ' · ' + (item.current ?? 'Unset') + ' → ' + (item.value ?? 'Clear') +
        (item.supported ? '' : ' · Unsupported chapter label');
      section.append(node('label',{class:'check'},input,name));
      return {...item,input};
    });
    if (choices.some(item => item.supported)) section.append(node('button',{text:'Review selected changes',click:() => {
      const selected = choices.filter(item => item.input.checked);
      return review('progress',{selected:selected.map(item => item.field),
        correctChapters:selected.filter(item => item.correction).map(item => item.field)});
    }}));
    else section.append(node('p',{text:'No supported changes to send.'}));
    section.append(node('button',{text:'Back to private reading',click:open}));
  }
  async function open() {
    const info = await message('private-reading-inspect',{id});
    status('');
    section.replaceChildren(node('h3',{text:'Private reading on OmniList'}),
      node('button',{text:'Manage this Browser device on the website',click:() => message('private-reading-manage')}),
      node('button',{text:'Check permission again',click:open}));
    if (!info.allowed) {
      section.append(node('p',{text:'Private reading is off. Approve this linked Browser device on the website, then check permission again.'}));
      return;
    }
    if (info.retry) return showReview(info.retry);
    const sourceSelect = node('select',{'aria-label':'Private source to save'},option('','Leave source on this device'),
      ...info.sources.map((item,index) => option(index,item.origin+' / '+item.series)));
    const selectedSource = () => sourceSelect.value === '' ? undefined : info.sources[Number(sourceSelect.value)];
    if (info.saving) {
      const kind = node('select',{'aria-label':'Reading kind'},option('','Choose a reading kind'),
        ...[['MANGA','Manga'],['MANHWA','Manhwa'],['MANHUA','Manhua'],['WEBCOMIC','Webcomic'],['BOOK','Book']]
          .map(([value,label]) => option(value,label)));
      const choices = info.aliases.map(title => ({title,input:node('input',{type:'checkbox'})}));
      section.append(node('p',{text:'Review the last saved local title and progress. Select any aliases you want to include.'}),kind,
        ...choices.map(({input,title}) => node('label',{class:'check'},input,title)),
        ...(info.sources.length ? [node('label',{},'Optional private source recipe',sourceSelect)] : []),
        node('button',{text:'Review private save',click:() => review('import',
          {kind:kind.value,aliases:choices.filter(({input}) => input.checked).map(({title}) => title),source:selectedSource()})}));
      return;
    }
    section.append(node('button',{text:'Review private progress',click:selectProgress}));
    if (info.savedSource) section.append(node('p',{text:'Private source on this account'}),
      fields({'Source origin':info.savedSource.origin,'Series segment':info.savedSource.series,'Chapter path pattern':info.savedSource.pattern}),
      node('button',{text:'Review source removal',click:() => review('source',{source:null})}));
    if (info.sources.length) section.append(node('label',{},'Save a private source to this account',sourceSelect),
      node('button',{text:'Review private source',click:() => review('source',{source:selectedSource()})}));
    if (!info.linked) section.append(node('button',{text:'Find catalog editions to link',click:async () => {
      const candidates = await message('private-reading-candidates',{id});
      const results = node('div',{class:'form'},node('p',{text:candidates.length
        ? 'Choose a candidate to review its catalog identifiers.' : 'No catalog editions found for the approved title or aliases.'}));
      for (const item of candidates) results.append(node('button',{text:item.title+' · '+item.kind+' · '+item.id,
        click:() => review('link',{canonicalId:item.id})}));
      if (!candidates.length && info.suggestion) {
        const draft = node('textarea',{'aria-label':'Catalog suggestion draft',readonly:'',rows:3});
        draft.value = 'Please consider adding this title to the OmniList catalog.\n'+info.suggestion.title+' · '+info.suggestion.kind;
        results.append(node('details',{},node('summary',{text:'Prepare a catalog suggestion'}),
          node('p',{text:'Copy this draft if you want to ask for a listing. Add an official publisher link if you have one.'}),draft));
      }
      section.querySelector('[data-private-candidates]')?.remove();
      results.dataset.privateCandidates = '';
      section.append(results);
    }}));
  }
  section.append(node('button',{text:'Private reading on OmniList',click:open}));
}

function matching(entry, query) {
  const source = (entry.references ?? []).map(ref => ref.source).filter(Boolean);
  const searchText = query.length ? titleKey([entry.title,...entry.aliases,...entry.tags,entry.manual?.author,
    entry.manual?.description,entry.progress?.resumeUrl,...(entry.references??[]).flatMap(ref=>[ref.url,...ref.titles??[]])].join(' ')) : '';
  const stack=$('localStackFilter').value;
  const floor=$('readFloor').value==='custom'?$('readMinimum').value:$('readFloor').value;
  return readAtLeast(entry,floor)&&readingView(entry,$('localReadingFilter').value)&&(!stack||entry.references.some(ref=>
    ref.captures?.some(capture=>capture.stackTitle===stack)))&&query.every(word => searchText.includes(word)) &&
    (!$('facet').value || titleKey([...entry.tags, ...source].join(' ')).includes(titleKey($('facet').value))) &&
    (!$('publicationFilter').value || titleKey(entry.publication || '').includes(titleKey($('publicationFilter').value))) &&
    (!$('ratingFilter').value || Number(entry.rating) >= Number($('ratingFilter').value));
}

function renderLibrary(reset = false) {
  const query = titleKey($('search').value).split(' ').filter(Boolean);
  const filtered = query.length || ['facet','readFloor','publicationFilter','ratingFilter','localReadingFilter','localStackFilter'].some(id=>$(id).value);
  const accepted = new Set([...entries.values()].filter(entry => matching(entry, query)).map(entry => entry.id));
  const smart = [
    ['All titles', () => true],
    ['Private links',entry=>entry.manual],
    ['Reading', entry => entry.progress?.lastRead],
    ['Completed chapter 50+', entry => entry.progress?.completed && [0, 1].includes(compareChapters(entry.progress.completed, '50'))],
    ['Recently read', entry => Date.now() - Date.parse(entry.progress?.lastRead) <= 30 * 86400000],
    ['Finished publication', entry => ['completed','finished'].includes(entry.publication?.toLowerCase())],
    ['Rated', entry => entry.rating != null],
    ['Tagged', entry => entry.tags.length],
    ['Followed', entry => entry.following],
    ['New release feed items',entry=>entry.newRelease],
    ['Priority follow', entry => entry.monitoring === 'priority'],
    ['Hiatus review due', entry => entry.monitoring === 'season' && Date.now() - Date.parse(entry.hiatusAt) >= (entry.reviewDays || 30) * 86400000],
    ...[...new Set([...entries.values()].flatMap(entry => entry.references.map(ref => ref.source).filter(Boolean)))].sort()
      .map(source => ['Source · ' + source, entry => entry.references.some(ref => ref.source === source)]),
  ].map(([name,predicate])=>({id:'smart/'+name,name,smart:true,predicate,collapsed:name!=='Private links'}));
  const sort = $('sort').value;
  const collapsed = preferences.collapsed ?? {};
  rows = [];
  $('collectionLabel').textContent=filtered?accepted.size+' matches':'Collections';
  for (const folder of filtered?[smart[0]]:[...collections,...smart]) {
    const ids = folder.smart ? [...accepted].filter(id => folder.predicate(entries.get(id))) : Object.keys(folder.members).filter(id => accepted.has(id));
    if (!ids.length) continue;
    const expanded = filtered || !(collapsed[folder.id] ?? folder.collapsed ?? true);
    rows.push({folder, expanded, count: ids.length});
    if (!expanded) continue;
    const byTitle = (a, b) => collator.compare(a.title, b.title);
    const compare = {
      title: byTitle,
      recent: (a,b)=>compareLastRead(a,b)||byTitle(a,b),
      oldest: (a,b)=>compareLastRead(a,b,true)||byTitle(a,b),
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
      const read=lastReadTime(entry),exact=preferredResume(entry);
      item.append(node('span', {class:'label', title:entry.title, text:entry.title}),
        node('span',{class:'last-read',title:read?'Last read '+dateLabel(read):'Last read unknown',
          text:read?new Date(read).toLocaleDateString(undefined,{month:'short',day:'numeric'}):'—'}),
        node('span', {class:'chapter', title: 'Chapter ' + chapter, text:chapter}),
        ...(exact?[node('button',{class:'quick-resume',tabindex:'-1','data-resume':entry.id,
          'aria-label':'Resume '+entry.title+' at '+chapter,title:exact,text:'Resume'})]:[]),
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

const preferredResume = entry => entry.kind==='reading'?entryPosition(entry,readerRules):
  [entry.progress?.resumeUrl,entry.resumeCandidate?.url,...entry.references.map(ref => ref.url)].find(webUrl);

async function resume(entry,selectedUrl) {
  if (entry.manual) {
    const {account}=await message('linked-status');
    if (!account||accountKey(account)!==entry.account.key) throw new Error('Refresh reading links for this account.');
  }
  const url = selectedUrl ?? preferredResume(entry);
  if (!webUrl(url)||aniListUrl(url)) throw new Error('This title has no reader URL.');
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
  if (event.target.closest('[data-resume]')||preferences.clickMode !== 'double') await resume(selectedRow.entry);
}));
tree.addEventListener('dblclick', action(async event => {
  const item = event.target.closest('[data-index]');
  const row = rows[Number(item?.dataset.index)];
  if (row?.entry && preferences.clickMode === 'double' && !event.target.closest('[data-details],[data-resume]')) await resume(row.entry);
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

function setupExternalReadingSearch(root,id,source) {
  const body = node('div',{'aria-live':'polite'});
  const aliases = source ? node('select',{'aria-label':'Alternate title for catalog search'},
    ...source.aliases.map((title,index) => option(index,title))) : null;
  function attribution(item) {
    const url = webUrl(item.attribution?.url);
    const allowed = item.provider === 'KITSU' ? ['https://kitsu.io']
      : item.provider === 'MANGAUPDATES' ? ['https://www.mangaupdates.com','https://mangaupdates.com','https://api.mangaupdates.com'] : [];
    const title = item.provider === 'KITSU' ? 'Kitsu' : item.provider === 'MANGAUPDATES' ? 'MangaUpdates' : 'Catalog provider';
    return url && allowed.includes(url.origin)
      ? node('a',{href:url.href,target:'_blank',rel:'noopener noreferrer',text:'View on '+title})
      : node('span',{text:title});
  }
  root.append(node('section',{'aria-label':'External reading catalogs'},
    ...(aliases ? [node('label',{},'Alternate title',aliases)] : []),
    node('p',{text:'Only the selected title will be sent to Kitsu and MangaUpdates. No reader URLs or progress are shared.'}),
    node('button',{text:'Search Kitsu and MangaUpdates',click:async () => {
      body.replaceChildren(node('p',{text:'Searching external catalogs…'}));
      try {
        const result = await message('reading-provider-candidates',{id,...(aliases &&
          {url:source.url,alias:source.aliases[Number(aliases.value)]})});
        if (detailId !== id) return;
        const candidates = Array.isArray(result.candidates) ? result.candidates : [];
        const captions = {
          candidates:'Possible editions only. Check the publisher or creator before linking.',
          partial:'Some catalogs could not complete the search. Results below are not exhaustive.',
          unmatched:'Neither catalog returned a candidate for this title.',
          unavailable:'Neither catalog could be checked. No conclusion about this title was made.',
        };
        body.replaceChildren(node('p',{text:captions[result.state] ?? 'No catalog search result was returned.'}));
        for (const outcome of result.providers ?? []) {
          const provider = outcome.provider === 'KITSU' ? 'Kitsu' : outcome.provider === 'MANGAUPDATES' ? 'MangaUpdates' : null;
          const detail = {rate_limited:'rate-limited the request',blocked:'declined the request',cooldown:'is cooling down',
            unavailable:'is unavailable',unmatched:'returned no candidates'}[outcome.state];
          if (provider && detail) body.append(node('p',{text:provider+' '+detail+'.'}));
        }
        for (const item of candidates.slice(0,10)) {
          const format = item.format || item.kind || 'Format not verified';
          const creators = (item.creators ?? []).map(creator => creator.name+' ('+creator.role+')').join(', ');
          const aliasText = (item.aliases ?? []).map(alias => alias.title).join(', ');
          body.append(node('details',{},
            node('summary',{text:item.title+' · '+format+' · '+item.provider}),
            creators ? node('p',{text:creators}) : '',
            aliasText ? node('p',{text:'Also listed as: '+aliasText}) : '',
            node('p',{},attribution(item),' · Source ID '+item.externalId)));
        }
      } catch(error) {
        body.replaceChildren(node('p',{text:'External catalog search is unavailable on this OmniList connection.'}));
        throw error;
      }
    }}),body));
}

function setupCatalogReview(root,id,url) {
  const body = node('div',{'aria-live':'polite'});
  root.append(node('section',{'aria-label':'OmniList reading catalog'},node('button',{text:'Check OmniList titles',click:async event => {
    const button = event.currentTarget;
    button.disabled = true;
    body.replaceChildren(node('p',{text:'Checking the saved title and up to four alternate titles.'}));
    try {
      const result = await message('reading-candidate-review',{id,...(url && {url})});
      if (detailId !== id) return;
      const crowded=result.matches.length>4;
      const text = {candidate:'One catalog candidate. Confirm the edition before linking.',review:'Several catalog candidates. Compare the editions before linking.',
        unmatched:'OmniList found no compatible comic series for the names checked. You can try the public catalogs below.',
        partial:'OmniList returned partial results. Other editions may exist.'}[result.state];
      body.replaceChildren(node('p',{text:crowded ?
        'Too many possible editions to identify this source. Check a verified publisher or original title.' : text}));
      if (result.stages?.some(row=>row.stage === 'retained' && row.state === 'access_failed')) {
        body.append(node('p',{text:'A saved catalog reference could not be checked.'}));
      }
      for (const media of crowded ? [] : result.matches) body.append(node('p',{text:media.title+' · '+media.kind+' · '+
        ((media.externalRefs ?? []).map(ref => ref.provider+' '+ref.externalId).join(', ') || 'OmniList catalog')}));
    } catch (error) {
      body.replaceChildren(node('p',{text:'OmniList catalog lookup could not complete.'}));
      throw error;
    } finally { button.disabled = false; }
  }}),body));
}

async function setupAliasRecovery(root,id,hasAccount) {
  const sources = await message('private-alias-sources',{id});
  if (!sources.length || detailId !== id) return;
  const section = node('section',{'aria-label':'Private source alternate titles'},
    node('p',{text:'Read alternate titles from this saved source. This checks the series page only, without loading chapter images or changing library links.'}));
  const outcomes = {
    'alias-absent':'No alternate titles listed on this page.',
    'identity-mismatch':'The page metadata did not identify this series.',
    'metadata-unavailable':'No supported series metadata was found.',
    'network-error':'The series page could not be fetched.',
    'too-large':'The series page was too large to check.',
    'http-error':'This source rejected the request.',
    blocked:'This source blocked or rate-limited the check. No retry was sent.',
    busy:'Wait for the current alternate title check to finish.',
    'permission-needed':'Browser permission for this exact source is required.',
  };
  for (const {origin,url,mapped} of sources) {
    const result = node('div',{'aria-live':'polite'});
    section.append(node('button',{text:'Check alternate titles on '+new URL(origin).hostname+(mapped ? ' (configured replacement source)' : ''),click:async event => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        if (!await chrome.permissions.request({origins:[origin+'/*']})) {
          result.replaceChildren(node('p',{text:'Permission declined. No request was sent.'}));
          return;
        }
        const {status:outcome,aliases,http} = await message('private-alias-check',{id,url});
        if (!aliases.length) {
          result.replaceChildren(node('p',{text:(outcomes[outcome] ?? 'No alternate titles found.')+(http ? ' (HTTP '+http+')' : '')}));
          return;
        }
        const list = node('ul');
        const choices = node('div',{'aria-live':'polite'});
        for (const alias of aliases) {
          list.append(node('li',{},node('span',{text:alias}),...(hasAccount ? [node('button',{
            text:'Search OmniList for this title', 'aria-label':'Search OmniList for '+alias,click:async () => {
              choices.replaceChildren(node('p',{text:'Looking for catalog candidates…'}));
              const match = await message('private-alias-candidates',{id,url,alias});
              const candidates = match.matches ?? [];
              choices.replaceChildren(node('p',{text:candidates.length
                ? 'Possible matches for '+alias+'. Confirm the edition independently before linking through your normal library workflow.'
                : 'No OmniList catalog candidates for '+alias+'.'}));
              for (const media of candidates) choices.append(node('p',{text:media.title+' · '+media.kind+' · '+
                ((media.externalRefs ?? []).map(ref => ref.provider+' '+ref.externalId).join(', ') || 'no catalog source IDs')}));
            }})] : [])));
        }
        result.replaceChildren(list,choices);
        if (hasAccount) {
          setupCatalogReview(result,id,url);
          setupExternalReadingSearch(result,id,{url,aliases});
        }
      } finally { button.disabled = false; }
    }}),result);
  }
  root.append(section);
}

async function showDetails(id) {
  if (entries.get(id)?.manual) return manualReader(entries.get(id));
  detailId = id;
  $('details').querySelector('.local-status')?.remove();
  const entry = readerEntry(await get('entries', id));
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
  if (entry.account && !entry.account.privateReading) {
    const share = node('input', {id:'edit-shareResume', type:'checkbox'});
    share.checked = Boolean(entry.shareResume);
    form.append(node('label', {class:'check'}, share, 'Include this private resume URL when I explicitly queue it for website sync'));
  }
  const root = $('entryDetails');
  root.replaceChildren(node('h2', {text: entry.title}), form);
  if (entry.resumeCandidate) root.append(node('p', {text:'Imported resume candidate · ' + (entry.resumeCandidate.chapter ?? 'Series page')}));
  const primary = preferredResume(entry);
  if (entry.kind === 'reading' && primary) {
    const next=progress.next?.from===primary&&progress.next.url!==primary&&webUrl(progress.next.url);
    root.append(node('div',{class:'buttons'},node('button',{text:'Resume',click:()=>resume(entry,primary)}),
      ...(next?[node('button',{text:'Next chapter',click:()=>resume(entry,next.href)})]:[])));
    const chapter = progress.current ?? entry.resumeCandidate?.chapter ?? entry.references.find(ref => ref.url === primary)?.chapter ?? null;
    const alternates = [...new Map(entry.references.filter(ref => webUrl(ref.url) && webUrl(ref.url).origin !== webUrl(primary).origin &&
      (ref.chapter ?? null) === chapter).map(ref => [webUrl(ref.url).origin,ref])).values()];
    if (alternates.length) root.append(node('div',{class:'buttons'},...alternates.map(ref =>
      node('button',{text:'Open backup source · '+webUrl(ref.url).hostname,click:() => resume(entry,ref.url)}))));
  }
  if (entry.kind==='reading' && account) {
    const choices=await message('reading-migration-choices',{id,owner:accountKey(account)}).catch(()=>[]);
    if (detailId!==id) return;
    for (const {conflict:sourceKey} of choices.filter(choice=>choice.conflict)) {
      const control=node('section',{});
      const review=fields=>message('reading-position-review',{id,owner:accountKey(account),sourceKey,...fields});
      control.append(node('p',{text:'This reading position changed on the Website. Your local observation is still here.'}),
        node('button',{text:'Compare saved positions',click:async()=>{
          const result=await review();
          if (detailId!==id) return;
          control.replaceChildren(node('p',{text:'Local · '+(result.local.resumeChapter??'Series page')+' · '+result.local.resumeUrl}),
            node('p',{text:'Website · '+(result.account.resumeChapter??'Series page')+' · '+result.account.resumeUrl}),
            node('button',{text:'Keep Website position and retain local links',click:async()=>{
              if (detailId!==id) return;
              await review({review:result.review});
              await loadLibrary();
              if (detailId===id) await showDetails(id);
            }}));
        }}));
      root.append(control);
    }
    if (choices.length) root.append(node('details',{},node('summary',{text:'Captured resume choices'}),
      ...choices.map(({url,chapter,canChoose})=>node('div',{class:'buttons'},
        node('button',{text:(chapter?'Open '+chapter:'Open series page')+' · '+webUrl(url).hostname,click:()=>resume(entry,url)}),
        ...(canChoose?[node('button',{text:'Use as account resume',click:async()=>{
          const outcomes=await message('reading-migration-resume',{id,url,owner:accountKey(account)});
          status(outcomes.join(' · '));
        }})]:[])))));
  }
  if (progress.lastRead) root.append(node('p', {text:'Last read · ' + dateLabel(progress.lastRead) + (progress.position != null ? ' · ' + Math.round(progress.position * 100) + '% scrolled' : '')}));
  if (progress.unordered?.length) root.append(node('p', {text:'Other completed identifiers · ' + progress.unordered.join(', ')}));
  if (entry.website && !entry.account?.privateReading) root.append(node('p', {text:'Website · ' + entry.website.title + ' · chapter ' +
    (entry.website.completedChapter ?? entry.website.progress ?? '—') + ' · ' + (entry.website.status ?? '')}));
  if (entry.feedUrl&&entry.monitoring!=='disabled') {
    const owner=account?accountKey(account):null;
    const feed=(await feedState(owner)).get(id);
    root.append(releaseControls(entry,owner,feed,()=>showDetails(id)));
  }
  const job = await get('outbox', id);
  if (job) root.append(node('p', {text:'Sync · ' + job.status + (job.error ? ' · ' + job.error : '')}));
  if (job?.status === 'conflict' && account && job.accountKey === accountKey(account)) {
    root.append(node('button',{text:'Compare sync values',click:async()=>{
      $('details').close();
      await showView('conflicts');
    }}));
  }
  const reviewedSave = entry.kind === 'reading' && account && !entry.account?.privateReading &&
    await message('reading-save-supported').catch(() => false);
  if (account && !entry.account?.privateReading && !entry.account?.exactLocalId) root.append(node('button', {text:'Match to the website catalog', click:async () => {
    const result = await message('account-match',{id});
    root.querySelector('[data-catalog-matches]')?.remove();
    const choices = node('div',{'data-catalog-matches':''},node('p',{text:({
      exact:'The catalog has the same source identifier. Select the edition to link.',
      conflict:'Source identifiers point to different editions. Review them before choosing.',
      candidates:'Compare each candidate’s edition and source identifiers before linking.',
      partial:'The catalog check returned partial results. Other editions may exist.',
    })[result.outcome] ?? 'No catalog match found. You can save this title under Private reading on OmniList.'}));
    for (const media of result.matches) {
      choices.append(node('p',{text:media.title+' · '+media.kind+' · '+((media.externalRefs ?? [])
        .map(ref => ref.provider+' '+ref.externalId).join(' · ') || 'No published source identifiers')}));
      if (entry.kind === 'reading' && result.outcome !== 'exact') continue;
      if (reviewedSave && media.externalRefs?.some(ref => ref.provider === 'VIZ')) {
        const save = reviewedAccountSave(id,{mediaId:media.id});
        choices.append(node('button',{text:'Review saving verified edition',click:() => save.review()}),save.preview);
      } else choices.append(node('button', {text:media.title + ' · ' + media.kind, click:async () => {
        await message('account-queue-title',{id,mediaId:media.id});
        await showDetails(id);
      }}));
    }
    root.append(choices);
  }}), ...(!reviewedSave ? [node('button', {text:'Find existing website tracking', click: async () => {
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
  }})] : []));
  if (reviewedSave && (entry.account?.exactLocalId || !entry.account?.trackingId && !entry.account?.mediaId)) {
    const kind = node('select',{'aria-label':'Private reading kind'},option('MANGA','Manga'),option('MANHWA','Manhwa'),
      option('MANHUA','Manhua'),option('WEBCOMIC','Webcomic'),option('BOOK','Book'));
    const section = node('section',{'aria-label':'Save private reading'},node('h3',{text:'Save without a catalog match'}),kind);
    section.append(node('button',{text:'Review private title and exact chapter',click:async () => {
      const save = reviewedAccountSave(id,{kind:kind.value});
      section.lastElementChild.replaceWith(save.preview);
      await save.review();
    }}),node('div'));
    root.append(section);
  } else if (account && entry.kind === 'reading' && (entry.account?.privateReading || !entry.account?.trackingId && !entry.account?.mediaId)) {
    setupPrivateReading(root,id);
  }
  if (entry.account && !entry.account.privateReading && !entry.account.deleted) root.append(node('button', {text:'Queue saved progress for sync', click:async () => {
    await message('edit-local-entry',{id,changes:{},force:true});
    await showDetails(id);
  }}));
  if (entry.kind === 'reading' && account && entry.account?.trackingId && !entry.account?.deleted) {
    const review = node('section',{});
    root.append(node('button',{text:'Review saving the exact reader link to my account',click:async () => {
      const draft = await message('reading-resume-review',{id});
      if (detailId !== id) return;
      review.replaceChildren(
        node('p',{text:'This link and chapter will be visible to signed-in OmniList Browser devices on your account only. This does not change reading progress.'}),
        node('p',{text:'Chapter '+draft.chapter+' · '+draft.url}),
        node('button',{text:draft.replacing ? 'Confirm replacing saved reader link' : 'Confirm saving private reader link',click:async () => {
          if (detailId !== id) return;
          const result = await message('reading-resume-confirm',{id,review:draft.id});
          if (detailId === id) review.replaceChildren(node('p',{text:'Saved the exact reader link for chapter '+result.chapter+'.'}));
        }}),
      );
    }}),review);
  }
  if (entry.kind === 'reading' && account && !entry.account?.mediaId && !entry.account?.deleted) {
    setupCatalogReview(root,id);
    setupExternalReadingSearch(root,id);
  }
  if (!$('details').open) $('details').showModal();
  if (entry.kind === 'reading') await setupAliasRecovery(root,id,Boolean(account));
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
    ...[...entries.values()].filter(entry=>!entry.manual).sort((a,b) => collator.compare(a.title, b.title)).map(entry => option(entry.id, entry.title)));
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
    root.append(node('button',{text:'Compare collection changes',click:async()=>{
      $('collection').close();
      await showView('conflicts');
    }}));
  }
  $('collection').showModal();
}
onClick('newCollection', () => showCollection(null));
onClick('closeCollection', () => $('collection').close());
onClick('filterButton', () => {
  $('filters').hidden = !$('filters').hidden;
  $('filterButton').setAttribute('aria-expanded', !$('filters').hidden);
});
const readingInputs=['search','facet','publicationFilter','ratingFilter','localReadingFilter','localStackFilter','readFloor','readMinimum'];
onClick('clearReadingFilters',()=>{
  for (const id of readingInputs) $(id).value='';
  $('floorCustom').hidden=true;
  renderLibrary(true);
});
for (const id of readingInputs) $(id).addEventListener('input', () => {
  $('floorCustom').hidden=$('readFloor').value!=='custom';
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => renderLibrary(true), 80);
});
$('sort').addEventListener('change', action(async () => {
  preferences = await setPreference({sort:$('sort').value});
  renderLibrary(true);
}));

const imports = setupImports(loadLibrary);
const gameTools = setupGames();
const gameInbox = setupGameInbox();
const readingPanel = setupReadingPanel({
  openDetails:async id=>{await loadLibrary();await showDetails(id);},
  syncOptions:async()=>{
    await showView('settings');
    if (!$('readingBatch').hidden) $('settingsAdvanced').open=true;
    $($('readingBatch').hidden?'accountSettingsHeading':'readingBatch').scrollIntoView({block:'start'});
  },
});
onClick('reviewOpenReaders',async()=>{
  await showView('settings');
  $('readingSourcesHeading').scrollIntoView({block:'start'});
});
$('advancedGameTools').addEventListener('toggle',action(async()=>{
  if ($('advancedGameTools').open) await gameTools();
}));
const settings = setupSettings(loadLibrary,async () => {
  await showView('settings');
  $('accountSettingsHeading').scrollIntoView({block:'start'});
},showDetails);
const accountLibrary = setupAccountLibrary();
let currentView=location.hash==='#conflicts'?'conflicts':'library';
const report=error=>status(error.message,true);
async function displayBrowserAssist() {
  const state=await message('f95-assist-status');
  $('browserAssist').hidden=!state.enabled;
  $('stopBrowserAssist').hidden=!state.enabled;
  const issue={
    login_required:'Sign in to F95 in this browser.',
    member_mismatch:'A different F95 member is signed in. Searches are paused.',
    rate_limited:'F95 asked Desktop to wait.',
    site_challenge:'Complete the site check on F95.'
  }[state.state];
  $('browserAssistState').textContent=state.enabled?
    issue||'Desktop can request F95 searches while this browser is open. F95 sign-in stays here. Disconnecting F95 leaves your OmniList account connected.':'';
}
$('stopBrowserAssist').addEventListener('click',async()=>{
  try { await message('f95-assist-stop'); await displayBrowserAssist(); status('Desktop will use its own F95 sign-in.'); }
  catch (error) { report(error); }
});
chrome.runtime.onMessage.addListener(event=>{
  if (event?.type==='f95-assistance-changed') void displayBrowserAssist().catch(report);
});
let automaticVersion=0,automaticOwner;
let lastReadingUpdate=0,latestImport,historyRequest=0;
async function showImportResults(index=0) {
  const ticket=++historyRequest,owner=automaticOwner,importId=latestImport;
  if (!$('importResults').open||!owner||!importId) return;
  const page=await message('reading-import-results',{owner,importId,after:index});
  if (ticket!==historyRequest||owner!==automaticOwner||importId!==latestImport) return;
  const batch=page.batches[0];
  const controls=node('div',{class:'buttons'},
    ...(index?[node('button',{text:'Previous',click:()=>showImportResults(index-1)})]:[]),
    node('span',{text:'Batch '+batch.batchNumber+' of '+page.totalBatches}),
    ...(page.batches.length>1?[node('button',{text:'Next',click:()=>showImportResults(index+1)})]:[]),
    node('button',{text:'Refresh',click:()=>showImportResults(index)}));
  const list=node('ul');
  for (const row of batch.entries) {
    const label=row.state==='review'?'Choose in Conflicts':row.state==='queued'?'Waiting for matching':
      row.state==='deferred'?'Waiting for a catalog search':row.needsData?'Saved, page needs details':
      row.mediaId?'Saved':'Check this import';
    list.append(node('li',{text:row.title+' · '+label}));
  }
  $('importOutcomes').replaceChildren(controls,list);
}
$('importResults').addEventListener('toggle',action(()=>showImportResults()));
async function displayAutomatic() {
  const ticket=++automaticVersion;
  const owner=await currentOwnerKey();
  const state=owner&&await message('automatic-status',{owner});
  if (ticket!==automaticVersion) return;
  if (automaticOwner!==owner||latestImport!==state?.lastImport) {
    $('importResults').open=false;
    $('importOutcomes').replaceChildren();
    latestImport=state?.lastImport;
    $('importResults').hidden=!latestImport;
  }
  automaticOwner=owner;
  if (owner) void displayBrowserAssist().catch(report);
  else $('browserAssist').hidden=true;
  for (const id of ['automaticControls','automaticOverview','automaticGames']) $(id).hidden=!owner;
  $('reviewOpenTabs').hidden=!owner;
  if (!owner) return;
  if (state.readingUpdate>lastReadingUpdate&&state.phase!=='done'&&currentView==='conflicts'&&
      !document.querySelector('dialog[open]')) {
    lastReadingUpdate=state.readingUpdate;
    void readingPanel.conflicts().catch(report);
  }
  if (state.readingUpdate>lastReadingUpdate&&state.phase!=='done'&&currentView==='library'&&
      !document.querySelector('dialog[open]')&&Date.now()-lastReadingUpdate>10000) {
    lastReadingUpdate=Date.now();
    void readingPanel.loadLibrary({afterSync:true}).catch(report);
  }
  $('automaticCheck').hidden=state.enabled;
  const busy=state.enabled&&['reading','games'].includes(state.phase);
  $('automaticCheck').disabled=busy;
  $('automaticReview').hidden=!state.enabled||!(state.issues.length||state.choices);
  $('automaticRetry').hidden=!state.enabled||state.phase!=='blocked';
  const count=(n,word)=>n+' '+word+(n===1?'':'s');
  const gameProgress=state.threads?'Checked '+state.checked+' of '+count(state.threads,'F95 thread'):'No recognized F95 threads';
  const batches=state.batches;
  const progress=batches?.total?[
    'Sent '+batches.sent+' of '+batches.total+' reading batches',
    batches.entries&&batches.received+' of '+batches.entries+' results received',
    !batches.entries&&batches.remaining&&batches.remaining+' awaiting catalog results',
    state.choices&&count(state.choices,'edition choice'),
    state.retryAt>Date.now()+4000&&'Next check '+new Date(state.retryAt).toLocaleTimeString()
  ].filter(Boolean).join(' · '):'Linking recognized reading tabs…';
  const summary=!state.enabled?'Sync is paused. Resume it in Settings.':
    state.phase==='blocked'?'Linking paused. '+state.message:
    state.retryAt&&state.message?'Waiting to retry. '+state.message:
    state.phase==='reading'?progress:
    state.phase==='games'?gameProgress+' · Checking your account…':
    state.phase==='done'?['Checked '+count(state.readingTabs,'reading tab'),
      state.linked&&count(state.linked,'F95 thread')+' in My List',
      state.interests&&count(state.interests,'F95 game')+' on My List awaiting details',
      state.choices&&count(state.choices,'edition choice'),
      state.issues.length&&count(state.issues.length,'uncertain link')].filter(Boolean).join(' · '):
      'Checking recognized tabs…';
  $('automaticProgress').textContent=state.phase==='games'&&batches?.remaining?progress:state.enabled&&['games','done'].includes(state.phase)
    ?'Last scan · '+count(state.readingTabs,'recognized reading tab')+' · '+(state.choices?count(state.choices,'choice')+' to review':'Automatic sync on'):summary;
  $('automaticGames').hidden=!state.enabled||!(state.phase==='blocked'||state.retryAt&&state.message);
  $('automaticGames').textContent='Background sync · '+summary;
}
const checkAutomatic=async enabled=>{
  if (!automaticOwner) return;
  await message('automatic-start',{owner:automaticOwner,enabled});
  await displayAutomatic();
};
onClick('automaticCheck',()=>checkAutomatic(true));
onClick('automaticRetry',()=>checkAutomatic());
onClick('reviewOpenTabs',()=>showView('tabReview'));
chrome.runtime.onMessage.addListener((event,sender) => {
  if (sender.id!==chrome.runtime.id) return;
  if (event?.type==='automatic-links-changed') {
    if (event.owner!==automaticOwner) return;
    void displayAutomatic().catch(report);
    if (event.complete&&!document.querySelector('dialog[open]')) {
      if (currentView==='library') void readingPanel.loadLibrary({afterSync:true}).catch(report);
      if (currentView==='conflicts') void readingPanel.conflicts().catch(report);
    }
    return;
  }
  if (event?.type==='release-feed-changed') {
    if (currentView==='localReading'&&!$('details').open) void loadLibrary().catch(report);
    if (currentView==='settings'&&$('advancedGameTools').open) void gameTools().catch(report);
    return;
  }
  if (event?.type==='private-reading-invalidated') {
    accountLibrary.invalidatePrivate(event.owner);
    if ($('details').open) $('details').close();
    return;
  }
  if (event?.type==='official-library-changed') {
    if (currentView==='localReading') void loadLibrary().catch(report);
    if (currentView==='imports') void readingPanel.review().catch(report);
    return;
  }
  if (event?.type!=='linked-account-changed') return;
  for (const id of ['details','collection','manualDialog']) if ($(id).open) $(id).close();
  $('review').hidden=true;
  readingPanel.reset();
  gameInbox.reset();
  void Promise.all([loadLibrary(),imports.invalidate(),settings(),showView(currentView),
    $('advancedGameTools').open?gameTools():null]).catch(report);
});
async function showView(view,scan=false) {
  const available=['library','tabReview','conflicts','localReading','accountLibrary','imports','archivesView','gameInbox','settings'];
  if (!available.includes(view)) return;
  if (view!==currentView) {
    readingPanel.leave();
    $('recordCount').textContent='';
    if (currentView==='gameInbox') gameInbox.reset();
  }
  currentView=view;
  if (['library','settings','gameInbox'].includes(view)) void displayAutomatic().catch(report);
  for (const id of available) $(id).hidden=id!==view;
  if (view==='conflicts'||location.hash==='#conflicts') history.replaceState(null,'',view==='conflicts'?'#conflicts':location.pathname);
  for (const tab of document.querySelectorAll('nav button')) {
    const destination={tabReview:'library',localReading:'library',imports:'library',archivesView:'settings',accountLibrary:'settings'}[view]??view;
    if (tab.dataset.view===destination) tab.setAttribute('aria-current','page');
    else tab.removeAttribute('aria-current');
  }
  status('');
  if (view==='library') await readingPanel.loadLibrary();
  if (view==='tabReview') await readingPanel.reviewTabs();
  if (view==='conflicts') await readingPanel.conflicts();
  if (view==='localReading') await loadLibrary();
  if (view==='accountLibrary') await accountLibrary();
  if (view==='imports') {
    $('imports').scrollTop=0;
    await readingPanel.review(scan);
  }
  if (view==='archivesView') await imports();
  if (view==='gameInbox') await gameInbox.open();
  if (view==='settings') {
    $('settings').scrollTop=0;
    await settings();
  }
}
document.addEventListener('click',action(async event=>{
  const target=event.target.closest('[data-view]');
  if (target?.id==='readingImport') $('settingsAdvanced').open=false;
  if (target) await showView(target.dataset.view,target.dataset.scan==='open');
}));
window.addEventListener('hashchange',action(async()=>{
  if (location.hash==='#conflicts') await showView('conflicts');
}));
window.addEventListener('online',action(async()=>{
  if (currentView==='library') return readingPanel.focusLibrary(true);
}));
window.addEventListener('focus',action(async()=>{
  if (document.querySelector('dialog[open]')) return;
  if (currentView==='conflicts') return readingPanel.conflicts();
  if (currentView==='accountLibrary') return accountLibrary();
  if (currentView==='library') return readingPanel.focusLibrary();
  // A reader link may open a new tab while the user is choosing matches.
  // Keep their preview, checkboxes and close confirmation intact on return.
  if (currentView==='imports') return message('account-scope-check');
  if (currentView==='localReading') {
    await message('account-scope-check');
    await loadLibrary();
  }
}));
void showView(currentView).catch(report);
settings().catch(report);
void message('account-resume-profile').catch(()=>{});
