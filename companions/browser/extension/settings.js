import {all, get, transaction} from './core/db.js';
import {accountKey} from './core/account.js';
import {websitePermissionPattern} from './core/device-link.js';
import {WEBSITE_ORIGIN} from './core/website.js';
import {privateRulesForAccount,visibleToAccount} from './core/account-scope.js';
import {hostName, isOfficialReader, normalizeRule} from './core/adapters.js';
import {advancedReaderUrl, grantedReaderOrigins, readerPattern, readerOrigins} from './core/reader-access.js';
import {matchOlderSample, samplePath, sampleRule} from './core/reading-sample.js';
import {applySourceScan, planSourceScan} from './core/library.js';
import {backupLibrary, gameDiscoveries, isPrivateReadingBackup, restoreLibrary} from './core/transfer.js';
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

export function setupSettings(onChanged,openAccount) {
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
      throw new Error('Reading host permission was declined. You can save the sample for manual imports with tracking unchecked.');
    }
    await setPreference(config => ({
      ...(rule && {rules:[...(config?.rules ?? []).filter(item => (item.owner ?? null) !== (owner ?? null) ||
        ruleKey(item) !== ruleKey(rule) && (!previous || ruleKey(item) !== ruleKey(previous))),rule]}),
      ...(track && {trackOrigins:[...new Set([...(config?.trackOrigins ?? []),origin])],
        excludedTrackOrigins:(config?.excludedTrackOrigins ?? []).filter(value => value !== origin)}),
      ...(!track && previous && disableTracking(config,previous.origin ? [origin] :
        readerOrigins({trackHosts:[previous.host]}).filter(value => !(config?.rules ?? []).some(item => item.origin === value)))),
    }));
    if (track || previous) await message('reader-refresh');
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
    status(track ? 'Reading rule saved. Tracking applies on future page loads.' : 'Reading rule saved locally for future imports.');
  });
  let batchOwner, batchConsentOwner, batchJob, batchTimer;
  function showReadingBatch(job) {
    batchJob=job;
    const receipt=job?.receipt, counts=receipt?.counts;
    $('readingBatchStart').textContent=job&&!job.saved&&!job.finished?'Resume reading sync':'Sync reading library';
    $('readingBatchChoices').hidden=!counts?.review;
    $('readingBatchStatus').textContent=job?.scan ?
      (job.scan.phase==='conversion'?'Checking MangaK links and metadata for ':'Scanning ')+job.scan.completed+' of '+job.scan.total+' series.' :
      job?.finished?'No converted rows were ready to sync. Your captures are still in the local library.' :
      job?(job.saved?'Saved. ':'Syncing. ')+(counts?
        counts.linked+' linked, '+counts.tentative+' private, '+counts.review+' in review, '+receipt.remaining+' remaining'+
        (counts.deferred?' ('+counts.deferred+' deferred)':''):'Waiting for the Website to confirm the staged batch.'):'';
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
      const {converted,alreadyCurrent,canonicalCollisions,heldCollisions,failures}=job.migration;
      const failed=Object.values(failures).reduce((total,count)=>total+count,0);
      $('readingBatchStatus').textContent+=' MangaK links: '+converted+' converted, '+alreadyCurrent+' already on MangaK, '+
        canonicalCollisions+' overlapping sources, '+heldCollisions+' held for different resumes or progress, '+failed+' could not be converted.';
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
  async function showBatchReview() {
    const owner=batchOwner, id=batchJob?.batchId;
    let offset=0;
    const choices=[];
    do {
      const page=await message('reading-batch-page',{offset,owner});
      if (owner!==batchOwner || id!==batchJob?.batchId || page.batchId!==id) return;
      choices.push(...page.outcomes.filter(row=>row.state==='review'&&row.choices?.length));
      offset=page.nextOffset;
    } while (offset!==undefined);
    const review=(sourceKey,choiceId)=>async()=>{
      const job=await message('reading-batch-review',{batchId:id,sourceKey,choiceId,owner});
      if (owner!==batchOwner || id!==batchJob?.batchId) return;
      showReadingBatch(job);
      await showBatchReview();
    };
    const cards=[];
    for (const row of choices) {
      const original=await message('reading-batch-source',{batchId:id,sourceKey:row.sourceKey,owner});
      if (owner!==batchOwner || id!==batchJob?.batchId) return;
      cards.push(node('section',{},node('h4',{text:original.title+(original.chapter?' | Chapter '+original.chapter:'')}),
      ...row.choices.map(choice=>node('div',{},
        node('button',{text:'Link '+choice.title+' ('+choice.medium+')',click:review(row.sourceKey,choice.choiceId)}),
        node('p',{text:[choice.provider,...(choice.creators??[]).map(credit=>credit.name),choice.synopsis].filter(Boolean).join(' | ')}))),
      node('button',{text:'Keep private',click:review(row.sourceKey,'keep-private')})));
    }
    $('readingBatchReview').replaceChildren(...(cards.length?cards:[node('p',{text:'No selectable editions. These captures remain private.'})]));
  }
  onClick('readingBatchChoices',showBatchReview);
  function showLink(pending,account,result) {
    $('connect').hidden = Boolean(account || pending);
    $('disconnect').hidden = !account;
    $('managePrivateReading').hidden = !account;
    $('sync').disabled = !account;
    $('guestSignIn').hidden = Boolean(account);
    $('guestSignIn').textContent = pending ? 'Finish sign-in on the Website. You can check its status in Settings.' :
      'Sign in to see your OmniList account library. Your local reading library and archives stay available here.';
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
    const {account,pending,result} = await message('linked-status');
    if (version !== refreshVersion) return;
    const owner = account ? accountKey(account) : null;
    if (scan && scanOwner !== owner) clearSourceScan();
    if (editingRule?.owner && editingRule.owner !== owner) endSourceEdit();
    const queue = owner ? (await all('outbox')).filter(job => job.accountKey === owner) : [];
    const visibleRules = privateRulesForAccount(config,owner);
    const privateOrigins = new Set((config?.rules ?? []).filter(rule => rule.owner).map(rule => rule.origin).filter(Boolean));
    const enabled = (await grantedReaderOrigins(config)).filter(origin => !privateOrigins.has(origin) || visibleRules.some(rule => rule.origin === origin));
    if (version !== refreshVersion) return;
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
    }
    $('readingBatch').hidden=!owner;
    if (owner) {
      const job=await message('reading-batch-status');
      if (version!==refreshVersion || batchOwner!==owner) return;
      if (batchConsentOwner!==owner) {
        $('readingBatchProviders').checked=job?.allowProviders===true;
        batchConsentOwner=owner;
      }
      showReadingBatch(job);
    }

    $('accountStatus').textContent = (account ? 'Connected as ' + account.name : 'Offline account mode') + ' · ' + queue.length + ' queued or in conflict';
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
    status(track ? 'Tracking enabled on the next page load.' : 'Private source saved for manual review.');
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
  onClick('receipts', async () => download({format:'omnilist.browser-receipts', version:1, records:await all('receipts')}, 'omnilist-receipts.omnilist.json'));
  onFile('backupFile', async backup => {
    const result = isPrivateReadingBackup(backup) ? await message('private-reading-restore',{backup}) : await restoreLibrary(backup);
    status(result.added + ' records added · ' + result.conflicts.length + ' existing records differ.');
    await onChanged();
    await refresh();
  });
  return refresh;
}
