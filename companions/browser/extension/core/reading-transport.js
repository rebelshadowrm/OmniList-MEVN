export function readingPayloadParts(captures,allowProviders) {
  const maxBytes=4*1024*1024, rowLimit=1000, observationLimit=50;
  const base={savedWorkRevision:1,allowProviders};
  const encoder=new TextEncoder();
  const overhead=encoder.encode(JSON.stringify({...base,captures:[]})).length;
  const parts=[];
  let rows=[], keys=new Set(), bytes=overhead;
  function flush() {
    if (!rows.length) return;
    parts.push({...base,captures:rows});
    rows=[];
    keys=new Set();
    bytes=overhead;
  }
  function add(capture) {
    const size=encoder.encode(JSON.stringify(capture)).length+1;
    if (size+overhead>maxBytes) throw new Error('A single source exceeds the Website’s 4 MiB limit. Its metadata remains local.');
    if (keys.has(capture.sourceKey)||rows.length===rowLimit||bytes+size>maxBytes) flush();
    rows.push(capture);
    keys.add(capture.sourceKey);
    bytes+=size;
  }
  const continuations=[];
  for (const capture of captures) {
    const observations=capture.source.observations;
    if (!observations || observations.length<=observationLimit) add(capture);
    else {
      for (let index=0;index<observations.length;index+=observationLimit) {
        const part={...capture,source:{...capture.source,observations:observations.slice(index,index+observationLimit)}};
        if (index===0) add(part);
        else continuations.push(part);
      }
    }
  }
  if (continuations.length) flush();
  for (const continuation of continuations) add(continuation);
  flush();
  return parts;
}
