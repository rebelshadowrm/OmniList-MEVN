// Out-of-process, offline only. No extension, server, agent, or lookup client dependencies.
import {readFile,writeFile} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {StringDecoder} from 'node:string_decoder';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';

const hash=b=>createHash('sha256').update(b).digest('hex');
const key=v=>String(v??'').normalize('NFKD').replace(/(\p{Script=Latin})\p{M}+/gu,'$1')
  .normalize('NFC').toLowerCase().replace(/(?<=\p{Script=Latin})['‘’](?=\p{Script=Latin})/gu,'')
  .replace(/[^\p{L}\p{N}\p{M}]+/gu,' ').trim();
const names=list=>new Set(list.map(v=>key(v?.name??v?.title??v)).filter(Boolean));
const tally=(obj,k)=>obj[k]=(obj[k]??0)+1;
const files={MANGABAKA:'catalog-edition-fingerprints.ndjson',MANGAUPDATES:'mangaupdates-2026-12-02-public-edition-facts.ndjson'};
const serial=new Set(['manga','manhwa','manhua','webcomic','webtoon']);
const size=n=>n===0?'none':n===1?'one':n<=4?'twoToFour':'overFour';

export async function verify(directory) {
  const get=file=>readFile(join(directory,file));
  const seal=JSON.parse(await get('seal.json'));
  assert.equal(seal.final,true,'Only a final seal is eligible');
  const bytes=await get('sealed.private.json');
  assert.equal(hash(bytes),seal.pin,'Outcome digest mismatch');
  const payload=JSON.parse(bytes);
  assert.equal(payload.final,true);
  const raw=await get('queries.private.jsonl');
  assert.equal(hash(raw),payload.queriesSHA256,'Trace digest mismatch');
  const queries=raw.toString().split(/\r?\n/).filter(Boolean).map(s=>JSON.parse(s));
  const receipt=JSON.parse(await get('readback.private.json'));
  const result=JSON.parse(await get('result.json'));
  assert.equal(result.pin,seal.pin);
  const bindings=new Map(receipt.rows.map(r=>[r.batchId+'|'+r.sourceKey,r]));
  const bySource=new Map(), reviews=[], trace=new Map(), coverage={}, selection={};
  for (const query of queries) {
    if(!trace.has(query.sourceKey)) trace.set(query.sourceKey,[]);
    trace.get(query.sourceKey).push(query);
  }
  for(const row of payload.rows) {
    const proof=bindings.get(row.batchId+'|'+row.sourceKey);
    const verified=proof?.verified && row.state===proof.catalog && proof.mediaId===row.mediaId &&
      proof.trackingId===row.trackingId;
    const entry=bySource.get(row.sourceKey);
    if(entry){
      if(!verified||entry.row.trackingId!==row.trackingId||entry.row.mediaId!==row.mediaId||
        entry.row.state!==row.state) entry.verified=false;
      continue;
    }
    bySource.set(row.sourceKey,{row,verified,proof});
  }
  for(const [source,{row,verified,proof}] of bySource) {
    const queried=trace.get(source)??[];
    const n=row.choices?.length??0;
    const usable=row.choicesComplete && row.choices.every(c=>c.title&&c.medium);
    const disposition=!verified?'bindingIssue':row.state==='linked'?'linked':
      row.state==='review'?usable&&n>=2?(n>4?'overFour':'choices'+n):'reviewIncomplete':
      row.state!=='tentative'?row.state:row.resolution==='no-match'?'noMatch':
      row.reason==='no-compatible-edition'?'incompatible':'incomplete';
    tally(coverage,disposition);
    const exact=queried.flatMap(q=>q.candidates.filter(c=>c.exact&&c.serial).map(c=>({q,c})));
    if(disposition==='linked'){
      tally(selection,!queried.length?'noConnectorTrace':exact.some(({q})=>q.primary)?
        'primaryEvidence':exact.length?'alternateEvidence':'noExactTrace');
      continue;
    }
    if(/^choices[234]$/.test(disposition)) continue;
    const terms=names([row.title,...row.aliases??[]]);
    const missed=[...terms].filter(t=>!queried.some(q=>key(q.term)===t));
    const cause=disposition==='bindingIssue'?'persistence':
      row.state==='review'?'ambiguity':
      !queried.length?'noRecordedProviderQuery':
      exact.length?'compatibleReturnedCheckSelection':
      queried.some(q=>q.candidates.some(c=>c.exact&&!c.serial))?'onlyIncompatibleExact':
      queried.some(q=>q.state==='incomplete')?'incompleteProviderResults':
      queried.some(q=>q.candidates.length)?'nonExactResultsOnly':
      disposition==='noMatch'?'confirmedEmptyInCheckedSources':'unresolvedProviderState';
    reviews.push({sourceKey:source,title:row.title,aliases:row.aliases,medium:row.medium,creators:row.creators,
      status:proof?.status,chapter:proof?.resumeChapter,disposition,cause,reason:row.reason,choices:row.choices,
      unqueriedNormalizedTerms:missed,queries:queried.map(({sourceKey,...q})=>q),offline:{}});
  }
  const unverified=receipt.occurrences.filter(o=>!o.verified).map(({index,acquisition,reason})=>({index,acquisition,reason}));
  return {summary:{pin:seal.pin,complete:result.complete,distinct:bySource.size,coverage,selection,
    unresolved:reviews.length,unverifiedOccurrences:unverified.length},reviews,unverified};
}

// Split only on LF. U+2028 and U+2029 can occur inside valid JSON credit strings.
async function* ndjson(input,digest) {
  const decoder=new StringDecoder('utf8');
  let pending='';
  for await (const chunk of input) {
    digest.update(chunk);
    const lines=(pending+decoder.write(chunk)).split('\n');
    pending=lines.pop();
    yield* lines;
  }
  pending+=decoder.end();
  if(pending) yield pending;
}

// A snapshot ID is a lead, never proof, and IDs from different databases are not votes.
export async function compare(record,root) {
  const index=new Map(), sources={};
  for(const review of record.reviews) {
    for(const token of names([review.title,...review.aliases??[]])){
      if(!index.has(token)) index.set(token,new Set());
      index.get(token).add(review);
    }
  }
  for(const [provider,file] of Object.entries(files)){
    const input=createReadStream(join(root,file));
    const digest=createHash('sha256');
    const lines=ndjson(input,digest);
    let total=0;
    for await (const line of lines){
      if(!line) continue;
      const item=JSON.parse(line);
      total++;
      const matches=new Map();
      for(const title of names([item.title,...item.titles??item.aliases??[]])){
        for(const review of index.get(title)??[]){
          if(!matches.has(review)) matches.set(review,[]);
          matches.get(review).push(title);
        }
      }
      for(const [review,overlap] of matches){
        const credits=names([...(item.authors??[]),...(item.artists??[]),...(item.credits??[])]);
        const sameCreator=[...names(review.creators??[])].filter(name=>credits.has(name));
        const format=item.format??item.type;
        const kind=serial.has(key(format))?'comicLeads':'otherOrUnknown';
        const bin=review.offline[provider]??={comicLeads:[],otherOrUnknown:[]};
        const alreadyReturned=review.queries.some(q=>q.provider===provider&&q.candidates.some(c=>String(c.id)===String(item.id)));
        if(!bin[kind].some(c=>String(c.id)===String(item.id))) bin[kind].push({
          id:item.id,title:item.title,format,overlap,sameCreator,alreadyReturned,relatedSameStory:item.relatedSameStory});
      }
    }
    const counts={}, evidence={};
    for(const review of record.reviews) {
      const leads=review.offline[provider]?.comicLeads??[];
      tally(counts,size(leads.length));
      if(leads.length) {
        if(leads.some(l=>l.sameCreator.length)) tally(evidence,'withCreator');
        if(leads.some(l=>l.overlap.length>1)) tally(evidence,'withSeveralNames');
        if(leads.some(l=>l.alreadyReturned)) tally(evidence,'returnedByConnector');
      }
    }
    sources[provider]={file,sha256:digest.digest('hex'),total,counts,evidence};
  }
  const causes={};
  for(const review of record.reviews) tally(causes,review.cause);
  return {...record.summary,causes,sources,offlineOnly:true,automaticPromotions:0};
}

// Plain text avoids treating imported titles as markup or executable links.
export function reviewNotes(report,summary) {
  const text=s=>String(s??'').replace(/[\p{C}\s]+/gu,' ').trim();
  const reasons={
    ambiguity:'The Website still has competing candidates or an incomplete choice list.',
    persistence:'The Website and Browser do not agree on the saved relationship.',
    noRecordedProviderQuery:'No completed connector query was recorded for this source.',
    compatibleReturnedCheckSelection:'An exact comic was returned. Check selection, credit and edition evidence.',
    onlyIncompatibleExact:'The exact title hits were outside the serial comic filter.',
    incompleteProviderResults:'The provider result set was incomplete. Absence is unproven.',
    nonExactResultsOnly:'The returned titles and synonyms did not include an exact eligible match.',
    confirmedEmptyInCheckedSources:'Both configured searches reported empty results.',
    unresolvedProviderState:'A provider response or complete result is still missing.',
  };
  const lines=['Private follow-up for '+summary.pin,
    'The comparisons below are suggestions from local snapshots only. No choices were submitted.',
    summary.distinct+' distinct sources, '+summary.unresolved+' outside the link or 2?4 choice target.',
    summary.unverifiedOccurrences+' occurrences lacked verified owner readback.',''];
  for (const [i,r] of report.reviews.entries()) {
    lines.push((i+1)+'. '+text(r.title)+'  ['+r.disposition+']',reasons[r.cause]);
    if(r.reason) lines.push('Website reason  '+text(r.reason));
    if(r.choices?.length) lines.push('Choices  '+r.choices.map(c=>text(c.title)+' ('+text(c.medium)+')').join(' | '));
    const terms=new Set(r.queries.map(q=>q.term));
    lines.push(terms.size+' different terms checked, '+r.unqueriedNormalizedTerms.length+' captured terms without a recorded lookup.');
    for(const provider of Object.keys(files)){
      const bin=r.offline[provider];
      const leads=bin?.comicLeads??[];
      lines.push(provider+'  '+leads.length+' comic leads, '+(bin?.otherOrUnknown.length??0)+' other or unknown formats.');
      for(const c of leads.slice(0,6)) lines.push('    '+text(c.id)+'  '+text(c.title)+' ('+text(c.format)+')  '+
        c.overlap.length+' shared name(s)'+(c.sameCreator.length?', shared credit':'')+(c.alreadyReturned?', ID seen live':''));
      if(leads.length>6) lines.push('    More in retrospective.private.json');
    }
    lines.push('');
  }
  for(const o of report.unverified) lines.push('Occurrence index '+o.index+'  '+text(o.acquisition)+'  '+text(o.reason));
  return lines.join('\n')+'\n';
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const [dir,root]=process.argv.slice(2);
  assert.ok(dir&&root,'Pass the sealed run folder and public snapshot folder');
  const record=await verify(dir);
  const summary=await compare(record,root);
  const write=(file,value)=>writeFile(join(dir,file),JSON.stringify(value,null,2)+'\n',{flag:'wx'});
  await write('retrospective.private.json',record);
  await writeFile(join(dir,'review.private.txt'),reviewNotes(record,summary),{flag:'wx'});
  await write('retrospective.json',summary);
  console.log(JSON.stringify(summary,null,2));
}
