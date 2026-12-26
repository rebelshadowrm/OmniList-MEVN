"""Run python tools/game_parts_ui_smoke.py <Vite output> with Playwright installed.

The isolated Chromium context serves only local compiled assets. The native bridge
is in memory. It cannot launch a game, sign in or change a real database.
"""
import argparse
import re
import pathlib
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright, expect

BOOT = r"""
const local = window.model = {entries:[], media:[], roots:['X:/fixtures']};
window.requests = [];
window.failWrite = false;
window.__TAURI_INTERNALS__ = {
  transformCallback: () => 1, unregisterCallback: () => {}, convertFileSrc: () => '',
  invoke: async (cmd,args) => {
    if (cmd === 'f95_status') return {enabled:window.enableF95===true,job:null};
    if (cmd === 'f95_open_thread') {window.openedF95=args.id;return null;}
    if (cmd === 'vndb_open_work') {window.openedVndb=args.id;return null;}
    if (cmd !== 'library_action') return null;
    const request = args.request, {op,media} = request;
    window.requests.push(structuredClone(request));
    if (op==='device_resume') return {state:'disconnected'};
    if (op==='artwork_data') return window.readCover?.(request) ?? {data:null,source:null};
    if (op==='desktop_page_review' && window.pageReview) return window.pageReview(request);
    if (op==='library' || op==='library_summary' || op==='library_detail') {
      const selection = new Set(media ? [].concat(media) : local.media.map(g => g.id));
      for (const game of local.media) if (selection.has(game.id))
        for (const id of game.localMediaIds || []) selection.add(id);
      return structuredClone({
        media: local.media.filter(g => selection.has(g.id)),
        entries: local.entries.filter(e => selection.has(e.media)),
        roots: local.roots, directories:[],interestCoverage:null,
      });
    }
    if (op==='desktop_link_review') return structuredClone(window.linkView);
    if (op==='f95_discovery') {
      if (!Array.isArray(media) || !media.length) throw 'Expected a game scope';
      return {rows:structuredClone((window.lookups??[]).filter(r=>media.includes(r.media)))};
    }
    if (op==='f95_review_thread') {
      const row=window.lookups.find(r => r.installation===request.installation);
      if (!row || row.evidence!==request.evidence) throw 'Stale preview';
      const ref=request.reference;
      const result=[row.thread,...row.candidates].find(t=>t?.id===ref);
      const chosen=request.mode==='confirm' && window.publicHint?.thread.id===ref &&
        request.reviewToken===window.publicHint.reviewToken ? window.publicHint.thread : undefined;
      const thread=structuredClone(chosen || result || {id:ref,title:row.title,creator:''});
      const proof=JSON.stringify([request.installation,request.evidence,thread]);
      if(request.mode==='lookup') {
        if(result || request.reviewToken!==window.lastProof.token || window.lastProof.proof!==proof) {
          throw 'Preview the number first';
        }
        if(window.lookupError) throw 'F95Checker is temporarily unavailable.';
        const listing={id:ref,title:'Orchard Steps',creator:'Sun Studio'};
        const token='listing-'+window.requests.length;
        window.lastProof={token,proof:JSON.stringify([request.installation,request.evidence,listing])};
        window.publicHint={thread:listing,fromSearch:false,byId:true,canLookup:false,canEnrich:false,
           listingSource:'checker-cache',listedVersion:'v8',reviewToken:token,expiresAt:Date.now()/1000+250};
        return structuredClone(window.publicHint);
      }
      if (request.mode!=='confirm' && 'reviewToken' in request) throw 'Unexpected review token';
      if (request.mode==='preview') {
        const token=window.requests.length.toString(16).padStart(64,'0');
        window.lastProof={token,proof};
        if(window.delayPreview) await new Promise(resolve=>{window.finishPreview=resolve});
        return {thread,fromSearch:!!result,canLookup:!result,byId:!!result?.byId,
                listingSource:result?.byId ? 'saved-id' : result ? 'search' : 'local',
                canEnrich:!!result?.creator && !result.byId && !window.rejectEnrichment,
                reviewToken:window.noProof?'':token};
      }
      if (request.mode==='confirm' || request.mode==='undo') {
        const confirmed=request.mode==='confirm';
        if (confirmed && (request.reviewToken!==window.lastProof.token || window.lastProof.proof!==proof)) {
          throw 'The listing or installation changed. Preview it again.';
        }
        if (confirmed) row.thread=thread;
        row.reason=confirmed?'confirmed_thread':'filename_match';
        const entry=local.entries.find(e => e.id===request.installation);
        entry.f95Reason=row.reason;
        entry.f95Work=row.thread;
        const page=local.media.find(g=>g.id===row.media);
        if(page.installations.length===1) {
          page.identity={...page.identity,id:thread.id,state:confirmed?'confirmed':'suggestion',
                         confirmed,local:confirmed};
        }
      }
      return structuredClone({thread:row.thread,fromSearch:true});
    }
    if (op==='library_part') {
      for (const edit of request.edits) {
        const copy = local.entries.find(e => e.id === edit.installation && e.media === edit.media);
        if (JSON.stringify(copy.partView??null)!==JSON.stringify(edit.before)) throw 'Choice changed';
        copy.partView=edit.after;
      }
      return true;
    }
    if (op==='library_family') {
      for(const game of local.media) if(game.identity?.id===request.thread) game.identity.grouped=request.grouped;
      return true;
    }
    if (op==='configure' && window.configureLauncher) return window.configureLauncher(request);
    if (op==='launch') {
      const copy = local.entries.find(e => e.id===request.installation);
      window.launched?.push({installation:copy.id,launcher:copy.launcher});
      copy.sessions.push({id:copy.id+'-session',started:'2024-01-02 12:34',seconds:321,state:'confirmed'});
      return true;
    }
    if (op==='desktop_tracking') {
      if (window.failWrite) throw 'Synthetic write failed';
      const game=local.media.find(g => g.id === media);
      game.pendingEdits=[{key:'queued',state:'waiting',revision:game.accountRevision,patch:{rating:request.rating}}];
      return {key:'queued'};
    }
    return null;
  }
};
window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {unregisterListener: () => {}};
"""
FIXTURE = r"""async () => {
  const db = window.testLibrary = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('library');
  function game(id,title,copies,other={}) {
    const installations=[];
    for (const [key, folder, exe, version] of copies) {
      const path='X:/fixtures/'+folder, launcher=path+'/'+exe+'.exe';
      installations.push(key);
      window.model.entries.push({
        id:key, media:id, available:true, version, detectedTitle:title, path, packageTitleDeclared:true,
        title,root:'X:/fixtures',launcher,canUnlink:false,embeddedIn:null,
        details:{engine:'RenPy',locations:[],coverage:'unknown',launchers:[launcher],versionConfidence:'verified'},
        sessions:[], snapshots:[], manual:[], operations:[], versions:[version], launches:[], saves:[],
        candidates:[], postBackup:false
      });
    }
    window.model.media.push({
      id,title,installations,embedded:[],engine:'RenPy',seconds:0,active:installations[0],installed:true,
      installState:'installed',version:copies[0][3], releaseState:'unknown',personalState:'unstarted',
      accountTracked:true, accountRating:3,accountRevision:7,accountTracking:id,
      accountStatus:'planning',accountPersonalState:'unstarted', rating:3,providers:[],aliases:[],
      artwork:false,catalog:null,importedSources:[],published:[],newest:null,update:null,playedVersion:null,
      lastInstalledVersion:null,followed:false,companionLinked:false,syncedCollections:[],review:[],
      historical:[],historicalSnapshots:[],details:null,lastPlayed:null,...other
    });
  }
  game('a','Garden',[['A','Unsorted/Season 1/Garden-1.0','Garden','1.0']],
       {identity:{id:'101',state:'confirmed',title:'Garden',creator:'Studio',confirmed:true,titleSource:'f95'}});
  game('b','Garden',[['B','Unstarted/Season 2/Garden-2.0','Garden','2.0']],
       {aliases:['Hidden reference'],identity:{id:'101',state:'suggestion',title:'Garden',creator:'Studio',confirmed:false,aliasSupported:true,titleSource:'suggestion'}});
  game('c','The Harbor',[['C1','The Harbor/The_Harbor-0.3','The_Harbor','0.3'],
    ['C2','The Harbor/The_Harbor-Return-1.5/Return-pc','Return','1.5']]);
  game('d','Compass',[['D','New/Compass','Compass','0.2']]);
  game('e','Beacon',[['E','Older/Beacon','Beacon','0.4']]);
  db.$patch({account:'Fixture',loaded:true,roots:window.model.roots,
     f95:{ownerId:'account',revision:0,memberId:null}, syncing:true});
  await db.refresh();
}"""

