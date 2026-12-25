//! One-time transfer of local history from a closed Desktop backup.
//! Original files are only read. SQLite opens a temporary copy and we select
//! local records explicitly. The user must register storage again before use.
use super::*;

pub(super) fn local_path(path: &Path) -> bool {
    if !path.is_absolute()
        || path
            .components()
            .any(|v| matches!(v, std::path::Component::ParentDir))
    {
        return false;
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            return false;
        };
        if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)) {
            return false;
        }
    }
    true
}

fn closed(source: &Path) -> Result<()> {
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut name = source.as_os_str().to_owned();
        name.push(suffix);
        ensure!(
            fs::symlink_metadata(Path::new(&name))
                .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound),
            "Choose a closed, consolidated Desktop backup. Do not remove SQLite sidecar files."
        );
    }
    Ok(())
}

fn fresh(db: &Connection) -> Result<()> {
    let populated: bool = db.query_row(
        "SELECT EXISTS(
        SELECT 1 FROM root UNION ALL SELECT 1 FROM installation
        UNION ALL SELECT 1 FROM personal UNION ALL SELECT 1 FROM progress_record
        UNION ALL SELECT 1 FROM provider_ref UNION ALL SELECT 1 FROM historical_save
        UNION ALL SELECT 1 FROM desktop_migration UNION ALL SELECT 1 FROM browser_inbox
        UNION ALL SELECT 1 FROM release_download UNION ALL SELECT 1 FROM desktop_root_sync
        UNION ALL SELECT 1 FROM review_note UNION ALL SELECT 1 FROM game_draft
        UNION ALL SELECT 1 FROM media_details UNION ALL SELECT 1 FROM managed
        UNION ALL SELECT 1 FROM media WHERE id NOT IN (SELECT media FROM desktop_account_media))",
        [],
        |r| r.get(0),
    )?;
    ensure!(
        !populated,
        "This PC profile already has local records. Keep it separate and use the existing library."
    );
    Ok(())
}

fn known_owner(source: &Connection) -> Result<Option<(String, String)>> {
    let mut owners = BTreeSet::new();
    // A single owner or an old unscoped local library can be reviewed. Never
    // pick a person on behalf of the user from a multi-account database.
    for table in [
        "account_cache",
        "companion_change",
        "companion_cursor",
        "companion_coverage",
        "companion_revised_cursor",
        "companion_interest",
        "companion_interest_coverage",
        "companion_claim_coverage",
        "sync_cursor",
        "companion_membership",
        "companion_plan",
        "companion_ack",
        "sync_plan",
        "desktop_write_state",
    ] {
        if !table_exists(source, table)? {
            continue;
        }
        let column = if table == "desktop_write_state" {
            "owner"
        } else {
            "account"
        };
        let mut stmt = source.prepare(&format!(
            "SELECT DISTINCT origin,{column} FROM {table} LIMIT 2"
        ))?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let origin: String = row.get(0)?;
            let owner: String = row.get(1)?;
            ensure!(
                matches!(
                    origin.trim_end_matches('/'),
                    "https://omnilist-mevn.herokuapp.com" | "http://127.0.0.1:5198"
                ),
                "This backup belongs to a different or temporary Website."
            );
            catalog::entity_id(&owner)?;
            owners.insert((origin.trim_end_matches('/').to_owned(), owner));
        }
    }
    ensure!(
        owners.len() <= 1,
        "Multiple accounts are present. Select only your own closed profile backup."
    );
    if table_exists(source, "desktop_root_claim")? {
        let assigned: bool =
            source.query_row("SELECT EXISTS(SELECT 1 FROM desktop_root_claim)", [], |r| {
                r.get(0)
            })?;
        ensure!(
            !assigned,
            "Use a single profile backup. Shared storage registries cannot be imported."
        );
    }
    Ok(owners.pop_first())
}

