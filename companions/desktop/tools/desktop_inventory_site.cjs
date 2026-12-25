// Use the Website's existing recovery fixture and Desktop's real pilot stream.
// All users, approvals, folders and writes belong to a disposable loopback site.
const assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto')
const {createServer} = require('node:net')
const {createServer:createProvider} = require('node:http')
const {once} = require('node:events')
const {mkdtemp, mkdir, writeFile} = require('node:fs/promises')
const {tmpdir} = require('node:os')
const {join, resolve} = require('node:path')
const {setTimeout:delay} = require('node:timers/promises')
const child = require('node:child_process')
const API = '/api/companion/v1'

async function withDesktopSite(website, run, faultFixture) {
    // recoverySite normally binds port 0 and advertises a bare loopback
    // origin. Pin its disposable port so the real native consent check can
    // validate the exact origin, including across Website restarts.
    const listener = createServer()
    listener.listen(0,'127.0.0.1')
    await once(listener,'listening')
    const port = String(listener.address().port)
    const origin = 'http://127.0.0.1:' + port
    listener.close()
    await once(listener,'close')
    const fork = child.fork
    let site
    try {
        child.fork = (file, args, options) => {
            if (options?.env?.HOST !== '127.0.0.1' || options.env.PORT !== '0') return fork(file,args,options)
            return fork(file,args,{...options,windowsHide:true,
                ...(faultFixture && {execArgv:[...options.execArgv,'--require',require.resolve('./desktop_link_faults.cjs')]}),
                env:{...options.env,PORT:port,OMNILIST_SITE_ORIGIN:origin,
                    ...(faultFixture && {OMNILIST_LINK_FIXTURE:faultFixture})}})
        }
        site = require(join(resolve(website),'server','tests','fixtures','recoverySite.cjs'))
    } finally {
        child.fork = fork
    }
    return site.withSite(async fixture => {
        assert.equal(fixture.getOrigin(),origin)
        return run(fixture)
    })
}

async function browserSession(origin, credentials) {
    const base = origin + '/api/companion/link'
    const post = (url, body, Cookie) => fetch(url,{method:'POST',headers:{
        Origin:origin,'Content-Type':'application/json',...(Cookie && {Cookie})},
        body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(15000)})
    const login = await post(origin + '/api/login',credentials)
    assert.equal(login.status,200)
    const cookie = login.headers.getSetCookie().map(raw => raw.split(';')[0]).join('; ')
    const client_id = 'omnilist-browser'
    const pending = await post(base+'/device',{client_id})
    assert.equal(pending.status,200)
    const {user_code,device_code,interval,verification_uri} = await pending.json()
    assert.equal(verification_uri, origin+'/link')
    const inspected = await post(base+'/verification/inspect',{user_code},cookie)
    assert.equal((await inspected.json()).client_id,client_id)
    assert.equal((await post(base+'/verification/decision',{user_code,client_id,decision:'approve'},cookie)).status,204)
    await delay(interval*1000+100)
    const response = await post(base+'/token',{client_id,device_code,
        grant_type:'urn:ietf:params:oauth:grant-type:device_code'})
    assert.equal(response.status,200)
    return response.json()
}

async function withLinkedDesktop(site, binary, run, label='desktop-'+randomUUID()) {
    const {start,link,fixtureStage} = await import('./pilot-account.mjs')
    const origin = site.getOrigin()
    assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/)
    assert.match(site.uri,/^mongodb:\/\/127\.0\.0\.1:\d+\/omnilist_recovery_disposable/)
    const scratch = await mkdtemp(join(tmpdir(),'omnilist-pilot-'))
    const credentials = {email:label+'@example.test',password:randomUUID()}
    const {_id:owner} = await site.send('/api/register',null,credentials,201)
    let app = await start(scratch,origin,resolve(binary))
    const call = (op, fields) => app.call(op, fields)
    const sync = () => call('desktop_sync',{scan:false,enroll:false})
    async function restartDesktop(nextBinary=binary) {
        await app.close()
        app = await start(scratch,origin,resolve(nextBinary))
        const result = await call('device_restore')
        assert.equal(result.accountId,owner)
    }
    async function install(thread, playedVersion, declaredTitle='Synthetic Installation '+thread) {
        assert.match(declaredTitle,/^[A-Za-z0-9 ]{1,80}$/)
        assert.match(thread,/^[1-9]\d{0,14}$/)
        const root = join(scratch,'private-fixtures-'+thread)
        const folder = join(root,'Synthetic-locally-installed')
        await mkdir(join(folder,'game'),{recursive:true})
        await mkdir(join(folder,'renpy'))
        await writeFile(join(folder,'renpy','bootstrap.py'),'# disposable')
        await writeFile(join(folder,'SyntheticGame.exe'),'MZ-test data')
        await writeFile(join(folder,'game','options.rpy'),
            'define config.name = "'+declaredTitle+'"\ndefine config.version = "1.5"\ndefine config.save_directory = None\n')
        await call('desktop_adopt',{path:root,legacy:false,enroll:false,provisional:false})
        await call('scan_root',{path:root})
        const copy = (await call('f95_discovery')).rows.find(item => item.path.includes('private-fixtures-'+thread))
        assert(copy,'Missing synthetic detection')
        const request = {installation:copy.installation,evidence:copy.evidence,reference:thread}
        const preview = await call('f95_review_thread',{...request,mode:'preview'})
        assert.equal(preview.thread.id,thread)
        await call('f95_review_thread',{...request,mode:'confirm'})
        if (playedVersion) await call('progress',{media:copy.media,state:'in_progress',played_version:playedVersion,followed:false})
        return copy.media
    }
    try {
        const [linked,browser] = await Promise.all([link(call,{origin,...credentials}),browserSession(origin,credentials)])
        assert.equal(linked,owner)
        const read = () => site.send(API+'/desktop-inventory',browser.access_token)
        return await run({origin,owner,browser,read,sync,install,restartDesktop,call,credentials,scratch})
    } catch (error) {
        if (error.message === 'Native request failed') throw Error('Native command failed at '+fixtureStage())
        throw error
    } finally {
        try { await call('device_disconnect') } catch { /* Already revoked by the test. */ }
        await app.close()
    }
}

