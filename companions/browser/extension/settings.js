import {all, get, transaction} from './core/db.js';
import {accountKey} from './core/account.js';
import {feedState} from './core/feed-monitor.js';
import {websitePermissionPattern} from './core/device-link.js';
import {WEBSITE_ORIGIN} from './core/website.js';
import {PERSONAL_ORIGIN} from './core/personal-origin.js';
import {showEditionReview} from './edition-review.js';
import {readingChoiceRevisions} from './core/reading-assistance.js';
import {privateRulesForAccount,visibleToAccount} from './core/account-scope.js';
import {hostName, isOfficialReader, normalizeRule} from './core/adapters.js';
import {advancedReaderUrl, grantedReaderOrigins, readerPattern, readerOrigins} from './core/reader-access.js';
import {matchOlderSample, samplePath, sampleRule} from './core/reading-sample.js';
import {applySourceScan, planSourceScan} from './core/library.js';
import {backupLibrary, gameDiscoveries, isPrivateReadingBackup, libraryReceipts, restoreLibrary} from './core/transfer.js';
import {$, action, download, message, node, onClick, onFile, option, status} from './ui.js';

export function setPreference(changes) {
  return transaction(['settings'], 'readwrite', async store => {
    const table = store('settings');
    const current = await table.get('preferences');
    const preferences = {...current, ...(typeof changes === 'function' ? changes(current) : changes), id: 'preferences'};
    await table.put(preferences);
    return preferences;
  });
}

