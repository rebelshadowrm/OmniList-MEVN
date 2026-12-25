// Compile the two real Vue components. Exercise rendered controls against a
// memory-only renderer and simulated native messages. No browser or account.
const assert = require("node:assert/strict")
const test = require("node:test")
const {readFileSync} = require("node:fs")
const {join} = require("node:path")
const ts = require("typescript")
const {compileScript, parse} = require("@vue/compiler-sfc")
const {createRenderer, reactive, nextTick} = require("vue")

function compile(name) {
  const filename = join(__dirname, "../src", name + ".vue")
  const {descriptor} = parse(readFileSync(filename, "utf8"), {filename})
  const {content} = compileScript(descriptor, {id:name, inlineTemplate:true})
  const script = ts.transpileModule(content, {
    compilerOptions:{module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022}
  }).outputText
  return (library, pages) => {
    const out = {}
    const local = id => id === "./library" ? library : id === "./PageReview.vue" ? pages : require(id)
    new Function("require", "exports", "window", script)(local, out, {setTimeout, clearTimeout})
    return out
  }
}
const panel = compile("SafeMatches")
const pages = compile("PageReview")

function element(tag, text="") {
  return {
    tag, text, children:[], listeners:{},
    addEventListener(type, fn) { this.listeners[type]=fn },
    closest() { return null },
    showModal() { this.open = true },
    close() { this.open = false }
  }
}
function remove(node) {
  if (!node.parent) return
  const siblings = node.parent.children
  siblings.splice(siblings.indexOf(node), 1)
  node.parent = undefined
}
function renderer(body) {
  return createRenderer({
    querySelector: () => body,
    createElement: tag => element(tag),
    createText: text => element("#text", text),
    createComment: () => element("#comment"),
    setText: (node, text) => { node.text = text },
    setElementText: (node, text) => { node.text = text; node.children = [] },
    insert(node, parent, before) {
      remove(node)
      node.parent = parent
      parent.children.splice(before ? parent.children.indexOf(before) : parent.children.length, 0, node)
    },
    remove, parentNode: node => node.parent,
    nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1],
    patchProp(node, key, _, value) { node[key] = value },
  })
}
const all = node => [node, ...node.children.flatMap(all)]
const text = node => all(node).map(v => v.text).join("").replace(/\s+/g, " ").trim()
const wait = async () => { await new Promise(resolve => setImmediate(resolve)); await nextTick() }
const recoveryApproval="e".repeat(64)

