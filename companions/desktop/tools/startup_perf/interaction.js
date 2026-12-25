// Injected only into an isolated test WebView. All interactions target rendered controls.
(config => {
  const one = s => document.querySelector(s), all = s => [...document.querySelectorAll(s)]
  const now = () => performance.now()
  const rec = window.measurement = {
    origin:performance.timeOrigin, attach:now(), searches:[], tasks:[], stalls:[], phases:[], samples:[], errors:[],
  }
  new PerformanceObserver(list=>{for(const e of list.getEntries())rec.tasks.push([e.startTime,e.duration])})
    .observe({type:'longtask',buffered:true})
  let last = now(), state = ''
  function heartbeat(t){
    const current=now()
    if(current-last>50)rec.stalls.push([last,current-last])
    last=current
    if(current<70000) requestAnimationFrame(heartbeat)
  }
  requestAnimationFrame(heartbeat)
  const step=()=>new Promise(r=>requestAnimationFrame(r))
  const ready=async (fn,label,ms=60000)=>{
    const start=now()
    while(!fn()){
      if(now()-start>ms)throw Error('Timed out at '+label)
      await step()
    }
  }
  // A successful field mutation alone isn't a result. Require the requested row,
  // rendered count and nonzero bounds, with a paint opportunity between frames.
  const painted=async(fn,label)=>{
    for(;;){
      await ready(fn,label)
      await step()
      if(fn())return now()
    }
  }
  const visible=n=>n && n.getBoundingClientRect().width>0 && n.getBoundingClientRect().height>0
  const search=()=>one('input[aria-label="Search titles and aliases"]')
  const titles=()=>all('.game-row .game-title strong')
  const count=()=>parseInt((one('.library-page .page-heading p')?.innerText||'').replaceAll(',','').trim())
  const matches=(t)=>titles().length===1 && titles()[0].textContent.trim()===t && count()===1 && visible(titles()[0])
  const capture=()=>{
    const db=document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia?._s.get('library')
    const text=(one('.rail-foot')?.innerText||'').replaceAll(/\s+/g,' ')
    const current=[!!db?.linking,!!db?.syncing,!!db?.busy,!!db?.syncFailed,text].join('|')
    if(current!==state){
      state=current
      rec.phases.push({at:now(),link:!!db?.linking,sync:!!db?.syncing,busy:!!db?.busy,failed:!!db?.syncFailed,
        label:text.slice(0,260)})
    }
    if(db?.lastSync&&!rec.syncEnd)rec.syncEnd=now()
    if(db&&!db.startupPending&&!db.indexing&&!db.linking&&!db.syncing&&!db.busy&&!db.loadingCovers&&rec.populated&&
       (rec.phases.some(p=>p.link||p.sync)||db.lastSync||db.validationAt)&&!rec.idle)
      rec.idle=now()
  }
  const sample=setInterval(capture,50)
  async function run(){
    await ready(()=>visible(search()) && count()===config.n && titles().length>1,'populated')
    rec.rendered=now()
    rec.populated=await painted(()=>visible(search()) && count()===config.n&&visible(titles()[0]),'paint')
    const input=async(target,first=false)=>{
      const field=search()
      if(!visible(field)||field.disabled)throw Error('search unavailable')
      const t=now()
      field.focus()
      field.value=target.q
      field.dispatchEvent(new InputEvent('input',{bubbles:true,data:target.q,inputType:'insertText'}))
      const done=await painted(()=>matches(target.title),'search')
      if(first){rec.firstSearchInput=t;rec.firstSearch=done}
      else rec.searches.push({at:t,ms:done-t})
    }
    await input(config.targets[0],true)
    rec.detailInput=now()
    one('.game-row .game-title').click()
    rec.detail=await painted(()=>Array.from(document.querySelectorAll('h1')).some(h=>h.textContent===config.targets[0].title&&visible(h))
      && visible(one('button.play'))&&!one('button.play').disabled,'detail')
    if(config.launch){
      rec.launchInput=now()
      one('button.play').click()
      await ready(()=>!one('.status')?.textContent.includes('Working') && !one('button.play')?.disabled,'post-launch')
      rec.launchUiDone=now()
    }
    one('button[aria-label="Back"]').click()
    await ready(()=>visible(search())&&titles().length>=1,'back')
    for(const item of config.targets.slice(1))await input(item)
    rec.done=now()
    capture()
    if(config.minute){
      while(now()<60500){
        await new Promise(r=>setTimeout(r,1100))
        const item=config.targets[(rec.searches.length+1)%config.targets.length]
        await input(item)
      }
    }
    rec.finished=now()
    rec.fcp=performance.getEntriesByName('first-contentful-paint')[0]?.startTime
    if(!config.waitIdle)clearInterval(sample)
  }
  run().catch(error=>{rec.errors.push(String(error));rec.finished=now()})
  return true
})
