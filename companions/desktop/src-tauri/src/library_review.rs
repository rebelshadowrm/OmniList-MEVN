use super::*;
use std::{
    cmp::Ordering,
    collections::{BTreeMap, BTreeSet},
    io::Read,
    sync::OnceLock,
};

const CLASSES: [&str; 6] = [
    "new_to_library",
    "already_tracked_or_played",
    "known_installed",
    "possible_update",
    "stale_or_same_version",
    "ambiguous",
];

fn text(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.trim().is_empty())
}

fn flag(value: &Value) -> bool {
    value == true || value == 1
}

fn values(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn index<'a>(index: &mut BTreeMap<String, BTreeSet<&'a str>>, key: String, id: &'a str) {
    if !key.is_empty() {
        index.entry(key).or_default().insert(id);
    }
}

fn source_key(provider: &str, external: &str) -> String {
    format!(
        "{}:{}",
        provider.to_ascii_uppercase(),
        external.to_ascii_lowercase()
    )
}

pub(super) fn different_edition(a: &str, b: &str) -> bool {
    static MARKERS: OnceLock<regex::Regex> = OnceLock::new();
    let regex = MARKERS.get_or_init(|| regex::Regex::new(
        r"(?ix)\b(?:chapter|episode|part|season|book|volume|vol)\s*[-_. ]*\s*(?:[0-9]+[a-z]?|[ivxlcdm]+|one|two|three|four|five)\b|\b(?:remake|remaster(?:ed)?|redux|definitive|deluxe|expanded|collector'?s?|director'?s?\s+cut|special\s+edition)\b"
    ).unwrap());
    let markers = |title: &str| {
        regex
            .find_iter(title)
            .map(|m| metadata::identity_key(m.as_str()))
            .collect::<BTreeSet<_>>()
    };
    let left = markers(a);
    let right = markers(b);
    left != right && (!left.is_empty() || !right.is_empty())
}

fn localgen_items(path: Option<&Path>) -> Result<Vec<Value>> {
    let Some(path) = path else {
        return Ok(vec![]);
    };
    ordinary(path)?;
    ensure!(path.is_file(), "Choose a LocalGen JSON export");
    let mut body = Vec::new();
    fs::File::open(path)?
        .take(16 * 1024 * 1024 + 1)
        .read_to_end(&mut body)?;
    ensure!(
        body.len() <= 16 * 1024 * 1024,
        "LocalGen export exceeds 16 MiB"
    );
    let data: Value =
        serde_json::from_slice(body.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&body))?;
    let rows = data["items"]
        .as_array()
        .context("Expected a LocalGen items array")?;
    ensure!(rows.len() <= 10_000, "LocalGen export exceeds 10,000 rows");
    Ok(rows.clone())
}

fn staged(copy: &Value) -> bool {
    matches!(
        copy["role"].as_str(),
        Some("inbox" | "archive" | "downloads")
    ) || copy["path"].as_str().is_some_and(|path| {
        Path::new(path)
            .parent()
            .into_iter()
            .flat_map(Path::components)
            .any(|p| {
                matches!(
                    p.as_os_str()
                        .to_str()
                        .map(str::to_ascii_lowercase)
                        .as_deref(),
                    Some("unsorted" | "vn - unsorted" | "potential updates" | "downloads")
                )
            })
    })
}

fn trusted(copy: &Value) -> Option<&str> {
    (flag(&copy["manualVersion"]) || metadata::trusted_version(&copy["observation"]))
        .then(|| text(&copy["version"]))
        .flatten()
}

pub(super) fn rating_seed(grade: &str) -> Option<u8> {
    Some(match grade.trim().to_ascii_uppercase().as_str() {
        "S" | "_S" => 9,
        "A" => 8,
        "B" => 7,
        "C" => 6,
        "D" => 5,
        _ => return None,
    })
}

struct Evidence<'a> {
    source: &'static str,
    title: &'a str,
    row: &'a Value,
    exact: Option<&'a Value>,
    local: Option<&'a Value>,
    remote: Option<&'a Value>,
    copies: &'a [&'a Value],
    releases: &'a [&'a Value],
    complete: bool,
    ambiguous: Option<&'static str>,
    seed: bool,
}

