//! Conditional package corroboration. Never use approximate spelling or a
//! version by itself to establish an ID. A held copy must remain reviewable.
use super::*;

fn trusted_namespace(details: &Value, title: &str, require_stamp: bool) -> bool {
    let Some(ns) = details["namespace"].as_str() else {
        return false;
    };
    if !matches!(
        details["namespaceSource"].as_str(),
        Some("RPA options.rpy" | "loose Ren’Py script")
    ) {
        return false;
    }
    let project = match ns.rsplit_once('-') {
        Some((project, stamp))
            if (4..=20).contains(&stamp.len()) && stamp.bytes().all(|b| b.is_ascii_digit()) =>
        {
            project
        }
        _ if !require_stamp => ns,
        _ => return false,
    };
    metadata::identity_key(project) == metadata::identity_key(title)
}

fn exact_build_hint(identity: &Value, title: &str) -> bool {
    matches!(identity["hints"].as_array().map(Vec::as_slice), Some([name]) if name.as_str().is_some_and(|v|name_key(v)==name_key(title)))
}

// Keep provider comparison strict. Unity often stores the creator's brand
// with a business suffix and the forum omits it. Only the exact base may
// differ this way, and only with the complete full title in all three places.
pub(super) fn brand(local: &str, remote: &str) -> bool {
    static SUFFIX: OnceLock<Regex> = OnceLock::new();
    let suffix =
        SUFFIX.get_or_init(|| Regex::new(r"(?i)\s+(?:games|studios?|interactive)$").unwrap());
    [(local, remote), (remote, local)]
        .into_iter()
        .any(|(a, b)| {
            let base = metadata::identity_key(b);
            base.chars().count() >= 5
                && suffix
                    .find(a.trim())
                    .is_some_and(|m| metadata::identity_key(&a.trim()[..m.start()]) == base)
        })
}

fn exact_release(details: &Value, row: &Value, listing: &Value) -> bool {
    static NUMBER: OnceLock<Regex> = OnceLock::new();
    let valid = NUMBER.get_or_init(|| Regex::new(r"(?i)^\d+(?:\.\d+){1,4}[a-z]?$").unwrap());
    let number = |value: &Value| {
        value
            .as_str()
            .map(|s| s.trim().to_ascii_lowercase())
            .map(|s| s.strip_prefix('v').unwrap_or(&s).to_owned())
    };
    let Some(local) = number(&row["version"]) else {
        return false;
    };
    details["versionConfidence"] == "verified"
        && valid.is_match(&local)
        && number(&listing["version"]).as_ref() == Some(&local)
}

fn localized(text: &str) -> bool {
    // Only a fully non-Latin title; any number or Latin subtitle could denote
    // a distinct edition. Whitespace and punctuation are harmless.
    static BLOCK: OnceLock<Regex> = OnceLock::new();
    text.chars().any(char::is_alphabetic)
        && !BLOCK
            .get_or_init(|| Regex::new(r"[\p{Latin}\pN]").unwrap())
            .is_match(text)
}

// Only a literal title and a separately verified complete developer credit
// can be treated as one declaration. Never trim other suffixes, subtitles or
// editions. The local version constrains the installed package, not the work's
// latest published release.
fn credited_declaration(
    row: &Value,
    details: &Value,
    listing: &Value,
    folder: &str,
    stem: &str,
    db: &Connection,
) -> Option<&'static str> {
    let identity = &row["fileIdentity"];
    let raw = identity["title"].as_str()?;
    let (name, by) = raw.rsplit_once(" by ")?;
    let title = listing["title"].as_str()?;
    let developer = listing["creator"].as_str()?;
    let [query] = row["queries"].as_array()?.as_slice() else {
        return None;
    };
    if row["reason"] != "file_title_match"
        || row["candidates"].as_array()?.len() != 1
        || details["engine"] != "Ren'Py"
        || details["versionConfidence"] != "verified"
        || !matches!(
            identity["source"].as_str(),
            Some(
                "literal config.name"
                    | "RPA options.rpy config.name"
                    | "Ren'Py package config.name"
            )
        )
        || name_key(title).chars().count() < 8
        || name_key(developer).chars().count() < 3
        || !name.eq_ignore_ascii_case(title)
        || !by.eq_ignore_ascii_case(developer)
        || library_review::different_edition(raw, title)
        || query["field"] != "search"
        || query["results"] != 1
        || query["pages"] != 1
        || query["limited"] != false
    {
        return None;
    }
    let term = query["term"].as_str()?;
    if name_key(term) != name_key(title)
        && name_key(term) != name_key(&title.replace("'s ", " ").replace("’s ", " "))
    {
        return None;
    }
    let version = name_key(row["version"].as_str()?);
    if version.is_empty() {
        return None;
    }
    let package = name_key(folder);
    let expected = format!("{}{}", name_key(title), version);
    if !matches!(
        package.strip_prefix(&expected),
        Some("" | "pc" | "pccrunched")
    ) {
        return None;
    }
    // An abbreviation by itself does not identify a game. It must also
    // match its build name and the exact, independently listed version.
    let full = name_key(stem) == name_key(title);
    if !full
        && !(stem.chars().count() >= 3
            && acronym(stem, title)
            && exact_build_hint(identity, stem)
            && exact_release(details, row, listing))
    {
        return None;
    }
    receipt::proof(db, term, &row["thread"]).ok()??;
    Some("Declared title and developer, launcher and exact search result")
}

