use super::*;
use std::{sync::OnceLock, time::SystemTime};

const MAX_RECORDS: usize = 2_000;
const MAX_BYTES: usize = 512 * 1024;

#[cfg(test)]
mod tests;

#[derive(Default)]
pub(crate) struct Evidence {
    pub threads: BTreeSet<String>,
    pub recorded: bool,
    pub confirmed_copies: BTreeSet<String>,
    pub current: BTreeSet<String>,
    pub versions: BTreeSet<Option<String>>,
    pub played: bool,
    pub save_played: bool,
    pub played_version: Option<String>,
    pub played_status: Option<&'static str>,
    pub saves: bool,
    pub ambiguous: bool,
}

type Works = BTreeMap<String, Evidence>;

struct InventoryCopy {
    media: String,
    folder: String,
    root: Option<String>,
    detected: Option<String>,
    version: Option<String>,
    id: String,
    launcher: Option<String>,
    details: Option<String>,
}

impl InventoryCopy {
    // File and directory IDs detect a replacement even when the old path,
    // filename, size and last-write time still exist. Never run the detector
    // here. A mismatch means the scanner needs to refresh this observation.
    fn current_folder(&self, root: &Path, scoped: bool, audit: bool) -> Option<PathBuf> {
        let path = Path::new(&self.folder);
        if !path.starts_with(root) || path.components().any(|c| c == std::path::Component::ParentDir) {
            return None;
        }
        let folder = directory(path).ok()?;
        if folder != path {
            return None;
        }
        let details = match self.details.as_deref() {
            Some(raw) => serde_json::from_str::<Value>(raw).ok()?,
            None => Value::Null,
        };
        if let Some(key) = details["directoryKey"].as_str() {
            if installation_check::directory_key(path).as_deref() != Some(key) {
                return None;
            }
        } else if scoped {
            return None;
        }
        if let Some(file) = self.launcher.as_deref() {
            let exe = Path::new(file);
            // Legacy records may mix a canonical Windows folder (\\?\)
            // with an ordinary drive-letter spelling of the same launcher.
            if (!exe.starts_with(path)
                && !Path::new(&reconcile::path_key(file)).starts_with(reconcile::path_key(&self.folder)))
                || exe.components().any(|c| c == std::path::Component::ParentDir)
                || ordinary(exe).is_err()
                || !exe.canonicalize().ok()?.starts_with(path)
            {
                return None;
            }
            let (actual, _) = indexing::launcher_key(exe)?;
            if let Some(expected) = details["launcherKeys"][file].as_str() {
                if actual != expected {
                    return None;
                }
            } else if scoped || details["launcherKeys"].as_object().is_some_and(|keys| !keys.is_empty()) {
                return None;
            }
        } else if !details["installStamp"].is_string() {
            // Legacy, unscoped imports with no saved detection evidence.
            if scoped || fs::read_dir(path).ok()?.next()?.is_err() {
                return None;
            }
        }
        // A watched root already has a package audit. Always recheck the
        // selected work before a write. The saved stamp uses the detector's
        // default launcher, independent of the user's preferred executable.
        if audit {
            if let Some(stamp) = details["installStamp"].as_str() {
                let exe = self.detected.as_deref().map(Path::new);
                if installation_check::stamp(path, exe, &details)?.0 != stamp {
                    return None;
                }
            } else if scoped {
                return None;
            }
        }
        Some(folder)
    }
}

fn selected_copies(works:&Works,ids:&BTreeSet<String>) -> BTreeSet<String> {
    let mut selected=ids.clone();
    let threads=ids.iter().filter_map(|id|works.get(id))
        .flat_map(|work|work.threads.iter().cloned()).collect::<BTreeSet<_>>();
    if !threads.is_empty(){
        selected.extend(works.iter().filter_map(|(id,work)|
            (!work.threads.is_disjoint(&threads)).then_some(id.clone())));
    }
    selected
}

mod coverage;

fn by_thread(works: &Works) -> BTreeMap<&str, Vec<(&str, &Evidence)>> {
    let mut index = BTreeMap::<_, Vec<_>>::new();
    for (media, evidence) in works {
        for id in &evidence.threads {
            index
                .entry(id.as_str())
                .or_default()
                .push((media.as_str(), evidence));
        }
    }
    index
}

