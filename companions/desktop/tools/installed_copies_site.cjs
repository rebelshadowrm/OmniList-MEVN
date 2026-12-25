// Real Desktop and Website, with disposable owner, roots and save files.
// An optional older CLI reproduces an upgrade from one page per folder.
const assert=require('node:assert/strict')
const {mkdir,writeFile,readFile}=require('node:fs/promises')
const {join}=require('node:path')
const {withDesktopSite,withLinkedDesktop}=require('./desktop_inventory_site.cjs')
const [website,binary,previous]=process.argv.slice(2)

async function exercise(site) {
    await withLinkedDesktop(site,previous || binary,async ({scratch,call,browser,restartDesktop,sync})=>{
        const files=new Map()
        const write=async (path,value)=>{
            await writeFile(path,value)
            files.set(path,Buffer.from(value))
        }
        const install=async (group,name,version,project,played=false)=>{
            const folder=join(scratch,group,name)
            await mkdir(join(folder,'renpy'),{recursive:true})
            await mkdir(join(folder,'game','saves'),{recursive:true})
            await write(join(folder,'renpy','bootstrap.py'),'# disposable engine')
            await write(join(folder,'game','options.rpy'),'define config.name = "Open Garden"\ndefine config.version = "'+version+
                '"\ndefine config.save_directory = '+(project?'"'+project+'"':'None')+'\n')
            if(played) await write(join(folder,'game','saves','1-1-LT1.save'),Buffer.from([0x80,4,0x00]))
            return folder
        }
        const addRoot=async group=>{
            const path=join(scratch,group)
            await call('desktop_adopt',{path,legacy:false,enroll:false,provisional:false})
            await call('scan_root',{path})
        }
        const track=async()=>{
            const plan=await call('desktop_link_initial',{compare_catalog:true})
            if(plan.pages.length)await call('desktop_link_pages',{media:plan.pages})
            return call('library')
        }
        const tracked=async()=>(await site.send('/api/companion/v1/sync',browser.access_token)).changes.filter(c=>c.type==='tracking'&&!c.deleted)
        const project='OpenGarden-1588390234'
        const earlier=await install('Stored','OpenGarden-Supporter','0.07_extended_supporter',project,true)
        const later=await install('Unsorted','OpenGarden-Alpha','0.09_V4_Alpha',project)
        const saves=join(scratch,'test-saves',project)
        await mkdir(saves,{recursive:true})
        await write(join(saves,'persistent'),Buffer.from('unchanged'))
        await addRoot('Stored')
        await addRoot('Unsorted')
        let view=await track()
        if(previous){
            assert.equal(view.media.length,2,'old client should reproduce the split')
            assert.equal((await tracked()).length,2)
            const playing=view.media.find(g=>g.accountStatus==='playing')
            assert.ok(playing,'old playing entry')
            await restartDesktop(binary)
            view=await track()
            assert.equal(view.media.length,2,'sync preserves both existing account pages')
            assert.equal((await sync()).combined,0)
            assert.equal((await tracked()).length,2)
            const preserved=view.media.find(g=>g.accountTracking===playing.accountTracking)
            assert.equal(preserved?.accountEntity,playing.accountEntity)
            assert.equal(preserved?.accountStatus,'playing')
            for(const [path,bytes] of files)assert.deepEqual(await readFile(path),bytes)
            console.log('PASS: upgrade preserves both tracking records and every file')
            return
        }
        assert.equal(view.media.length,1,'one entry for two folders')
        assert.equal(view.entries.length,2)
        assert.equal(view.media[0].installations.length,2)
        assert.equal(view.media[0].primaryChosen,false)
        assert.equal(view.media[0].accountStatus,'playing')
        assert.equal((await tracked()).length,1)
        const game=view.media[0], alpha=view.entries.find(e=>e.path.endsWith('OpenGarden-Alpha'))
        assert.ok(alpha)
        await call('set_active',{installation:alpha.id})
        await restartDesktop(binary)
        await call('scan')
        view=await track()
        assert.equal(view.media[0].active,alpha.id)
        assert.equal(view.media[0].primaryChosen,true)
        assert.equal(view.media[0].version,'0.09_V4_Alpha')
        assert.equal(view.media[0].accountTracking,game.accountTracking)
        assert.equal(view.media[0].accountStatus,'playing')
        assert.equal(view.entries.length,2)
        await install('Stored','OpenGarden-Beta','0.08',project)
        await install('Stored','OpenGarden-Other','0.09','Unrelated-1234567890')
        await install('Stored','OpenGarden-Season_2','0.07',project)
        await install('Stored','OpenGarden-NoNamespace','0.08',null)
        await call('scan')
        view=await track()
        const retained=view.media.find(g=>g.accountTracking===game.accountTracking)
        assert.equal(retained?.installations.length,3,'the unrelated edition must not block a matching third build')
        assert.equal(retained.active,alpha.id)
        assert.equal(view.media.length,4)
        assert.equal((await tracked()).length,4)
        assert.equal((await sync()).combined,0)
        for (const [path,bytes] of files)assert.deepEqual(await readFile(path),bytes)
        assert.ok(earlier!==later)
        console.log('PASS: '+(previous?'upgrade':'initial')+', one page, two builds, play status, primary, restart, third build, edition and namespace guards, unchanged files')
    })
}
withDesktopSite(website,exercise).catch(error=>{console.error(error);process.exitCode=1})
