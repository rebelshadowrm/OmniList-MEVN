use super::*;

fn mapped_games(reverse: bool) -> Result<()> {
    let scratch = tempfile::tempdir()?;
    let lib = Library::open_with_external(scratch.path(), None)?;
    let account = catalog::Account {
        origin: "https://example.invalid/".parse()?,
        id: id(),
        name: "Fixture".into(),
        access: id(),
        refresh: id(),
        generation: id(),
        device: None,
    };
    let first = if reverse { "r2" } else { "r1" };
    let second = if reverse { "r1" } else { "r2" };
    for (local, resource, entity, provider, external) in [
        ("a", first, "one", "VNDB", "v19001"),
        ("b", second, "two", "F95", "99031"),
    ] {
        lib.db
            .execute("INSERT INTO media VALUES(?,'Fixture')", [local])?;
        lib.db.execute(
            "INSERT INTO installation VALUES(?1,?1,?1,NULL,'Fixture','0.1',NULL,1)",
            [local],
        )?;
        lib.db.execute(
            "INSERT INTO observation VALUES(?,?)",
            params![
                local,
                json!({"fileIdentity":{"title":"Fixture"}}).to_string()
            ],
        )?;
        lib.db.execute(
            "INSERT INTO desktop_enrollment VALUES(?,?)",
            [local, resource],
        )?;
        let remote = json!({"media":{"id":entity,"workState":"identified","title":"Fixture",
            "externalRefs":[{"domain":"GAME","provider":provider,"externalId":external}]}});
        lib.db.execute(
            "INSERT INTO companion_change VALUES(?,?,'tracking',?,1,?)",
            params![
                account.origin.as_str(),
                account.id,
                resource,
                remote.to_string()
            ],
        )?;
    }
    for row in lib.f95_discovery()?["rows"].as_array().unwrap() {
        lib.db.execute(
            "INSERT INTO f95_confirmation VALUES(?,?,?)",
            params![
                row["installation"].as_str().unwrap(),
                row["evidence"].as_str().unwrap(),
                json!({"id":"99031","title":"Fixture","creator":"Fixture studio"}).to_string()
            ],
        )?;
    }
    assert_eq!(lib.local_thread_groups()?["99031"].len(), 2);
    for _ in 0..3 {
        lib.link_desktop_account(&account)?;
    }
    assert_eq!(
        lib.strings(
            "SELECT media||'/'||entity FROM desktop_account_media ORDER BY media",
            []
        )?,
        ["a/one", "b/two"]
    );
    assert_eq!(
        lib.strings("SELECT id FROM media ORDER BY id", [])?,
        ["a", "b"]
    );
    assert_eq!(
        lib.strings(
            "SELECT media||'/'||entity FROM companion_link ORDER BY media",
            []
        )?,
        ["a/one", "b/two"]
    );
    Ok(())
}

#[test]
fn repeated_refresh_respects_distinct_live_enrollments_in_both_orders() -> Result<()> {
    mapped_games(false)?;
    mapped_games(true)
}

const ORIGIN: &str = "https://example.invalid/";
const OLD_PAGE: &str = "aaaaaaaaaaaaaaaaaaaaaaaa";
const NEW_PAGE: &str = "bbbbbbbbbbbbbbbbbbbbbbbb";

fn alias_fixture() -> Result<(tempfile::TempDir, Library, catalog::Account)> {
    let scratch = tempfile::tempdir()?;
    let lib = Library::open_with_external(scratch.path(), None)?;
    let account = catalog::Account {
        origin: ORIGIN.parse()?,
        id: "owner".into(),
        name: "Fixture".into(),
        access: id(),
        refresh: id(),
        generation: id(),
        device: None,
    };
    lib.db.execute_batch(
        "INSERT INTO media VALUES('a','Original'),('b','Possible copy');
         INSERT INTO installation VALUES('ia','a','a',NULL,'Original','0.1',NULL,1),
                                        ('ib','b','b',NULL,'Possible copy','0.2',NULL,1);
         INSERT INTO desktop_part_view VALUES('ia',NULL,'Original edition',1);
         INSERT INTO desktop_enrollment VALUES('a','tracking');
         INSERT INTO desktop_title VALUES('a','My own title');",
    )?;
    let remote = json!({"media":{"id":OLD_PAGE,"title":"Original","kind":"GAME"},
        "visibility":"public","savedWorkRevision":1,"rating":8});
    lib.db.execute(
        "INSERT INTO companion_change VALUES(?,'owner','tracking','tracking',1,?)",
        params![ORIGIN, remote.to_string()],
    )?;
    lib.link_desktop_account(&account)?;
    lib.db.execute(
        "INSERT INTO catalog_cache(media,origin,entity,metadata) VALUES('a',?,?,'{}')",
        params![ORIGIN, OLD_PAGE],
    )?;
    lib.queue_account_write(
        &account, "a", "pending",
        &json!({"direct":true,"baseRevision":1,"patch":{"rating":9}}),
    )?;
    Ok((scratch, lib, account))
}

