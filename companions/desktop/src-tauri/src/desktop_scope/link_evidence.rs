//! A review file is a set of hints, never an account import. Even trusted
//! replay data must still describe the exact package the user can see today.
use super::*;
use std::io::Read;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReviewFile {
    format: String,
    revision: u32,
    rows: Vec<Match>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Match {
    installation: String,
    fingerprint: String,
    thread: String,
    title: String,
    creator: String,
    reason: String,
    #[serde(default)]
    corroborated: bool,
}

pub(super) fn title_matches(local: &str, remote: &str) -> bool {
    if !file_identity::meaningful(local) || library_review::different_edition(local, remote) {
        return false;
    }
    // A provider title may carry a trailing version or credit. Never discard
    // an edition marker or chapter number from either side.
    let key = metadata::identity_key(local);
    let mut title = remote.trim();
    if key == metadata::identity_key(title) {
        return true;
    }
    while let Some((head, suffix)) = title.strip_suffix(']').and_then(|v| v.rsplit_once('[')) {
        if suffix.trim().is_empty() || !head.ends_with(char::is_whitespace) {
            return false;
        }
        title = head.trim_end();
        if metadata::identity_key(title) == key {
            return true;
        }
    }
    false
}

pub(super) fn compatible_credit(local: Option<&str>, remote: Option<&str>) -> bool {
    match (local, remote) {
        (Some(left), Some(right)) if !left.is_empty() && !right.is_empty() => {
            metadata::identity_key(left) == metadata::identity_key(right)
        }
        _ => true,
    }
}

/// Classify two in-memory observations without accessing any paths. This is
/// only the title/edition gate. Confirmation also re-opens the local package.
pub fn classify_review(
    identity: &Value,
    title: &str,
    creator: &str,
    reason: &str,
    corroborated: bool,
) -> &'static str {
    let same_title = identity["title"]
        .as_str()
        .is_some_and(|v| title_matches(v, title));
    let same_credit = compatible_credit(identity["creator"].as_str(), Some(creator));
    let conflict = identity["conflictingTitles"]
        .as_array()
        .is_some_and(|v| !v.is_empty());
    if conflict || !same_credit {
        "conflict"
    } else if reason == "bundled_thread" && (identity["title"].is_null() || same_title) {
        "bundled"
    } else if reason == "filename_match" || identity["title"].is_null() {
        "filename_only"
    } else if !same_title {
        "check_edition"
    } else if reason == "file_title_match" && corroborated {
        "corroborated"
    } else {
        "single_match"
    }
}

