import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {webUrl} from '../extension/core/archive.js';
import {mangaK,mangaKLocator} from '../extension/core/mangak-migration.js';

// Feed this map to the offline proxy. The sequence is frozen per URL, so the
// exact retry response is consumed once. It never makes an external request.
export function recordedReaderPages(rows,misses) {
  const paths=new Map(), pages=new Map();
  const miss=(url,method)=>{
    misses.push({url,method});
    return {status:409,headers:{'X-OmniList-Replay-Miss':'1'},body:''};
  };
  for (const row of rows) {
    const url=webUrl(row.url);
    if (url?.origin!==mangaK || !mangaKLocator(url) || url.pathname.split('/').filter(Boolean).length!==1 ||
        url.search || url.hash || row.method!=='GET') throw new Error('Invalid MangaK replay request.');
    const pending=paths.get(row.url)??[];
    pending.push(row);
    paths.set(row.url,pending);
  }
  for (const [url,pending] of paths) {
    pages.set(url,(_headers,method)=>{
      if (method!=='GET') return miss(url,method);
      const row=pending.shift();
      if (!row || row.truncated || !Number.isInteger(row.status) || row.status<200 || row.status>599) return miss(url,method);
      const body=Buffer.from(row.body,'base64');
      if (createHash('sha256').update(body).digest('hex')!==row.sha256) throw new Error('Recorded reader payload digest mismatch.');
      const names=new Set(['content-type','location','retry-after','etag','last-modified']);
      const headers=Object.fromEntries(row.headers.filter(([name])=>names.has(name)));
      return {status:row.status,headers,body};
    });
  }
  return pages;
}

export async function readRecordedReaderTape(file,sha256) {
  const payload=await readFile(file);
  if (createHash('sha256').update(payload).digest('hex')!==sha256) throw new Error('Reader tape digest mismatch.');
  const [header,...rows]=payload.toString('utf8').trimEnd().split('\n').map(line=>JSON.parse(line));
  if (header.format!=='omnilist.browser-source-http.v1'||header.rows!==rows.length||
      rows.some((row,index)=>row.sequence!==index+1)) throw new Error('Reader tape sequence does not match its header.');
  return rows;
}
