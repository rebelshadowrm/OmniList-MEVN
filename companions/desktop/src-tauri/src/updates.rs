use super::*;
use std::{
    cmp::Ordering,
    collections::{BTreeMap, BTreeSet},
};

impl Library {
    // Reminders affect the local notification list only. Release comparisons,
    // follow state, and the versions installed and played remain independent.
    pub(super) fn release_reminder(&self, media: &str, version: &str, mode: &str) -> Result<Value> {
        let tx = crate::database::writer(&self.db,"release_request")?;
        if mode == "restore" {
            ensure!(
                tx.execute(
                    "DELETE FROM release_reminder WHERE media=? AND version=?",
                    params![media, version]
                )? == 1,
                "The reminder has changed. Refresh Updates."
            );
        } else {
            let delay = match mode {
                "skip" => None,
                "tomorrow" => Some(86400),
                "week" => Some(7 * 86400),
                _ => anyhow::bail!("Choose when to show this release again."),
            };
            let mut fresh = self.strings(
                "SELECT DISTINCT version FROM published_release WHERE media=? AND stale=0",
                [media],
            )?;
            if let Some(website) = self.synced_release_for_reminder(media)? {
                fresh.push(website);
            }
            ensure!(
                fresh.iter().any(|v| v == version)
                    && fresh
                        .iter()
                        .all(|v| metadata::compare(v, version) == Some(Ordering::Equal)),
                "The published release changed. Refresh Updates."
            );
            tx.execute(
                "INSERT OR REPLACE INTO release_reminder(media,version,resume_at)
                        VALUES(?,?,unixepoch()+?)",
                params![media, version, delay],
            )?;
        }
        tx.commit()?;
        Ok(json!(true))
    }

    pub(super) fn load_release_reminders(&self, view: &mut Value) -> Result<()> {
        let mut reminders = self
            .db
            .prepare(
                "SELECT media,version,resume_at FROM release_reminder
            WHERE resume_at IS NULL OR resume_at > unixepoch()",
            )?
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    (row.get::<_, String>(1)?, row.get::<_, Option<i64>>(2)?),
                ))
            })?
            .collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
        for game in view["media"].as_array_mut().into_iter().flatten() {
            if let Some((version, resume_at)) =
                reminders.remove(game["id"].as_str().unwrap_or_default())
            {
                game["releaseReminder"] = json!({"version":version,"resumeAt":resume_at});
            }
        }
        Ok(())
    }
}

fn text(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.trim().is_empty())
}

pub(super) fn same_installment(left: [&str; 3], right: [&str; 3]) -> bool {
    let left = left.map(|value| value.replace('_', " "));
    let right = right.map(|value| value.replace('_', " "));
    let parts = |copy: &[String; 3]| {
        copy.iter()
            .flat_map(|value| metadata::part_markers(value))
            .collect::<BTreeSet<_>>()
    };
    parts(&left) == parts(&right)
        && left
            .iter()
            .zip(&right)
            .all(|(a, b)| !library_review::different_edition(a, b))
}

pub(super) fn installment(copy: &Value) -> [&str; 3] {
    let folder = text(&copy["path"]).and_then(|path| Path::new(path).file_name()?.to_str());
    [
        text(&copy["detectedTitle"])
            .or_else(|| text(&copy["detected"]))
            .unwrap_or_default(),
        folder.unwrap_or_default(),
        text(&copy["version"]).unwrap_or_default(),
    ]
}