def check_parts(page):
    page.wait_for_function("document.querySelector('#app').__vue_app__ && !document.body.innerText.includes('Opening OmniList Desktop')")
    page.evaluate(FIXTURE)
    cards = page.locator(".game-row .game-title")
    expect(cards).to_have_count(4)
    search = page.get_by_label("Search titles and aliases", exact=True)
    quick = page.get_by_label("Quick view",exact=True)
    def button(label):
        return page.get_by_role("button",name=label,exact=True)
    def choose(title):
        search.fill(title)
        expect(cards).to_have_count(1)
        cards.first.click()
        expect(page.locator(".media-page")).to_be_visible()
    def back():
        page.locator(".media-page > button").first.click()
        expect(page.locator(".media-page")).to_have_count(0)
    def command(op):
        return page.evaluate("op=>window.requests.filter(r=>r.op===op).at(-1)", op)
    quick.select_option("multiple")
    expect(cards).to_have_count(2)
    quick.select_option("related")
    expect(cards).to_have_count(2)
    quick.select_option("")
    expect(cards).to_have_count(4)
    button("Show each release").click()
    expect(cards).to_have_count(5)
    button("Group related releases").click()
    expect(cards).to_have_count(4)
    choose("Hidden reference")
    expect(page.locator(".hero .path")).to_contain_text("Season 2")
    assert command('library_detail')['media']=='b'
    back()
    for mode in ["Table","Sidebar","Grid"]:
        button(mode).click()
        choose("Unstarted")
        expect(page.locator(".hero .path")).to_contain_text("Season 2")
        assert command("library_detail")["media"]=="b"
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
        back()
    print("Selected a specific installation by folder and alias in all layouts")

    choose("Garden")
    expect(button("Choose a copy to play")).to_be_visible()
    button("Season 1 · 1.0").click()
    expect(page.locator(".hero .path")).to_contain_text("Season 1")
    button("Season 2 · 2.0").click()
    expect(page.locator(".hero .path")).to_contain_text("Season 2")
    page.locator(".hero .play").click()
    page.wait_for_function("window.requests.some(r=>r.op==='launch' && r.installation==='B') && !window.testLibrary.busy")
    button("History").click()
    expect(page.locator(".detail-body")).to_contain_text("321 sec confirmed")
    button("Use as primary").click()
    expect(button("Clear primary")).to_be_enabled()
    back()
    choose("Garden")
    expect(page.locator(".hero .path")).to_contain_text("Season 2")
    button("Show separately in Library").click()
    expect(button("Group in Library")).to_be_enabled()
    back()
    expect(cards).to_have_count(2)
    choose("Hidden reference")
    button("Use automatic grouping").click()
    expect(button("Show separately in Library")).to_be_enabled()
    back()
    search.fill("Garden")
    expect(cards).to_have_count(1)
    print("Preserved cross-page selection, launch ID, history, preference and split/reset")

    choose("Return.exe")
    expect(page.locator(".hero .path")).to_contain_text("Return-pc")
    page.locator(".hero .play").click()
    page.wait_for_function("window.requests.some(r=>r.op==='launch' && r.installation==='C2') && !window.testLibrary.busy")
    button("History").click()
    expect(page.locator(".history-filter select")).to_have_value("C2")
    expect(page.locator(".detail-body")).to_contain_text("321 sec confirmed")
    button("Main game · 0.3").click()
    expect(page.locator(".history-filter select")).to_have_value("C1")
    expect(page.locator(".detail-body")).not_to_contain_text("321 sec confirmed")
    page.locator(".history-filter select").select_option("")
    expect(page.locator(".detail-body")).to_contain_text("321 sec confirmed")
    button("Overview").click()
    button("Return · 1.5").click()
    button("Use 1.5").click()
    expect(page.get_by_label("Played-through release")).to_have_value("1.5")
    button("Discard unsaved rating and progress").click()
    page.locator(".layout-options summary").click()
    part = page.get_by_label("Part label",exact=True)
    part.fill("Return preview")
    expect(page.locator(".part-picker")).to_have_attribute("data-unsaved-edit","true")
    button("Save label").click()
    expect(button("Return preview · 1.5")).to_be_visible()
    expect(button("Undo last change")).to_be_enabled()
    button("Undo last change").click()
    expect(button("Return · 1.5")).to_be_visible()
    expect(page.locator("[data-unsaved-edit=true]")).to_have_count(0)
    back()
    print("Secondary launcher and its own history, version and reversible part labels passed")

    choose("Compass")
    page.locator(".layout-options summary").click()
    page.get_by_placeholder("Title or folder").fill("Beacon")
    page.get_by_label("Entry to group with").select_option("e")
    button("Group these entries").click()
    expect(page.locator(".part-picker .variants button")).to_have_count(2)
    expect(button("Show this entry separately")).to_be_enabled()
    back()
    search.fill("")
    expect(cards).to_have_count(3)
    choose("Compass")
    page.locator(".layout-options summary").click()
    button("Show this entry separately").click()
    expect(button("Undo last change")).to_be_enabled()
    back()
    search.fill("")
    expect(cards).to_have_count(4)
    choose("Compass")
    page.locator(".layout-options summary").click()
    button("Restore automatic grouping").click()
    expect(button("Undo last change")).to_be_enabled()
    print("Manual grouping, separation and reset persisted to the fixture")

    rating=page.locator('.media-page input[type=number]').first
    rating.fill("8")
    expect(page.locator(".media-page")).to_have_attribute("data-unsaved-edit","true")
    page.evaluate("window.testLibrary.refresh(false,['d'])")
    expect(rating).to_have_value("8")
    page.evaluate("window.failWrite=true")
    button("Save rating").click()
    expect(page.locator(".media-page")).to_contain_text("Synthetic write failed")
    expect(rating).to_have_value("8")
    expect(page.locator(".media-page")).to_have_attribute("data-unsaved-edit","true")
    page.evaluate("window.failWrite=false")
    button("Save rating").click()
    expect(page.locator(".media-page")).to_contain_text("Rating 8/10")
    expect(page.locator("[data-unsaved-edit=true]")).to_have_count(0)
    assert command("desktop_tracking")["queue_only"]
    back()
    choose("Compass")
    expect(rating).to_have_value("8")
    assert page.evaluate("window.testLibrary.syncing")
    print("Dirty form, failed save, queue-only retry, pending receipt and reopen during stalled sync passed")

MATCH_FIXTURE = r"""async () => {
  const {entries,media}=window.model;
  const A=media.find(g=>g.id==='a'), B=media.find(g=>g.id==='b'), C=media.find(g=>g.id==='c');
  A.identity.local=true;
  A.accountNeedsDetails=true;
  A.accountProviders=["F95"];
  B.f95Lookup="review";
  C.identity={id:'202',title:'The Harbor',creator:'Storm Studio',state:'confirmed',confirmed:true,local:true};
  const D=media.find(g=>g.id==='d');
  D.providers=[{provider:'VNDB',id:'v312'}];
  D.accountNeedsDetails=true;
  D.accountProviders=["VNDB"];
  for (const [id,version,folder] of [['C3','1.2','Confirmed'], ['C4','0.8','Recorded']]) {
    const entry=structuredClone(entries.find(e=>e.id==='C1'));
    Object.assign(entry,{id,version,path:'X:/fixtures/The Harbor/'+folder,launcher:'X:/fixtures/The Harbor/'+folder+'/Harbor.exe'});
    entries.push(entry);
    C.installations.push(id);
  }
  const rows=window.lookups=[];
  function install(id,reason,threadId,title,creator,saved=false) {
    const row=entries.find(e=>e.id===id);
    const thread={id:threadId,title,creator};
    const fileIdentity={title:row.detectedTitle,creator,source:'config.name',hints:[],conflictingTitles:[]};
    row.f95Reason=reason;
    row.f95Work=thread;
    row.details.fileIdentity=fileIdentity;
    rows.push({installation:id,evidence:'etag-'+id,media:row.media,path:row.path,title:row.detectedTitle,
      version:row.version,engine:'RenPy',thread,savedThread:saved?threadId:null,reason,recordedChoices:[],
      fileIdentity,candidates:[thread],queries:[{term:row.detectedTitle,field:'forum',pages:1,results:1,limited:false}],
      failure:null});
  }
  install('A','confirmed_thread','101','Garden','Studio');
  install('B','filename_match','101','Garden','Studio');
  install('C1','bundled_thread','202','The Harbor','Storm Studio');
  install('C2','filename_match','303','Harbor Returns','Storm Studio');
  install('C3','confirmed_thread','202','The Harbor','Storm Studio');
  install('C4','recorded_link','202','The Harbor','Storm Studio',true);
  const competing=[
    {id:'102',title:'Garden II',creator:'Meadow Studio'},
    {id:'103',title:'Secret Garden',creator:'Flower Studio'},
    {id:'104',title:'Garden Story',creator:'Another Studio'}
  ];
  const saved=rows.find(r=>r.installation==='B');
  saved.candidates.push(...competing.slice().reverse());
  entries.find(e=>e.id==='B').f95Candidates=[
    {...saved.thread,clues:['Exact title','Developer matches the package'],listedVersion:'v2.0'},
    {...competing[0],clues:['Listing omits a sequel number'],listedVersion:'v1.3'},
    {...competing[1],creator:'Old Studio',clues:['Stale listing'],listedVersion:'stale'},
    competing[2]
  ];
  window.checkedAccount=0;
  window.testLibrary.linkInstalled=async()=>{window.checkedAccount++};
  await window.testLibrary.refresh();
}"""

