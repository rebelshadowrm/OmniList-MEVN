// Only call after sealing the unassisted result. No live searches or prior answers.
export function classify(rows,queries) {
  const bySource=new Map(), counts={}, causes={}, details=[];
  for(const q of queries){
    if(!bySource.has(q.sourceKey)) bySource.set(q.sourceKey,[]);
    bySource.get(q.sourceKey).push(q);
  }
  const sources=new Map();
  for (const row of rows) {
    const list=sources.get(row.sourceKey)??[];
    list.push(row);
    sources.set(row.sourceKey,list);
  }
  for (const [key,group] of sources) {
    const row=group[0], trace=bySource.get(key)??[];
    const candidates=trace.flatMap(q=>q.candidates);
    const count=row.choices?.length??0;
    const peers=new Set(group.map(r=>r.state+'|'+r.trackingId+'|'+r.mediaId));
    const category=peers.size>1?'inconsistentContinuation':row.state==='linked'?'linked':
      row.state==='review'&&row.choicesComplete&&count>=2?(count>4?'overFour':'choices'+count):
      row.state==='review'?'reviewWithoutShortlist':row.state!=='tentative'?row.state:
      row.resolution==='no-match'?'confirmedEmpty':row.reason==='no-compatible-edition'?'incompatible':'incomplete';
    counts[category]=(counts[category]??0)+1;
    if (category==='linked'||/^choices[234]$/.test(category)) continue;
    const cause=row.state==='review'?row.reason??'unresolved editions':
      category==='confirmedEmpty'?'all checked searches empty':
      candidates.some(c=>c.exact&&c.serial)?'compatible title present, inspect ranking or scope':
      trace.some(q=>q.state==='incomplete')?'non-exhaustive or malformed results':
      candidates.some(c=>c.exact)?'exact only in incompatible format':
      candidates.length?'no exact alias among returned candidates':row.reason??category;
    causes[cause]=(causes[cause]??0)+1;
    details.push({title:row.title,aliases:row.aliases,medium:row.medium,category,cause,reason:row.reason,
      choices:row.choices,queries:trace.map(({sourceKey,...q})=>q)});
  }
  return {counts,causes,details};
}
