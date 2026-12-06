const chapterFields = ['completedChapter','resumeChapter'];
const safeChapter = value => typeof value === 'string' && value.length <= 64 &&
  /^(?=.*[\p{L}\p{N}])[\p{L}\p{M}\p{N} ._-]+$/u.test(value) && value === value.trim();

function orderedChapter(value) {
  const match = /^(?:(?:s|season)[ -]?(\d{1,5})[ ._-]+)?(?:(?:ch(?:apter)?)[ ._-]*)?(\d{1,9}(?:\.\d{1,6})?)(?:(?:[- _]*(?:part|pt)[- _]*)(\d{1,5})|([a-z]))?$/i.exec(value);
  return match && {season:match[1] ? Number(match[1]) : null, number:Number(match[2]),
    suffix:match[3] ? 'part' : match[4] ? 'letter' : '', part:match[3] ? Number(match[3]) : match[4]?.toLowerCase() ?? 0};
}

function chapterNeedsCorrection(before, after) {
  if (before == null || before === after) return false;
  if (after == null || !safeChapter(before) || !safeChapter(after)) return true;
  const a = orderedChapter(before), b = orderedChapter(after);
  if (!a || !b || (a.season === null) !== (b.season === null)) return true;
  if (a.season !== b.season) return b.season < a.season;
  if (a.number !== b.number) return b.number < a.number;
  if (a.suffix !== b.suffix) return true;
  return b.part < a.part;
}

export {chapterFields, safeChapter, chapterNeedsCorrection};