def check_matches(page):
    # A fresh page makes this scenario independent of the editor interactions.
    page.reload()
    page.wait_for_function("document.querySelector('#app').__vue_app__ && !document.body.innerText.includes('Opening OmniList Desktop')")
    page.evaluate(FIXTURE)
    page.evaluate(MATCH_FIXTURE)
    cards=page.locator(".game-row .game-title")
    quick=page.get_by_label("Quick view",exact=True)
    def button(name):
        return page.get_by_role("button",name=name,exact=True)
    def check_count(control,mode,titles):
        expect(control.locator('option[value="'+mode+'"]')).to_have_text(re.compile(r"\("+str(len(titles))+r"\)\s*$"))
        control.select_option(mode)
        expect(cards).to_have_count(len(titles))
        labels=cards.all_text_contents()
        assert all(sum(t in label for label in labels)==1 for t in titles),(mode,titles,labels)
    def quick_counts(linked,review,unlinked):
        for mode,titles in [("match-linked",linked),("match-review",review),("match-unlinked",unlinked)]:
            check_count(quick,mode,titles)
        quick.select_option("")
    def last_review(mode,copy,thread,evidence=None):
        request=page.evaluate("window.requests.filter(r=>r.op==='f95_review_thread').at(-1)")
        expected={"op":"f95_review_thread","installation":copy,"reference":thread,"mode":mode,"evidence":evidence or "etag-"+copy}
        if mode=="confirm":
            expected["reviewToken"]=page.evaluate("window.lastProof.token")
        assert request==expected,request
    quick_counts(["Compass"],["Garden","The Harbor"],["Beacon"])
    button("Show each release").click()
    quick_counts(["Garden","Compass"],["Garden","The Harbor"],["Beacon"])
    button("Group related releases").click()
    button("Diagnostics").click()
    detail=page.get_by_label("Page details",exact=True)
    options=page.evaluate(r"""async () => {
      const quick=document.querySelector('select[aria-label="Quick view"]');
      const results={counts:0,failures:[]};
      const set=async (el,value)=>{
        el.value=value;
        el.dispatchEvent(new Event('change',{bubbles:true}));
        await Promise.resolve();
      };
      for (const view of Array.from(quick.options).filter(o=>!o.disabled).map(o=>o.value)) {
        await set(quick,view);
        for (const select of document.querySelectorAll('#page-diagnostics select')) {
          const choices=Array.from(select.options)
            .filter(o=>o.value && !o.disabled).map(o=>[o.value,Number(o.textContent.match(/\((\d+)\)\s*$/)[1])]);
          for (const [value,expected] of choices) {
            await set(select,value);
            const shown=document.querySelectorAll(".game-row .game-title").length;
            results.counts++;
            if (expected!==shown)
              results.failures.push([view,select.getAttribute("aria-label"),value,expected,shown]);
            await set(select,"");
          }
        }
      }
      await set(quick,"");
      return results;
    }""")
    assert options["counts"] > 0
    assert not options["failures"],options["failures"]
    print("Checked",options["counts"],"quick view and diagnostic combinations against rendered rows")
    quick.select_option("multiple")
    check_count(detail,"with-data",["The Harbor"])
    detail.select_option("")
    quick.select_option("")
    check_count(detail,"with-data",["Garden","The Harbor","Beacon"])
    quick_counts([],["Garden","The Harbor"],["Beacon"])
    check_count(detail,"without-data",["Garden","Compass"])
    quick_counts(["Garden","Compass"],[],[])
    check_count(detail,"source-suggested",["Garden"])
    quick_counts([],["Garden"],[])
    check_count(detail,"source-confirmed",["Garden","The Harbor"])
    check_count(detail,"unbound",[])
    detail.select_option("")
    expect(cards).to_have_count(4)
    button("Diagnostics").click()
    print("Linked / Needs review / Unlinked and page diagnostics matched all displayed cards")

    quick.select_option("match-review")
    page.get_by_role("button",name=re.compile("^Choose between F95 matches")).click()
    expect(quick).to_have_value("queue-multiple")
    expect(cards.filter(has_text="Garden")).to_have_count(1)
    # The search hits the already linked sibling. The action in this
    # particular quick view must still land on the unresolved part.
    search = page.get_by_label("Search titles and aliases",exact=True)
    search.fill("Season 1")
    expect(cards).to_have_count(1)
    cards.filter(has_text="Garden").click()
    expect(page.locator(".hero .path")).to_contain_text("Season 2")
    section=page.locator('section[aria-label="Match review"]')
    expect(section).to_contain_text("F95 #101")
    expect(section).to_contain_text("Already linked to another installation")
    expect(section.get_by_role("button",name=re.compile("^View Garden"))).to_be_enabled()
    expect(section).to_contain_text("Installed version · 2.0")
    expect(section).to_contain_text("Listed version v2.0 · Exact title · Developer matches the package")
    expect(section).to_contain_text("Listed version v1.3 · Listing omits a sequel number")
    expect(section).to_contain_text("Secret Garden · Old Studio")
    assert not page.evaluate("window.requests.some(r=>r.op==='f95_discovery')")
    expect(section.get_by_role("button",name=re.compile("^Confirm match"))).to_have_count(0)
    section.get_by_role("button",name="Open F95 #102",exact=True).click()
    assert page.evaluate("window.openedF95") == "102"
    expect(section.get_by_text("Garden Story",exact=False)).to_have_count(0)
    section.get_by_role("button",name="Show all 4 listings",exact=True).click()
    section.get_by_role("button",name=re.compile("^Select F95 #104")).click()
    expect(section.get_by_role("button",name="Confirm match with F95 #104")).to_be_enabled()
    assert not page.evaluate("window.requests.some(r=>r.op==='f95_review_thread')")
    section.get_by_role("button",name="Review F95 matches",exact=True).click()
    discovery=page.locator(".discovery-copy")
    expect(discovery).to_have_count(1)
    expect(discovery.first).to_contain_text("Season 2")
    expect(discovery.first).not_to_contain_text("Stale listing")
    discovery.get_by_role("button",name="Preview #102").click()
    proof=discovery.locator(".record")
    expect(proof).to_contain_text("Garden II · Meadow Studio")
    expect(proof).to_contain_text("Listed version v1.3 · Listing omits a sequel number")
    expect(proof).to_contain_text("combine a placeholder with the verified F95 page")
    expect(proof).to_contain_text("Ratings, progress and saves stay unchanged")
    last_review("preview","B","102")
    assert page.evaluate("window.requests.filter(r=>r.op==='f95_discovery').map(r=>r.media)")==[["b"]]
    expect(discovery.get_by_role("list",name="Returned F95 threads").locator("li").first).to_contain_text("Garden II")
    button("Preview #103").click()
    expect(proof).to_contain_text("Secret Garden · Flower Studio")
    expect(proof).not_to_contain_text("Stale listing")
    last_review("preview","B","103")
    button("Cancel").click()
    before=page.evaluate("window.requests.length")
    page.evaluate("window.delayPreview=true")
    button("Review suggestion").click()
    page.wait_for_function("!!window.finishPreview")
    button("Cancel").click()
    page.evaluate("window.delayPreview=false;window.finishPreview()")
    expect(button("Confirm work link")).to_have_count(0)
    assert page.evaluate("base=>window.requests.slice(base).map(r=>r.op)",before)==["f95_review_thread"]
    page.evaluate("window.noProof=true")
    button("Review suggestion").click()
    expect(page.locator(".f95-review")).to_contain_text("could not verify the preview")
    expect(button("Confirm work link")).to_have_count(0)
    expect(discovery.locator("input")).to_have_count(0)
    page.evaluate("window.noProof=false;window.rejectEnrichment=true")
    button("Review suggestion").click()
    expect(proof).to_contain_text("Garden · Studio")
    expect(proof).to_contain_text("saves a local link")
    button("Cancel").click()
    page.evaluate("window.rejectEnrichment=false")
    print("Ranked alternatives, authorized detail, stale clue suppression, scoped reads, cancellation and missing proof passed")
    expect(button("Undo confirmation")).to_have_count(0)
    expect(button("Review suggestion")).to_be_enabled()
    button("Review suggestion").click()
    expect(button("Confirm work link")).to_be_enabled()
    last_review("preview","B","101")
    page.evaluate("async()=>{await window.testLibrary.refresh(false,['d'])}")
    assert page.evaluate("window.requests.filter(r=>r.op==='f95_discovery').length")==1
    page.evaluate("async()=>{window.lookups.find(r=>r.installation==='B').evidence='fresh'; await window.testLibrary.refresh()}")
    expect(button("Confirm work link")).to_be_disabled()
    button("Cancel").click()
    button("Review suggestion").click()
    expect(button("Confirm work link")).to_be_enabled()
    print("Stale candidate proof blocked confirmation after refresh")
    last_review("preview","B","101",evidence="fresh")
    expect(discovery.first).to_contain_text("Garden · Studio")
    button("Confirm work link").click()
    expect(button("Undo confirmation")).to_be_enabled()
    last_review("confirm","B","101",evidence="fresh")
    expect(discovery.first).to_contain_text("stops Desktop from choosing it again automatically")
    assert page.evaluate("window.checkedAccount")==1
    button("← Back to Library").click()
    search.fill("")
    quick_counts(["Garden","Compass"],["The Harbor"],["Beacon"])
    print("Review opened the unconfirmed sibling, previewed its saved candidate and moved only that family to Linked")

    quick.select_option("match-review")
    cards.filter(has_text="The Harbor").click()
    expect(page.locator(".hero .path")).to_contain_text("Return-pc")
    expect(section).to_contain_text("F95 #303")
    section.get_by_role("button",name="Review F95 matches").click()
    expect(discovery).to_have_count(4)
    expect(discovery.first).to_contain_text("Return-pc")
    expect(button("Undo confirmation")).to_have_count(1)
    expect(discovery.filter(has_text="Confirmed").get_by_role("button",name="Undo confirmation")).to_be_enabled()
    expect(discovery.filter(has_text="Recorded").get_by_role("button",name="Undo confirmation")).to_have_count(0)
    expect(discovery.filter(has_text="The_Harbor-0.3").get_by_role("button",name="Undo confirmation")).to_have_count(0)
    button("Review suggestion").click()
    expect(button("Confirm work link")).to_be_enabled()
    expect(discovery.first).to_contain_text("Harbor Returns · Storm Studio")
    last_review("preview","C2","303")
    button("Confirm work link").click()
    expect(button("Undo confirmation")).to_have_count(2)
    last_review("confirm","C2","303")
    discovery.filter(has_text="Return-pc").get_by_role("button",name="Undo confirmation").click()
    expect(button("Review suggestion")).to_be_enabled()
    expect(button("Undo confirmation")).to_have_count(1)
    last_review("undo","C2","303")
    assert page.evaluate("window.checkedAccount")==2
    assert page.evaluate("window.lookups.filter(r=>r.media==='c').map(r=>r.reason)") == [
        "bundled_thread","filename_match","confirmed_thread","recorded_link"]
    print("Exact secondary copy, filename match with full thread, preview, confirm and eligible undo passed")

    # A capped search can return a useful listing with a different release version.
    page.reload()
    page.wait_for_function("document.querySelector('#app').__vue_app__ && !document.body.innerText.includes('Opening OmniList Desktop')")
    page.evaluate(FIXTURE)
    page.evaluate("""async()=>{
      const title='Beacon', candidate={id:'404',title,creator:'North Star',listedVersion:'v3.0'};
      Object.assign(window.model.media.find(m=>m.id==='e'),{f95Lookup:'interrupted',vndbLookup:'review'});
      const copy=window.model.entries.find(e=>e.id==='E');
      Object.assign(copy,{f95Reason:'search_limited',f95Limited:true,f95ReviewHit:candidate,f95Candidates:[candidate]});
      window.lookups=[{installation:'E',evidence:'etag-E',media:'e',path:copy.path,title,engine:'RenPy',
        version:copy.version,thread:null,savedThread:null,recordedChoices:[],reason:'search_limited',
        fileIdentity:{title,creator:null,source:'config.name',hints:[],conflictingTitles:[]},
        candidates:[candidate],queries:[{term:title,field:'forum',pages:3,results:45,limited:true}],failure:null}];
      await window.testLibrary.refresh();
    }""")
    quick.select_option("match-review")
    cards.filter(has_text="Beacon").click()
    expect(section).to_contain_text("Same title in a limited search. Compare F95 #404")
    expect(section).to_contain_text("Beacon · North Star")
    expect(section).to_contain_text("Listed version v3.0")
    page.evaluate("window.testLibrary.busy=true")
    section.get_by_role("button",name=re.compile("^Select F95 #404")).click()
    assert page.evaluate("window.lookups[0].thread===null")
    expect(discovery).to_have_count(0)
    confirm = section.get_by_role("button",name="Confirm match with F95 #404")
    expect(confirm).to_be_disabled()
    page.evaluate("window.testLibrary.busy=false")
    confirm.click()
    expect(page.locator("body")).to_contain_text("Confirmed F95 #404 for Beacon on this PC.")
    last_review("confirm","E","404")
    assert page.evaluate("window.requests.filter(r=>r.op==='f95_review_thread').map(r=>r.mode)")==["preview","confirm"]
    assert page.evaluate("window.lookups[0].thread.id")== "404"
    print("Capped search saved the chosen F95 match on the game page despite a different listed version")

