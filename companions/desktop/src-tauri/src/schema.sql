PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS root(path TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS storage_identity(
 path TEXT PRIMARY KEY REFERENCES root ON DELETE CASCADE, identity TEXT NOT NULL, audit_after TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS storage_recheck(
 root TEXT NOT NULL REFERENCES root ON DELETE CASCADE,
 installation TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(root,installation)
);
CREATE TABLE IF NOT EXISTS storage_container(
 root TEXT REFERENCES root ON DELETE CASCADE, path TEXT NOT NULL, PRIMARY KEY(root,path)
);
CREATE TABLE IF NOT EXISTS storage_leaf(
 root TEXT NOT NULL, path TEXT NOT NULL, stamp TEXT NOT NULL, checked INTEGER NOT NULL,
 PRIMARY KEY(root,path), FOREIGN KEY(root,path) REFERENCES storage_container(root,path) ON DELETE CASCADE
);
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
CREATE TABLE IF NOT EXISTS f95_confirmation(installation TEXT REFERENCES installation ON DELETE CASCADE, evidence TEXT NOT NULL, thread TEXT NOT NULL, PRIMARY KEY(installation,evidence));
CREATE TABLE IF NOT EXISTS release_reminder(media TEXT PRIMARY KEY REFERENCES media ON DELETE CASCADE, version TEXT NOT NULL, resume_at INTEGER);
CREATE TABLE IF NOT EXISTS manual_save(installation TEXT REFERENCES installation,path TEXT,PRIMARY KEY(installation,path));
CREATE TABLE IF NOT EXISTS preference(installation TEXT PRIMARY KEY REFERENCES installation,launcher TEXT,version TEXT,post_backup INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS session(id TEXT PRIMARY KEY,installation TEXT REFERENCES installation,pid INTEGER,started TEXT DEFAULT CURRENT_TIMESTAMP,state TEXT,seconds INTEGER,backup TEXT);
CREATE TABLE IF NOT EXISTS managed(id TEXT PRIMARY KEY,installation TEXT REFERENCES installation,kind TEXT,original TEXT,source TEXT,container TEXT UNIQUE,destination TEXT,root TEXT,status TEXT,digest TEXT,prior_digest TEXT,created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS retained(path TEXT PRIMARY KEY,installation TEXT REFERENCES installation);
CREATE TABLE IF NOT EXISTS zip_install(
    id TEXT PRIMARY KEY, root TEXT NOT NULL REFERENCES root, source TEXT NOT NULL,
    source_digest TEXT NOT NULL, container TEXT UNIQUE NOT NULL, destination TEXT,
    tree_digest TEXT, installation TEXT REFERENCES installation, state TEXT NOT NULL,
    created TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS staging_zip ON zip_install(source_digest) WHERE state IN ('staging','ready');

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
CREATE TABLE IF NOT EXISTS desktop_history_preview(media TEXT PRIMARY KEY, review TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS desktop_write_state(
    key TEXT PRIMARY KEY REFERENCES desktop_history_migration ON DELETE CASCADE,
    origin TEXT NOT NULL, owner TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', next_at INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS desktop_refresh_schedule(slot INTEGER PRIMARY KEY CHECK(slot=1), enabled INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS desktop_game_refresh(key TEXT PRIMARY KEY, game_ids TEXT NOT NULL, receipt TEXT, state TEXT NOT NULL, next_at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS desktop_refresh_policy(key TEXT PRIMARY KEY REFERENCES desktop_game_refresh ON DELETE CASCADE, automatic INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS desktop_refresh_delays(entity TEXT PRIMARY KEY, next_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS backup_setting(slot INTEGER PRIMARY KEY CHECK(slot=1), root TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS snapshot_store(snapshot TEXT PRIMARY KEY REFERENCES snapshot, root TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS snapshot_owner(snapshot TEXT PRIMARY KEY REFERENCES snapshot, media TEXT REFERENCES media);
CREATE TABLE IF NOT EXISTS snapshot_preoperation(snapshot TEXT PRIMARY KEY REFERENCES snapshot, media TEXT NOT NULL REFERENCES media, pinned INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS removal(id TEXT PRIMARY KEY, installation TEXT REFERENCES installation, root TEXT NOT NULL, original TEXT NOT NULL, target TEXT NOT NULL, quarantine TEXT NOT NULL, state TEXT NOT NULL, snapshot TEXT REFERENCES snapshot, bytes INTEGER NOT NULL, retained INTEGER NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS removal_path ON removal(original,state);
CREATE TABLE IF NOT EXISTS removal_guard(operation TEXT PRIMARY KEY REFERENCES removal, media TEXT NOT NULL REFERENCES media, tree_digest TEXT NOT NULL, account_digest TEXT, copy_digest TEXT NOT NULL, save_paths TEXT NOT NULL, coverage TEXT NOT NULL);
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
CREATE TABLE IF NOT EXISTS companion_claim_coverage(origin TEXT NOT NULL,account TEXT NOT NULL,complete INTEGER NOT NULL,PRIMARY KEY(origin,account));
CREATE TABLE IF NOT EXISTS companion_interest(origin TEXT NOT NULL, account TEXT NOT NULL, provider TEXT NOT NULL, external_id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(origin,account,provider,external_id));
CREATE TABLE IF NOT EXISTS companion_interest_coverage(origin TEXT NOT NULL,account TEXT NOT NULL,complete INTEGER NOT NULL,PRIMARY KEY(origin,account));
CREATE TABLE IF NOT EXISTS game_draft(
    media TEXT PRIMARY KEY REFERENCES media ON DELETE CASCADE,
    creator TEXT NOT NULL, description TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS review_note(media TEXT PRIMARY KEY REFERENCES media, note TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS desktop_root_claim(path TEXT PRIMARY KEY, owner TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS desktop_legacy_claim(slot INTEGER PRIMARY KEY CHECK(slot=1), owner TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS desktop_root_sync(path TEXT PRIMARY KEY REFERENCES root, provisional INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS desktop_enrollment(media TEXT PRIMARY KEY REFERENCES media, entity TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS desktop_title(media TEXT PRIMARY KEY REFERENCES media, title TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS desktop_family_view(thread TEXT PRIMARY KEY, grouped INTEGER NOT NULL CHECK(grouped IN (0,1)));
CREATE TABLE IF NOT EXISTS desktop_part_view(
    installation TEXT PRIMARY KEY REFERENCES installation ON DELETE CASCADE,
    family TEXT, label TEXT, preferred INTEGER NOT NULL DEFAULT 0 CHECK(preferred IN (0,1)),
    CHECK(family IS NOT NULL OR label IS NOT NULL OR preferred=1)
);
CREATE TABLE IF NOT EXISTS desktop_copy_role(
    installation TEXT PRIMARY KEY REFERENCES installation ON DELETE CASCADE,
    role TEXT NOT NULL CHECK(role IN ('independent','update','duplicate'))
);
CREATE TABLE IF NOT EXISTS desktop_link_candidate(
    installation TEXT PRIMARY KEY REFERENCES installation ON DELETE CASCADE, evidence TEXT NOT NULL,
    fingerprint TEXT NOT NULL, thread TEXT NOT NULL, reason TEXT NOT NULL, approved INTEGER NOT NULL);
-- Keep an earlier declined ID recoverable when a person chooses a
-- different listing for this copy. Ordinary retries cannot clear it.
CREATE TABLE IF NOT EXISTS f95_declined_match(
    installation TEXT NOT NULL REFERENCES installation ON DELETE CASCADE,
    thread_id TEXT NOT NULL, evidence TEXT NOT NULL, fingerprint TEXT NOT NULL,
    thread TEXT NOT NULL, reason TEXT NOT NULL,
    PRIMARY KEY(installation,thread_id,evidence)
);
CREATE TABLE IF NOT EXISTS desktop_link_attempt(
    origin TEXT NOT NULL, account TEXT NOT NULL, identity TEXT NOT NULL, state TEXT NOT NULL,
    message TEXT NOT NULL, retry_at INTEGER NOT NULL, request_key TEXT, expected TEXT,
    PRIMARY KEY(origin,account,identity));
CREATE TABLE IF NOT EXISTS desktop_account_media(media TEXT PRIMARY KEY REFERENCES media, entity TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS desktop_account_entity ON desktop_account_media(entity);
CREATE INDEX IF NOT EXISTS provider_by_media ON provider_ref(media_id,domain);
CREATE TABLE IF NOT EXISTS desktop_migration(slot INTEGER PRIMARY KEY CHECK(slot=1));
CREATE TABLE IF NOT EXISTS game_view(name TEXT PRIMARY KEY COLLATE NOCASE, filters TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS removal_recovery(
    operation TEXT PRIMARY KEY REFERENCES removal(id), path TEXT NOT NULL, digest TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS release_download(
    id TEXT PRIMARY KEY, thread TEXT NOT NULL, work TEXT NOT NULL, expected TEXT,
    opened TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), state TEXT NOT NULL,
    attachment TEXT, fingerprint TEXT, operation TEXT UNIQUE,
    installation TEXT REFERENCES installation, local_media TEXT REFERENCES media
);
CREATE UNIQUE INDEX IF NOT EXISTS pending_thread_download ON release_download(thread)
    WHERE state IN ('pending','attached','staging','ready');
CREATE UNIQUE INDEX IF NOT EXISTS assigned_release_zip ON release_download(fingerprint)
    WHERE fingerprint IS NOT NULL AND state NOT IN ('abandoned','failed','rolled_back');
-- A detached lookup can finish after an edit, a different reply or a restart.
-- Keep the worker receipt and its provider cooldown local to this profile.
CREATE TABLE IF NOT EXISTS f95_search_checkpoint(
  installation TEXT PRIMARY KEY REFERENCES installation ON DELETE CASCADE,
  evidence TEXT NOT NULL, resolver INTEGER NOT NULL, result TEXT NOT NULL,
  receipt TEXT NOT NULL, failures INTEGER NOT NULL, retry_at INTEGER NOT NULL,
  provider_until INTEGER NOT NULL, checked INTEGER NOT NULL,
  similar INTEGER NOT NULL DEFAULT 0 CHECK(similar IN (0,1))
);
-- Reversible cache suggestions only, with byte-for-byte original decisions.
CREATE TABLE IF NOT EXISTS f95_cache_action(
  receipt TEXT PRIMARY KEY, profile TEXT NOT NULL, body TEXT NOT NULL
);
-- A public number is an optional comparison, never a search reply or a link.
-- A later signed search owns f95_lookup and may supersede this card.
CREATE TABLE IF NOT EXISTS f95_review_reference(
    installation TEXT PRIMARY KEY REFERENCES installation ON DELETE CASCADE,
    media TEXT NOT NULL, evidence TEXT NOT NULL, fingerprint TEXT NOT NULL,
    body TEXT NOT NULL, receipt TEXT NOT NULL
);
-- A bounded signed-in review can stop between IDs. Only f95_confirmation
-- and desktop_link_candidate are authoritative about the actual match.
CREATE TABLE IF NOT EXISTS desktop_safe_match(
    receipt TEXT NOT NULL, origin TEXT NOT NULL, owner TEXT NOT NULL,
    thread TEXT NOT NULL, snapshot TEXT NOT NULL, proposal TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','linked','held','undone')),
    changes TEXT, reason TEXT, retry_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(receipt,thread)
);
CREATE INDEX IF NOT EXISTS safe_match_owner ON desktop_safe_match(origin,owner,state);