async function fixture(t, options={}) {
  const appRoot = element("root"), body = element("body")
  const calls = []
  const choices = []
  const restored = []
  const excluded = new Set(options.deferred ? ["media"] : [])
  const db = reactive({account:true, accountGeneration:"one", busy:false, refresh:async () => { calls.push("refresh") }})
  let local = !options.noLocal
  let checked = false, promoted = false, paused = false, recoverable = !!options.recoverable
  let promotedSecond=false
  const target = {media:"media",id:"314",title:"Garden",providerTitle:"Garden Walk",approval:"a".repeat(64),copies:2}
  const second = {media:"second",id:"315",title:"Dawn",providerTitle:"Dawn Light",approval:"b".repeat(64),copies:1}
  const receipt = {id:"314",title:"Garden Walk",provider:"F95",receipt:"restore",current:true}
  const candidate = {thread:"314",title:"Garden Walk",creator:"Studio",installations:[{basis:"package"},{basis:"package"}]}
  const job = () => ({receipt:"local",undoReceipt:"local",confirmed:2,undoCount:2,count:1,copies:2,
    candidates:[candidate],pending:paused ? 1 : 0,retryAt:paused ? (options.retryAt ?? Date.now()/1000 + 30) : 0})
  async function action(op, fields) {
    const mode = fields.mode
    calls.push(op + (mode ? "." + mode : ""))
    if (op==="desktop_page_hold") {
      choices.push(structuredClone(fields))
      if (options.holdBlock) await options.holdBlock
      if (options.holdFailure) throw Error("Write unavailable")
      for (const row of fields.pages) {
        if (row.selected) excluded.delete(row.media)
        else excluded.add(row.media)
      }
      if (options.holdLost) throw Error("Lost hold acknowledgement")
      return {held:fields.pages.length-(options.holdShort ? 1 : 0)}
    }
    if (op === "desktop_link_safe") {
      if (mode === "preview") return paused ? job() : {
        count:+local,copies:local ? 2 : 0,candidates:local ? [candidate] : [],digest:"approved"
      }
      if (mode === "apply") {
        assert.equal(fields.approval,"approved")
        if (options.block) await options.block
        checked=true
        local=false
        paused=!!options.pause
        return job()
      }
      if (mode === "resume") {
        assert.equal(fields.receipt,"local")
        paused=false
        return job()
      }
      assert.equal(mode,"undo")
      assert.equal(fields.receipt,"local")
      return {undone:2,protected:0,cancelled:0}
    }
    assert.equal(op,"desktop_page_review")
    if (mode==="preview" && (options.noPreview || (promoted && options.failedReload))) throw Error("Preview unavailable")
    if (mode === "preview") return {
      supported:!options.unsupported,held:1,
      candidates:options.unsupported ? [] : [...(promoted ? [] : [{...target,
        approval:checked && options.changed ? "c".repeat(64) : target.approval,
        pending:!!options.pending || (!checked && local),deferred:excluded.has(target.media)}]),
        ...(options.second && !promotedSecond ? [{...second,deferred:excluded.has(second.media)}] : [])],
      heldPages:recoverable ? [
        {title:"Harbor",pageTitle:"The Harbor",copies:2,reason:"Local confirmation interrupted",media:"harbor",approval:recoveryApproval},
        {title:"Meadow",copies:1,reason:"Different copies",approval:"x".repeat(64)},
        {title:"Morning",copies:1,reason:"Choose the right edition"}] : [],
      recent:promoted ? [receipt] : []
    }
    if (mode==="recover-page") {
      restored.push(structuredClone(fields))
      if (options.restoreBlock) await options.restoreBlock
      recoverable=false
      if (options.restoreLost) throw Error("Lost restore acknowledgement")
      return {restored:true,copies:2}
    }
    if (mode === "apply") {
      if (fields.media==="second") {
        assert.deepEqual(fields,{mode,approval:second.approval,media:second.media})
        promotedSecond=true
        return {promoted:1}
      }
      assert.deepEqual(fields,{mode,approval:target.approval,media:"media"})
      if (options.pageBlock) await options.pageBlock
      promoted=true
      if (options.pageLost) throw Error("Lost page acknowledgement")
      return {promoted:1}
    }
    assert.equal(mode,"undo")
    assert.equal(fields.receipt,"restore")
    if (options.restoring) await options.restoring
    promoted=false
    return {restored:true,refreshRequired:!!options.needsSync}
  }
  const api={action,useLibrary:()=>db}
  const app=renderer(body).createApp(panel(api,pages(api)).default)
  app.mount(appRoot)
  t.after(()=>app.unmount())
  const find = (label, root=body) => {
    const item=all(root).find(v=>v.tag==="button" && text(v)===label)
    assert.ok(item,"No button " + label + " in " + text(root))
    return item
  }
  const click = async (label,root) => {
    const button=find(label,root)
    assert.ok(!button.disabled,"Disabled " + label)
    await button.onClick({currentTarget:button})
    await wait()
  }
  const checkbox=(index=0)=>all(body).filter(v=>v.tag==="input" && v.type==="checkbox")[index]
  async function select(index,checked) {
    const row=checkbox(index)
    assert.ok(!row.disabled)
    row.checked=checked
    row.listeners.change()
    await nextTick()
  }
  await click("Check and link safe matches",appRoot)
  const modal=all(body).find(v=>v.tag==="dialog")
  assert.equal(modal.open,true)
  return {calls,choices,restored,db,modal,find,click,checkbox,select}
}