// Update recommendations must compare playable parts. Season folders can be
// the only distinction between two identical product names and executables.
// A different launcher (e.g. a stand-alone epilogue) also needs review.
// Limit this to comparisons, never to provider linking or account identity.
pub(super) fn same_playable_part(a: [&str; 4], b: [&str; 4]) -> bool {
    use std::sync::OnceLock;
    static MARKER: OnceLock<regex::Regex> = OnceLock::new();
    let pattern = MARKER.get_or_init(|| regex::Regex::new(
        r"(?ix)(?:season|episode|chapter|part|book|volume|week|ep|ch|vol|(?:^|[^a-z])(?:s|w))[-_.\s]*(?:[1-9]\d{0,2}(?:\.\d+)?|0+[1-9]\d*|one|two|three|four|five|six|seven|eight|nine|ten)|(?:prologue|epilogue|remake|remaster(?:ed)?|deluxe|definitive|extended|demo|redux|gold|collector|slim|director[-_.\s']*s[-_.\s]*cut|uncensored|censored|supporter|beta|alpha|trial|patreon)(?:$|[^a-z])"
    ).unwrap());
    let markers = |values: [&str; 4]| {
        [values[0], values[2]].into_iter()
            .chain(values[1].rsplit(['/', '\\']).take(4))
            .flat_map(|s| pattern.find_iter(s).map(|m| metadata::identity_key(m.as_str())))
            .collect::<BTreeSet<_>>()
    };
    let launcher = |value: &str| {
        let exe = value.rsplit(['/', '\\']).next().unwrap_or_default();
        metadata::identity_key(&metadata::package(exe).map(|x| x.0).unwrap_or_else(|| {
            exe.rsplit_once('.').map_or(exe, |(name, _)| name).to_string()
        }))
    };
    fn part([title, path, version, _]: [&str; 4]) -> [&str; 3] {
        [title, path.rsplit(['/', '\\']).next().unwrap_or_default(), version]
    }
    // Mixed zero padding can mean either decimals or numbered revisions.
    // Do not pick a winner between e.g. 0.05 and 0.1.1 automatically.
    let padding_agrees = a[2].trim_start_matches('v').split('.')
        .zip(b[2].trim_start_matches('v').split('.')).all(|(x,y)| {
            x.len() == y.len() || ![x,y].iter().any(|v| v.len() > 1 && v.starts_with('0'))
        });
    padding_agrees && launcher(a[3]) == launcher(b[3])
        && markers(a) == markers(b)
        && same_installment(part(a), part(b))
}

fn local_release(copy: &Value) -> [&str; 4] {
    [installment(copy)[0], text(&copy["path"]).unwrap_or_default(),
        text(&copy["version"]).unwrap_or_default(), text(&copy["launcher"]).unwrap_or_default()]
}

fn trusted(copy: &Value) -> Option<&str> {
    metadata::trusted_version(&copy["details"])
        .then(|| text(&copy["version"]))
        .flatten()
}

fn observed_launch(copy: &Value) -> bool {
    // Old launch and session records identify the copy, but contain no release
    // version. They can rule out an untouched copy without proving what ran.
    copy["wasLaunched"] == true || [&copy["launches"], &copy["sessions"]]
        .into_iter()
        .any(|data| data.as_array().is_some_and(|items| !items.is_empty()))
}

fn newest_ready<'a>(copies: &[&'a Value], played: Option<&str>) -> Option<(&'a str, &'a str)> {
    let played = played?;
    let eligible: Vec<_> = copies
        .iter()
        .filter_map(|copy| {
            let version = trusted(copy)?;
            (text(&copy["launcher"]).is_some()
                && !observed_launch(copy)
                && metadata::compare(version, played) == Some(Ordering::Greater))
            .then_some((text(&copy["id"])?, version))
        })
        .collect();
    eligible
        .iter()
        .find(|(_, version)| {
            eligible.iter().all(|(_, other)| {
                metadata::compare(version, other).is_some_and(|order| !order.is_lt())
            })
        })
        .copied()
}

// Compare a fresh publication with every available copy before considering
// offers to install. A played version is a floor, never proof of local files.
pub(super) fn publication_state(
    release: &str,
    played: Option<&str>,
    installed: &[Option<&str>],
) -> &'static str {
    if installed
        .iter()
        .flatten()
        .any(|version| metadata::compare(version, release) == Some(Ordering::Equal))
    {
        return "on_disk";
    }
    let played_order = played.map(|version| metadata::compare(release, version));
    if played_order.flatten().is_some_and(|order| !order.is_gt())
        || installed
            .iter()
            .flatten()
            .any(|version| metadata::compare(release, version) == Some(Ordering::Less))
    {
        return "current";
    }
    if played_order == Some(None)
        || (installed.is_empty() && played.is_none())
        || installed.iter().any(|version| {
            version.and_then(|version| metadata::compare(release, version))
                != Some(Ordering::Greater)
        })
    {
        return "uncertain";
    }
    "newer"
}

