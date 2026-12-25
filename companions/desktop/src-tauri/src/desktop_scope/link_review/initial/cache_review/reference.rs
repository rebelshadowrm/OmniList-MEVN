//! Public F95 numbers can identify a listing missed by the text connector.
//! A provider response supplied for comparison is untrusted. A match here
//! adds a review option only. It cannot select a thread, verify a release,
//! replace a result, or authorize a signed operation.
use super::*;

fn text(value: &Value) -> Option<&str> {
    let name = value.as_str()?;
    (name.trim() == name
        && !name.is_empty()
        && name.len() <= 160
        && !name.contains(['<', '>', '/', '\\', '@', ':'])
        && !name.chars().any(char::is_control)
        && catalog_resolve::display_text(name))
    .then_some(name)
}

fn short_name(short: &str, full: &str) -> bool {
    let mut initials = String::new();
    for word in full.split_whitespace() {
        if !word.bytes().all(|c| c.is_ascii_alphabetic()) {
            return false;
        }
        initials.push(word.chars().next().unwrap());
    }
    (4..=8).contains(&initials.len()) && short.eq_ignore_ascii_case(&initials)
}

fn decimal(value: &str) -> Option<&str> {
    let label = value.strip_prefix(['v', 'V']).unwrap_or(value);
    (label.contains('.')
        && label
            .split('.')
            .all(|v| !v.is_empty() && v.len() <= 6 && v.bytes().all(|b| b.is_ascii_digit())))
    .then_some(label)
}

fn same(a: &str, b: &str) -> bool {
    !a.is_empty() && metadata::identity_key(a) == metadata::identity_key(b)
}

fn eligibility(
    row: &Value,
    details: &Value,
    exe: &Path,
    title: &str,
    creator: &str,
    remote_build: &str,
) -> Option<&'static str> {
    let directory = Path::new(row["path"].as_str()?);
    let folder = directory.file_name()?.to_str()?;
    let launcher = exe.file_stem()?.to_str()?;
    let stored = &row["fileIdentity"];
    let product = stored["title"].as_str()?;
    if product.is_empty()
        || row["engine"] != details["engine"]
        || stored != &details["fileIdentity"]
        || !stored["conflictingTitles"].as_array()?.is_empty()
        || exe.parent()? != directory
        || exe.extension()?.to_str()?.to_lowercase() != "exe"
        || !matches!(details["launchers"].as_array()?.as_slice(),[x] if x.as_str() == exe.to_str())
        || !row["recordedChoices"].as_array()?.is_empty()
        || !file_identity::meaningful(title)
        || metadata::identity_key(title).chars().count() < 7
        || !file_identity::meaningful(creator)
        || metadata::identity_key(creator).chars().count() < 4
        || stored["creator"]
            .as_str()
            .is_some_and(|v| !same(v, creator))
    {
        return None;
    }

    // The package, launcher and full developer all agree. A build-looking
    // directory suffix cannot establish which version or edition was run.
    if row["engine"] == "Unity"
        && stored["source"] == "Unity app.info"
        && stored["creator"] == creator
        && product == launcher
        && short_name(product, title)
        && folder.split(['-', '_', ' ']).next() == Some(product)
        && !library_review::different_edition(folder, title)
    {
        return Some("Developer and product initials agree. Verify the edition");
    }

    let build = row["version"].as_str()?;
    let versions = details["versionEvidence"].as_array()?;
    if details["versionConfidence"] != "verified"
        || !versions
            .iter()
            .any(|v| v["confidence"] == "verified" && v["source"] == details["versionSource"])
        || versions.iter().any(|v| {
            // A folder labelled 1.2 and the package version v1.2 only
            // differ by presentation. Do not collapse any other evidence.
            let declared = build.rsplit_once("_v").map_or(build, |(_, suffix)| suffix);
            v["version"] != build
                && !(v["confidence"] == "probable"
                    && decimal(declared).is_some()
                    && v["version"].as_str().and_then(decimal) == decimal(declared))
        })
    {
        return None;
    }
    // A distribution channel is retained as a potential edition difference.
    // The literal full name and release must appear in the package folder.
    if row["engine"] == "Electron"
        && stored["source"] == "Electron package.json"
        && product.eq_ignore_ascii_case(launcher)
        && short_name(product, title)
        && decimal(build).is_some()
        && decimal(remote_build).is_some()
        && folder.strip_prefix(title).is_some_and(|suffix| {
            ["", "-backer", "-public"]
                .iter()
                .any(|channel| suffix == format!("{channel}-{build}-win"))
        })
    {
        return Some("Full folder title and product initials agree. Verify the channel");
    }

    if row["engine"] != "Ren'Py"
        || !matches!(
            stored["source"].as_str(),
            Some("literal config.name" | "RPA options.rpy config.name")
        )
        || !stored["creator"].is_null()
    {
        return None;
    }
    let hints = stored["hints"].as_array()?;
    let stamp = folder
        .strip_suffix("-pc")
        .or_else(|| folder.strip_suffix("-win"))?
        .strip_suffix(build)?
        .strip_suffix('-')?;
    if stamp != launcher {
        return None;
    }

    if hints.len() == 1 && same(hints[0].as_str()?, launcher) && product == build {
        let (base, version) = product.rsplit_once("_v")?;
        if same(base, title) && same(product, launcher) && decimal(version).is_some() {
            return Some("Title contains the build label. Compare the season and edition");
        }
    }
    if !same(launcher, title) || decimal(build)? != decimal(remote_build)? {
        return None;
    }
    if matches!(hints.as_slice(),[v] if v.as_str().is_some_and(|s|same(s,launcher)))
        && same(product, creator)
    {
        return Some(
            "The game names the developer as its title. Folder, launcher and release agree",
        );
    }
    // Keep the whole subtitle, including punctuation, on the original
    // record. Never treat a missing episode, number or edition as an alias.
    let rest = product.strip_prefix(title)?;
    let subtitle = rest
        .strip_prefix(" - ")
        .or_else(|| rest.strip_prefix("! "))?;
    if !(2..=9).contains(&subtitle.split_whitespace().count())
        || !subtitle.chars().all(|c| c.is_alphabetic() || c == ' ')
        || library_review::different_edition(product, title)
        || !hints
            .iter()
            .all(|v| v.as_str().is_some_and(|s| same(s, launcher)))
    {
        return None;
    }
    Some("The listing omits a subtitle. Folder, launcher and release agree")
}