// A Unity publisher can use a studio name in app.info and the same
// brand with a Team prefix in the public listing. A short product code
// requires two separate, uncapped single-result receipts on that exact
// work, plus an unabridged folder and a matching executable.
fn credited_initials(
    row: &Value,
    details: &Value,
    listing: &Value,
    folder: &str,
    stem: &str,
    db: &Connection,
) -> Option<&'static str> {
    let file = &row["fileIdentity"];
    let short = file["title"].as_str()?.trim();
    let title = listing["title"].as_str()?.trim();
    let author = file["creator"].as_str()?.trim();
    let provider = listing["creator"].as_str()?.trim();
    let words: Vec<_> = title.split_whitespace().collect();
    if details["engine"] != "Unity"
        || file["source"] != "Unity app.info"
        || !(4..=10).contains(&short.len())
        || !short.bytes().all(|b| b.is_ascii_uppercase())
        || !short.eq_ignore_ascii_case(stem)
        || !acronym(short, title)
        || !same_name(folder, title)
        || !words.iter().all(|w| w.chars().all(char::is_alphabetic))
        || library_review::different_edition(short, title)
        || row["candidates"].as_array()?.len() != 1
        || !file_identity::meaningful(author)
        || author.len() < 6
        || !author.bytes().all(|c| c.is_ascii_alphabetic())
        || !provider.eq_ignore_ascii_case(&format!("Team{author}"))
    {
        return None;
    }
    let queries = row["queries"].as_array()?;
    let one = |q: &&Value| q["pages"] == 1 && q["results"] == 1 && q["limited"] == false;
    let credit = queries
        .iter()
        .filter(one)
        .find(|q| q["field"] == "creator" && q["term"] == author)?;
    let label = queries.iter().filter(one).find(|q| {
        let Some(term) = q["term"].as_str() else {
            return false;
        };
        matches!(q["field"].as_str(), Some("search" | "variant"))
            && term.split_whitespace().count() >= 3
            && term.len() >= 9
            && (term == title || title.strip_prefix(term).is_some_and(|s| s.starts_with(' ')))
    })?;
    receipt::single(db, "creator", credit["term"].as_str()?, &row["thread"]).ok()??;
    receipt::proof(db, label["term"].as_str()?, &row["thread"]).ok()??;
    Some("Unity initials, full folder title, launcher and separate developer and title searches")
}