fn inspect(source: &Connection) -> Result<Value> {
    source.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
    let quality: String = source.query_row("PRAGMA quick_check(1)", [], |r| r.get(0))?;
    ensure!(quality == "ok", "The backup did not pass SQLite checks.");
    let unsafe_schema:bool=source.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='view' OR upper(sql) LIKE 'CREATE VIRTUAL%')",
        [],|r|r.get(0))?;
    ensure!(
        !unsafe_schema
            && table_exists(source, "installation")?
            && table_exists(source, "media")?
            && table_exists(source, "root")?
            && table_exists(source, "personal")?,
        "Choose a closed OmniList Desktop library.sqlite3 backup."
    );
    let owner = known_owner(source)?;
    let mut games = BTreeSet::new();
    let mut copies = 0;
    let mut stmt = source.prepare(
        "SELECT i.id,i.media_id,i.path FROM installation i JOIN media m ON m.id=i.media_id",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let media: String = row.get(1)?;
        let path: String = row.get(2)?;
        ensure!(
            !id.is_empty() && !media.is_empty() && local_path(Path::new(&path)),
            "This backup contains missing IDs or non-local installation paths."
        );
        games.insert(media);
        copies += 1;
    }
    ensure!(copies > 0, "No installation history in this backup.");
    let ratings: i64 = source.query_row(
        "SELECT count(*) FROM personal WHERE rating BETWEEN 0 AND 10
        AND media_id IN (SELECT media_id FROM installation)",
        [],
        |r| r.get(0),
    )?;
    let sessions: i64 = if table_exists(source, "session")? {
        source.query_row(
            "SELECT count(*) FROM session WHERE state='process tree exited'
            AND installation IN (SELECT id FROM installation)",
            [],
            |r| r.get(0),
        )?
    } else {
        0
    };
    Ok(
        json!({"sourceOwner":owner.as_ref().map(|p|&p.1),"sourceOrigin":owner.as_ref().map(|p|&p.0),
        "games":games.len(),"installations":copies,"ratings":ratings,"sessions":sessions}),
    )
}

