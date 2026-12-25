"""Build a private concurrency probe from either the preserved or current source."""
import shutil,sys
from pathlib import Path
source,sandbox=map(Path,sys.argv[1:])
here=Path(__file__).resolve().parent
base=(here.parents[1]/'artifacts').resolve()
if not sandbox.resolve().is_relative_to(base) or sandbox.name not in ('contention-old','contention-new'):
    raise ValueError('Choose an isolated test folder')
for part in ('src-tauri/src','src-tauri/tests/fixtures','tools/f95_web'):
    if (source/part).exists():shutil.copytree(source/part,sandbox/part,dirs_exist_ok=True)
for part in ('src-tauri/build.rs','src-tauri/tauri.conf.json','src-tauri/Cargo.toml','src-tauri/Cargo.lock'):
    shutil.copyfile(source/part,sandbox/part)
hook=Path("src-tauri/installer-safety.nsh")
if (source/hook).is_file():
    shutil.copyfile(source/hook,sandbox/hook)
cargo=sandbox/'src-tauri/Cargo.toml'
import re
cargo.write_text(re.sub(r'(?m)^rusqlite=.*$',lambda m:m[0].replace('"bundled"', '"bundled","trace"'),cargo.read_text(encoding='utf8')),encoding='utf8')
rust=cargo.parent/'src'
shutil.copyfile(here/'contention.rs',rust/'desktop_scope/contention.rs')
with (rust/'desktop_scope.rs').open('a',encoding='utf8') as out:out.write('\nmod contention;\npub use contention::probe;\n')
with (rust/'lib.rs').open('a',encoding='utf8') as out:out.write('\npub use desktop_scope::probe;\n')
(rust/'bin/contention.rs').write_text('''use std::path::Path;
fn main()->anyhow::Result<()>{
 let args=std::env::args().collect::<Vec<_>>();
 omnilist_desktop::probe(Path::new(&args[1]),args[2].parse()?,Path::new(&args[3]),&args[4])
}''',encoding='utf8')


# Exercise the selected version's actual index checkpoint. Extract only its
# database block, so the test cannot touch the personal game paths.
observe=(rust/'indexing/observe.rs').read_text(encoding='utf8')
start=observe.index('if !update.is_empty() || last.is_some() {')
stop=observe.index('for p in changes {',start)
block=observe[start:stop].replace('self.identity','identity')
assert 'UPDATE storage_identity SET audit_after=' in block and 'tx.commit()' in block
with (rust/'indexing.rs').open('a',encoding='utf8') as out:
    out.write('''
pub(crate) fn replay_checkpoint(db:&Library,root:&str,identity:&str)->Result<()> {
    let last=Some("replay".to_owned());
    let update=Vec::<(String,String,String)>::new();
    '''+block+'''
    Ok(())
}
''')
diagnostics='crate::database::diagnostics(&db.db)?' if (rust/'database.rs').is_file() else 'Value::Null'
with (rust/'desktop_scope/contention.rs').open('a',encoding='utf8') as out:
    out.write('\nfn writes(db:&Library)->Result<Value>{ Ok('+diagnostics+') }\n')