test("local approval, exact page recheck and independent page undo", async t => {
  let resolve
  const ui=await fixture(t,{restoring:new Promise(done=>{resolve=done})})
  assert.match(text(ui.modal),/Only if the local match is confirmed/)
  await ui.click("Check and link safe matches")
  assert.deepEqual(ui.calls,["desktop_link_safe.preview","desktop_page_review.preview",
    "desktop_page_hold","desktop_link_safe.apply","refresh","desktop_page_review.preview","desktop_page_review.apply",
    "desktop_page_review.preview","refresh"])
  assert.deepEqual(ui.choices,[{pages:[{media:"media",selected:true}]}])
  await ui.click("Undo local links (2)")
  assert.ok(ui.find("Undo page update").disabled)
  await ui.click("Keep links")
  await ui.click("Undo page update")
  assert.ok(ui.find("Undo local links (2)").disabled)
  assert.ok(ui.find("Refresh preview").disabled)
  const restoring=ui.click("Restore page")
  await wait()
  assert.ok(ui.find("Close").disabled)
  assert.ok(ui.find("Undo local links (2)").disabled)
  resolve()
  await restoring
  assert.ok(ui.calls.includes("desktop_page_review.undo"))
  assert.ok(!ui.calls.includes("desktop_link_safe.undo"))
  assert.match(text(ui.modal),/Restored Garden Walk/)
  assert.equal(ui.modal.open,true)
  await ui.click("Undo local links (2)")
  await ui.click("Confirm")
  assert.ok(ui.calls.includes("desktop_link_safe.undo"))
  assert.equal(ui.modal.open,true)
})

test("a restored page with a stale interest explains the remaining account refresh",async t=>{
  const ui=await fixture(t,{needsSync:true})
  await ui.click("Check and link safe matches")
  await ui.click("Undo page update")
  await ui.click("Restore page")
  assert.match(text(ui.modal),/Restored Garden Walk/)
  assert.match(text(ui.modal),/Refresh the account before undoing local matches/)
  assert.ok(!ui.calls.includes("desktop_link_safe.undo"))
})

test("unchecked page remains unchecked through local confirmation",async t=>{
  const ui=await fixture(t)
  const checkbox=ui.checkbox()
  assert.equal(checkbox.checked,true)
  checkbox.checked=false
  checkbox.listeners.change()
  await nextTick()
  assert.match(text(ui.modal),/0 of 1 selected/)
  await ui.click("Check and link safe matches")
  assert.ok(ui.calls.includes("desktop_link_safe.apply"))
  assert.ok(!ui.calls.includes("desktop_page_review.apply"))
  assert.equal(ui.checkbox().checked,false)
  assert.deepEqual(ui.choices,[{pages:[{media:"media",selected:false}]}])
  await ui.click("Refresh preview")
  assert.equal(ui.checkbox().checked,false)
})

for (const mode of ["changed","pending","unsupported"]) {
  test(mode+" page cannot widen the approved selection or block local work",async t=>{
    const ui=await fixture(t,{[mode]:true})
    await ui.click("Check and link safe matches")
    assert.ok(ui.calls.includes("desktop_link_safe.apply"))
    assert.ok(!ui.calls.includes("desktop_page_review.apply"))
    assert.equal(ui.db.busy,false)
    assert.equal(ui.modal.open,true)
  })
}

test("page-only changes use the same action",async t=>{
  const ui=await fixture(t,{noLocal:true})
  await ui.click("Apply selected page updates")
  assert.ok(ui.calls.includes("desktop_page_review.apply"))
  assert.ok(ui.calls.indexOf("desktop_page_hold") < ui.calls.indexOf("desktop_page_review.apply"))
  assert.ok(!ui.calls.includes("desktop_link_safe.apply"))
})

test("provider wait releases Desktop and does not run page changes",async t=>{
  const ui=await fixture(t,{pause:true})
  await ui.click("Check and link safe matches")
  assert.match(text(ui.modal),/Resume after/)
  assert.ok(!ui.calls.includes("desktop_page_review.apply"))
  assert.equal(ui.db.busy,false)
})

test("account change during local verification cannot apply old page selections",async t=>{
  let resolve
  const ui=await fixture(t,{block:new Promise(done=>{resolve=done})})
  const running=ui.click("Check and link safe matches")
  await wait()
  assert.ok(ui.find("Close").disabled)
  assert.ok(ui.checkbox().disabled)
  ui.db.accountGeneration="two"
  resolve()
  await running
  assert.ok(!ui.calls.includes("desktop_page_review.apply"))
})