// A "bundled" label in a review file is not itself a bundled reference.
// Reopen only the small text files used by the local audit and require the
// exact thread in the game's options or GUI, with no competing thread.
fn bundled_thread(path: &Path, thread: &str) -> bool {
    static LINK: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r#"https?://[^\s<>"'\]){}]+"#).unwrap());
    let mut found = false;
    for name in [
        "README",
        "README.txt",
        "README.md",
        "README.html",
        "instructions.txt",
        "credits.txt",
        "game/options.rpy",
        "game/gui.rpy",
        "game/cache/build_info.json",
    ] {
        let Some(text) = version_audit::bounded_text(&path.join(name), 1024 * 1024) else {
            continue;
        };
        for entry in LINK.find_iter(&text) {
            let Some(("F95", id)) = catalog_resolve::reference_url(entry.as_str()) else {
                continue;
            };
            if id != thread {
                return false;
            }
            found |= matches!(name, "game/options.rpy" | "game/gui.rpy");
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_and_filenames_alone_remain_review_only() {
        let identity =
            json!({"title":"Summer Harbor","creator":"Estuary Studio","conflictingTitles":[]});
        assert_eq!(
            classify_review(
                &identity,
                "Summer Harbor",
                "Estuary Studio",
                "filename_match",
                true
            ),
            "filename_only"
        );
        assert_eq!(
            classify_review(&identity, "Summer Harbor", "", "file_title_match", false),
            "single_match"
        );
        assert_eq!(
            classify_review(
                &identity,
                "Summer Harbor",
                "Another Studio",
                "file_title_match",
                true
            ),
            "conflict"
        );
        assert_eq!(
            classify_review(
                &identity,
                "Summer Harbor [Part 2]",
                "",
                "file_title_match",
                true
            ),
            "check_edition"
        );
        assert_eq!(
            classify_review(
                &identity,
                "Summer Harbor [v0.9]",
                "Estuary Studio",
                "file_title_match",
                true
            ),
            "corroborated"
        );
    }

    #[test]
    fn a_review_file_cannot_invent_a_bundled_thread() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let folder = tmp.path();
        let link = "https://f95zone.to/threads/summer-harbor.99103/";
        fs::create_dir(folder.join("game"))?;
        fs::write(folder.join("README"), link)?;
        assert!(!bundled_thread(folder, "99103"));
        fs::write(folder.join("game/options.rpy"), link)?;
        assert!(bundled_thread(folder, "99103"));
        assert!(!bundled_thread(folder, "99104"));
        fs::write(
            folder.join("credits.txt"),
            "https://f95zone.to/threads/another-episode.99104/",
        )?;
        assert!(!bundled_thread(folder, "99103"));
        Ok(())
    }
}

#[cfg(test)]
mod review_import_tests {
    use super::*;
    struct EvidenceFixture {
        lib: Library,
        _temp: tempfile::TempDir,
        profiles: RwLock<Option<ActiveProfile>>,
        file: PathBuf,
        install: String,
        owner: String,
        generation: String,
    }
    fn evidence_fixture() -> Result<EvidenceFixture> {
        let temp = tempfile::tempdir()?;
        let base = directory(temp.path())?;
        let owner = owner_key(&"https://example.invalid/".parse()?, "reviewer");
        let generation = id();
        let mut lib = Library::open_with_external(&profile(&base, &owner), None)?;
        lib.scoped = true;
        lib.scan_session = Some((base.clone(), generation.clone()));
        let root = base.join("games");
        super::super::root_registry(&base)?.execute(
            "INSERT INTO desktop_root_claim(path,owner) VALUES(?,?)",
            params![root.to_str(), owner],
        )?;
        let folder = root.join("GardenWalk");
        fs::create_dir_all(folder.join("renpy"))?;
        fs::create_dir_all(folder.join("game"))?;
        fs::write(folder.join("GardenWalk.exe"), "MZ synthetic binary")?;
        fs::write(folder.join("renpy/bootstrap.py"), "# test package")?;
        fs::write(
            folder.join("game/options.rpy"),
            "define config.name = _(\"Garden Walk\")\ndefine config.version = \"1.2\"\n",
        )?;
        let d = engines::detect(&folder, None)?.context("missing test package")?;
        let details = Library::observed_details(&d, &folder);
        let install = id();
        lib.db
            .execute("INSERT INTO root VALUES(?)", [root.to_str()])?;
        indexing::anchor(&lib.db, root.to_str().unwrap())?;
        lib.db.execute(
            "INSERT INTO scan_state(path,state) VALUES(?,'complete')",
            [root.to_str()],
        )?;
        lib.db.execute_batch(
            "INSERT INTO media VALUES('first','Garden Walk'),('second','Different Game')",
        )?;
        lib.db.execute(
            "INSERT INTO installation VALUES(?,'first',?,?,'Garden Walk','1.2',?,1)",
            params![
                install,
                folder.to_str(),
                root.to_str(),
                d.launcher.as_deref().and_then(Path::to_str)
            ],
        )?;
        lib.db.execute(
            "INSERT INTO observation VALUES(?,?)",
            params![install, details.to_string()],
        )?;
        let file = base.join("review.json");
        let review = json!({"format":"omnilist.desktop-reviewed-matches","revision":1,"rows":[
            {"installation":install,"thread":"98877","title":"Garden Walk","creator":"Mason",
             "reason":"filename_match","corroborated":true,"fingerprint":details["fingerprint"]}]});
        fs::write(&file, review.to_string())?;
        let profiles = RwLock::new(Some(ActiveProfile {
            shown: changes::Shown::default(),
            base,
            owner: owner.clone(),
            origin: "https://example.invalid/".into(),
            id: "reviewer".into(),
            generation: generation.clone(),
        }));
        Ok(EvidenceFixture {
            _temp: temp,
            lib,
            file,
            install,
            owner,
            generation,
            profiles,
        })
    }
    impl EvidenceFixture {
        fn run(&self, approval: Option<&str>) -> Result<Value> {
            self.during_lookup(approval, || Ok(()))
        }
        fn during_lookup(
            &self,
            approval: Option<&str>,
            interleave: impl FnOnce() -> Result<()>,
        ) -> Result<Value> {
            self.lib.review_matches(
                &self.file,
                &self.owner,
                &self.generation,
                approval,
                &self.profiles,
                |ids| {
                    assert_eq!(ids, ["98877"]);
                    assert!(
                        self.lib.db.is_autocommit(),
                        "must close the read snapshot before website lookup"
                    );
                    interleave()?;
                    Ok(BTreeMap::from([(
                        "98877".into(),
                        json!({"state":"missing"}),
                    )]))
                },
            )
        }
        fn stronger(&self) -> Result<String> {
            let mut f: Value = serde_json::from_slice(&fs::read(&self.file)?)?;
            f["rows"][0]["reason"] = json!("file_title_match");
            fs::write(&self.file, f.to_string())?;
            let p = self.run(None)?;
            assert_eq!(p["copies"], 1, "{p}");
            Ok(p["approval"].as_str().unwrap().to_owned())
        }
        fn preview(&self) -> Result<String> {
            let p = self.run(None)?;
            assert_eq!(p["suggestions"], 1, "{p}");
            Ok(p["approval"].as_str().unwrap().to_owned())
        }
        fn peer(&self) -> Result<Library> {
            Library::open_with_external(&self.lib.home, None)
        }
    }

    #[test]
    fn a_matching_executable_in_an_unclaimed_or_replaced_root_cannot_be_approved() -> Result<()> {
        for replace in [false, true] {
            let fixture = evidence_fixture()?;
            let token = fixture.preview()?;
            if replace {
                fixture
                    .lib
                    .db
                    .execute("UPDATE storage_identity SET identity='replaced'", [])?;
            } else {
                let base = &fixture.lib.scan_session.as_ref().unwrap().0;
                super::super::root_registry(base)?
                    .execute("UPDATE desktop_root_claim SET owner='other'", [])?;
            }
            assert!(fixture.run(Some(&token)).is_err());
            let after = fixture.run(None)?;
            assert_eq!(after["held"], 1);
            assert_eq!(after["suggestions"], 0);
            assert!(fixture
                .lib
                .strings("SELECT thread FROM f95_confirmation", [])?
                .is_empty());
        }
        Ok(())
    }

    #[test]
    fn stale_review_keeps_earlier_agreements_rejections_and_reassigned_copies() -> Result<()> {
        for approved in [false, true] {
            let case = evidence_fixture()?;
            let token = case.preview()?;
            case.peer()?.db.execute(r#"INSERT INTO desktop_link_candidate VALUES(?,'earlier','sample','{"id":"77777"}','manual_review',?)"#,
                params![case.install,approved])?;
            assert!(case.run(Some(&token)).is_err());
            let held = case.run(None)?;
            assert_eq!(held["held"], 1);
            case.run(held["approval"].as_str())?;
            assert_eq!(case.lib.strings("SELECT reason||':'||approved||':'||json_extract(thread,'$.id') FROM desktop_link_candidate",[])?,
                   [format!("manual_review:{}:77777",i32::from(approved))]);
        }
        let case = evidence_fixture()?;
        let token = case.preview()?;
        case.peer()?.db.execute(
            "UPDATE installation SET media_id='second',version='1.3'",
            [],
        )?;
        assert!(case.run(Some(&token)).is_err());
        assert!(case
            .lib
            .strings("SELECT reason FROM desktop_link_candidate", [])?
            .is_empty());
        Ok(())
    }

    #[test]
    fn stale_session_refuses_a_local_suggestion_or_a_late_website_reply() -> Result<()> {
        let case = evidence_fixture()?;
        let token = case.preview()?;
        case.profiles.write().unwrap().as_mut().unwrap().generation = "other".into();
        assert!(case.run(Some(&token)).is_err());
        let case = evidence_fixture()?;
        let strong = case.stronger()?;
        let stale = case.during_lookup(Some(&strong), || {
            case.profiles.write().unwrap().as_mut().unwrap().owner = "other".into();
            Ok(())
        });
        assert!(stale.unwrap_err().to_string().contains("account changed"));
        assert!(case
            .lib
            .strings("SELECT thread FROM f95_confirmation", [])?
            .is_empty());
        assert!(case
            .lib
            .strings("SELECT reason FROM desktop_link_candidate", [])?
            .is_empty());
        Ok(())
    }

    #[test]
    fn late_changes_from_a_second_writer_invalidate_the_approved_import() -> Result<()> {
        for sql in [
            r#"INSERT INTO desktop_link_candidate SELECT id,'earlier','sample','{"id":"77777"}','manual_review',1 FROM installation"#,
            r#"INSERT INTO desktop_link_candidate SELECT id,'earlier','sample','{"id":"98877"}','manual_review',0 FROM installation"#,
            r#"INSERT INTO f95_confirmation SELECT id,'old','{"id":"77777"}' FROM installation"#,
            r#"INSERT INTO f95_declined_match SELECT id,'98877','old','sample','{"id":"98877"}','manual_review' FROM installation"#,
            "INSERT INTO decision SELECT id,'second' FROM installation",
            "INSERT INTO installation_source SELECT id,'F95','77777' FROM installation",
            "INSERT INTO provider_ref VALUES('GAME','F95','77777','first')",
            "INSERT INTO desktop_account_media VALUES('first','changed-page')",
            "INSERT INTO desktop_enrollment VALUES('first','other-tracking')",
            "UPDATE scan_state SET state='incomplete'",
            "UPDATE installation SET available=0",
            "UPDATE installation SET media_id='second'",
            "UPDATE installation SET version='9.1'",
            "UPDATE observation SET details=json_set(details,'$.fingerprint','different')",
            "INSERT INTO installation SELECT 'new-copy',media_id,path||'2',root,title,version,launcher,1 FROM installation",
        ] {
            let case=evidence_fixture()?;
            let token=case.stronger()?;
            let other=case.peer()?;
            let result=case.during_lookup(Some(&token),||{
                other.db.execute_batch(sql)?;
                Ok(())
            });
            assert!(result.unwrap_err().to_string().contains("changed"),"{sql}");
            assert!(case.lib.strings("SELECT installation FROM desktop_link_candidate WHERE reason='file_title_match'",[])?.is_empty(),"{sql}");
            assert!(case.lib.strings("SELECT installation FROM f95_confirmation WHERE evidence!='old'",[])?.is_empty(),"{sql}");
            if sql.contains("f95_declined_match") {
                assert_eq!(case.run(None)?["held"],1);
            }
        }
        Ok(())
    }

    #[test]
    fn replacement_while_waiting_for_a_page_is_detected_before_any_write() -> Result<()> {
        let case = evidence_fixture()?;
        let token = case.stronger()?;
        let result = case.during_lookup(Some(&token), || {
            fs::write(
                case._temp.path().join("games/GardenWalk/game/options.rpy"),
                "define config.name = _(\"Garden Walk II\")\n",
            )?;
            Ok(())
        });
        assert!(result.unwrap_err().to_string().contains("package changed"));
        assert!(case
            .lib
            .strings("SELECT reason FROM desktop_link_candidate", [])?
            .is_empty());
        Ok(())
    }

    #[test]
    fn a_filename_hint_is_a_suggestion_and_can_be_promoted_once() -> Result<()> {
        let case = evidence_fixture()?;
        let token = case.preview()?;
        assert_eq!(case.run(Some(&token))?["suggestions"], 1);
        assert!(case.run(Some(&token)).is_err());
        let again = case.preview()?;
        let before = case.lib.db.total_changes();
        case.run(Some(&again))?;
        assert_eq!(case.lib.db.total_changes(), before);
        let token = case.stronger()?;
        let peer = case.peer()?;
        let reply = case.during_lookup(Some(&token), || {
            peer.db
                .execute("INSERT INTO personal VALUES('first',8,'playing','60')", [])?;
            Ok(())
        })?;
        assert_eq!(reply["copies"], 1);
        assert_eq!(
            case.lib.strings(
                "SELECT reason FROM desktop_link_candidate WHERE approved=1",
                []
            )?,
            ["file_title_match"]
        );
        assert_eq!(
            case.lib.strings(
                "SELECT json_extract(thread,'$.id') FROM f95_confirmation",
                []
            )?,
            ["98877"]
        );
        assert_eq!(
            case.lib.strings(
                "SELECT media_id FROM personal WHERE rating=8 AND progress='60'",
                []
            )?,
            ["first"]
        );
        assert_eq!(case.run(None)?["held"], 1);
        assert!(case.run(Some(&token)).is_err());
        Ok(())
    }

    #[test]
    fn stale_sibling_identity_still_protects_the_game() -> Result<()> {
        let case = evidence_fixture()?;
        case.peer()?.db.execute_batch(r#"
            INSERT INTO installation SELECT 'old-copy',media_id,path||'2',root,title,version,launcher,0 FROM installation;
            INSERT INTO f95_confirmation VALUES('old-copy','prior-build','{"id":"77777"}');"#)?;
        let held = case.run(None)?;
        assert_eq!(held["held"], 1);
        case.run(held["approval"].as_str())?;
        assert!(case
            .lib
            .strings("SELECT reason FROM desktop_link_candidate", [])?
            .is_empty());
        assert_eq!(
            case.lib
                .strings("SELECT installation FROM f95_confirmation", [])?,
            ["old-copy"]
        );
        Ok(())
    }

    #[test]
    fn a_failed_confirmation_cannot_commit_just_the_candidate() -> Result<()> {
        let case = evidence_fixture()?;
        let token = case.stronger()?;
        case.lib.db.execute_batch("CREATE TRIGGER veto BEFORE INSERT ON f95_confirmation BEGIN SELECT raise(IGNORE); END;")?;
        assert!(case.run(Some(&token)).is_err());
        assert!(case
            .lib
            .strings("SELECT installation FROM desktop_link_candidate", [])?
            .is_empty());
        assert!(case
            .lib
            .strings("SELECT installation FROM f95_confirmation", [])?
            .is_empty());
        Ok(())
    }
}

struct ReviewState {
    media: Vec<String>,
    digest: String,
    held: BTreeSet<String>,
    // Filename hints cannot produce a confirmation. A later reviewed
    // match may promote that exact hint, without replacing a user choice.
    suggestions: BTreeMap<String, String>,
}

impl Library {
    // Include siblings and earlier decisions that discovery intentionally
    // hides when their package or evidence is out of date. These facts stay
    // on the device and only their digest goes into the preview token.
    fn reviewed_state(&self, requested: &str) -> Result<ReviewState> {
        let media = self.strings(
            "SELECT DISTINCT i.media_id FROM json_each(?) r JOIN installation i
             ON i.id=json_extract(r.value,'$[0]') WHERE i.media_id IS NOT NULL ORDER BY i.media_id",
            [requested],
        )?;
        let mut query = self.db.prepare(
            "WITH wanted(install,thread,sample) AS MATERIALIZED (
                SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]')
                FROM json_each(?1)
             )
             SELECT i.id,
               json_array(i.id,i.media_id,i.path,i.root,i.version,i.title,i.launcher,i.available,
                   s.state,o.details,p.launcher,p.version,a.entity,b.entity,v.family,v.label,v.preferred,
                   d.evidence,d.decision,c.evidence,c.fingerprint,c.thread,c.reason,c.approved,
                   (SELECT json_group_array(json_array(f.evidence,f.thread)) FROM f95_confirmation f
                      WHERE f.installation=i.id),
                   (SELECT json_group_array(json_array(t.provider,t.external_id)) FROM installation_source t
                      WHERE t.installation=i.id),
                   (SELECT json_group_array(json_array(t.provider,t.external_id)) FROM provider_ref t
                      WHERE t.domain='GAME' AND t.media_id=i.media_id),
                   (SELECT json_group_array(t.target) FROM decision t WHERE t.installation=i.id)),
               i.available<>1 OR s.state IS NOT 'complete'
                 OR EXISTS(SELECT 1 FROM decision t WHERE t.installation=i.id)
                 OR EXISTS(SELECT 1 FROM f95_declined_match t WHERE t.installation=i.id AND t.thread_id=w.thread)
                 OR EXISTS(SELECT 1 FROM removed_installation t WHERE t.installation=i.id)
                 OR EXISTS(SELECT 1 FROM embedded_copy t WHERE t.installation=i.id)
                 OR EXISTS(SELECT 1 FROM f95_confirmation t WHERE t.installation=i.id)
                 OR EXISTS(SELECT 1 FROM installation_source t WHERE t.installation=i.id AND upper(t.provider)='F95')
                 OR EXISTS(SELECT 1 FROM installation j WHERE j.media_id=i.media_id AND j.id<>i.id
                   AND w.thread IS NOT NULL AND (
                     EXISTS(SELECT 1 FROM f95_confirmation f WHERE f.installation=j.id
                       AND CASE WHEN json_valid(f.thread) THEN json_extract(f.thread,'$.id') END IS NOT w.thread)
                     OR EXISTS(SELECT 1 FROM installation_source t WHERE t.installation=j.id
                       AND upper(t.provider)='F95' AND t.external_id IS NOT w.thread)
                     OR EXISTS(SELECT 1 FROM desktop_link_candidate t WHERE t.installation=j.id AND t.approved=1
                       AND CASE WHEN json_valid(t.thread) THEN json_extract(t.thread,'$.id') END IS NOT w.thread))),
               c.approved,c.reason,c.evidence,c.fingerprint,c.thread,w.thread,w.sample
             FROM installation i
             LEFT JOIN wanted w ON w.install=i.id
             LEFT JOIN scan_state s ON s.path=i.root
             LEFT JOIN observation o ON o.installation=i.id
             LEFT JOIN preference p ON p.installation=i.id
             LEFT JOIN desktop_account_media a ON a.media=i.media_id
             LEFT JOIN desktop_enrollment b ON b.media=i.media_id
             LEFT JOIN desktop_part_view v ON v.installation=i.id
             LEFT JOIN f95_lookup d ON d.installation=i.id
             LEFT JOIN desktop_link_candidate c ON c.installation=i.id
             WHERE i.media_id IN (SELECT value FROM json_each(?2)) ORDER BY i.id"
        )?;
        let mut rows = query.query(params![requested, serde_json::to_string(&media)?])?;
        let mut facts = Vec::<String>::new();
        let mut held = BTreeSet::new();
        let mut suggestions = BTreeMap::new();
        while let Some(row) = rows.next()? {
            let install: String = row.get(0)?;
            facts.push(row.get(1)?);
            if row.get::<_, bool>(2)? {
                held.insert(install);
            } else if let Some(approved) = row.get::<_, Option<bool>>(3)? {
                // Older builds recorded some undone approvals as an
                // unapproved candidate with its original reason. Keep those.
                let thread: Option<String> = row.get(8)?;
                let previous = serde_json::from_str::<Value>(&row.get::<_, String>(7)?).ok();
                if !approved
                    && row.get::<_, String>(4)? == "filename_match"
                    && row.get::<_, Option<String>>(6)? == row.get::<_, Option<String>>(9)?
                    && thread.is_some()
                    && previous.as_ref().and_then(|p| p["id"].as_str()) == thread.as_deref()
                {
                    suggestions.insert(install, row.get(5)?);
                } else {
                    held.insert(install);
                }
            }
        }
        let digest = history_migration::digest(&(&facts, &held))?;
        Ok(ReviewState {
            media,
            digest,
            held,
            suggestions,
        })
    }

    fn reviewed_owner(
        &self,
        profile: Option<&ActiveProfile>,
        owner: &str,
        generation: &str,
    ) -> Result<()> {
        ensure!(
            profile.is_some_and(|active| active.owner == owner
                && active.generation == generation
                && self
                    .scan_session
                    .as_ref()
                    .is_some_and(|(base, session)| *base == active.base
                        && session == generation
                        && self.home == super::profile(base, owner))),
            "The active account changed. Open the review again."
        );
        Ok(())
    }
}

