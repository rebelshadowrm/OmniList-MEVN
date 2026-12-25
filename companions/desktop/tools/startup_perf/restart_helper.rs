//! Stub connector for the update tests. A pipe stands in for a long provider
//! call. There is no browser, account access, catalog write or network code.
#![windows_subsystem = "windows"]
use std::{
    env, fs,
    io::{self, BufRead, Write},
    path::Path,
};

fn signal(home: &Path, name: &str) -> io::Result<()> {
    let path = home.join(name);
    if let Ok(info) = fs::symlink_metadata(&path) {
        if !info.is_file() || info.is_symlink() {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?
        .write_all(b".")
}

fn main() -> io::Result<()> {
    let exe = env::current_exe()?.canonicalize()?;
    let Some(home) = exe.parent().and_then(Path::parent) else {
        return Ok(());
    };
    if home.parent() != Some(env::temp_dir().canonicalize()?.as_path())
        || !home.file_name().is_some_and(|name| {
            name.to_string_lossy()
                .starts_with("omnilist-updater-startup-")
        })
        || !home.join(".benchmark").is_file()
        || exe != home.join("app/omnilist-f95-worker.exe")
    {
        return Ok(());
    }
    let stdin = io::stdin();
    let mut pipe = stdin.lock();
    let mut line = String::new();
    if pipe.read_line(&mut line)? == 0 {
        return Ok(());
    }
    writeln!(
        io::stdout(),
        "{}",
        r#"{"event":"progress","state":"searching"}"#
    )?;
    signal(home, "helper-started")?;
    while pipe.read_line(&mut line)? > 0 {
        line.clear();
    }
    signal(home, "helper-stopped")
}
