//! Explicitly reviewed, local-only shortlist. The original result cap and
//! competing games remain in the decision. A shortlist can never supply a
//! signed approval or pretend the connector returned a complete result.
use super::*;

fn same_package(row: &Value, details: &Value, exe: &Path, title: &str, build: &str) -> Option<()> {
    let dir = Path::new(row["path"].as_str()?);
    let ident = &details["fileIdentity"];
    if row["engine"] != "Ren'Py"
        || details["engine"] != row["engine"]
        || row["version"] != build
        || row["fileIdentity"] != *ident
        || ident["title"] != title
        || !ident["conflictingTitles"].as_array()?.is_empty()
        || !ident["creator"].is_null()
        || !row["recordedChoices"].as_array()?.is_empty()
        || details["versionConfidence"] != "verified"
        || !build.contains('.')
        || !build
            .bytes()
            .all(|b| b.is_ascii_digit() || b == b'.' || b.is_ascii_alphabetic())
        || !details["versionEvidence"].as_array()?.iter().any(|v| {
            v["confidence"] == "verified"
                && v["version"] == build
                && v["source"] == details["versionSource"]
        })
        || details["versionEvidence"]
            .as_array()?
            .iter()
            .any(|v| v["version"] != build)
        || dir.file_name()?.to_str()? != format!("{title}-{build}-pc")
        || exe.parent()? != dir
        || exe.file_name()?.to_str()? != format!("{title}.exe")
        || !matches!(details["launchers"].as_array()?.as_slice(),[v] if v.as_str()==exe.to_str())
    {
        return None;
    }
    Some(())
}

fn listing(db: &Connection, candidate: &Value) -> Option<Value> {
    let id = candidate["id"].as_str()?;
    let mut q=db.prepare_cached("SELECT title, metadata,seen BETWEEN unixepoch()-604800 AND unixepoch()+60 FROM listing WHERE thread=? LIMIT 2").ok()?;
    let mut rows = q.query([id]).ok()?;
    let row = rows.next().ok()??;
    let meta: Value = serde_json::from_str(&row.get::<_, String>(1).ok()?).ok()?;
    if row.get::<_, String>(0).ok()? != candidate["title"]
        || !row.get::<_, bool>(2).ok()?
        || ["id", "title", "creator"]
            .iter()
            .any(|k| meta[*k] != candidate[*k])
        || !package_match::engine_matches(&meta, "Ren'Py")
        || rows.next().ok()?.is_some()
    {
        return None;
    }
    Some(meta)
}

// No network or redirect. The reviewer supplies a first-party citation for
// a spelling difference. A URL alone cannot choose an ID or prove an alias.
fn citation(source: &Value) -> bool {
    let Some(s) = source.as_str().filter(|v| v.len() <= 256) else {
        return false;
    };
    reqwest::Url::parse(s).is_ok_and(|u| {
        u.scheme() == "https"
            && u.domain().is_some_and(|v| v.contains('.'))
            && u.username().is_empty()
            && u.password().is_none()
            && u.query().is_none()
            && u.fragment().is_none()
    })
}

fn version(listing: &Value) -> Option<&str> {
    let value = listing["version"].as_str()?;
    let v = value
        .rsplit_once(' ')
        .map_or(value, |(_, token)| token)
        .strip_prefix('v')?;
    (v.split('.').count() >= 2
        && v.split('.')
            .all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())))
    .then_some(v)
}

