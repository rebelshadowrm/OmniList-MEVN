import {$, action, message, node, onClick} from './ui.js';

const pageSize = 50;
export function setupAccountLibrary() {
  let data, page = 0, request = 0;
  const sort = new Intl.Collator(undefined,{numeric:true,sensitivity:'base'});

  async function load(refresh = false) {
    const outstanding = ++request;
    try {
      const value = await message(refresh ? 'account-refresh-library' : 'account-read-library');
      if (outstanding !== request) return;
      data = value;
      render();
    } catch (error) {
      if (outstanding !== request) return;
      if (refresh) await load();
      throw error;
    }
  }

  function render() {
    const query = $('accountLibrarySearch').value.trim().toLowerCase();
    const rows = (data?.rows ?? []).filter(row => row.title.toLowerCase().includes(query))
      .sort((a,b) => sort.compare(a.title,b.title));
    const pages = Math.max(1,Math.ceil(rows.length / pageSize));
    page = Math.min(page,pages - 1);
    $('accountLibrarySummary').textContent = data?.account ? data.account.name + ' · ' + rows.length + ' titles' :
      'Sign in to see your website library.';
    $('refreshAccountLibrary').disabled = !data?.account;
    $('accountLibraryRows').replaceChildren(...rows.slice(page * pageSize,(page + 1) * pageSize).map(row => {
      const progress = row.chapter != null ? 'Chapter ' + row.chapter :
        row.progress != null ? String(row.progress) + (row.progressUnit === 'percent' ? '%' : ' ' + (row.progressUnit ?? '')) : null;
      return node('article',{class:'review-row'},node('h3',{text:row.title}),
        node('small',{text:[row.kind,row.status,row.rating > 0 ? row.rating + ' / 10' : null,progress,
          row.resumeChapter != null ? 'Resume ' + row.resumeChapter : null].filter(Boolean).join(' · ')}));
    }));
    $('accountTitlesPage').textContent = (page + 1) + ' / ' + pages;
    $('previousAccountTitles').disabled = page === 0;
    $('nextAccountTitles').disabled = page + 1 >= pages;
  }

  onClick('refreshAccountLibrary',() => load(true));
  $('accountLibrarySearch').addEventListener('input',action(() => { page = 0; render(); }));
  $('previousAccountTitles').addEventListener('click',() => { page--; render(); });
  $('nextAccountTitles').addEventListener('click',() => { page++; render(); });
  return () => load();
}