fn move_page(lib: &Library) -> Result<()> {
    lib.db.execute(
        "UPDATE companion_change SET revision=2,value=json_set(value,'$.media.id',?1)
         WHERE origin=?2 AND account='owner' AND resource='tracking'",
        params![NEW_PAGE, ORIGIN],
    )?;
    Ok(())
}

#[test]
fn stable_enrollment_beats_canonical_page_hints_and_preserves_edits() -> Result<()> {
    for hint in ["companion_link", "catalog_cache", "localgen_catalog_link"] {
        let (scratch, lib, account) = alias_fixture()?;
        if hint == "companion_link" {
            lib.db.execute("INSERT INTO companion_link VALUES(?,?,'b')", params![ORIGIN, NEW_PAGE])?;
        } else {
            lib.db.execute(
                &format!("INSERT INTO {hint}(media,origin,entity,metadata) VALUES('b',?,?,'{{}}')"),
                params![ORIGIN, NEW_PAGE],
            )?;
        }
        move_page(&lib)?;
        lib.link_desktop_account(&account)?;
        drop(lib);
        let lib = Library::open_with_external(scratch.path(), None)?;
        for _ in 0..3 {
            lib.link_desktop_account(&account)?;
            assert_eq!(lib.strings("SELECT media FROM desktop_account_media WHERE entity=?", [NEW_PAGE])?, ["a"], "{hint}");
            assert_eq!(lib.strings("SELECT entity FROM companion_link WHERE media='a'", [])?, [NEW_PAGE]);
            assert_eq!(lib.strings("SELECT id FROM media ORDER BY id", [])?, ["a","b"]);
            assert_eq!(lib.strings("SELECT media FROM desktop_enrollment WHERE entity='tracking'", [])?, ["a"]);
            assert_eq!(lib.strings("SELECT installation FROM desktop_part_view WHERE preferred=1 AND label='Original edition'", [])?, ["ia"]);
            assert_eq!(lib.strings("SELECT title FROM desktop_title WHERE media='a'", [])?, ["My own title"]);
            assert_eq!(lib.pending_account_edits(ORIGIN, "owner")?["a"][0]["patch"]["rating"], 9);
            assert_eq!(lib.strings("SELECT entity FROM catalog_cache WHERE media='a'", [])?, [OLD_PAGE]);
        }
    }
    Ok(())
}

#[test]
fn duplicate_live_tracking_cannot_take_over_the_other_installation() -> Result<()> {
    let (_scratch, lib, account) = alias_fixture()?;
    lib.db.execute("INSERT INTO desktop_enrollment VALUES('b','second')", [])?;
    lib.db.execute(
        "INSERT INTO companion_change SELECT origin,account,kind,'second',1,json_set(value,'$.media.id',?)
         FROM companion_change WHERE resource='tracking'", [NEW_PAGE],
    )?;
    lib.link_desktop_account(&account)?;
    move_page(&lib)?;
    assert!(lib.link_desktop_account(&account).is_err());
    for table in ["desktop_account_media", "companion_link"] {
        assert_eq!(lib.strings(&format!("SELECT entity FROM {table} ORDER BY media"), [])?, [OLD_PAGE, NEW_PAGE]);
    }
    assert_eq!(lib.strings("SELECT entity FROM desktop_enrollment ORDER BY media", [])?, ["tracking","second"]);
    assert_eq!(lib.pending_account_edits(ORIGIN, "owner")?["a"][0]["patch"]["rating"], 9);
    Ok(())
}

#[test]
fn refresh_requires_the_same_owner_and_tracking_record_before_replacing_a_page() -> Result<()> {
    let (_scratch, mut lib, account) = alias_fixture()?;
    let scope = (ORIGIN.to_owned(), account.id.clone());
    assert_eq!(lib.catalog_refresh_target("a", Some(&scope))?.1, OLD_PAGE);
    move_page(&lib)?;
    // The revised tracking row arrived before the account map was rebuilt.
    assert!(lib.catalog_refresh_target("a", Some(&scope)).is_err());
    lib.link_desktop_account(&account)?;
    assert_eq!(lib.catalog_refresh_target("a", Some(&scope))?.1, NEW_PAGE);
    lib.db.execute(
        "INSERT INTO companion_change SELECT origin,'other',kind,'other-id',revision,value
         FROM companion_change WHERE account='owner'", [],
    )?;
    let other = (ORIGIN.to_owned(), "other".to_owned());
    let elsewhere = ("https://other.invalid/".to_owned(), account.id.clone());
    assert!(lib.catalog_refresh_target("a", Some(&other)).is_err());
    assert!(lib.catalog_refresh_target("a", Some(&elsewhere)).is_err());
    let correct = json!({"id":NEW_PAGE,"mediaType":"GAME","sources":[]});
    assert!(lib.cache_catalog_response(&account.origin, "a", OLD_PAGE, &correct, true).is_err());
    assert_eq!(lib.strings("SELECT entity FROM catalog_cache WHERE media='a'", [])?, [OLD_PAGE]);
    for _ in 0..2 {
        let (origin, page) = lib.catalog_refresh_target("a", Some(&scope))?;
        assert_eq!(page, NEW_PAGE);
        lib.cache_catalog_response(&origin.parse()?, "a", &page, &correct, true)?;
        lib.link_desktop_account(&account)?;
        assert_eq!(lib.strings("SELECT entity FROM catalog_cache WHERE media='a'", [])?, [NEW_PAGE]);
    }
    assert_eq!(lib.strings("SELECT entity FROM desktop_enrollment WHERE media='a'", [])?, ["tracking"]);
    assert_eq!(lib.pending_account_edits(ORIGIN, "owner")?["a"][0]["patch"]["rating"], 9);
    lib.db.execute("DELETE FROM desktop_account_media WHERE media='a'", [])?;
    assert!(lib.catalog_refresh_target("a", Some(&scope)).is_err());
    Ok(())
}

