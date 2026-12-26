import {get} from './core/db.js';
import {backlogWindows, omissionLabels, previewBacklog, previewDiscoveries, scopeBacklog} from './core/backlog.js';
import {readCatalogResults} from './core/catalog-resolve.js';
import {digest} from './core/archive.js';
import {accountGameEvidence, evidenceId} from './core/games.js';
import {saveArchive} from './core/library.js';
import {libraryPreview,libraryStates,readLibrarySnapshot} from './core/library-preview.js';
import {$, action, currentOwnerKey, download, message, node, onClick, onFile, option, status} from './ui.js';

const pageSize = 40;
const catalogLabels = {exact:'Exact catalog match', candidates:'Catalog candidates', unmatched:'Unmatched in catalog'};

export function setupBacklog(reviewPrivate) {
  let input, current, preview, archive, catalog, page = 0;
  let snapshot, observations, confirmed = false;
  let revision = 0;
  const accountMatches = new Map();
  const selectedForSave = new Map();
  let comparisonOwner;
  const scope = $('backlogScope');
  let enrollment, enrollmentOwner, enrollmentTimer;

  function showEnrollment(job,owner) {
    enrollment=job;
    enrollmentOwner=owner;
    clearTimeout(enrollmentTimer);
    $('pauseF95Backlog').hidden=!job || job.done || job.paused;
    $('saveF95Backlog').textContent=job&&!job.done
      ? (job.paused?'Resume public enrollment':'Public enrollment in progress') : 'Public enrollment · Scan & Sync F95';
    $('f95SaveStatus').textContent=job ? [
      (job.done?'Finished':job.paused?'Paused':'Saving')+' · '+(job.counts.saved+job.counts.existing+job.counts.failed)+' of '+job.total,
      job.counts.saved+' saved',job.counts.existing+' already tracked',job.counts.unresolved+' still need identity details',
      job.counts.failed?job.counts.failed+' held':null,
      job.retryAt>Date.now()?'Retry at '+new Date(job.retryAt).toLocaleTimeString():null,job.error,
    ].filter(Boolean).join(' · ') : '';
    if (job&&!job.done&&!job.paused) enrollmentTimer=setTimeout(()=>void readEnrollment(owner).catch(()=>{}),1000);
    render();
  }

  async function readEnrollment(owner) {
    const job=await message('game-enrollment-status',{owner});
    if (await currentOwnerKey()===owner) showEnrollment(job,owner);
  }

  onClick('saveF95Backlog',async()=>{
    const owner=await currentOwnerKey();
    if (!owner) throw new Error('Sign in to OmniList to save the F95 backlog.');
    const resuming=enrollmentOwner===owner && enrollment && !enrollment.done;
    if (!resuming && !confirm('Save all eligible F95 threads in this capture as planned games? An unresolved game may get a public page marked Details under review. Your tab URLs stay local.')) return;
    const id=resuming?enrollment.archiveId:(await saveArchive(archive)).id;
    const job=await message('game-enrollment-start',{archiveId:id,owner});
    if (await currentOwnerKey()===owner) showEnrollment(job,owner);
  });
  onClick('pauseF95Backlog',async()=>{
    const owner=enrollmentOwner;
    const job=await message('game-enrollment-pause',{owner});
    if (await currentOwnerKey()===owner) showEnrollment(job,owner);
  });

  function clearResult() {
    revision++;
    preview = archive = null;
    accountMatches.clear();
    selectedForSave.clear();
    comparisonOwner = null;
    $('backlogAccountStatus').textContent = '';
    confirmed = false;
    page = 0;
    $('backlogResult').hidden = true;
  }

  function setGroups(groups) {
    $('backlogStack').replaceChildren(option('', 'Entire selected window'), ...groups.map(group =>
      option(group.id, group.title || 'Unnamed stack ' + group.id)));
  }

  function fileGroups() {
    clearResult();
    setGroups(input.groups.filter(group => group?.windowId === Number($('backlogWindow').value) && $('backlogWindow').value !== ''));
    $('runBacklog').disabled = $('backlogWindow').value === '';
  }

  $('backlogWindow').addEventListener('change',fileGroups);
  $('backlogStack').addEventListener('change',clearResult);
  onFile('backlogFile', async value => {
    const windows = backlogWindows(value);
    if (!windows.length) throw new Error('The archive does not contain a selectable window.');
    input = value;
    current = null;
    const counts = new Map();
    for (const tab of value.tabs) counts.set(tab?.windowId,(counts.get(tab?.windowId) ?? 0) + 1);
    $('backlogWindow').replaceChildren(option('', 'Select one window'), ...windows.map(window =>
      option(window.id, 'Archived window ' + window.id + ' · ' + (counts.get(window.id) ?? 0) + ' tabs')));
    if (windows.length === 1) $('backlogWindow').value = String(windows[0].id);
    scope.hidden = false;
    $('backlogWindow').disabled = false;
    fileGroups();
    if (windows.length === 1) await run();
  });

  onClick('previewCurrentBacklog', async () => {
    clearResult();
    const outstanding = revision;
    const {id} = await chrome.windows.getCurrent({populate:false});
    const groups = await message('backlog-groups', {windowId:id});
    if (outstanding !== revision) return;
    current = id;
    input = null;
    scope.hidden = false;
    $('backlogWindow').replaceChildren(option(id, 'Current browser window'));
    $('backlogWindow').disabled = true;
    $('runBacklog').disabled = false;
    setGroups(groups);
    await run();
  });

  async function run() {
    clearResult();
    const outstanding = revision;
    const groupId = $('backlogStack').value === '' ? undefined : Number($('backlogStack').value);
    const chosen = input ? scopeBacklog(input,Number($('backlogWindow').value),groupId) :
      await message('backlog-capture',{windowId:current, groupId});
    const [settings,evidence] = await Promise.all([get('settings','preferences'),currentOwnerKey().then(owner => get('settings',evidenceId(owner)))]);
    if (outstanding !== revision) return;
    archive = chosen;
    observations = evidence?.observations;
    preview = previewBacklog(chosen,{keepOpen:settings?.keepOpen, evidence:evidence?.observations, catalog});
    $('backlogResult').hidden = false;
    render();
    const owner=await currentOwnerKey();
    if (owner) await readEnrollment(owner);
  }
  onClick('runBacklog',run);
  onClick('privateFromCapture',()=>reviewPrivate(archive));

  let comparingAccount = false;
  $('compareBacklogAccount').addEventListener('click',action(async () => {
    if (comparingAccount || !preview?.games.length) return;
    const selection = revision;
    const games = preview.games;
    const refresh = accountMatches.size === games.length || [...accountMatches.values()].some(row => row.state === 'stale');
    selectedForSave.clear();
    comparingAccount = true;
    render();
    $('backlogAccountStatus').textContent = 'Comparing provider IDs…';
    try {
      const keys = games.filter(row => refresh || !accountMatches.has(row.key)).map(row => row.key);
      const {owner,matches} = await message('account-compare-games',{keys});
      if (selection !== revision) return;
      if (refresh || comparisonOwner && comparisonOwner !== owner) {
        accountMatches.clear();
        selectedForSave.clear();
      }
      comparisonOwner = owner;
      const compared = new Map(matches);
      for (const key of keys) accountMatches.set(key,compared.get(key) ?? {state:'unknown'});
      $('backlogAccountStatus').textContent = 'Account comparison updated. ' + accountMatches.size + ' of ' + games.length + ' provider IDs compared.';
    } catch (error) {
      if (selection !== revision) return;
      for (const key of accountMatches.keys()) accountMatches.set(key,{state:'stale'});
      selectedForSave.clear();
      $('backlogAccountStatus').textContent = 'Account refresh unavailable. Previous matches need a fresh comparison.';
      throw error;
    } finally {
      comparingAccount = false;
      render();
    }
  }));
  $('saveBacklogAccount').addEventListener('click',action(async () => {
    if (comparingAccount || !selectedForSave.size || !comparisonOwner) return;
    const selection = revision;
    const selections = [...selectedForSave].map(([key,mediaId]) => ({key,mediaId}));
    comparingAccount = true;
    render();
    try {
      const result = await message('account-save-games',{owner:comparisonOwner,selections});
      if (selection !== revision) return;
      for (const [key,match] of result.comparison ?? []) accountMatches.set(key,match);
      selectedForSave.clear();
      $('backlogAccountStatus').textContent = result.verified
        ? result.count + ' selected games verified in your account.'
        : 'Website accepted the save. Compare again to verify the selected games.';
    } finally {
      comparingAccount = false;
      render();
    }
  }));
  chrome.runtime.onMessage.addListener((event,sender) => {
    if (sender.id !== chrome.runtime.id || event?.type !== 'linked-account-changed') return;
    clearResult();
    input=current=null;
    scope.hidden=true;
    $('backlogWindow').replaceChildren();
    $('backlogStack').replaceChildren();
    $('backlogRows').replaceChildren();
    snapshot = null;
    catalog = null;
    observations = undefined;
    $('backlogAccountStatus').textContent = '';
    showEnrollment(null,null);
    void currentOwnerKey().then(owner=>owner&&readEnrollment(owner)).catch(()=>{});
    render();
  });

  function render() {
    if (!preview) return;
    const {counts} = preview;
    $('backlogSummary').textContent = counts.total + ' scoped tab occurrences · ' + counts.recognized + ' recognized · ' +
      counts.unique + ' unique projects · ' + counts.duplicates + ' duplicates (' + counts.exactDuplicates +
      (counts.exactDuplicates === 1 ? ' exact URL) · ' : ' exact URLs) · ') + counts.omitted + ' omitted';
    $('backlogBreakdown').textContent = 'Unique sources: ' + counts.providers.F95 + ' F95, ' + counts.providers.ITCHIO + ' itch.io';
    $('backlogOmissions').replaceChildren(...Object.entries(counts.omissions)
      .filter(([,count]) => count).map(([key,count]) => node('li',{text:omissionLabels[key] + ' · ' + count})));
    const mode = $('backlogRowsMode').value;
    const comparison = libraryPreview(preview.games,{snapshot,catalog,observations});
    const candidates = comparison.filter(row => row.state === 'new');
    $('exportNewLibrary').disabled = !confirmed || !candidates.length;
    $('backlogLibrarySummary').textContent = candidates.length + ' new to library · ' +
      comparison.filter(row => row.state === 'unknown').length + ' need review · ' +
      (confirmed ? 'Scoped session JSON confirmed' : 'Scoped session JSON awaits confirmation') + ' · Game tabs stay open';
    const all = mode === 'omitted' ? preview.omitted : mode === 'comparison' ? comparison : mode === 'new' ? candidates :
      mode === 'account-new' ? preview.games.filter(row => accountMatches.get(row.key)?.state === 'new') : preview.games;
    const maxPage = Math.max(1,Math.ceil(all.length/pageSize));
    page = Math.min(page,maxPage - 1);
    $('backlogRowsPage').textContent = (page + 1) + ' / ' + maxPage;
    $('backlogPrevious').disabled = page === 0;
    $('backlogNext').disabled = page + 1 >= maxPage;
    $('backlogRows').replaceChildren(...all.slice(page * pageSize,(page + 1) * pageSize).map(row => {
      if (mode === 'omitted') return node('article',{class:'review-row'},node('strong',{text:omissionLabels[row.code]}),
        node('p',{text:[row.title, row.url, row.stack].filter(Boolean).join(' · ') || 'No observation available'}));
      if (mode === 'comparison' || mode === 'new') return node('article',{class:'review-row'},
        node('h3',{text:row.games[0].title}),
        node('small',{text:[libraryStates[row.state],row.id,row.installed && row.state !== 'installed' ? 'Installed evidence' : null,
          row.saved && row.state !== 'saved' ? 'Save evidence' : null,row.reason].filter(Boolean).join(' · ')}),
        node('details',{},node('summary',{text:row.games.length + ' provider identities'}),
          node('ul',{},...row.games.flatMap(game => game.observations.map(item =>
            node('li',{text:game.source + ' ' + game.externalId + ' · ' + item.url}))))));
      const result = row.catalog;
      const match = accountMatches.get(row.key);
      const accountLabel = match?.state === 'matched' ? ['In account',match.status,
        match.rating > 0 ? match.rating + ' / 10' : null].filter(Boolean).join(' · ') :
        match?.state === 'new' ? 'New to library' : match?.state === 'stale' ? 'Stale account comparison' :
          match ? 'Unknown / needs review' : 'Account evidence unknown';
      const evidence = accountGameEvidence(match);
      if (match?.installedVersion?.value) evidence.push('Publisher version unavailable');
      const suggestions = result?.candidates?.length ? node('details',{},
        node('summary',{text:'Catalog candidates'}),node('ul',{},...result.candidates.map(candidate =>
          node('li',{text:[candidate.title,candidate.developer,candidate.omniListId].filter(Boolean).join(' · ')})))) : '';
      const details = node('details',{},node('summary',{text:row.observations.length + ' observed tabs'}));
      details.addEventListener('toggle',() => {
        if (details.open && details.childElementCount === 1) details.append(node('ol',{},...row.observations.map(observation =>
          node('li',{text:[observation.title,observation.url,observation.stack].filter(Boolean).join(' · ')}))));
      });
      const pick = match?.state === 'new' ? node('input',{type:'checkbox','data-save-provider':row.key,
        'aria-label':'Select ' + row.title + ' to save to account'}) : null;
      if (pick) {
        pick.checked = selectedForSave.has(row.key);
        pick.disabled = comparingAccount;
        pick.addEventListener('change',() => {
          if (pick.checked) selectedForSave.set(row.key,match.mediaId);
          else selectedForSave.delete(row.key);
          $('saveBacklogAccount').disabled = !selectedForSave.size;
        });
      }
      return node('article',{class:'review-row'},node('h3',{text:row.title}),
        node('small',{text:[row.source,row.externalId,accountLabel,...evidence,
          row.exactDuplicates ? row.exactDuplicates + (row.exactDuplicates === 1 ? ' exact URL duplicate' : ' exact URL duplicates') : null,
          result && catalogLabels[result.state],
          result?.omniListId,result?.candidateCount ? result.candidateCount + ' candidates' : null].filter(Boolean).join(' · ')}),
        pick ? node('label',{class:'check'},pick,' Save to account') : '',suggestions,details);
    }));
    $('exportBacklogMixed').disabled = !counts.unique;
    $('exportBacklogF95').disabled = !counts.providers.F95;
    $('privateFromCapture').disabled=!counts.providers.F95;
    $('compareBacklogAccount').disabled = comparingAccount || !counts.unique;
    $('saveBacklogAccount').disabled = comparingAccount || !selectedForSave.size;
    $('saveF95Backlog').disabled=enrollment&&!enrollment.done?!enrollment.paused:!counts.providers.F95;
    $('compareBacklogAccount').textContent = 'Compare with account';
    $('backlogCompatibility').textContent = counts.providers.ITCHIO
      ? counts.providers.ITCHIO + ' itch.io projects are included in the mixed file. Use F95-only for importers without itch.io support.'
      : '';
  }

  $('backlogRowsMode').addEventListener('change',action(() => { page = 0; render(); }));
  $('backlogPrevious').addEventListener('click',action(() => { page--; render(); }));
  $('backlogNext').addEventListener('click',action(() => { page++; render(); }));
  onFile('backlogCatalog', async value => {
    catalog = readCatalogResults(value);
    if (archive) {
      for (const row of preview.games) row.catalog = catalog.get(row.key) ?? null;
      render();
    }
    status(catalog.size + ' cached catalog resolutions loaded locally.');
  });
  onClick('exportBacklogArchive', () => download(archive,'omnilist-scoped-backlog.omnilist.json'));
  onFile('backlogLibrary',async value => {
    snapshot = readLibrarySnapshot(value);
    page = 0;
    render();
    status('Website tracking snapshot loaded locally.');
  });
  onFile('backlogConfirmArchive',async value => {
    const selected = archive;
    if (!selected || await digest(value) !== await digest(selected) || archive !== selected) {
      throw new Error('Choose the scoped JSON saved for this exact preview.');
    }
    await saveArchive(value,true);
    if (archive !== selected) return;
    confirmed = true;
    render();
    status('Scope confirmed. All archived occurrences remain available in Archives.');
  });
  onClick('exportBacklogMixed', async () => download(await previewDiscoveries(preview,archive.capturedAt,{mixed:true}),
    'omnilist-mixed-discovery-v1.omnilist.json'));
  onClick('exportBacklogF95', async () => download(await previewDiscoveries(preview,archive.capturedAt),
    'omnilist-f95-discovery-v1.omnilist.json'));
  $('exportNewLibrary').addEventListener('click',action(async () => {
    const selected = archive;
    if (!selected || !confirmed) throw new Error('Confirm the scoped archive before exporting the review queue.');
    const evidence = {snapshot,catalog,observations};
    const games = libraryPreview(preview.games,evidence).filter(row => row.state === 'new').flatMap(row => row.games);
    if (!games.length) throw new Error('The comparison contains no new library candidates.');
    const result = await previewDiscoveries({games},selected.capturedAt,{mixed:true});
    if (archive !== selected || !confirmed) throw new Error('The selected scope changed. Confirm its archive before exporting.');
    if (evidence.snapshot !== snapshot || evidence.catalog !== catalog || evidence.observations !== observations) {
      throw new Error('The comparison evidence changed. Review the updated queue before exporting.');
    }
    await download(result,'omnilist-new-to-library-v1.omnilist.json');
  }));
  return async () => {
    const outstanding = revision;
    const evidence = await get('settings',evidenceId(await currentOwnerKey()));
    if (outstanding !== revision) return;
    observations = evidence?.observations;
    render();
  };
}
