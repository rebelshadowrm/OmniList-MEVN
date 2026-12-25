//! Bind an explicitly chosen release page and ZIP to one local profile.
//! No filesystem watcher, latest-file guess or provider lookup is involved.
use super::*;
use std::{collections::BTreeSet, io::Read};

fn same_version(a: &str, b: &str) -> bool {
    metadata::compare(a, b) == Some(std::cmp::Ordering::Equal)
}

fn release_names(row: &Value) -> impl Iterator<Item = &str> {
    let interest = &row["accountInterest"];
    let details = &interest["details"];
    [&row["title"], &interest["title"], &details["title"]]
        .into_iter()
        .filter_map(Value::as_str)
        .chain(
            [&row["aliases"], &details["aliases"]]
                .into_iter()
                .flat_map(|list| list.as_array().into_iter().flatten().filter_map(Value::as_str)),
        )
}

fn read_package(source: &Path, thread: &str) -> Result<Value> {
    let (mut archive, staging) = lifecycle::checked_zip(source)?;
    let mut roots = BTreeSet::new();
    let mut scripts = Vec::new();
    let mut launchers = Vec::new();
    for index in 0..archive.len() {
        let item = archive.by_index_raw(index)?;
        if item.is_dir() {
            continue;
        }
        let name = item.name();
        let lower = name.to_ascii_lowercase();
        if lower.ends_with(".exe") {
            launchers.push(name.to_owned());
        }
        for suffix in [
            "game/options.rpy",
            "game/cache/build_info.json",
            "game/about.rpy",
            "game/gui.rpy",
        ] {
            if let Some(prefix) = lower
                .strip_suffix(suffix)
                .filter(|path| path.is_empty() || path.ends_with('/'))
            {
                roots.insert(prefix.to_owned());
                scripts.push((index, suffix));
            }
        }
    }
    ensure!(
        roots.len() == 1,
        "Choose one game with a readable Ren’Py build manifest or options script."
    );
    let root = roots.into_iter().next().unwrap();
    launchers.retain(|name| {
        name.to_ascii_lowercase()
            .strip_prefix(&root)
            .is_some_and(|file| !file.contains('/') && !file.ends_with("-32.exe"))
    });
    ensure!(
        launchers.len() <= 1,
        "Multiple launchers found. Review this package separately."
    );
    let mut titles = BTreeSet::new();
    let mut versions = BTreeSet::new();
    let mut credits = BTreeSet::new();
    let mut config = version_audit::StaticMetadata::default();
    let mut source_link = false;
    let reference = regex::Regex::new(
        r#"(?i)https?://(?:www\.)?f95zone\.(?:com|to)/threads/[^\s"'{}<>/]+/?[^"'\s{}<>]*"#,
    )?;
    for (index, suffix) in scripts {
        let mut data = String::new();
        let mut file = archive.by_index(index)?;
        ensure!(
            file.size() <= 256 * 1024,
            "Oversized package metadata. Review this ZIP separately."
        );
        Read::by_ref(&mut file)
            .take(256 * 1024 + 1)
            .read_to_string(&mut data)?;
        ensure!(
            data.len() as u64 == file.size(),
            "Package metadata length changed"
        );
        let data = data.trim_start_matches('\u{feff}');
        if suffix.ends_with(".json") {
            if let Some((name, version)) = version_audit::build_manifest(data) {
                titles.insert(renpy::manifest_title(&name, &version).to_owned());
                versions.insert(version);
            }
            continue;
        }
        for url in reference.find_iter(data) {
            let (_, embedded) = catalog_resolve::reference_url(url.as_str())
                .context("The package contains an ambiguous thread reference.")?;
            ensure!(
                embedded == thread,
                "The package points to a different F95 thread."
            );
            source_link = true;
        }
        credits.extend(file_identity::credits(&data.replace("\r\n", "\n")));
        let mut delimiter = None;
        for line in data.lines() {
            if version_audit::inside_text(line, &mut delimiter) {
                continue;
            }
            config.observe_save_config(line);
            if let Some(title) = version_audit::declared(line, "define config.name") {
                titles.insert(title);
            }
            if let Some(version) = version_audit::declared(line, "define config.version") {
                versions.insert(version);
            }
        }
    }
    let title = titles
        .first()
        .filter(|name| file_identity::meaningful(name))
        .context("No authored title in this ZIP. Use the standalone ZIP review in Storage.")?;
    let version = versions
        .first()
        .and_then(|v| version_audit::release_label(v))
        .context("The package version is unknown. Review this ZIP separately.")?;
    ensure!(
        titles
            .iter()
            .all(|other| metadata::identity_key(other) == metadata::identity_key(title))
            && versions.iter().all(|other| same_version(other, version))
            && credits.len() <= 1,
        "Conflicting titles, versions or creator credits. Keep this package separate."
    );
    ensure!(
        config.save_directories.len() <= 1 && !config.custom_save,
        "Save namespace is ambiguous. Review this package separately."
    );
    Ok(
        json!({"title":title,"developer":credits.first(),"version":version,
        "namespace":config.save_directories.first(),"namespaceKnown":!config.save_directories.is_empty(),
        "launcher":launchers.first().and_then(|s|s.rsplit('/').next()),
        "bundledThread":source_link,"stagingBytes":staging}),
    )
}