pub(super) fn classify(view: &mut Value) {
    let Some(view) = view.as_object_mut() else {
        return;
    };
    let Some(mut media) = view.remove("media") else {
        return;
    };
    let mut installed = BTreeMap::<&str, Vec<&Value>>::new();
    for copy in view
        .get("entries")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if copy["available"] == true && copy["embeddedIn"].is_null() {
            if let Some(media) = text(&copy["media"]) {
                installed.entry(media).or_default().push(copy);
            }
        }
    }
    for game in media.as_array_mut().into_iter().flatten() {
        // A single account card may retain several local history records.
        let grouped;
        let copies = if let Some(ids) = game["localMediaIds"].as_array() {
            grouped = ids.iter().filter_map(text).filter_map(|id|installed.get(id))
                .flatten().copied().collect::<Vec<_>>();
            grouped.as_slice()
        } else {
            text(&game["id"]).and_then(|id| installed.get(id)).map_or(&[][..], Vec::as_slice)
        };
        let played = text(&game["playedVersion"]);
        let distinct = copies.first().is_some_and(|first| {
            let work = text(&game["title"]).unwrap_or_default();
            let detected = installment(first)[0];
            !work.is_empty()
                && !detected.is_empty()
                && library_review::different_edition(work, detected)
                || copies.iter().skip(1).any(|copy| {
                    first["details"]["engine"] != copy["details"]["engine"]
                        || !same_playable_part(local_release(first), local_release(copy))
                })
        });
        let ready = if distinct {
            None
        } else {
            newest_ready(copies, played)
        };

        let releases = game["published"].as_array().into_iter().flatten();
        let mut fresh = BTreeSet::new();
        let mut known = BTreeSet::new();
        for release in releases {
            if let Some(version) = text(&release["version"]) {
                known.insert(version);
                if release["stale"] == false || release["stale"] == 0 {
                    fresh.insert(version);
                }
            }
        }
        let latest = fresh.first().copied().filter(|first| {
            fresh
                .iter()
                .all(|version| metadata::compare(first, version) == Some(Ordering::Equal))
        });
        let state = match latest {
            Some(release) if !distinct => {
                let versions = copies.iter().map(|copy| trusted(copy)).collect::<Vec<_>>();
                publication_state(release, played, &versions)
            }
            _ if known.is_empty() => "unknown",
            _ => "uncertain",
        };
        let published =
            latest.or_else(|| (known.len() == 1).then(|| known.first().copied()).flatten());
        let since_played = if distinct {
            None
        } else {
            latest
                .zip(played)
                .and_then(|(release, played)| metadata::compare(release, played))
                .map(Ordering::is_gt)
        };
        let active = copies
            .iter()
            .find(|copy| copy["id"] == game["active"])
            .and_then(|copy| trusted(copy));
        let installed_update = if distinct || state == "uncertain" {
            None
        } else {
            latest
                .zip(active)
                .and_then(|(release, installed)| metadata::compare(release, installed))
                .map(Ordering::is_gt)
        };
        let reason = if distinct {
            Some("Incomparable editions, seasons or engines")
        } else if known.is_empty() {
            Some("No published version recorded")
        } else if fresh.is_empty() {
            Some("Only stale release evidence available")
        } else if latest.is_none() {
            Some("Published versions disagree or are incomparable")
        } else if state == "uncertain" {
            Some(if copies.iter().any(|c| trusted(c).is_none()) {
                "Installed version unknown or based on a hint"
            } else if copies.is_empty() && played.is_none() {
                "No installed or played version for comparison"
            } else {
                "Incomparable version labels"
            })
        } else {
            None
        };
        let evidence = json!({
            "comparisonReason": reason,
            "ready": ready.map(|(installation, version)| json!({"installation":installation,"version":version})),
            "publishedVersion": published,
            "distinctInstallments": distinct,
            "newContentSincePlayed": since_played,
            "newerThanInstalled": installed_update,
        });
        game["releaseState"] = json!(state);
        game["updateEvidence"] = evidence;
        if distinct {
            game["update"] = Value::Null;
            if copies.len() > 1 {
                game["newest"] = Value::Null;
            }
        }
    }
    view.insert("media".into(), media);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_compare_releases_of_the_same_playable_part() {
        let main = ["Work", "A/Work", "1.0", "A/Work/Work.exe"];
        assert!(!same_playable_part(["Work", "A", "0.05", "Work.exe"],
                                    ["Work", "B", "0.1.1", "Work.exe"]));
        assert!(same_playable_part(main, ["Work", "Unsorted/Work-2.0", "2.0", "Unsorted/Work-2.0/Work.exe"]));
        for other in [
            ["Work", "A/Work", "2.0", "A/Work/Revelations.exe"],
            ["Work", "B/Work/Season 2/Work", "2.0", "B/Work/Season 2/Work/Work.exe"],
            ["Work", "A/Work", "EP1-Slim", "A/Work/Work.exe"],
            ["Work", "A/Work/epilogue", "2.0", "A/Work/epilogue/Work.exe"],
            ["Work", "A/Work-Gold/Work", "2.0", "A/Work-Gold/Work/Work.exe"],
            ["Work", "A/Work-2.0-beta", "2.0", "A/Work-2.0-beta/Work.exe"],
        ] {
            assert!(!same_playable_part(main, other), "unexpected comparison {other:?}");
        }
    }
    #[test]
    fn compare_verified_copies_without_advancing_history() {
        let check = |version: Option<&str>, confidence: &str, title: &str, stale: bool| {
            let mut view = json!({"entries":[{"available":true,"id":"copy","media":"m",
                "detectedTitle":title,"version":version,"details":{"versionConfidence":confidence}}],
                "media":[{"id":"m","title":"Work Season 1","active":"copy","playedVersion":"v0.8",
                "published":[{"version":"v0.10","source":"F95","stale":stale}]}]});
            classify(&mut view);
            assert_eq!(view["media"][0]["playedVersion"], "v0.8");
            view["media"][0].take()
        };
        let game = check(Some("v0.9"), "verified", "Work Season 1", false);
        assert_eq!(game["releaseState"], "newer");
        assert_eq!(game["updateEvidence"]["newerThanInstalled"], true);
        for game in [
            check(Some("v0.9"), "verified", "Work Season 2", false),
            check(Some("v0.9"), "probable", "Work Season 1", false),
            check(None, "unresolved", "Work Season 1", false),
            check(Some("v0.9"), "manual", "Work Season 1", true),
            check(Some("build alpha"), "verified", "Work Season 1", false),
        ] {
            assert_eq!(game["releaseState"], "uncertain");
            assert!(game["updateEvidence"]["comparisonReason"].is_string());
            assert!(game["updateEvidence"]["newerThanInstalled"].is_null());
        }
    }

    #[test]
    fn releases_need_available_evidence_and_do_not_assume_what_was_played() {
        assert_eq!(
            publication_state("2.0", Some("1.0"), &[Some("1.0"), Some("2.0")]),
            "on_disk"
        );
        assert_eq!(
            publication_state("3.0", Some("1.0"), &[Some("1.0"), Some("2.0")]),
            "newer"
        );
        assert_eq!(
            publication_state("3.0", Some("1.0"), &[Some("2.0"), None]),
            "uncertain"
        );
        assert_eq!(
            publication_state("3.0", Some("3.0"), &[Some("2.0")]),
            "current"
        );
        assert_eq!(publication_state("3.0", None, &[]), "uncertain");
        let older = json!({"id":"one","version":"1.0","launcher":"one","details":{"versionConfidence":"verified"}});
        let new = json!({"id":"two","version":"2.0","launcher":"two","details":{"versionConfidence":"verified"}});
        assert_eq!(newest_ready(&[&older, &new], None), None);
        assert_eq!(
            newest_ready(&[&older, &new], Some("1.0")),
            Some(("two", "2.0"))
        );
        let mut used = new;
        used["sessions"] = json!([{"started":"2020-01-01"}]);
        assert_eq!(newest_ready(&[&older, &used], Some("1.0")), None);
        assert!(!same_installment(
            ["Game Part 1", "", "1.0"],
            ["Game Part 2", "", "2.0"]
        ));
    }
}
