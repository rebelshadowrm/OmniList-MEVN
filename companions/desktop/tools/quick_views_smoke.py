"""Exercise Quick view through the built Desktop UI in a private Win32 desktop."""
from contextlib import contextmanager
import ctypes as C
from ctypes import wintypes as W
from pathlib import Path
import json
import shutil
import sys
import tempfile

from device_link_smoke import port
from library_ui_smoke import temporary_profile
from personal_windows import environment
from window_fixture import window_with_pipes


@contextmanager
def isolated_ui(binary):
    binary = binary.resolve(strict=True)
    artifacts = Path(__file__).resolve(strict=True).parents[1] / 'artifacts'
    assert binary.name == 'pilot-window.exe' and binary.is_relative_to(artifacts)
    with temporary_profile('omnilist-pilot-', tempfile.gettempdir()) as scratch, \
            temporary_profile('omnilist-updater-', scratch) as root:
        app = root / 'app' / binary.name
        data, web = root / 'data', root / 'webview'
        saves = data / 'RenPy'
        for directory in (app.parent, saves, web):
            directory.mkdir(parents=True)
        shutil.copyfile(binary, app)
        env = environment(scratch)
        origin = f'http://127.0.0.1:{port()}'
        env.update(WEBVIEW2_USER_DATA_FOLDER=str(web), RENPY_PATH_TO_SAVES=str(saves),
                   OMNILIST_TEST_ORIGIN=origin,
                   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=(
                       '--disable-gpu --disable-component-update --disable-background-networking --disable-sync '
                       '--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE tauri.localhost, EXCLUDE ipc.localhost"'))
        with window_with_pipes([app, '--data', data, '--update-pilot', origin + '/latest.json'], env) as ui:
            ui.wait("document.body.innerText.includes('Sign in to OmniList')")
            yield ui


QUICK = 'select[aria-label="Quick view"]'
SEARCH = 'input[aria-label="Search titles and aliases"]'

# Only seed the UI's in-memory library. No real sign-in, files, servers, or bulk operations.
FIXTURE = """(async () => {
  const db = window.testLibrary = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('library');
  // Serialize behind the empty profile's native startup read before supplying test rows.
  await db.refresh();
  const entries = [], media = [];
  function game(title, count, rating, fields = {}) {
    const id = title[0], installations = [];
    for (let copy=1; copy<=count; copy++) {
      const key = id + copy;
      installations.push(key);
      entries.push({id:key, media:id, available:true, version:copy+'.0', detectedTitle:title, path:'C:/fixture/'+title+copy,
        title,root:'C:/fixture',launcher:null,canUnlink:false,embeddedIn:null,
        details:{engine:'RenPy',locations:[],coverage:'unknown',launchers:[]},
        sessions:[], snapshots:[], manual:[], operations:[],
        versions:[copy+'.0'], launches:[], saves:[], candidates:[], postBackup:false});
    }
    media.push({id,title,installations,embedded:[],seconds:0,active:installations[0]??'',installed:!!count,installState:count?'installed':'uninstalled',
      version:count?'1.0':null, releaseState:'unknown',personalState:'unstarted',rating,providers:[],aliases:[],
      artwork:false,catalog:null,importedSources:[],published:[],newest:null,update:null,
      playedVersion:null,lastInstalledVersion:null,followed:false,companionLinked:false,
      syncedCollections:[],review:[],historical:[],historicalSnapshots:[],details:null,lastPlayed:null,...fields});
  }
  const played = {personalState:'in_progress',lastPlayed:'2026-08-04T01:00:00Z'};
  const newer = {releaseState:'newer',updateEvidence:{newerThanInstalled:true,publishedVersion:'2.0'}};
  const later = {...newer,releaseReminder:{version:'2.0',resumeAt:null}};
  const pending = {pendingEdits:[{state:'waiting',patch:{}}]};
  const account = (id, rating) => ({accountTracked:true,accountEntity:id,accountRating:rating,accountStatus:'planning'});
  game('Amber Vista',0,6,{...account('one',8),accountProviders:[],accountNeedsDetails:true,vndbLookup:'review'});
  game('Birch Bay',1,7,{...account('two',9),accountProviders:['F95','VNDB'],accountThreads:['1234'],...pending,...newer,personalState:'completed',accountStatus:'completed'});
  game('Cedar Road',2,7,{...played,f95Lookup:'known',providers:[{provider:'F95',id:'2345'}],update:'C2',review:['Choose a primary installation']});
  game('Delta Moon',1,6,{savePlayed:true,savesFound:true,f95Lookup:'no-title',review:['Unresolved saves']});
  game('Echo Lake',1,5,{...later,f95Lookup:'no-match',savesFound:true,providers:[{provider:'VNDB',id:'v13'}]});
  game('Flora Sun',0,null,{savesFound:true,historical:[{namespace:'sample'}],review:['Save-only history']});
  game('Grove Night',0,null,{...played,...account('four',null),accountProviders:[],companionLinked:true});
  game('Harbor Rise',1,8,{installed:false,installState:'unavailable',review:['Unavailable installation']});
  entries.at(-1).available=false;
  game('Ivy Garden',2,null,{...account('five',null),f95Lookup:'known',accountProviders:['VNDB'],accountStatus:'caught-up',personalState:'caught_up',playedVersion:'1.0'});
  entries.at(-1).available=false;
  entries.at(-2).f95Work={id:'2345'};
  entries.at(-2).f95Reason='confirmed_thread';
  game('Juniper Stars',2,6,{...played,...later,primaryChosen:true,f95Lookup:'review',update:'J2',review:['Missing launcher']});
  game('Kite Song',2,9,{f95Lookup:'interrupted',review:['Unresolved saves','Choose a primary installation']});
  game('Lantern Run',0,9,{...account('three',null),accountProviders:['F95'],...pending,accountThreads:['6789']});
  game('Maple Wish',1,7,{...played,...newer,f95Lookup:'pending',review:['Unknown version']});
  const evidence=(letter,id,local,details,confirmed=true)=>{
    media.find(m=>m.id===letter).identity={id,local,confirmed,
      state:!confirmed?'suggestion':local?'confirmed':'page',titleSource:'page',
      metadataFrom:details?['F95 listing']:[],grouped:false};
  };
  evidence('B','1234',true,true);
  evidence('C','2345',true,true);
  evidence('I','2345',true,false);
  evidence('J','7788',false,true,false);
  evidence('L','6789',false,true);
  for(const m of media)if('BEJLM'.includes(m.id))
    m.published=[{source:'F95',version:'2.0',stale:m.id==='L'}];
  db.$patch({account:'Fixture',roots:['C:/fixture'],media,entries,
     f95:{ownerId:'account',revision:0,memberId:null}});
})()"""

