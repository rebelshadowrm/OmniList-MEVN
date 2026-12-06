use anyhow::{Context, Result};
use omnilist_desktop::{default_home, Library};
use serde_json::json;
use std::{
    env,
    io::{self, BufRead, Write},
    path::PathBuf,
};

fn main() -> Result<()> {
    let mut args = env::args_os().skip(1);
    let mut home = None;
    let mut external = None;
    let mut stream = false;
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
        } else if arg == "--stream" && !stream {
            stream = true;
        } else {
            anyhow::bail!(
                "Usage: omnilist [--data DIR] [--renpy-save-root DIR] [--stream] < request.json"
            );
        }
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
