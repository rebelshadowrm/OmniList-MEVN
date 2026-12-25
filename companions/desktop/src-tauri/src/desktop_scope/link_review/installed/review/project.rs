//! A package approval alone cannot attest the relationship between a short
//! enrolled name and a different public title. Revalidate the same lookup,
//! exact basis and current installation for every copy before sending a flag.
use super::*;
use f95_discovery::declared::NAMED;
use package_match::unity_project;
use rusqlite::Connection;
use std::path::Path;

#[derive(Clone, Copy)]
pub(super) enum Alias {
    Unity,
    Named,
}

impl Alias {
    // This only selects the proof to require. The package resolver, not
    // this spelling check, establishes the actual relationship.
    pub(super) fn for_page(title: &str, enrolled: &Value) -> Option<Self> {
        let name = enrolled.as_str().filter(|value| !value.is_empty())?;
        if title
            .strip_suffix(name)
            .is_some_and(|lead| lead.ends_with("'s "))
        {
            return Some(Self::Named);
        }
        let (word, rest) = title.split_once(' ')?;
        (word.len() >= 6 && rest.contains(' ') && name.eq_ignore_ascii_case(word))
            .then_some(Self::Unity)
    }

    pub(super) fn verify(self, library: &Library, work: &Local, page_title: &Value) -> Result<()> {
        let first = &work.checked.first().context("No verified package.")?.hint;
        let catalog =
            package_match::open(&library.home).context("Refresh the saved game search.")?;
        let stamp = || -> rusqlite::Result<(i64, i64)> {
            Ok((
                library
                    .db
                    .query_row("PRAGMA data_version", [], |r| r.get(0))?,
                catalog.query_row("PRAGMA data_version", [], |r| r.get(0))?,
            ))
        };
        let before = stamp()?;
        let mut seen = BTreeSet::new();
        ensure!(
            work.row["copies"].as_u64() == Some(work.checked.len() as u64)
                && work.checked.iter().all(|copy| {
                    seen.insert(&copy.install)
                        && copy.hint == *first
                        && confirmed_project(self, library, work, copy, page_title, &catalog)
                            .is_some()
                })
                && before == stamp()?,
            "The package or its search changed. Review the game before linking."
        );
        Ok(())
    }
}

// Confirmed rows hide their original search during ordinary discovery.
// A matching fingerprint, approval, confirmation and unchanged decision are
// all necessary, even if a different algorithm would accept the same ID.
fn confirmed_project(
    expected: Alias,
    library: &Library,
    work: &Local,
    copy: &Check,
    page_title: &Value,
    catalog: &Connection,
) -> Option<()> {
    let entry = work.row["installs"].as_array()?.iter().find(|i| {
        i["installation"] == copy.install && i["current"] == true && i["confirmed"] == true
    })?;
    let evidence = entry["evidence"].as_str()?;
    let id = copy.hint["id"].as_str()?;
    if !copy.package_name
        || entry["declaredTitle"] != copy.identity["title"]
        || entry["creator"] != copy.identity["creator"]
    {
        return None;
    }
    match expected {
        Alias::Unity
            if entry["engine"] == "Unity" && copy.identity["source"] == "Unity app.info" =>
        {
            ()
        }
        Alias::Named
            if entry["engine"] == "Ren'Py"
                && entry["declaredTitle"] == *page_title
                && (entry["creator"].is_null() || entry["creator"] == copy.hint["creator"]) =>
        {
            ()
        }
        _ => return None,
    }
    let (raw, decision, path, title, launcher, version) = library.db.query_row(
        "SELECT o.details,d.decision,i.path,i.title,i.launcher,i.version
         FROM installation i JOIN observation o ON o.installation=i.id
         JOIN scan_state s ON s.path=i.root AND s.state='complete'
         JOIN f95_lookup d ON d.installation=i.id AND d.evidence=?2
         JOIN f95_confirmation f ON f.installation=i.id AND f.evidence=d.evidence
         JOIN desktop_link_candidate c ON c.installation=i.id AND c.evidence=d.evidence
         WHERE i.id=?1 AND i.media_id=?3 AND i.available=1 AND c.approved=1
           AND c.reason='package_name_match' AND f.thread=c.thread AND c.thread=?4 AND c.fingerprint=?5
           AND NOT EXISTS(SELECT 1 FROM f95_declined_match WHERE installation=i.id AND thread_id=?6)
           AND NOT EXISTS(SELECT 1 FROM provider_ref WHERE media_id=i.media_id AND upper(provider)='F95')
           AND NOT EXISTS(SELECT 1 FROM installation_source WHERE installation=i.id AND upper(provider)='F95' AND external_id<>?6)
           AND NOT EXISTS(SELECT 1 FROM f95_confirmation WHERE installation=i.id AND json_extract(thread,'$.id') IS NOT ?6)",
        params![copy.install, evidence, work.media(), copy.hint.to_string(), copy.fingerprint, id],
        |r| Ok((r.get::<_,String>(0)?, r.get::<_,String>(1)?, r.get::<_,String>(2)?,
            r.get::<_,String>(3)?, r.get::<_,String>(4)?, r.get::<_,Option<String>>(5)?))
    ).ok()?;
    let details: Value = serde_json::from_str(&raw).ok()?;
    if entry["path"] != path
        || entry["version"].as_str() != version.as_deref()
        || f95_discovery::key(&path, &title, Some(&launcher), &details).ok()? != evidence
    {
        return None;
    }
    let mut row =
        serde_json::to_value(serde_json::from_str::<f95_discovery::Decision>(&decision).ok()?)
            .ok()?;
    // A signed cache-only review can retain the complete unselected
    // search. Require its original one-page receipt before replaying it.
    if row["reason"] == "no_title_candidate" && row["thread"].is_null() {
        let queries = row["queries"].as_array()?;
        let search = |q: &Value| q["field"] == "search" && q["pages"] == 1 && q["limited"] == false;
        let reason = match expected {
            Alias::Unity if queries.first().is_some_and(search) => "filename_match",
            Alias::Named
                if queries
                    .iter()
                    .any(|q| search(q) && q["results"] == 1 && q["term"] == *page_title) =>
            {
                "file_title_match"
            }
            _ => return None,
        };
        row["reason"] = json!(reason);
        row["thread"] = copy.hint.clone();
    }
    if row["thread"] != copy.hint {
        return None;
    }
    row["fileIdentity"] = copy.identity.clone();
    row["engine"] = entry["engine"].clone();
    row["path"] = json!(path);
    row["version"] = json!(version);
    row["recordedChoices"] = json!([]); // guarded by the provider_ref check above
                                        // The Ren'Py named basis itself requires the separate title receipt.
                                        // The Unity basis returns its complete multi-result receipt as well.
    let result =
        package_match::eligible_with_receipt(&row, &details, Path::new(&launcher), catalog)?;
    if !matches!(
        (expected, result),
        (Alias::Unity, (unity_project::BASIS, Some(_))) | (Alias::Named, (NAMED, None))
    ) || !library
        .package_unchanged(&copy.install, &copy.fingerprint, &copy.identity, None)
        .ok()?
    {
        return None;
    }
    Some(())
}
