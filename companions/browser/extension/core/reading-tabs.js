import {accountKey,privateRulesForAccount} from './account-scope.js';
import {get,transaction} from './db.js';
import {inspectBrowser,cleanupPreview,closePreview} from './browser.js';
import {readReadingShelf} from './linked-reading.js';
import {parseReadingPosition,parseSeriesPage,hostedSourceIndex} from './reading-review.js';
import {saveReadingRecovery,restrictReadingArchive} from './reading-recovery.js';
import {legacyReader,mangaK,mangaKResume,chapterLabel} from './mangak-migration.js';
import {isOfficialReader} from './adapters.js';
import {webUrl} from './archive.js';

// Compare the exact saved position, never a title match or a derived resume link.
export function compareTabs(tabs,shelf,rules,pending,conversions=new Map()) {
  const index=hostedSourceIndex(shelf);
  const rows=[],counts={chapter:0,series:0,other:0,legacy:0};
  for (const tab of tabs) {
    if (tab.pendingUrl||!tab.url) continue;
    const position=parseReadingPosition(tab.url,rules);
    const page=position||parseSeriesPage(tab.url);
    const url=webUrl(tab.url);
    if (!url) continue;
    if (!page) {
      if (url.origin===mangaK||legacyReader(url.origin)||isOfficialReader(url.origin)||
          rules.some(rule=>rule.origin===url.origin||!rule.origin&&rule.host===url.hostname)) counts.other++;
      continue;
    }
    counts[position?'chapter':'series']++;
    const converted=legacyReader(url.origin);
    if (converted) counts.legacy++;
    const root=converted&&conversions.get(page.root);
    const verified=root&&mangaKResume(tab.url,root);
    const target=verified||page.value;
    const found=index.get(target);
    const row=found?.row,source=found?.source;
    const saved=source&&[source,...source.positions].some(item=>item.url===target&&
      (position?item.chapter===position.chapter:!item.chapter));
    const reason=!position?(saved?'Series page saved':'Series page') :
      converted&&!verified?'MangaK redirect not verified' :
      converted&&[tab.url,page.value].some(key=>index.has(key)&&(!index.get(key)||index.get(key).source.sourceKey!==source?.sourceKey))?'Conflicting saved links' :
      tab.pinned||tab.active?'Pinned or active tab' :
      found===null||source?.resolution==='ambiguous'?'Conflicting matches' :
      !saved?'Chapter not confirmed on your account' :
      !row.identified||!row.mediaId||source.resolution!=='identified'?'Awaiting identification' :
      pending.has(source.sourceKey)?'Pending progress edit':null;
    rows.push({tabId:tab.tabId,url:tab.url,title:row?.title||page.parsed.title,
      chapter:position&&chapterLabel(page.value,position.chapter),reason,
      ...(!reason&&{proof:{target,trackingId:row.trackingId,mediaId:row.mediaId,sourceKey:source.sourceKey,
        sourceRevision:source.sourceRevision}})});
  }
  return {counts,rows};
}

async function compare(account,tabs) {
  const owner=accountKey(account);
  const [shelf,config,pending,metadata]=await Promise.all([readReadingShelf(account),get('settings','preferences'),
    transaction(['settings'],'readonly',async store=>{
      const edits=await store('settings').prefixed('saved-reading-progress|'+owner+'|');
      const sources=await store('settings').prefixed('reading-batch|'+owner+'|source|');
      return new Set([...edits.map(edit=>edit.sourceKey),...sources.filter(s=>s.resumeChoiceNeeded).map(s=>s.binding?.sourceKey)]);
    }),transaction(['settings'],'readonly',store=>store('settings').prefixed('mangak-metadata|'+owner+'|'))]);
  const conversions=new Map(metadata.filter(m=>m.status==='resolved'&&m.evidence?.metadata?.title&&m.until>Date.now())
    .map(m=>[m.id.slice(('mangak-metadata|'+owner+'|').length),m.root]));
  return compareTabs(tabs,shelf,privateRulesForAccount(config,owner),pending,conversions);
}

export async function reviewOpenReaders(account) {
  const tabs=await chrome.tabs.query({windowType:'normal'});
  return compare(account,tabs.filter(t=>!t.incognito).map(t=>({...t,tabId:t.id})));
}

export async function closeSavedChapters(account,selection) {
  const owner=accountKey(account);
  if (!Array.isArray(selection)||!selection.length) throw Error('Select saved chapter tabs first.');
  const expected=new Map(selection.map(item=>[item.tabId,item]));
  const live=await inspectBrowser();
  const selected=live.tabs.filter(tab=>expected.get(tab.tabId)?.url===tab.url&&!tab.pendingUrl);
  if (!selected.length) throw Error('The selected tabs changed. Check open tabs again.');
  const archive=restrictReadingArchive({...live,tabs:selected},new Set(selected.map(tab=>tab.url)));
  const context={owner,evidence:async tabs=>{
    const {rows}=await compare(account,tabs);
    const evidence=new Map();
    for (const tab of tabs) {
      const proof=rows.find(row=>row.tabId===tab.tabId)?.proof;
      const prior=expected.get(tab.tabId)?.proof;
      if (proof&&prior&&Object.keys(proof).every(k=>proof[k]===prior[k])) evidence.set(tab.id,proof);
    }
    return evidence;
  }};
  await saveReadingRecovery(archive,owner);
  const preview=await cleanupPreview(archive.id,{action:'saved-reading'},context);
  if (!preview.tabs.length) return {closed:0,kept:selection.length};
  const receipt=await closePreview(preview.token,'saved-reading',context,[],preview.tabs.map(t=>t.tabId));
  const closed=receipt.tabs.filter(tab=>tab.state==='closed').length;
  return {closed,kept:selection.length-closed};
}