// Some Ren'Py builds put a version in the declared name or a fully
// qualified episode in the folder. Require both script forms to state the
// same release and the stamped save project to name the entire listed work.
// Never remove a suffix from an arbitrary title or infer a missing part.
fn explicit_build(
    row: &Value,
    details: &Value,
    listing: &Value,
    folder: &str,
    stem: &str,
    db: &Connection,
) -> Option<&'static str> {
    let file = &row["fileIdentity"];
    let local = file["title"].as_str()?;
    let title = listing["title"].as_str()?;
    let installed = row["version"].as_str()?;
    let published = listing["version"].as_str()?;
    let compact = title.replace(' ', "");
    if details["engine"] != "Ren'Py"
        || details["versionConfidence"] != "verified"
        || row["candidates"].as_array()?.len() != 1
        || details["launchers"].as_array()?.len() != 1
        || !file["hints"].as_array()?.is_empty()
        || !title
            .split(' ')
            .all(|w| !w.is_empty() && w.bytes().all(|b| b.is_ascii_alphabetic()))
        || ![title, compact.as_str()].contains(&stem)
        || library_review::different_edition(title, "")
        || library_review::different_edition(local, title)
    {
        return None;
    }
    let (source, compiled) = match (
        file["source"].as_str()?,
        details["namespaceSource"].as_str()?,
    ) {
        ("RPA options.rpy config.name", "RPA options.rpy") => (
            "RPA options.rpy config.version",
            "RPA options.rpyc config.version",
        ),
        ("literal config.name", "loose Ren’Py script") => (
            "literal config.version",
            "loose options.rpyc config.version",
        ),
        _ => return None,
    };
    let versions = details["versionEvidence"].as_array()?;
    if details["versionSource"] != source
        || versions.len() != 2
        || !versions.iter().all(|e| e["version"] == installed)
        || !versions
            .iter()
            .any(|e| e["confidence"] == "verified" && e["source"] == source)
        || !versions
            .iter()
            .any(|e| e["confidence"] == "candidate" && e["source"] == compiled)
    {
        return None;
    }
    let (suffix, reason) = if local == title {
        if !(3..=10).contains(&title.len()) || !title.bytes().all(|b| b.is_ascii_uppercase()) {
            return None;
        }
        static EPISODE: OnceLock<Regex> = OnceLock::new();
        let part = EPISODE
            .get_or_init(|| {
                Regex::new(r"^S([1-9][0-9]?)-C([1-9][0-9]?)-E([1-9][0-9]{0,2})-([A-Z])$").unwrap()
            })
            .captures(installed)?;
        if published != format!("S{} Ch.{} Ep.{} {}", &part[1], &part[2], &part[3], &part[4]) {
            return None;
        }
        (
            installed,
            "Declared work, project and exact season, chapter, episode and release",
        )
    } else {
        // A bare integer could mean a sequel. Only a literal 'Title .NN'
        // repeated in config.version explains the package's numeric suffix.
        // The public release can be newer. Do not mark the installation current.
        static NUMBER: OnceLock<Regex> = OnceLock::new();
        let (name, digits) = local.rsplit_once(" .")?;
        if name != title
            || local != installed
            || compact.len() < 10
            || !title.contains(' ')
            || !(2..=4).contains(&digits.len())
            || !digits.bytes().all(|b| b.is_ascii_digit())
            || !NUMBER
                .get_or_init(|| Regex::new(r"^v?[0-9]+(?:\.[0-9]+){1,4}[a-z]?$").unwrap())
                .is_match(published)
        {
            return None;
        }
        (
            digits,
            "Declared work and version, save project, launcher and full-title search",
        )
    };
    if folder != format!("{compact}-{suffix}-pc") {
        return None;
    }
    let mut found = false;
    for q in row["queries"].as_array()? {
        if q["field"] == "catalogue" && q["pages"] == 0 && q["results"] == 1 && q["term"] == title {
            continue;
        }
        if !matches!(q["field"].as_str(), Some("search" | "variant")) || q["pages"] != 1 {
            return None;
        }
        if q["results"] == 0 {
            continue;
        }
        if found || q["term"] != title || q["results"] != 1 {
            return None;
        }
        found = true;
    }
    if !found {
        return None;
    }
    receipt::proof(db, title, &row["thread"]).ok()??;
    Some(reason)
}

// A single spelling returned by a local search is not proof. Rebuild the
// title from the observed package and require the complete, fresh, one-page
// response, its public tags and all saved competing titles to agree.
fn declared_alias(
    row: &Value,
    details: &Value,
    listing: &Value,
    db: &Connection,
) -> Option<&'static str> {
    let [launcher] = details["launchers"].as_array()?.as_slice() else {
        return None;
    };
    let (alias, reason) = f95_discovery::declared::proposed(
        details,
        row["path"].as_str()?,
        launcher.as_str(),
        row["version"].as_str(),
    )?;
    let local = row["fileIdentity"]["title"].as_str()?;
    let id = listing["id"].as_str()?;
    if listing["title"] != alias
        || row["reason"] != "file_title_match"
        || library_review::different_edition(local, &alias)
        || row["candidates"].as_array()?.iter().any(|item| {
            item["id"] != id
                && !item["title"].as_str().is_some_and(|t| {
                    !same_name(t, local)
                        && !same_name(t, &alias)
                        && !link_evidence::title_matches(t, local)
                        && !link_evidence::title_matches(t, &alias)
                })
        })
        || !db
            .query_row(
                "SELECT NOT EXISTS (
            SELECT 1 FROM listing WHERE (label IN (?1,?2) AND thread<>?3)
            OR (thread=?3 AND title<>?4))",
                params![
                    metadata::identity_key(local),
                    metadata::identity_key(&alias),
                    id,
                    alias
                ],
                |r| r.get::<_, bool>(0),
            )
            .ok()?
    {
        return None;
    }
    let mut receipt_found = false;
    for q in row["queries"].as_array()? {
        if q["limited"] != false {
            return None;
        }
        match q["field"].as_str()? {
            "catalogue" if q["pages"] == 0 && q["term"] == local && q["results"] == 1 => {
                receipt_found = true
            }
            "search" if q["pages"] == 1 && q["term"] == local && q["results"] == 1 => {
                receipt_found = true
            }
            "keyword" | "creator" => (),
            _ if q["results"] == 0 => (),
            _ => return None,
        }
    }
    if !receipt_found {
        return None;
    }
    receipt::proof(db, local, &row["thread"]).ok()??;
    Some(reason)
}

