//! Read-only aggregate measurement helper. Pass a JSON array on stdin.
//! This never opens Desktop, scans storage or echoes any input values.
use serde::Deserialize;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    file_identity: serde_json::Value,
    title: String,
    #[serde(default)]
    creator: String,
    reason: String,
    #[serde(default)]
    corroborated: bool,
}
fn main() -> anyhow::Result<()> {
    let rows: Vec<Input> = serde_json::from_reader(std::io::stdin().lock())?;
    let classes: Vec<_> = rows
        .iter()
        .map(|r| {
            omnilist_desktop::classify_review(
                &r.file_identity,
                &r.title,
                &r.creator,
                &r.reason,
                r.corroborated,
            )
        })
        .collect();
    println!("{}", serde_json::to_string(&classes)?);
    Ok(())
}