# Unique initials identify rendered games, including views with identical totals.
EXPECTED = {
    '': 'ABCDEFGHIJKLM', 'account': 'ABGIL', 'pending': 'BL', 'unbound': 'CDEFHJKM',
    'with-data': 'BGIL', 'without-data': 'A', 'installed': 'BCDEIJKM', 'played': 'BCDGIJM',
    'uninstalled': 'AFGL', 'unstarted': 'AEFHKL', 'unrated': 'FGIL', 'unavailable': 'H',
    'planning':'AGL', 'save-played':'D', 'review-match':'AJ',
    'update': 'BCJM', 'unresolved': 'CDFHJKM', 'rated': 'ABCDEHJKM',
    'completed': 'BI', 'newer': 'BM', 'later': 'EJ', 'multiple': 'CJK', 'choose-primary': 'CK', 'saves': 'DK',
    'history': 'F', 'cleanup': 'BCIJK',
    'source-confirmed': 'BCI', 'source-suggested': 'J', 'shared-f95': '',
    'missing-provider': 'DJKM', 'no-id': 'DKM',
    'metadata': 'BCJL', 'no-metadata': 'ADEFGHIKM',
    'published': 'BEJLM', 'comparable': 'BEJM', 'related': 'CI',
}


def rows(ui):
    """Read every rendered slice, including results past the virtual viewport."""
    found = []
    for _ in range(30):
        result = ui.evaluate("""(() => {
            const list = document.querySelector('.virtual-list');
            const names = [...list.querySelectorAll('.game-title strong')].map(n => n.innerText[0]);
            const end = list.scrollTop + list.clientHeight >= list.scrollHeight - 1;
            if (!end) {
                list.scrollTop += list.clientHeight;
                list.dispatchEvent(new Event('scroll'));
            }
            return {names, end, height:list.clientHeight};
        })()""")
        assert result['height'] > 0, result
        found.extend(letter for letter in result['names'] if letter not in found)
        if result['end']:
            return ''.join(found)
    raise AssertionError('The whole result set was not reachable')