pub(super) fn package(
    row: &Value,
    details: &Value,
    listing: &Value,
    folder: &str,
    stem: &str,
    db: &Connection,
) -> Option<&'static str> {
    let identity = &row["fileIdentity"];
    let title = listing["title"].as_str()?.trim();
    let name = name_key(title);
    let length = name.chars().count();
    let script = trusted_namespace(details, title, true);
    let declared = identity["title"].as_str();
    let hints = exact_build_hint(identity, title);
    // Some Ren'Py folders append the dotted build directly to the full
    // executable name. The launcher must independently identify this work.
    static ATTACHED_BUILD: OnceLock<Regex> = OnceLock::new();
    let attached = length >= 10 && name_key(stem) == name && details["engine"] == "Ren'Py"
        && folder.strip_prefix(stem).is_some_and(|tail|
            ATTACHED_BUILD.get_or_init(|| Regex::new(r"(?i)^v?\d+(?:\.\d+){1,3}[a-z]?(?:-pc)?$").unwrap()).is_match(tail));
    let names = attached || (same_name(folder, title) && same_name(stem, title));
    let credit = listing["creator"].as_str()?;
    if let Some(reason) = credited_initials(row, details, listing, folder, stem, db) {
        return Some(reason);
    }
    if !link_evidence::compatible_credit(identity["creator"].as_str(), Some(credit)) {
        return (length >= 8
            && names
            && details["engine"] == "Unity"
            && identity["source"] == "Unity app.info"
            && declared.is_some_and(|value| name_key(value) == name)
            && brand(identity["creator"].as_str()?, credit))
        .then_some("Unity title, developer brand, launcher and folder");
    }
    if let Some(local) = declared {
        if script && !names && (local == title || row["version"] == local) {
            if let Some(reason) = explicit_build(row, details, listing, folder, stem, db) {
                return Some(reason);
            }
        }
        if !same_name(local, title) {
            if let Some(reason) = declared_alias(row, details, listing, db) {
                return Some(reason);
            }
            if let Some(reason) = credited_declaration(row, details, listing, folder, stem, db) {
                return Some(reason);
            }
            let exact = exact_release(details, row, listing);
            if length >= 8
                && names
                && localized(local)
                && title.is_ascii()
                && !title.chars().any(char::is_numeric)
                && script
                && hints
                && exact
            {
                return Some(
                    "Localized title, package alias, launcher, build, project and release",
                );
            }
            if length >= 10
                && script
                && exact_build_hint(identity, local)
                && same_name(folder, local)
                && same_name(stem, local)
                && !library_review::different_edition(local, title)
                && ["my", "the"]
                    .iter()
                    .any(|p| name.strip_prefix(p) == Some(name_key(local).as_str()))
                && row["candidates"]
                    .as_array()?
                    .iter()
                    .all(|c| c["title"].as_str().is_some_and(|s| !same_name(local, s)))
                && db
                    .query_row(
                        "SELECT NOT EXISTS (SELECT 1 FROM listing WHERE label=? AND thread<>?)",
                        params![metadata::identity_key(local), listing["id"].as_str()],
                        |r| r.get::<_, bool>(0),
                    )
                    .ok()?
            {
                return Some("Declared title, build and launcher with full project title");
            }
            return None;
        }
    }
    if length < 6 {
        // Short acronyms require the actual declared name, independently
        // stamped project, both paths and the same *verified* dotted release.
        return (length >= 4
            && names
            && script
            && declared.is_some_and(|v| name_key(v) == name)
            && exact_release(details, row, listing))
        .then_some("Declared short name, project, launcher and release");
    }
    let project = project_matches(details, title)
        || (declared.is_some()
            && trusted_namespace(details, title, false)
            && details["versionConfidence"] == "verified");
    if !project && (length < 8 || (length < 10 && title.split_whitespace().count() < 2)) {
        return None;
    }
    if names || (same_name(folder, title) && acronym(stem, title) && (project || stem.len() >= 3)) {
        return Some("Package, launcher and listing");
    }
    // Some packagers combine the numeric version and a part marker with
    // no space. Require the *identical* numbered part on the provider.
    if script && hints && name_key(stem) == name && details["versionConfidence"] == "verified" {
        static BUILD: OnceLock<Regex> = OnceLock::new();
        let build = BUILD.get_or_init(|| {
            Regex::new(
                r"(?i)^v?(\d+(?:\.\d+){1,4}[a-z]?)[ _.-]*(part|chapter|episode)[ ._-]*(\d{1,3})$",
            )
            .unwrap()
        });
        let part = build.captures(row["version"].as_str()?)?;
        let expected = format!(
            "{}{}{}",
            name,
            name_key(&part[1]),
            name_key(&format!("{}{}", &part[2], &part[3]))
        );
        let folder = name_key(folder);
        if folder != expected && folder != format!("{expected}pc") {
            return None;
        }
        let listed = listing["version"].as_str()?;
        let part = Regex::new(&format!(r"(?i)\b{}[ ._-]*{}\b", &part[2], &part[3])).ok()?;
        if part.is_match(listed) {
            return Some("Declared build and project, launcher and matching numbered part");
        }
    }
    None
}