fn transfer(db: &Connection, source: &Connection, summary: &Value) -> Result<()> {
    fresh(db)?;
    // No save roots, launcher choices, running sessions, access tokens, account
    // bindings, subscriptions, removal records or rollback rights cross profiles.
    db.execute_batch("INSERT INTO main.media(id,title)
            SELECT id,title FROM backup_copy.media WHERE id IN (SELECT media_id FROM backup_copy.installation);
        INSERT INTO main.installation(id,media_id,path,root,title,version,launcher,available)
            SELECT id,media_id,path,NULL,title,version,NULL,0 FROM backup_copy.installation;
        INSERT INTO main.personal(media_id,rating)
            SELECT media_id,rating FROM backup_copy.personal WHERE rating BETWEEN 0 AND 10
            AND media_id IN (SELECT media_id FROM main.installation);")?;
    for (table,statement) in [
        ("version_seen","INSERT INTO main.version_seen SELECT installation,version,first_seen
            FROM backup_copy.version_seen WHERE installation IN (SELECT id FROM main.installation)"),
        ("observation","INSERT INTO main.observation SELECT installation,
            json_object('engine',coalesce(json_extract(details,'$.engine'),'Ren''Py'),
                'locations',json('[]'),'launchers',json('[]'),'coverage','Scan to refresh save locations')
            FROM backup_copy.observation WHERE installation IN (SELECT id FROM main.installation)"),
        ("session","INSERT INTO main.session(id,installation,started,state,seconds)
            SELECT id,installation,started,state,seconds FROM backup_copy.session
            WHERE state='process tree exited' AND installation IN (SELECT id FROM main.installation)"),
        ("media_details","INSERT INTO main.media_details SELECT media,aliases,tags,collection,category
            FROM backup_copy.media_details WHERE media IN (SELECT media_id FROM main.installation)
            AND json_type(aliases)='array' AND json_type(tags)='array'"),
        ("progress_record","INSERT INTO main.progress_record SELECT media,state,played_version,0,updated
            FROM backup_copy.progress_record WHERE media IN (SELECT media_id FROM main.installation)"),
        ("game_draft","INSERT INTO main.game_draft SELECT media,creator,description
            FROM backup_copy.game_draft WHERE media IN (SELECT media_id FROM main.installation)"),
        ("import_evidence","INSERT INTO main.import_evidence SELECT installation,category,grade,'Desktop backup'
            FROM backup_copy.import_evidence WHERE installation IN (SELECT id FROM main.installation)"),
        ("embedded_copy","INSERT INTO main.embedded_copy SELECT installation,package
            FROM backup_copy.embedded_copy WHERE installation IN (SELECT id FROM main.installation)
            AND package IN (SELECT id FROM main.installation)"),
    ] {
        if table_exists(source,table)? { db.execute(statement,[])?; }
    }
    // Preserve ID hints without creating trusted provider links. Even local
    // confirmations require a new review against the available files.
    for (table,query) in [
        ("provider_ref","SELECT i.id,p.provider,p.external_id FROM backup_copy.provider_ref p
            JOIN main.installation i ON i.media_id=p.media_id WHERE p.domain='GAME'"),
        ("installation_source","SELECT s.installation,s.provider,s.external_id FROM backup_copy.installation_source s
            JOIN main.installation i ON i.id=s.installation"),
        ("f95_confirmation","SELECT c.installation,'F95',json_extract(c.thread,'$.id') FROM backup_copy.f95_confirmation c
            JOIN main.installation i ON i.id=c.installation"),
    ] {
        if !table_exists(source,table)? {continue;}
        let mut stmt=db.prepare(query)?;
        let mut rows=stmt.query([])?;
        let mut save=db.prepare("INSERT OR IGNORE INTO main.installation_source VALUES(?,?,?)")?;
        while let Some(row)=rows.next()? {
            let installation:String=row.get(0)?;
            let provider:String=row.get(1)?;
            let id:String=row.get(2)?;
            if let Some(canonical)=browser_inbox::canonical_source(&provider,&id){
                save.execute(params![installation,provider,canonical])?;
            }
        }
    }
    let imported:i64=db.query_row("SELECT count(*) FROM main.installation WHERE available=0 AND root IS NULL AND launcher IS NULL",
        [],|row|row.get(0))?;
    ensure!(
        summary["installations"] == imported,
        "The local backup changed. No records were imported."
    );
    db.execute("INSERT INTO main.desktop_migration VALUES(1)", [])?;
    Ok(())
}

impl Library {
    pub(super) fn import_backup(
        &self,
        base: &Path,
        path: &Path,
        destination: &str,
        generation: &str,
        review: Option<&str>,
        confirm_owner: Option<&str>,
        source_owned: bool,
    ) -> Result<Value> {
        fresh(&self.db)?;
        ensure!(
            local_path(path)
                && path
                    .file_name()
                    .is_some_and(|name| name == "library.sqlite3"),
            "Choose library.sqlite3 from a closed local backup."
        );
        ordinary(path)?;
        let path = path.canonicalize()?;
        ensure!(
            path.is_file()
                && cleanup::single_link(&path)?
                && !cleanup::within(&path, base)
                && !cleanup::within(&path, &self.home),
            "Choose a distinct file outside the current app data."
        );
        if let Some(local) = dirs::data_local_dir() {
            for name in ["OmniListDesktop", "OmniListDesktop-Local"] {
                ensure!(
                    !cleanup::within(&path, &local.join(name)),
                    "Select a backup outside both Desktop data folders."
                );
            }
        }
        closed(&path)?;
        let staging = tempfile::tempdir_in(&self.home)?;
        let private = staging.path().join("source.sqlite3");
        preservation::copy_new(&path, &private)?;
        let fingerprint = preservation::hash(&private)?;
        ensure!(
            preservation::hash(&path)? == fingerprint,
            "Backup changed while it was being read."
        );
        closed(&path)?;
        let source =
            Connection::open_with_flags(&private, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let mut summary = inspect(&source)?;
        let token = cleanup::digest(&(&path, fingerprint, destination, generation, &summary))?;
        if let Some(approved) = review {
            ensure!(
                source_owned && confirm_owner == Some(destination) && approved == token,
                "Confirm the source and destination owners, then preview this backup again."
            );
            self.db
                .execute("ATTACH DATABASE ? AS backup_copy", [path_text(&private)?])?;
            let outcome = (|| -> Result<()> {
                let tx = rusqlite::Transaction::new_unchecked(
                    &self.db,
                    rusqlite::TransactionBehavior::Immediate,
                )?;
                transfer(&tx, &source, &summary)?;
                tx.commit()?;
                Ok(())
            })();
            self.db.execute("DETACH DATABASE backup_copy", [])?;
            outcome?;
            summary["imported"] = json!(true);
        } else {
            summary["review"] = json!(token);
        }
        Ok(summary)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const DESTINATION: &str = "111111111111111111111111";
    const SESSION: &str = "active-test-owner";

    #[test]
    fn closed_backup_requires_owner_and_fresh_profile_then_explicit_rescan() -> Result<()> {
        let sandbox = tempfile::tempdir_in(std::env::temp_dir().canonicalize()?)?;
        let base = sandbox.path().join("personal");
        let previous = sandbox.path().join("closed-backup");
        let root = sandbox.path().join("owned-games");
        let game = root.join("Synthetic");
        fs::create_dir_all(game.join("game"))?;
        fs::create_dir_all(game.join("renpy"))?;
        fs::write(game.join("renpy/bootstrap.py"), b"# synthetic fixture")?;
        fs::write(game.join("game/options.rpy"),
            "define config.name = \"Synthetic Transfer\"\ndefine config.version = \"0.9\"\ndefine config.save_directory = None\n")?;
        let source = previous.join("library.sqlite3");
        let installation;
        {
            let mut old = Library::open_with_external(&previous, None)?;
            old.execute(Request::Register { path: root.clone() })?;
            old.scan()?;
            let view = old.library()?;
            installation = view["entries"][0]["id"].as_str().unwrap().to_string();
            let media = view["entries"][0]["media"].as_str().unwrap();
            old.db
                .execute("INSERT INTO personal(media_id,rating) VALUES(?,6)", [media])?;
            old.db.execute(
                "INSERT INTO progress_record(media,state,played_version,followed)
                VALUES(?,'in_progress','0.9',1)",
                [media],
            )?;
            old.db.execute(
                "INSERT INTO media_details VALUES(?,'[\"SH\"]','[\"strategy\"]','private','C')",
                [media],
            )?;
            old.db.execute(
                "INSERT INTO provider_ref VALUES('GAME','F95','99101',?)",
                [media],
            )?;
            old.db.execute(
                "INSERT INTO session(id,installation,state,seconds)
                VALUES('completed',?,'process tree exited',12)",
                [&installation],
            )?;
            old.db
                .execute("INSERT INTO desktop_root_sync SELECT path,1 FROM root", [])?;
            old.db.execute(
                "INSERT INTO companion_change VALUES('https://omnilist-mevn.herokuapp.com/',
                '222222222222222222222222','tracking','private',1,'{}')",
                [],
            )?;
            old.db.execute(
                "INSERT INTO desktop_history_migration VALUES('local-only',?,'{}',NULL)",
                [media],
            )?;
            old.db.execute(
                "INSERT INTO preference VALUES(?,'untrusted executable','2.1',1)",
                [&installation],
            )?;
        }
        let mut destination = Library::open_with_external(&base.join("profile"), None)?;
        let preview = |db: &Library| {
            db.import_backup(&base, &source, DESTINATION, SESSION, None, None, false)
        };
        let approve = |db: &Library, token: &str, owner: &str, checked: bool| {
            db.import_backup(
                &base,
                &source,
                DESTINATION,
                SESSION,
                Some(token),
                Some(owner),
                checked,
            )
        };
        let sidecar = previous.join("library.sqlite3-wal");
        fs::write(&sidecar, b"not an offline backup")?;
        assert!(preview(&destination).is_err());
        fs::remove_file(sidecar)?;
        let summary = preview(&destination)?;
        assert_eq!(summary["sourceOwner"], "222222222222222222222222");
        assert_eq!(summary["installations"], 1);
        assert_eq!(summary["ratings"], 1);
        assert_eq!(summary["sessions"], 1);
        let first = summary["review"].as_str().unwrap();
        assert!(approve(&destination, first, "other", true).is_err());
        assert!(approve(&destination, first, DESTINATION, false).is_err());
        assert!(destination
            .import_backup(
                &base,
                &source,
                DESTINATION,
                "other-session",
                Some(first),
                Some(DESTINATION),
                true
            )
            .is_err());
        assert_eq!(destination.library()?["entries"], json!([]));
        {
            let edited = Connection::open(&source)?;
            edited.execute("UPDATE personal SET rating=5", [])?;
        }
        assert!(approve(&destination, first, DESTINATION, true).is_err());
        let digest = preservation::hash(&source)?;
        let updated = preview(&destination)?;
        assert!(
            approve(
                &destination,
                updated["review"].as_str().unwrap(),
                DESTINATION,
                true
            )?["imported"]
                == true
        );
        assert_eq!(preservation::hash(&source)?, digest);
        let view = destination.library()?;
        let entry = &view["entries"][0];
        assert_eq!(entry["id"], installation);
        assert_eq!(entry["available"], false);
        assert!(entry["root"].is_null() && entry["launcher"].is_null());
        assert_eq!(entry["sessions"][0]["seconds"], 12);
        assert_eq!(view["media"][0]["rating"], 5.0);
        assert_eq!(view["media"][0]["playedVersion"], "0.9");
        assert_eq!(view["media"][0]["details"]["tags"][0], "strategy");
        assert_eq!(view["media"][0]["importedSources"][0]["id"], "99101");
        assert_eq!(view["media"][0]["followed"], false);
        for table in [
            "root",
            "save_location",
            "manual_save",
            "snapshot",
            "provider_ref",
            "companion_change",
            "desktop_root_sync",
            "desktop_enrollment",
            "desktop_history_migration",
            "desktop_account_media",
            "preference",
            "removal",
            "managed",
            "desktop_refresh_schedule",
        ] {
            assert_eq!(
                destination
                    .db
                    .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r
                        .get::<_, i32>(0))?,
                0
            );
        }
        assert!(destination.launch(&installation, true).is_err());
        assert_eq!(destination.cleanup_candidates()?, json!([]));
        assert!(preview(&destination).is_err());
        destination.execute(Request::Register { path: root.clone() })?;
        destination.scan()?;
        let view = destination.library()?;
        assert_eq!(view["entries"].as_array().unwrap().len(), 1);
        assert_eq!(view["entries"][0]["id"], installation);
        assert_eq!(view["entries"][0]["available"], true);
        assert_eq!(view["entries"][0]["root"], json!(directory(&root)?));
        assert_eq!(view["media"][0]["rating"], 5.0);
        let other = Library::open_with_external(&base.join("other"), None)?;
        {
            Connection::open(&source)?.execute(
                "INSERT INTO companion_cursor VALUES(
                'https://omnilist-mevn.herokuapp.com/','333333333333333333333333',0)",
                [],
            )?;
        }
        assert!(preview(&other).is_err());
        assert_eq!(other.library()?["entries"], json!([]));
        Ok(())
    }
}
