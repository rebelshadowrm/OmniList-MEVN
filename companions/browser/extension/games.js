import {gameInbox, gameState, gameStates, importGameEvidence} from './core/games.js';
import {$, action, currentOwnerKey, message, node, onFile, option, status} from './ui.js';
import {setupBacklog} from './backlog.js';

const labels = {pending:'Pending', seen:'Seen', followed:'Followed', dismissed:'Dismissed'};
const pageSize = 45;

export function setupGames() {
  const refreshBacklogEvidence = setupBacklog();
  let page = 0;
  async function render() {
    const records = await gameInbox(await currentOwnerKey());
    const filter = $('gameFilter').value;
    const rows = records.filter(({entry}) => !filter || gameState(entry) === filter)
      .sort((a,b) => (b.entry.createdAt ?? '').localeCompare(a.entry.createdAt ?? '') || a.entry.title.localeCompare(b.entry.title));
    const pages = Math.max(1, Math.ceil(rows.length / pageSize));
    page = Math.min(page, pages - 1);
    $('gameSummary').textContent = rows.length + ' shown · ' + records.length + ' discoveries';
    $('gamePage').textContent = (page + 1) + ' / ' + pages;
    $('gamePrevious').disabled = page <= 0;
    $('gameNext').disabled = page + 1 >= pages;
    $('gameRows').replaceChildren(...rows.slice(page * pageSize, (page + 1) * pageSize).map(({entry, assessment}) => {
      const select = node('select', {'aria-label':'Review state for ' + entry.title}, ...gameStates.map(state => option(state, labels[state])));
      select.value = gameState(entry);
      select.addEventListener('change', action(async () => {
        await message('game-review-state', {id:entry.id, state:select.value});
        await render();
      }));
      const occurrences = entry.references.reduce((count, ref) => count + (ref.captures?.length ?? 0), 0);
      const reference = entry.references.find(ref => ['F95','ITCHIO'].includes(ref.source));
      const link = reference && /^https?:\/\//i.test(reference.url) ? node('button', {
        text:reference.source === 'F95' ? 'Open thread' : 'Open project', click:() => chrome.tabs.create({url:reference.url}),
      }) : '';
      const channel = value => value ? ' (' + value + ')' : '';
      const versions = [assessment.installedVersion && 'Installed version ' + assessment.installedVersion + channel(assessment.installedChannel),
        assessment.latestVersion && 'Catalog version ' + assessment.latestVersion + channel(assessment.catalogChannel)].filter(Boolean);
      return node('article', {class:'review-row'}, node('h3', {text:entry.title}),
        node('small', {text:[reference?.source, assessment.label, occurrences + ' archived occurrences', ...versions].filter(Boolean).join(' · ')}),
        node('div', {class:'buttons'}, select, link));
    }));
  }
  $('gameFilter').addEventListener('change', action(async () => { page = 0; await render(); }));
  $('gamePrevious').addEventListener('click', action(async () => { page--; await render(); }));
  $('gameNext').addEventListener('click', action(async () => { page++; await render(); }));
  onFile('gameEvidence', async file => {
    const count = await importGameEvidence(file,await currentOwnerKey());
    await Promise.all([render(),refreshBacklogEvidence()]);
    status(count + ' evidence records imported.');
  });
  return render;
}
