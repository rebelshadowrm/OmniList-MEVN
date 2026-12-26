import {aniListUrl} from './archive.js';
import {chapterNumber} from './adapters.js';
export const readerReference = ref => !aniListUrl(ref.url) && ref.source?.toLowerCase() !== 'anilist';
export function catalogOnly(entry) {
  if ([entry.progress?.resumeUrl,entry.resumeCandidate?.url].some(value=>value&&!aniListUrl(value))) return false;
  const refs = entry.references ?? [];
  if (refs.length) return !refs.some(readerReference);
  if (aniListUrl(entry.progress?.resumeUrl)||aniListUrl(entry.resumeCandidate?.url)) return true;
  const keys = entry.identities ?? [];
  return keys.length > 0 && keys.every(key => key.startsWith('catalog:ANILIST:'));
}

// Filter only the read projection. Keep original recovery material unchanged.
export function readerEntry(entry) {
  if (!entry||entry.kind==='game'||catalogOnly(entry)) return null;
  const next={tags:[],aliases:[],identities:[],...entry,references:(entry.references??[]).filter(readerReference)};
  if (aniListUrl(next.progress?.resumeUrl)) {
    next.progress={...next.progress};
    delete next.progress.resumeUrl;
  }
  if (aniListUrl(next.resumeCandidate?.url)) delete next.resumeCandidate;
  return next;
}
const hasProgress = entry => Boolean(entry.progress?.current || entry.progress?.completed);
const hasChapterLink = entry => Boolean(entry.resumeCandidate?.chapter || entry.references?.some(ref => readerReference(ref) && ref.chapter));
export const readingMinimum = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
export function readingEntry(entry, minimum = 0) {
  if (catalogOnly(entry)) return false;
  if (['dropped','completed'].includes(entry.personalStatus)) return false;
  const chapters = [entry.progress?.current, entry.progress?.completed, entry.resumeCandidate?.chapter,
    ...(entry.references ?? []).filter(readerReference).map(ref => ref.chapter)];
  const threshold = readingMinimum(minimum);
  return chapters.some(value => {
    const chapter = chapterNumber(value);
    return chapter > 0 && chapter >= threshold;
  });
}
export function recentlyRead(entry, dayCount = 30, now = Date.now()) {
  const age = now - Date.parse(entry.progress?.lastRead);
  return hasProgress(entry) && age >= 0 && age <= dayCount * 86400000;
}
export const plannedEntry = entry => !catalogOnly(entry)&&(entry.personalStatus === 'planning' ||
  (!entry.personalStatus && !hasProgress(entry) && !hasChapterLink(entry) &&
    Boolean(entry.references?.some(ref => readerReference(ref) && ref.source))));
