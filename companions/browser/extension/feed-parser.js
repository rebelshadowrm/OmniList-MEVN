import {readF95} from './core/f95-provider.js';
import {digest} from './core/archive.js';

async function parse(xml) {
  if (typeof xml!=='string'||xml.length>1024*1024||/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(xml)) return;
  const doc=new DOMParser().parseFromString(xml,'application/xml');
  if (doc.querySelector('parsererror')||!['rss','feed','RDF'].includes(doc.documentElement.localName)) return;
  const item=doc.querySelector('item, entry');
  const title=item?.querySelector('title')?.textContent?.trim().slice(0,250);
  const link=item?.querySelector('link[rel="alternate"], link');
  const id=item?.querySelector('guid, id')?.textContent?.trim()||link?.getAttribute('href')||
    link?.textContent?.trim()||[title,item?.querySelector('pubDate, updated, published')?.textContent].filter(Boolean).join('|');
  if (id) return {identity:await digest(id),title:title??null};
}
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if (sender.id!==chrome.runtime.id||sender.tab) return false;
  if (message?.type==='f95-approved-read') {
    void readF95(message).then(respond,()=>respond({failure:'request_interrupted'}));
    return true;
  }
  if (message?.type!=='parse-release-feed') return false;
  void parse(message.xml).then(result=>respond(result??null),()=>respond(null));
  return true;
});
