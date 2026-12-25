// Build dist, the native pilot and the isolated window fixture first.
// Args: Website checkout, pilot CLI exe, fixture-window exe, PNG directory.
const {withScenario,payload}=require('./desktop_link_site.cjs')
const {resolve,join}=require('node:path')
const {spawn}=require('node:child_process')
const {once}=require('node:events')
const {mkdir}=require('node:fs/promises')
const [website,binary,window,output]=process.argv.slice(2).map(p=>resolve(p))
withScenario(website,binary,async({confirm,seed,site,other,scratch,origin,fault})=>{
    await mkdir(output,{recursive:true})
    await confirm()
    await seed([31])
    await site.send('/api/companion/v1/imports',other.desktop,payload([31]))
    const child=spawn('python',[join(__dirname,'desktop_link_window.py'),scratch,origin,window,output,fault],
        {windowsHide:true,stdio:['ignore','inherit','inherit']})
    const [code]=await once(child,'exit')
    if (code!==0) throw Error('Disposable Tauri test failed')
}).catch(err=>{console.error(err);process.exitCode=1})
