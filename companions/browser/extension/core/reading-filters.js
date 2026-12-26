import {compareChapters} from './adapters.js';

const readingKinds=new Set(['reading','MANGA','MANHWA','MANHUA','WEBCOMIC','BOOK']);
const published=new Set(['complete','completed','finished','ended']);
export const readingViews=[
  ['current','Currently reading'],
  ['50','Known chapter 50+'],
  ['100','Known chapter 100+'],
  ['finish','Finished publication · still to read'],
  ['rate','Completed reading · unrated'],
  ['review','Needs review'],
];

export function readingView(row,view) {
  if (!view) return true;
  if (!readingKinds.has(row.kind)) return false;
  const status=row.personalStatus??row.status??row.website?.status??row.savedReading?.status;
  if (view==='current') return ['reading','repeating'].includes(status)||!status&&Boolean(lastReadTime(row));
  if (view==='finish') return published.has(row.publication?.trim().toLowerCase())&&
    !['completed','dropped'].includes(status);
  if (view==='rate') return status==='completed'&&!((row.rating??row.website?.rating??row.savedReading?.rating)>0);
  if (view==='review') return row.needsReview===true||row.resumeChoiceNeeded===true||
    row.account?.conflict===true||row.provisional===true;
  if (view!=='50'&&view!=='100') return false;
  const known=[row.chapter,row.resumeChapter,row.progress?.latest,row.progress?.completed,
    row.progress?.current,row.resumeCandidate?.chapter,row.savedReading?.completedChapter,row.savedReading?.resumeChapter];
  if (row.progressUnit==='chapters') known.push(row.progressTotal,row.progress);
  const reached=chapter=>chapter!=null&&[0,1].includes(compareChapters(String(chapter),view));
  return known.some(reached)||Boolean(row.references?.some(ref=>reached(ref.chapter)));
}

export function lastReadTime(row) {
  const value=Date.parse(row.progress?.lastRead);
  return Number.isFinite(value)?value:null;
}

export function readAtLeast(row,floor) {
  if (!floor) return true;
  if (!/^\d+(?:\.\d+)?$/.test(floor)||!Number.isFinite(Number(floor))) return false;
  const values=[row.progress?.completed,row.savedReading?.completedChapter];
  if (lastReadTime(row)!=null) values.push(row.progress?.current);
  return values.some(value=>value!=null&&[0,1].includes(compareChapters(String(value),String(floor))));
}

export function compareLastRead(a,b,oldestFirst=false) {
  const left=lastReadTime(a),right=lastReadTime(b);
  if (left==null||right==null) return Number(left==null)-Number(right==null);
  return oldestFirst?left-right:right-left;
}