async function test(site,binary) {
    const provider = createProvider((req,res) => {
        res.setHeader('Content-Type','application/json')
        if (req.url === '/fast?ids=99102') return res.end(JSON.stringify({'99102':1700000000}))
        if (req.url === '/full/99102?ts=1700000000') return res.end(JSON.stringify({
            name:'Synthetic Installation',version:'2.0',status:'2',description:'A synthetic archived game page.'
        }))
        res.statusCode = 404
        res.end('{}')
    }).listen(0,'127.0.0.1')
    await once(provider,'listening')
    try {
        await site.restart(undefined,false,'http://127.0.0.1:'+provider.address().port)
        await verifySite(site,binary)
    } finally {
        provider.close()
    }
}

async function verifySite(site,binary) {
    const other = await site.account('isolated-second-account')
    return withLinkedDesktop(site,binary,async ({read,install,sync,call,restartDesktop,owner,browser}) => {
        assert.equal((await read()).reason,'not-connected')
        assert.equal((await sync()).inventory.complete,false)
        const media = await install('99102','0.9')
        const result = await sync()
        assert.equal(result.enrolled,0)
        assert.equal(result.inventory.count,1)
        const expected = [{externalId:'99102',installed:true,saveOnly:false,played:true,
            ambiguous:false,version:'1.5',playedVersion:'0.9',playedStatus:'playing'}]
        const snapshot = await read()
        assert.equal(snapshot.ownerId,owner)
        assert.equal(snapshot.complete,true)
        assert.deepEqual(snapshot.records,expected)
        assert.equal((await site.send(API+'/sync',browser.access_token)).changes.length,0)
        assert.deepEqual((await site.send(API+'/desktop-inventory',other.browser)).records,[])
        await restartDesktop()
        await sync()
        assert.deepEqual((await read()).records,expected)
        assert.equal((await call('library')).media.find(item=>item.id===media).accountTracked ?? false,false)
        const enrollment = {savedWorkRevision:1,existing:'skip',rows:[{
            baseRevision:0,media:{kind:'GAME',title:'Synthetic Installation',allowPublicPlaceholder:true,
                externalRefs:[{domain:'GAME',provider:'F95',externalId:'99102'}]},
            patch:{status:'playing',visibility:'private',lastPlayedVersion:{value:'0.9'},installedVersion:{value:'1.5'}}
        }]}
        const save = () => site.send(API+'/imports',browser.access_token,enrollment)
        const first = (await save()).results[0]
        assert.equal(first.outcome.state,'linked')
        const saved = first.outcome.saved
        assert.equal(saved.tracking.visibility,'private')
        const evidence = () => site.send(API+'/game-cleanup-evidence',browser.access_token,{threads:['99102']})
        const check = (await evidence()).rows[0]
        assert.equal(check.state,'tracked')
        assert.equal(check.pageReady,true)
        assert.equal(check.trackingId,saved.trackingId)
        assert.equal(check.mediaId,saved.mediaId)
        assert.equal(check.version,'2.0')
        assert.equal((await save()).results[0].state, 'skipped')
        const linked = async () => {
            await sync()
            const entries = (await call('library')).media.filter(row => row.accountTracked)
            assert.equal(entries.length,1)
            assert.equal(entries[0].id,media)
            assert.equal(entries[0].accountEntity,saved.mediaId)
            assert.equal(entries[0].accountPlayedVersion,'0.9')
            assert.equal(entries[0].accountInstalledVersion,'1.5')
            assert.deepEqual(entries[0].accountThreads,['99102'])
        }
        await linked()
        await site.restart()
        assert.deepEqual((await read()).records,expected)
        assert.equal((await evidence()).rows[0].pageReady,true)
        await restartDesktop()
        await linked()
        const disconnected = await call('device_disconnect')
        assert.equal(disconnected.revoked,true)
        assert.equal((await read()).reason,'not-connected')
        await assert.rejects(sync)
        console.log(JSON.stringify({ok:true,nativeConsent:true,browserConsent:true,accounts:2,installed:1,
            playedVersion:'0.9',automaticImports:0,explicitPrivateEnrollment:1,duplicateTracking:0,
            archivedVersion:'2.0',desktopRestart:true,websiteRestart:true,revoked:true}))
    })
}

module.exports = {withDesktopSite,withLinkedDesktop}
if (require.main === module) {
    const [, , website, binary] = process.argv
    withDesktopSite(website,site => test(site,binary)).catch(error => {
        console.error(error.message)
        process.exitCode = 1
    })
}