def check_cover_fit(ui):
    """Check the foreground, card geometry and the controls that used to cover the art."""
    assert ui.evaluate("""[...document.querySelectorAll('.layout-grid')].every(row => {
        const box = selector => row.querySelector(selector)?.getBoundingClientRect();
        const frame = box('.cover'), title = box('strong'), check = box('input'), badge = box('.copy-badge');
        return frame.height > 0 && Math.abs(frame.width / frame.height - 2.5) < .04 &&
            check.top >= frame.bottom && title.top >= frame.bottom && check.right <= title.left &&
            (!badge || (badge.top >= frame.bottom && badge.left >= title.right));
    })""")
    samples = ui.evaluate("""(async()=>{
        const original = document.querySelector('.layout-grid .cover');
        const frame = original.cloneNode(false), img = new Image(), canvas = document.createElement('canvas');
        const results = [];
        for (const name of frame.getAttributeNames()) {
            if (name.startsWith('data-v-')) img.setAttribute(name, '');
        }
        frame.append(img);
        original.after(frame);
        try {
            for (const [width,height,source] of [[480,120,'page-cover'],[480,164,'f95-cover'],
                                                 [200,300,'page-cover'],[480,270,'']]) {
                canvas.width=width; canvas.height=height;
                img.className=source;
                img.src=canvas.toDataURL();
                await img.decode();
                const box=img.getBoundingClientRect(), outer=frame.getBoundingClientRect();
                results.push([width,height,getComputedStyle(img).objectFit,
                    box.width>0 && box.height>0 && box.left>=outer.left && box.right<=outer.right &&
                    box.top>=outer.top && box.bottom<=outer.bottom]);
            }
            return results;
        } finally { frame.remove() }
    })()""")
    assert samples == [[480,120,'contain',True],[480,164,'contain',True],
                       [200,300,'contain',True],[480,270,'contain',True]], samples


