use super::*;

#[cfg(windows)]
fn helper_path(helper: &Path) -> Result<PathBuf> {
    ordinary(helper)?;
    ensure!(
        helper.is_file()
            && helper
                .file_name()
                .is_some_and(|n| n.eq_ignore_ascii_case("es.exe")),
        "Choose the official portable Everything es.exe"
    );
    Ok(helper.canonicalize()?)
}

#[cfg(windows)]
fn run(helper: &Path, args: &[&std::ffi::OsStr]) -> Result<(Option<i32>, String)> {
    use std::{
        io::Read,
        os::windows::process::CommandExt,
        process::{Command, Stdio},
        time::Instant,
    };
    let stdout = tempfile::tempfile()?;
    let mut child = Command::new(helper)
        .args(args)
        .stdin(Stdio::null())
        .stdout(stdout.try_clone()?)
        .stderr(Stdio::null())
        .creation_flags(0x08000000)
        .spawn()?;
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        if let Some(status) = child.try_wait()? {
            use std::io::{Seek, SeekFrom};
            let mut stdout = stdout;
            stdout.seek(SeekFrom::Start(0))?;
            let mut out = String::new();
            stdout.take(1025).read_to_string(&mut out)?;
            ensure!(out.len() <= 1024, "Unexpected Everything output");
            return Ok((status.code(), out.trim().to_owned()));
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            anyhow::bail!("Everything timed out");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

pub fn status(helper: &Path) -> Value {
    #[cfg(not(windows))]
    {
        let _ = helper;
        json!({"helper":"unsupported","ipc":"not_checked","reason":"Everything requires Windows"})
    }
    #[cfg(windows)]
    {
        let present = helper.is_file();
        let Ok(path) = helper_path(helper) else {
            return json!({"helper":if present {"invalid"} else {"missing"},"ipc":"not_checked","reason":"Official portable es.exe was not available at the selected file"});
        };
        let version = match run(&path, &["-version".as_ref()]) {
            Ok((Some(0), version))
                if version.split('.').count() == 4
                    && version.bytes().all(|b| b.is_ascii_digit() || b == b'.') =>
            {
                version
            }
            _ => {
                return json!({"helper":"unusable","ipc":"not_checked","reason":"es.exe could not report its version"})
            }
        };
        match run(&path, &["-get-everything-version".as_ref()]) {
            Ok((Some(0), server)) if !server.is_empty() => {
                json!({"helper":"ready","helperVersion":version,"ipc":"ready","engineVersion":server})
            }
            Ok((code, _)) => {
                json!({"helper":"ready","helperVersion":version,"ipc":"unavailable","exitCode":code,
                "reason": match code {
                    Some(8) => "No Everything search window in this Windows session. The indexing service alone cannot answer ES queries.",
                    Some(7) => "Everything IPC did not return a valid reply.",
                    _ => "Everything IPC version probe failed.",
                }})
            }
            Err(_) => {
                json!({"helper":"ready","helperVersion":version,"ipc":"unavailable","reason":"Everything IPC probe did not finish successfully"})
            }
        }
    }
}

#[cfg(windows)]
pub fn search(helper: &Path, root: &Path) -> Result<(Vec<PathBuf>, bool)> {
    use std::{ffi::OsStr, io::Read};
    let helper = helper_path(helper)?;
    let temp = tempfile::tempdir()?;
    let output = temp.path().join("paths.txt");
    let (code, _) = run(&helper, &[
        OsStr::new("-n"), OsStr::new("4000"), OsStr::new("-timeout"), OsStr::new("5000"),
        OsStr::new("-path"), dunce::simplified(root).as_os_str(), OsStr::new("-full-path"),
        OsStr::new("-export-txt"), output.as_os_str(),
        OsStr::new("file:ext:py;rpy;rpyc <exact:bootstrap.py|exact:__init__.py|exact:00start.rpy|exact:00start.rpyc>"),
    ])?;
    ensure!(code == Some(0), "Everything scoped query failed ({code:?})");
    let mut bytes = vec![];
    fs::File::open(output)?
        .take(4 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= 4 * 1024 * 1024,
        "Everything output exceeds the preview limit"
    );
    let results = String::from_utf8(bytes)?;
    let mut paths = Vec::new();
    let mut count = 0;
    for line in results.trim_start_matches('\u{feff}').lines() {
        count += 1;
        let p = Path::new(line.trim().trim_matches('"'));
        let Some(parent) = p.parent() else { continue };
        let engine = if parent.ends_with("renpy/common") {
            parent.parent()
        } else {
            Some(parent)
        };
        if let Some(game) = engine
            .filter(|e| e.ends_with("renpy"))
            .and_then(Path::parent)
        {
            if game.is_absolute() && game.starts_with(dunce::simplified(root)) {
                paths.push(game.to_owned());
            }
        }
    }
    Ok((paths, count >= 4000))
}

#[cfg(not(windows))]
pub fn search(_helper: &Path, _root: &Path) -> Result<(Vec<PathBuf>, bool)> {
    anyhow::bail!("Everything requires Windows")
}