pub(crate) fn version(raw: Option<String>) -> Option<String> {
    // A local override can be arbitrary text. Share only a release number,
    // optional prefix and known release qualifiers, never names or paths.
    static VERSION: OnceLock<regex::Regex> = OnceLock::new();
    let format = VERSION.get_or_init(|| regex::Regex::new(
        r"(?i)^(?:(?:version|ver\.?|v|build|release|demo|beta|alpha) *)?[0-9]+(?:[._+-][0-9]+)*[a-z]?(?:[ ._+-]*\(?(?:alpha|beta|demo|pre|rc|rev|patch|hotfix|fix|final|full|part|episode|ep|chapter|ch|build)[ ._+-]*[0-9]*\)?)*$"
    ).unwrap());
    let value = Value::String(raw?);
    let text = public_version(&value)?;
    (format.is_match(text) && !text.contains("..")).then(|| text.to_owned())
}

// Repeated installs can have separate media records. Collapse only individually
// confirmed copies of the same thread, never multiple guesses or competing IDs.
fn unambiguous(matches: &[(&str, &Evidence)]) -> bool {
    matches.iter().all(|(_, e)| {
        !e.ambiguous
            && e.threads.len() == 1
            && (matches.len() == 1 || e.recorded || !e.confirmed_copies.is_empty())
    })
}

fn snapshot(works: &Works, mut complete: bool) -> Result<Value> {
    let mut records = Vec::new();
    let mut bytes = 256;
    for (id, matches) in by_thread(works) {
        let installed = matches.iter().any(|(_, e)| !e.versions.is_empty());
        let played = matches.iter().any(|(_, e)| e.played);
        let save_only = !installed && !played && matches.iter().any(|(_, e)| e.saves);
        if !(installed || played || save_only) {
            continue;
        }
        let played_versions: BTreeSet<_> = matches
            .iter()
            .filter_map(|(_, e)| e.played_version.as_ref())
            .collect();
        let played_statuses: BTreeSet<_> = matches
            .iter()
            .filter_map(|(_, e)| e.played_status)
            .collect();
        let ambiguous =
            !unambiguous(&matches) || played_versions.len() > 1 || played_statuses.len() > 1;
        complete &= !ambiguous;
        // Construct the public shape explicitly. No local IDs, folders, game
        // names, save contents, ratings or account tracking belong in it.
        let mut record = json!({"externalId":id,"installed":installed,"played":played,
            "saveOnly":save_only,"ambiguous":ambiguous});
        if !ambiguous {
            let versions: BTreeSet<_> = matches
                .iter()
                .flat_map(|(_, e)| e.versions.iter())
                .collect();
            if versions.len() == 1 {
                if let Some(Some(value)) = versions.first() {
                    record["version"] = json!(value);
                }
            }
            if let Some(value) = played_versions.first() {
                record["playedVersion"] = json!(value);
            }
            if let Some(value) = played_statuses.first() {
                record["playedStatus"] = json!(value);
            }
            // progress_record.updated is an edit time, not a play timestamp.
        }
        bytes += serde_json::to_vec(&record)?.len() + 1;
        if records.len() == MAX_RECORDS || bytes > MAX_BYTES {
            complete = false;
            break;
        }
        records.push(record);
    }
    let captured = chrono::DateTime::<chrono::Utc>::from(SystemTime::now())
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    Ok(json!({"revision":1,"capturedAt":captured,"complete":complete,"records":records}))
}