impl Evidence<'_> {
    fn preview(&self) -> Value {
        let available = |copy: &&Value| flag(&copy["available"]);
        let primary = || {
            self.copies
                .iter()
                .copied()
                .filter(available)
                .find(|c| flag(&c["active"]))
                .or_else(|| {
                    let mut candidates = self
                        .copies
                        .iter()
                        .copied()
                        .filter(available)
                        .filter(|c| !staged(c));
                    let first = candidates.next()?;
                    candidates.next().is_none().then_some(first)
                })
        };
        let observed = self
            .exact
            .or_else(primary)
            .or_else(|| (self.copies.len() == 1).then(|| self.copies[0]));
        let distinct = self
            .copies
            .iter()
            .filter(|copy| flag(&copy["available"]))
            .any(|copy| {
                observed.is_some_and(|first| {
                    first["observation"]["engine"] != copy["observation"]["engine"]
                        || !updates::same_installment(
                            updates::installment(first),
                            updates::installment(copy),
                        )
                })
            });
        let order = self.exact.filter(|_| !distinct).and_then(|candidate| {
            let baseline = primary()?;
            if candidate["id"] == baseline["id"] || !flag(&candidate["available"]) {
                return None;
            }
            metadata::compare(trusted(candidate)?, trusted(baseline)?)
        });
        let played = self
            .remote
            .and_then(|r| text(&r["playedVersion"]))
            .or_else(|| self.local.and_then(|l| text(&l["played"])));
        let newest = self
            .releases
            .iter()
            .filter(|r| !flag(&r["stale"]))
            .filter_map(|r| text(&r["version"]))
            .collect::<BTreeSet<_>>();
        let installed_versions: Vec<_> = self
            .copies
            .iter()
            .copied()
            .filter(|copy| flag(&copy["available"]))
            .map(trusted)
            .collect();
        let release_state = (!distinct && newest.len() == 1).then(|| {
            updates::publication_state(newest.first().unwrap(), played, &installed_versions)
        });
        let saves = self.local.is_some_and(|l| flag(&l["historicalPlayed"]))
            || self.copies.iter().any(|c| {
                values(&c["observation"]["locations"]).any(|v| v["slots"].as_u64().unwrap_or(0) > 0)
            });
        let save_location = self.local.is_some_and(|l| flag(&l["historicalEvidence"]))
            || self.copies.iter().any(|c| {
                flag(&c["saveLocation"])
                    || values(&c["observation"]["locations"]).any(|v| flag(&v["persistent"]))
            });
        let confirmed = played.is_some() || self.copies.iter().any(|c| flag(&c["session"]));
        let installed = self.copies.iter().any(|c| flag(&c["available"]));
        let folder_title_disagrees = self.source == "LocalGen"
            && self.exact.is_some_and(|c| {
                let matches = [text(&self.row["title"]), text(&self.row["parsedTitle"])]
                    .into_iter()
                    .flatten()
                    .any(|t| {
                        metadata::identity_key(t)
                            == metadata::identity_key(c["detected"].as_str().unwrap_or(""))
                    });
                !matches
            });
        let (class, reason) = if let Some(reason) = self.ambiguous {
            ("ambiguous", reason)
        } else if let Some(order) = order {
            match order {
                Ordering::Greater => (
                    "possible_update",
                    "A separate, linked local copy has a newer comparable version",
                ),
                Ordering::Equal => (
                    "stale_or_same_version",
                    "A separate, linked local copy has the same comparable version",
                ),
                Ordering::Less => (
                    "stale_or_same_version",
                    "This linked local copy is older than the primary copy",
                ),
            }
        } else if release_state == Some("newer") {
            (
                "possible_update",
                "A newer cached release has no available installation",
            )
        } else if matches!(release_state, Some("on_disk" | "current")) {
            (
                "stale_or_same_version",
                "Cached release is already installed or is not newer",
            )
        } else if self.remote.is_some() {
            (
                "already_tracked_or_played",
                "This identity is tracked in the OmniList account",
            )
        } else if confirmed {
            (
                "already_tracked_or_played",
                "There is a recorded session or played version",
            )
        } else if saves {
            (
                "already_tracked_or_played",
                "Save files suggest this was played",
            )
        } else if installed {
            (
                "known_installed",
                "Desktop recorded an available installation",
            )
        } else if self.complete && (self.source == "Browser inbox" || self.local.is_some()) {
            (
                "new_to_library",
                "No matching identity in the loaded account library",
            )
        } else {
            (
                "ambiguous",
                "A local installation or account identity could not be confirmed",
            )
        };
        let grade =
            text(&self.row["personalTier"]).or_else(|| observed.and_then(|c| text(&c["grade"])));
        let seed = grade.and_then(rating_seed).filter(|_| {
            self.seed
                && self.exact.is_some()
                && !folder_title_disagrees
                && self.ambiguous.is_none()
                && self.local.is_some_and(|l| l["rating"].is_null())
                && self.remote.is_none_or(|r| r["rating"].is_null())
        });
        let account_id = self.remote.and_then(|r| text(&r["media"]["id"]));
        let bound = account_id.is_some()
            && self.ambiguous.is_none()
            && self.local.and_then(|l| text(&l["boundEntity"])) == account_id;
        let issue = if self.ambiguous.is_some() {
            Some((
                reason,
                if self.source == "Browser inbox" {
                    "Review the source IDs and editions in Browser inbox"
                } else {
                    "Compare provider IDs and editions in Matches"
                },
            ))
        } else if bound {
            None
        } else if self.remote.is_some() {
            Some((
                "Account identity found without a local binding",
                "Refresh account evidence and review the linked game",
            ))
        } else if !self.complete {
            Some(("Account coverage is incomplete", "Refresh account evidence"))
        } else if self.local.is_none() {
            Some((
                "No confirmed local work",
                if self.source == "Browser inbox" {
                    "Review local matches in Browser inbox"
                } else {
                    "Check the installation path or review catalog matches"
                },
            ))
        } else if self
            .local
            .is_some_and(|l| flag(&l["hasProvider"]) || l["f95Thread"].is_string())
        {
            Some((
                "Provider link without an account binding",
                "Preview the exact catalog match",
            ))
        } else {
            Some((
                "No confirmed catalog identity",
                "Open the game and review its catalog sources",
            ))
        };
        json!({
            "title":self.title, "source":self.source, "class":class,"reason":reason,
            "unresolvedReason":issue.map(|(reason,_)| reason),"nextAction":issue.map(|(_,action)| action),
            "accountId":account_id,"accountBound":bound,
            "trackingId":self.remote.and_then(|r|text(&r["trackingId"])),
            "claims":self.remote.map(|r| &r["sourceClaims"]),
            "installation":self.exact.map(|c| &c["id"]),
            "f95Thread":self.local.and_then(|l|text(&l["f95Thread"])),
            "hasProvider":self.local.is_some_and(|l|flag(&l["hasProvider"])),
            "media":self.local.map(|l| &l["id"]), "inAccount":self.remote.is_some(),
            "accountTitle":self.remote.and_then(|r| text(&r["media"]["title"])),
            "installed":installed,"copies":self.copies.len(),
            "observedVersion":observed.filter(|c| flag(&c["available"])).and_then(|c| text(&c["version"])),
            "unknownInstalledVersion":installed && observed.is_none_or(|c| !flag(&c["available"]) || text(&c["version"]).is_none()),
            "locallyReportedVersion":text(&self.row["versions"]["owned"]),
            "playedVersion":played,"cachedRelease":if newest.len()==1 {newest.first().copied()} else {None},
            "playEvidence":if confirmed {"recorded"} else if saves {"likely_played"} else {"not_confirmed"},
            "saveEvidence":if saves {"save_files"} else if save_location {"location_only"} else {"none_recorded"},
            "folderLabel":text(&self.row["personalTier"]).or_else(|| text(&self.row["sourceArea"]))
                .or_else(|| observed.and_then(|c|text(&c["category"]))),
            "folderTitleDiffers":folder_title_disagrees,
            "engine":observed.filter(|o| o["observation"].is_object()).map(|o| o["observation"]["engine"].as_str().unwrap_or("Ren'Py")),
            "folderEngine":text(&self.row["technical"]["engine"]),
            "ratingSeed":seed,"existingRating":self.remote.and_then(|r| r["rating"].as_f64())
                .or_else(|| self.local.and_then(|l| l["rating"].as_f64())),
            "note":self.local.and_then(|l|text(&l["note"])),
            "provider":text(&self.row["provider"]).filter(|_| self.source=="Browser inbox"),
            "externalId":text(&self.row["externalId"]).filter(|_| self.source=="Browser inbox"),
        })
    }
}