def check(ui):
    ui.evaluate(FIXTURE)
    ui.wait("!!document.querySelector('.game-row')")
    assert len(set(EXPECTED.values())) == len(EXPECTED)
    for layout in ('Table', 'Grid', 'Sidebar'):
        ui.button(layout)
        ui.wait("!!document.querySelector('.layout-" + layout.lower() + "')")
        if layout == 'Grid':
            check_cover_fit(ui)
        options = ui.evaluate("""[...document.querySelector('select[aria-label="Quick view"]').options]
          .map(o=>[o.value,o.innerText.trim()])""")
        assert {code for code, _ in options} == EXPECTED.keys()
        for code, label in options:
            want = EXPECTED[code]
            assert label.endswith(f'({len(want)})'), (layout, code, label, want)
            ui.input(QUICK, code)
            assert ui.evaluate("document.querySelector('.virtual-list').scrollTop") == 0
            actual = rows(ui)
            assert actual == want, (layout, code, actual, want)
            summary = ui.evaluate("document.querySelector('.library-page .page-heading p').innerText")
            assert label.rsplit(' (', 1)[0] in summary or not code, summary
            count = f"{len(want)} of {len(EXPECTED[''])} games" if code else f"{len(want)} games"
            assert count in ' '.join(summary.split()), summary
            if not want:
                # An empty result omits the breakdown. Do not leave stale subtotals visible.
                assert ' '.join(summary.split()) == f"{label.rsplit(' (', 1)[0]} · {count}", summary
                continue
            for key, text in [('installed','installed'), ('with-data','identified pages'),
                              ('without-data','pages needing details'), ('unbound','without an account binding')]:
                assert f"{sum(x in EXPECTED[key] for x in want)} {text}" in summary, summary
        print(f'{layout}: {len(options)} distinct quick views matched each title, option count and visible summary.')
    # A single page and an unbound copy cannot create a cross-page conflict.
    ui.button('Table')
    ui.input(QUICK, 'shared-f95')
    assert rows(ui)==''
    ui.evaluate("""(()=>{const db=window.testLibrary;
       db.media=db.media.map(c=>c.id==='C'?{...c,accountTracked:true,accountEntity:'six',
           identity:{...c.identity,grouped:true}}:c);})()""")
    ui.wait("document.querySelectorAll('.game-row').length===2")
    assert rows(ui)=='CI'
    ui.evaluate("""(()=>{const db=window.testLibrary;
       db.media=db.media.map(c=>c.id==='C'?{...c,accountTracked:false,accountEntity:undefined,
           identity:{...c.identity,grouped:false}}:c);})()""")
    ui.wait("document.querySelectorAll('.game-row').length===0")
    ui.input(QUICK, '')
    assert ui.evaluate("""[...document.querySelectorAll('nav[aria-label="Primary navigation"] button')].map(b=>b.ariaLabel)""") == [
        'Library','Updates','Storage','Activity','Settings']
    assert ui.evaluate("""[...document.querySelectorAll('.library-tools button')].map(b=>b.textContent.trim())""")[-2:] == [
        'Review matches in results (13)','Group duplicate copies']
    assert ui.evaluate("""!document.body.innerText.includes('Use existing F95 sign-in') && !document.body.innerText.includes('Link F95')""")
    ui.button('Diagnostics')
    source='select[aria-label="Page sources"]'
    f95='select[aria-label="F95 lookup"]'
    vndb='select[aria-label="VNDB lookup"]'
    for field, groups in [
        (source, {'f95-data':'BL','vndb-data':'BI','both':'B','neither':'AG','f95':'L','vndb':'I','unlinked':'CDEFHJKM'}),
        (f95, {'verified':'BL','known':'CI','no-title':'D','no-match':'E','suggested':'J','review':'',
               'interrupted':'K','pending':'M','unavailable':'AFGH'}),
        (vndb, {'verified':'BI','review':'A','skipped':'CDEFGHJKLM'})]:
        for code,want in groups.items():
            ui.input(field,code)
            assert rows(ui)==want, (field,code,want,rows(ui))
            label=ui.evaluate("document.querySelector("+json.dumps(field)+").selectedOptions[0].textContent")
            assert label.strip().endswith(f'({len(want)})'),label
        ui.input(field,'')
    ui.input(source,'neither')
    ui.input(QUICK,'with-data')
    assert rows(ui)=='G'  # A complete manually maintained page without a provider.
    ui.input(QUICK,'without-data')
    assert rows(ui)=='A'
    ui.input(vndb,'review')
    assert rows(ui)=='A'
    ui.input(f95,'pending')
    assert rows(ui)==''
    ui.button('Clear filters')
    assert rows(ui)==EXPECTED['']
    ui.button('Diagnostics')
    ui.evaluate("window.testLibrary.needsF95SignIn=true")
    ui.wait("document.body.innerText.includes('Sign in to F95') && !document.body.innerText.includes('Link F95')")
    ui.evaluate("window.testLibrary.needsF95SignIn=false")
    print('Page data, verified sources and actual lookup states match separately and in combination.')
    ui.input(QUICK, 'account')
    ui.button('Select results')
    ui.wait("document.querySelector('.selection').innerText.includes('5 selected')")
    ui.input(QUICK, 'multiple')
    ui.wait("document.querySelector('.selection').innerText.includes('0 selected')")
    assert ui.evaluate("document.querySelector('.selection button:last-of-type').disabled")
    ui.button('Select results')
    ui.input(SEARCH, 'Cedar')
    ui.wait("document.querySelector('.selection').innerText.includes('1 selected')")
    assert rows(ui) == 'C'
    ui.input(SEARCH, '')
    assert rows(ui) == 'CJK'
    assert ui.evaluate("document.querySelectorAll('.game-row input:checked').length") == 1
    ui.input(SEARCH, 'Amber')
    ui.wait("document.querySelector('.virtual-list').innerText.includes('No games match')")
    assert rows(ui) == ''
    assert ui.evaluate("document.querySelector('.selection button:last-of-type').disabled")
    assert ui.evaluate("""document.querySelector('option[value="account"]').innerText.trim().endsWith('(1)')""")
    ui.button('Clear filters')
    assert rows(ui) == EXPECTED['']
    ui.input('.filter select', 'unavailable')
    assert rows(ui) == 'H'
    ui.input(QUICK, 'installed')
    assert rows(ui) == ''
    ui.button('Clear filters')
    assert rows(ui) == EXPECTED['']
    ui.input(QUICK, 'with-data')
    ui.button('Diagnostics')
    ui.wait("document.querySelector('.page-heading').innerText.includes('F95 2 · VNDB 2')")
    ui.input(source,'f95-data')
    assert rows(ui) == 'BL'
    ui.evaluate("window.testLibrary.syncFailed=true")
    ui.wait("document.body.innerText.includes('Showing saved account data')")
    assert rows(ui) == 'BL'
    assert ui.evaluate("document.querySelector('.page-heading').innerText.includes('F95 2 · VNDB 1')")
    assert ui.evaluate("document.querySelector('select[aria-label=\"Page sources\"] option[value=unlinked]').disabled")
    ui.input(source,'vndb-data')
    assert rows(ui) == 'BI'
    ui.input(source,'')
    ui.input(QUICK,'without-data')
    assert rows(ui) == 'A'
    ui.input(QUICK,'account')
    assert rows(ui) == EXPECTED['account']
    ui.evaluate("window.testLibrary.syncFailed=false")
    ui.wait("!document.body.innerText.includes('Showing saved account data')")
    ui.input(QUICK, 'unbound')
    ui.evaluate("window.testLibrary.syncFailed=true")
    ui.wait("document.querySelector('.virtual-list').innerText.includes('Refresh the account library')")
    assert rows(ui) == ''
    ui.evaluate("window.testLibrary.syncFailed=false")
    assert rows(ui) == EXPECTED['unbound']
    ui.button('Diagnostics')
    print('PASS inclusive provider counts, cached filters on timeout, uncertain links held, normal recovery.')
    ui.input(QUICK, 'unresolved')
    assert rows(ui) == 'CDFHJKM'
    ui.input('.filter select', 'uninstalled')
    assert rows(ui) == 'F'
    ui.button('Clear filters')
    ui.input(QUICK, 'uninstalled')
    ui.input('.filter select:nth-of-type(1)', 'uninstalled')
    assert rows(ui) == EXPECTED['uninstalled']
    ui.input('.filter select[aria-label="My List status"]', 'planning')
    assert rows(ui) == EXPECTED['planning']
    ui.button('Clear filters')
    ui.input(QUICK, 'pending')
    ui.button('Select results')
    ui.evaluate("(()=>{const db=window.testLibrary;db.media=db.media.map(({pendingEdits,...m})=>m)})()")
    ui.wait("document.querySelector('.selection').innerText.includes('0 selected')")
    assert rows(ui) == ''
    # A scrolled virtual list must land at the first matching game after a change.
    ui.input(QUICK, '')
    ui.evaluate("""(() => {
        const media = [...window.testLibrary.media];
        for (let i=0; i<35; i++) media.push({...media[0], id:'extra'+i, title:'Zinc '+i});
        window.testLibrary.media=media;
        return true;
    })()""")
    ui.evaluate("document.querySelector('.virtual-list').scrollTop = 100000")
    ui.wait("document.querySelector('.virtual-list').innerText.includes('Zinc 34')")
    ui.input(QUICK, 'history')
    assert ui.evaluate("document.querySelector('.virtual-list').scrollTop") == 0 and rows(ui) == 'F'
    print('PASS: five destinations, equal-count views, hidden selections, filters, scroll reset and sync failure.')

    # Only size this fixture's private, never-switched-to Win32 desktop window.
    hwnd = ui.process.visible_window()
    assert hwnd
    resize = C.WinDLL('user32', use_last_error=True).SetWindowPos
    resize.argtypes = [W.HWND, W.HWND, C.c_int, C.c_int, C.c_int, C.c_int, W.UINT]
    assert resize(hwnd, None, 0, 0, 795, 541, 0x16)
    ui.button('Sidebar')
    ui.evaluate("window.testLibrary.needsF95SignIn=true")
    ui.wait("document.body.innerText.includes('Sign in to F95')")
    ui.input(QUICK, 'later')
    ui.wait("document.querySelector('.virtual-list').clientHeight >= 100")
    assert rows(ui) == 'EJ'
    assert ui.evaluate("""(() => {
        const rect = document.querySelector('.game-row').getBoundingClientRect();
        return rect.top >= 0 && rect.bottom <= innerHeight;
    })()""")
    ui.evaluate("window.testLibrary.roots=[]")
    ui.wait("document.body.innerText.includes('Set up storage')")
    assert ui.evaluate("""(() => {
        const pane = document.querySelector('.library-page');
        pane.scrollTop = pane.scrollHeight;
        const list = document.querySelector('.virtual-list');
        return list.clientHeight >= 100 && list.getBoundingClientRect().bottom <= innerHeight;
    })()""")
    print('PASS: small Sidebar keeps results accessible with and without the storage setup panel.')


if __name__ == '__main__':
    with isolated_ui(Path(sys.argv[1])) as window:
        check(window)