def check_earlier_record(page):
    page.reload()
    page.wait_for_function("document.querySelector('#app').__vue_app__ && !document.body.innerText.includes('Opening OmniList Desktop')")
    page.evaluate(FIXTURE)
    page.evaluate("""async()=>{
      const {media,entries}=window.model;
      const game=media.find(m=>m.id==='d'), live=entries.find(e=>e.id==='D');
      const previous=structuredClone(game), earlier=structuredClone(live);
      Object.assign(game,{savesFound:true,displayTitle:'The Compass',
        identity:{state:'confirmed',id:'233',title:'The Compass',confirmed:true,local:true,titleSource:'f95'}});
      live.launchIdentity='saved-launch-key';
      Object.assign(previous,{id:'earlier',active:'old',installed:false,installState:'unavailable',
        installations:['old'],savesFound:true,accountTracked:false,accountTracking:null,accountStatus:null,
        rating:null,accountRating:null,identity:{state:'none',titleSource:'local'}});
      Object.assign(earlier,{id:'old',media:'earlier',available:false,packageTitleDeclared:false});
      earlier.details.titleSource='launcher stem';
      media.unshift(previous);
      entries.unshift(earlier);
      await window.testLibrary.refresh();
    }""")
    def button(name):
        return page.get_by_role("button",name=name,exact=True)
    quick=page.get_by_label("Quick view",exact=True)
    search=page.get_by_label("Search titles and aliases",exact=True)
    cards=page.locator(".game-row .game-title")
    status=page.locator(".library-page .page-heading p[role=status]")
    def back():
        page.locator(".media-page > button").first.click()
        expect(page.locator(".media-page")).to_have_count(0)
    search.fill("Compass")
    expect(cards).to_have_count(1)
    expect(cards.first).to_contain_text("The Compass")
    expect(cards.first).not_to_contain_text("copies")
    expect(status).to_contain_text("1 installed")
    expect(status).to_contain_text("1 linked")
    for key,count in [("related",0),("multiple",0),("match-linked",1),("match-review",0),("match-unlinked",0),
                      ("unavailable",1),("history",1)]:
        quick.select_option(key)
        expect(cards).to_have_count(count)
        if key in ("unavailable","history"):
            expect(status).to_contain_text("0 installed")
            expect(status).to_contain_text("1 unlinked")
    quick.select_option("")
    button("Show each release").click()
    expect(cards).to_have_count(2)
    expect(status).to_contain_text("1 unlinked")
    button("Group related releases").click()
    cards.first.click()
    expect(page.locator(".part-picker")).to_contain_text("Same installation folder and launcher")
    expect(button("Use as primary")).to_have_count(0)
    page.locator(".hero .play").click()
    page.wait_for_function("window.requests.some(r=>r.op==='launch' && r.installation==='D') && !window.testLibrary.busy")
    button("History").click()
    expect(page.locator(".detail-body")).to_contain_text("321 sec confirmed")
    button("Earlier record · Compass").click()
    expect(page.locator(".hero .play")).to_be_disabled()
    button("History").click()
    expect(page.locator(".detail-body")).not_to_contain_text("321 sec confirmed")
    button("Installed · 0.2").click()
    expect(page.locator(".hero .play")).to_be_enabled()
    page.locator(".layout-options summary").click()
    button("Show this entry separately").click()
    expect(button("Restore automatic grouping")).to_be_enabled()
    back()
    expect(cards).to_have_count(2)
    cards.filter(has_text="The Compass").click()
    page.locator(".layout-options summary").click()
    button("Restore automatic grouping").click()
    expect(button("Earlier record · Compass")).to_be_enabled()
    back()
    expect(cards).to_have_count(1)
    assert page.evaluate("""() => {
      const changes=window.requests.filter(r=>r.op==='library_part');
      return changes.length===2 && changes.every(r=>r.edits.length===1 && r.edits[0].installation==='D') &&
        !window.requests.some(r=>r.op==='launch' && r.installation!=='D');
    }""")
    print("Earlier launcher record grouped once, installed link intact, offline and save filters preserved, separate histories and reversible split passed")

def check_offline_preference(page):
    page.reload()
    page.wait_for_function("document.querySelector('#app').__vue_app__ && !document.body.innerText.includes('Opening OmniList Desktop')")
    page.evaluate(FIXTURE)
    page.evaluate("""async () => {
      // Two retained local records share one account card. The preferred
      // installation still owns its original history after it goes offline.
      const game=model.media.find(m=>m.id==='c');
      const copy=model.entries.find(e=>e.id==='C2');
      game.localMediaIds=['c','c-old'];
      game.primaryChosen=true;
      copy.media='c-old';
      copy.available=false;
      copy.partView={family:null,label:'Harbor return',preferred:true};
      copy.sessions.push({id:'prior',started:'2024-01-02 12:34',seconds:789,state:'confirmed'});
      await testLibrary.refresh();
    }""")
    def button(name):
        return page.get_by_role("button",name=name,exact=True)
    def open_card():
        page.locator(".game-row .game-title").filter(has_text="The Harbor").click()
        expect(page.locator(".media-page")).to_be_visible()
    def back():
        page.locator(".media-page > button").first.click()
        expect(page.locator(".media-page")).to_have_count(0)
    def play_only(copy):
        n=page.evaluate("requests.filter(r=>r.op==='launch').length")
        play.click()
        page.wait_for_function("n=>requests.filter(r=>r.op==='launch').length>n && !testLibrary.busy",arg=n)
        assert page.evaluate("requests.filter(r=>r.op==='launch').at(-1).installation")==copy
    play=page.locator(".hero .play")
    choose=button("Choose a copy to play")
    online=page.locator(".variants button").filter(has_text="0.3")
    offline=button("Harbor return · 1.5 · Offline")
    open_card()
    expect(offline).to_be_enabled()
    expect(choose).to_be_visible()
    expect(page.locator(".hero")).to_contain_text("Your preferred copy is offline")
    expect(play).to_have_count(0)
    choose.click()
    expect(online).to_be_focused()
    offline.click()
    expect(play).to_be_disabled()
    expect(page.locator(".hero")).to_contain_text("This installation is unavailable")
    button("History").click()
    expect(page.locator(".history-filter select")).to_have_value("C2")
    expect(page.locator(".detail-body")).to_contain_text("789 sec confirmed")
    online.click()
    expect(page.locator(".history-filter select")).to_have_value("C1")
    expect(page.locator(".detail-body")).not_to_contain_text("789 sec confirmed")
    play_only("C1")
    back()
    open_card()
    expect(choose).to_be_visible()
    page.evaluate("async()=>{model.entries.find(e=>e.id==='C2').available=true;await testLibrary.refresh()}")
    expect(button("Clear primary")).to_be_visible()
    play_only("C2")
    # An explicit selection cannot silently fall back on the next refresh.
    online.click()
    page.evaluate("async()=>{model.entries.find(e=>e.id==='C1').available=false;await testLibrary.refresh()}")
    expect(play).to_be_disabled()
    expect(page.locator(".hero")).to_contain_text("This installation is unavailable")
    back()
    # The same ownership rule applies when the offline entry belongs to
    # another page in a manually grouped family, not just the open page.
    page.evaluate("""async()=>{
      const late=model.media.find(m=>m.id==='b');
      late.localMediaIds=['b','b-old'];
      late.installed=false;
      late.installState='unavailable';
      const a=model.entries.find(e=>e.id==='A'), b=model.entries.find(e=>e.id==='B');
      a.partView={family:'garden',label:null,preferred:false};
      b.partView={family:'garden',label:'Later story',preferred:true};
      b.media='b-old';
      b.available=false;
      await testLibrary.refresh();
    }""")
    page.locator(".game-row .game-title").filter(has_text="Garden").click()
    expect(choose).to_be_visible()
    first=button("Season 1 · 1.0")
    first.click()
    expect(page.locator(".hero .path")).to_contain_text("Season 1")
    button("Later story · 2.0 · Offline").click()
    expect(page.locator(".hero .path")).to_contain_text("Season 2")
    expect(play).to_be_disabled()
    first.click()
    expect(page.locator(".hero .path")).to_contain_text("Season 1")
    play_only("A")
    assert page.evaluate("requests.filter(r=>r.op==='launch').map(r=>r.installation)")==["C1","C2","A"]
    assert not page.evaluate("requests.some(r=>['library_part','configure','set_active'].includes(r.op))")
    print("Offline opening preference required explicit selection, preserved merged history and recovered without rewriting the choice")