#[cfg(test)]
mod credited_engine_tests {
    use super::*;
    #[test]
    fn product_initials_need_the_whole_work_and_both_fresh_search_receipts() -> Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE listing(thread TEXT,title TEXT,label TEXT,metadata TEXT,seen INTEGER);
            CREATE TABLE receipt(lookup BLOB,ids TEXT,seen INTEGER,pages INTEGER);",
        )?;
        let author = "Firefly";
        let title = "Meet Me At Sunset";
        let thread = json!({"id":"77643","title":title,"creator":"TeamFirefly"});
        let listing = json!({"id":"77643","title":title,"creator":"TeamFirefly","prefixes":["3"]});
        db.execute(
            "INSERT INTO listing VALUES('77643',?,'meetmeatsunset',?,unixepoch()+1)",
            params![title, listing.to_string()],
        )?;
        let folder = Path::new("games").join("Meet Me At Sunset_0_4");
        let exe = folder.join("MMAS.exe");
        let file = json!({"source":"Unity app.info","creator":author,"title":"MMAS","conflictingTitles":[]});
        let row = json!({"engine":"Unity","fileIdentity":file,"reason":"filename_match","thread":thread,
            "recordedChoices":[],"candidates":[thread],"path":folder,"queries":[
              {"term":"Meet Me At","field":"variant","pages":1,"limited":false,"results":1},
              {"term":author,"field":"creator","pages":1,"limited":false,"results":1}]});
        let info = json!({"engine":"Unity","fileIdentity":file,"launchers":[exe]});
        let check = |r: &Value| eligible(r, &info, &exe, &db).is_some();
        for (field, q) in [("search", "meet me at"), ("creator", "firefly")] {
            assert!(!check(&row));
            let k = Sha256::digest(format!(
                "/sam/latest_alpha/latest_data.php:games:likes:15:{field}:{q}"
            ));
            db.execute(
                "INSERT INTO receipt VALUES(?, '[\"77643\"]', unixepoch(),1)",
                [&k[..]],
            )?;
        }
        assert!(check(&row));
        for (path, value) in [
            ("/queries/0/limited", json!(true)),
            ("/queries/0/term", json!("At Sunset")),
            ("/queries/1/results", json!(2)),
            ("/queries/1/field", json!("variant")),
            ("/queries/1/term", json!("Another")),
            ("/thread/creator", json!("OtherFirefly")),
        ] {
            let mut bad = row.clone();
            *bad.pointer_mut(path).unwrap() = value;
            assert!(!check(&bad), "{path}");
        }
        let mut different = row.clone();
        different["path"] = json!(Path::new("games").join("Meet Me At Sunset 2_1.4"));
        let wrong = Path::new(different["path"].as_str().unwrap()).join("MMAS.exe");
        let mut wrong_info = info.clone();
        wrong_info["launchers"] = json!([wrong]);
        assert!(eligible(&different, &wrong_info, &wrong, &db).is_none());
        db.execute_batch("UPDATE receipt SET seen=unixepoch()-604920 WHERE rowid=1;")?;
        assert!(!check(&row));
        Ok(())
    }
}
