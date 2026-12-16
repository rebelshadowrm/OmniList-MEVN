PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS root(path TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS media(id TEXT PRIMARY KEY,title TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS provider_ref(domain TEXT,provider TEXT,external_id TEXT,media_id TEXT REFERENCES media,PRIMARY KEY(domain,provider,external_id));
CREATE TABLE IF NOT EXISTS installation(id TEXT PRIMARY KEY,media_id TEXT REFERENCES media,path TEXT NOT NULL,root TEXT REFERENCES root,title TEXT,version TEXT,launcher TEXT,available INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS current_path ON installation(path) WHERE available=1;
CREATE TABLE IF NOT EXISTS version_seen(installation TEXT REFERENCES installation,version TEXT, first_seen TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(installation,version));
CREATE TABLE IF NOT EXISTS save_location(installation TEXT REFERENCES installation,path TEXT,PRIMARY KEY(installation,path));
CREATE TABLE IF NOT EXISTS snapshot(id TEXT PRIMARY KEY,installation TEXT REFERENCES installation,created TEXT DEFAULT CURRENT_TIMESTAMP,manifest TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS launch(installation TEXT REFERENCES installation,started TEXT DEFAULT CURRENT_TIMESTAMP,pid INTEGER);
CREATE TABLE IF NOT EXISTS decision(installation TEXT REFERENCES installation,target TEXT REFERENCES media,PRIMARY KEY(installation,target));
CREATE TABLE IF NOT EXISTS personal(media_id TEXT PRIMARY KEY REFERENCES media,rating REAL,status TEXT,progress TEXT);
CREATE TABLE IF NOT EXISTS source_candidate(id TEXT PRIMARY KEY,media_id TEXT REFERENCES media,provider TEXT,external_id TEXT,version TEXT);
CREATE TABLE IF NOT EXISTS observation(installation TEXT PRIMARY KEY REFERENCES installation, details TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS f95_lookup(installation TEXT PRIMARY KEY REFERENCES installation ON DELETE CASCADE, evidence TEXT NOT NULL, decision TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS manual_save(installation TEXT REFERENCES installation,path TEXT,PRIMARY KEY(installation,path));
CREATE TABLE IF NOT EXISTS preference(installation TEXT PRIMARY KEY REFERENCES installation,launcher TEXT,version TEXT,post_backup INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS session(id TEXT PRIMARY KEY,installation TEXT REFERENCES installation,pid INTEGER,started TEXT DEFAULT CURRENT_TIMESTAMP,state TEXT,seconds INTEGER,backup TEXT);
CREATE TABLE IF NOT EXISTS managed(id TEXT PRIMARY KEY,installation TEXT REFERENCES installation,kind TEXT,original TEXT,source TEXT,container TEXT UNIQUE,destination TEXT,root TEXT,status TEXT,digest TEXT,prior_digest TEXT,created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS retained(path TEXT PRIMARY KEY,installation TEXT REFERENCES installation);

CREATE TABLE IF NOT EXISTS discovery_origin(installation TEXT PRIMARY KEY REFERENCES installation, media TEXT REFERENCES media);

CREATE TABLE IF NOT EXISTS embedded_copy(installation TEXT PRIMARY KEY REFERENCES installation, package TEXT REFERENCES installation);
CREATE TABLE IF NOT EXISTS grouping(installation TEXT REFERENCES installation, prior_media TEXT REFERENCES media, changed TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS active_installation(media TEXT PRIMARY KEY REFERENCES media, installation TEXT REFERENCES installation);
CREATE TABLE IF NOT EXISTS root_settings(path TEXT PRIMARY KEY REFERENCES root, name TEXT NOT NULL, role TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS excluded_path(path TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS scan_state(path TEXT PRIMARY KEY REFERENCES root, state TEXT NOT NULL, scanned TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS media_details(media TEXT PRIMARY KEY REFERENCES media, aliases TEXT NOT NULL, tags TEXT NOT NULL, collection TEXT NOT NULL, category TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS catalog_cache(media TEXT PRIMARY KEY REFERENCES media, origin TEXT NOT NULL, entity TEXT NOT NULL, metadata TEXT NOT NULL, refreshed TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(origin,entity));
CREATE TABLE IF NOT EXISTS localgen_catalog_link(media TEXT PRIMARY KEY REFERENCES media, origin TEXT NOT NULL, entity TEXT NOT NULL, metadata TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS account_cache(origin TEXT, account TEXT, entity TEXT, item TEXT NOT NULL, PRIMARY KEY(origin,account,entity));
CREATE TABLE IF NOT EXISTS historical_save(path TEXT PRIMARY KEY, namespace TEXT NOT NULL, media TEXT REFERENCES media, evidence TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS installation_media ON installation(media_id);
CREATE INDEX IF NOT EXISTS snapshot_installation ON snapshot(installation);
CREATE INDEX IF NOT EXISTS session_installation ON session(installation);
CREATE INDEX IF NOT EXISTS launch_installation ON launch(installation);
CREATE INDEX IF NOT EXISTS managed_installation ON managed(installation);

CREATE TABLE IF NOT EXISTS artwork(media TEXT PRIMARY KEY REFERENCES media,data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS local_thumbnail(installation TEXT PRIMARY KEY REFERENCES installation ON DELETE CASCADE,revision TEXT NOT NULL,data TEXT,source TEXT);
CREATE TABLE IF NOT EXISTS f95_thumbnail(thread TEXT PRIMARY KEY,data TEXT,checked INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS storage_measure(path TEXT PRIMARY KEY REFERENCES root,bytes INTEGER NOT NULL,reclaimable INTEGER NOT NULL,partial INTEGER NOT NULL,measured TEXT DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS published_release(media TEXT REFERENCES media,provider TEXT NOT NULL,source_id TEXT NOT NULL,version TEXT NOT NULL,stale INTEGER NOT NULL,PRIMARY KEY(media,provider,source_id));

CREATE TABLE IF NOT EXISTS progress_record(media TEXT PRIMARY KEY REFERENCES media, state TEXT NOT NULL, played_version TEXT, followed INTEGER NOT NULL, updated TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS desktop_history_migration(key TEXT PRIMARY KEY, media TEXT NOT NULL, body TEXT NOT NULL, verified_revision INTEGER);
CREATE TABLE IF NOT EXISTS desktop_game_refresh(key TEXT PRIMARY KEY, game_ids TEXT NOT NULL, receipt TEXT, state TEXT NOT NULL, next_at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS backup_setting(slot INTEGER PRIMARY KEY CHECK(slot=1), root TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS snapshot_store(snapshot TEXT PRIMARY KEY REFERENCES snapshot, root TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS snapshot_owner(snapshot TEXT PRIMARY KEY REFERENCES snapshot, media TEXT REFERENCES media);
CREATE TABLE IF NOT EXISTS snapshot_preoperation(snapshot TEXT PRIMARY KEY REFERENCES snapshot, media TEXT NOT NULL REFERENCES media, pinned INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS removal(id TEXT PRIMARY KEY, installation TEXT REFERENCES installation, root TEXT NOT NULL, original TEXT NOT NULL, target TEXT NOT NULL, quarantine TEXT NOT NULL, state TEXT NOT NULL, snapshot TEXT REFERENCES snapshot, bytes INTEGER NOT NULL, retained INTEGER NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS removal_path ON removal(original,state);
CREATE TABLE IF NOT EXISTS removed_installation(installation TEXT PRIMARY KEY REFERENCES installation,operation TEXT NOT NULL REFERENCES removal);
CREATE TRIGGER IF NOT EXISTS clear_removal_after_reinstall AFTER UPDATE OF available ON installation
  WHEN NEW.available=1 BEGIN DELETE FROM removed_installation WHERE installation=NEW.id; END;
CREATE TABLE IF NOT EXISTS import_evidence(installation TEXT PRIMARY KEY REFERENCES installation, category TEXT, grade TEXT, source TEXT);

CREATE TABLE IF NOT EXISTS installation_source(installation TEXT REFERENCES installation, provider TEXT NOT NULL, external_id TEXT NOT NULL, PRIMARY KEY(installation,provider,external_id));
CREATE TABLE IF NOT EXISTS import_queue(provider TEXT NOT NULL, external_id TEXT NOT NULL, title TEXT NOT NULL, PRIMARY KEY(provider,external_id));
CREATE TABLE IF NOT EXISTS browser_inbox(
  provider TEXT NOT NULL, external_id TEXT NOT NULL, title TEXT NOT NULL,
  aliases TEXT NOT NULL, record_id TEXT NOT NULL, discovered_at TEXT,
  decision TEXT NOT NULL DEFAULT 'pending', media TEXT REFERENCES media,
  PRIMARY KEY(provider,external_id));
CREATE TABLE IF NOT EXISTS sync_cursor(origin TEXT NOT NULL, account TEXT NOT NULL, entity TEXT NOT NULL, remote TEXT NOT NULL, PRIMARY KEY(origin,account,entity));

CREATE TABLE IF NOT EXISTS sync_plan(id TEXT PRIMARY KEY,origin TEXT NOT NULL,account TEXT NOT NULL,rows TEXT NOT NULL,created TEXT DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS companion_cursor(origin TEXT, account TEXT, cursor INTEGER NOT NULL, PRIMARY KEY(origin,account));
CREATE TABLE IF NOT EXISTS companion_revised_cursor(origin TEXT, account TEXT, cursor INTEGER NOT NULL, PRIMARY KEY(origin,account));
CREATE TABLE IF NOT EXISTS companion_change(origin TEXT, account TEXT, kind TEXT, resource TEXT, revision INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(origin,account,kind,resource));
CREATE TABLE IF NOT EXISTS companion_link(origin TEXT, entity TEXT, media TEXT REFERENCES media, PRIMARY KEY(origin,entity));
CREATE TABLE IF NOT EXISTS companion_membership(origin TEXT, account TEXT, collection TEXT, media TEXT REFERENCES media, name TEXT NOT NULL, PRIMARY KEY(origin,account,collection,media));
CREATE TABLE IF NOT EXISTS companion_ack(origin TEXT, account TEXT, entity TEXT, fingerprint TEXT NOT NULL, PRIMARY KEY(origin,account,entity));
CREATE TABLE IF NOT EXISTS companion_plan(id TEXT PRIMARY KEY,origin TEXT NOT NULL,account TEXT NOT NULL,payload TEXT NOT NULL,created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS companion_coverage(origin TEXT NOT NULL,account TEXT NOT NULL,complete INTEGER NOT NULL,PRIMARY KEY(origin,account));
CREATE TABLE IF NOT EXISTS review_note(media TEXT PRIMARY KEY REFERENCES media, note TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS desktop_root_claim(path TEXT PRIMARY KEY, owner TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS desktop_legacy_claim(slot INTEGER PRIMARY KEY CHECK(slot=1), owner TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS desktop_root_sync(path TEXT PRIMARY KEY REFERENCES root, provisional INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS desktop_enrollment(media TEXT PRIMARY KEY REFERENCES media, entity TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS desktop_account_media(media TEXT PRIMARY KEY REFERENCES media, entity TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS desktop_migration(slot INTEGER PRIMARY KEY CHECK(slot=1));