def check_launcher(page):
    page.reload()
    page.wait_for_function("document.querySelector('#app').__vue_app__ && !document.body.innerText.includes('Opening OmniList Desktop')")
    page.evaluate(FIXTURE)
    paths = page.evaluate("""async () => {
      const paths = {};
      for (const copy of model.entries.filter(e=>['D','E'].includes(e.id))) {
        const pair=['x86','x64'].map(dir=>copy.path+'/'+dir+'/Game.exe');
        paths[copy.id]=copy.details.launchers=pair;
        copy.launcher=copy.id==='D'?null:pair[0];
        copy.details.launcherChosen=false;
      }
      window.launched=[];
      window.configureLauncher = r => {
        const copy=model.entries.find(e=>e.id===r.installation);
        if (window.failWrite) throw 'Synthetic launcher save failed';
        if (window.clearChoice) {
          window.clearChoice=false;
          copy.launcher=null;
          copy.details.launcherChosen=false;
        }
        if (r.expected_launcher!==(copy.launcher||'')) throw 'Your launcher choice changed. Refresh before saving.';
        if (r.reset_launcher) {
          if (!copy.details.launcherChosen || 'launcher' in r) throw 'Invalid reset';
          copy.launcher=copy.id==='D'?null:copy.details.launchers[0];
        } else {
          if (!copy.details.launchers.includes(r.launcher)) throw 'Unknown launcher';
          copy.launcher=r.launcher;
        }
        copy.details.launcherChosen=!r.reset_launcher;
        return true;
      };
      await testLibrary.refresh();
      return paths;
    }""")
    def button(text):
        return page.get_by_role("button",name=text,exact=True)
    def submit(installation,expected,launcher=None):
        before = page.evaluate("requests.filter(r=>r.op==='configure').length")
        button("Use launcher" if launcher else "Reset launcher").click()
        page.wait_for_function("n=>requests.filter(r=>r.op==='configure').length>n && !testLibrary.busy",arg=before)
        writes = page.evaluate("requests.filter(r=>r.op==='configure')")
        change = {"launcher":launcher} if launcher else {"reset_launcher":True}
        assert len(writes)==before+1 and writes[-1]=={
            "op":"configure","installation":installation,"expected_launcher":expected,**change
        },writes
    def play(installation,launcher):
        before = page.evaluate("launched.length")
        page.locator(".hero .play").click()
        page.wait_for_function("n=>launched.length>n && !testLibrary.busy",arg=before)
        starts = page.evaluate("launched")
        assert len(starts)==before+1 and starts[-1]=={"installation":installation,"launcher":launcher},starts
        assert page.evaluate("requests.filter(r=>r.op==='launch').at(-1)") == {"op":"launch","installation":installation}
    cards=page.locator(".game-row .game-title")
    cards.filter(has_text="Compass").click()
    picker=page.get_by_label("Native launcher",exact=True)
    panel=page.get_by_role("region",name="Launcher for this copy")
    first,second=paths["D"]
    expect(page.locator(".hero .play")).to_have_count(0)
    button("Choose launcher").click()
    expect(picker).to_be_focused()
    expect(picker).to_have_value("")
    expect(button("Use launcher")).to_be_disabled()
    expect(picker.locator("option")).to_have_text(["Choose a launcher",re.compile("x86.*Game.exe"),re.compile("x64.*Game.exe")])
    picker.select_option(second)
    page.evaluate("window.failWrite=true")
    submit("D","",second)
    expect(page.locator("body")).to_contain_text("Synthetic launcher save failed")
    expect(picker).to_have_value(second)
    expect(panel).to_have_attribute("data-unsaved-edit","true")
    expect(button("Use launcher")).to_be_enabled()
    expect(page.locator(".hero .play")).to_have_count(0)
    button("History").click()
    expect(page.locator("body")).to_contain_text("Save or discard your edits before changing sections.")
    expect(picker).to_have_value(second)
    assert not page.evaluate("launched.length")
    page.evaluate("window.failWrite=false")
    submit("D","",second)
    expect(panel).not_to_have_attribute("data-unsaved-edit","true")
    expect(picker).to_have_value(second)
    expect(button("Use launcher")).to_be_disabled()
    expect(button("Reset launcher")).to_be_visible()
    play("D",second)
    picker.select_option(first)
    submit("D",second,first)
    play("D",first)
    picker.select_option(second)
    # A second writer clears the choice after the form was filled. The stale
    # submission cannot silently win or let the user retry against the wrong file.
    page.evaluate("window.clearChoice=true")
    submit("D",first,second)
    expect(panel).to_contain_text("The launcher changed")
    expect(picker).to_be_disabled()
    expect(picker).to_have_value(second)
    expect(button("Use launcher")).to_be_disabled()
    button("Discard launcher change").click()
    expect(picker).to_have_value("")
    expect(picker).to_be_enabled()
    picker.select_option(first)
    submit("D","",first)
    submit("D",first)
    expect(button("Choose launcher")).to_be_visible()
    expect(picker).to_have_value("")
    expect(button("Reset launcher")).to_have_count(0)
    expect(panel).not_to_have_attribute("data-unsaved-edit","true")

    # Another installation has an original engine default. Reset must restore
    # it instead of leaving this copy unplayable or transferring the first choice.
    page.locator(".media-page > button").first.click()
    cards.filter(has_text="Beacon").click()
    button("Manage installations").click()
    default,alternate=paths["E"]
    expect(picker).to_have_value(default)
    picker.select_option(alternate)
    submit("E",default,alternate)
    page.locator(".media-page > button").first.click()
    cards.filter(has_text="Beacon").click()
    button("Manage installations").click()
    expect(picker).to_have_value(alternate)
    page.evaluate("window.failWrite=true")
    submit("E",alternate)
    expect(page.locator("body")).to_contain_text("Synthetic launcher save failed")
    expect(picker).to_have_value(alternate)
    expect(button("Reset launcher")).to_be_enabled()
    page.evaluate("window.failWrite=false")
    play("E",alternate)
    submit("E",alternate)
    expect(picker).to_have_value(default)
    expect(picker).to_be_enabled()
    expect(button("Reset launcher")).to_have_count(0)
    play("E",default)
    assert page.evaluate("launched.length")==4
    print("Launcher focus, duplicate names, failed saves, stale selection, exact Play targets and both reset modes passed")