impl Library {
    pub(super) fn credit_proposal(
        &self,
        row: &Value,
        message: &Value,
        observed: Observation,
        db: &Connection,
    ) -> Result<Option<(Change, Value)>> {
        let old: Value = serde_json::from_str(&observed.decision)?;
        let validate = || -> Option<_> {
            let installation = message["installation"].as_str()?;
            let title = message["title"].as_str()?;
            let id = message["thread"].as_str()?;
            let creator = message["creator"].as_str()?;
            let build = message["version"].as_str()?;
            if !f95_discovery::public_thread(id) || !message["decision"].is_null()
                || message["evidence"]!=row["evidence"] || message["media"]!=row["media"]
                || !old["failure"].is_null() || !old["thread"].is_null()
                || old["reason"]!=row["reason"] || old["candidates"]!=row["candidates"]
                || old["queries"]!=row["queries"] || !file_identity::meaningful(creator)
                || !self.db.query_row("SELECT NOT EXISTS(SELECT 1 FROM decision d JOIN installation j ON d.installation=j.id WHERE j.media_id=?1)
                    AND NOT EXISTS(SELECT 1 FROM installation j WHERE j.media_id=?1 AND j.id<>?2 AND j.available=1)",
                    params![row["media"].as_str()?,installation],|r|r.get::<_,bool>(0)).ok()?{
                return None
            }
            let exe = Path::new(observed.launcher.as_deref()?);
            same_package(row, &observed.details, exe, title, build)?;
            let [query] = old["queries"].as_array()?.as_slice() else {
                return None;
            };
            if query["field"] != "search"
                || query["term"] != title
                || query["pages"].as_u64()? == 0
                || query["results"].as_u64()? < old["candidates"].as_array()?.len() as u64
            {
                return None;
            }
            let credit = self.review_credit_file(installation, title)?;
            if message["credit"] != credit.name {
                return None;
            }
            let mut exact = old["candidates"]
                .as_array()?
                .iter()
                .filter(|v| v["title"] == title);
            let winner = exact
                .clone()
                .find(|v| v["id"] == id && v["creator"] == creator)?;
            let data = listing(db, winner)?;
            let mut other = Vec::new();
            // A conflicting listing outside the saved response must also
            // keep the proposal on hold.
            let mut stmt = db
                .prepare_cached("SELECT DISTINCT thread FROM listing WHERE title=? COLLATE NOCASE")
                .ok()?;
            let known = stmt
                .query_map([title], |r| r.get::<_, String>(0))
                .ok()?
                .collect::<rusqlite::Result<BTreeSet<_>>>()
                .ok()?;
            if known.len() != exact.clone().count()
                || exact.any(|v| !v["id"].as_str().is_some_and(|id| known.contains(id)))
            {
                return None;
            }
            for candidate in old["candidates"].as_array()? {
                if candidate["id"] == id {
                    if candidate != winner {
                        return None;
                    }
                    continue;
                }
                if candidate["title"] != title {
                    if metadata::identity_key(candidate["title"].as_str()?)
                        == metadata::identity_key(title)
                    {
                        return None;
                    }
                    continue;
                }
                let dev = candidate["creator"].as_str()?;
                if dev.is_empty()
                    || [creator, credit.name.as_str()]
                        .iter()
                        .any(|v| metadata::identity_key(v) == metadata::identity_key(dev))
                    || credit.possible_alias(dev)
                {
                    return None;
                }
                other.push(listing(db, candidate)?);
            }
            let basis = if credit.name == creator
                && message["aliasSource"].is_null()
                && old["reason"] == "search_limited"
                && query["limited"] == true
                && other.is_empty()
            {
                "Developer and installed title agree · limited search · review only"
            } else if credit.possible_alias(creator)
                && citation(&message["aliasSource"])
                && old["reason"] == "competing_threads"
                && query["limited"] == false
                && !other.is_empty()
                && version(&data) == Some(build)
                && other.iter().all(|v| version(v).is_some_and(|b| b != build))
            {
                "Credited developer alias and build · competing titles · review only"
            } else {
                return None;
            };
            Some((credit, data, other, basis, winner, exe))
        };
        let Some((credit, data, other, basis, winner, exe)) = validate() else {
            return Ok(None);
        };
        let Some(thread) = cached_thread(db, winner)? else {
            return Ok(None);
        };
        let mut after = old.clone();
        after["thread"] = thread;
        after["reason"] = json!("file_title_match");
        serde_json::from_value::<f95_discovery::Decision>(after.clone())?.validate()?;
        // Fail closed if a future change to either automatic route would
        // allow the suggestion to bypass the required review.
        let mut proposed = row.clone();
        proposed["thread"] = after["thread"].clone();
        proposed["reason"] = after["reason"].clone();
        if discovered_id(&proposed).is_some()
            || package_match::eligible_with_receipt(&proposed, &observed.details, exe, db).is_some()
        {
            return Ok(None);
        }
        let receipt = history_migration::digest(&(
            "local-credit-v1",
            message,
            &credit.digest,
            &data,
            &other,
        ))?;
        let record = Change {
            reference: None,
            installation: row["installation"].as_str().unwrap().to_owned(),
            evidence: row["evidence"].as_str().unwrap().to_owned(),
            thread: winner["id"].as_str().unwrap().to_owned(),
            context: observed.context,
            receipt,
            before: observed.decision,
            after: after.to_string(),
        };
        Ok(Some((
            record,
            json!({"installation":row["installation"],"thread":winner["id"],"title":winner["title"],
            "creator":winner["creator"],"basis":basis,"previous":old["reason"],
            "credit":credit.name,"source":credit.source,"aliasSource":message["aliasSource"],"reviewOnly":true}),
        )))
    }
}
