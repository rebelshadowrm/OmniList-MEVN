import {webUrl} from './archive.js';
import {describe, normalizeRule} from './adapters.js';
import {providerHost} from './game-source.js';
import {supportedReaderHost} from './reader-access.js';

export function samplePath(raw) {
  const url = webUrl(raw);
  if (!supportedReaderHost(url) || providerHost(url) || url.pathname.length > 400) throw new Error('Enter a full chapter URL from a reading site.');
  const parts = url.pathname.split('/').slice(1);
  if (parts.at(-1) === '') parts.pop();
  if (parts.length < 2 || parts.length > 15 || parts.some(part => !part)) throw new Error('The URL needs distinct series and chapter segments.');
  return {url,parts};
}

export function sampleRule(sample,series,chapter,source = '') {
  if (!Number.isInteger(series) || !Number.isInteger(chapter) || series >= chapter ||
      series < 0 || chapter >= sample.parts.length) throw new Error('Choose the series segment followed by the chapter segment.');
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const prefix = /^(?:chapter|chapitre|ch|episode|ep)[-_]/i.exec(sample.parts[chapter])?.[0] ?? '';
  if (sample.parts[chapter] === prefix) throw new Error('Choose a segment with a chapter identifier.');
  const mangaKRoot = ['https://mangak.io','https://mangabuddy.com'].includes(sample.url.origin) &&
    series===0 && chapter===1 && sample.parts.length===2 && prefix;
  const path = mangaKRoot ? '^/([^/]+)(?:/'+escape(prefix)+'([^/]+))?/?$' :
    '^/' + sample.parts.map((part,index) => index === series ? '([^/]+)' :
    index === chapter ? escape(prefix) + '([^/]+)' : escape(part)).join('/') + '/?$';
  const rule = normalizeRule({host:sample.url.host,origin:sample.url.origin,path,source:source.trim() || sample.url.hostname});
  const result = describe(sample.url.href,null,[rule]);
  if (result?.rule !== rule || !result.chapter) throw new Error('Choose segments that identify a series and chapter.');
  return {rule,result};
}

export function matchOlderSample(rule,result,raw,series,chapter) {
  const older = samplePath(raw);
  const before = sampleRule(older,series,chapter);
  const slug = entry => entry.result.key.slice(('reading:' + entry.rule.host + ':').length);
  if (older.url.origin === rule.origin || slug(before) !== slug({rule,result}) || before.result.chapter !== result.chapter) {
    throw new Error('Use an older URL on a different origin for the exact same series and chapter.');
  }
  return {origin:older.url.origin,path:before.rule.path};
}
