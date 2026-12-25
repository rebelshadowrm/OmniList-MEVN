//! Test driver compiled only into the disposable app built by window_fixture.py.
//! The installed app and its Cargo manifest never include this file. The normal
//! --update-pilot checks have already verified every scratch directory and URL.
use std::{
    env,
    fs::File,
    io::{BufRead, BufReader, Write},
    os::windows::io::FromRawHandle,
    sync::{Mutex, OnceLock},
};
use tauri::{webview::PageLoadEvent, Webview};

static OUTPUT: OnceLock<Mutex<File>> = OnceLock::new();

fn inherited(name: &str) -> File {
    let handle = env::var(name).unwrap().parse::<usize>().unwrap();
    assert!(handle > 0 && handle != usize::MAX);
    // The fixture passes distinct anonymous pipe handles via an explicit
    // PROC_THREAD_ATTRIBUTE_HANDLE_LIST. Each handle is taken exactly once.
    unsafe { File::from_raw_handle(handle as _) }
}

#[tauri::command]
pub fn fixture_result(result: serde_json::Value) {
    let mut out = OUTPUT.get().unwrap().lock().unwrap();
    let _ = writeln!(out, "{result}");
}

pub fn attach<R: tauri::Runtime>(view: &Webview<R>, event: &tauri::webview::PageLoadPayload<'_>) {
    if view.label() != "main" || event.event() != PageLoadEvent::Finished || OUTPUT.get().is_some()
    {
        return;
    }
    assert_eq!(event.url().host_str(), Some("tauri.localhost"));
    let input = inherited("OMNILIST_FIXTURE_READ");
    let output = inherited("OMNILIST_FIXTURE_WRITE");
    OUTPUT.set(Mutex::new(output)).unwrap();
    let view = view.clone();
    std::thread::spawn(move || {
        for request in BufReader::new(input).lines().map_while(Result::ok) {
            if !view
                .url()
                .is_ok_and(|url| url.host_str() == Some("tauri.localhost"))
            {
                break;
            }
            let Ok(expression) = serde_json::from_str::<String>(&request) else {
                break;
            };
            // The expressions originate only from our parent smoke harness.
            // No listening endpoint or filesystem-based script exchange.
            let script = format!(
                r#"void (async () => {{
                    let result;
                    try {{
                        const value = await ({expression});
                        result = {{ value: value ?? null }};
                        JSON.stringify(result);
                    }} catch (e) {{
                        result = {{ error: e.name || 'Fixture error' }};
                    }}
                    await window.__TAURI_INTERNALS__.invoke("fixture_result", {{ result }});
                }})()"#
            );
            if view.eval(script).is_err() {
                break;
            }
        }
    });
}