impl Library {
    fn inventory_identities(&self) -> Result<Works> {
        let mut works = Works::new();
        let mut refs = self.db.prepare(
            "SELECT media_id,external_id FROM provider_ref WHERE domain='GAME'
             AND provider='F95' COLLATE NOCASE AND media_id IS NOT NULL",
        )?;
        let mut rows = refs.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(1)?;
            let evidence = works.entry(row.get(0)?).or_default();
            if f95_discovery::public_thread(&id) {
                evidence.recorded = true;
                evidence.threads.insert(id);
            } else {
                evidence.ambiguous = true;
            }
        }
        // Imported installation_source hints and title-search decisions don't
        // establish identity. A confirmed observation is checked by fingerprint.
        let exact = self.exact_installation_threads()?;
        let mut installs = self.db.prepare(
            "SELECT i.id,i.media_id,EXISTS (SELECT 1 FROM desktop_link_candidate c
                JOIN desktop_link_attempt a ON a.identity=json_extract(c.thread,'$.id') AND a.state='conflict'
                WHERE c.installation=i.id AND c.approved=1
                AND NOT (c.reason='manual_review' AND a.message=?1 AND a.expected IS NULL
                         AND a.request_key IS NULL)) FROM installation i")?;
        let mut rows = installs.query([f95_discovery::DIFFERENT_LISTING])?;
        while let Some(row) = rows.next()? {
            let installation: String = row.get(0)?;
            if let Some(thread) = exact.get(&installation) {
                let evidence = works.entry(row.get(1)?).or_default();
                evidence.ambiguous |= row.get::<_, bool>(2)?;
                evidence.threads.insert(thread.clone());
                evidence.confirmed_copies.insert(installation);
            }
        }
        Ok(works)
    }

    pub(crate) fn exact_local_threads(&self) -> Result<BTreeMap<String, String>> {
        let works = self.inventory_identities()?;
        Ok(by_thread(&works)
            .into_iter()
            .filter_map(|(id, matches)| {
                let [(media, evidence)] = matches.as_slice() else {
                    return None;
                };
                (evidence.threads.len() == 1 && !evidence.ambiguous)
                    .then(|| (id.to_owned(), media.to_string()))
            })
            .collect())
    }

    pub(crate) fn local_thread_groups(&self) -> Result<BTreeMap<String, BTreeSet<String>>> {
        let works = self.inventory_identities()?;
        Ok(by_thread(&works)
            .into_iter()
            .filter(|(_, copies)| unambiguous(copies))
            .map(|(id, copies)| {
                (
                    id.to_owned(),
                    copies
                        .into_iter()
                        .map(|(media, _)| media.to_owned())
                        .collect(),
                )
            })
            .collect())
    }

    fn inventory_saves(&self, works: &mut Works, indexed: Option<&indexing::Checked>, planning: bool, selected: Option<&BTreeSet<String>>, rejected: &BTreeSet<PathBuf>) -> Result<bool> {
        // Retain positive evidence for installed games even when a version
        // is known. A slot is not a session, a completion or a played version.
        for media in self.scanned_slots()? {
            if let Some(e) = works.get_mut(&media).filter(|e| !e.current.is_empty()) {
                e.save_played = true;
                e.saves = true;
                e.played = true;
                e.played_status.get_or_insert("playing");
            }
        }
        if planning {
            // Saved positive evidence is sufficient to prepare a plan. Never
            // infer absence from it. Publication and selected writes use live checks.
            for media in self.strings("SELECT DISTINCT media FROM historical_save WHERE media IS NOT NULL
                    AND json_extract(evidence,'$.recognizedSlots')>0", [])? {
                works.entry(media).or_default().saves = true;
            }
            return Ok(false);
        }
        let unavailable = if let Some(index) = indexed {
            self.strings("SELECT path FROM root", [])?.into_iter()
                .filter(|r| !index.available(r)).collect::<Vec<_>>()
        } else { Vec::new() };
        let mut complete = true;
        let mut locations = BTreeMap::<String, (String, bool, BTreeSet<String>)>::new();
        let mut query = self.db.prepare(
            "WITH paths(installation,path) AS (
                SELECT installation,path FROM save_location
                UNION SELECT installation,path FROM manual_save
                UNION SELECT installation,coalesce(json_extract(details,'$.playCandidate'),json_extract(details,'$.expectedSave')) FROM observation
             ) SELECT i.media_id,p.path,coalesce(json_extract(o.details,'$.engine'),'Ren''Py')='Ren''Py'
               FROM paths p JOIN installation i ON i.id=p.installation
               LEFT JOIN observation o ON o.installation=i.id WHERE p.path IS NOT NULL
               UNION SELECT media,path,1 FROM historical_save")?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            let Some(media) = row.get::<_, Option<String>>(0)? else {
                complete = false;
                continue;
            };
            let path: String = row.get(1)?;
            let renpy: bool = row.get(2)?;
            let entry = locations
                .entry(reconcile::path_key(&path))
                .or_insert_with(|| (path, false, BTreeSet::new()));
            entry.1 |= renpy;
            entry.2.insert(media);
        }
        for (path, renpy, owners) in locations.into_values() {
            // Keep all owners of a shared path in memory. A selection must
            // never turn ambiguous history into evidence for a single game.
            if selected.is_some_and(|members| owners.is_disjoint(members)) { continue; }
            if owners
                .iter()
                .all(|m| works.get(m).is_some_and(|e| !e.versions.is_empty()))
            {
                continue;
            }
            // A new game's saves inside a rejected folder are not evidence
            // for the old one. An independent AppData mapping is still valid.
            if unavailable.iter().any(|root| Path::new(&path).starts_with(root))
                || (!rejected.is_empty() && Path::new(&reconcile::path_key(&path))
                    .ancestors().any(|ancestor| rejected.contains(ancestor)))
            {
                complete = false;
                continue;
            }
            crate::update_barrier::checkpoint()?;
            let found = play_evidence::inspect(Path::new(&path), renpy);
            complete &= !found.incomplete;
            if found.slots == 0 && !found.persistent && !found.opaque_slot {
                continue;
            }
            for media in &owners {
                let e = works.entry(media.clone()).or_default();
                e.saves = true;
                if e.current.is_empty() {
                    e.ambiguous |= owners.len() != 1;
                }
            }
        }
        Ok(complete)
    }

    pub(crate) fn inventory_observations(&self, check_coverage: bool) -> Result<(Works, bool)> {
        self.observe_inventory(check_coverage, false, None)
    }

    pub(crate) fn inventory_plan(&self) -> Result<Works> {
        Ok(self.observe_inventory(false, true, None)?.0)
    }

    pub(crate) fn installed_selection(&self, selected: &BTreeSet<String>) -> Result<Works> {
        Ok(self.observe_inventory(false, false, Some(selected))?.0)
    }

    fn observe_inventory(&self, check_coverage: bool, plan: bool, selected: Option<&BTreeSet<String>>) -> Result<(Works, bool)> {
        let indexed = indexing::checked(self);
        let planning = plan && indexed.is_some();
        let mut works = self.inventory_identities()?;
        // Identity and ownership comparisons still see every record. A
        // one-work verification only needs disk access to its own copies.
        let selected = selected.map(|ids| selected_copies(&works,ids));
        let roots_needed = selected.as_ref().map(|members| -> Result<BTreeSet<String>>{
            Ok(self.strings("SELECT DISTINCT root FROM installation WHERE available=1 AND root IS NOT NULL
                AND media_id IN (SELECT value FROM json_each(?))",
                [serde_json::to_string(members)?])?.into_iter().collect())
        }).transpose()?;
        // A probe can wait on a slow or sleeping drive. Materialize the
        // selected rows before touching disk so no read cursor pins the WAL.
        let roots = self.db.prepare(
            "SELECT r.path,CASE WHEN s.state='complete' THEN unixepoch(s.scanned) END FROM root r
             LEFT JOIN scan_state s ON s.path=r.path",
        )?.query_map([], |r| Ok((r.get::<_,String>(0)?, r.get::<_,Option<u64>>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut complete = true;
        let mut available = BTreeMap::new();
        let mut scans = Vec::new();
        let mut packages = self
            .strings(
                "SELECT path FROM excluded_path UNION SELECT path FROM retained
             UNION SELECT container FROM managed WHERE status!='active'
             UNION SELECT container FROM zip_install WHERE state!='active'",
                [],
            )?
            .into_iter()
            .map(PathBuf::from)
            .collect::<BTreeSet<_>>();
        for (path, stamp) in roots {
            if roots_needed.as_ref().is_some_and(|set| !set.contains(&path)) { continue; }
            crate::update_barrier::checkpoint()?;
            if let Some(index) = &indexed {
                if !index.available(&path) { complete = false; continue; }
                // A valid launcher is useful immediately. An unfinished discovery
                // pass cannot establish that other installations are absent.
                if index.discovering(&path) { complete = false; }
                if planning && index.watching(&path) {
                    available.insert(path.clone(), PathBuf::from(path));
                    continue;
                }
            }
            if self.scoped && self.check_volume(&path,None).is_err() {
                complete = false;
                continue;
            }
            if let Ok(folder) = directory(Path::new(&path)) {
                if let Some(stamp) = stamp {
                    scans.push((folder.clone(), stamp));
                } else {
                    complete = false;
                }
                available.insert(path, folder);
            } else {
                complete = false;
            }
        }
        complete &= !available.is_empty();
        let members = selected.as_ref().map(serde_json::to_string).transpose()?;
        let installs = self.db.prepare(
            "SELECT i.media_id,i.path,i.root,i.launcher,coalesce(p.version,i.version),i.id,
                    coalesce(p.launcher,i.launcher),o.details
             FROM installation i LEFT JOIN preference p ON p.installation=i.id
             LEFT JOIN observation o ON o.installation=i.id
             WHERE i.available=1 AND NOT EXISTS(SELECT 1 FROM embedded_copy e WHERE e.installation=i.id)
             AND NOT EXISTS(SELECT 1 FROM removed_installation r WHERE r.installation=i.id)
             AND (?1 IS NULL OR i.media_id IN (SELECT value FROM json_each(?1)))")?
            .query_map([members], |r| Ok(InventoryCopy {
                media: r.get(0)?, folder: r.get(1)?, root: r.get(2)?, detected: r.get(3)?,
                version: r.get(4)?, id: r.get(5)?, launcher: r.get(6)?, details: r.get(7)?,
            }))?.collect::<rusqlite::Result<Vec<_>>>()?;
        let mut rejected = BTreeSet::new();
        for copy in installs {
            crate::update_barrier::checkpoint()?;
            let Some((root, base)) = copy.root.as_ref().and_then(|r| available.get_key_value(r)) else {
                rejected.insert(PathBuf::from(reconcile::path_key(&copy.folder)));
                complete = false;
                continue;
            };
            let watched = indexed.as_ref().filter(|index| index.watching(root));
            if watched.is_some_and(|index| !index.includes(root, &copy.id, &copy.folder, copy.launcher.as_deref())) {
                rejected.insert(PathBuf::from(reconcile::path_key(&copy.folder)));
                complete = false;
                continue;
            }
            if !(planning && watched.is_some()) {
                let audit = watched.is_none() || selected.is_some();
                let Some(folder) = copy.current_folder(base, self.scoped, audit) else {
                    rejected.insert(PathBuf::from(reconcile::path_key(&copy.folder)));
                    complete = false;
                    continue;
                };
                packages.insert(folder);
            }
            let evidence = works.entry(copy.media).or_default();
            evidence.current.insert(copy.id.clone());
            if !evidence.recorded && !evidence.confirmed_copies.contains(&copy.id) {
                complete = false;
                continue;
            }
            evidence.versions.insert(version(copy.version));
        }
        let mut played = self.db.prepare(
            "SELECT p.media,p.played_version,p.state FROM progress_record p
             WHERE (p.state IN ('in_progress','caught_up','completed') OR length(trim(p.played_version))>0)
             AND NOT EXISTS(SELECT 1 FROM companion_ack a JOIN companion_link l
                 ON l.origin=a.origin AND l.entity=a.entity WHERE l.media=p.media)
             UNION SELECT i.media_id,NULL,NULL FROM session s JOIN installation i ON i.id=s.installation
             WHERE s.state='process tree exited' AND s.seconds>0")?;
        let mut rows = played.query([])?;
        while let Some(row) = rows.next()? {
            let evidence = works.entry(row.get(0)?).or_default();
            evidence.played = true;
            if let Some(value) = version(row.get(1)?) {
                evidence.played_version = Some(value);
            }
            if let Some(state) = row.get::<_, Option<String>>(2)? {
                evidence.played_status = match state.as_str() {
                    "completed" => Some("completed"),
                    "caught_up" | "in_progress" => Some("playing"),
                    "on_hold" => Some("on-hold"),
                    "dropped" => Some("dropped"),
                    _ => None,
                };
            }
        }
        complete &= self.inventory_saves(&mut works, indexed.as_ref(), planning, selected.as_ref(), &rejected)?;
        complete &= selected.is_none();
        complete &= works.values().all(|e| {
            (!e.played && !e.saves && e.versions.is_empty())
                || (e.threads.len() == 1 && !e.ambiguous)
        });
        if check_coverage && complete {
            complete = coverage::unchanged(self, &scans, &packages)?;
        }
        Ok((works, complete))
    }

    pub(crate) fn desktop_inventory_snapshot(&self) -> Result<Value> {
        let (works, complete) = self.inventory_observations(true)?;
        snapshot(&works, complete)
    }

    pub(crate) fn publish_desktop_inventory(
        &self,
        client: &reqwest::blocking::Client,
        account: &mut catalog::Account,
    ) -> Result<Value> {
        ensure!(
            account.device.as_ref().is_some_and(|device| {
                self.home != device.home
                    && desktop_scope::session_home(account, &device.home, &self.home)
            }),
            "Connect this account's Desktop profile first"
        );
        device_link::confirm_active(client, account)?;
        let body = self.desktop_inventory_snapshot()?;
        let count = body["records"]
            .as_array()
            .context("Missing inventory")?
            .len();
        let receipt = catalog::authenticated(client, account, |c, a| {
            Ok(c.put(a.origin.join("api/companion/v1/desktop-inventory")?)
                .bearer_auth(&a.access)
                .json(&body)
                .send()?)
        })?;
        ensure!(
            receipt["revision"] == 1
                && receipt["ownerId"] == account.id
                && receipt["count"] == count
                && receipt["capturedAt"] == body["capturedAt"],
            "Desktop inventory was not confirmed for this account. Refresh to retry."
        );
        Ok(json!({"count":count,"complete":body["complete"],"capturedAt":body["capturedAt"]}))
    }
}
