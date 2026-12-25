use super::*;
use anyhow::bail;
use std::{
    collections::{BTreeMap, HashMap},
    sync::{LazyLock, Mutex},
};

struct ActiveScan {
    session: Option<(PathBuf, String)>,
    status: Value,
    covers: Option<f95_artwork::ScanCovers>,
}
static SCANS: LazyLock<Mutex<HashMap<PathBuf, ActiveScan>>> = LazyLock::new(Default::default);
pub struct ScanJob(PathBuf);
impl ScanJob {
    pub fn begin(library: &Library) -> Result<Self> {
        let home = &library.home;
        let mut scans = SCANS.lock().unwrap();
        ensure!(!scans.contains_key(home), "A scan is already running");
        scans.insert(
            home.to_owned(),
            ActiveScan {
                session: library.scan_session.clone(),
                status: json!({"running":true,"visited":0,"detected":0,"cancelled":false}),
                covers: Some(Default::default()),
            },
        );
        Ok(Self(home.to_owned()))
    }

    pub(super) fn phase(&self, phase: &str) {
        if let Some(job) = SCANS.lock().unwrap().get_mut(&self.0) {
            job.status["phase"] = json!(phase);
        }
    }
    pub(super) fn total(&self, total: usize) {
        if let Some(job) = SCANS.lock().unwrap().get_mut(&self.0) {
            job.status["total"] = json!(total);
        }
    }
    pub(super) fn finish(self, db: &Connection) -> Result<()> {
        // Close the staging area before writing so later downloads use
        // SQLite directly. Never hold the scan mutex during a database write.
        let pending = SCANS.lock().unwrap().get_mut(&self.0).and_then(|s| s.covers.take());
        if let Some(covers) = pending {
            covers.flush(db)?;
        }
        Ok(())
    }
}

pub(super) fn with_scan_covers<T>(home: &Path, f: impl FnOnce(&mut f95_artwork::ScanCovers) -> T) -> Option<T> {
    let mut scans = SCANS.lock().unwrap();
    Some(f(scans.get_mut(home)?.covers.as_mut()?))
}

pub(super) fn scanning(home: &Path) -> bool {
    SCANS.lock().unwrap().contains_key(home)
}
impl Drop for ScanJob {
    fn drop(&mut self) {
        SCANS.lock().unwrap().remove(&self.0);
    }
}
fn control(scan: Option<&mut ActiveScan>, cancel: bool) -> Value {
    let Some(job) = scan else { return json!({"running":false}) };
    if cancel {
        job.status["cancelled"] = json!(true);
    }
    job.status.clone()
}
pub(super) fn desktop_control(base: &Path, generation: &str, cancel: bool) -> Value {
    let mut scans = SCANS.lock().unwrap();
    let job = scans.values_mut().find(|job| {
        job.session.as_ref().is_some_and(|(home, active)| home == base && active == generation)
    });
    control(job, cancel)
}
pub fn scan_status(home: &Path) -> Value {
    control(SCANS.lock().unwrap().get_mut(home), false)
}
pub(super) fn folder(home: &Path, index: usize, total: usize) {
    if let Some(job) = SCANS.lock().unwrap().get_mut(home) {
        job.status["folder"] = json!(index);
        job.status["folders"] = json!(total);
    }
}
pub fn progress(home: &Path, path: &str, visited: usize, detected: usize) {
    if let Some(job) = SCANS.lock().unwrap().get_mut(home) {
        if job.status["root"].as_str() != Some(path) {
            job.status["root"] = json!(path);
        }
        job.status["visited"] = json!(visited);
        job.status["detected"] = json!(detected);
    }
}
pub fn cancel_scan(home: &Path) -> Value {
    control(SCANS.lock().unwrap().get_mut(home), true)
}
pub fn cancelled(home: &Path) -> bool {
    SCANS
        .lock()
        .unwrap()
        .get(home)
        .is_some_and(|job| job.status["cancelled"] == true)
}
mod list_fields;

use serde::Deserialize;
#[derive(Deserialize)]
struct SummaryInput {
    id: String,
    media: String,
    title: String,
    #[serde(rename = "detectedTitle")]
    detected_title: String,
    #[serde(rename = "embeddedIn")]
    embedded_in: Option<String>,
    version: Option<String>,
    available: bool,
    launcher: Option<String>,
    path: String,
    #[serde(default)]
    candidates: Vec<Value>,
    #[serde(default)]
    conflicts: bool,
    details: Value,
    #[serde(default)]
    sessions: Vec<Value>,
    #[serde(default)]
    seconds: u64,
    #[serde(rename = "lastPlayed")]
    last_played: Option<String>,
}