impl Library {
    pub(super) fn library_review(&self, localgen: Option<&Path>, seeds: bool) -> Result<Value> {
        let scope = catalog::review_scope(&self.home);
        self.review_from_snapshot(localgen, seeds, scope.as_ref())
    }

    pub(super) fn review_from_snapshot(
        &self,
        localgen: Option<&Path>,
        seeds: bool,
        scope: Option<&(String, String)>,
    ) -> Result<Value> {
        let imports = localgen_items(localgen)?;
        let _snapshot = self.db.unchecked_transaction()?;
        let load = |sql: &str| -> Result<Vec<Value>> {
            self.strings(sql, [])?
                .iter()
                .map(|s| Ok(serde_json::from_str(s)?))
                .collect()
        };
        let copies = load("SELECT json_object('id',i.id,'media',i.media_id,'path',i.path,'detected',i.title,
            'version',coalesce(p.version,i.version),'manualVersion',p.version IS NOT NULL,'available',i.available,
            'active',a.installation=i.id,'role',roots.role,'observation',json(o.details),'grade',f.grade,'category',f.category,
            'session',EXISTS(SELECT 1 FROM session s WHERE s.installation=i.id AND s.seconds IS NOT NULL),
            'saveLocation',EXISTS(SELECT 1 FROM save_location s WHERE s.installation=i.id) OR EXISTS(SELECT 1 FROM manual_save s WHERE s.installation=i.id))
            FROM installation i LEFT JOIN observation o ON o.installation=i.id LEFT JOIN preference p ON p.installation=i.id
            LEFT JOIN active_installation a ON a.media=i.media_id LEFT JOIN root_settings roots ON roots.path=i.root
            LEFT JOIN import_evidence f ON f.installation=i.id
            WHERE NOT EXISTS(SELECT 1 FROM embedded_copy e WHERE e.installation=i.id) ORDER BY i.id")?;
        let mut locals = load("SELECT json_object('id',m.id,'title',m.title,'aliases',json(d.aliases),
            'boundEntity',(SELECT entity FROM desktop_account_media WHERE media=m.id),
            'hasProvider',EXISTS(SELECT 1 FROM provider_ref WHERE domain='GAME' AND media_id=m.id),
            'visible',EXISTS(SELECT 1 FROM installation i WHERE i.media_id=m.id AND i.id NOT IN (SELECT installation FROM embedded_copy))
                OR EXISTS(SELECT 1 FROM historical_save WHERE media=m.id) OR r.media IS NOT NULL
                OR EXISTS(SELECT 1 FROM catalog_cache WHERE media=m.id) OR EXISTS(SELECT 1 FROM desktop_account_media WHERE media=m.id),
            'rating',p.rating,'played',r.played_version,'note',n.note,
            'historicalEvidence',EXISTS(SELECT 1 FROM historical_save h WHERE h.media=m.id),'historicalPlayed',
            EXISTS(SELECT 1 FROM historical_save h WHERE h.media=m.id
                AND json_extract(h.evidence,'$.recognizedSlots')>0))
            FROM media m LEFT JOIN media_details d ON d.media=m.id LEFT JOIN personal p ON p.media_id=m.id
            LEFT JOIN progress_record r ON r.media=m.id LEFT JOIN review_note n ON n.media=m.id
            ORDER BY m.title,m.id")?;
        for local in &mut locals {
            local["f95Thread"] =
                json!(self.f95_media_thread(local["id"].as_str().unwrap_or_default())?);
        }
        let refs = load(
            "SELECT json_object('media',media_id,'provider',provider,'external',external_id)
            FROM provider_ref WHERE domain='GAME' AND media_id IS NOT NULL",
        )?;
        let releases = load("SELECT json_object('media',media,'version',version,'stale',stale) FROM published_release")?;
        let browser = self.browser_inbox_for(scope)?;
        let mut local_title = BTreeMap::new();
        let mut local_by_id = BTreeMap::new();
        let mut local_refs = BTreeMap::new();
        let mut paths = BTreeMap::new();
        let mut installed = BTreeMap::<&str, Vec<&Value>>::new();
        let mut by_release = BTreeMap::<&str, Vec<&Value>>::new();
        for local in &locals {
            let id = text(&local["id"]).unwrap_or_default();
            local_by_id.insert(id, local);
            if let Some(thread) = text(&local["f95Thread"]) {
                index(&mut local_refs, source_key("F95", thread), id);
            }
            for title in std::iter::once(&local["title"]).chain(values(&local["aliases"])) {
                if let Some(title) = text(title) {
                    index(&mut local_title, metadata::identity_key(title), id);
                }
            }
        }
        for copy in &copies {
            if let Some(media) = text(&copy["media"]) {
                installed.entry(media).or_default().push(copy);
                if let Some(detected) = text(&copy["detected"]) {
                    index(&mut local_title, metadata::identity_key(detected), media);
                }
            }
            if flag(&copy["available"]) {
                if let Some(path) = text(&copy["path"]) {
                    paths.insert(reconcile::path_key(path), copy);
                }
            }
        }
        for refer in &refs {
            if let (Some(p), Some(e), Some(m)) = (
                text(&refer["provider"]),
                text(&refer["external"]),
                text(&refer["media"]),
            ) {
                index(&mut local_refs, source_key(p, e), m);
            }
        }
        for release in &releases {
            if let Some(media) = text(&release["media"]) {
                by_release.entry(media).or_default().push(release);
            }
        }

        let (complete, remote_rows, links) = if let Some((origin, account)) = scope {
            let complete = self
                .db
                .query_row(
                    "SELECT complete AND coalesce((SELECT complete FROM companion_claim_coverage
                     WHERE origin=?1 AND account=?2),1) FROM companion_coverage WHERE origin=?1 AND account=?2",
                    params![origin, account],
                    |r| r.get::<_, bool>(0),
                )
                .optional()?
                .unwrap_or(false);
            let remote = self.strings("SELECT json_set(value,'$.trackingId',resource) FROM companion_change WHERE origin=? AND account=? AND kind='tracking' AND value!='null'",
                params![origin,account])?.iter().map(|s| serde_json::from_str::<Value>(s)).collect::<serde_json::Result<Vec<_>>>()?;
            let links = self.strings("SELECT json_object('entity',entity,'media',media) FROM companion_link WHERE origin=?1 UNION ALL
                SELECT json_object('entity',entity,'media',media) FROM catalog_cache WHERE origin=?1 UNION ALL
                SELECT json_object('entity',entity,'media',media) FROM localgen_catalog_link WHERE origin=?1 UNION ALL
                SELECT json_object('entity',entity,'media',media) FROM desktop_account_media",[origin])?
                .iter().map(|s| serde_json::from_str::<Value>(s)).collect::<serde_json::Result<Vec<_>>>()?;
            (complete, remote, links)
        } else {
            (false, vec![], vec![])
        };
        let mut remote_title = BTreeMap::new();
        let mut remote_refs = BTreeMap::new();
        let mut unverified = BTreeSet::new();
        let mut unverified_local = BTreeSet::new();
        let mut remote_by_id = BTreeMap::<&str, Vec<&Value>>::new();
        let mut local_entities = BTreeMap::new();
        let mut entity_locals = BTreeMap::new();
        for remote in &remote_rows {
            let Some(id) = text(&remote["media"]["id"]) else {
                continue;
            };
            remote_by_id.entry(id).or_default().push(remote);
            if let Some(title) = text(&remote["media"]["title"]) {
                index(&mut remote_title, metadata::identity_key(title), id);
            }
            for claim in
                values(&remote["sourceClaims"]).filter(|c| c["verification"] == "unverified")
            {
                if let (Some(p), Some(e)) = (text(&claim["provider"]), text(&claim["externalId"])) {
                    let key = source_key(p, e);
                    unverified_local.extend(local_refs.get(&key).into_iter().flatten().copied());
                    unverified.insert(key);
                }
            }
            for (p, e) in companion::verified_game_refs(remote) {
                let key = source_key(&p, &e);
                index(&mut remote_refs, key.clone(), id);
                for m in local_refs.get(&key).into_iter().flatten() {
                    index(&mut local_entities, (*m).into(), id);
                    index(&mut entity_locals, id.into(), m);
                }
            }
        }
        for link in &links {
            if let (Some(entity), Some(media)) = (text(&link["entity"]), text(&link["media"])) {
                if remote_by_id.contains_key(entity) {
                    index(&mut local_entities, media.into(), entity);
                    index(&mut entity_locals, entity.into(), media);
                }
            }
        }
        let mut evidence = vec![];
        let mut observed_copies = BTreeSet::new();
        let mut observed_local = BTreeSet::new();
        let mut observed_remote = BTreeSet::new();
        let mut add = |source,
                       row: &Value,
                       title: &str,
                       exact: Option<&Value>,
                       local_id: Option<&str>,
                       account_id: Option<&str>,
                       key: Option<String>| {
            let mut local_matches = BTreeSet::new();
            let mut remote_matches = BTreeSet::new();
            local_matches.extend(local_id);
            remote_matches.extend(account_id);
            let mut title_conflict = false;
            if let Some(key) = &key {
                local_matches.extend(local_refs.get(key).into_iter().flatten().copied());
                remote_matches.extend(remote_refs.get(key).into_iter().flatten().copied());
            }
            for id in &local_matches {
                remote_matches.extend(local_entities.get(*id).into_iter().flatten().copied());
            }
            for id in &remote_matches {
                local_matches.extend(entity_locals.get(*id).into_iter().flatten().copied());
            }
            for candidate in std::iter::once(title)
                .chain(text(&row["parsedTitle"]))
                .chain(values(&row["aliases"]).filter_map(text))
            {
                let k = metadata::identity_key(candidate);
                if local_matches.is_empty() && local_title.contains_key(&k)
                    || remote_matches.is_empty() && remote_title.contains_key(&k)
                {
                    title_conflict = true;
                }
            }
            let local = (local_matches.len() == 1)
                .then(|| local_by_id.get(local_matches.first().unwrap()).copied())
                .flatten();
            let remote = (remote_matches.len() == 1)
                .then(|| remote_by_id.get(remote_matches.first().unwrap()))
                .flatten();
            let remote_conflict = remote.is_some_and(|r| r.len() != 1);
            let remote = remote.and_then(|r| (r.len() == 1).then(|| r[0]));
            let edition_conflict = matches!(source, "Browser inbox" | "LocalGen")
                && [
                    local.and_then(|l| text(&l["title"])),
                    remote.and_then(|r| text(&r["media"]["title"])),
                ]
                .into_iter()
                .flatten()
                .any(|other| different_edition(title, other));
            let ambiguous = if flag(&row["identityConflict"])
                || local_matches.len() > 1
                || remote_matches.len() > 1
                || remote_conflict
            {
                Some("Exact evidence points to multiple identities")
            } else if remote.is_none()
                && (key.as_ref().is_some_and(|k| unverified.contains(k))
                    || local_matches.iter().any(|m| unverified_local.contains(m)))
            {
                Some("An owner source claim is still unverified")
            } else if edition_conflict {
                Some("Chapter, part or edition labels differ")
            } else if title_conflict {
                Some("A title or alias matches without a confirmed identity")
            } else {
                None
            };
            if let Some(id) = exact.and_then(|c| text(&c["id"])) {
                observed_copies.insert(id.to_owned());
            }
            if let Some(id) = local.and_then(|l| text(&l["id"])) {
                observed_local.insert(id.to_owned());
            }
            if ambiguous.is_none() {
                if let Some(id) = remote.and_then(|r| text(&r["media"]["id"])) {
                    observed_remote.insert(id.to_owned());
                }
            }
            let media = local.and_then(|l| text(&l["id"])).unwrap_or_default();
            evidence.push(
                Evidence {
                    source,
                    title,
                    row,
                    exact,
                    local,
                    remote,
                    copies: installed.get(media).map_or(&[], Vec::as_slice),
                    releases: by_release.get(media).map_or(&[], Vec::as_slice),
                    complete,
                    ambiguous,
                    seed: seeds,
                }
                .preview(),
            );
        };
        for row in &imports {
            let exact =
                text(&row["path"]).and_then(|p| paths.get(&reconcile::path_key(p)).copied());
            let local_id = exact.and_then(|c| text(&c["media"]));
            let title = text(&row["title"])
                .or_else(|| text(&row["parsedTitle"]))
                .unwrap_or("Unnamed LocalGen row");
            let key = if row.get("lookup").is_some() {
                // The website contract treats lookup guesses as hints. Reuse
                // Desktop's parser with only the explicit source fields.
                let explicit = json!({"provider":row["provider"],"externalId":row["externalId"],
                    "threadId":row["threadId"],"threadUrl":row["threadUrl"],"url":row["url"],"sourceUrl":row["sourceUrl"]});
                reconcile::provider(&explicit).map(|(p, e)| source_key(p, &e))
            } else {
                reconcile::provider(row).map(|(p, e)| source_key(p, &e))
            };
            add("LocalGen", row, title, exact, local_id, None, key);
        }
        let import_paths = imports
            .iter()
            .filter_map(|r| text(&r["path"]))
            .map(reconcile::path_key)
            .collect::<BTreeSet<_>>();
        for copy in &copies {
            if flag(&copy["available"])
                && text(&copy["path"])
                    .is_some_and(|p| import_paths.contains(&reconcile::path_key(p)))
            {
                continue;
            }
            let local_id = text(&copy["media"]);
            let title = local_id
                .and_then(|id| local_by_id.get(id))
                .and_then(|m| text(&m["title"]))
                .or_else(|| text(&copy["detected"]))
                .unwrap_or("Local installation");
            add(
                "Desktop",
                &Value::Null,
                title,
                Some(copy),
                local_id,
                None,
                None,
            );
        }
        for row in values(&browser).filter(|r| r["decision"] != "dismissed") {
            let title = text(&row["title"]).unwrap_or("Browser discovery");
            let key = text(&row["provider"])
                .zip(text(&row["externalId"]))
                .map(|(p, e)| source_key(p, e));
            let local_id = text(&row["media"])
                .or_else(|| text(&row["exactMedia"]))
                .or_else(|| text(&row["accountMedia"]));
            add("Browser inbox", row, title, None, local_id, None, key);
        }
        for row in &remote_rows {
            let Some(entity) = text(&row["media"]["id"]) else {
                continue;
            };
            if observed_remote.contains(entity) {
                continue;
            }
            let possible = entity_locals.get(entity);
            let local = possible
                .filter(|p| p.len() == 1)
                .and_then(|p| local_by_id.get(p.first().unwrap()).copied());
            let media = local.and_then(|m| text(&m["id"])).unwrap_or_default();
            let ambiguous = (possible.is_some_and(|p| p.len() > 1)
                || remote_by_id.get(entity).is_some_and(|r| r.len() > 1))
            .then_some("Account tracking has conflicting identity links");
            evidence.push(
                Evidence {
                    source: "OmniList account",
                    title: text(&row["media"]["title"]).unwrap_or("Account entry"),
                    row: &Value::Null,
                    exact: None,
                    local,
                    remote: Some(row),
                    copies: installed.get(media).map_or(&[], Vec::as_slice),
                    releases: by_release.get(media).map_or(&[], Vec::as_slice),
                    complete,
                    ambiguous,
                    seed: false,
                }
                .preview(),
            );
            observed_local.insert(media.to_owned());
        }
        for row in &locals {
            let Some(id) = text(&row["id"]).filter(|id| !observed_local.contains(*id)) else {
                continue;
            };
            if installed.contains_key(id) || !flag(&row["visible"]) {
                continue;
            }
            evidence.push(
                Evidence {
                    source: "Desktop history",
                    title: text(&row["title"]).unwrap_or("Local history"),
                    row: &Value::Null,
                    exact: None,
                    local: Some(row),
                    remote: None,
                    copies: &[],
                    releases: &[],
                    complete,
                    ambiguous: None,
                    seed: false,
                }
                .preview(),
            );
        }
        let mut counts: BTreeMap<&str, usize> = CLASSES.into_iter().map(|c| (c, 0)).collect();
        let mut issues = BTreeMap::new();
        for row in &evidence {
            if let (Some(reason), Some(action)) =
                (text(&row["unresolvedReason"]), text(&row["nextAction"]))
            {
                *issues.entry((reason, action)).or_insert(0usize) += 1;
            }
            *counts
                .get_mut(row["class"].as_str().unwrap_or_default())
                .unwrap() += 1;
        }
        let unresolved = issues
            .into_iter()
            .map(|((reason, action), rows)| json!({"reason":reason,"action":action,"rows":rows}))
            .collect::<Vec<_>>();
        let works: Vec<_> = locals.iter().filter(|l| flag(&l["visible"])).collect();
        let account_works = works
            .iter()
            .filter(|l| text(&l["boundEntity"]).is_some_and(|id| remote_by_id.contains_key(id)))
            .count();
        Ok(
            json!({"rows":evidence,"counts":counts,"accountSnapshotComplete":complete,"accountSelected":scope.is_some(),
            "works":works.len(),"unlinkedF95":works.iter().filter(|l|l["f95Thread"].is_null()).count(),
            "accountWorks":account_works,"unboundWorks":works.len()-account_works,"unresolved":unresolved,
            "inboxTotal":values(&browser).count(),"dismissed":values(&browser).filter(|r|r["decision"]=="dismissed").count(),
            "accountEntries":remote_rows.len(),"localgenRows":imports.len(),"physicalInstallations":copies.len(),
            "representedInstallations":observed_copies.len(),"browserRows":values(&browser).filter(|r|r["decision"]!="dismissed").count()}),
        )
    }

    // These fields belong only to the local view. Keep them out of identity
    // evidence, provider metadata, account enrollment and public placeholders.
    pub(super) fn load_game_drafts(&self, view: &mut Value) -> Result<()> {
        let mut stmt = self.db.prepare("SELECT media,creator,description FROM game_draft")?;
        let drafts = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, json!({
                "creator": row.get::<_, String>(1)?,
                "description": row.get::<_, String>(2)?
            })))
        })?.collect::<rusqlite::Result<std::collections::HashMap<_, _>>>()?;
        if let Some(items) = view["media"].as_array_mut() {
            for item in items {
                if let Some(draft) = item["id"].as_str().and_then(|id| drafts.get(id)) {
                    item["localDraft"] = draft.clone();
                }
            }
        }
        Ok(())
    }

    pub(super) fn game_draft(&self, media: &str, creator: &str, description: &str) -> Result<Value> {
        ensure!(creator.chars().count() <= 240 && !creator.chars().any(char::is_control)
            && description.chars().count() <= 4000
            && !description.chars().any(|c| c.is_control() && c != '\n' && c != '\t'),
            "Use a single creator line and up to 4,000 plain text characters");
        let (creator, description) = (creator.trim(), description.trim());
        let tx = database::writer(&self.db, "game_draft")?;
        if creator.is_empty() && description.is_empty() {
            tx.execute("DELETE FROM game_draft WHERE media=?", [media])?;
        } else {
            tx.execute("INSERT INTO game_draft VALUES(?,?,?) ON CONFLICT(media)
                DO UPDATE SET creator=excluded.creator, description=excluded.description",
                params![media, creator, description])?;
        }
        tx.commit()?;
        Ok(json!(true))
    }

    pub(super) fn review_note(&self, media: &str, note: &str) -> Result<Value> {
        ensure!(
            note.len() <= 2000
                && !note
                    .chars()
                    .any(|c| c.is_control() && c != '\n' && c != '\t'),
            "Use up to 2,000 bytes of plain text"
        );
        let note = note.trim();
        let tx = database::writer(&self.db, "review_note")?;
        if note.is_empty() {
            tx.execute("DELETE FROM review_note WHERE media=?", [media])?;
        } else {
            tx.execute("INSERT INTO review_note VALUES(?,?) ON CONFLICT(media) DO UPDATE SET note=excluded.note",
                params![media,note])?;
        }
        tx.commit()?;
        Ok(json!(true))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_draft_survives_a_link_without_becoming_provider_metadata() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let library = Library::open(temp.path())?;
        library.db.execute_batch("INSERT INTO media VALUES('a','Example');
            INSERT INTO installation VALUES('i','a','/test',NULL,'Example',NULL,NULL,1)")?;
        library.game_draft("a", "  Local author ", "Private notes")?;
        assert!(library.game_draft("a", "two\nlines", "").is_err());
        assert!(library.game_draft("a", "", &"x".repeat(4001)).is_err());
        let item = library.library()?["media"][0].clone();
        assert_eq!(item["localDraft"]["creator"], "Local author");
        assert_eq!(item["title"], "Example");
        assert!(item["catalog"].is_null());
        assert!(item["providers"].as_array().unwrap().is_empty());
        library.db.execute("INSERT INTO provider_ref(media_id,provider,domain,external_id) VALUES('a','F95','GAME','99102')", [])?;
        let linked = library.library()?["media"][0].clone();
        assert_eq!(linked["localDraft"]["description"], "Private notes");
        assert_eq!(linked["providers"][0]["id"], "99102");
        library.game_draft("a", "", " ")?;
        assert!(library.library()?["media"][0]["localDraft"].is_null());
        Ok(())
    }

    #[test]
    fn preview_separates_account_play_and_versions_without_writing() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let mut library = Library::open(temp.path())?;
        library.db.execute_batch(r#"
            INSERT INTO root VALUES('/fixtures');
            INSERT INTO media VALUES('rose','Rose Chapter 1'),('gray','Gray'),('played','Played'),('cold','Cold');
            INSERT INTO installation VALUES
                ('primary','rose','/fixtures/primary','/fixtures','Rose Chapter 1','1.2','launch-a',1),
                ('older','rose','/fixtures/older','/fixtures','Rose Chapter 1','1.1','launch-b',1),
                ('newer','rose','/fixtures/newer','/fixtures','Rose Chapter 1','1.3','launch-c',1),
                ('unknown','gray','/fixtures/unknown','/fixtures','Gray',NULL,'launch-d',1),
                ('played','played','/fixtures/played','/fixtures','Played',NULL,'launch-e',1),
                ('cold','cold','/fixtures/cold','/fixtures','Cold',NULL,'launch-f',1);
            INSERT INTO active_installation VALUES('rose','primary');
            INSERT INTO observation VALUES
                ('primary','{"versionConfidence":"verified"}'),
                ('older','{"versionConfidence":"verified"}'),
                ('newer','{"versionConfidence":"verified"}'),
                ('played','{"locations":[{"persistent":true,"slots":1}]}');
            INSERT INTO save_location VALUES('unknown','/fixtures/unknown/game/saves');
            INSERT INTO progress_record VALUES('played','unstarted',NULL,0,CURRENT_TIMESTAMP);
            INSERT INTO personal(media_id,rating) VALUES('cold', 7);
            INSERT INTO provider_ref VALUES('GAME','F95','111','rose');
            INSERT INTO companion_coverage VALUES('http://fixture/','owner',1);
            INSERT INTO companion_change VALUES('http://fixture/','owner','tracking','receipt',1,
                '{"media":{"id":"000000000000000000000010","title":"Tracked","externalRefs":[{"provider":"ITCHIO","externalId":"fixture/tracked-game"}]},"playedVersion":"1.0"}');
            INSERT INTO companion_change VALUES('http://fixture/','another-owner','tracking','private',1,
                '{"media":{"id":"000000000000000000000011","title":"Other account private"}}');
        "#)?;
        let browser = temp.path().join("browser.json");
        fs::write(&browser, json!({"format":"omnilist.game-discovery","version":1,"records":[
            {"id":"fixture-1","title":"Discovery Only","aliases":[],"sources":[{"provider":"ITCHIO","externalId":"FIXTURE/Discovery"}]},
            {"id":"fixture-2","title":"Rose Chapter 2","aliases":[],"sources":[{"provider":"F95","externalId":"111"}]},
            {"id":"fixture-3","title":"Tracked","aliases":[],"sources":[{"provider":"ITCHIO","externalId":"fixture/tracked-game"}]},
            {"id":"fixture-4","title":"Gray","aliases":[],"sources":[{"provider":"F95","externalId":"112"}]}
        ]}).to_string())?;
        assert_eq!(library.import_browser(&browser, true)?["added"], 4);
        assert_eq!(library.import_browser(&browser, false)?["added"], 4);
        assert_eq!(library.import_browser(&browser, false)?["existing"], 4);
        let localgen = temp.path().join("localgen.json");
        fs::write(&localgen,json!({"items":[
            {"path":"/fixtures/unknown","title":"Gray","personalTier":"S","versions":{"owned":"9.9"},"technical":{"engine":"unity"}},
            {"path":"/fixtures/cold","title":"Cold","personalTier":"A"},
            {"path":"/fixtures/played","title":"Played","sourceArea":"Unstarted"}
        ]}).to_string())?;
        let before = library.db.total_changes();
        let scope = ("http://fixture/".into(), "owner".into());
        let report = library.review_from_snapshot(Some(&localgen), true, Some(&scope))?;
        assert_eq!(library.db.total_changes(), before);
        assert_eq!(report["accountEntries"], 1);
        assert_eq!(report["representedInstallations"], 6);
        let rows = report["rows"].as_array().unwrap();
        let get = |title: &str, source: &str| {
            rows.iter()
                .find(|row| row["title"] == title && row["source"] == source)
                .unwrap()
        };
        assert_eq!(get("Gray", "LocalGen")["ratingSeed"], 9);
        assert_eq!(get("Gray", "LocalGen")["observedVersion"], Value::Null);
        assert_eq!(get("Gray", "LocalGen")["locallyReportedVersion"], "9.9");
        assert_eq!(get("Gray", "LocalGen")["playEvidence"], "not_confirmed");
        assert_eq!(get("Gray", "LocalGen")["saveEvidence"], "location_only");
        assert_eq!(get("Cold", "LocalGen")["ratingSeed"], Value::Null);
        assert_eq!(get("Played", "LocalGen")["playEvidence"], "likely_played");
        assert_eq!(get("Rose Chapter 2", "Browser inbox")["class"], "ambiguous");
        assert_eq!(get("Gray", "Browser inbox")["class"], "ambiguous");
        assert_eq!(
            get("Discovery Only", "Browser inbox")["class"],
            "new_to_library"
        );
        assert_eq!(
            get("Discovery Only", "Browser inbox")["externalId"],
            "fixture/discovery"
        );
        assert_eq!(
            get("Tracked", "Browser inbox")["class"],
            "already_tracked_or_played"
        );
        assert_eq!(get("Tracked", "Browser inbox")["installed"], false);
        for class in CLASSES {
            assert!(report["counts"][class].as_u64().unwrap() > 0, "{class}");
        }
        library.db.execute(
            "INSERT INTO companion_claim_coverage VALUES(?1,?2,0)",
            params![scope.0, scope.1],
        )?;
        let incomplete = library.review_from_snapshot(None, false, Some(&scope))?;
        assert_eq!(incomplete["counts"]["new_to_library"], 0);
        assert_eq!(incomplete["accountSnapshotComplete"], false);
        assert!(
            values(&incomplete["rows"]).all(|r| r["accountBound"] == true
                || (r["unresolvedReason"].is_string() && r["nextAction"].is_string()))
        );
        let offline = library.library_review(None, false)?;
        assert_eq!(offline["counts"]["new_to_library"], 0);
        assert_eq!(offline["accountEntries"], 0);
        library.review_note("gray", "Next chapter")?;
        assert!(library.library_review(None, false)?["rows"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["note"] == "Next chapter"));
        assert_eq!(
            library.db.query_row(
                "SELECT count(DISTINCT launcher) FROM installation",
                [],
                |r| r.get::<_, u64>(0)
            )?,
            6
        );
        Ok(())
    }
}
