import {pendingReadingLink,readingLinkCache,safeReaderUrl} from './core/reading-links.js';
import {$,action,currentOwnerKey,dateLabel,message,onClick,option,status} from './ui.js';

const localTime=value=>{
  if (!value) return '';
  const date=new Date(value);
  return new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,19);
};

export function setupReadingLinks(reload) {
  const dialog=$('manualDialog');
  let owner,rows=[],original,openPages=[];
  function choose(row) {
    original=row;
    $('manualChoice').value=row?.id??'';
    $('manualTitle').value=row?.title??'';
    $('manualUrl').value=row?.url??'';
    $('manualChapter').value=row?.chapter??'';
    $('manualReadAt').value=localTime(row?.readAt);
    $('manualTags').value=row?.tags?.join(', ')??'';
    $('manualAuthor').value=row?.author??'';
    $('manualDescription').value=row?.description??'';
  }
  async function refreshOptions(expected) {
    const [cache,pending]=await Promise.all([readingLinkCache(expected),pendingReadingLink(expected)]);
    if (owner!==expected) return;
    rows=cache?.rows??[];
    $('manualChoice').replaceChildren(option('','Add a position'),...rows.map(row=>
      option(row.id,[row.title,row.chapter,'·',safeReaderUrl(row.url)?.hostname].filter(Boolean).join(' '))));
    $('manualSummary').textContent=cache?rows.length+' positions · Last checked '+dateLabel(cache.checkedAt):
      'Refresh to find private links saved on another device.';
    $('retryManual').hidden=!pending;
  }
  async function open(entry) {
    const expected=await currentOwnerKey();
    if (!expected||entry&&entry.account?.key!==expected) throw new Error('Sign in to the correct account for private reading links.');
    owner=expected;
    await refreshOptions(expected);
    if (owner!==expected||expected!==await currentOwnerKey()) return;
    choose(entry?.manual);
    dialog.querySelector('.local-status')?.remove();
    dialog.showModal();
  }
  onClick('manualReader',()=>open());
  onClick('closeManual',()=>dialog.close());
  dialog.addEventListener('close',()=>{
    owner=null;
    rows=[];
    openPages=[];
    choose();
    $('manualChoice').replaceChildren();
    $('manualTabs').replaceChildren();
    $('manualTabs').hidden=true;
    dialog.querySelector('details').open=false;
  });
  $('manualChoice').addEventListener('change',()=>choose(rows.find(row=>row.id===$('manualChoice').value)));
  onClick('manualNow',()=>{$('manualReadAt').value=localTime(Date.now());});
  onClick('manualInspect',async()=>{
    const expected=owner,archive=await message('inspect');
    if (owner!==expected) return;
    openPages=archive.tabs.filter(tab=>!tab.pendingUrl&&safeReaderUrl(tab.url));
    $('manualTabs').replaceChildren(option('','Choose an exact page'),...openPages.map(tab=>
      option(tab.id,(tab.title||'Untitled')+' · '+tab.url)));
    $('manualTabs').hidden=false;
    if (!openPages.length) status('No eligible HTTP or HTTPS reader tabs found.');
  });
  $('manualTabs').addEventListener('change',action(()=>{
    const tab=openPages.find(tab=>tab.id===$('manualTabs').value);
    if (!tab) return;
    choose(rows.find(row=>row.url===tab.url));
    $('manualUrl').value=tab.url;
    if (!$('manualTitle').value) $('manualTitle').value=(tab.title??'').slice(0,240);
  }));
  onClick('refreshManual',async()=>{
    const expected=owner,selected=original?.id;
    await message('reading-links-refresh',{owner:expected});
    if (owner!==expected) return;
    await Promise.all([refreshOptions(expected),reload()]);
    if (owner===expected) choose(rows.find(row=>row.id===selected));
  });
  async function save(retry) {
    const expected=owner, url=$('manualUrl').value.trim(),time=$('manualReadAt').value;
    const input=retry?undefined:{title:$('manualTitle').value.trim(),url,chapter:$('manualChapter').value.trim(),
      author:$('manualAuthor').value.trim(),description:$('manualDescription').value.trim(),
      tags:$('manualTags').value.split(',').map(tag=>tag.trim()).filter(Boolean),
      ...(time&&{readAt:original?.readAt&&localTime(original.readAt)===time?original.readAt:new Date(time).toISOString()}),
      ...(original?.url===url&&{baseRevision:original.revision})};
    try {
      const result=await message('reading-links-save',{owner:expected,input});
      if (owner!==expected) return;
      dialog.close();
      await reload();
      status('Private link verified on your account. '+result.count+' saved positions.');
    } catch (error) {
      if (expected===owner) $('retryManual').hidden=!await pendingReadingLink(expected);
      throw error;
    }
  }
  onClick('saveManual',()=>save(false));
  onClick('retryManual',()=>save(true));
  return open;
}
