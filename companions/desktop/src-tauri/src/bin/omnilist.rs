use anyhow::{ensure, Context, Result};
use omnilist_desktop::{default_home, desktop_action, verification_uri, Library, Request};
use serde_json::{json, Value};
use std::{
    env,
    io::{self, BufRead, Write},
    path::{Path, PathBuf},
};

// The disposable acceptance client uses the same consent, profile fencing and
// native commands as the window. It cannot select the installed app's profile.
fn pilot_stream(home: &Path, origin: &str) -> Result<()> {
    let port: u16 = origin
        .strip_prefix("http://127.0.0.1:")
        .context("The pilot requires a loopback origin")?
        .parse()?;
    ensure!(
        port > 0 && origin == format!("http://127.0.0.1:{port}"),
        "Invalid pilot port"
    );
    let home = home.canonicalize()?;
    let scratch = home.parent().context("Missing pilot directory")?;
    ensure!(
        home.file_name().is_some_and(|v| v == "desktop")
            && scratch.parent() == Some(env::temp_dir().canonicalize()?.as_path())
            && scratch
                .file_name()
                .and_then(|v| v.to_str())
                .is_some_and(|v| v.starts_with("omnilist-pilot-")),
        "Use an isolated pilot directory in temporary storage"
    );
    let mut output = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let line = line?;
        let result = (|| -> Result<Value> {
            let envelope: Value = serde_json::from_str(&line)?;
            let request: Request = serde_json::from_value(envelope["request"].clone())?;
            let generation = envelope["generation"].as_str().unwrap_or_default();
            // Mirror the window's storage event path in the loopback-only test
            // client. Wait here for the initial results so its caller can
            // deterministically check the independent account-linking pass.
            if matches!(request, Request::DesktopWatch) {
                let (tx, rx) = std::sync::mpsc::channel();
                let result =
                    omnilist_desktop::desktop_watch(&home, generation, true, move |event| {
                        let _ = tx.send(event);
                    })?;
                let mut waiting: std::collections::BTreeSet<_> = result["roots"]
                    .as_array()
                    .context("Missing monitor roots")?
                    .iter()
                    .filter_map(Value::as_str)
                    .collect();
                let until = std::time::Instant::now() + std::time::Duration::from_secs(25);
                while !waiting.is_empty() {
                    let event = rx
                        .recv_timeout(until.saturating_duration_since(std::time::Instant::now()))
                        .context("Fixture roots did not settle")?;
                    if event["generation"] == generation && event["state"] == "ready" {
                        if let Some(root) = event["root"].as_str() {
                            waiting.remove(root);
                        }
                    }
                }
                return Ok(result);
            }
            let consent = matches!(request, Request::DeviceStart { .. });
            let mut result = desktop_action(&home, request, generation, true, Some(origin))?;
            if consent {
                let attempt = result["attempt"].as_str().context("No sign-in attempt")?;
                result["handoff"] = json!(verification_uri(&home, attempt)?);
            }
            Ok(result)
        })();
        let response = match result {
            Ok(value) => json!({"result":value}),
            Err(error) => json!({"error":format!("{error:#}")}),
        };
        writeln!(output, "{response}")?;
        output.flush()?;
    }
    Ok(())
}

// Use the same protected grant, single-process lease and account-generation
// gate as Desktop. This narrow entry point neither accepts credentials nor
// chooses a server. It cannot call unrelated local or account mutations.
fn signed_request(home: &Path, generation: &mut Option<String>, value: Value) -> Result<Value> {
    ensure!(
        matches!(
            value["op"].as_str(),
            Some("desktop_link_safe" | "desktop_page_review")
        ),
        "Signed mode only supports game link and page reviews."
    );
    let request: Request = serde_json::from_value(value)?;
    if generation.is_none() {
        let status = desktop_action(home, Request::DeviceResume, "", false, None)?;
        let current = status["generation"]
            .as_str()
            .filter(|v| !v.is_empty())
            .context(
                "Sign in to OmniList Desktop first. Use Library tools there if the app is open.",
            )?;
        let checked = desktop_action(home, Request::DeviceValidate, current, false, None)?;
        ensure!(checked["state"]=="connected" && checked["offline"]!=true &&
            checked["generation"]==current && checked["accountId"]==status["accountId"],
            "Desktop could not validate the saved account. Sign in again or retry when the Website is available.");
        *generation = Some(current.to_owned());
    }
    desktop_action(home, request, generation.as_deref().unwrap(), false, None)
}