export function setupSettings(onChanged,openAccount,showDetails) {
  let sample, selectedRule;
  let editingRule;
  const ruleKey = rule => rule.origin ?? rule.host;
  const ruleFields = {ruleHost:'host',ruleSource:'source',rulePath:'path',ruleTitle:'titleSelector',
    ruleChapter:'chapterSelector',ruleEnd:'endSelector'};
  let scan, scanPlan, scanOwner, scanPage = 0, scanVersion = 0, refreshVersion = 0;
  const selected = new Map();
  const pageSize = 35;
  function renderScan() {
    const pages = Math.max(1,Math.ceil(scanPlan.rows.length / pageSize));
    $('sourceScan').hidden = false;
    const source = scan.rule?.source ?? (scan.rules ? 'Saved reading sources' :
      scan.officialOrigin ? new URL(scan.officialOrigin).hostname : 'Official readers');
    $('sourceScanSummary').textContent = source + ' · ' + scanPlan.matchedTabs + ' matched tabs across ' +
      scanPlan.windows + ' windows · ' + scanPlan.rows.length + ' series · ' + selected.size + ' selected';
    $('sourceScanRows').replaceChildren(...scanPlan.rows.slice(scanPage * pageSize,(scanPage + 1) * pageSize).map(row => {
      const checkbox = node('input',{type:'checkbox','aria-label':'Select ' + row.title});
      checkbox.checked = selected.has(row.id);
      checkbox.disabled = !row.choice;
      checkbox.onchange = () => {
        if (checkbox.checked) selected.set(row.id,row.choice); else selected.delete(row.id);
        renderScanFooter();
      };
      const details = node('details',{},node('summary',{text:row.tabs.length + ' tabs · Show original URLs'}));
      details.addEventListener('toggle',() => {
        if (details.open && details.children.length === 1) details.append(...[...new Set(row.tabs.map(tab => tab.url))]
          .map(url => node('p',{text:url})));
      });
      return node('article',{class:'review-row'},node('label',{class:'check'},checkbox,node('strong',{text:row.title})),
        node('small',{text:[row.status,row.chapters.length ? 'Chapters ' + row.chapters.join(', ') : 'Series page'].join(' · ')}),details);
    }));
    $('previousSourceScan').disabled = scanPage === 0;
    $('nextSourceScan').disabled = scanPage + 1 >= pages;
    $('sourceScanPage').textContent = (scanPage + 1) + ' / ' + pages;
    renderScanFooter();
  }
  function renderScanFooter() {
    $('sourceScanSummary').textContent = $('sourceScanSummary').textContent.replace(/\d+ selected$/,selected.size + ' selected');
    $('addSourceScan').disabled = selected.size === 0;
  }
  function clearSourceScan() {
    scanVersion++;
    scan = null;
    selected.clear();
    $('sourceScan').hidden = true;
    $('sourceScanRows').replaceChildren();
    $('sourceScanSummary').textContent = '';
  }
  async function scanSource(rule,officialOrigin,{includeSaved=false} = {}) {
    const version = ++scanVersion;
    const capturedAt = new Date().toISOString();
    const [tabs,owner,entries,config] = await Promise.all([chrome.tabs.query({windowType:'normal'}),key(),all('entries'),
      includeSaved ? get('settings','preferences') : null]);
    if (version !== scanVersion) return;
    if (rule?.owner && rule.owner !== owner) throw new Error('This source belongs to a different account.');
    scanOwner = owner;
    const rules=includeSaved ? privateRulesForAccount(config,owner) : undefined;
    scan = {id:crypto.randomUUID(),capturedAt,rule,rules,officialOrigin,tabs:tabs.filter(tab => !tab.incognito && tab.url && !tab.pendingUrl)
      .map(({id,windowId,url,title}) => ({id:String(id),windowId,url,title}))};
    scanPlan = planSourceScan(scan,entries,owner);
    scanPage = 0;
    selected.clear();
    for (const row of scanPlan.rows) if (row.preselected) selected.set(row.id,row.choice);
    renderScan();
    $('sourceScan').scrollIntoView({block:'nearest'});
  }
  $('previousSourceScan').addEventListener('click',() => {scanPage--; renderScan();});
  $('nextSourceScan').addEventListener('click',() => {scanPage++; renderScan();});
  onClick('scanOfficialReaders',() => scanSource(null));
  onClick('scanSavedReaders',() => scanSource(null,null,{includeSaved:true}));
  onClick('addSourceScan',async () => {
    const current = scan;
    const decisions = new Map(selected);
    const owner = await key();
    if (owner !== scanOwner || current !== scan) throw new Error('The review changed. Scan the source again.');
    const added = await applySourceScan(current,decisions,owner);
    if (current === scan) {
      scanPlan = planSourceScan(current,await all('entries'),owner);
      scanPage = 0;
      selected.clear();
      renderScan();
    }
    await onChanged();
    status(added + ' selected series added or updated with references in the local reading library.');
  });
  async function saveSource(origin,rule,track,previous = null) {
    const owner = previous ? previous.owner : await key();
    if (previous?.owner && previous.owner !== await key()) throw new Error('This source belongs to a different account.');
    if (rule && owner) rule.owner = owner;
    if (track && !await chrome.permissions.request({origins:[readerPattern(origin)]})) {
      throw new Error('Reading host permission was declined. You can save a URL rule with page tracking unchecked.');
    }
    await setPreference(config => ({
      ...(rule && {rules:[...(config?.rules ?? []).filter(item => (item.owner ?? null) !== (owner ?? null) ||
        ruleKey(item) !== ruleKey(rule) && (!previous || ruleKey(item) !== ruleKey(previous))),rule]}),
      ...(track && {trackOrigins:[...new Set([...(config?.trackOrigins ?? []),origin])],
        excludedTrackOrigins:(config?.excludedTrackOrigins ?? []).filter(value => value !== origin)}),
      ...(!track && previous && disableTracking(config,previous.origin ? [origin] :
        readerOrigins({trackHosts:[previous.host]}).filter(value => !(config?.rules ?? []).some(item => item.origin === value)))),
    }));
    await message('reader-refresh');
  }
  function disableTracking(config,origins) {
    return {trackOrigins:(config?.trackOrigins ?? []).filter(value => !origins.includes(value)),
      excludedTrackOrigins:[...new Set([...(config?.excludedTrackOrigins ?? []),...origins])]};
  }

  async function editSource(rule) {
    editingRule = rule;
    for (const [field,property] of Object.entries(ruleFields)) $(field).value = rule[property] ?? '';
    $('ruleHost').readOnly = true;
    $('trackPosition').checked = Boolean(rule.trackPosition);
    const allowed = await grantedReaderOrigins(await get('settings','preferences'));
    const legacyOrigin = !rule.origin && readerOrigins({trackHosts:[rule.host]}).find(origin => allowed.includes(origin));
    $('ruleHost').value = legacyOrigin || ruleKey(rule);
    $('advancedTrack').checked = allowed.includes($('ruleHost').value);
    $('keepOlderMatchField').hidden = !rule.alias;
    $('keepOlderMatch').checked = Boolean(rule.alias);
    $('cancelReadingEdit').hidden = false;
    const advanced = $('ruleHost').closest('details');
    advanced.open = true;
    $('ruleSource').focus();
  }

  function endSourceEdit() {
    editingRule = null;
    for (const field of Object.keys(ruleFields)) $(field).value = '';
    $('ruleHost').readOnly = false;
    $('trackPosition').checked = false;
    $('advancedTrack').checked = false;
    $('keepOlderMatchField').hidden = true;
    $('cancelReadingEdit').hidden = true;
  }
  onClick('cancelReadingEdit',endSourceEdit);

  async function deleteSource(rule) {
    if (rule.owner && rule.owner !== await key()) throw new Error('This source belongs to a different account.');
    if (!confirm('Delete this private source rule? Titles already added to your library will be kept.')) return;
    const remove = ruleKey(rule);
    await setPreference(config => {
      const rules = (config?.rules ?? []).filter(item => ruleKey(item) !== remove || item.owner !== rule.owner);
      const origins = rule.origin ? [rule.origin] : readerOrigins({trackHosts:[rule.host]})
        .filter(origin => !rules.some(item => item.origin === origin));
      return {rules,...disableTracking(config,origins)};
    });
    scanVersion++;
    if (editingRule && ruleKey(editingRule) === remove) endSourceEdit();
    if ((scan?.rules ?? (scan?.rule ? [scan.rule] : [])).some(item=>ruleKey(item)===remove && item.owner===rule.owner)) clearSourceScan();
    await message('reader-refresh');
    await refresh();
    status('Source rule deleted. Saved library entries were kept.');
  }
  function updateSample() {
    selectedRule = null;
    try {
      const series = $('readingSeries').value;
      const chapter = $('readingChapter').value;
      if (!series || !chapter) throw new Error('Choose a series segment and a chapter segment.');
      const {rule,result} = sampleRule(sample,Number(series),Number(chapter),$('readingSourceName').value);
      const older = $('readingOlderSample').value.trim();
      if (older) rule.alias = matchOlderSample(rule,result,older,Number(series),Number(chapter));
      selectedRule = rule;
      $('readingSampleResult').textContent = result.title + ' · Chapter ' + result.chapter + ' · ' + rule.origin +
        (rule.alias ? ' · Also match ' + rule.alias.origin : '');
    } catch (error) {
      $('readingSampleResult').textContent = error.message;
    }
    $('saveReadingSource').disabled = !selectedRule;
  }
  $('readingSample').addEventListener('input',() => {
    selectedRule = null;
    $('readingSegments').hidden = true;
    $('saveReadingSource').disabled = true;
  });
  for (const id of ['readingSourceName','readingOlderSample']) $(id).addEventListener('input',updateSample);
  onClick('previewReadingSource',() => {
    sample = samplePath($('readingSample').value);
    for (const id of ['readingSeries','readingChapter']) {
      $(id).replaceChildren(option('','Choose segment'),...sample.parts.map((part,index) => option(index,part)));
      $(id).onchange = updateSample;
    }
    const chapter = sample.parts.length - 1;
    const prefix = sample.parts.findIndex((part,index) => index + 1 < chapter && /^(series|manga|comic|read|novel)$/i.test(part));
    const looksLikeChapter = /^(?:(?:chapter|chapitre|ch|episode|ep)[-_].+|\d)/i.test(sample.parts[chapter]);
    if (prefix >= 0 || looksLikeChapter) $('readingSeries').value = String(prefix >= 0 ? prefix + 1 : chapter - 1);
    if (looksLikeChapter) $('readingChapter').value = String(chapter);
    $('readingSegments').hidden = false;
    updateSample();
  });
  onClick('saveReadingSource',async () => {
    const rule = selectedRule;
    if (!rule) return;
    const track = $('readingTrack').checked;
    await saveSource(rule.origin,rule,track);
    await scanSource(rule);
    await refresh();
    status(track ? 'Reading rule saved. Tracking applies on future page loads.' : 'Reader rule saved. Automatic linking can now match open chapters.');
  });
  let batchOwner, batchConsentOwner, batchJob, batchTimer;
  let manifest,manifestTimer;
  const reviewRenders=new WeakMap();
  function resetSummary() {
    $('importSummary').replaceChildren();
    $('importSummary').hidden=true;
    $('importSummaryButton').textContent='View import summary';
  }
  function showManifest(job,owner) {
    if (owner!==batchOwner) return;
    $('importSummaryButton').hidden=!job;
    if (!job||manifest?.archiveId!==job.archiveId) resetSummary();
    manifest=job;
    clearTimeout(manifestTimer);
    $('scanSyncManifest').textContent=job&&!job.done ? (job.paused?'Resume Scan & Sync':'Scan & Sync running') : 'Scan & Sync this window';
    $('scanSyncManifest').disabled=Boolean(job&&!job.done&&!job.paused);
    $('pauseManifest').hidden=!job||job.done||job.paused;
    $('saveManifestReceipt').hidden=!job;
    const parts=[];
    if (job) {
      parts.push((job.paused?'Paused':job.done?'Finished':'Processing')+' · '+job.counts.total+' captured tab occurrences');
      if (job.counts['duplicate-occurrence']) parts.push(job.counts['duplicate-occurrence']+' duplicate occurrences retained');
      if (job.pendingSetup) parts.push('Waiting to stage this capture');
      if (job.error) parts.push(job.error);
      if (job.retryAt>Date.now()) parts.push('Retry after '+new Date(job.retryAt).toLocaleTimeString());
      if (job.reading?.scan) parts.push('Reading sources '+job.reading.scan.completed+' of '+job.reading.scan.total);
      if (job.reading?.incremental && job.reading.verifiedCaptures) {
        const total=job.reading.verifiedCaptures;
        parts.push(total+' reading '+(total===1?'capture':'captures')+' verified');
      }
      if (job.reading?.receipt) parts.push(job.reading.saved?'Reading save verified':'Reading sync in progress');
      if (job.reading?.error) parts.push(job.reading.error);
      if (job.games) parts.push(job.games.counts.saved+' games saved, '+job.games.counts.existing+' already tracked, '+job.games.counts.unresolved+' under review');
      if (job.games?.error) parts.push(job.games.error);
    }
    $('manifestStatus').textContent=parts.join(' · ');
    if (job&&!job.done&&!job.paused) manifestTimer=setTimeout(()=>void refreshManifest(owner).catch(()=>{}),1000);
    if (job?.reading) {
      showReadingBatch(job.reading);
    }
  }
  async function refreshManifest(owner) {
    if (owner&&owner===batchOwner) showManifest(await message('manifest-status',{owner}),owner);
  }
  onClick('scanSyncManifest',async()=>{
    const owner=batchOwner;
    if (!owner) throw new Error('Sign in to OmniList first.');
    const resume=manifest&&!manifest.done;
    if (!resume && !await chrome.permissions.request({origins:['https://mangak.io/*'],permissions:['webRequest']})) {
      throw new Error('MangaK access was declined. No sync was started.');
    }
    const {id:windowId}=await chrome.windows.getCurrent({populate:false});
    $('manifestStatus').textContent='Preserving the selection locally, then checking Website access…';
    showManifest(await message('manifest-start',{owner,windowId,allowProviders:$('readingBatchProviders').checked}),owner);
  });
  onClick('pauseManifest',async()=>{
    const owner=batchOwner;
    showManifest(await message('manifest-pause',{owner}),owner);
  });
  onClick('saveManifestReceipt',async()=>{
    const receipt=await message('manifest-receipt',{owner:batchOwner});
    await download(receipt,'omnilist-scan-sync-receipt.omnilist.json');
  });
  onClick('importSummaryButton',async()=>{
    $('importSummary').replaceChildren();
    const owner=batchOwner;
    const receipt=await message('manifest-receipt',{owner});
    if (!owner||owner!==batchOwner||receipt.archiveId!==manifest?.archiveId) return;
    const {summary:s,occurrences}=receipt;
    const target=$('importSummary'), list=node('div');
    const capture=(await get('archives',receipt.archiveId))?.archive;
    if (owner!==batchOwner||receipt.archiveId!==manifest?.archiveId) return;
    const archived=new Map((capture?.tabs??[]).map(tab=>[tab.id,tab]));
    const groups=new Map((capture?.groups??[]).map(g=>[g.windowId+':'+g.id,g.title||'Unnamed stack '+g.id]));
    const stackOf=row=>row.window+':'+archived.get(row.tab)?.groupId;
    const closeGuidance=row=>{
      const tab=archived.get(row.tab);
      if (!tab||row.excluded||tab.pendingUrl||tab.pinned||!row.verified) return 'Keep open';
      if (row.rewritten) return 'Keep open. The Website confirmed a rewritten reader link. The original is in the session archive.';
      if (row.resumeChoiceNeeded||row.catalog==='review') return 'Keep open until reviewed';
      if (!receipt.backupVerified) return 'Keep open until the session JSON is verified';
      if (row.catalog==='tentative'||row.catalog==='deferred') return 'Pending match · needs a fresh check and individual selection';
      return 'Open the cleanup preview for a fresh eligibility check';
    };
    const reasons={
      'choose-edition':'Choose an edition','choose-position':'Choose a resume position',
      'no-catalog-match':'Saved for reading. No match in the catalogs checked.',
      'incomplete-lookup':'Saved for reading. Search results were incomplete. A match may still exist.',
      'no-compatible-edition':'Saved for reading. No compatible comic found in the returned results.',
      'not-searched':'Saved for reading. Catalog search was off.',
      'catalog-deferred':'Website lookup pending','incomplete-edition':'Edition choices incomplete',
      'awaiting-readback':'Account save not yet verified','under-review':'Catalog details under review',
      'unverified-observation':'Position only confirmed locally','unaccounted':'Missing evidence. Keep this tab open.',
      'local-source-conflict':'Multiple local entries match this source','protected':'Protected by keep-open rules',
      'game-unverified':'Game source or personal tracking unverified',
      'sign-in-link':'Sign-in link omitted for privacy. Keep this tab open.',
    };
    const action=row=>{
      if (row.reason==='choose-edition') return node('button',{'data-view':'conflicts',text:'Choose edition'});
      if (row.retryable) {
        const waiting=Date.parse(row.retryAt)>Date.now();
        return node('button',{text:waiting?'Reader cooldown':'Retry failed reader requests',disabled:waiting?'':null,
          click:async()=>{
            if (!await chrome.permissions.request({origins:['https://mangak.io/*'],permissions:['webRequest']})) {
              throw new Error('Reader permission is required to retry.');
            }
            showManifest(await message('manifest-retry',{owner,archiveId:receipt.archiveId}),owner);
            resetSummary();
          }});
      }
      if (row.entryId) return node('button',{text:row.resumeChoiceNeeded?'Choose position':'Inspect local entry',
        click:()=>showDetails(row.entryId)});
      return node('button',{'data-view':'archivesView',text:'Open recovery'});
    };
    const card=(row,first=false)=>{
      const notes=['Tab '+row.tab+' \u00b7 '+(row.key??row.state??'Unaccounted'),row.chapter&&'Observed '+row.chapter,
        row.row&&'Row '+row.row,row.continuation&&'Continuation',row.shared&&'Shared observation',
        row.acquisition?.replaceAll('-',' '),row.verified?'Account readback verified':!row.excluded&&'Save unverified',
        row.catalog==='tentative'?'No confirmed link':row.catalog,row.status,row.resumeChapter&&'Resume '+row.resumeChapter,row.completedChapter&&'Completed '+row.completedChapter,
        row.suggestion&&'Suggested '+row.suggestion,row.reason&&(reasons[row.reason]??row.reason.replaceAll('-',' ')),
        row.catalog!=='tentative'&&row.detail&&({
          'duplicate-tracking':'Another entry already tracks this work. Compare your positions before combining.',
          'mixed-source':'This source spans multiple works. Your original position is preserved.',
          'chapter-over-cap':'This position is past the published end of the first work. Check the continuation. Your original position is preserved.',
        }[row.detail]??row.detail),row.retryAt&&'Retry after '+new Date(row.retryAt).toLocaleString()];
      return node('article',{},node('p',{text:notes.filter(Boolean).join(' \u00b7 ')}),
        node('small',{text:[groups.get(stackOf(row)),closeGuidance(row)].filter(Boolean).join(' · ')}),
        ...(first||row.reason&&!row.excluded?[action(row)]:[]));
    };
    const pending=occurrences.filter(r=>r.rewritten||r.reason&&(!r.excluded||r.reason==='local-source-conflict'));
    const retry=pending.find(r=>r.retryable);
    const first=pending.find(r=>r.reason==='choose-edition')??retry??pending.find(r=>r.resumeChoiceNeeded)??pending[0];
    const stack=node('select',{'aria-label':'Filter capture by stack'},option('','All stacks'),
      ...[...groups].map(([id,label])=>option(id,label)));
    let onlyReview=false;
    const filter=()=>{
      const items=onlyReview?pending:occurrences;
      page(stack.value?items.filter(row=>stackOf(row)===stack.value):items);
    };
    stack.addEventListener('change',filter);
    function page(items,index=0) {
      const buttons=node('div',{class:'buttons'});
      if (index) buttons.append(node('button',{text:'Previous',click:()=>page(items,index-20)}));
      if (index+20<items.length) buttons.append(node('button',{text:'Next 20',click:()=>page(items,index+20)}));
      list.replaceChildren(node('p',{role:'status',text:items.length+' matching tabs'}),
        ...items.slice(index,index+20).map(row=>card(row)),buttons);
    }
    target.replaceChildren(node('h4',{text:'Import summary'}),
      node('p',{text:s.archived+' archived of '+s.selected+' selected \u00b7 '+s.excluded+' excluded from sync \u00b7 '+s.unaccounted+' unaccounted'}),
      node('p',{text:s.sources+' reading sources \u00b7 '+s.submitted+' submitted rows including '+s.continuations+' continuations \u00b7 '+s.sharedEvents+' repeat observations'}),
      node('p',{text:'Account readback \u00b7 '+s.verifiedOccurrences+' tabs \u00b7 '+s.verifiedRows+' reading rows \u00b7 '+s.verifiedObservations+' of '+s.observations+' submitted observations'}),
      ...(s.rewrittenReadingOccurrences?[node('p',{text:s.exactReadingOccurrences+' exact original links · '+
        s.rewrittenReadingOccurrences+' rewritten reader links. Keep those originals open.'})]:[]),
      node('p',{text:'Catalog by reading row \u00b7 '+(Object.entries(s.catalog).map(([key,n])=>n+' '+(key==='tentative'?'saved without a confirmed link':key)).join(' \u00b7 ')||'No results yet')}),
      node('p',{text:receipt.backupVerified?'Session backup verified.':'Keep tabs open until you verify a session backup in Recovery.'}),
      ...(s.missingRowEvidence?[node('strong',{text:s.missingRowEvidence+' rows lack detailed evidence.'})]:[]),
      ...(retry&&first!==retry?[action(retry)]:[]),
      ...(first?[node('h4',{text:'Needs attention'}),card(first,true)]:[]),
      ...(groups.size?[node('label',{},'Captured stack ',stack)]:[]),
      node('div',{class:'buttons'},node('button',{text:'All tabs',click:()=>{onlyReview=false;filter();}}),
        node('button',{text:'Needs attention ('+pending.length+')',click:()=>{onlyReview=true;filter();}})),list);
    page(occurrences);
    target.hidden=false;
    $('importSummaryButton').textContent='Refresh import summary';
  });

  function showReadingBatch(job) {
    batchJob=job;
    const counts=job?.returnedStates;
    const responses=counts?
      counts.linked+' linked, '+counts.tentative+(job.savedWorkRevision===1?' saved without a confirmed link, ':' private, ')+
      counts.review+' awaiting a match decision, '+(counts.queued+counts.deferred)+' remaining'+
      (counts.deferred?' ('+counts.deferred+' deferred)':''):'';
    $('readingBatchStart').textContent=job&&!job.saved&&!job.finished?'Resume reading sync':'Sync reading library';
    $('readingBatchStart').disabled=Boolean(job?.archiveId&&!job.saved&&!job.finished);
    $('readingBatchChoices').hidden=!reviewParts(job).length;
    $('readingBatchStatus').textContent=job?.scan ?
      (job.scan.phase==='conversion'?'Checking MangaK links and metadata for ':'Scanning ')+job.scan.completed+' of '+job.scan.total+' series.' :
      job?.finished?'No converted rows were ready to sync. Your captures are still in the local library.' :
      job?(job.saved?'Saved. ':'Syncing. ')+(responses||'Waiting for the Website to confirm the staged batch.'):'';
    if (job?.scan&&responses) $('readingBatchStatus').textContent+=' Website returned '+responses+'.';
    if (job?.verifiedCaptures) $('readingBatchStatus').textContent+=' '+job.verifiedCaptures+
      ' reading '+(job.verifiedCaptures===1?'capture':'captures')+' verified.';
    const evidence=job?.evidence;
    if (evidence && Object.keys(evidence).length) {
      const labels={captured:'captured','cache-reused':'reused from recent captures','permission-needed':'need reader permission',budget:'deferred to another sync',
        blocked:'blocked','not-checked-after-block':'unchecked after host block','http-error':'unavailable','network-error':'network errors','metadata-unavailable':'missing metadata',
        'identity-mismatch':'wrong series response','too-large':'response too large',busy:'already being checked'};
      $('readingBatchStatus').textContent+=' Series metadata: '+Object.entries(evidence)
        .map(([reason,count])=>count+' '+(labels[reason]??reason)).join(', ')+'.';
    }
    if (job?.omitted) $('readingBatchStatus').textContent+=' '+job.omitted+' entries without an eligible capture stayed local.';
    if (job?.migration) {
      const {converted,alreadyCurrent,canonicalCollisions,heldCollisions,resumeChoices,failures}=job.migration;
      const failed=Object.values(failures).reduce((total,count)=>total+count,0);
      $('readingBatchStatus').textContent+=' MangaK links: '+converted+' converted, '+alreadyCurrent+' already on MangaK, '+
        canonicalCollisions+' overlapping sources, '+(resumeChoices??heldCollisions??0)+' with multiple resume choices, '+failed+' could not be converted.';
    }
    if (job?.retryAt) $('readingBatchStatus').textContent+=' Next attempt '+new Date(job.retryAt).toLocaleTimeString()+'.';
    if (job?.error) $('readingBatchStatus').textContent+=' '+job.error;
  }

  async function pumpReadingBatch(owner) {
    if (!owner || owner!==batchOwner) return;
    const job=await message('reading-batch-next',{owner});
    if (owner!==batchOwner) return;
    showReadingBatch(job);
    if (job && !job.saved && !job.finished && !job.error) {
      const delay=Math.min(2147483647,Math.max(150,(Date.parse(job.retryAt)||0)-Date.now()));
      batchTimer=setTimeout(()=>void pumpReadingBatch(owner).catch(error=>status(error.message,true)),delay);
    }
  }

  onClick('readingBatchStart',async ()=>{
    clearTimeout(batchTimer);
    const owner=batchOwner;
    const migrateMangaK=$('readingBatchMigration').checked;
    if (migrateMangaK && !await chrome.permissions.request({origins:['https://mangak.io/*'],permissions:['webRequest']})) {
      throw new Error('MangaK access was declined. The original links are still in your local library.');
    }
    const job=await message('reading-batch-start',{allowProviders:$('readingBatchProviders').checked,migrateMangaK,owner});
    if (!owner || owner!==batchOwner) return;
    showReadingBatch(job);
    await pumpReadingBatch(owner);
  });
  function reviewParts(job) {
    return [...(job?.completedParts??[]),...(job?.deferredParts??[]),...(job?.receipt?[job.receipt]:[])]
      .filter(part=>part.counts?.review);
  }

  async function showBatchReview(target=$('readingBatchReview')) {
    const owner=batchOwner, job=batchJob;
    const token={};
    reviewRenders.set(target,token);
    const stale=()=>owner!==batchOwner||reviewRenders.get(target)!==token;
    const choices=[];
    const parts=reviewParts(job);
    for (const part of parts) {
      let offset=0;
      do {
        const page=await message('reading-batch-page',{offset,owner,batchId:part.batchId});
        if (stale() || page.batchId!==part.batchId) return;
        choices.push(...page.outcomes.filter(row=>row.state==='review'&&row.choices?.length)
          .map(row=>({...row,batchId:part.batchId})));
        offset=page.nextOffset;
      } while (offset!==undefined);
    }
    const review=(row,choiceId)=>async()=>{
      if (stale()) return;
      const revisions=readingChoiceRevisions(row);
      const job=await message('reading-batch-review',{batchId:row.batchId,sourceKey:row.sourceKey,choiceId,owner,revisions});
      if (owner!==batchOwner) return;
      showReadingBatch(job);
      resetSummary();
      await showBatchReview(target);
      if (row.saved) status(job.selectionVerified?'Edition saved and verified.':
        'The Website has not confirmed this edition yet. Refresh the import to check it.',!job.selectionVerified);
    };
    const approve=async requests=>{
      const result=await message('reading-batch-approve',{owner,requests});
      if (owner!==batchOwner) return;
      showReadingBatch(result.job);
      resetSummary();
      await showBatchReview(target);
      return result;
    };
    const rows=[];
    for (const row of choices) {
      const original=await message('reading-batch-source',{batchId:row.batchId,sourceKey:row.sourceKey,owner});
      if (stale()) return;
      rows.push({row,original});
    }
    await showEditionReview({target,rows,owner,review,approve,stale});
  }
  onClick('readingBatchChoices',()=>showBatchReview());
  function showLink(pending,account,result) {
    $('connect').hidden = Boolean(account || pending);
    $('disconnect').hidden = !account;
    $('managePrivateReading').hidden = !account;
    $('sync').disabled = !account;
    $('guestSignIn').hidden = Boolean(account);
    $('guestSignIn').textContent = pending ? 'Finish sign-in on the Website. You can check its status in Settings.' :
      'Sign in to see your OmniList account library. Find local collections under Import reading tabs → Reader rules and sync options.';
    $('devicePrompt').hidden = !pending;
    $('deviceManual').hidden = !pending?.userCode;
    $('deviceCode').textContent = pending?.userCode ?? '';
    if (pending?.userCode) $('deviceManual').open = true;
    $('deviceWaiting').textContent = pending?.handoff ? 'Waiting for you to review and allow access on the OmniList website.' :
      'This website version needs a manual sign-in code. Enter it on the website, then review and allow access.';
    const resultText = {
      connected:result?.libraryReady ? 'Connected. Your account library is ready.' : 'Connected. Open Account library to retry the refresh.',
      access_denied:'Website sign-in was denied. Select Sign in to OmniList to try again.',
      expired_token:'The sign-in request expired. Select Sign in to OmniList to try again.',
      invalid_grant:'This sign-in request is no longer valid. Select Sign in to OmniList to try again.',
      canceled:'Website sign-in canceled.',
      error:'Could not finish website sign-in. Select Sign in to OmniList to try again.',
    }[result?.state] ?? '';
    $('deviceResult').textContent = resultText;
    $('deviceResult').hidden = !resultText || Boolean(pending) || result?.state === 'connected' && !account;
  }
  onClick('deviceCheck', async () => { await message('device-poll'); await refresh(); });
  onClick('deviceVerification', () => message('device-open'));
  chrome.runtime.onMessage.addListener((event,sender) => {
    if (sender.id !== chrome.runtime.id || event?.type !== 'device-link-changed') return;
    void refresh().catch(error => status(error.message,true));
  });

  async function refresh() {
    const version = ++refreshVersion;
    const config = await get('settings', 'preferences');
    const {account,pending,result,support} = await message('linked-status');
    if (version !== refreshVersion) return;
    const owner = account ? accountKey(account) : null;
    if (scan && scanOwner !== owner) clearSourceScan();
    if (editingRule?.owner && editingRule.owner !== owner) endSourceEdit();
    const queue = owner ? (await all('outbox')).filter(job => job.accountKey === owner) : [];
    const visibleRules = privateRulesForAccount(config,owner);
    const privateOrigins = new Set((config?.rules ?? []).filter(rule => rule.owner).map(rule => rule.origin).filter(Boolean));
    const enabled = (await grantedReaderOrigins(config)).filter(origin => !privateOrigins.has(origin) || visibleRules.some(rule => rule.origin === origin));
    const feeds=[...(await feedState(owner)).values()].filter(row=>row.enabled);
    if (version !== refreshVersion) return;
    $('releaseCount').textContent=feeds.length?feeds.length+' approved feeds · '+feeds.filter(row=>row.state?.changed).length+' awaiting acknowledgment':'Automatic checks off';
    $('stopFeedChecks').hidden=!feeds.length;
    $('clickMode').value = config?.clickMode ?? 'single';
    $('reuseTab').checked = config?.reuseTab !== false;
    $('sourceIcons').checked = Boolean(config?.sourceIcons);
    $('protectLabels').value = Array.isArray(config?.keepOpen?.labels) ? config.keepOpen.labels.join('\n') : '';
    $('protectUrls').value = Array.isArray(config?.keepOpen?.urls) ? config.keepOpen.urls.join('\n') : '';
    showLink(pending,account,result);
    if (batchOwner!==owner) {
      clearTimeout(batchTimer);
      batchOwner=owner;
      batchConsentOwner=null;
      $('readingBatchReview').replaceChildren();
      showReadingBatch(null);
      showManifest(null,owner);
    }
    $('readingBatch').hidden=!owner;
    if (owner) {
      const job=await message('reading-batch-status',{owner});
      if (version!==refreshVersion || batchOwner!==owner) return;
      if (batchConsentOwner!==owner) {
        $('readingBatchProviders').checked=job?.allowProviders===true;
        batchConsentOwner=owner;
      }
      showReadingBatch(job);
      await refreshManifest(owner);
    }

    const checkpoint=owner&&await get('settings','sync|'+owner);
    if (version!==refreshVersion) return;
    const location=PERSONAL_ORIGIN?'This PC':new URL(WEBSITE_ORIGIN).protocol==='https:'?'Hosted':'Local test';
    const destination=location+' · '+WEBSITE_ORIGIN;
    const identifier=account&&(account.name||'OmniList account')+' · '+account.userId.slice(-6);
    const sync=checkpoint?.rebuilding?'Refresh unfinished':checkpoint?.lastCompleteAt?
      'Last sync '+new Date(checkpoint.lastCompleteAt).toLocaleString():'No completed sync yet';
    $('libraryTarget').textContent=[location,account?identifier:new URL(WEBSITE_ORIGIN).host,
      account&&queue.length?queue.length+' queued':'',support?.unavailable?'Offline':support?.missing?.length?'Limited support':''].filter(Boolean).join(' · ');
    $('libraryTarget').title=destination+' · '+(account?sync:'Sign in or check Website support');
    $('websiteTarget').textContent=destination+(PERSONAL_ORIGIN?' · This account is separate from the hosted library.':'');
    $('accountStatus').textContent = (account ? (support?.unavailable?'Offline · Linked as ':'Connected as ') + identifier+' · '+sync : 'Offline account mode') + ' · ' + queue.length + ' queued or in conflict';
    if (support) {
      $('websiteSupport').textContent=support.unavailable||(support.missing.length?'Unavailable features · '+support.missing.join(', ')+'. Keep affected tabs open.':
        'Website supports device linking, private interests, game enrollment and reading recovery.');
      $('websiteSupport').toggleAttribute('data-error',Boolean(support.unavailable||support.missing.length));
    }
    $('backupPrivateReading').hidden = !account;
    $('savedReadingSources').replaceChildren(...visibleRules.map(rule =>
      node('div',{class:'buttons'},node('span',{text:(rule.source || rule.host) + ' · ' + (rule.origin ?? rule.host)}),
        node('button',{text:'Scan open tabs',click:() => scanSource(rule)}),
        node('button',{text:'Edit source',click:() => editSource(rule)}),
        node('button',{text:'Delete source',click:() => deleteSource(rule)}))));
    $('scanSavedReaders').hidden = !visibleRules.length;
    $('enabledRules').replaceChildren(...enabled.map(origin =>
      node('div', {class: 'buttons'}, node('span', {text: origin}), node('button', {text:'Disable tracking', click: async () => {
        await setPreference(current => disableTracking(current,[origin]));
        await message('reader-refresh');
        await refresh();
        status('Tracking disabled. Manual reading imports are still available.');
      }}))));
  }

  onClick('libraryTarget',openAccount);
  onClick('checkWebsite',async()=>{
    $('websiteSupport').textContent='Checking the Website…';
    try {
      if (!await chrome.permissions.request({origins:[websitePermissionPattern(WEBSITE_ORIGIN)]})) {
        throw new Error('Grant access to the selected Website and retry.');
      }
      await message('website-check');
      await refresh();
    } catch (error) {
      $('websiteSupport').textContent=error.message;
      $('websiteSupport').toggleAttribute('data-error',true);
    }
  });
  onClick('stopFeedChecks',async()=>{
    await message('release-feed',{owner:batchOwner??null,action:'stop'});
    await refresh();
  });
  onClick('saveProtection', async () => {
    await message('cleanup-protection-save', {rules:{
      labels:$('protectLabels').value.split(/\r?\n/).filter(line => line.trim()),
      urls:$('protectUrls').value.split(/\r?\n/).filter(line => line.trim()),
    }});
    status('Keep-open rules saved.');
  });

  for (const id of ['clickMode','reuseTab','sourceIcons']) $(id).addEventListener('change', action(async event => {
    await setPreference({[id]: id === 'clickMode' ? event.target.value : event.target.checked});
    await onChanged();
  }));
  onClick('saveRule', async () => {
    const value = id => $(id).value.trim();
    const url = advancedReaderUrl(value('ruleHost'));
    const host = hostName(url.host);
    const pattern = value('rulePath');
    const old = editingRule;
    if (old && !pattern) throw new Error('Keep a path pattern for this private source.');
    const rule = pattern ? normalizeRule({host:old?.host ?? host, origin:old ? old.origin : url.origin, path:pattern, source:value('ruleSource'), titleSelector:value('ruleTitle'),
      chapterSelector:value('ruleChapter'), endSelector:value('ruleEnd'), trackPosition:$('trackPosition').checked}) : null;
    if (!rule && !isOfficialReader(url.origin)) throw new Error('Enter a path pattern for this host, or use the sample URL setup.');
    if (old?.alias && rule && $('keepOlderMatch').checked) {
      if (old.path !== rule.path) throw new Error('Clear the older-URL match when changing the pattern. You can confirm a new match from sample URLs.');
      rule.alias = old.alias;
    }
    const track = $('advancedTrack').checked;
    if (!track && !rule) throw new Error('Use the official scan for local review, or enable future tracking.');
    await saveSource(url.origin,rule,track,old);
    if (old) endSourceEdit();
    await scanSource(rule,rule ? undefined : url.origin);
    await refresh();
    status(track ? 'Tracking enabled on the next page load.' : 'Reader rule saved for URL matching.');
  });
  onClick('connect', async () => {
    status('');
    if (!await chrome.permissions.request({origins: [websitePermissionPattern(WEBSITE_ORIGIN)]})) throw new Error('Website host permission was declined. Select Sign in to OmniList to retry.');
    await openAccount();
    status('Opening the OmniList website…');
    try {
      const {opened} = await message('device-start');
      status(opened ? '' : 'The website could not open. Select Open website again to retry.',!opened);
    } finally { await refresh(); }
  });
  onClick('deviceCancel', async () => {
    await message('device-cancel');
    await refresh();
  });
  onClick('disconnect', async () => {
    try { await message('device-disconnect'); }
    finally { await refresh(); }
  });
  onClick('managePrivateReading', () => message('private-reading-manage'));
  onClick('sync', async () => {
    const statuses = await message('sync-progress');
    await refresh();
    status(statuses.length ? 'Sync batch · ' + statuses.join(', ') : 'No eligible sync items are due.');
  });
  const key = async () => {
    const {account} = await message('linked-status');
    return account ? accountKey(account) : null;
  };
  onClick('backup', async () => download(await backupLibrary(await key()), 'omnilist-library.omnilist.json'));
  onClick('backupPrivateReading', async () => download(await message('private-reading-backup'),'omnilist-private-reading.omnilist.json'));
  async function exportGames(mixed) {
    const owner = await key();
    const entries = (await all('entries')).filter(entry => visibleToAccount(entry,owner));
    await download(gameDiscoveries(entries,{mixed}),mixed ? 'omnilist-mixed-discovery-v1.omnilist.json' : 'omnilist-game-discoveries.omnilist.json');
  }
  onClick('games', () => exportGames(false));
  onClick('gamesMixed', () => exportGames(true));
  onClick('receipts', async () => download({format:'omnilist.browser-receipts', version:1,
    records:await libraryReceipts(await key())}, 'omnilist-receipts.omnilist.json'));
  let pendingBackup;
  const restore=(backup,owner,preview)=>isPrivateReadingBackup(backup)?
    message('private-reading-restore',{backup,preview}):restoreLibrary(backup,owner,{preview});
  onClick('cancelBackup',()=>$('backupPreview').close());
  $('backupPreview').addEventListener('close',()=>{pendingBackup=undefined;});
  onFile('backupFile', async backup => {
    const owner=await key(), result=await restore(backup,owner,true);
    pendingBackup={backup,owner};
    $('backupSummary').textContent=result.added+' new records · '+result.conflicts.length+
      ' different records will be kept unchanged. No pages will open.';
    $('applyBackup').disabled=!result.added;
    $('backupPreview').showModal();
  });
  onClick('applyBackup',async()=>{
    if (!pendingBackup||!$('backupPreview').open) return;
    const {backup,owner}=pendingBackup;
    $('backupPreview').close();
    if (owner!==await key()) throw new Error('The account changed. Preview this backup again.');
    const result=await restore(backup,owner,false);
    status(result.added + ' records added · ' + result.conflicts.length + ' existing records differ.');
    await onChanged();
    await refresh();
  });
  return refresh;
}
