import {$, action, message, node, onClick, option} from './ui.js';
import {readingView,readingViews} from './core/reading-filters.js';
import {accountKey} from './core/account-scope.js';
import {aniListUrl,webUrl} from './core/archive.js';
import {safeChapter} from './core/private-chapters.js';
import {readerPosition} from './core/reader-position.js';

const pageSize = 50;
const originalAvailability = {'exact-verified':'Independently checked original',
  'definite-missing':'Archived original · confirmed missing',inaccessible:'Archived original · check inaccessible'};
const displayedChapter = item => item.displayChapter ?? (!item.episodeId ? item.chapter : null);
const readingKinds = new Set(['MANGA','MANHWA','MANHUA','WEBCOMIC','BOOK']);
export function isReadButUnrated(row) {
  return readingKinds.has(row.kind) && !(row.rating > 0) && (
    ['completed','repeating'].includes(row.status) || row.progress > 0 ||
    safeChapter(row.chapter) && !/^0+(?:\.0+)?$/u.test(row.chapter));
}

export function capturedReadingChoices(source) {
  const choices = [];
  for (const item of source.observations) {
    const original = webUrl(item.url);
    if (original?.protocol !== 'https:' || aniListUrl(original) || original.origin !== source.origin) continue;
    const alternate = webUrl(item.alternateUrl);
    const chapter = displayedChapter(item);
    const label = chapter ? 'Captured chapter '+chapter :
      item.episodeId ? 'Captured source episode '+item.episodeId : 'Captured page without a chapter label';
    const candidate = alternate?.protocol === 'https:' && !aniListUrl(alternate) && !alternate.port && alternate.hostname !== original.hostname &&
      alternate.pathname === original.pathname && alternate.search === original.search && alternate.hash === original.hash ?
      {url:item.alternateUrl,host:alternate.hostname,
        status:item.availability === 'replacement-review' ? 'Host rewrite candidate · review required' : 'Host rewrite candidate · unchecked'} : null;
    choices.push({label,chapter,episodeId:item.episodeId,url:item.url,host:original.hostname,
      status:originalAvailability[item.availability] ?? 'Archived original · unchecked',
      usableForAccountResume:item.availability !== 'definite-missing'&&readerPosition(item.url,chapter,source),candidate});
  }
  return choices;
}