def check_named_series(page):
    page.reload()
    page.wait_for_function("document.querySelector('#app').__vue_app__ && !document.body.innerText.includes('Opening OmniList Desktop')")
    page.evaluate(FIXTURE)
    page.evaluate("""async()=>{
      const {media,entries}=window.model;
      const game=media.find(m=>m.id==='d'), copy=entries.find(e=>e.id==='D');
      media.length=entries.length=0;
      function add(id,title,exe,folder,version,declared=true,other={}) {
        const path='X:/fixtures/'+folder, launcher=path+'/'+exe+'.exe';
        media.push({...structuredClone(game),id,title,installations:[id],active:id,version,accountTracking:id,...other});
        entries.push({...structuredClone(copy),id,media:id,title,detectedTitle:title,path,launcher,version,
          packageTitleDeclared:declared,versions:version?[version]:[],details:{...copy.details,launchers:[launcher]}});
      }
      add('r1','Valley Of Lanterns','ValleyOfLanterns','Valley Of Lanterns/ValleyOfLanterns-1.0-pc','1.0');
      add('r2','Valley Of Lanerns II','ValleyOfLanernsII','Valley Of Lanterns/ValleyOfLanernsII-2.0-pc','2.0');
      add('m1','RiverChronicles','RiverChronicles','RiverChronicles/Base/RiverChronicles-win','0.1');
      add('m2','RiverChronicles_Origins','RiverChronicles_Origins','RiverChronicles/RiverChronicles_Origins-Episode_2-win','Episode_2',
        true,{displayTitle:'River Chronicles - Origins',identity:{state:'confirmed',id:'345',confirmed:true,local:true,title:'River Chronicles - Origins'}});
      add('s1','City Lights Season 1','CityLightsS1-32','Winter Skies __ City Lights/City Lights Season 1',null,false);
      add('s2','CityLights2','CityLights2','Winter Skies __ City Lights/City_Lights_S2E7/CityLights2-S2E7-pc',null,false);
      await window.testLibrary.refresh();
    }""")
    def button(name):
        return page.get_by_role("button",name=name,exact=True)
    def back():
        page.locator(".media-page > button").first.click()
        expect(page.locator(".media-page")).to_have_count(0)
    cards=page.locator(".game-row .game-title")
    quick=page.get_by_label("Quick view",exact=True)
    expect(cards).to_have_count(3)
    quick.select_option("match-review")
    expect(cards).to_have_count(1)
    expect(cards.first).to_contain_text("River Chronicles")
    quick.select_option("related")
    expect(cards).to_have_count(3)
    for title,first,second,id in [
        ("Valley Of Lanterns","Main game · 1.0","Part II · 2.0","r2"),
        ("River Chronicles","Main game · 0.1","Origins · Episode 2","m2"),
        ("City Lights","Season 1 · Unknown version","Season 2 · Episode 7 · Unknown version","s2"),
    ]:
        cards.filter(has_text=title).click()
        expect(button("Choose a copy to play")).to_be_visible()
        button(second).click()
        page.locator(".hero .play").click()
        page.wait_for_function("id=>window.requests.some(r=>r.op==='launch' && r.installation===id) && !window.testLibrary.busy",arg=id)
        button("History").click()
        expect(page.locator(".detail-body")).to_contain_text("321 sec confirmed")
        button(first).click()
        button("History").click()
        expect(page.locator(".detail-body")).not_to_contain_text("321 sec confirmed")
        back()
    assert page.evaluate("window.requests.filter(r=>r.op==='launch').map(r=>r.installation)") == ["r2","m2","s2"]
    cards.filter(has_text="River Chronicles").click()
    button("Origins · Episode 2").click()
    button("Use as primary").click()
    expect(button("Clear primary")).to_be_enabled()
    back()
    cards.filter(has_text="River Chronicles").click()
    expect(button("Origins · Episode 2")).to_have_attribute("aria-current","true")
    expect(page.locator(".hero .play")).to_be_enabled()
    page.locator(".layout-options summary").click()
    button("Show this entry separately").click()
    expect(button("Restore automatic grouping")).to_be_enabled()
    back()
    quick.select_option("")
    expect(cards).to_have_count(4)
    cards.filter(has_text="River Chronicles - Origins").click()
    page.locator(".layout-options summary").click()
    button("Restore automatic grouping").click()
    expect(button("Origins · Episode 2")).to_have_attribute("aria-current","true")
    print("Shared folder evidence, three independent part launches, separate histories, preference and reversible split passed")

def check_f95_review(page):
    def button(name):
        return page.get_by_role("button",name=name,exact=True)
    page.reload()
    page.wait_for_function("document.querySelector('#app').__vue_app__ && !document.body.innerText.includes('Opening OmniList Desktop')")
    page.evaluate(FIXTURE)
    page.evaluate(MATCH_FIXTURE)
    page.evaluate("""async()=>{
      const b=window.model.media.find(g=>g.id==='b');
      b.localMediaIds=['b','b-old'];
      const row=window.lookups.find(r=>r.installation==='B');
      window.lookups.push({...row,media:'b-old',installation:'archived-copy',reason:'recorded_link',
        path:'X:/fixtures/Older/Second-copy',recordedChoices:['101'],savedThread:'101'});
      const winner=window.model.entries.find(e=>e.id==='B').f95Candidates[0];
      winner.creator='Older Studio';
      await window.testLibrary.refresh();
    }""")
    cards=page.locator(".game-row .game-title")
    page.get_by_label("Quick view",exact=True).select_option("match-review")
    cards.filter(has_text="Garden").click()
    section=page.locator('section[aria-label="Match review"]')
    expect(section).to_contain_text("Garden · Studio")
    expect(section).not_to_contain_text("Listed version v2.0")
    # Same ID, different developer. No stale choice is pasted into the manual form.
    section.get_by_role("button",name=re.compile("^Select F95 #103")).click()
    section.get_by_role("button",name="Confirm match with F95 #103").click()
    expect(section.get_by_role("alert")).to_contain_text("The listing or installation changed")
    expect(section.get_by_role("button",name="Confirm match with F95 #103")).to_have_count(0)
    assert page.evaluate("window.requests.filter(r=>r.op==='f95_discovery').map(r=>r.media)") == [["b","b-old"]]
    assert not page.evaluate("window.requests.some(r=>r.op==='f95_review_thread')")
    page.evaluate("""()=>{
      const row=window.lookups.find(r=>r.installation==='B');
      row.candidates=row.candidates.filter(c=>c.id!=='102');
    }""")
    section.get_by_role("button",name=re.compile("^Select F95 #102")).click()
    section.get_by_role("button",name="Confirm match with F95 #102").click()
    expect(section.get_by_role("alert")).to_contain_text("The listing or installation changed")
    assert not page.evaluate("window.requests.some(r=>r.op==='f95_review_thread')")
    section.get_by_role("button",name="Review F95 matches",exact=True).click()
    review=page.locator(".f95-review")
    expect(review).to_contain_text("Second-copy")
    expect(button("Preview #102")).to_have_count(0)
    expect(review.locator("input")).to_have_count(0)
    expect(button("Confirm work link")).to_have_count(0)
    page.evaluate("window.testLibrary.searchingF95=true")
    button("Link thread by URL or ID").click()
    review.get_by_label("F95 thread URL or ID").fill("910")
    button("Preview thread").click()
    expect(review.locator(".record")).to_contain_text("Unverified number")
    expect(review.locator(".record")).to_contain_text("saves a local link")
    expect(review.locator(".record")).not_to_contain_text("existing public page")
    expect(review.locator(".record")).to_contain_text("Only the F95 thread number goes to F95Checker")
    assert not page.evaluate("window.requests.some(r=>r.mode==='lookup')")
    button("Look up title").click()
    expect(review.locator(".record")).to_contain_text("Orchard Steps · Sun Studio")
    expect(review.locator(".record")).to_contain_text("F95Checker public listing · Listed version v8")
    expect(review.locator(".record")).to_contain_text("saves a local link")
    expect(button("Look up title")).to_have_count(0)
    assert page.evaluate("window.requests.filter(r=>r.mode==='lookup' && r.reference==='910').length") == 1
    button("Confirm work link").click()
    expect(button("Undo confirmation")).to_be_enabled()
    page.wait_for_function("window.checkedAccount===1")
    assert page.evaluate("window.requests.filter(r=>r.op==='f95_review_thread').at(-1).reviewToken===window.lastProof.token")
    button("Undo confirmation").click()
    expect(button("Review suggestion")).to_be_enabled()
    assert page.evaluate("!('reviewToken' in window.requests.filter(r=>r.op==='f95_review_thread').at(-1))")
    print("Exact merged scope, changed credit on handoff, manual number, concurrent lookup, local-only confirmation and undo passed")

    page.reload()
    page.wait_for_function("document.querySelector('#app').__vue_app__ && !document.body.innerText.includes('Opening OmniList Desktop')")
    page.evaluate(FIXTURE)
    page.evaluate(MATCH_FIXTURE)
    page.evaluate("""()=>{
      window.testLibrary.syncing=false;
      const copy=window.lookups.find(r=>r.installation==='B');
      const brief=window.model.entries.find(e=>e.id==='B');
      copy.rankedCandidates=structuredClone(brief.f95Candidates);
      brief.summary=true;
      delete brief.f95Candidates;
      window.linkView={known:true,counts:{},checkedAt:Date.now()/1000,rows:[
        {media:'b',title:'Garden',copies:1,identify:true,installed:['2.0'],evidence:[],references:[],
         installs:[{...copy,current:true,editable:true,confirmed:false,reason:'filename_match',
           choices:[{id:'101',title:'Earlier title',creator:'Earlier developer',reason:'catalog_search'}]}]}
      ]};
    }""")
    page.locator(".library-tools > summary").click()
    page.get_by_role("button",name=re.compile("^Review matches in results")).click()
    page.locator("article[data-media=b] .row-action button").click()
    modal=page.locator(".link-page dialog[open]")
    selected=modal.locator(".selection-preview")
    expect(modal).to_contain_text("Garden II")
    assert page.evaluate("window.requests.filter(r=>r.op==='f95_discovery').map(r=>r.media)")==[["b"]]
    earlier=modal.locator(".review-row").filter(has_text="Earlier title").get_by_role("button",name="Review ID")
    earlier.click()
    expect(selected).to_contain_text("Garden · Studio")
    expect(selected).not_to_contain_text("Earlier title")
    expect(selected).to_contain_text("Listed version v2.0")
    expect(selected).to_contain_text("combine a placeholder with the verified F95 page")
    modal.get_by_label("F95 ID or URL").fill("911")
    expect(selected).to_have_count(0)
    button("Check ID").click()
    expect(selected).to_contain_text("Unverified number")
    expect(selected).to_contain_text("saves a local link")
    assert not page.evaluate("window.requests.some(r=>r.mode==='lookup')")
    expect(selected).to_contain_text("Only the F95 thread number goes to F95Checker")
    page.evaluate("window.lookupError=true")
    button("Look up title").click()
    expect(modal).to_contain_text("F95Checker is temporarily unavailable")
    expect(selected).to_contain_text("Unverified number")
    expect(button("Confirm 911")).to_be_enabled()
    page.evaluate("window.lookupError=false")
    button("Look up title").click()
    expect(selected).to_contain_text("Orchard Steps · Sun Studio")
    expect(selected).to_contain_text("F95Checker public listing · Listed version v8")
    expect(selected).to_contain_text("saves a local link")
    expect(button("Look up title")).to_have_count(0)
    modal.get_by_label("F95 ID or URL").fill("912")
    expect(selected).to_have_count(0)
    assert not page.evaluate("window.requests.some(r=>r.mode==='confirm')")
    print("Explicit number lookup, unavailable provider, retry and changing the ID passed")
    earlier.click()
    expect(selected).to_contain_text("Garden · Studio")
    page.evaluate("window.lookups.find(r=>r.installation==='B').thread.creator='New Studio'")
    button("Confirm 101").click()
    expect(modal).to_contain_text("The listing or installation changed")
    expect(button("Confirm 101")).to_have_count(0)
    assert page.evaluate("window.checkedAccount")==0
    earlier.click()
    expect(selected).to_contain_text("Garden · New Studio")
    expect(selected).not_to_contain_text("Listed version v2.0")
    page.evaluate("""()=>{
      const row=window.linkView.rows[0];row.thread='101';
      Object.assign(row.installs[0],{confirmed:true,editable:false});
    }""")
    button("Confirm 101").click()
    expect(modal).to_have_count(0)
    assert page.evaluate("window.checkedAccount===1 && window.requests.filter(r=>r.op==='f95_review_thread').at(-1).reviewToken===window.lastProof.token")
    page.locator("article[data-media=b] details summary").click()
    button("Review confirmation").click()
    expect(modal).to_contain_text("Details already saved on OmniList stay in place")
    button("Remove local confirmation").click()
    expect(modal).to_have_count(0)
    assert page.evaluate("""()=>{
      const last=window.requests.filter(r=>r.op==='f95_review_thread').at(-1);
      return last.mode==='undo' && !('reviewToken' in last) && window.checkedAccount===1;
    }""")
    print("Review matches dialog used native title and developer, rejected a changed listing, accepted fresh proof and undid locally")
    button("← Back to Library").click()
    page.evaluate("""()=>{
      window.enableF95=true;
      const db=window.testLibrary;
      db.f95.memberId='12';
      db.media.forEach(game=>game.f95Lookup='known');
      db.media[0].f95Lookup='pending';
    }""")
    before=page.evaluate("window.requests.length")
    button("Settings").click()
    expect(button("Search unresolved again")).to_be_enabled()
    assert not page.evaluate("base=>window.requests.slice(base).some(r=>r.op==='f95_discovery')",before)
    print("Settings exposed retry for a never-searched copy without fetching unscoped results")

