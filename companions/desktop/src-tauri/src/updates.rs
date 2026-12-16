use super::*;
use std::{
    cmp::Ordering,
    collections::{BTreeMap, BTreeSet},
};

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

fn installment(copy: &Value) -> [&str; 3] {
    let folder = text(&copy["path"]).and_then(|path| Path::new(path).file_name()?.to_str());
    [
        text(&copy["detectedTitle"]).unwrap_or_default(),
        folder.unwrap_or_default(),
        text(&copy["version"]).unwrap_or_default(),
    ]
}

fn trusted(copy: &Value) -> Option<&str> {
    metadata::trusted_version(&copy["details"])
        .then(|| text(&copy["version"]))
        .flatten()
}

fn observed_launch(copy: &Value) -> bool {
    // Old launch and session records identify the copy, but contain no release
    // version. They can rule out an untouched copy without proving what ran.
    [&copy["launches"], &copy["sessions"]]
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
        let copies = text(&game["id"])
            .and_then(|id| installed.get(id))
            .map_or(&[][..], Vec::as_slice);
        let played = text(&game["playedVersion"]);
        let distinct = copies.first().is_some_and(|first| {
            copies.iter().skip(1).any(|copy| {
                first["details"]["engine"] != copy["details"]["engine"]
                    || !same_installment(installment(first), installment(copy))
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
        let installed_update = if distinct {
            None
        } else {
            latest
                .zip(active)
                .and_then(|(release, installed)| metadata::compare(release, installed))
                .map(Ordering::is_gt)
        };
        let evidence = json!({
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
        }
    }
    view.insert("media".into(), media);
}

#[cfg(test)]
mod tests {
    use super::*;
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