#[test]
fn refresh_cannot_steal_another_installations_catalog_or_release_cache() -> Result<()> {
    let (_scratch, mut lib, account) = alias_fixture()?;
    lib.db.execute(
        "INSERT INTO catalog_cache(media,origin,entity,metadata) VALUES('b',?,?,'{}')",
        params![ORIGIN, NEW_PAGE],
    )?;
    lib.db.execute("INSERT INTO published_release VALUES('a','F95','123','1.0',0)", [])?;
    move_page(&lib)?;
    lib.link_desktop_account(&account)?;
    let reply = json!({"id":NEW_PAGE,"mediaType":"GAME","sources":[]});
    assert!(lib.cache_catalog_response(&account.origin, "a", NEW_PAGE, &reply, true).is_err());
    assert_eq!(lib.strings("SELECT entity FROM catalog_cache ORDER BY media", [])?, [OLD_PAGE, NEW_PAGE]);
    assert_eq!(lib.strings("SELECT version FROM published_release WHERE media='a' AND stale=0", [])?, ["1.0"]);
    Ok(())
}

#[test]
fn an_unconfirmed_change_keeps_old_links_and_cannot_redirect_a_refresh() -> Result<()> {
    let (_scratch, lib, account) = alias_fixture()?;
    move_page(&lib)?;
    lib.db.execute("UPDATE companion_change SET value=json_remove(value,'$.savedWorkRevision')", [])?;
    lib.link_desktop_account(&account)?;
    assert_eq!(lib.strings("SELECT entity FROM companion_link WHERE media='a' ORDER BY entity", [])?, [OLD_PAGE, NEW_PAGE]);
    let owner = (ORIGIN.to_owned(), account.id.clone());
    assert!(lib.catalog_refresh_target("a", Some(&owner)).is_err());
    lib.db.execute("DELETE FROM catalog_cache WHERE media='a'", [])?;
    assert!(lib.catalog_refresh_target("a", None).is_err());
    Ok(())
}

#[test]
fn alias_keeps_a_group_primary_and_noop_sync_does_not_rewrite_links() -> Result<()> {
    let (_scratch, lib, account) = alias_fixture()?;
    lib.db.execute_batch(
        "INSERT INTO desktop_enrollment VALUES('b','tracking');
         UPDATE companion_link SET media='b';",
    )?;
    lib.link_desktop_account(&account)?;
    move_page(&lib)?;
    lib.link_desktop_account(&account)?;
    let before = lib.db.total_changes();
    for _ in 0..3 {
        lib.link_desktop_account(&account)?;
    }
    assert_eq!(lib.db.total_changes(), before);
    assert_eq!(lib.strings("SELECT media FROM companion_link WHERE entity=?", [NEW_PAGE])?, ["b"]);
    assert_eq!(lib.strings("SELECT media FROM desktop_account_media WHERE entity=? ORDER BY media", [NEW_PAGE])?, ["a","b"]);
    assert_eq!(lib.strings("SELECT installation FROM desktop_part_view WHERE preferred=1", [])?, ["ia"]);
    Ok(())
}

#[test]
fn switching_profiles_cannot_rebuild_the_previous_owners_bindings() -> Result<()> {
    let (base, _fixture, mut account) = alias_fixture()?;
    let home = profile(base.path(), &owner(&account));
    let mut lib = Library::open_with_external(&home, None)?;
    lib.scoped = true;
    lib.scan_session = Some((base.path().to_owned(), account.generation.clone()));
    lib.db.execute_batch("INSERT INTO media VALUES('local','Fixture');
                          INSERT INTO desktop_account_media VALUES('local','original');")?;
    account.id = "other".into();
    assert!(lib.link_desktop_account(&account).is_err());
    assert_eq!(lib.strings("SELECT entity FROM desktop_account_media", [])?, ["original"]);
    Ok(())
}