fn check_identity(work: &Value, expected: Option<&str>, package: &Value) -> Result<()> {
    let title = package["title"].as_str().context("Missing game title")?;
    let normalized = metadata::identity_key(title);
    ensure!(
        work["names"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .any(|name| metadata::identity_key(name) == normalized),
        "This package declares a different game title. Check the thread and ZIP before staging."
    );
    ensure!(
        work["sameTitle"] != true || package["bundledThread"] == true,
        "Another F95 thread uses this title. Choose a package that declares the selected thread."
    );
    if let (Some(known), Some(actual)) = (work["developer"].as_str(), package["developer"].as_str())
    {
        ensure!(
            metadata::identity_key(known) == metadata::identity_key(actual),
            "The ZIP credits a different developer."
        );
    }
    if let Some(version) = expected {
        ensure!(
            package["version"]
                .as_str()
                .is_some_and(|v| same_version(v, version)),
            "The ZIP version differs from the expected release. Check the selected mirror."
        );
    }
    Ok(())
}

impl Library {
    fn release_work(&self, thread: &str) -> Result<Value> {
        ensure!(
            f95_discovery::public_thread(thread),
            "Choose a numeric F95 thread."
        );
        let inbox = self.game_inbox()?;
        let row = inbox
            .as_array()
            .into_iter()
            .flatten()
            .find(|row| row["provider"] == "F95" && row["externalId"] == thread);
        let (owner, ambiguous) = Self::browser_owner(&self.db, "F95", thread)?;
        ensure!(
            !ambiguous && (row.is_some() || owner.is_some()),
            "Choose a known game or saved F95 interest."
        );
        let row = row.unwrap_or(&Value::Null);
        ensure!(
            row["identityConflict"] != true && row["cached"] != true,
            "Refresh and review the source identity before downloading."
        );
        let interest = &row["accountInterest"];
        let details = &interest["details"];
        let media = row["accountMedia"]
            .as_str()
            .or(row["exactMedia"].as_str())
            .or(row["media"].as_str())
            .or(owner.as_deref());
        let mut names: BTreeSet<_> = release_names(row).map(str::to_owned).collect();
        if let Some(media) = media {
            for name in self.strings(
                "SELECT title FROM media WHERE id=?1 UNION
                SELECT a.value FROM media_details d, json_each(d.aliases) a WHERE d.media=?1",
                [media],
            )? {
                names.insert(name);
            }
        }
        let title = interest["title"]
            .as_str()
            .or(row["title"].as_str())
            .or_else(|| names.first().map(String::as_str))
            .context("A known game title is required")?;
        let keys: BTreeSet<_> = names.iter().map(|name| metadata::identity_key(name))
            .filter(|key| !key.is_empty()).collect();
        let same_title = inbox
            .as_array()
            .into_iter()
            .flatten()
            .filter(|other| other["provider"] == "F95" && other["externalId"] != thread)
            .any(|other| release_names(other).any(|name| keys.contains(&metadata::identity_key(name))));
        Ok(
            json!({"thread":thread,"localMedia":media,"accountWork":interest["mediaId"],"sameTitle":same_title,
            "interest":interest["id"],"title":title,"names":names,"developer":details["developer"],
            "latest":interest["latestVersion"],"captured":details["version"],
            "url":format!("https://f95zone.to/threads/{thread}/")}),
        )
    }

    pub(super) fn begin_release(&self, thread: &str, expected: Option<&str>) -> Result<Value> {
        let work = self.release_work(thread)?;
        let expected = expected
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| work["latest"].as_str())
            .or_else(|| work["captured"].as_str());
        ensure!(
            expected.is_none_or(|value| version_audit::release_label(value).is_some()),
            "Enter a release version with a number."
        );
        self.db.execute(
            "INSERT OR IGNORE INTO release_download(id,thread,work,expected,state)
            VALUES(?,?,?,?,'pending')",
            params![id(), thread, work.to_string(), expected],
        )?;
        let pending = self.releases(Some(thread))?;
        let record = pending
            .as_array()
            .into_iter()
            .flatten()
            .find(|entry| {
                matches!(
                    entry["state"].as_str(),
                    Some("pending" | "attached" | "staging" | "ready")
                )
            })
            .context("Refresh the pending release list.")?;
        self.validate_work(record)?;
        ensure!(record["expected"].as_str()==expected,
            "Finish or cancel the existing download for this thread before choosing another release.");
        Ok(record.clone())
    }

    pub(super) fn review_downloads(&self, thread: Option<&str>) -> Result<Value> {
        // A process can exit between committing a staged ZIP and saving its
        // pending receipt. Reconcile only while no extractor owns this profile.
        if self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM release_download WHERE state='staging')",
            [],
            |row| row.get::<_, bool>(0),
        )? {
            let _lock = self.removal_lock()?;
            let tx = rusqlite::Transaction::new_unchecked(
                &self.db,
                rusqlite::TransactionBehavior::Immediate,
            )?;
            let pending = self.strings(
                "SELECT operation FROM release_download WHERE state='staging'",
                [],
            )?;
            for operation in pending {
                let state:Option<String>=tx.query_row(
                    "SELECT state FROM zip_install WHERE id=?1 UNION ALL SELECT status FROM managed WHERE id=?1",
                    [&operation],|row|row.get(0)).optional()?;
                match state.as_deref() {
                    Some("ready" | "abandoned") => {
                        tx.execute("UPDATE release_download SET state=? WHERE operation=? AND state='staging'",
                            params![state,operation])?;
                    }
                    Some("staging" | "failed") | None => {
                        // Do not adopt an incomplete extraction or delete any files.
                        tx.execute(
                            "UPDATE zip_install SET state='failed' WHERE id=? AND state='staging'",
                            [&operation],
                        )?;
                        tx.execute(
                            "UPDATE managed SET status='failed' WHERE id=? AND status='staging'",
                            [&operation],
                        )?;
                        tx.execute(
                            "UPDATE release_download SET state='attached',operation=NULL
                            WHERE operation=? AND state='staging'",
                            [&operation],
                        )?;
                    }
                    _ => anyhow::bail!(
                        "Review the installation separately before resuming this release."
                    ),
                }
            }
            tx.commit()?;
        }
        self.releases(thread)
    }

    fn releases(&self, thread: Option<&str>) -> Result<Value> {
        let mut stmt = self.db.prepare("SELECT id,thread,work,expected,opened,state,attachment,operation,installation,local_media
            FROM release_download WHERE (?1 IS NULL OR thread=?1)
            ORDER BY state IN ('pending','attached','staging','ready') DESC,opened DESC,id")?;
        let mut rows = stmt.query([thread])?;
        let mut result = Vec::new();
        while let Some(row) = rows.next()? {
            let work: Value = serde_json::from_str(&row.get::<_, String>(2)?)?;
            let package: Option<Value> = row
                .get::<_, Option<String>>(6)?
                .as_deref()
                .map(serde_json::from_str)
                .transpose()?;
            result.push(json!({"id":row.get::<_,String>(0)?,"externalId":row.get::<_,String>(1)?,
                "work":work,"expected":row.get::<_,Option<String>>(3)?,"opened":row.get::<_,String>(4)?,
                "state":row.get::<_,String>(5)?,"attachment":package,
                "operation":row.get::<_,Option<String>>(7)?,"installation":row.get::<_,Option<String>>(8)?,
                "media":row.get::<_,Option<String>>(9)?}));
        }
        Ok(json!(result))
    }

    pub(super) fn release_files(&self, folder: &Path) -> Result<Value> {
        lifecycle::selected_zip(&folder.join("selection.zip"))?;
        let folder = directory(folder)?;
        ensure!(
            !folder.starts_with(&self.home) && !self.inside_installation(&folder)?,
            "Choose a download directory outside app and game data."
        );
        let mut files = Vec::new();
        let mut limited = false;
        for (index, entry) in fs::read_dir(&folder)?.enumerate() {
            if index >= 10_000 || files.len() >= 300 {
                limited = true;
                break;
            }
            let Ok(entry) = entry else { continue };
            let path = entry.path();
            if lifecycle::selected_zip(&path).is_err() || ordinary(&path).is_err() {
                continue;
            }
            let Ok(info) = entry.metadata() else { continue };
            if info.is_file() {
                files.push(json!({"path":path,"name":entry.file_name().to_string_lossy(),"bytes":info.len()}));
            }
        }
        files.sort_by_key(|file| file["name"].as_str().unwrap_or_default().to_lowercase());
        Ok(json!({"files":files,"limited":limited}))
    }

    fn download(&self, pending: &str) -> Result<Value> {
        let thread: String = self
            .db
            .query_row(
                "SELECT thread FROM release_download WHERE id=?",
                [pending],
                |row| row.get(0),
            )
            .optional()?
            .context("Unknown pending release")?;
        let rows = self.releases(Some(&thread))?;
        rows.as_array()
            .into_iter()
            .flatten()
            .find(|row| row["id"] == pending)
            .cloned()
            .context("This release is no longer pending.")
    }

    fn validate_work(&self, row: &Value) -> Result<()> {
        let current = self.release_work(row["externalId"].as_str().context("Invalid thread")?)?;
        for key in ["interest", "accountWork", "localMedia"] {
            let expected = &row["work"][key];
            ensure!(
                !expected.is_string() || &current[key] == expected,
                "The game association changed. Review the source again."
            );
        }
        ensure!(
            current["sameTitle"] == row["work"]["sameTitle"],
            "The title now has different matching sources. Review the thread again."
        );
        ensure!(
            current["localMedia"] == row["work"]["localMedia"],
            "A different local game now owns this thread. Review its installations."
        );
        Ok(())
    }

    fn inspect_download(
        &self,
        record: &Value,
        source: &Path,
        root: &Path,
        installation: Option<&str>,
    ) -> Result<Value> {
        self.validate_work(record)?;
        let thread = record["externalId"]
            .as_str()
            .context("Missing F95 thread")?;
        let work = &record["work"];
        let known_media = work["localMedia"].as_str();
        let mut target = None;
        if let Some(installation) = installation {
            let (media, root): (String, String) = self
                .db
                .query_row(
                    "SELECT media_id,root FROM installation i
                WHERE id=? AND available=1 AND id NOT IN (SELECT installation FROM embedded_copy)
                AND id NOT IN (SELECT installation FROM removed_installation)",
                    [installation],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?
                .context("Select a currently available copy")?;
            ensure!(
                Some(media.as_str()) == known_media,
                "The selected copy belongs to a different work."
            );
            target = Some(root);
        }
        // Normal first-install validation also keeps archives away from app
        // data, save locations, managed copies and backup storage.
        let preview = self.preview_zip(source, root)?;
        let source = Path::new(preview["source"].as_str().context("Missing file")?);
        let root = Path::new(preview["root"].as_str().context("Missing destination")?);
        let mut package = read_package(source, thread)?;
        check_identity(work, record["expected"].as_str(), &package)?;
        let mut activation = Value::Null;
        if let Some(installation) = installation {
            let path = self.active(installation)?;
            let current = renpy::detect(&path, self.external.as_deref())?
                .context("Current copy unavailable")?;
            ensure!(
                metadata::identity_key(&current.title)
                    == metadata::identity_key(package["title"].as_str().unwrap()),
                "The package title differs from the selected installation."
            );
            ensure!(package["namespaceKnown"]==true
                && current.namespace.as_deref()==package["namespace"].as_str(),
                "The save namespace changed or cannot be verified. Keep the old copy and review the new package separately.");
            let plan = self.plan(installation, root, Some(source))?;
            ensure!(
                plan["sourceDigest"] == preview["sourceDigest"],
                "The download changed during review."
            );
            activation = json!({"from":path,"version":current.version,"namespace":current.namespace,
                "currentSaves":plan["currentSaves"],"root":target,
                "digest":lifecycle::tree(lifecycle::bundle(&path),None)?});
        }
        package["source"] = preview["source"].clone();
        package["root"] = preview["root"].clone();
        package["sha256"] = preview["sourceDigest"].clone();
        package["sourceBytes"] = preview["sourceBytes"].clone();
        package["firstReceipt"] = preview["reviewDigest"].clone();
        package["installation"] = json!(installation);
        package["update"] = activation;
        package["review"] = json!(cleanup::digest(&(&record["id"], &package))?);
        package["availableBytes"] = preview["availableBytes"].clone();
        package["canStage"] = preview["canStage"].clone();
        Ok(package)
    }

    pub(super) fn attach_download(
        &self,
        pending: &str,
        source: &Path,
        root: &Path,
        installation: Option<&str>,
    ) -> Result<Value> {
        let row = self.download(pending)?;
        ensure!(
            matches!(row["state"].as_str(), Some("pending" | "attached")),
            "A staged or completed release cannot be replaced."
        );
        let package = self.inspect_download(&row, source, root, installation)?;
        let fingerprint = package["sha256"]
            .as_str()
            .context("Missing ZIP fingerprint")?;
        let assigned: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM release_download WHERE id<>? AND fingerprint=?
            AND state NOT IN ('abandoned','failed','rolled_back'))",
            params![pending, fingerprint],
            |r| r.get(0),
        )?;
        ensure!(
            !assigned,
            "This ZIP is already assigned to another release."
        );
        ensure!(
            self.db.execute(
                "UPDATE release_download SET state='attached',attachment=?,fingerprint=?
            WHERE id=? AND state IN ('pending','attached')",
                params![package.to_string(), fingerprint, pending]
            )? == 1,
            "The pending release changed."
        );
        self.download(pending)
    }

    pub(super) fn stage_download(&self, pending: &str, review: &str) -> Result<Value> {
        let _lock = self.removal_lock()?;
        let row = self.download(pending)?;
        ensure!(
            row["state"] == "attached" && row["attachment"]["review"] == review,
            "Review this ZIP before you extract it."
        );
        let package = &row["attachment"];
        let source = Path::new(package["source"].as_str().context("Missing ZIP")?);
        let root = Path::new(package["root"].as_str().context("Missing game folder")?);
        let installation = package["installation"].as_str();
        let fresh = self.inspect_download(&row, source, root, installation)?;
        ensure!(
            fresh["review"] == review,
            "The package, selected game or version changed. Attach the ZIP again."
        );
        let op = id();
        ensure!(
            self.db.execute(
                "UPDATE release_download SET state='staging',operation=?
            WHERE id=? AND state='attached' AND attachment=?",
                params![op, pending, package.to_string()]
            )? == 1,
            "The attachment is no longer current."
        );
        let result = (|| -> Result<Value> {
            if let Some(installation) = installation {
                let plan = self.plan(installation, root, Some(source))?;
                ensure!(
                    plan["sourceDigest"] == package["sha256"],
                    "The ZIP changed after review."
                );
                self.stage_plan_as(installation, plan, package["update"]["root"].as_str(), &op)
            } else {
                self.stage_zip_as(
                    source,
                    root,
                    package["firstReceipt"].as_str().context("Missing review")?,
                    &op,
                )
            }
        })();
        if let Err(error) = result {
            self.db.execute(
                "UPDATE release_download SET state='attached',operation=NULL
                WHERE id=? AND operation=? AND state='staging'",
                params![pending, op],
            )?;
            return Err(error);
        }
        ensure!(
            self.db.execute(
                "UPDATE release_download SET state='ready'
            WHERE id=? AND operation=? AND state='staging'",
                params![pending, op]
            )? == 1,
            "The release review was closed."
        );
        self.download(pending)
    }

    pub(super) fn cancel_download(&self, pending: &str) -> Result<Value> {
        let record = self.download(pending)?;
        if record["state"] == "ready" {
            let operation = record["operation"]
                .as_str()
                .context("Invalid download operation")?;
            if record["attachment"]["installation"].is_string() {
                ensure!(
                    self.db.execute(
                        "UPDATE managed SET status='abandoned'
                    WHERE id=? AND status='ready'",
                        [operation]
                    )? == 1,
                    "This update is no longer staged."
                );
            } else {
                self.abandon_zip(operation)?;
            }
        }
        ensure!(
            self.db.execute(
                "UPDATE release_download SET state='abandoned'
            WHERE id=? AND state IN ('ready','attached','pending','abandoned')",
                [pending]
            )? == 1,
            "This download is already complete or still staging."
        );
        Ok(json!(true))
    }

    pub(super) fn complete_download(
        &self,
        operation: &str,
        installation: &str,
        media: &str,
        d: &renpy::Detection,
        rollback: bool,
    ) -> Result<String> {
        let selected: Option<String> = self
            .db
            .query_row(
                "SELECT id FROM release_download WHERE operation=?",
                [operation],
                |r| r.get(0),
            )
            .optional()?;
        let Some(pending) = selected else {
            return Ok(media.to_owned());
        };
        if rollback {
            self.db.execute(
                "UPDATE release_download SET state='rolled_back' WHERE id=? AND state='active'",
                [pending],
            )?;
            return Ok(media.to_owned());
        }
        let row = self.download(&pending)?;
        ensure!(
            row["state"] == "ready",
            "Release review changed before activation."
        );
        self.validate_work(&row)?;
        let package = &row["attachment"];
        let thread = row["externalId"].as_str().context("Missing F95 thread")?;
        let launcher = d
            .launcher
            .as_ref()
            .and_then(|p| p.file_name())
            .and_then(|s| s.to_str());
        ensure!(
            metadata::identity_key(&d.title)
                == metadata::identity_key(package["title"].as_str().unwrap_or_default())
                && d.version.as_deref().is_some_and(|version| same_version(
                    version,
                    package["version"].as_str().unwrap_or_default()
                ))
                && (!cfg!(windows)
                    || package["launcher"]
                        .as_str()
                        .is_none_or(|s| Some(s) == launcher))
                && (package["namespaceKnown"] != true
                    || d.namespace.as_deref() == package["namespace"].as_str())
                && d.file_identity.conflicting_titles.is_empty(),
            "The extracted package does not match the reviewed release. Keep it separate."
        );
        let target = row["work"]["localMedia"].as_str().unwrap_or(media);
        if let Some(update) = package["installation"].as_str() {
            ensure!(
                installation == update && target == media,
                "This installation belongs to another work."
            );
        } else if target != media {
            self.db.execute(
                "UPDATE installation SET media_id=? WHERE id=? AND media_id=?",
                params![target, installation, media],
            )?;
            self.db.execute(
                "INSERT INTO decision VALUES(?,?)",
                params![installation, target],
            )?;
        }
        let different:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM provider_ref WHERE domain='GAME'
            AND provider='F95' AND ((external_id=?1 AND media_id!=?2) OR (media_id=?2 AND external_id!=?1)))",
            params![thread,target],|r|r.get(0))?;
        ensure!(
            !different,
            "The confirmed F95 thread now has another owner."
        );
        self.db.execute("INSERT INTO provider_ref VALUES ('GAME','F95',?,?)
            ON CONFLICT(domain,provider,external_id) DO UPDATE SET media_id=excluded.media_id WHERE provider_ref.media_id IS NULL",
            params![thread,target])?;
        let mut completed = package.clone();
        completed["detectedLauncher"] = json!(d.launcher);
        completed["detectedNamespace"] = json!(d.namespace);
        completed["detectedVersion"] = json!(d.version);
        ensure!(self.db.execute("UPDATE release_download SET state='active',attachment=?,installation=?,local_media=?
            WHERE id=? AND state='ready'",params![completed.to_string(),installation,target,pending])?==1,
            "The download association changed before activation.");
        Ok(target.to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn package(
        path: &Path,
        title: &str,
        version: &str,
        namespace: &str,
        thread: &str,
    ) -> Result<()> {
        let mut archive = zip::ZipWriter::new(fs::File::create(path)?);
        let options = zip::write::SimpleFileOptions::default();
        archive.start_file("SH/renpy/bootstrap.py", options)?;
        archive.write_all(b"# isolated fixture")?;
        archive.start_file("SH/game/options.rpy", options)?;
        writeln!(archive,"define config.name = \"{title}\"\ndefine config.version = \"{version}\"\ndefine config.save_directory = \"{namespace}\"\n# https://f95zone.to/threads/example.{thread}/")?;
        archive.start_file("SH/SH.exe", options)?;
        archive.write_all(b"inert launcher fixture, never executed")?;
        archive.finish()?;
        Ok(())
    }

    #[test]
    fn another_thread_alias_requires_a_package_source() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let mut lib = Library::open_with_external(&scratch.path().join("data"), None)?;
        lib.import_watched(vec![
            ("99101".into(), "Synthetic Harbor Game".into()),
            ("99104".into(), "A different title".into()),
        ])?;
        assert_eq!(lib.release_work("99101")?["sameTitle"], false);
        lib.db.execute(
            "UPDATE browser_inbox SET aliases='[\"Synthetic Harbor Game\"]' WHERE external_id='99104'", [],
        )?;
        let work = lib.release_work("99101")?;
        assert_eq!(work["sameTitle"], true);
        let mut package = json!({"title":"Synthetic Harbor Game","version":"0.9","bundledThread":false});
        assert!(check_identity(&work,Some("0.9"),&package).is_err());
        package["bundledThread"] = json!(true);
        check_identity(&work,Some("0.9"),&package)
    }

    #[test]
    fn renamed_package_survives_restart_rejects_mismatches_and_preserves_rollback() -> Result<()> {
        let scratch = tempfile::tempdir_in(std::env::temp_dir().canonicalize()?)?;
        let data = scratch.path().join("data");
        let saves = scratch.path().join("saves");
        let root = scratch.path().join("games");
        fs::create_dir(&saves)?;
        fs::create_dir(&root)?;
        let root = directory(&root)?;
        let source = scratch.path().join("mirror-renamed-006.zip");
        let mut lib = Library::open_with_external(&data, Some(saves.clone()))?;
        lib.execute(Request::Register { path: root.clone() })?;
        let title = "Synthetic Harbor Game";
        lib.import_watched(vec![
            ("99101".into(), title.into()),
            ("99104".into(), title.into()),
        ])?;
        let row = lib.begin_release("99101", Some("0.9"))?;
        assert_eq!(lib.begin_release("99101", Some("0.9"))?, row);
        assert!(lib.begin_release("99101", Some("0.10")).is_err());
        assert!(lib.begin_release("99109", None).is_err());
        assert!(row["opened"].is_string());
        assert_eq!(row["work"]["url"], "https://f95zone.to/threads/99101/");
        let id = row["id"].as_str().unwrap();
        for (name, release, thread) in [
            ("Wrong game", "0.9", "99101"),
            (title, "0.8", "99101"),
            (title, "0.9", "99104"),
        ] {
            package(&source, name, release, "HarborSaves", thread)?;
            assert!(lib.attach_download(id, &source, &root, None).is_err());
        }
        assert_eq!(fs::read_dir(&root)?.count(), 0);
        package(&source, title, "0.9", "HarborSaves", "99101")?;
        let attached = lib.attach_download(id, &source, &root, None)?;
        assert_eq!(attached["attachment"]["launcher"], "SH.exe");
        assert_eq!(attached["attachment"]["namespace"], "HarborSaves");
        assert_eq!(attached["attachment"]["sha256"].as_str().unwrap().len(), 64);
        drop(lib);
        let mut lib = Library::open_with_external(&data, Some(saves.clone()))?;
        assert_eq!(lib.download(id)?, attached);
        lib.db.execute("UPDATE release_download SET state='staging',operation='interrupted-before-extraction' WHERE id=?",[id])?;
        {
            let _active = lib.removal_lock()?;
            assert!(lib.review_downloads(Some("99101")).is_err());
        }
        assert_eq!(lib.review_downloads(Some("99101"))?[0], attached);
        let token = attached["attachment"]["review"].as_str().unwrap();
        package(&source, title, "0.9", "DifferentSaves", "99101")?;
        assert!(lib.stage_download(id, token).is_err());
        assert_eq!(fs::read_dir(&root)?.count(), 0);
        package(&source, title, "0.9", "HarborSaves", "99101")?;
        let fresh = lib.attach_download(id, &source, &root, None)?;
        let staged = lib.stage_download(id, fresh["attachment"]["review"].as_str().unwrap())?;
        let operation = staged["operation"].as_str().unwrap();
        lib.db.execute(
            "UPDATE release_download SET state='staging' WHERE id=?",
            [id],
        )?;
        assert_eq!(lib.review_downloads(Some("99101"))?[0]["state"], "ready");
        let review = lib.review_zip(operation)?;
        assert!(lib
            .install_zip(operation, review["reviewDigest"].as_str().unwrap(), false)
            .is_err());
        let installed =
            lib.install_zip(operation, review["reviewDigest"].as_str().unwrap(), true)?;
        let i = installed["installation"].as_str().unwrap();
        let media = installed["media"].as_str().unwrap();
        assert_eq!(lib.f95_media_thread(media)?.as_deref(), Some("99101"));
        assert_eq!(lib.download(id)?["state"], "active");
        let original = lib.active(i)?;
        let slots = original.join("game/saves");
        fs::create_dir_all(&slots)?;
        fs::write(slots.join("persistent"), b"synthetic rollback state")?;
        lib.scan()?;
        let next = lib.begin_release("99101", Some("0.10"))?;
        let next_id = next["id"].as_str().unwrap();
        let update = scratch.path().join("second-mirror.zip");
        package(&update, title, "0.10", "Mismatch", "99101")?;
        assert!(lib
            .attach_download(next_id, &update, &root, Some(i))
            .is_err());
        package(&update, title, "0.10", "HarborSaves", "99101")?;
        let chosen = lib.attach_download(next_id, &update, &root, Some(i))?;
        let update_record =
            lib.stage_download(next_id, chosen["attachment"]["review"].as_str().unwrap())?;
        let op = update_record["operation"].as_str().unwrap();
        let checked = lib.review(op)?;
        assert_eq!(checked["canActivate"], true);
        assert_eq!(checked["saveNamespace"], "HarborSaves");
        assert_eq!(lib.active(i)?, original);
        let accepted = lib.activate_reviewed(op, None, None)?;
        assert_eq!(accepted["backup"]["files"], 1);
        assert_ne!(lib.active(i)?, original);
        assert_eq!(
            lib.download(next_id)?["attachment"]["detectedVersion"],
            "0.10"
        );
        assert_eq!(lib.download(next_id)?["installation"], i);
        assert_eq!(lib.download(next_id)?["media"], media);
        assert!(original.is_dir());
        drop(lib);
        let lib = Library::open_with_external(&data, Some(saves))?;
        lib.switch(op, true)?;
        assert_eq!(lib.active(i)?, original);
        assert_eq!(lib.download(next_id)?["state"], "rolled_back");
        assert_eq!(
            fs::read(slots.join("persistent"))?,
            b"synthetic rollback state"
        );
        assert!(source.is_file() && update.is_file());
        Ok(())
    }
}

#[cfg(all(test, windows))]
mod controlled_save_load;
