import {sourceKey} from './game-source.js';

const gameKinds = new Set(['GAME','VN','AVN']);
const validId = value => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value);
export const libraryStates = {
  new:'New to library', tracked:'Already tracked', installed:'Installed', saved:'Save-only',
  unknown:'Needs review',
};

export function readLibrarySnapshot(file) {
  if (file?.format !== 'omnilist-companion' || file.version !== 1 || !Number.isFinite(Date.parse(file.exportedAt)) ||
      !Array.isArray(file.tracking) || !Array.isArray(file.identities)) throw new Error('Choose an OmniList Companion v1 account export.');
  const tracked = new Map(), sources = new Map();
  function add(media) {
    if (!validId(media?.id)) throw new Error('The account export contains an invalid identity.');
    if (!gameKinds.has(media.kind)) return;
    if (!Array.isArray(media.externalRefs)) throw new Error('The account export is missing game source references.');
    for (const ref of media.externalRefs) {
      const key = ref?.domain === 'GAME' && sourceKey(ref.provider,ref.externalId);
      if (!key) continue;
      if (!sources.has(key)) sources.set(key,new Set());
      sources.get(key).add(media.id.toLowerCase());
    }
  }
  for (const identity of file.identities) add(identity);
  for (const row of file.tracking) {
    if (row?.type !== 'tracking' || row.deleted || !row.value?.media) throw new Error('The account export contains an invalid tracking row.');
    const {media,installedVersion,lastSavedVersion} = row.value;
    add(media);
    if (!gameKinds.has(media.kind)) continue;
    const id = media.id.toLowerCase();
    const old = tracked.get(id);
    tracked.set(id,{installed:Boolean(old?.installed || installedVersion?.value),
      saved:Boolean(old?.saved || lastSavedVersion?.value)});
  }
  return {tracked,sources,exportedAt:file.exportedAt};
}

export function libraryPreview(games, {snapshot,catalog,observations} = {}) {
  const exact = new Map(snapshot?.sources);
  for (const [key,match] of catalog ?? []) {
    if (match.state !== 'exact' || !validId(match.omniListId)) continue;
    exact.set(key,new Set([...(exact.get(key) ?? []),match.omniListId.toLowerCase()]));
  }
  const variants = new Map();
  const conflicts = new Set();
  for (const [key,ids] of exact) {
    for (const id of ids) {
      if (!variants.has(id)) variants.set(id,[]);
      variants.get(id).push(key);
      if (ids.size > 1) conflicts.add(id);
    }
  }

  const grouped = new Map();
  for (const game of games) {
    const ids = exact.get(game.key);
    const id = ids?.size === 1 ? [...ids][0] : null;
    const key = id ?? game.key;
    if (!grouped.has(key)) grouped.set(key,{id,games:[],conflict:ids?.size > 1 || conflicts.has(id)});
    grouped.get(key).games.push(game);
  }
  return [...grouped.values()].map(row => {
    const website = snapshot?.tracked.get(row.id);
    const keys = variants.get(row.id) ?? row.games.map(game => game.key);
    const desktop = keys.map(key => observations?.[key]?.desktop);
    const installed = Boolean(website?.installed || desktop.some(item => item?.installed === true));
    const saved = Boolean(website?.saved || desktop.some(item => item?.saveOnly === true));
    const absent = desktop.every(item => item?.installed === false && item.saveOnly === false);
    const state = !row.id || row.conflict ? 'unknown' : website ? 'tracked' : installed ? 'installed' : saved ? 'saved' :
      snapshot && absent ? 'new' : 'unknown';
    return {...row,state,installed,saved,
      reason:row.conflict ? 'Conflicting exact IDs' : !row.id ? 'Exact catalog identity required' :
        state === 'unknown' ? 'Website tracking or Desktop coverage is missing' : null};
  });
}
