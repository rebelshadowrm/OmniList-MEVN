import {get, transaction} from './core/db.js';
import {now, webUrl} from './core/archive.js';

const pending = new Map();

function receipt(xml) {
  const document = new DOMParser().parseFromString(xml, 'text/xml');
  if (document.querySelector('parsererror') || !['rss', 'feed', 'RDF'].includes(document.documentElement.localName)) {
    throw new Error('This URL did not return an RSS or Atom feed.');
  }
  const item = document.querySelector('item, entry');
  const title = item?.querySelector('title')?.textContent?.trim();
  const link = item?.querySelector('link[rel="alternate"], link');
  const identity = item?.querySelector('guid, id')?.textContent?.trim() || link?.getAttribute('href') ||
    link?.textContent?.trim() || [title, item?.querySelector('pubDate, updated, published')?.textContent].filter(Boolean).join('|');
  return {identity:identity || null, title:title?.slice(0,250) || null};
}

export function cancelFeed(id) {
  pending.get(id)?.abort();
}

export async function refreshFeed(id) {
  const entry = await get('entries', id);
  const url = webUrl(entry?.feedUrl);
  if (!url || !entry.monitoring || entry.monitoring === 'disabled') throw new Error('Save a series-specific RSS or Atom URL and enable monitoring first.');
  if (entry.feed?.nextAt > Date.now()) throw new Error('Feed is cached. Try again after ' + new Date(entry.feed.nextAt).toLocaleString() + '.');
  if (pending.size) throw new Error('A feed check is already running in this panel.');
  const controller = new AbortController();
  pending.set(id, controller);
  let result;
  try {
    const response = await fetch(url.href, {credentials:'omit', redirect:'error', cache:'no-store',
      signal:AbortSignal.any([controller.signal, AbortSignal.timeout(10000)])});
    if (!response.ok || !response.body) throw new Error('Feed returned HTTP ' + response.status + '.');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let xml = '', size = 0;
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 1024 * 1024) {
        await reader.cancel();
        throw new Error('Feed exceeded 1 MiB.');
      }
      xml += decoder.decode(value, {stream:true});
    }
    const latest = receipt(xml + decoder.decode());
    result = {...latest, checkedAt:now(), nextAt:Date.now()+30*60000,
      changed:!!latest.identity && !!entry.feed?.identity && latest.identity !== entry.feed.identity};
  } catch (error) {
    if (controller.signal.aborted) throw new Error('Feed check canceled.');
    result = {...entry.feed, error:error.message, nextAt:Date.now()+10*60000};
  } finally {
    pending.delete(id);
  }
  await transaction(['entries'], 'readwrite', async store => {
    const entries = store('entries');
    const updated = await entries.get(id);
    if (updated?.feedUrl === entry.feedUrl) await entries.put({...updated, feed:result});
  });
  if (result.error) throw new Error(result.error);
  return result;
}
