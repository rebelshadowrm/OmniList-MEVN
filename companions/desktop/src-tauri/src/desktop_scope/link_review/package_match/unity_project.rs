//! A Unity project word alone isn't a title. Require the authored publisher,
//! real launcher, full versioned package name and *all* results of the
//! original uncapped project search. This is work evidence, not a release.
use super::*;

pub(in crate::desktop_scope::link_review) const BASIS: &str =
    "Unity publisher, project launcher, full folder title and complete search";

// The live provider is independent of the local search. A punctuation or
// edition change is not a whitespace-only correction to a publisher credit.
pub(in crate::desktop_scope::link_review) fn provider_matches(
    thread: &Value,
    title: &Value,
    creator: &Value,
) -> bool {
    let Some(expected) = thread["creator"].as_str().and_then(publisher) else {
        return false;
    };
    thread["title"]
        .as_str()
        .zip(title.as_str())
        .is_some_and(|(saved, actual)| saved.eq_ignore_ascii_case(actual))
        && creator.as_str().and_then(publisher).as_ref() == Some(&expected)
}

fn publisher(text: &str) -> Option<String> {
    if !text
        .split(' ')
        .all(|word| !word.is_empty() && word.bytes().all(|v| v.is_ascii_alphabetic()))
    {
        return None;
    }
    let key = text.replace(' ', "").to_ascii_lowercase();
    (key.len() >= 10
        && !matches!(
            key.as_str(),
            "defaultcompany" | "unitytechnologies" | "unknowncompany" | "mycompanyname"
        ))
    .then_some(key)
}

fn package_name(path: &str, project: &str, version: &Value) -> Option<String> {
    static FOLDER: OnceLock<Regex> = OnceLock::new();
    let folder = Path::new(path).file_name()?.to_str()?;
    let captures = FOLDER
        .get_or_init(|| {
            Regex::new(
        r"^([A-Za-z]{6,40}(?:[ _-][A-Za-z]{3,32}){2,5})[ _-][vV]([0-9]{1,3}(?:\.[0-9]{1,4}){1,3})$"
    ).unwrap()
        })
        .captures(folder)?;
    let name = captures[1].replace(['_', '-'], " ").to_ascii_lowercase();
    if !name.split(' ').next()?.eq_ignore_ascii_case(project)
        || name.replace(' ', "").len() < 15
        || name.split(' ').any(|word| {
            matches!(
                word,
                "chapter"
                    | "episode"
                    | "part"
                    | "season"
                    | "book"
                    | "volume"
                    | "vol"
                    | "week"
                    | "act"
                    | "remake"
                    | "remaster"
                    | "remastered"
                    | "redux"
                    | "deluxe"
                    | "extended"
                    | "expanded"
                    | "edition"
                    | "definitive"
                    | "collector"
                    | "premium"
                    | "prologue"
                    | "epilogue"
                    | "demo"
                    | "prequel"
                    | "sequel"
                    | "standalone"
                    | "patch"
                    | "beta"
                    | "preview"
                    | "alpha"
                    | "one"
                    | "two"
                    | "three"
                    | "four"
                    | "five"
                    | "six"
                    | "seven"
                    | "eight"
                    | "nine"
                    | "ten"
            ) || word.chars().all(|c| "ivxlcdm".contains(c))
        })
    {
        return None;
    }
    if !version.is_null() {
        let installed = version.as_str()?;
        if installed.strip_prefix(['v', 'V']).unwrap_or(installed) != &captures[2] {
            return None;
        }
    }
    Some(name)
}

