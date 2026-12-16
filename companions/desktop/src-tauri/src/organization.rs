use super::*;
use anyhow::bail;
use std::{
    collections::{BTreeMap, HashMap},
    sync::{LazyLock, Mutex},
};

static SCANS: LazyLock<Mutex<HashMap<PathBuf, Value>>> = LazyLock::new(Default::default);
pub struct ScanJob(PathBuf);
impl ScanJob {
    pub fn begin(home: &Path) -> Result<Self> {
        let mut scans = SCANS.lock().unwrap();
        ensure!(!scans.contains_key(home), "A scan is already running");
        scans.insert(
            home.to_owned(),
            json!({"running":true,"visited":0,"detected":0,"cancelled":false}),
        );
        Ok(Self(home.to_owned()))
    }
}
impl Drop for ScanJob {
    fn drop(&mut self) {
        SCANS.lock().unwrap().remove(&self.0);
    }
}
pub fn scan_status(home: &Path) -> Value {
    SCANS
        .lock()
        .unwrap()
        .get(home)
        .cloned()
        .unwrap_or(json!({"running":false}))
}
pub fn progress(home: &Path, path: &str, visited: usize, detected: usize) {
    if let Some(job) = SCANS.lock().unwrap().get_mut(home) {
        job["root"] = json!(path);
        job["visited"] = json!(visited);
        job["detected"] = json!(detected);
    }
}
pub fn cancel_scan(home: &Path) -> Value {
    if let Some(job) = SCANS.lock().unwrap().get_mut(home) {
        job["cancelled"] = json!(true);
    }
    scan_status(home)
}
pub fn cancelled(home: &Path) -> bool {
    scan_status(home)["cancelled"] == true
}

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
    candidates: Vec<Value>,
    details: Value,
    sessions: Vec<Value>,
}