fn signed(home: &Path, stream: bool) -> Result<()> {
    let mut generation = None;
    let mut output = io::stdout().lock();
    if stream {
        for line in io::stdin().lock().lines() {
            let result = serde_json::from_str(&line?)
                .map_err(anyhow::Error::from)
                .and_then(|v| signed_request(home, &mut generation, v));
            let response = match result {
                Ok(value) => json!({"result":value}),
                Err(error) => json!({"error":error.to_string()}),
            };
            writeln!(output, "{response}")?;
            output.flush()?;
        }
    } else {
        let result = signed_request(
            home,
            &mut generation,
            serde_json::from_reader(io::stdin().lock())?,
        )?;
        writeln!(output, "{result}")?;
    }
    Ok(())
}

fn main() -> Result<()> {
    let mut args = env::args_os().skip(1);
    let mut home = None;
    let mut external = None;
    let mut stream = false;
    let mut signed_in = false;
    let mut pilot = None;
    while let Some(arg) = args.next() {
        if arg == "--data" && home.is_none() {
            home = Some(PathBuf::from(
                args.next().context("--data requires a directory")?,
            ));
        } else if arg == "--renpy-save-root" && external.is_none() {
            let path = PathBuf::from(
                args.next()
                    .context("--renpy-save-root requires a directory")?,
            );
            anyhow::ensure!(path.is_absolute(), "Use an absolute Ren’Py save root");
            external = Some(path);
        } else if arg == "--signed-in" && !signed_in {
            signed_in = true;
        } else if arg == "--stream" && !stream {
            stream = true;
        } else if arg == "--pilot-origin" && pilot.is_none() {
            pilot = Some(args.next().context("Missing pilot origin")?);
        } else {
            anyhow::bail!(
                "Usage: omnilist [--data DIR] [--renpy-save-root DIR | --signed-in] [--stream] < request.json"
            );
        }
    }
    if signed_in {
        ensure!(
            pilot.is_none() && external.is_none(),
            "Signed mode uses the normal Desktop server and save configuration."
        );
        return signed(&home.map_or_else(default_home, Ok)?, stream);
    }
    if let Some(origin) = pilot {
        ensure!(
            stream && external.is_some(),
            "Use --stream and --renpy-save-root for the pilot"
        );
        return pilot_stream(
            &home.context("Use --data for the pilot")?,
            origin.to_str().context("Invalid pilot origin")?,
        );
    }
    let home = home.map_or_else(default_home, Ok)?;
    let mut library = match external {
        Some(path) => Library::open_with_external(&home, Some(path))?,
        None => Library::open(&home)?,
    };
    if stream {
        let mut output = io::stdout().lock();
        for line in io::stdin().lock().lines() {
            let line = line?;
            let response = match serde_json::from_str(&line)
                .map_err(anyhow::Error::from)
                .and_then(|request| library.execute(request))
            {
                Ok(result) => json!({"result":result}),
                Err(error) => json!({"error":format!("{error:#}")}),
            };
            writeln!(output, "{}", response)?;
            output.flush()?;
        }
    } else {
        let req = serde_json::from_reader(io::stdin().lock())?;
        println!("{}", serde_json::to_string_pretty(&library.execute(req)?)?);
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signed_cli_rejects_unrelated_requests_and_unsigned_profiles() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut generation = None;
        let denied = signed_request(
            dir.path(),
            &mut generation,
            json!({"op":"connect","origin":"https://example.test"}),
        )
        .unwrap_err();
        assert!(denied.to_string().contains("only supports"));
        for op in ["desktop_link_safe", "desktop_page_review"] {
            let missing = signed_request(
                dir.path(),
                &mut generation,
                json!({"op":op,"mode":"preview"}),
            )
            .unwrap_err();
            assert!(
                missing.to_string().contains("Sign in to OmniList Desktop"),
                "{missing}"
            );
            assert!(generation.is_none());
        }
        assert!(!dir.path().join("profiles").exists());
        Ok(())
    }
}
