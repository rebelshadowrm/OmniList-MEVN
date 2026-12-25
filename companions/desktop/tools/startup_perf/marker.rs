//! A harmless test game. It can only write a timing marker inside our disposable fixture.
#![windows_subsystem = "windows"]
use std::{env, fs, time::{SystemTime, UNIX_EPOCH}};
fn main() {
    let Ok(cwd) = env::current_dir() else { return };
    let Some(dir) = cwd.ancestors().find(|p| {
        p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("omnilist-updater-startup-"))
            && p.join(".benchmark").is_file()
    }) else { return };
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    fs::write(dir.join("launched.txt"), now.to_string()).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(180));
}