impl Library {
    pub(super) fn reference_proposal(
        &self,
        row: &Value,
        message: &Value,
        observed: Observation,
        db: &Connection,
    ) -> Result<Option<(Change, Value)>> {
        let old: Value = serde_json::from_str(&observed.decision)?;
        let work = &message["listing"];
        let validate = || -> Option<_> {
            let thread = message["thread"].as_str()?;
            let title = text(&work["title"])?;
            let creator = text(&work["developer"])?;
            let version = text(&work["currentVersion"])?;
            let seen = work["observed"].as_i64()?;
            let token = work["changeToken"].as_str()?.parse::<i64>().ok()?;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .ok()?
                .as_secs() as i64;
            if !f95_discovery::public_thread(thread)
                || work["threadId"] != thread
                || work["via"] != "checker-cache"
                || !(now - 86_400..=now + 60).contains(&seen)
                || token <= 0
                || token > seen + 60
                || row["media"] != message["media"]
                || row["evidence"] != message["evidence"]
                || !message["decision"].is_null()
                || !old["failure"].is_null()
                || !old["thread"].is_null()
                || !matches!(
                    old["reason"].as_str(),
                    Some("no_title_candidate" | "search_limited")
                )
                || old["reason"] != row["reason"]
                || old["queries"] != row["queries"]
                || old["candidates"] != row["candidates"]
                || old["candidates"].as_array()?.len() >= 30
                || old["queries"].as_array()?.len() >= 12
                || old["queries"]
                    .as_array()?
                    .iter()
                    .any(|v| v["field"] == "thread")
                || !old["queries"]
                    .as_array()?
                    .iter()
                    .any(|v| v["field"] == "search" && v["pages"].as_u64().is_some_and(|p| p > 0))
                || old["candidates"].as_array()?.iter().any(|other| {
                    other["id"] == thread || other["title"].as_str().is_some_and(|s| same(s, title))
                })
            {
                return None;
            }
            if !self.db.query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM decision d JOIN installation i ON i.id=d.installation WHERE i.media_id=?1)
                 AND NOT EXISTS(SELECT 1 FROM installation WHERE media_id=?1 AND id<>?2 AND available=1)
                 AND NOT EXISTS(SELECT 1 FROM f95_declined_match WHERE installation=?2)
                 AND NOT EXISTS(SELECT 1 FROM f95_review_reference WHERE installation=?2 OR media=?1 OR json_extract(body,'$.id')=?3)",
                params![row["media"].as_str()?,row["installation"].as_str()?,thread],|r|r.get::<_,bool>(0)).ok()? { return None; }
            let mut matches = db
                .prepare(
                    "SELECT thread, metadata FROM listing
                WHERE thread=? OR title=? COLLATE NOCASE OR label=? LIMIT 2",
                )
                .ok()?;
            let mut records = matches
                .query(params![thread, title, metadata::identity_key(title)])
                .ok()?;
            if let Some(item) = records.next().ok()? {
                let data: Value = serde_json::from_str(&item.get::<_, String>(1).ok()?).ok()?;
                if item.get::<_, String>(0).ok()? != thread
                    || data["id"] != thread
                    || data["title"] != title
                    || data["creator"] != creator
                    || records.next().ok()?.is_some()
                    || !package_match::engine_matches(&data, row["engine"].as_str()?)
                {
                    return None;
                }
            }
            let exe = Path::new(observed.launcher.as_deref()?);
            let basis = eligibility(row, &observed.details, exe, title, creator, version)?;
            Some((thread, title, creator, basis))
        };
        let Some((thread, title, creator, basis)) = validate() else {
            return Ok(None);
        };
        // Store the comparison alongside the original evidence. Never
        // create a search receipt or change its cursor, cap or winners.
        let after = json!({"id":thread,"title":title,"creator":creator});
        let receipt = history_migration::digest(&("public-listing-v1", message, basis))?;
        let record = Change {
            reference: Some(ReferenceBinding {
                media: row["media"].as_str().unwrap().to_owned(),
                fingerprint: observed.fingerprint,
            }),
            installation: row["installation"].as_str().unwrap().to_owned(),
            evidence: row["evidence"].as_str().unwrap().to_owned(),
            thread: thread.to_owned(),
            context: observed.context,
            receipt,
            before: observed.decision,
            after: after.to_string(),
        };
        Ok(Some((
            record,
            json!({"installation":row["installation"],"thread":thread,"title":title,
            "creator":creator,"basis":basis,"previous":old["reason"],"source":"public F95 number",
            "reviewOnly":true}),
        )))
    }
}
