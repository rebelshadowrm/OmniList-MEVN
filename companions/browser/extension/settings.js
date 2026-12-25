import {all, get, transaction} from './core/db.js';
import {accountKey} from './core/account.js';
import {websitePermissionPattern} from './core/device-link.js';
import {WEBSITE_ORIGIN} from './core/website.js';
import {visibleToAccount} from './core/account-scope.js';
import {hostName, normalizeRule} from './core/adapters.js';
import {previewBuddyUrl, samplePath, sampleRule} from './core/reading-sample.js';
import {backupLibrary, gameDiscoveries, restoreLibrary} from './core/transfer.js';
import {$, action, download, message, node, onClick, onFile, option, status} from './ui.js';

export function setPreference(changes) {
  return transaction(['settings'], 'readwrite', async store => {
    const table = store('settings');
    const current = await table.get('preferences');
    const preferences = {...current, ...changes, id: 'preferences'};
    await table.put(preferences);
    return preferences;
  });
}

export function setupSettings(onChanged,openAccount) {
  let sample, selectedRule;
  function updateSample() {
    selectedRule = null;
    try {
      const series = $('readingSeries').value;
      const chapter = $('readingChapter').value;
      if (!series || !chapter) throw new Error('Choose a series segment and a chapter segment.');
      const {rule,result} = sampleRule(sample,Number(series),Number(chapter));
      selectedRule = rule;
      $('readingSampleResult').textContent = result.title + ' · Chapter ' + result.chapter + ' · ' + rule.host;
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
  onClick('previewReadingSource',() => {
    sample = samplePath($('readingSample').value);
    for (const id of ['readingSeries','readingChapter']) {
      $(id).replaceChildren(option('','Choose segment'),...sample.parts.map((part,index) => option(index,part)));
      $(id).onchange = updateSample;
    }
    const chapter = sample.parts.length - 1;
    const series = sample.parts.findIndex((part,index) => index + 1 < chapter && /^(series|manga|comic|read|novel)$/i.test(part)) + 1;
    if (series) $('readingSeries').value = String(series);
    if (/^(?:(?:chapter|ch|episode)[-_])?\d/i.test(sample.parts[chapter])) $('readingChapter').value = String(chapter);
    $('readingSegments').hidden = false;
    updateSample();
  });
  onClick('saveReadingSource',async () => {
    const rule = selectedRule;
    if (!rule) return;
    const track = $('readingTrack').checked;
    const hostname = sample.url.hostname;
    if (track && !await chrome.permissions.request({origins:['*://' + hostname + '/*']})) throw new Error('Reading host permission was declined.');
    const config = await get('settings','preferences');
    await setPreference({rules:[...(config?.rules ?? []).filter(item => item.host !== rule.host),rule],
      ...(track && {trackHosts:[...new Set([...(config?.trackHosts ?? []),hostName(hostname)])]})});
    if (track) await message('reader-refresh');
    status(track ? 'Reading rule saved. Tracking applies on future page loads.' : 'Reading rule saved locally for future imports.');
  });
  onClick('previewBuddy',() => {
    const result = $('buddyResult');
    result.textContent = '';
    result.textContent = previewBuddyUrl($('buddyUrl').value) + ' · URL preview only. Availability is unverified.';
  });
  $('buddyUrl').addEventListener('input',() => { $('buddyResult').textContent = ''; });
  let pollTimer, checking = false;
  async function checkApproval() {
    if (checking) return;
    checking = true;
    try {
      const result = await message('device-poll');
      if (result.state === 'pending' && result.pending) return showLink(result.pending,null);
      await refresh();
      if (result.state !== 'idle') status(result.state === 'connected' ?
        (result.libraryReady ? 'Website account linked. Your account library is ready.' : 'Website account linked. Open Account library to retry refresh.') :
        result.state === 'access_denied' ? 'The website declined this sign-in.' : 'This sign-in code has expired.');
    } finally { checking = false; }
  }
  function showLink(pending,account) {
    clearTimeout(pollTimer);
    $('connect').hidden = Boolean(account || pending);
    $('disconnect').hidden = !account;
    $('sync').disabled = !account;
    $('devicePrompt').hidden = !pending;
    $('deviceCode').textContent = pending?.userCode ?? '';
    if (!pending) {
      $('deviceVerification').removeAttribute('href');
      return;
    }
    $('deviceVerification').href = pending.verificationUri;
    pollTimer = setTimeout(() => {
      void checkApproval().catch(reportApprovalError);
    },Math.max(0,Math.min(pending.nextAt,pending.expiresAt) - Date.now())+40);
  }
  async function reportApprovalError(error) {
    await refresh();
    status(error.message,true);
  }
  onClick('deviceCheck', checkApproval);
  window.addEventListener('focus', () => {
    if (!$('devicePrompt').hidden) void checkApproval().catch(reportApprovalError);
  });

  async function refresh() {
    const config = await get('settings', 'preferences');
    const {account,pending} = await message('linked-status');
    const queue = account ? (await all('outbox')).filter(job => job.accountKey === accountKey(account)) : [];
    $('clickMode').value = config?.clickMode ?? 'single';
    $('reuseTab').checked = config?.reuseTab !== false;
    $('sourceIcons').checked = Boolean(config?.sourceIcons);
    $('protectLabels').value = Array.isArray(config?.keepOpen?.labels) ? config.keepOpen.labels.join('\n') : '';
    $('protectUrls').value = Array.isArray(config?.keepOpen?.urls) ? config.keepOpen.urls.join('\n') : '';
    showLink(pending,account);
    $('accountStatus').textContent = (account ? 'Connected as ' + account.name : 'Offline account mode') + ' · ' + queue.length + ' queued or in conflict';
    $('enabledRules').replaceChildren(...(config?.trackHosts ?? []).map(host =>
      node('div', {class: 'buttons'}, node('span', {text: host}), node('button', {text:'Disable tracking', click: async () => {
        const current = await get('settings', 'preferences');
        await setPreference({trackHosts: current.trackHosts.filter(value => value !== host)});
        await message('reader-refresh');
        await refresh();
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
    const host = hostName(value('ruleHost'));
    const pattern = value('rulePath');
    const rule = pattern ? normalizeRule({host, path: pattern, source: value('ruleSource'), titleSelector:value('ruleTitle'),
      chapterSelector:value('ruleChapter'), endSelector:value('ruleEnd'), trackPosition:$('trackPosition').checked}) : null;
    if (!rule && !['mangabuddy.com','mangak.io','asuracomic.net'].includes(host)) throw new Error('Enter a path pattern for this host.');
    const hostname = new URL('https://' + host).hostname;
    const origins = ['*://' + hostname + '/*'];
    if (/^[a-z].*\.[a-z]+$/.test(hostname)) origins.push('*://www.' + hostname + '/*');
    if (!await chrome.permissions.request({origins})) throw new Error('Host permission was declined.');
    const config = await get('settings', 'preferences');
    const rules = (config?.rules ?? []).filter(existing => existing.host !== host);
    if (rule) rules.push(rule);
    await setPreference({rules, trackHosts: [...new Set([...(config?.trackHosts ?? []), hostname])]});
    await message('reader-refresh');
    await refresh();
    status('Tracking enabled on the next page load.');
  });
  onClick('connect', async () => {
    status('');
    if (!await chrome.permissions.request({origins: [websitePermissionPattern(WEBSITE_ORIGIN)]})) throw new Error('Website host permission was declined. Select Sign in to OmniList to retry.');
    await openAccount();
    const pending = await message('device-start');
    showLink(pending,null);
    status('Open the website and enter the displayed code.');
  });
  onClick('deviceCancel', async () => {
    await message('device-cancel');
    await refresh();
    status('Website sign-in canceled.');
  });
  onClick('disconnect', async () => {
    try { await message('device-disconnect'); }
    finally { await refresh(); }
  });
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
  async function exportGames(mixed) {
    const owner = await key();
    const entries = (await all('entries')).filter(entry => visibleToAccount(entry,owner));
    await download(gameDiscoveries(entries,{mixed}),mixed ? 'omnilist-mixed-discovery-v1.omnilist.json' : 'omnilist-game-discoveries.omnilist.json');
  }
  onClick('games', () => exportGames(false));
  onClick('gamesMixed', () => exportGames(true));
  onClick('receipts', async () => download({format:'omnilist.browser-receipts', version:1, records:await all('receipts')}, 'omnilist-receipts.omnilist.json'));
  onFile('backupFile', async backup => {
    const result = await restoreLibrary(backup);
    status(result.added + ' records added · ' + result.conflicts.length + ' existing records differ.');
    await onChanged();
    await refresh();
  });
  return refresh;
}