impl Library {
    pub(super) fn package_unchanged(
        &self,
        install: &str,
        expected: &str,
        identity: &Value,
        bundled: Option<&str>,
    ) -> Result<bool> {
        self.package_unchanged_for(&ACTIVE, install, expected, identity, bundled)
    }

    fn package_unchanged_for(
        &self,
        profiles: &RwLock<Option<ActiveProfile>>,
        install: &str,
        expected: &str,
        identity: &Value,
        bundled: Option<&str>,
    ) -> Result<bool> {
        let scripted = matches!(identity["source"].as_str(),
            Some("literal config.name" | "RPA options.rpy config.name"))
            && identity["hints"].as_array().is_some_and(|hints| hints.len() == 1);
        // Engines without a content sample can still revalidate an explicitly
        // chosen listing against the same installation and executable.
        if let Some(stamp) = expected.strip_prefix("stamp:") {
            let same: bool = self.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM observation WHERE installation=? AND json_extract(details,'$.installStamp')=?)",
                params![install, stamp], |r| r.get(0))?;
            return Ok(same && bundled.is_none() && crate::f95_discovery::check_review_package(self, install).is_ok());
        }
        let (path, root, launcher, fingerprint, launchers, version, raw) = self.db.query_row(
            "SELECT i.path,i.root,i.launcher,coalesce(json_extract(o.details,'$.fingerprint'),json_extract(o.details,'$.linkFingerprint')),
                json_extract(o.details,'$.launchers'),i.version,CASE WHEN ?2 THEN o.details END
             FROM installation i JOIN observation o ON o.installation=i.id WHERE i.id=?1 AND i.available=1",
            params![install, scripted],
            |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?,
                r.get::<_,Option<String>>(3)?, r.get::<_,Option<String>>(4)?,
                r.get::<_,Option<String>>(5)?, r.get::<_,Option<String>>(6)?)),
        )?;
        // The original script sample can come from an archive even when the
        // version and project were declared in a separate options.rpy.
        let declaration = raw.as_deref()
            .map(serde_json::from_str::<Value>).transpose()?
            .filter(|details| f95_discovery::declared::proposed(
                details, &path, launcher.as_deref(), version.as_deref()
            ).is_some());
        let launchers = launchers
            .map(|raw| serde_json::from_str::<Vec<PathBuf>>(&raw))
            .transpose()?
            .unwrap_or_default();
        if fingerprint.as_deref() != Some(expected) {
            return Ok(false);
        }
        if self.scoped {
            // A matching path and executable do not establish account ownership
            // or the identity of a remounted drive. Match inventory's guard
            // before reading package evidence or approving a proposal.
            self.check_volume_with(&root, Some(Path::new(&path)), |base, generation, root| {
                super::check_root_claim_for(profiles, base, generation, root)
            })?;
        }
        let path = directory(Path::new(&path))?;
        if !path.starts_with(directory(Path::new(&root))?) {
            return Ok(false);
        }
        // Read the same bounded package samples as a scan. Never run a
        // launcher or traverse an external save folder.
        Ok(bundled.is_none_or(|thread| bundled_thread(&path, thread))
            && engines::detect(&path, None)?.is_some_and(|v| {
                if json!(v.file_identity) != *identity
                    || declaration.as_ref().is_some_and(|d| {
                        v.engine != "Ren'Py"
                            || v.namespace.as_deref() != d["namespace"].as_str()
                            || v.namespace_source != d["namespaceSource"].as_str()
                            || v.version != version
                            || d["versionSource"] != v.version_source
                            || d["versionConfidence"] != v.version_confidence
                            || d["versionEvidence"] != json!(v.version_evidence)
                    })
                    || launcher.as_deref().map(Path::new) != v.launcher.as_deref()
                    || ((launchers.len() > 1 || v.launchers.len() > 1)
                        && (launchers.len() != v.launchers.len()
                            || launchers.iter().any(|file| !v.launchers.contains(file))))
                {
                    return false;
                }
                let sample = if expected.starts_with("launch:") {
                    v.launcher
                        .as_deref()
                        .and_then(|exe| engines::launcher_sample(&path, exe, v.engine))
                } else {
                    engines::package_fingerprint(&v)
                };
                sample.as_deref() == Some(expected)
            }))
    }

    pub(super) fn link_evidence(
        &self,
        path: &Path,
        owner: &str,
        generation: &str,
        approval: Option<&str>,
    ) -> Result<Value> {
        self.review_matches(path, owner, generation, approval, &ACTIVE, |ids| {
            catalog::with_account(&self.home, |client, account| {
                ensure!(
                    account.generation == generation && super::owner(account) == owner,
                    "The active account changed. Open the review again."
                );
                link_review::exact_pages(client, account, ids)
            })
        })
    }

    fn review_matches(
        &self,
        path: &Path,
        owner: &str,
        generation: &str,
        approval: Option<&str>,
        profiles: &RwLock<Option<ActiveProfile>>,
        lookup: impl FnOnce(&[&str]) -> Result<BTreeMap<String, Value>>,
    ) -> Result<Value> {
        self.reviewed_owner(profiles.read().unwrap().as_ref(), owner, generation)?;
        ensure!(
            backup_import::local_path(path),
            "Choose a local review file."
        );
        ordinary(path)?;
        ensure!(path.is_file(), "Choose the saved matches JSON file.");
        let mut bytes = Vec::new();
        fs::File::open(path)?
            .take(8 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)?;
        ensure!(
            bytes.len() <= 8 * 1024 * 1024,
            "Review file is larger than 8 MiB."
        );
        let file: ReviewFile =
            serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))
                .context("Choose an OmniList Desktop reviewed matches file.")?;
        ensure!(
            file.format == "omnilist.desktop-reviewed-matches"
                && file.revision == 1
                && !file.rows.is_empty()
                && file.rows.len() <= 5000,
            "Unsupported or empty review file."
        );
        let mut seen = BTreeSet::new();
        for hint in &file.rows {
            ensure!(
                seen.insert(&hint.installation)
                    && uuid::Uuid::parse_str(&hint.installation).is_ok()
                    && hint.fingerprint.len() == 64
                    && hint.fingerprint.bytes().all(|c| c.is_ascii_hexdigit())
                    && f95_discovery::public_thread(&hint.thread)
                    && !hint.title.trim().is_empty()
                    && hint.title.len() <= 1600
                    && hint.creator.len() <= 1000
                    && !hint
                        .title
                        .chars()
                        .chain(hint.creator.chars())
                        .any(char::is_control)
                    && matches!(
                        hint.reason.as_str(),
                        "bundled_thread" | "file_title_match" | "filename_match"
                    ),
                "Duplicate or invalid match. Use the original reviewed matches file."
            );
        }
        let requested = serde_json::to_string(
            &file
                .rows
                .iter()
                .map(|h| (&h.installation, &h.thread, &h.fingerprint))
                .collect::<Vec<_>>(),
        )?;
        // End the read snapshot before opening a package or a network socket.
        let snapshot = self.db.unchecked_transaction()?;
        let state = self.reviewed_state(&requested)?;
        let current = self.f95_selection(Some(&state.media))?;
        snapshot.commit()?;
        let by_install: BTreeMap<_, _> = current["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| (r["installation"].as_str().unwrap(), r))
            .collect();
        let mut grouped = BTreeMap::<&str, BTreeSet<&str>>::new();
        for hint in &file.rows {
            if let Some(row) = by_install.get(hint.installation.as_str()) {
                grouped
                    .entry(row["media"].as_str().unwrap())
                    .or_default()
                    .insert(&hint.thread);
            }
        }
        for row in by_install.values() {
            if let Some(id) = row["savedThread"].as_str().or_else(|| {
                matches!(
                    row["reason"].as_str(),
                    Some("confirmed_thread" | "bundled_thread")
                )
                .then(|| row["thread"]["id"].as_str())
                .flatten()
            }) {
                grouped
                    .entry(row["media"].as_str().unwrap())
                    .or_default()
                    .insert(id);
            }
        }
        let mut rows = Vec::new();
        let mut games = BTreeSet::new();
        let mut confirmed = 0;
        let mut suggested = 0;
        for hint in &file.rows {
            crate::update_barrier::checkpoint()?;
            let mut item = json!({"installation":hint.installation,"thread":hint.thread,
                "title":hint.title,"creator":hint.creator,"fingerprint":hint.fingerprint,"reason":hint.reason,
                "corroborated":hint.corroborated,"state":"held"});
            let Some(local) = by_install.get(hint.installation.as_str()) else {
                item["message"] = json!("Installation unavailable. Rescan before review.");
                rows.push(item);
                continue;
            };
            let identity = &local["fileIdentity"];
            item["local"] = local["title"].clone();
            item["evidence"] = local["evidence"].clone();
            let classification = classify_review(
                identity,
                &hint.title,
                &hint.creator,
                &hint.reason,
                hint.corroborated,
            );
            let message = if !local["savedThread"].is_null()
                || matches!(
                    local["reason"].as_str(),
                    Some("confirmed_thread" | "bundled_thread")
                ) {
                "Already identified. Kept the recorded ID."
            } else if state.held.contains(&hint.installation)
                || state
                    .suggestions
                    .get(&hint.installation)
                    .is_some_and(|s| local["evidence"] != *s)
            {
                "This copy needs individual review. Kept the existing selection and history."
            } else if grouped[local["media"].as_str().unwrap()].len() != 1
                || !local["recordedChoices"]
                    .as_array()
                    .is_some_and(Vec::is_empty)
            {
                "Conflicting provider IDs. Review the copies individually."
            } else if !self
                .package_unchanged_for(
                    profiles,
                    &hint.installation,
                    &hint.fingerprint,
                    identity,
                    (hint.reason == "bundled_thread").then_some(hint.thread.as_str()),
                )
                .unwrap_or(false)
            {
                "Package changed or inaccessible. Rescan and identify again."
            } else if matches!(classification, "bundled" | "corroborated") {
                games.insert(&hint.thread);
                confirmed += 1;
                item["state"] = json!("confirm");
                if hint.reason == "bundled_thread" {
                    "Bundled thread and unchanged package."
                } else {
                    "Declared title and two matching thread checks."
                }
            } else {
                suggested += 1;
                item["state"] = json!("suggest");
                if classification == "conflict" {
                    "Review conflicting package credits or titles."
                } else if classification == "filename_only" {
                    "Filename only. Confirm the provider page individually."
                } else if classification == "check_edition" {
                    "Compare the package title and edition manually."
                } else {
                    "A single title match needs individual confirmation."
                }
            };
            item["message"] = json!(message);
            rows.push(item);
        }
        // Before a historical suggestion can reach any account inventory, ask
        // the current owner about these IDs. Only the numeric references leave
        // this PC. A changed or conflicting page requires individual review.
        let checked_pages = !games.is_empty();
        if checked_pages {
            let ids = games.iter().map(|t| t.as_str()).collect::<Vec<_>>();
            let pages = lookup(&ids)?;
            // Report a superseded session before rechecking any folders against
            // an account that may have replaced this one during the request.
            self.reviewed_owner(profiles.read().unwrap().as_ref(), owner, generation)?;
            for row in rows.iter_mut().filter(|r| r["state"] == "confirm") {
                let page = &pages[row["thread"].as_str().unwrap()];
                row["page"] = page["state"].clone();
                row["entity"] = page["mediaId"].clone();
                if page["state"] == "missing" {
                    continue;
                }
                let identity = &by_install[row["installation"].as_str().unwrap()]["fileIdentity"];
                let expected = identity["title"]
                    .as_str()
                    .or_else(|| row["title"].as_str())
                    .unwrap();
                if !page["title"]
                    .as_str()
                    .is_some_and(|text| title_matches(expected, text))
                    || !compatible_credit(row["creator"].as_str(), page["creator"].as_str())
                    || !compatible_credit(identity["creator"].as_str(), page["creator"].as_str())
                {
                    row["state"] = json!("suggest");
                    row["message"]=json!("The Website could not corroborate this title and creator. Review individually.");
                    confirmed -= 1;
                    suggested += 1;
                }
            }
            games.retain(|id| {
                rows.iter()
                    .any(|row| row["thread"] == id.as_str() && row["state"] == "confirm")
            });
        }
        let token = history_migration::digest(&(owner, generation, &rows, &state.digest))?;
        if let Some(approved) = approval {
            ensure!(
                approved == token,
                "One or more matches changed. Preview the file again."
            );
            if checked_pages {
                // A slow lookup may outlive a replaced package even when the
                // watcher has not yet reported the change to SQLite.
                for (hint, row) in file.rows.iter().zip(&rows) {
                    if row["state"] == "held" {
                        continue;
                    }
                    crate::update_barrier::checkpoint()?;
                    let identity = &by_install[hint.installation.as_str()]["fileIdentity"];
                    ensure!(
                        self.package_unchanged_for(
                            profiles,
                            &hint.installation,
                            &hint.fingerprint,
                            identity,
                            (hint.reason == "bundled_thread").then_some(hint.thread.as_str())
                        )
                        .unwrap_or(false),
                        "The package changed. Scan it and preview this file again."
                    );
                }
            }
            let (tx, ()) = crate::database::plan(&self.db, "association", || {
                ensure!(
                    self.reviewed_state(&requested)?.digest == state.digest,
                    "One or more matches changed. Preview the file again."
                );
                Ok(())
            })?;
            let active = profiles.read().unwrap();
            self.reviewed_owner(active.as_ref(), owner, generation)?;
            for row in &rows {
                if row["state"] == "held" {
                    continue;
                }
                let body =
                    json!({"id":row["thread"],"title":row["title"],"creator":row["creator"]})
                        .to_string();
                let accept = row["state"] == "confirm";
                let install = row["installation"].as_str().unwrap();
                let saved = if state.suggestions.contains_key(install) {
                    if !accept {
                        continue;
                    }
                    tx.execute("UPDATE desktop_link_candidate SET thread=?,reason=?,approved=1
                        WHERE installation=? AND evidence=? AND fingerprint=? AND reason='filename_match'
                        AND approved=0 AND json_extract(thread,'$.id')=?",
                        params![body,row["reason"].as_str(),install,row["evidence"].as_str(),
                          row["fingerprint"].as_str(),row["thread"].as_str()])?
                } else {
                    tx.execute(
                        "INSERT INTO desktop_link_candidate VALUES(?,?,?,?,?,?)
                        ON CONFLICT(installation) DO NOTHING",
                        params![
                            install,
                            row["evidence"].as_str(),
                            row["fingerprint"].as_str(),
                            body,
                            row["reason"].as_str(),
                            accept
                        ],
                    )?
                };
                ensure!(
                    saved == 1,
                    "Your selection changed. Preview the file again."
                );
                if accept {
                    ensure!(
                        tx.execute(
                            "INSERT INTO f95_confirmation VALUES(?,?,?)",
                            params![row["installation"].as_str(), row["evidence"].as_str(), body],
                        )? == 1,
                        "Your selection changed. Preview the file again."
                    );
                }
            }
            tx.commit()?;
        } else {
            self.reviewed_owner(profiles.read().unwrap().as_ref(), owner, generation)?;
        }
        Ok(
            json!({"approval":token,"rows":rows,"games":games.len(),"copies":confirmed,
            "suggestions":suggested,"held":rows.len()-confirmed-suggested,"applied":approval.is_some()}),
        )
    }
}