impl Library {
    pub(super) fn group(&mut self, installation: &str, target: Option<&str>) -> Result<Value> {
        let tx = database::writer(&self.db, "manual_group")?;
        if target.is_none() {
            // An explicit split must survive the next automatic scan.
            tx.execute("INSERT OR IGNORE INTO decision SELECT id,media_id FROM installation WHERE id=?",[installation])?;
        } else {
            tx.execute("DELETE FROM decision WHERE installation=? AND target=?",params![installation,target])?;
        }
        Self::group_installation(&tx, installation, target)?;
        tx.commit()?;
        Ok(json!(true))
    }
    pub(super) fn group_installation(
        tx: &Connection,
        installation: &str,
        target: Option<&str>,
    ) -> Result<()> {
        let current:String=tx.query_row("SELECT media_id FROM installation WHERE id=? AND id NOT IN (SELECT installation FROM embedded_copy)",[installation],|r|r.get(0))?;
        let next = if let Some(target) = target {
            if current == target {
                return Ok(());
            }
            tx.execute(
                "INSERT INTO grouping(installation,prior_media) VALUES(?,?)",
                params![installation, current],
            )?;
            tx.execute("INSERT OR IGNORE INTO active_installation SELECT media_id,id FROM installation
                WHERE media_id=? AND id NOT IN (SELECT installation FROM embedded_copy)
                  AND (SELECT count(*) FROM installation WHERE media_id=? AND id NOT IN (SELECT installation FROM embedded_copy))=1", params![target,target])?;
            target.to_owned()
        } else {
            let prior=tx.query_row("SELECT rowid,prior_media FROM grouping WHERE installation=? ORDER BY rowid DESC LIMIT 1",[installation],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?))).optional()?;
            if let Some((row, media)) = prior {
                tx.execute("DELETE FROM grouping WHERE rowid=?", [row])?;
                media
            } else {
                tx.query_row(
                    "SELECT media FROM discovery_origin WHERE installation=? AND media!=?",
                    params![installation, current],
                    |r| r.get(0),
                )
                .context("No prior grouping to undo")?
            }
        };
        tx.execute(
            "UPDATE installation SET media_id=? WHERE id=?",
            params![next, installation],
        )?;
        tx.execute(
            "DELETE FROM active_installation WHERE installation=?",
            [installation],
        )?;
        Ok(())
    }
    pub(super) fn set_active(&self, installation: &str) -> Result<Value> {
        // A protected local history may keep its own media ID under the same
        // account page. Only the user's explicit choice supersedes a previous
        // primary across those IDs. Replacement already owns a transaction.
        let own_tx = self
            .db
            .is_autocommit()
            .then(|| database::writer(&self.db, "active_copy"))
            .transpose()?;
        ensure!(self.db.execute("INSERT INTO active_installation SELECT media_id,id FROM installation WHERE id=? AND available=1
            AND id NOT IN (SELECT installation FROM embedded_copy UNION SELECT installation FROM removed_installation)
            ON CONFLICT(media) DO UPDATE SET installation=excluded.installation",[installation])?==1,"Choose an available installation");
        if self.scoped {
            self.db.execute("DELETE FROM active_installation WHERE installation!=?1 AND media IN (
                SELECT sibling.media FROM installation i JOIN desktop_account_media chosen ON chosen.media=i.media_id
                JOIN desktop_account_media sibling ON sibling.entity=chosen.entity WHERE i.id=?1)",[installation])?;
        }
        if let Some(tx) = own_tx {
            tx.commit()?;
        }
        Ok(json!(true))
    }
    pub(super) fn local_replacement(
        &self,
        target: &str,
        preview: bool,
        expected: Option<&Value>,
    ) -> Result<Value> {
        if !preview {
            self.reconcile_observers()?;
        }
        let view = self.db.unchecked_transaction()?;
        let (media,path):(String,String)=view.query_row("SELECT media_id,path FROM installation WHERE id=? AND available=1 AND id NOT IN (SELECT installation FROM embedded_copy)",[target],|r|Ok((r.get(0)?,r.get(1)?)))?;
        let activation = (!preview)
            .then(|| self.prepare_activation(&media))
            .transpose()?;
        let library = self.read_library(false, Some(std::slice::from_ref(&media)))?;
        view.commit()?;
        let active = library["media"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|m| m["id"] == media)
            .and_then(|m| m["active"].as_str())
            .context("Media installation unavailable")?;
        ensure!(active != target, "Installation already active");
        let previous = library["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|i| i["id"] == active)
            .context("Active installation unavailable")?;
        let detected = engines::detect(&directory(Path::new(&path))?, self.external.as_deref())?
            .context("Replacement is no longer detected")?;
        ensure!(
            previous["details"]["engine"].as_str().unwrap_or("Ren'Py") == "Ren'Py" && detected.engine == "Ren'Py",
            "Save compatibility is unknown. Keep these installations separate and choose a launcher manually."
        );
        let target_saves = detected.saves.clone();
        let plan = json!({"from":previous["path"],"to":path,"version":detected.version,"currentSaves":previous["saves"],"proposedSaves":target_saves,"coverage":detected.coverage});
        let Some(activation) = activation else {
            return Ok(plan);
        };
        ensure!(
            expected.is_none_or(|expected| expected == &plan),
            "The replacement changed. Preview the paths and saves again."
        );
        let backup = self.protect(active)?;
        let tx = activation.begin()?;
        self.register_operation_backup(active, &backup)?;
        self.set_active(target)?;
        tx.commit()?;
        let mut plan = plan;
        plan["retention"] = self.rotate_preoperation(&backup);
        Ok(plan)
    }
    pub(super) fn organize(
        &mut self,
        media: &str,
        aliases: Vec<String>,
        tags: Vec<String>,
        collection: String,
        category: String,
        rating: Option<f64>,
        preserve_rating: bool,
    ) -> Result<Value> {
        ensure!(
            aliases.len() <= 40
                && tags.len() <= 40
                && aliases.iter().chain(&tags).all(|s| s.len() <= 100)
                && collection.len() <= 100
                && category.len() <= 100,
            "Organization fields exceed limits"
        );
        let tx = database::writer(&self.db, "organize")?;
        tx.execute(
            "INSERT OR REPLACE INTO media_details VALUES(?,?,?,?,?)",
            params![
                media,
                json!(aliases).to_string(),
                json!(tags).to_string(),
                collection,
                category
            ],
        )?;
        if !preserve_rating {
            Self::write_rating(&tx, media, rating)?;
        }
        tx.commit()?;
        Ok(json!(true))
    }
    pub(super) fn write_rating(db: &Connection, media: &str, rating: Option<f64>) -> Result<()> {
        ensure!(
            rating.is_none_or(|n| (0.0..=10.0).contains(&n)),
            "Rating must be from 0 to 10"
        );
        db.execute("INSERT INTO personal(media_id,rating) VALUES(?,?) ON CONFLICT(media_id) DO UPDATE SET rating=excluded.rating",params![media,rating])?;
        Ok(())
    }
    pub(super) fn summarize(&self, entries: &[Value], selected: Option<&str>, brief: bool) -> Result<Vec<Value>> {
        let mut fields = list_fields::load(&self.db, selected, brief)?;
        let entries = entries
            .iter()
            .cloned()
            .map(serde_json::from_value)
            .collect::<serde_json::Result<Vec<SummaryInput>>>()?;
        let mut grouped = BTreeMap::<&str, Vec<&SummaryInput>>::new();
        let mut embedded = HashMap::<&str, Vec<&SummaryInput>>::new();
        for e in &entries {
            if let Some(package) = &e.embedded_in {
                embedded.entry(package).or_default().push(e);
            } else {
                grouped.entry(&e.media).or_default().push(e);
            }
        }
        let roots = self.roots_info()?;
        let mut results = vec![];
        for (media, installs) in grouped {
            let facts = fields.remove(media).context("Missing library entry")?;
            let explicit = &facts.primary;
            let inbox = |e: &SummaryInput| {
                roots.iter().any(|r| {
                    matches!(r["role"].as_str(), Some("inbox" | "archive" | "downloads"))
                        && r["path"]
                            .as_str()
                            .is_some_and(|p| Path::new(&e.path).starts_with(p))
                })
            };
            let primary = explicit.as_deref()
                .and_then(|id| installs.iter().find(|e| e.id == id).copied());
            let primary_missing = primary.is_some_and(|e| !e.available);
            let active = primary
                .or_else(|| {
                    installs
                        .iter()
                        .find(|e| e.available && e.launcher.is_some() && !inbox(e))
                        .copied()
                })
                .or_else(|| installs.iter().find(|e| e.available && !inbox(e)).copied())
                .or_else(|| installs.iter().find(|e| e.available).copied())
                .unwrap_or(installs[0]);
            let available: Vec<_> = installs.iter().copied().filter(|e| e.available).collect();
            let comparable = |a: &SummaryInput, b: &SummaryInput| {
                if a.details["engine"].as_str().unwrap_or("Ren'Py")
                    != b.details["engine"].as_str().unwrap_or("Ren'Py")
                {
                    return None;
                }
                if !metadata::trusted_version(&a.details) || !metadata::trusted_version(&b.details)
                {
                    return None;
                }
                if a.id != b.id && !updates::same_playable_part(
                    [&a.detected_title, &a.path, a.version.as_deref()?, a.launcher.as_deref()?],
                    [&b.detected_title, &b.path, b.version.as_deref()?, b.launcher.as_deref()?],
                ) {
                    return None;
                }
                metadata::compare(a.version.as_deref()?, b.version.as_deref()?)
            };
            let newest = if available.len() == 1 {
                available.first().copied()
            } else {
                available
                    .iter()
                    .find(|a| {
                        a.version.is_some()
                            && available
                                .iter()
                                .all(|b| comparable(a, b).is_some_and(|ord| !ord.is_lt()))
                    })
                    .copied()
            };
            let update = newest.filter(|n| {
                active.available && n.id != active.id && comparable(n, active).is_some_and(|ord| ord.is_gt())
            });
            let mut review = vec![];
            if installs.iter().any(|i| i.version.is_none()) {
                review.push("Unknown version")
            }
            if installs.iter().any(|i| i.conflicts || !i.candidates.is_empty()) {
                review.push("Conflicting identity")
            }
            if (available.len() > 1 && primary.is_none()) || (primary_missing && !available.is_empty()) {
                review.push("Choose a primary installation")
            }
            if installs.iter().any(|i| {
                i.details["coverage"]
                    .as_str()
                    .is_none_or(|c| c.contains("unresolved") || c.starts_with("Scan"))
            }) {
                review.push("Unresolved saves")
            }
            if installs.iter().any(|i| i.available && i.launcher.is_none()) {
                review.push("Missing launcher")
            }
            if installs.iter().any(|i| !i.available) {
                review.push("Unavailable installation")
            }
            let all: Vec<_> = installs
                .iter()
                .copied()
                .chain(
                    installs
                        .iter()
                        .flat_map(|e| embedded.get(e.id.as_str()).into_iter().flatten().copied()),
                )
                .collect();
            let sessions = all.iter().flat_map(|i| i.sessions.iter());
            let seconds = all.iter().map(|i| i.seconds).sum::<u64>()
                + sessions.clone().filter_map(|v| v["seconds"].as_u64()).sum::<u64>();
            let last = sessions.filter_map(|v| v["started"].as_str())
                .chain(all.iter().filter_map(|i| i.last_played.as_deref())).max();
            results.push(facts.finish(json!({
                "id":media,"title":active.title,"active":active.id,"engine":active.details["engine"].as_str().unwrap_or("Ren'Py"),"version":active.version,"trustedInstalledVersion":metadata::trusted_version(&active.details),
                "primaryChosen":primary.is_some() && !primary_missing, "primaryMissing":primary_missing,
                "newest":newest.map(|i|&i.id),"update":update.map(|i|&i.id),
                "installed":!available.is_empty(),"installations":installs.iter().map(|i|&i.id).collect::<Vec<_>>(),
                "embedded":all.iter().filter(|i|i.embedded_in.is_some()).map(|i|&i.id).collect::<Vec<_>>(),
                "review":review,"seconds":seconds,"lastPlayed":last,"aliases":installs.iter().map(|i|&i.detected_title).collect::<Vec<_>>()
            })));
        }
        let mut history=self.db.prepare("SELECT m.id,m.title FROM media m
            WHERE m.id IN (SELECT media FROM historical_save UNION SELECT media FROM progress_record
              UNION SELECT media FROM catalog_cache UNION SELECT media FROM desktop_account_media)
            AND NOT EXISTS(SELECT 1 FROM installation i WHERE i.media_id=m.id)
            AND (?1 IS NULL OR m.id IN (SELECT value FROM json_each(?1)))")?;
        for row in history.query_map([selected], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
            let (id, title) = row?;
            let facts = fields.remove(&id).context("Missing saved entry")?;
            results.push(facts.finish(json!({"id":id,"title":title,"active":"","version":null,
                "newest":null,"update":null,"installed":false,"installations":[],"embedded":[],
                "review":["Save-only history"],"seconds":0,"lastPlayed":null,"aliases":[]})));
        }
        Ok(results)
    }
    pub(super) fn roots_info(&self) -> Result<Vec<Value>> {
        let rows=self.strings("SELECT json_object('path',r.path,'name',coalesce(s.name,''),'role',s.role,'state',coalesce(scan.state,'unscanned'),'scanned',scan.scanned) FROM root r LEFT JOIN root_settings s USING(path) LEFT JOIN scan_state scan USING(path) ORDER BY r.path",[])?;
        rows.iter()
            .map(|s| {
                let mut row: Value = serde_json::from_str(s)?;
                if row["role"].is_null() {
                    let role = row["path"]
                        .as_str()
                        .and_then(|p| Path::new(p).file_name())
                        .and_then(|v| v.to_str())
                        .map(|v| match v.to_ascii_lowercase().as_str() {
                            "unsorted" | "potential updates" => "inbox",
                            "downloads" => "downloads",
                            _ => "library",
                        })
                        .unwrap_or("library");
                    row["role"] = json!(role);
                }
                Ok(row)
            })
            .collect()
    }
    pub(super) fn root_settings(&self, path: &Path, name: &str, role: &str) -> Result<Value> {
        ensure!(
            name.len() <= 100
                && matches!(
                    role,
                    "library" | "inbox" | "archive" | "downloads" | "backup"
                ),
            "Invalid directory settings"
        );
        let tx = database::writer(&self.db, "root_settings")?;
        tx.execute(
            "INSERT OR REPLACE INTO root_settings VALUES(?,?,?)",
            params![path_text(path)?, name, role],
        )?;
        tx.commit()?;
        Ok(json!(true))
    }
    pub(super) fn set_excluded(&self, path: &Path, excluded: bool) -> Result<Value> {
        // Resolve only additions. A missing folder can still be removed
        // from the exclusions list without touching the drive.
        let resolved = excluded.then(|| directory(path)).transpose()?;
        let path = resolved.as_deref().unwrap_or(path);
        let tx = database::writer(&self.db, "root_settings")?;
        if excluded {
            ensure!(
                self.strings("SELECT path FROM root", [])?
                    .iter()
                    .any(|r| path != Path::new(r) && path.starts_with(r)),
                "Choose a subdirectory of a library root"
            );
            tx.execute(
                "INSERT OR IGNORE INTO excluded_path VALUES(?)",
                [path_text(path)?],
            )?;
        } else {
            tx.execute("DELETE FROM excluded_path WHERE path=?", [path_text(path)?])?;
        }
        tx.commit()?;
        Ok(json!(true))
    }
    pub(super) fn discover(&self, path: Option<&Path>) -> Result<Value> {
        let default;
        let chosen = match path {
            Some(p) => p,
            None => {
                default = dirs::download_dir().context("No Downloads directory")?;
                &default
            }
        };
        let base = directory(chosen)?;
        let roots = self.strings("SELECT path FROM root", [])?;
        let excluded = self.strings("SELECT path FROM excluded_path", [])?;
        let mut groups = BTreeMap::<PathBuf, usize>::new();
        let mut entries = vec![];
        let mut walker = WalkDir::new(&base)
            .max_depth(6)
            .follow_root_links(false)
            .into_iter();
        let mut visited = 0;
        while let Some(item) = walker.next() {
            visited += 1;
            if visited > 10_000 || entries.len() >= 1_000 {
                break;
            }
            let Ok(item) = item else { continue };
            if !item.file_type().is_dir() {
                continue;
            }
            let p = item.path();
            if ordinary(p).is_err() || roots.iter().chain(&excluded).any(|r| p.starts_with(r)) {
                walker.skip_current_dir();
                continue;
            }
            let Ok(Some(d)) = engines::detect(p, self.external.as_deref()) else {
                continue;
            };
            if renpy::embedded_parent(p, &d).is_some() {
                walker.skip_current_dir();
                continue;
            }
            *groups
                .entry(p.parent().unwrap_or(p).to_owned())
                .or_default() += 1;
            entries.push(json!({"title":d.title,"version":d.version,"path":p,"engine":d.engine}));
        }
        let recommendations = groups
            .into_iter()
            .filter(|(_, n)| *n >= 2)
            .map(|(p, n)| json!({"path":p,"count":n}))
            .collect::<Vec<_>>();
        Ok(
            json!({"entries":entries,"recommendations":recommendations,"bounded":visited>10_000 || entries.len()>=1_000}),
        )
    }
    pub(super) fn discover_everything(&self, helper: Option<&Path>, path: &Path) -> Result<Value> {
        let base = directory(path)?;
        ensure!(
            base.parent().is_some(),
            "Choose a library folder inside the volume for indexing"
        );
        let default = self.home.join("tools/es.exe");
        let helper = helper.unwrap_or(&default);
        let status = crate::everything::status(helper);
        let fallback = |reason: &str| -> Result<Value> {
            let mut result = self.discover(Some(&base))?;
            result["method"] = json!("native");
            result["everything"] = status.clone();
            result["fallbackReason"] = json!(reason);
            Ok(result)
        };
        if status["ipc"] != "ready" {
            return fallback(
                status["reason"]
                    .as_str()
                    .unwrap_or("Everything is unavailable"),
            );
        }
        let roots = self.strings("SELECT path FROM root", [])?;
        let excluded = self.strings("SELECT path FROM excluded_path", [])?;
        let (found, mut bounded) = match crate::everything::search(helper, &base) {
            Ok(found) => found,
            Err(error) => return fallback(&error.to_string()),
        };
        let mut entries = vec![];
        let mut groups = BTreeMap::<PathBuf, usize>::new();
        let mut seen = std::collections::HashSet::new();
        for p in found {
            let Ok(p) = directory(&p) else { continue };
            if !p
                .strip_prefix(&base)
                .is_ok_and(|relative| relative.components().count() <= 6)
                || roots.iter().chain(&excluded).any(|r| p.starts_with(r))
                || !seen.insert(p.clone())
            {
                continue;
            }
            let Ok(Some(d)) = renpy::detect(&p, self.external.as_deref()) else {
                continue;
            };
            if renpy::embedded_parent(&p, &d).is_some() {
                continue;
            }
            *groups
                .entry(p.parent().unwrap_or(&p).to_owned())
                .or_default() += 1;
            entries.push(json!({"title":d.title,"version":d.version,"path":p}));
            if entries.len() == 1000 {
                bounded = true;
                break;
            }
        }
        if entries.is_empty() {
            return fallback("Everything returned no verifiable candidates in this scope");
        }
        let recommendations = groups
            .into_iter()
            .filter(|(_, n)| *n >= 2)
            .map(|(p, n)| json!({"path":p,"count":n}))
            .collect::<Vec<_>>();
        Ok(
            json!({"entries":entries,"recommendations":recommendations,"bounded":bounded,"method":"everything","everything":status}),
        )
    }
    pub(super) fn history_saves(&self) -> Result<Value> {
        if self.scoped {
            return Ok(json!([]));
        }
        let known = self.strings(
            "SELECT path FROM save_location UNION SELECT path FROM manual_save",
            [],
        )?;
        let mut paths = vec![
            self.external.clone(),
            std::env::var_os("RENPY_PATH_TO_SAVES").map(PathBuf::from),
        ];
        for root in self.strings(
            "SELECT path FROM root UNION SELECT path FROM installation WHERE available=1",
            [],
        )? {
            if let Some(portable) = Path::new(&root)
                .ancestors()
                .map(|p| p.join("Ren'Py Data"))
                .find(|p| p.is_dir())
            {
                if !paths.contains(&Some(portable.clone())) {
                    paths.push(Some(portable));
                }
            }
        }
        let mut discovered = BTreeMap::new();
        for base in paths.into_iter().flatten().filter(|p| p.is_absolute()) {
            let Ok(base) = directory(&base) else { continue };
            let Ok(entries) = fs::read_dir(base) else {
                continue;
            };
            for entry in entries.flatten() {
                let Ok(path) = directory(&entry.path()) else {
                    continue;
                };
                let p = path_text(&path)?;
                if known.iter().any(|k| k == p) {
                    continue;
                }
                let files = play_evidence::inspect(&path, true);
                let persistent = files.persistent;
                let slot = files.slots > 0 || files.opaque_slot;
                if !persistent && !slot {
                    continue;
                }
                let namespace = path.file_name().unwrap_or_default().to_string_lossy();
                let evidence = json!({"versions":[],"persistent":persistent,"slot":slot,"recognizedSlots":files.slots,"incomplete":files.incomplete});
                let media: Option<String> = self
                    .db
                    .query_row("SELECT media FROM historical_save WHERE path=?", [p], |r| {
                        r.get(0)
                    })
                    .optional()?
                    .flatten();
                discovered.insert(
                    p.to_owned(),
                    json!({"path":p,"namespace":namespace,"media":media,"evidence":evidence}),
                );
            }
        }
        Ok(json!(discovered.into_values().collect::<Vec<_>>()))
    }
    pub(super) fn keep_history(&mut self, path: &Path, title: &str) -> Result<Value> {
        ensure!(
            !title.trim().is_empty() && title.len() <= 255,
            "Choose a title of 1 to 255 bytes"
        );
        let media = id();
        self.assign_history(path, &media, Some(title))?;
        Ok(json!({"media":media}))
    }
    pub(super) fn attach_history(&self, path: &Path, media: &str) -> Result<Value> {
        self.assign_history(path, media, None)?;
        Ok(json!(true))
    }
    fn assign_history(&self, path: &Path, media: &str, new_title: Option<&str>) -> Result<()> {
        let path = directory(path)?;
        let candidate = self
            .history_saves()?
            .as_array()
            .into_iter()
            .flatten()
            .find(|x| x["path"] == json!(path))
            .cloned()
            .context("Choose an observed save directory")?;
        let key = path_text(&path)?;
        let evidence = candidate["evidence"].to_string();
        // Discovery can overlap a scan or another assignment. Only a still
        // unclaimed directory may acquire a new owner. A repeat is harmless.
        let tx = database::writer(&self.db, "save_mapping")?;
        let claimed: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM save_location WHERE path=?1
                UNION ALL SELECT 1 FROM manual_save WHERE path=?1
                UNION ALL SELECT 1 FROM historical_save WHERE path=?1 AND media<>?2)",
            params![key, media],
            |r| r.get(0),
        )?;
        ensure!(!claimed, "This save folder already belongs to a game. Refresh the save inventory.");
        if let Some(title) = new_title {
            tx.execute("INSERT INTO media VALUES(?,?)", params![media, title])?;
        }
        tx.execute(
            "INSERT INTO historical_save VALUES(?,?,?,?) ON CONFLICT(path) DO UPDATE SET
             namespace=excluded.namespace,media=excluded.media,evidence=excluded.evidence
             WHERE historical_save.media IS NULL",
            params![key, candidate["namespace"].as_str(), media, evidence],
        )?;
        tx.commit()
    }
    pub(super) fn measure_storage(&self, path: &Path) -> Result<Value> {
        let root = path_text(path)?;
        ensure!(
            self.strings("SELECT path FROM root WHERE path=?", [root])?
                .len()
                == 1,
            "Choose a registered directory"
        );
        directory(path)?;
        let installed = self.strings(
            "SELECT path FROM installation WHERE root=? AND available=1",
            [root],
        )?;
        let retained = self
            .strings("SELECT path FROM retained", [])?
            .into_iter()
            .filter(|p| Path::new(p).starts_with(path));
        let mut measured = std::collections::HashSet::new();
        let mut size = 0u64;
        let mut reclaimable = 0u64;
        let mut partial = false;
        for (base, inactive) in installed
            .into_iter()
            .map(|p| (p, false))
            .chain(retained.map(|p| (p, true)))
        {
            if directory(Path::new(&base)).is_err() {
                partial = true;
                continue;
            }
            let mut walk = WalkDir::new(base).follow_root_links(false).into_iter();
            while let Some(e) = walk.next() {
                let Ok(e) = e else {
                    partial = true;
                    continue;
                };
                if ordinary(e.path()).is_err() {
                    walk.skip_current_dir();
                    continue;
                }
                if e.file_type().is_file() && measured.insert(e.path().to_owned()) {
                    match e.metadata() {
                        Ok(m) => {
                            if inactive {
                                reclaimable = reclaimable.saturating_add(m.len())
                            } else {
                                size = size.saturating_add(m.len())
                            }
                        }
                        Err(_) => partial = true,
                    }
                }
            }
        }
        let tx = database::writer(&self.db, "storage_measure")?;
        tx.execute("INSERT OR REPLACE INTO storage_measure(path,bytes,reclaimable,partial) VALUES(?,?,?,?)",params![root,size,reclaimable,partial])?;
        tx.commit()?;
        Ok(json!({"bytes":size,"retainedBytes":reclaimable,"partial":partial}))
    }
    pub(super) fn volume(path: &Path) -> (String, String) {
        #[cfg(windows)]
        {
            use std::os::windows::ffi::{OsStrExt, OsStringExt};
            use windows_sys::Win32::Storage::FileSystem::{
                GetVolumeNameForVolumeMountPointW, GetVolumePathNameW,
            };
            let input = dunce::simplified(path)
                .as_os_str()
                .encode_wide()
                .chain([0])
                .collect::<Vec<_>>();
            let mut mount = [0u16; 32768];
            let mut guid = [0u16; 128];
            // Both APIs write NUL-terminated paths into owned buffers.
            if unsafe { GetVolumePathNameW(input.as_ptr(), mount.as_mut_ptr(), mount.len() as u32) }
                != 0
            {
                let decode = |value: &[u16]| {
                    std::ffi::OsString::from_wide(
                        &value[..value.iter().position(|x| *x == 0).unwrap_or(value.len())],
                    )
                    .to_string_lossy()
                    .into_owned()
                };
                let label = decode(&mount);
                let key = if unsafe {
                    GetVolumeNameForVolumeMountPointW(
                        mount.as_ptr(),
                        guid.as_mut_ptr(),
                        guid.len() as u32,
                    )
                } != 0
                {
                    decode(&guid)
                } else {
                    label.clone()
                };
                return (key, label);
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if let Ok(metadata) = fs::metadata(path) {
                let device = metadata.dev();
                let mount = path
                    .ancestors()
                    .take_while(|p| fs::metadata(p).is_ok_and(|m| m.dev() == device))
                    .last()
                    .unwrap_or(path);
                return (device.to_string(), mount.to_string_lossy().into_owned());
            }
        }
        let name = path
            .components()
            .next()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_string_lossy().into_owned());
        (name.clone(), name)
    }
    pub(super) fn storage(&self) -> Result<Value> {
        let rows = self.roots_info()?;
        let pending = self.strings("SELECT root FROM managed WHERE status='ready'", [])?;
        let mut volumes = BTreeMap::<String, Value>::new();
        let mut folders = vec![];
        for mut row in rows {
            let path_string = row["path"].as_str().context("Missing root")?.to_owned();
            let root = path_string.as_str();
            let path = Path::new(root);
            let (key, name) = Self::volume(path);
            let available = directory(path).is_ok();
            row["available"] = json!(available);
            row["moveDestination"] =
                json!(available && row["role"] != "backup" && !self.inside_installation(path)?);
            row["freeOnVolume"] = json!(if available {
                fs2::available_space(path).ok()
            } else {
                None
            });
            let volume = volumes
                .entry(key)
                .or_insert_with(|| json!({"label":name,"capacity":null,"free":null}));
            if available && volume["free"].is_null() {
                volume["capacity"] = json!(fs2::total_space(path).ok());
                volume["free"] = row["freeOnVolume"].clone();
            }
            row["volume"] = volume["label"].clone();
            row["installed"] = json!(self
                .strings(
                    "SELECT id FROM installation WHERE root=? AND available=1 AND id NOT IN (SELECT installation FROM embedded_copy) AND id NOT IN (SELECT installation FROM removed_installation)",
                    [root]
                )?
                .len());
            row["measurement"]=self.objects("SELECT json_object('bytes',bytes,'retainedBytes',reclaimable,'partial',partial,'measured',measured) FROM storage_measure WHERE path=?",root)?.pop().unwrap_or(Value::Null);
            row["pending"] = json!(pending.iter().filter(|p| *p == root).count());
            row["quarantineBytes"]=json!(self.db.query_row("SELECT coalesce(sum(bytes),0) FROM removal WHERE root=? AND state IN ('quarantined','purge interrupted','purging')",[root],|r|r.get::<_,i64>(0))?);

            folders.push(row);
        }
        let backup:i64=self.db.query_row("SELECT coalesce(sum(length.value),0) FROM snapshot,json_each(manifest,'$.files') file JOIN json_each(file.value,'$.bytes') length",[],|r|r.get(0))?;
        Ok(
            json!({"volumes":volumes.into_values().collect::<Vec<_>>(),"directories":folders,"backupBytes":backup,"excluded":self.strings("SELECT path FROM excluded_path ORDER BY path",[])?}),
        )
    }
    pub(super) fn artwork_data(&self, media: &str, with_source: bool, mode: ArtworkMode) -> Result<Value> {
        let chosen: Option<String> = self
            .db
            .query_row("SELECT data FROM artwork WHERE media=?", [media], |r| {
                r.get(0)
            })
            .optional()?;
        let (image, source, refresh) = if let Some(data) = chosen {
            (Some((data, "chosen".to_owned())), "chosen", false)
        } else if mode == ArtworkMode::Package {
            (self.local_artwork(media, false)?.0, "package", false)
        } else if let Some(page) = self.page_artwork(media).unwrap_or_default() {
            (Some(page), "omnilist", false)
        } else if let Some(data) = self.f95_artwork(media)? {
            (Some((data, "F95".to_owned())), "f95", false)
        } else {
            let (image, refresh) = self.local_artwork(media, mode == ArtworkMode::Preview)?;
            (image, "package", refresh)
        };
        let (data, via) = image.unzip();
        Ok(if with_source {
            let mut result = json!({"data":data,"source":data.as_ref().map(|_| source),"via":via});
            if refresh {
                result["refresh"] = json!(true);
            }
            result
        } else {
            json!(data)
        })
    }
    pub(super) fn artwork(&self, media: &str, path: &Path) -> Result<Value> {
        ordinary(path)?;
        let m = fs::metadata(path)?;
        ensure!(
            m.is_file() && m.len() <= 512 * 1024,
            "Choose a PNG, JPEG or WebP image up to 512 KiB"
        );
        self.cache_artwork(media, &fs::read(path)?)
    }
    pub(super) fn cache_artwork(&self, media: &str, bytes: &[u8]) -> Result<Value> {
        use base64::Engine;
        ensure!(bytes.len() <= 512 * 1024, "Artwork exceeds 512 KiB");
        let mime = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            "png"
        } else if bytes.starts_with(b"\xff\xd8\xff") {
            "jpeg"
        } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
            "webp"
        } else {
            bail!("Unsupported image format")
        };
        let data = format!(
            "data:image/{mime};base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        );
        let tx = database::writer(&self.db, "cover")?;
        tx.execute(
            "INSERT OR REPLACE INTO artwork VALUES(?,?)",
            params![media, data],
        )?;
        tx.commit()?;
        Ok(json!(true))
    }
}