// This cheap pass is shared by signed preview and the offline job. A caller
// cannot choose the ID, shorten the candidate set or invent a search term.
pub(in crate::desktop_scope::link_review) fn selection(row: &Value) -> Option<(&str, &str)> {
    let file = &row["fileIdentity"];
    if row["engine"] != "Unity"
        || file["source"] != "Unity app.info"
        || !file["hints"].as_array()?.is_empty()
        || !file["conflictingTitles"].as_array()?.is_empty()
    {
        return None;
    }
    let project = file["title"].as_str()?;
    if !(6..=40).contains(&project.len())
        || !project.bytes().all(|c| c.is_ascii_alphabetic())
        || !file_identity::meaningful(project)
    {
        return None;
    }
    let name = package_name(row["path"].as_str()?, project, &row["version"])?;
    let full = name.replace(' ', "");
    let credit = publisher(file["creator"].as_str()?)?;
    let candidates = row["candidates"].as_array()?;
    if !(2..15).contains(&candidates.len()) {
        return None;
    }
    let queries = row["queries"].as_array()?;
    let query = match queries.as_slice() {
        [q] => q,
        [q, other]
            if q["field"] == "search"
                && other["field"] == "creator"
                && other["limited"] == false
                && other["results"] == 0
                && other["pages"] == 1
                && publisher(other["term"].as_str()?)? == credit =>
        {
            q
        }
        _ => return None,
    };
    if query["term"] != project
        || query["limited"] != false
        || query["results"].as_u64()? != candidates.len() as u64
        || !matches!(
            (query["field"].as_str()?, query["pages"].as_u64()?),
            ("search", 0 | 1) | ("catalogue", 0)
        )
    {
        return None;
    }
    let mut selected = None;
    let mut ids = BTreeSet::new();
    for other in candidates {
        let id = other["id"].as_str()?;
        let title = other["title"].as_str()?;
        let author = other["creator"].as_str()?;
        if !f95_discovery::public_thread(id) || !ids.insert(id) || author.trim().is_empty() {
            return None;
        }
        if title.eq_ignore_ascii_case(&name) {
            if publisher(author)? != credit || selected.replace(id).is_some() {
                return None;
            }
        } else {
            let key = metadata::identity_key(title);
            if key.is_empty()
                || key.contains(&full)
                || full.starts_with(&key)
                || metadata::identity_key(author) == credit
            {
                return None;
            }
        }
    }
    Some((selected?, project))
}