def check_vndb(page):
    page.wait_for_function("document.querySelector('#app').__vue_app__ && !document.body.innerText.includes('Opening OmniList Desktop')")
    page.evaluate(FIXTURE)
    page.evaluate(r"""async () => {
      testLibrary.$patch({accountGeneration:"test-owner",syncing:false,busy:false});
      for (const m of model.media) Object.assign(m,{accountEntity:'public-page-'+m.id,
        accountNeedsDetails:true,accountPrivatePage:false,vndbLookup:'review'});
      model.media.find(m=>m.id==='c').accountPrivatePage=true;
      model.media.find(m=>m.id==='a').accountProviders=['VNDB'];
      model.media.find(m=>m.id==='b').accountNeedsDetails=false;
      window.preview={supported:false,title:'Compass',developer:'Garden Studio',more:true,
        candidates:[
          {id:'v123',title:'Compass Gold',developer:'West Studio',releaseDate:'2021-01-02',reason:'Different edition',approval:'a'.repeat(64)},
          {id:'v124',title:'Compass',developer:'Garden Studio',releaseDate:'2020-12-15',reason:'Exact title and developer',approval:'b'.repeat(64)},
          {id:'v125',title:'Compass Two',developer:'Garden Studio',reason:'A separate sequel',approval:null},
          {id:'v126',title:'Compass Plus',developer:'North Studio',reason:'No written approval',approval:'c'.repeat(63)},
          {id:'v1234567890123',title:'Unknown',developer:'North Studio',reason:'Invalid id',approval:'d'.repeat(64)}
        ]};
      window.pageReview=async request=>{
        if (request.mode==='vndb') {
          const data=structuredClone(window.preview);
          if (window.delay) {
            window.delay=false;
            await new Promise(resolve=>window.finishRequest=resolve);
          }
          return data;
        }
        if (request.mode!=='choose-vndb') throw Error('Unexpected review operation');
        if (window.failOnce) {window.failOnce=false;throw Error('Changed page');}
        if (window.held) return {promoted:0,held:1,retryAt:window.retryAt};
        if (request.approval!=='b'.repeat(64)||request.media!=='d') throw Error('Wrong approval or page');
        if (window.holdSave) await new Promise(resolve=>window.finishSave=resolve);
        Object.assign(model.media.find(m=>m.id===request.media),{accountProviders:['VNDB'],accountNeedsDetails:false});
        return {promoted:1,held:0};
      };
      await testLibrary.refresh();
    }""")
    def button(label):
        return page.get_by_role("button",name=label,exact=True)
    def choose(text):
        page.get_by_label("Search titles and aliases",exact=True).fill(text)
        page.locator(".game-row .game-title").first.click()
        expect(page.locator(".media-page")).to_be_visible()
    def back():
        page.locator(".media-page > button").first.click()
        expect(page.locator(".media-page")).to_have_count(0)
    def writes():
        return page.evaluate("requests.filter(r=>r.op==='desktop_page_review'&&r.mode==='choose-vndb')")
    def complete_late():
        page.evaluate("async () => {finishRequest();window.finishRequest=undefined;await new Promise(resolve=>requestAnimationFrame(resolve))}")
    first=button("Compare VNDB")
    compare=button("Compare again")
    panel=page.locator(".vndb-review")
    eligible=button("Choose Compass v124")
    confirm=button("Confirm VNDB match")
    for title in ["The Harbor","Unsorted","Unstarted"]:
        choose(title)
        expect(first).to_have_count(0)
        back()
    choose("Compass")
    expect(first).to_be_enabled()
    assert page.evaluate("requests.filter(r=>r.op==='desktop_page_review')")==[]
    for field in ["busy","syncing","linking","updatePending"]:
        page.evaluate("key=>{testLibrary[key]=true}",field)
        expect(first).to_be_disabled()
        page.evaluate("key=>{testLibrary[key]=false}",field)
    first.click()
    expect(panel).to_contain_text("Compare only")
    expect(eligible).to_have_count(0)
    expect(panel).to_contain_text("2020-12-15")
    expect(panel).to_contain_text("Garden Studio")
    expect(panel).to_contain_text("Exact title and developer")
    expect(panel).to_contain_text("more results")
    button("VNDB v124 ↗").click()
    assert page.evaluate("openedVndb")=="v124"
    expect(button("VNDB v1234567890123 ↗")).to_be_disabled()
    page.evaluate("() => {preview.supported=true;window.savedRows=preview.candidates;preview.candidates=[]}")
    compare.click()
    expect(panel).to_contain_text("No VNDB matches found")
    page.evaluate("() => {preview.candidates=savedRows}")
    compare.click()
    expect(panel.get_by_role("button",name=re.compile("^Choose "))).to_have_count(2)
    expect(confirm).to_have_count(0)
    button("Choose Compass Gold v123").click()
    eligible.click()
    expect(panel.locator(".confirmation")).to_contain_text("VNDB v124")
    expect(panel.locator(".confirmation")).to_contain_text("public-page-d")
    expect(panel.locator(".confirmation")).to_contain_text("rating and progress")
    panel.get_by_role("button",name="Cancel",exact=True).click()
    assert writes()==[]
    eligible.click()
    page.evaluate("async () => {model.media.find(g=>g.id==='d').accountRevision++; await testLibrary.refresh()}")
    expect(confirm).to_have_count(0)
    first.click()
    eligible.click()
    page.evaluate("() => {testLibrary.updatePending=true}")
    expect(confirm).to_have_count(0)
    expect(first).to_be_disabled()
    page.evaluate("() => {testLibrary.updatePending=false}")
    page.evaluate("() => {window.delay=true}")
    first.click()
    page.wait_for_function("typeof finishRequest==='function'")
    page.evaluate("() => {testLibrary.accountGeneration='other-owner'}")
    complete_late()
    expect(page.locator(".media-page")).to_have_count(0)
    choose("Compass")
    expect(first).to_be_enabled()
    expect(eligible).to_have_count(0)
    page.evaluate("() => {window.delay=true}")
    first.click()
    page.wait_for_function("typeof finishRequest==='function'")
    back()
    choose("Beacon")
    complete_late()
    expect(eligible).to_have_count(0)
    assert writes()==[]
    back()
    choose("Compass")
    for flags,text in [
        ("window.failOnce=true","Couldn’t verify"),
        ("window.held=true","another look"),
        ("window.retryAt=Date.now()/1000+60","Compare again after"),
    ]:
        page.evaluate("() => {"+flags+"}")
        first.click()
        eligible.click()
        confirm.click()
        expect(panel).to_contain_text(text)
        expect(confirm).to_have_count(0)
    page.evaluate("() => {window.held=false;window.holdSave=true}")
    panel.get_by_text("Link by VNDB ID",exact=True).click()
    panel.get_by_placeholder("v1234").fill("v0")
    expect(button("Look up ID")).to_be_disabled()
    panel.get_by_placeholder("v1234").fill("v124")
    button("Look up ID").click()
    expect(panel).to_contain_text("Showing the record for v124")
    eligible.click()
    confirm.click()
    page.wait_for_function("typeof finishSave==='function'")
    expect(button("Saving…")).to_be_disabled()
    expect(panel).to_have_attribute("data-unsaved-edit","true")
    assert len(writes())==4
    assert writes()[-1]==dict(op="desktop_page_review",mode="choose-vndb",media="d",approval="b"*64,vndbId="v124")
    for request in writes()[:-1]:
        assert request==dict(op="desktop_page_review",mode="choose-vndb",media="d",approval="b"*64)
    page.evaluate("finishSave()")
    page.wait_for_function("!testLibrary.busy && testLibrary.message.includes('Recent page updates')")
    expect(panel).to_have_count(0)
    assert page.evaluate("testLibrary.media.find(g=>g.id==='d').accountProviders")==['VNDB']
    assert page.evaluate("testLibrary.media.find(g=>g.id==='d').accountRating")==3
    print("Opt-in VNDB preview, distinct approvals, compare-only, stale account and page, retry and refresh passed")