#[cfg(test)]
mod edit_tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn fixture() -> Result<(tempfile::TempDir, Library)> {
        let dir = tempfile::tempdir()?;
        let db = Library::open_with_external(dir.path(), None)?;
        db.db.execute_batch(
            "INSERT INTO media VALUES('work','Garden');
             INSERT INTO installation(id,media_id,path,title,available)
             VALUES('first','work','one','Garden',1), ('next','work','two','Garden',1);
             INSERT INTO active_installation VALUES('work','first');",
        )?;
        Ok((dir, db))
    }

    #[test]
    fn local_edits_and_primary_selection_share_the_background_writer_queue() -> Result<()> {
        let (dir, db) = fixture()?;
        db.db.execute_batch(
            "INSERT INTO media VALUES('other','Garden II');
             INSERT INTO session(id,installation,state) VALUES('prior','first','observer lost');",
        )?;
        let requests = [
            Request::SetActive {
                installation: "next".into(),
            },
            Request::RateLocal {
                media: "work".into(),
                rating: Some(8.0),
            },
            Request::Organize {
                media: "work".into(),
                aliases: vec![],
                tags: vec!["fixture".into()],
                collection: String::new(),
                category: "Adventure".into(),
                rating: None,
                preserve_rating: true,
            },
            Request::Progress {
                media: "work".into(),
                state: "in_progress".into(),
                played_version: Some("1.0".into()),
                followed: true,
            },
            Request::GameDraft {
                media: "work".into(),
                creator: "Studio".into(),
                description: String::new(),
            },
            Request::ReviewNote {
                media: "work".into(),
                note: "Check version".into(),
            },
            Request::Dismiss {
                installation: "first".into(),
                media: "other".into(),
            },
            Request::AcknowledgeExit {
                session: "prior".into(),
            },
        ];
        let expected = requests.len() as u64;
        let interactive = requests
            .into_iter()
            .map(|req| -> Result<_> {
                let peer = Library::open_with_external(dir.path(), None)?;
                // An uncoordinated SQLite write would fail immediately under the
                // held reservation. The local queue must work without a busy wait.
                peer.db.busy_timeout(Duration::ZERO)?;
                Ok((peer, req))
            })
            .collect::<Result<Vec<_>>>()?;
        let sync = database::writer(&db.db, "sync_fixture")?;
        let workers = interactive
            .into_iter()
            .map(|(mut peer, req)| std::thread::spawn(move || peer.execute(req)))
            .collect::<Vec<_>>();
        let start = Instant::now();
        let queued = loop {
            let count = database::diagnostics(&db.db)?["queued"].as_u64().unwrap();
            if count == workers.len() as u64
                || workers.iter().any(|job| job.is_finished())
                || start.elapsed() >= Duration::from_secs(2)
            {
                break count;
            }
            std::thread::sleep(Duration::from_millis(5));
        };
        sync.commit()?;
        for worker in workers {
            worker.join().unwrap()?;
        }
        assert_eq!(queued, expected);
        let saved: bool = db.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM active_installation a
             JOIN personal p ON p.media_id=a.media JOIN progress_record r ON r.media=a.media
             JOIN media_details d ON d.media=a.media JOIN game_draft g ON g.media=a.media
             JOIN review_note n ON n.media=a.media WHERE a.installation='next'
             AND p.rating=8 AND r.state='in_progress' AND r.played_version='1.0'
             AND r.followed=1 AND d.category='Adventure'
             AND g.creator='Studio' AND n.note='Check version')
             AND EXISTS(SELECT 1 FROM decision WHERE installation='first' AND target='other')
             AND EXISTS(SELECT 1 FROM session WHERE id='prior' AND state='closed by user; end unobserved')",
            [],
            |r| r.get(0),
        )?;
        assert!(saved);
        Ok(())
    }

    #[test]
    fn replacement_retains_atomic_ownership_of_the_active_copy() -> Result<()> {
        let (_dir, db) = fixture()?;
        let active = || {
            db.strings(
                "SELECT installation FROM active_installation WHERE media='work'",
                [],
            )
        };
        {
            let _replacement = database::writer(&db.db, "replacement_fixture")?;
            db.set_active("next")?;
            assert_eq!(active()?, ["next"]);
        }
        assert_eq!(active()?, ["first"]);
        Ok(())
    }
}
