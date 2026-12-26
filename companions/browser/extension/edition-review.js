import {compareEditions,deferredSources,manualEdition,personalEvidence,readingChoiceRevisions} from './core/reading-assistance.js';
import {WEBSITE_ORIGIN} from './core/website.js';
import {message,node,status} from './ui.js';

const link=(text,href)=>node('a',{text,href,target:'_blank',rel:'noopener noreferrer',referrerpolicy:'no-referrer'});
const list=items=>[...new Set(items.filter(Boolean))].join(' · ');
const line=(parent,items)=>{const text=list(items); if (text) parent.append(node('p',{text}));};

function edition(choice,bind,suggested) {
  const label=choice.title+' ('+(choice.kind??'edition')+')';
  const item=node('div',{class:'edition'});
  if (suggested) item.append(node('strong',{text:'Suggested edition'}));
  item.append(bind?node('button',{text:'Link '+label,click:bind}):node('strong',{text:label}));
  line(item,[...choice.creator,...choice.publisher,choice.format]);
  line(item,choice.aliases);
  line(item,choice.refs);
  if (choice.mediaId) item.append(link('OmniList '+choice.mediaId,WEBSITE_ORIGIN+'/reading/'+choice.mediaId));
  for (const url of choice.urls) item.append(link(url,url));
  line(item,choice.reasons);
  if (choice.conflicts.length) item.append(node('strong',{text:list(choice.conflicts)}));
  if (choice.summary) item.append(node('details',{},node('summary',{text:'Synopsis'}),node('p',{text:choice.summary})));
  return item;
}

function manualPicker(choices,review) {
  const field=node('input',{placeholder:'Provider ID, OmniList ID or exact URL',autocomplete:'off',maxlength:2048});
  const result=node('div');
  field.addEventListener('input',()=>result.replaceChildren());
  const find=()=>{
    result.replaceChildren();
    const match=manualEdition(field.value,choices,WEBSITE_ORIGIN);
    result.append(edition(match,review(match.choiceId),false));
  };
  return node('details',{},node('summary',{text:'Check a URL or ID'}),node('div',{class:'form'},
    node('label',{text:'Find a listed edition, for example ANILIST:123'},field),
    node('button',{text:'Check edition',click:find}),result));
}

export async function showEditionReview({target,rows,owner,review,approve,stale}) {
  if (stale()) return;
  if (!rows.length) {
    target.replaceChildren(node('p',{text:'No reading import choices are ready.'}));
    return;
  }
  const deferred=await deferredSources(owner);
  if (stale()) return;
  const filter=node('input',{type:'search',placeholder:'Title, alias, source URL or ID','aria-label':'Find an import'});
  const showLater=node('input',{type:'checkbox'});
  const cards=node('div'), count=node('p',{role:'status'});
  const selection=new Map();
  let assisted=false, available=[];
  const refreshSelection=()=>{
    accept.textContent='Approve selected ('+selection.size+')';
    accept.hidden=!selection.size;
    select.hidden=!available.length;
  };
  const select=node('button',{text:'Select suggestions',click:()=>{
    for (const input of available) if (!input.checked&&selection.size<25) input.click();
  }});
  const accept=node('button',{click:async()=>{
    if (stale()||!selection.size) return;
    const result=await approve([...selection.values()]);
    if (!result) return;
    status(result.approved+' saved and verified · '+result.held+' still need review.'+
      (result.interrupted?' The connection or review changed. Refresh before continuing.':''),Boolean(result.held));
  }});
  const assist=node('button',{text:'Compare retained evidence',click:async()=>{
    for (const item of rows) {
      item.personal=await personalEvidence(owner,item.row.sourceKey);
      if (stale()) return;
    }
    assisted=true;
    assist.hidden=true;
    render();
  }});
  const render=()=>{
    if (stale()) return;
    selection.clear(); available=[];
    const query=filter.value.trim().toLocaleLowerCase();
    const shown=[];
    for (const {row,original,personal} of rows) {
      const {sourceKey}=row, later=deferred.has(sourceKey);
      if (!showLater.checked&&later) continue;
      const {choices,complete,suggestion}=compareEditions(row,original,personal);
      if (query&&![original.title,original.url,sourceKey,...original.aliases,...personal?.aliases??[],
        ...choices.flatMap(c=>[c.title,c.mediaId,...c.aliases,...c.refs,...c.urls])].some(item=>item?.toLocaleLowerCase().includes(query))) continue;
      const card=node('section',{class:'review-row'},
        node('h4',{text:original.title+(original.chapter?' | Chapter '+original.chapter:'')}));
      if (original.url) card.append(link(original.url,original.url));
      line(card,[original.medium,...original.creators.map(c=>[c.name,c.role].filter(Boolean).join(' · '))]);
      line(card,[...original.aliases,...personal?.aliases??[],...personal?.refs??[]]);
      const options=choices.map(choice=>edition(choice,complete?review(row,choice.choiceId):null,
        assisted&&choice.choiceId===suggestion&&!later));
      const display=choices.slice().sort((a,b)=>assisted?
        Number(b.choiceId===suggestion)-Number(a.choiceId===suggestion)||a.conflicts.length-b.conflicts.length||
        b.reasons.length-a.reasons.length||a.index-b.index:0).map(choice=>options[choice.index]);
      if (assisted&&suggestion&&!later) {
        const pick=node('input',{type:'checkbox'});
        pick.addEventListener('change',()=>{
          if (!pick.checked) selection.delete(sourceKey);
          else if (selection.size>=25||selection.has(sourceKey)) {
            pick.checked=false;
            status('Choose at most 25 different sources for each approval.',true);
          } else selection.set(sourceKey,{sourceKey,batchId:row.batchId,choiceId:suggestion,revisions:readingChoiceRevisions(row)});
          refreshSelection();
        });
        available.push(pick);
        card.append(node('label',{class:'check'},pick,'Include suggested edition in approval'));
      }
      card.append(...display.slice(0,3));
      if (display.length>3) card.append(node('details',{},node('summary',{text:'Other editions ('+(display.length-3)+')'}),...display.slice(3)));
      if (complete) card.append(manualPicker(choices,choiceId=>review(row,choiceId)));
      else card.append(node('p',{text:'The source is saved for resume. Edition choices are still incomplete.'}));
      if (!row.saved) card.append(node('button',{text:'Keep private',click:review(row,'keep-private')}));
      const defer=node('button',{text:later?'Reconsider':'Defer',click:async()=>{
        await message('reading-choice-defer',{owner,sourceKey,deferred:!later});
        if (later) deferred.delete(sourceKey); else deferred.add(sourceKey);
        if (personal) personal.decision={...personal.decision,deferred:!later};
        render();
      }});
      card.append(node('div',{},defer));
      shown.push(card);
    }
    cards.replaceChildren(...shown);
    count.textContent=shown.length+' shown · '+rows.filter(({row})=>deferred.has(row.sourceKey)).length+' deferred'+
      (assisted?' · '+available.length+' suggested':'');
    refreshSelection();
  };
  filter.addEventListener('input',render);
  showLater.addEventListener('change',render);
  render();
  target.replaceChildren(node('div',{class:'form'},filter,node('label',{class:'check'},showLater,'Include deferred'),assist),
    node('p',{text:'Compare this account’s previous approvals and local aliases. Only selected editions are linked.'}),
    count,node('div',{class:'buttons'},select,accept),cards);
}
