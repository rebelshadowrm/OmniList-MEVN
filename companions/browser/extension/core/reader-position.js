import {compareChapters,describe,describeOfficialReader,isOfficialReader} from './adapters.js';
import {exactResumeDestination} from './exact-resume.js';
import {mangaK,legacyReader,mangaKPage} from './mangak-migration.js';
import {safeChapter} from './private-chapters.js';
import {safeReaderUrl} from './reading-links.js';

const sameChapter=(actual,expected)=>Boolean(actual&&expected&&
  (actual===expected||compareChapters(actual,expected)===0));

// Neither a safe public URL nor an account entry alone proves a chapter.
// Validate again when opening offline links, including pre-upgrade caches.
export function readerPosition(value,chapter,recipe) {
  const url=safeReaderUrl(value);
  if (url?.protocol!=='https:'||!safeChapter(chapter)||/%(?:2f|5c|00)/i.test(url.pathname)) return false;
  if (recipe?.origin&&url.origin!==recipe.origin) return false;
  if (isOfficialReader(url.origin)) {
    const found=describeOfficialReader(url);
    if (!found?.chapter) return false;
    if (recipe?.series&&recipe.series!==(found.sourceSeriesId??found.key.split(':').at(-1))) return false;
    if (url.origin==='https://www.viz.com'&&(url.hash||url.search&&url.search!=='?action=read')) return false;
    return sameChapter(found.displayChapter??found.chapter,chapter)||
      Boolean(found.sourceEpisodeId&&chapter===found.sourceEpisodeId);
  }
  if (url.origin===mangaK&&url.pathname.startsWith('/titles/')) {
    const page=mangaKPage(url);
    return Boolean(page?.chapter&&(!recipe?.series||recipe.series===page.series)&&
      (page.chapter===chapter||page.display===chapter));
  }
  if (recipe?.pattern&&recipe.series&&exactResumeDestination({url:value,chapter,source:recipe})) return true;
  const fromMangaK=url.origin===mangaK||legacyReader(url.origin);
  let path;
  try {path=decodeURIComponent(url.pathname).replace(/\/$/u,'');} catch {return false;}
  const parts=path.split('/').slice(1);
  if (fromMangaK) {
    const series=parts[0]==='manga'?parts[1]:parts[0];
    if (parts.length!==(parts[0]==='manga'?3:2)||!series||recipe?.series&&
        recipe.series.toLowerCase()!==series.toLowerCase()) return false;
    const token=parts.at(-1);
    const match=/^(?:vol-\d+-)?(?:chapter-|ch-|extra-)([a-z0-9._-]+)$/i.exec(token);
    return Boolean(match&&(sameChapter(token,chapter)||sameChapter(match[1],chapter)));
  }
  if (recipe?.pattern&&recipe.series) return false;
  const token=parts.at(-1);
  if (recipe?.series&&parts.length>=3&&parts.at(-2)===recipe.series&&sameChapter(token,chapter)) return true;
  if (parts.length>1&&/^(?:chapter|ch|episode|ep|read)$/i.test(parts.at(-2))&&sameChapter(token,chapter)) return true;
  const marked=/^(?:ch(?:apter)?|ep(?:isode)?|read)[-_ ](.+)$/i.exec(token);
  if (marked&&sameChapter(marked[1],chapter)) return true;
  return ['chapter','chapter_no','episode','episode_no','ch'].some(key=>
    url.searchParams.getAll(key).length===1&&sameChapter(url.searchParams.get(key),chapter));
}

export function entryPosition(entry,rules=[]) {
  const {progress,resumeCandidate,references=[]}=entry;
  const positions=[{url:progress?.resumeUrl,chapter:progress?.current},resumeCandidate,...references];
  return positions.find(row=>{
    if (!row?.url) return false;
    const chapter=row.displayChapter??row.chapter;
    if (readerPosition(row.url,chapter)) return true;
    const parsed=describe(row.url,null,rules,{allowAliases:false});
    const url=safeReaderUrl(row.url);
    if (!url||parsed?.kind!=='reading'||!parsed.rule?.path||!parsed.chapter) return false;
    return readerPosition(row.url,chapter??parsed.chapter,
      {origin:url.origin,series:parsed.key.split(':').at(-1),pattern:parsed.rule.path});
  })?.url;
}