test("a mixed set submits the complete visible list once, with no widening on recheck",async t=>{
  const ui=await fixture(t,{second:true})
  await ui.select(1,false)
  await ui.click("Check and link safe matches")
  assert.deepEqual(ui.choices,[{pages:[{media:"media",selected:true},{media:"second",selected:false}]}])
  assert.equal(ui.calls.filter(c=>c==="desktop_page_review.apply").length,1)
  assert.equal(ui.checkbox().checked,false)
  assert.match(text(ui.modal),/page stays on hold/)
})

test("all unchecked without local work can still persist, and explicitly resume",async t=>{
  const ui=await fixture(t,{noLocal:true})
  await ui.select(0,false)
  await ui.click("Keep pages on hold")
  assert.deepEqual(ui.choices,[{pages:[{media:"media",selected:false}]}])
  assert.ok(!ui.calls.some(c=>c.endsWith(".apply")))
  await ui.click("Refresh preview")
  assert.equal(ui.checkbox().checked,false)
  await ui.select(0,true)
  await ui.click("Apply selected page updates")
  assert.equal(ui.choices[1].pages[0].selected,true)
  assert.ok(ui.calls.includes("desktop_page_review.apply"))
})

for (const mode of ["holdFailure","holdShort","holdLost"]) {
  test(mode+" prevents all application after a missing or incomplete hold acknowledgement",async t=>{
    const ui=await fixture(t,{[mode]:true,second:true})
    await ui.select(1,false)
    await ui.click("Check and link safe matches")
    assert.ok(!ui.calls.some(c=>c.endsWith(".apply")||c.endsWith(".resume")))
    assert.equal(ui.choices.length,1)
    assert.equal(ui.db.busy,false)
    assert.match(text(ui.modal),/No matches were submitted/)
    assert.equal(ui.checkbox(1).checked,false)
  })
}

for (const interruption of ["pause","account","restart"]) {
  test(interruption+" during an in-flight hold cannot start a match",async t=>{
    let resolve
    const ui=await fixture(t,{holdBlock:new Promise(done=>{resolve=done})})
    const running=ui.click("Check and link safe matches")
    await wait()
    assert.equal(ui.choices.length,1)
    assert.ok(ui.checkbox().disabled)
    if (interruption==="pause") await ui.click("Pause after this game")
    else if (interruption==="account") ui.db.accountGeneration="two"
    else ui.db.updatePending=true
    resolve()
    await running
    assert.ok(!ui.calls.some(c=>c.endsWith(".apply")||c.endsWith(".resume")))
    if (interruption==="account") assert.equal(ui.db.busy,true)
    else assert.equal(ui.db.busy,false)
  })
}

test("unsupported Website still allows exactly one original local binding with confirmation",async t=>{
  const ui=await fixture(t,{recoverable:true,unsupported:true})
  assert.match(text(ui.modal),/Local confirmation interrupted/)
  assert.match(text(ui.modal),/Choose the right edition/)
  assert.equal(all(ui.modal).filter(v=>v.tag==="button"&&text(v)==="Restore local link").length,1)
  await ui.click("Restore local link")
  assert.match(text(ui.modal),/Restore the original link to The Harbor/)
  assert.ok(ui.find("Check and link safe matches").disabled)
  assert.ok(ui.find("Refresh preview").disabled)
  await ui.click("Cancel")
  assert.equal(ui.restored.length,0)
  await ui.click("Restore local link")
  await ui.click("Confirm local restore")
  assert.deepEqual(ui.restored,[{mode:"recover-page",approval:recoveryApproval}])
  assert.match(text(ui.modal),/Restored the original local link for 2 installations/)
  assert.doesNotMatch(text(ui.modal),/Local confirmation interrupted/)
  assert.ok(ui.calls.includes("refresh"))
  assert.ok(!ui.calls.some(c=>c.endsWith(".apply") || c==="desktop_page_hold"))
  assert.equal(ui.db.busy,false)
})

test("missing recovery acknowledgement rechecks both lists instead of replaying",async t=>{
  const ui=await fixture(t,{recoverable:true,restoreLost:true})
  await ui.click("Restore local link")
  await ui.click("Confirm local restore")
  assert.equal(ui.restored.length,1)
  assert.match(text(ui.modal),/Lost restore acknowledgement/)
  assert.doesNotMatch(text(ui.modal),/Restore local link/)
  assert.ok(ui.calls.includes("refresh"))
})

