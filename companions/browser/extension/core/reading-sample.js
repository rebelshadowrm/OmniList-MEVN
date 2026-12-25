import {webUrl} from './archive.js';
import {describe, normalizeRule} from './adapters.js';
import {providerHost} from './game-source.js';

export function samplePath(raw) {
  const url = webUrl(raw);
  if (!url || providerHost(url) || url.pathname.length > 400) throw new Error('Enter a full chapter URL from a reading site.');
  const parts = url.pathname.split('/').slice(1);
  if (parts.at(-1) === '') parts.pop();
  if (parts.length < 2 || parts.length > 15 || parts.some(part => !part)) throw new Error('The URL needs distinct series and chapter segments.');
  return {url,parts};
}

export function sampleRule(sample,series,chapter) {
  if (!Number.isInteger(series) || !Number.isInteger(chapter) || series >= chapter ||
      series < 0 || chapter >= sample.parts.length) throw new Error('Choose the series segment followed by the chapter segment.');
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const prefix = /^(?:chapter|chapitre|ch|episode)[-_]/i.exec(sample.parts[chapter])?.[0] ?? '';
  if (sample.parts[chapter] === prefix) throw new Error('Choose a segment with a chapter identifier.');
  const path = '^/' + sample.parts.map((part,index) => index === series ? '([^/]+)' :
    index === chapter ? escape(prefix) + '([^/]+)' : escape(part)).join('/') + '/?$';
  const rule = normalizeRule({host:sample.url.host,path});
  const result = describe(sample.url.href,null,[rule]);
  if (result?.rule !== rule || !result.chapter) throw new Error('Choose segments that identify a series and chapter.');
  return {rule,result};
}

export function previewBuddyUrl(raw) {
  const source = webUrl(raw);
  if (source?.origin !== 'https://mangabuddy.com') throw new Error('Use the exact HTTPS host mangabuddy.com.');
  if (source.pathname.includes('//') || /%2f|%5c/i.test(source.pathname)) throw new Error('This chapter path cannot be previewed.');
  const destination = new URL('https://mangak.io/');
  destination.pathname = source.pathname;
  const before = describe(source.href);
  const after = describe(destination.href);
  if (!before?.chapter || before.chapter !== after?.chapter || before.title !== after?.title) {
    throw new Error('Choose a MangaBuddy chapter URL with a recognized series and chapter.');
  }
  return destination.href;
}