pub(super) fn verify(
    row: &Value,
    launcher: &Path,
    listing: &Value,
    db: &Connection,
) -> Option<String> {
    if row["reason"] != "filename_match" || row["engine"] != "Unity" {
        return None;
    }
    let (id, project) = selection(row)?;
    if !listing["prefixes"].as_array()?.iter().all(Value::is_string) {
        return None;
    }
    let thread = &row["thread"];
    static VERSION: OnceLock<Regex> = OnceLock::new();
    if thread["id"] != id
        || !launcher
            .file_name()?
            .to_str()?
            .eq_ignore_ascii_case(&format!("{project}.exe"))
        || (!listing["engine"].is_null()
            && !listing["engine"].as_str()?.eq_ignore_ascii_case("Unity"))
        || !VERSION
            .get_or_init(|| Regex::new(r"^[vV]?[0-9]{1,3}(?:\.[0-9]{1,4}){1,3}$").unwrap())
            .is_match(listing["version"].as_str()?)
    {
        return None;
    }
    let tags = receipt::listing_tags(listing);
    if !(thread["tags"] == json!(tags) || tags.is_empty() && thread["tags"].is_null()) {
        return None;
    }
    let full = metadata::identity_key(thread["title"].as_str()?);
    let duplicate = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM listing WHERE thread<>? AND (label=? OR label LIKE ?))",
            params![id, project.to_ascii_lowercase(), format!("{full}%")],
            |r| r.get::<_, bool>(0),
        )
        .ok()?;
    if duplicate {
        return None;
    }

    let lookup = receipt::search_key("search", project);
    let (raw,seen):(String,i64)=db.query_row(
        "SELECT ids,seen FROM receipt WHERE lookup=?1 AND pages=1 AND seen BETWEEN unixepoch()-604800 AND unixepoch()+60
         AND (SELECT count(*) FROM receipt WHERE lookup=?1)=1",
        [&lookup[..]],|r|Ok((r.get(0)?,r.get(1)?))).ok()?;
    let ids: Vec<String> = serde_json::from_str(&raw).ok()?;
    let choices = row["candidates"].as_array()?;
    if ids.len() != choices.len() {
        return None;
    }
    let mut all = Vec::with_capacity(ids.len());
    let mut query = db
        .prepare_cached("SELECT title,metadata,seen FROM listing WHERE thread=? LIMIT 2")
        .ok()?;
    for (expected, candidate) in ids.iter().zip(choices) {
        if candidate["id"].as_str()? != expected {
            return None;
        }
        let mut hits = query.query([expected]).ok()?;
        let first = hits.next().ok()??;
        let metadata = first.get::<_, String>(1).ok()?;
        let source: Value = serde_json::from_str(&metadata).ok()?;
        if first.get::<_, i64>(2).ok()? != seen
            || source["title"] != first.get::<_, String>(0).ok()?
            || ["id", "title", "creator"]
                .iter()
                .any(|key| source[*key] != candidate[*key])
            || !(source["aliases"].is_null() || source["aliases"] == json!([]))
            || (expected == id && source != *listing)
            || hits.next().ok()?.is_some()
        {
            return None;
        }
        all.push(metadata);
    }
    history_migration::digest(&(project, seen, raw, all)).ok()
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_projects_need_the_publisher_full_title_and_all_competitors() {
        let original = json!({
            "engine":"Unity","path":"games/Lantern_Harbor_Stories_v1.10",
            "fileIdentity":{"source":"Unity app.info","title":"Lantern","creator":"GardenShoreGames",
                "hints":[],"conflictingTitles":[]},
            "queries":[{"field":"search","term":"Lantern","limited":false,"pages":1,"results":2}],
            "candidates":[
                {"id":"5100","title":"Lantern Road","creator":"Coast House"},
                {"id":"5101","title":"Lantern Harbor Stories","creator":"Garden Shore Games"}
            ]
        });
        assert_eq!(selection(&original), Some(("5101", "Lantern")));
        for (field, other) in [
            ("/engine", json!("Ren'Py")),
            ("/fileIdentity/source", json!("Launcher")),
            ("/fileIdentity/creator", json!("DefaultCompany")),
            ("/fileIdentity/creator", json!("Garden-Shore Games")),
            ("/fileIdentity/hints", json!(["Harbor Stories"])),
            ("/fileIdentity/conflictingTitles", json!(["Different"])),
            ("/queries/0/field", json!("keyword")),
            ("/queries/0/limited", json!(true)),
            ("/queries/0/term", json!("Lantern Harbor Stories")),
            ("/queries/0/results", json!(1)),
            ("/candidates/0/id", json!("5101")),
            ("/candidates/0/title", json!("Lantern Harbor Stories Redux")),
            ("/candidates/0/title", json!("Lantern Harbor")),
            ("/candidates/0/creator", json!("Garden Shore Games")),
            ("/candidates/1/creator", json!("Different")),
            ("/candidates/1/title", json!("Lantern Harbor Stories 2")),
        ] {
            let mut altered = original.clone();
            *altered.pointer_mut(field).unwrap() = other;
            assert_eq!(selection(&altered), None, "{field}");
        }
    }

    #[test]
    fn a_version_delimits_the_full_name_but_cannot_supply_missing_words_or_an_edition() {
        assert!(package_name("Lantern Harbor Stories v1.2", "Lantern", &json!("1.2")).is_some());
        assert!(package_name("Lantern Harbor Stories v1.2", "Lantern", &json!("1.3")).is_none());
        for folder in [
            "Lantern Harbor Stories",
            "Lantern Harbor Stories v1",
            "Lantern Harbor Stories 1.2",
            "Lantern Harbor v1.2",
            "Lamp Harbor Stories v1.2",
            "Lantern Stories 2 v1.2",
            "Lantern Harbor Stories Deluxe v1.2",
            "Lantern Harbor Stories III v1.2",
            "Lantern Harbor Stories Chapter Two v1.2",
            "Lantern Harbor Stories v1.2 beta",
        ] {
            assert!(
                package_name(folder, "Lantern", &Value::Null).is_none(),
                "{folder}"
            );
        }
    }
}