test("collapsing the recovery section dismisses its pending confirmation",async t=>{
  const ui=await fixture(t,{recoverable:true})
  await ui.click("Restore local link")
  assert.ok(ui.find("Close").disabled)
  const section=all(ui.modal).find(v=>v.tag==="details" && text(v).includes("Confirm local restore"))
  section.onToggle({currentTarget:{open:false}})
  await nextTick()
  assert.ok(!ui.find("Close").disabled)
  assert.equal(ui.restored.length,0)
})

test("a lost page reply exposes the receipt instead of reusing the original approval",async t=>{
  const ui=await fixture(t,{noLocal:true,pageLost:true})
  await ui.click("Apply selected page updates")
  assert.equal(ui.calls.filter(c=>c==="desktop_page_review.apply").length,1)
  assert.ok(!ui.checkbox())
  assert.ok(!ui.find("Undo page update").disabled)
  assert.ok(ui.find("Apply selected page updates").disabled)
})

test("resume persists the current selection before resuming a durable local job",async t=>{
  const options={pause:true}
  const ui=await fixture(t,options)
  await ui.click("Check and link safe matches")
  options.retryAt=0
  await ui.click("Refresh preview")
  await ui.select(0,false)
  await ui.click("Resume checks")
  assert.equal(ui.choices.length,2)
  assert.deepEqual(ui.choices[1],{pages:[{media:"media",selected:false}]})
  assert.equal(ui.calls[ui.calls.indexOf("desktop_link_safe.resume")-1],"desktop_page_hold")
  assert.ok(!ui.calls.includes("desktop_page_review.apply"))
})

test("pause completes one approved page and leaves the next for a new click",async t=>{
  let resolve
  const ui=await fixture(t,{noLocal:true,second:true,pageBlock:new Promise(done=>{resolve=done})})
  const run=ui.click("Apply selected page updates")
  await wait()
  assert.ok(ui.find("Close").disabled)
  await ui.click("Pause after this page")
  resolve()
  await run
  assert.equal(ui.calls.filter(c=>c==="desktop_page_review.apply").length,1)
  assert.match(text(ui.modal),/Paused/)
  assert.equal(ui.checkbox().checked,true)
  await ui.click("Apply selected page updates")
  assert.deepEqual(ui.choices[1],{pages:[{media:"second",selected:true}]})
  assert.equal(ui.calls.filter(c=>c==="desktop_page_review.apply").length,2)
  assert.ok(!ui.checkbox())
})

test("switching profile while recovering never refreshes or unlocks the new profile",async t=>{
  let resolve
  const ui=await fixture(t,{recoverable:true,restoreBlock:new Promise(done=>{resolve=done})})
  await ui.click("Restore local link")
  assert.ok(ui.checkbox().disabled)
  await ui.click("Confirm local restore")
  assert.ok(ui.find("Close").disabled)
  ui.db.accountGeneration="two"
  resolve()
  await wait()
  assert.deepEqual(ui.restored,[{mode:"recover-page",approval:recoveryApproval}])
  assert.ok(!ui.calls.includes("refresh"))
  assert.equal(ui.db.busy,true)
  assert.doesNotMatch(text(ui.modal),/Restored the original/)
})

test("unreadable page preview has no bypass for the hold step",async t=>{
  const options={noPreview:true}
  const ui=await fixture(t,options)
  assert.ok(ui.find("Check and link safe matches").disabled)
  assert.match(text(ui.modal),/Refresh the preview before applying/)
  options.noPreview=false
  await ui.click("Refresh preview")
  assert.ok(!ui.find("Check and link safe matches").disabled)
})

test("failed recheck after lost acknowledgement forces another preview",async t=>{
  const options={noLocal:true,pageLost:true,failedReload:true}
  const ui=await fixture(t,options)
  await ui.click("Apply selected page updates")
  assert.ok(ui.find("Apply selected page updates").disabled)
  assert.ok(ui.checkbox().disabled)
  assert.ok(!ui.find("Refresh preview").disabled)
  options.failedReload=false
  await ui.click("Refresh preview")
  assert.ok(!ui.find("Undo page update").disabled)
  assert.equal(ui.calls.filter(c=>c==="desktop_page_review.apply").length,1)
})