impl Library {
    pub(super) fn group(&mut self, installation: &str, target: Option<&str>) -> Result<Value> {
        let tx = self
            .db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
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
        ensure!(self.db.execute("INSERT INTO active_installation SELECT media_id,id FROM installation WHERE id=? AND available=1 AND id NOT IN (SELECT installation FROM embedded_copy) ON CONFLICT(media) DO UPDATE SET installation=excluded.installation",[installation])?==1,"Choose an available installation");
        Ok(json!(true))
    }
    pub(super) fn local_replacement(
        &self,
        target: &str,
        preview: bool,
        expected: Option<&Value>,
    ) -> Result<Value> {
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let (media,path):(String,String)=tx.query_row("SELECT media_id,path FROM installation WHERE id=? AND available=1 AND id NOT IN (SELECT installation FROM embedded_copy)",[target],|r|Ok((r.get(0)?,r.get(1)?)))?;
        let library = self.library()?;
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
        if preview {
            return Ok(plan);
        }
        ensure!(
            expected.is_none_or(|expected| expected == &plan),
            "The replacement changed. Preview the paths and saves again."
        );
        let open:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM session s JOIN installation i ON i.id=s.installation WHERE i.media_id=? AND s.state IN ('observing','observer lost','launcher ended; game exit unknown'))",[media],|r|r.get(0))?;
        ensure!(!open, "Close or acknowledge outstanding game sessions");
        let backup = self.protect(active)?;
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
        let tx = self.db.transaction()?;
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
    pub(super) fn summarize(&self, entries: &[Value]) -> Result<Vec<Value>> {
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
            let explicit: Option<String> = self
                .db
                .query_row(
                    "SELECT installation FROM active_installation WHERE media=?",
                    [media],
                    |r| r.get(0),
                )
                .optional()?;
            let inbox = |e: &SummaryInput| {
                roots.iter().any(|r| {
                    matches!(r["role"].as_str(), Some("inbox" | "archive" | "downloads"))
                        && r["path"]
                            .as_str()
                            .is_some_and(|p| Path::new(&e.path).starts_with(p))
                })
            };
            let active = explicit
                .as_deref()
                .and_then(|id| installs.iter().find(|e| e.id == id).copied())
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
                n.id != active.id && comparable(n, active).is_some_and(|ord| ord.is_gt())
            });
            let mut review = vec![];
            if installs.iter().any(|i| i.version.is_none()) {
                review.push("Unknown version")
            }
            if installs.iter().any(|i| !i.candidates.is_empty()) {
                review.push("Conflicting identity")
            }
            if installs.len() > 1 {
                review.push("Multiple local installations")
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
            let details=self.objects("SELECT json_object('aliases',json(aliases),'tags',json(tags),'collection',collection,'category',category) FROM media_details WHERE media=?",media)?.pop().unwrap_or(Value::Null);
            let catalog=self.objects("SELECT json_object('metadata',json(metadata),'origin',origin,'entity',entity,'refreshed',refreshed) FROM catalog_cache WHERE media=?",media)?.pop().unwrap_or(Value::Null);
            let releases=self.objects("SELECT json_object('source',provider,'version',version,'stale',stale) FROM published_release WHERE media=? ORDER BY provider,source_id",media)?;
            let providers=self.objects("SELECT json_object('provider',provider,'id',external_id) FROM provider_ref WHERE media_id=? ORDER BY provider,external_id",media)?;
            let art: bool = self.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM artwork WHERE media=?)",
                [media],
                |r| r.get(0),
            )?;
            let rating: Option<f64> = self
                .db
                .query_row(
                    "SELECT rating FROM personal WHERE media_id=?",
                    [media],
                    |r| r.get(0),
                )
                .optional()?
                .flatten();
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
            let seconds = sessions
                .clone()
                .filter_map(|v| v["seconds"].as_u64())
                .sum::<u64>();
            let last = sessions.filter_map(|v| v["started"].as_str()).max();
            let mut item = json!({
                "historical":self.saved_history(media)?,"id":media,"title":active.title,"active":active.id,"engine":active.details["engine"].as_str().unwrap_or("Ren'Py"),"version":active.version,"trustedInstalledVersion":metadata::trusted_version(&active.details),
                "newest":newest.map(|i|&i.id),"update":update.map(|i|&i.id),
                "installed":!available.is_empty(),"installations":installs.iter().map(|i|&i.id).collect::<Vec<_>>(),
                "embedded":all.iter().filter(|i|i.embedded_in.is_some()).map(|i|&i.id).collect::<Vec<_>>(),
                "review":review,"seconds":seconds,"lastPlayed":last,"rating":rating,"details":details,"artwork":art,
                "catalog":catalog,"providers":providers,"published":releases,"aliases":installs.iter().map(|i|&i.detected_title).collect::<Vec<_>>()
            });
            self.decorate_media(media, &mut item)?;
            results.push(item);
        }
        let mut history=self.db.prepare("SELECT m.id,m.title FROM media m WHERE m.id IN (SELECT media FROM historical_save UNION SELECT media FROM progress_record UNION SELECT media FROM catalog_cache UNION SELECT media FROM desktop_account_media) AND NOT EXISTS(SELECT 1 FROM installation i WHERE i.media_id=m.id)")?;
        for row in
            history.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        {
            let (id, title) = row?;
            let mut item = json!({"id":id,"title":title,"active":"","version":null,"newest":null,"update":null,"installed":false,
                "installations":[],"embedded":[],"review":["Save-only history"],"seconds":0,"lastPlayed":null,"rating":null,
                "details":null,"artwork":false,"catalog":null,"providers":[],"published":[],"aliases":[],"historical":self.saved_history(&id)?});
            item["details"]=self.objects("SELECT json_object('aliases',json(aliases),'tags',json(tags),'collection',collection,'category',category) FROM media_details WHERE media=?",&id)?.pop().unwrap_or(Value::Null);
            item["catalog"]=self.objects("SELECT json_object('metadata',json(metadata),'origin',origin,'entity',entity,'refreshed',refreshed) FROM catalog_cache WHERE media=?",&id)?.pop().unwrap_or(Value::Null);
            item["published"]=json!(self.objects("SELECT json_object('source',provider,'version',version,'stale',stale) FROM published_release WHERE media=?",&id)?);
            item["providers"]=json!(self.objects("SELECT json_object('provider',provider,'id',external_id) FROM provider_ref WHERE media_id=?",&id)?);
            item["rating"] = json!(self
                .db
                .query_row("SELECT rating FROM personal WHERE media_id=?", [&id], |r| r
                    .get::<_, Option<f64>>(0))
                .optional()?
                .flatten());
            self.decorate_media(&id, &mut item)?;
            results.push(item);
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
        self.db.execute(
            "INSERT OR REPLACE INTO root_settings VALUES(?,?,?)",
            params![path_text(path)?, name, role],
        )?;
        Ok(json!(true))
    }
    pub(super) fn set_excluded(&self, path: &Path, excluded: bool) -> Result<Value> {
        if excluded {
            let path = directory(path)?;
            ensure!(
                self.strings("SELECT path FROM root", [])?
                    .iter()
                    .any(|r| path != Path::new(r) && path.starts_with(r)),
                "Choose a subdirectory of a library root"
            );
            self.db.execute(
                "INSERT OR IGNORE INTO excluded_path VALUES(?)",
                [path_text(&path)?],
            )?;
        } else {
            self.db
                .execute("DELETE FROM excluded_path WHERE path=?", [path_text(path)?])?;
        }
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
    fn saved_history(&self, media: &str) -> Result<Vec<Value>> {
        self.objects("SELECT json_object('path',path,'namespace',namespace,'evidence',json(evidence)) FROM historical_save WHERE media=?",media)
    }
    pub(super) fn keep_history(&mut self, path: &Path, title: &str) -> Result<Value> {
        ensure!(
            !title.trim().is_empty() && title.len() <= 255,
            "Choose a title of 1 to 255 bytes"
        );
        let path = directory(path)?;
        let candidate = self
            .history_saves()?
            .as_array()
            .into_iter()
            .flatten()
            .find(|x| x["path"] == json!(path))
            .cloned()
            .context("Choose an observed save directory")?;
        let tx = self
            .db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let prior: Option<String> = tx
            .query_row(
                "SELECT media FROM historical_save WHERE path=?",
                [path_text(&path)?],
                |r| r.get(0),
            )
            .optional()?
            .flatten();
        ensure!(
            prior.is_none(),
            "This save location already has a media entry"
        );
        let media = id();
        tx.execute("INSERT INTO media VALUES(?,?)", params![media, title])?;
        tx.execute(
            "INSERT INTO historical_save VALUES(?,?,?,?)",
            params![
                path_text(&path)?,
                candidate["namespace"].as_str(),
                media,
                candidate["evidence"].to_string()
            ],
        )?;
        tx.commit()?;
        Ok(json!({"media":media}))
    }
    pub(super) fn attach_history(&self, path: &Path, media: &str) -> Result<Value> {
        let path = directory(path)?;
        let candidate = self
            .history_saves()?
            .as_array()
            .into_iter()
            .flatten()
            .find(|x| x["path"] == json!(path))
            .cloned()
            .context("Choose an observed save directory")?;
        self.db.execute(
            "INSERT OR REPLACE INTO historical_save VALUES(?,?,?,?)",
            params![
                path_text(&path)?,
                candidate["namespace"].as_str(),
                media,
                candidate["evidence"].to_string()
            ],
        )?;
        Ok(json!(true))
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
        self.db.execute("INSERT OR REPLACE INTO storage_measure(path,bytes,reclaimable,partial) VALUES(?,?,?,?)",params![root,size,reclaimable,partial])?;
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
    pub(super) fn artwork_data(&self, media: &str, with_source: bool) -> Result<Value> {
        let data: Option<String> = self
            .db
            .query_row("SELECT data FROM artwork WHERE media=?", [media], |r| {
                r.get(0)
            })
            .optional()?;
        let (data, source) = if let Some(data) = data {
            (Some(data), "chosen")
        } else if let Some(data) = self.f95_artwork(media)? {
            (Some(data), "f95")
        } else {
            (self.local_artwork(media)?, "package")
        };
        Ok(if with_source {
            json!({"data":data,"source":data.as_ref().map(|_| source)})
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
        self.db.execute(
            "INSERT OR REPLACE INTO artwork VALUES(?,?)",
            params![media, data],
        )?;
        Ok(json!(true))
    }
}
