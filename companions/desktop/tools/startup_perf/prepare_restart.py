"""Build isolated update-pilot copies and a disposable signed receipt writer.

The marker program only records launch. It does not replace any executable,
install a product, modify system settings, take focus or register anything.
"""
from __future__ import annotations
from pathlib import Path
import argparse,json,os,shutil,subprocess,sys,tempfile
from fixture import BENCH,ROOT

if not __debug__ or not os.environ.get('OMNI_BENCH_DIR'):
    raise RuntimeError('Set OMNI_BENCH_DIR to a new folder below Desktop artifacts and run Python with assertions enabled.')

def check(cmd,env,cwd=ROOT,quiet=False):
    completed=subprocess.run(cmd,cwd=cwd,env=env,capture_output=quiet,creationflags=subprocess.CREATE_NO_WINDOW)
    if completed.returncode:
        raise RuntimeError("Fixture build command failed: "+Path(cmd[0]).name)

def env_for_build():
    env={k:v for k,v in os.environ.items() if not k.upper().startswith(('TAURI_SIGNING_','OMNILIST_','TAURI_CONFIG','WEBVIEW2_'))}
    env.update(CARGO_NET_OFFLINE="true",TAURI_SIGNING_PRIVATE_KEY_PASSWORD="")
    return env

def prepare():
    env=env_for_build()
    nsis=Path(os.environ["LOCALAPPDATA"])/'tauri/NSIS/makensis.exe'
    tauri=['node.exe',ROOT/'node_modules/@tauri-apps/cli/tauri.js','signer']
    target=BENCH/'handoff'
    assert BENCH!=ROOT and BENCH.is_relative_to((ROOT/'artifacts').resolve())
    target.mkdir(parents=True,exist_ok=False)
    assert '$' not in str(target) and '"' not in str(target)
    program=target/'pilot-setup.exe'
    marker=target/'handoff.txt'
    script=target/'receipt.nsi'
    script.write_text(rf'''
Unicode true
Name "OmniList disposable test receipt"
OutFile "{program}"
RequestExecutionLevel user
SilentInstall silent
Section
 FileOpen $0 "{marker}" a
 FileSeek $0 0 END
 FileWrite $0 "ok$\r$\n"
 FileClose $0
SectionEnd
''',encoding='utf-8')
    check([nsis,'/V2',script],env)
    with tempfile.TemporaryDirectory(prefix='omnilist-receipt-',dir=target) as temp:
        private_key=Path(temp)/'key'
        check([*tauri,'generate','--ci','--write-keys',private_key],env,quiet=True)
        shutil.copyfile(private_key.with_suffix('.pub'),target/'pilot.pub')
        check([*tauri,'sign','--private-key-path',private_key,'--app-version','1.0.1',program],env,quiet=True)
        assert program.with_suffix('.exe.sig').is_file()
    check(['rustc.exe',ROOT/'tools/startup_perf/marker.rs','-o',BENCH/'marker.exe'],env,cwd=target)
    check(['rustc.exe','--edition','2021',ROOT/'tools/startup_perf/restart_helper.rs','-o',BENCH/'restart-helper.exe'],env,cwd=target)

def build(source,label,version,jobs):
    assert label.isalnum() and source.is_dir()
    env=env_for_build()
    public=(BENCH/'handoff'/'pilot.pub').read_text(encoding='utf8').strip()
    env['TAURI_CONFIG']=json.dumps({"version":version,"plugins":{"updater":{
        "pubkey":public,"dangerousInsecureTransportProtocol":True,"windows":{"installMode":"quiet"}}}})
    # Keep this copy beneath the standalone checkout so its locked Vite dependencies resolve.
    copy=BENCH/('src-'+label)
    copy.mkdir(exist_ok=False)
    for name in ('src','src-tauri/src','src-tauri/tests/fixtures','src-tauri/icons',
                'src-tauri/capabilities','tools/f95_web'):
        shutil.copytree(source/name,copy/name)
    for name in ('package.json','package-lock.json','vite.config.ts','tsconfig.json','index.html',
                 'src-tauri/Cargo.lock','src-tauri/Cargo.toml','src-tauri/build.rs','src-tauri/tauri.conf.json'):
        shutil.copy2(source/name,copy/name)
    # Current bundles use an NSIS hook. Older baselines predate it.
    hook = Path("src-tauri/installer-safety.nsh")
    if (source/hook).is_file():
        shutil.copy2(source/hook,copy/hook)
    check(['node.exe',ROOT/'node_modules/vite/bin/vite.js','build'],env,cwd=copy)
    target=BENCH/'target'
    check(['cargo.exe','build','--offline','--locked','--release','--no-default-features','--features',
            'updater-pilot,custom-protocol','--manifest-path',copy/'src-tauri/Cargo.toml','--target-dir',
            target,'--bin','omnilist-desktop','--bin','omnilist','-j',str(jobs)],env,cwd=copy)
    dest=BENCH/label
    dest.mkdir(exist_ok=False)
    for f in ['omnilist-desktop.exe','omnilist.exe']:
        shutil.copy2(target/'release'/f,dest/f)
    print('Isolated update-pilot build ready',label,version,flush=True)

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('label')
    p.add_argument('version')
    p.add_argument('--source',type=Path,default=ROOT)
    p.add_argument('--jobs',type=int,default=3)
    a=p.parse_args()
    if not (BENCH/'handoff').exists():
        prepare()
    build(a.source.resolve(strict=True),a.label,a.version,a.jobs)