export function matchingCapturedResume(rows,chapter) {
  if (!safeChapter(chapter)) return null;
  const selected=rows.filter(source=>source.selected===true);
  if (selected.length) {
    if (selected.length!==1) return null;
    const [source]=selected;
    if ((chapter??null)!==(source.resumeChapter??null)) return null;
    const chosen=capturedReadingChoices(source).find(item=>item.url===source.resumeUrl&&
      (item.chapter??null)===(chapter??null)&&item.usableForAccountResume);
    return chosen?.url??null;
  }
  if (!safeChapter(chapter) || !rows.some(source=>source.resumeChapter===chapter &&
      capturedReadingChoices(source).some(item=>item.chapter===chapter && item.usableForAccountResume))) return null;
  const matches = new Set(rows.flatMap(capturedReadingChoices).filter(item=>item.chapter===chapter).map(item=>item.url));
  return matches.size===1 ? matches.values().next().value : null;
}
export function setupAccountLibrary() {
  $('accountReadingFilter').replaceChildren(option('','All account titles'),...readingViews.map(([id,label])=>option(id,label)));
  let data, page = 0, request = 0;
  let orderedQueue = null;
  let sourceGeneration = 0;
  const sourceViews = new Map();
  const recoveryViews = new Map();
  const sort = new Intl.Collator(undefined,{numeric:true,sensitivity:'base'});

  async function load(refresh = false) {
    const outstanding = ++request;
    try {
      const value = await message(refresh ? 'account-refresh-library' : 'account-read-library');
      if (outstanding !== request) return;
      if (owner(data) !== owner(value)) clearSources();
      const queue = orderedQueue && value.enrichmentAvailable ?
        await message('reading-enrichment-queue',{owner:owner(value)}) : null;
      if (outstanding !== request) return;
      orderedQueue = queue;
      data = value;
      render();
    } catch (error) {
      if (outstanding !== request) return;
      if (refresh) await load();
      throw error;
    }
  }

  const owner = value => value?.account ? accountKey(value.account) : null;
  const sourceKey = row => JSON.stringify([owner(data),row.privateTrackingId,row.privateSource,row.chapter,row.resumeChapter]);
  function clearSources() {
    sourceGeneration++;
    sourceViews.clear();
    recoveryViews.clear();
    orderedQueue = null;
  }

  async function loadRecovery(trackingId,accountOwner,stillCurrent) {
    const generation = sourceGeneration;
    const mediaId=data.rows.find(row=>row.exactTrackingId===trackingId)?.id;
    const result = await message('reading-inventory-read',{id:trackingId,mediaId,owner:accountOwner});
    if (generation !== sourceGeneration || !stillCurrent()) return null;
    recoveryViews.set(trackingId,result.rows);
    render();
    return result.rows;
  }

  function recoveryDetails(row, accountOwner, stillCurrent) {
    const trackingId = row.exactTrackingId;
    const saved = recoveryViews.get(trackingId);
    const detail = node('div');
    const capturedResume = saved && matchingCapturedResume(saved,row.resumeChapter);
    if (saved?.length) detail.append(node('p',{text:row.resumeChapter ?
      'Account resume chapter '+row.resumeChapter+'. Opening a capture leaves your saved progress unchanged.' :
      'No account resume chapter selected. Open a saved capture to resume from that page.'}));
    if (capturedResume) detail.append(node('p',{},
      node('a',{href:capturedResume,target:'_blank',rel:'noreferrer',text:row.resumeChapter?
        'Open captured chapter '+row.resumeChapter:'Open chosen page'}),
      ' · Archived link'));
    function historyButton(source) {
      if (!/^[a-f0-9]{64}$/u.test(source.sourceKey)) return [];
      const generation=sourceGeneration;
      const button=node('button',{text:source.after?'More saved positions':'Load saved positions',click:async()=>{
        const page=await message('reading-history-page',{id:trackingId,owner:accountOwner,
          sourceKey:source.sourceKey,after:source.after});
        if (generation!==sourceGeneration||!stillCurrent()||recoveryViews.get(trackingId)!==saved) return;
        const seen=new Set(source.observations.map(item=>item.url));
        for (const event of page.observations) {
          const url=webUrl(event.resumeUrl);
          if (url?.protocol!=='https:'||aniListUrl(url)||url.origin!==source.origin||seen.has(event.resumeUrl)) continue;
          seen.add(event.resumeUrl);
          source.observations.push({url:event.resumeUrl,chapter:event.resumeChapter});
        }
        source.after=page.next;
        source.historyLoaded=true;
        render();
      }});
      return source.historyLoaded&&!source.after ? [node('p',{text:'All available saved positions loaded.'})] : [button];
    }
    if (saved?.length) detail.append(...saved.map(source => node('section',{},
      node('h4',{text:source.title}),...historyButton(source),
      ...(source.retained ? [node('p',{text:[source.retained.status,source.retained.rating != null && 'Rating '+source.retained.rating,
        source.retained.completedChapter && 'Completed '+source.retained.completedChapter,
        source.retained.resumeChapter && 'Resume '+source.retained.resumeChapter].filter(Boolean).join(' · ')}),
      ...(source.retained.aliases?.length ? [node('p',{text:'Private aliases: '+source.retained.aliases.join(', ')})] : []),
      ...(webUrl(source.retained.exactResume?.url) ? [node('a',{href:source.retained.exactResume.url,target:'_blank',rel:'noreferrer',text:'Retained exact link'})] : [])] : []),
      node('ul',{'aria-label':'Saved reading choices'},...capturedReadingChoices(source).map(item => node('li',{},
        node('p',{text:item.label+(item.chapter && item.episodeId ? ' · source episode '+item.episodeId : '')}),
        node('p',{},node('a',{href:item.url,target:'_blank',rel:'noreferrer','data-recovery-original':'',
          text:'Open original on '+item.host}),' · '+item.status),
        ...(item.candidate ? [node('p',{},node('a',{href:item.candidate.url,target:'_blank',rel:'noreferrer','data-recovery-candidate':'',
          text:'Open candidate on '+item.candidate.host}),' · '+item.candidate.status)] : []),
      ))))));
    else if (saved) detail.append(node('p',{role:'status',text:'No reading recovery was imported for this title.'}));
    return [node('button',{text:saved ? 'Hide reading recovery' : 'Show reading recovery',click:async () => {
      if (!stillCurrent()) return;
      if (saved) recoveryViews.delete(trackingId);
      else return loadRecovery(trackingId,accountOwner,stillCurrent);
      render();
    }}),detail];
  }

  function enrichmentDetails(row,accountOwner,stillCurrent) {
    const body = node('div',{'aria-live':'polite'});
    const details = node('details',{},node('summary',{text:'Review catalog enrichment'}),body);
    const generation = sourceGeneration;
    const active = () => generation === sourceGeneration && stillCurrent() && body.isConnected;
    const call = (payload,key) => message('reading-enrichment',{id:row.exactTrackingId,owner:accountOwner,...(payload && {payload,key})});
    function submit(label,operation,after = loadReview) {
      let previous;
      return node('button',{text:label,click:async event => {
        if (!active()) return;
        const button = event.currentTarget;
        const payload = operation(), signature = JSON.stringify(payload);
        if (previous?.signature !== signature) previous = {signature,key:crypto.randomUUID()};
        button.disabled = true;
        try { await call(payload,previous.key); if (active()) await after(); }
        finally {button.disabled = false;}
      }});
    }
    async function loadReview() {
      let review;
      try { review = await call(); }
      catch (error) {
        if (!active()) return;
        if (error.status === 404 || error.code === 'not_found') {
          body.replaceChildren(node('p',{text:'Catalog enrichment is available for unmatched inventory saves.'}));
          return;
        }
        throw error;
      }
      if (!active()) return;
      if (review.state === 'unavailable') {
        body.replaceChildren(node('p',{text:'Catalog enrichment is available for unmatched inventory saves.'}));
        return;
      }
      const title = node('input',{'aria-label':'Public series title',type:'text',maxlength:'180'});
      title.value = review.terms?.title ?? row.title;
      const aliases = node('textarea',{'aria-label':'Optional public aliases',rows:'2'});
      aliases.value = review.terms?.aliases?.join('\n') ?? '';
      const kind = node('select',{'aria-label':'Public reading format'},...['MANGA','MANHWA','MANHUA','WEBCOMIC','BOOK']
        .map(value => node('option',{value,text:value})));
      kind.value = review.terms?.kind ?? row.kind;
      const captions = {idle:'Queue public search terms when you are ready.',queued:'Queued for a local catalog lookup.',
        unmatched:'No supported catalog suggestion. Your private reading recovery is still available.',
        ambiguous:'Several catalog editions match. Your recovery stays private.',rejected:'Suggestion declined for this recovery.',
        kept:'Kept as-is in your private library.',
        stale:'The catalog page changed. The old edition choice is unavailable.'};
      const staged = review.staged === true;
      body.replaceChildren(node('p',{text:captions[review.state] ?? (review.candidates ?
        'Ambiguous · more than one supported edition. Compare the attributed pages before choosing.' :
        'Likely · one supported edition. Confirm the exact edition before linking.')}),
        ...(staged ? [node('p',{text:[review.terms?.title,...(review.terms?.aliases ?? [])].filter(Boolean).join(' · ')})] : [
        node('p',{text:'Use publicly listed titles only. The local catalog lookup receives the title, optional aliases, and format.'}),
        title,aliases,kind,submit('Queue these public terms',()=>({action:'queue',confirmed:true,title:title.value,
          aliases:aliases.value.split('\n').map(value=>value.trim()).filter(Boolean),kind:kind.value}))]));
      if (!staged && review.terms) body.append(submit('Run local catalog lookup',()=>({action:'lookup'})));
      if (staged && ['review','stale'].includes(review.state)) body.append(
        node('p',{text:'Use Show reading recovery to see the original chapter labels and reader links.'}),
        submit('Keep as-is',()=>({action:'keep',confirmed:true,baseRevision:review.baseRevision,reviewVersion:review.reviewVersion}),
          orderedQueue ? ()=>load() : loadReview));
      const candidates = review.candidates ?? (review.proposal ? [review.proposal] : []);
      const comparableTotals = candidates.length > 1 && candidates.every(item =>
        item.publication?.editionDetails?.chapterCountBasis === 'publisher-series-total' &&
        Number.isSafeInteger(item.publication.editionDetails.chapterCount));
      for (const proposal of candidates) {
        const details = proposal.publication?.editionDetails;
        const targetRevision = proposal.targetRevision ?? review.targetRevision;
        const keep = node('input',{type:'checkbox'});
        const decision = action => ({action,confirmed:true,target:proposal.id,baseRevision:review.baseRevision,
          identityRevision:proposal.revision,reviewVersion:review.reviewVersion});
        body.append(node('section',{'aria-label':'Draft edition'},
        node('h4',{text:proposal.title}),
        node('p',{text:proposal.kind+' · '+proposal.provenance.references
          .map(ref=>ref.provider+' '+ref.externalId).join(', ')}),
        ...(details?.creators?.length ? [node('p',{text:'Creators · '+details.creators.join(', ')})] : []),
        ...(details?.country ? [node('p',{text:'Country · '+(new Intl.DisplayNames(['en'],{type:'region'}).of(details.country))})] : []),
        ...(details?.description ? [node('p',{text:details.description})] : []),
        ...(comparableTotals ? [node('p',{text:'Publisher lists '+details.chapterCount+' chapters. Compare only as supporting evidence.'})] : []),
        ...(proposal.aliases?.length ? [node('p',{text:'Catalog aliases · '+proposal.aliases.map(item=>item.title).join(' · ')})] : []),
        ...(proposal.publication?.status && proposal.publication.status !== 'unknown' ?
          [node('p',{text:'Publication · '+proposal.publication.status})] : []),
        ...(proposal.publication?.references ?? []).flatMap(item=>webUrl(item.url) ?
          [node('a',{href:item.url,target:'_blank',rel:'noreferrer',text:item.label})] : []),
        node('a',{href:data.account.origin+'/reading/'+proposal.id,target:'_blank',rel:'noreferrer',text:'Review OmniList edition'}),
        ...(targetRevision > 0 ? [node('p',{text:'Already in your library. Linking keeps its account progress and adds the original captures as separate resume choices.'})] : []),
        ...(review.terms.aliases.length ? [node('label',{},keep,'Keep the approved aliases in my private recovery')] : []),
        submit('Yes, link this edition',()=>({...decision('accept'),targetRevision,keepAliases:keep.checked}),()=>load(true)),
        submit('No, dismiss this edition',()=>decision('reject'),staged && orderedQueue ? ()=>load() : loadReview)));
      }
    }
    details.addEventListener('toggle',action(() => details.open && active() ? loadReview() : undefined));
    details.open = orderedQueue?.includes(row.exactTrackingId) ?? false;
    return details;
  }

  function sourceDetails(row) {
    const source = row.privateSource;
    const key = sourceKey(row);
    const view = sourceViews.get(key) ?? {open:false,result:''};
    sourceViews.set(key,view);
    const details = node('details',{},node('summary',{text:'Private source recipe'}),
      node('p',{text:'Site · '+source.origin}),node('p',{text:'Series segment · '+source.series}),
      node('p',{text:'Chapter path pattern · '+source.pattern}),
      node('p',{text:'This recipe rebuilds a reader page from your account progress. It does not verify that this source has the same chapter numbering.'}),
      node('button',{text:'Open reconstructed reader page',click:async () => {
        const generation = sourceGeneration;
        if (!data?.rows.some(item => item.privateSource && sourceKey(item) === key)) return;
        const opened = await message('private-reading-source-open',{id:row.privateTrackingId});
        if (generation !== sourceGeneration || !data?.rows.some(item => item.privateSource && sourceKey(item) === key)) return;
        view.open = true;
        view.result = opened.chapter ? 'Opened a reader page for account chapter '+opened.chapter+'.' : 'Opened the reconstructed series page.';
        render();
      }}),
      node('button',{text:'Check open tabs for chapters',click:async () => {
        view.open = true;
        const generation = sourceGeneration;
        const observed = await message('private-reading-source-observations',{id:row.privateTrackingId});
        if (generation !== sourceGeneration || !data?.rows.some(item => item.privateSource && sourceKey(item) === key)) return;
        view.result = observed.total ? observed.total+' different chapters in open tabs · '+observed.chapters.join(', ')+
          (observed.ahead === null ? '' : ' · '+observed.ahead+' ahead of saved progress') : 'No matching chapter tabs are open.';
        render();
      }}),node('p',{role:'status',text:view.result}));
    details.open = view.open;
    details.addEventListener('toggle',() => {if (details.isConnected) view.open = details.open;});
    return details;
  }

  function render() {
    const keys = new Set((data?.rows ?? []).filter(row => row.privateSource).map(sourceKey));
    for (const key of sourceViews.keys()) if (!keys.has(key)) sourceViews.delete(key);
    const query = $('accountLibrarySearch').value.trim().toLowerCase();
    const accountOwner = owner(data);
    const order = orderedQueue && new Map(orderedQueue.map((id,index)=>[id,index]));
    const overview = $('accountConflictOverview');
    overview.hidden = !order;
    if (order) {
      overview.replaceChildren(node('h3',{text:'Conflicts'}),
        node('p',{text:order.size+' drafts ready for a decision. A draft leaves the reading entry private.'}),
        node('p',{text:'Verified · independently confirmed same edition. Likely · one supported candidate needs confirmation. Ambiguous · multiple plausible editions. Insufficient evidence · keep the original capture.'}),
        node('p',{text:'A season listing and a full series can track different scopes. Review the publisher edition. Original progress and chapter numbering are preserved.'}));
    }
    const readUnrated = $('accountReadUnrated').checked;
    const rows = (data?.rows ?? []).filter(row => (!order || order.has(row.exactTrackingId)) &&
      (!readUnrated || isReadButUnrated(row)) && readingView(row,$('accountReadingFilter').value)&&row.title.toLowerCase().includes(query))
      .sort((a,b) => order ? order.get(a.exactTrackingId)-order.get(b.exactTrackingId) : sort.compare(a.title,b.title));
    const pages = Math.max(1,Math.ceil(rows.length / pageSize));
    page = Math.min(page,pages - 1);
    $('accountLibrarySummary').textContent = data?.account ? data.account.name + ' · ' + rows.length + ' titles' :
      'Sign in to see your website library.';
    $('refreshAccountLibrary').disabled = !data?.account;
    $('accountEditionQueue').hidden = !data?.enrichmentAvailable;
    $('accountEditionQueue').setAttribute('aria-pressed',String(Boolean(order)));
    $('accountEditionQueue').textContent = order ? 'Back to all account titles' : 'Edition review queue';
    $('accountLibraryRows').replaceChildren(...rows.slice(page * pageSize,(page + 1) * pageSize).map(row => {
      const progress = row.chapter != null ? 'Chapter ' + row.chapter :
        row.progress != null ? String(row.progress) + (row.progressUnit === 'percent' ? '%' : ' ' + (row.progressUnit ?? '')) : null;
      const alternate = node('div');
      const stillCurrent = () => owner(data) === accountOwner && data?.rows.some(item => item.exactTrackingId === row.exactTrackingId);
      return node('article',{class:'review-row'},node('h3',{text:row.title}),
        node('small',{text:[row.kind,row.status,row.rating > 0 ? row.rating + ' / 10' : null,progress,
          row.resumeChapter != null ? 'Resume ' + row.resumeChapter : null,row.publication,
          row.progressUnit==='chapters'&&row.progressTotal>0?row.progressTotal+' chapters':null,
          row.provisional?'Catalog match pending':null].filter(Boolean).join(' · ')}),
        ...(row.catalogReadingId ? [node('a',{text:'OmniList edition page',target:'_blank',rel:'noreferrer',
          href:data.account.origin+'/reading/'+row.catalogReadingId})] : []),
        ...(row.exactTrackingId ? recoveryDetails(row,accountOwner,stillCurrent) : []),
        ...(data.enrichmentAvailable && row.exactTrackingId && !row.catalogReadingId ? [enrichmentDetails(row,accountOwner,stillCurrent)] : []),
        ...(row.exactTrackingId ? [node('button',{text:'Open saved exact chapter',click:async () => {
          if (!stillCurrent()) return;
          const result = await message('reading-resume-open',{id:row.exactTrackingId,owner:accountOwner,offerRecovery:true});
          if (!result.recovery || !stillCurrent()) return;
          const recovery = await loadRecovery(row.exactTrackingId,accountOwner,stillCurrent);
          if (!recovery) return;
          if (!recovery.length) throw new Error(result.stale ? 'The saved reader link is out of date.' : 'No saved reader link was found.');
        }}),node('button',{text:'Check for saved alternate reader',click:async () => {
          if (!stillCurrent()) return;
          const value = await message('reading-resume-options',{id:row.exactTrackingId,owner:accountOwner});
          if (!stillCurrent() || !alternate.isConnected) return;
          alternate.replaceChildren(value.alternate ? node('button',{text:'Open saved alternate chapter',click:async () => {
            if (stillCurrent()) await message('reading-resume-open',{id:row.exactTrackingId,owner:accountOwner,alternate:true});
          }}) : node('p',{role:'status',text:'No exact alternate reader is saved.'}));
        }}),alternate] : []),
        ...(row.privateSource ? [sourceDetails(row)] : []));
    }));
    $('accountTitlesPage').textContent = (page + 1) + ' / ' + pages;
    $('previousAccountTitles').disabled = page === 0;
    $('nextAccountTitles').disabled = page + 1 >= pages;
  }

  onClick('refreshAccountLibrary',() => load(true));
  async function setConflictQueue(enabled) {
    const current = owner(data);
    if (enabled && !data?.enrichmentAvailable) return;
    const ids=enabled?await message('reading-enrichment-queue',{owner:current}):null;
    if (owner(data)!==current) return;
    orderedQueue = ids;
    $('accountLibrarySearch').value = '';
    $('accountReadUnrated').checked = false;
    $('accountReadingFilter').value='';
    page = 0;
    render();
  }
  onClick('accountEditionQueue',()=>setConflictQueue(!orderedQueue));
  $('accountLibrarySearch').addEventListener('input',action(() => { page = 0; render(); }));
  $('accountReadUnrated').addEventListener('change',action(() => { page = 0; render(); }));
  $('accountReadingFilter').addEventListener('change',action(()=>{page=0;render();}));
  $('previousAccountTitles').addEventListener('click',() => { page--; render(); });
  $('nextAccountTitles').addEventListener('click',() => { page++; render(); });
  const reload = () => load();
  reload.invalidatePrivate = owner => {
    // Cancel pending library responses issued before the scope change.
    request++;
    if (data?.account && accountKey(data.account) === owner) {
      clearSources();
      data = {...data,rows:data.rows.filter(row => !row.privateProjection)};
      render();
    }
  };
  return reload;
}