def check_book_parts(page):
    page.wait_for_function("document.querySelector('#app').__vue_app__ && !document.body.innerText.includes('Opening OmniList Desktop')")
    page.evaluate(FIXTURE)
    page.evaluate(r"""async () => {
      for (const [index,id] of ['a','b'].entries()) {
        const game=model.media.find(g=>g.id===id);
        const entry=model.entries.find(e=>e.media===id);
        Object.assign(game,{version:null,accountEntity:'book-'+index,accountNeedsDetails:index===1,
          accountProviders:index===0?['VNDB']:[],identity:{state:'none',confirmed:false,
          titleSource:index===0?'page':'pending',metadataFrom:[]}});
        const path='X:/fixtures/Garden/book'+(index+1);
        Object.assign(entry,{version:null,path,launcher:path+'/Garden.exe',f95Reason:'different_named_part'});
      }
      await testLibrary.refresh();
    }""")
    page.get_by_label("Search titles and aliases",exact=True).fill("Garden")
    garden=page.locator(".game-row .game-title")
    expect(garden).to_have_count(1)
    expect(garden).to_contain_text("2 parts")
    garden.click()
    choices=page.locator(".part-picker .variants button")
    expect(choices).to_have_count(2)
    book1=choices.filter(has_text="Book 1")
    book2=choices.filter(has_text="Book 2")
    expect(book1).to_contain_text("Page has required details · VNDB")
    expect(book2).to_contain_text("Page needs details")
    expect(book2).not_to_contain_text("VNDB")
    if book2.is_enabled():
        book2.click()
    expect(page.locator(".hero .path")).to_contain_text("book2")
    expect(book1).to_be_enabled()
    book1.click()
    expect(page.locator(".hero .path")).to_contain_text("book1")
    assert page.evaluate("window.requests.filter(r=>r.op==='library_detail').at(-1)?.media")=='a'
    print("Two books share a card but retain distinct launch folders and VNDB/completeness evidence")

def check_covers(page):
    page.wait_for_function("document.querySelector('#app').__vue_app__ && !document.body.innerText.includes('Opening OmniList Desktop')")
    page.evaluate(FIXTURE)
    page.get_by_role("button", name="Grid",exact=True).click()
    page.evaluate(r"""async () => {
      const db=window.testLibrary;
      db.backgroundReady = false;
      window.color = fill => 'data:image/svg+xml,'+encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="'+fill+'"/></svg>');
      window.observe = [];
      window.readCover = async ({media,mode}) => {
        window.observe.push([media,mode]);
        if (media==='b') return {data:color(window.tone ?? 'blue'),source:'omnilist',via:'VNDB'};
        if (media!=='a') return {data:null,source:null};
        if (window.pause) {
          window.pause = false;
          return new Promise(resolve=>window.finishLate=()=>resolve({data:color('purple'),source:'chosen'}));
        }
        if (window.failing) throw Error('Synthetic temporary read failure');
        if (window.broken) {
          if (mode==='package') return {data:color('gray'),source:'package',via:'package_cover'};
          return {data:'data:image/png;base64,AA==',source:'omnilist',via:'F95'};
        }
        if (window.own || mode==='normal') return {data:color(window.own ?? 'red'),source:'chosen'};
        return {data:null,source:null,refresh:true};
      };
      for (const game of window.model.media) game.accountEntity='fixture-'+game.id;
      await db.refresh();
    }""")
    def button(text):
        return page.get_by_role("button",name=text,exact=True)
    cover=page.locator(".game-row .game-title").filter(has_text="Garden").locator(".cover")
    picture=cover.locator("img:not(.cover-backdrop)")
    def check(color):
        expect(picture).to_have_count(1)
        expect(picture).to_have_attribute("src",page.evaluate("value=>window.color(value)",color))
    check("blue")
    expect(cover).to_have_attribute("title","Garden · OmniList · VNDB")
    assert not page.evaluate("observe.some(([,mode])=>mode!=='preview')")
    page.evaluate("() => {window.tone='orange';testLibrary.coverUpdates['fixture-b']=1}")
    check("orange")
    button("Show each release").click()
    expect(cover).to_have_count(2)
    check("orange")
    expect(cover.locator("img:not(.cover-backdrop)").locator("..")).to_have_attribute("title","OmniList · VNDB")
    button("Group related releases").click()
    expect(cover).to_have_count(1)
    check("orange")
    page.evaluate("() => {testLibrary.backgroundReady=true}")
    check("red")
    expect(cover).to_have_attribute("title","Your artwork")
    assert not page.evaluate("observe.some(([id,mode])=>id==='b' && mode!=='preview')")
    page.evaluate("() => {window.pause=true;testLibrary.coverUpdates['fixture-a']=1}")
    page.wait_for_function("typeof window.finishLate==='function'")
    page.evaluate("() => {window.own='green';testLibrary.accountGeneration='different-owner'}")
    check("green")
    page.evaluate("async () => {finishLate();await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))}")
    check("green")
    page.evaluate("""async () => {
      window.failing=true;testLibrary.coverUpdates['fixture-a']=2;
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
    }""")
    check("green")
    page.evaluate("() => {window.failing=false;window.broken=true;testLibrary.coverUpdates['fixture-a']=3}")
    check("gray")
    expect(cover).to_have_attribute("title","Game files · Cover")
    print("Sibling cache, expanded entries, after-paint priority, revision, account race, read failure and decode fallback passed")

def run(dist,scenario):
    dist = pathlib.Path(dist).resolve(strict=True)
    def intercept(route):
        request=urlsplit(route.request.url)
        if request.hostname!="fixture.invalid":
            raise AssertionError("unexpected external network request")
        target=(dist / request.path.lstrip("/")).resolve()
        if not target.is_relative_to(dist) or not target.is_file():
            route.fulfill(status=404,body="")
            return
        route.fulfill(path=target)
    with sync_playwright() as app:
        browser = app.chromium.launch(headless=True, args=['--disable-background-networking'],
            **({} if pathlib.Path(app.chromium.executable_path).exists() else {"channel":"msedge"}))
        try:
            page=browser.new_page(viewport={"width":1190,"height":820},service_workers="block")
            errors=[]
            page.on("pageerror", lambda error: errors.append(str(error)[:300]))
            page.route("**/*",intercept)
            page.add_init_script(BOOT)
            page.set_default_timeout(3500)
            page.goto("https://fixture.invalid/index.html")
            try:
                if scenario in ("all", "parts"):
                    check_parts(page)
                if scenario in ("all", "parts", "earlier"):
                    check_earlier_record(page)
                if scenario in ("all", "parts", "series"):
                    check_named_series(page)
                if scenario in ("all", "parts", "launcher"):
                    check_offline_preference(page)
                    check_launcher(page)
                if scenario in ("all", "matches"):
                    check_matches(page)
                if scenario in ("all","matches","f95"):
                    check_f95_review(page)
                if scenario in ("all", "covers"):
                    page.reload()
                    check_book_parts(page)
                    page.reload()
                    check_covers(page)
                if scenario in ("all", "vndb"):
                    page.reload()
                    check_vndb(page)
                assert not errors,errors
            except Exception:
                print("JS errors:",errors)
                print("Actions:",page.evaluate("window.requests.map(r=>r.op).slice(-15)"))
                print("Page:",page.locator("body").inner_text()[:1200])
                raise
            print("All requested interactions passed.")
        finally:
            browser.close()

if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dist",type=pathlib.Path)
    parser.add_argument("--scenario",choices=["all","parts","matches","f95","covers","vndb","earlier","series","launcher"],default="all")
    args=parser.parse_args()
    run(args.dist,args.scenario)
