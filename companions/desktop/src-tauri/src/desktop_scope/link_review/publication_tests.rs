use super::*;

fn setup() -> Result<(
    tempfile::TempDir,
    Library,
    Library,
    PathBuf,
    BTreeSet<String>,
)> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().join("games");
    for title in ["Garden", "Harbour"] {
        let path = root.join(title);
        fs::create_dir_all(path.join("game"))?;
        fs::create_dir_all(path.join("renpy"))?;
        fs::write(path.join("renpy/bootstrap.py"), "# fixture")?;
        fs::write(path.join(format!("{title}.exe")), "MZ sample")?;
        fs::write(
            path.join("game/options.rpy"),
            format!("define config.name = 'Test {title}'\ndefine config.version = '1.0'"),
        )?;
    }
    let home = tmp.path().join("profile");
    let mut db = Library::open_with_external(&home, None)?;
    db.execute(Request::Register { path: root.clone() })?;
    db.execute(Request::Scan)?;
    db.scoped = true;
    let peer = Library::open_with_external(&home, None)?;
    let ids = db
        .strings("SELECT media_id FROM installation", [])?
        .into_iter()
        .collect::<BTreeSet<_>>();
    assert_eq!(ids.len(), 2);
    for media in &ids {
        db.execute(Request::RateLocal {
            media: media.to_owned(),
            rating: Some(3.0),
        })?;
    }
    Ok((tmp, db, peer, root, ids))
}

#[test]
fn provider_wait_cannot_submit_a_retracted_match_or_old_rating() -> Result<()> {
    let (_tmp, db, mut peer, _root, _ids) = setup()?;
    let copy = &db.f95_discovery()?["rows"][0];
    let installation = copy["installation"].as_str().unwrap();
    let evidence = copy["evidence"].as_str().unwrap();
    db.f95_review_thread(installation, evidence, "99881", "confirm")?;
    let media = copy["media"].as_str().unwrap().to_owned();
    let old = db.local_links(Some(&BTreeSet::from([media.clone()])))?;
    assert_eq!(old[0].thread(), Some("99881"));
    let proofs = db.submission_proofs(&old)?;
    assert_eq!(
        db.recheck_publication(old.iter().map(|w| (w, w.thread())), &proofs, false)?
            .copies
            .len(),
        1
    );
    peer.execute(Request::RateLocal {
        media,
        rating: Some(9.0),
    })?;
    let mut account = catalog::Account {
        origin: reqwest::Url::parse("urn:fixture:no-network")?,
        access: String::new(),
        refresh: String::new(),
        id: "test".into(),
        name: String::new(),
        generation: String::new(),
        device: None,
    };
    let client = Client::builder().no_proxy().build()?;
    assert!(!db.submit_links(&client, &mut account, &[&old[0]], &proofs)?);
    let new = db.local_links(Some(&BTreeSet::from([old[0].media().to_owned()])))?;
    assert_eq!(new[0].body["patch"]["rating"].as_f64(), Some(9.0));
    let current = db.submission_proofs(&new)?;
    peer.f95_review_thread(installation, evidence, "99881", "undo")?;
    assert!(!db.submit_links(&client, &mut account, &[&new[0]], &current)?);
    assert!(db.link_attempt(&account, "99881")?.is_null());
    Ok(())
}

#[test]
fn check_physical_copy_history_and_user_holds_without_dropping_a_neighbor() -> Result<()> {
    let (tmp, db, mut peer, root, ids) = setup()?;
    let old = db.local_links(Some(&ids))?;
    assert_eq!(old.len(), 2);
    let media = old[0].media().to_owned();
    let other = old[1].media().to_owned();
    let check = |rows: &[Local], proofs: &BTreeMap<String, String>| {
        db.recheck_publication(rows.iter().map(|work| (work, None)), proofs, true)
    };
    let proofs = db.submission_proofs(&old)?;
    let ready = check(&old, &proofs)?;
    assert_eq!(ready.copies.len(), 2);
    peer.execute(Request::Progress {
        media: media.clone(),
        state: "completed".into(),
        played_version: Some("1.0".into()),
        followed: true,
    })?;
    assert!(!ready.current(&db)?);
    let unchanged = |rows: &[Local], proofs: &BTreeMap<String, String>| -> Result<()> {
        let remaining = check(rows, proofs)?;
        assert_eq!(remaining.copies.len(), 1);
        assert!(remaining.copies.contains_key(&other));
        Ok(())
    };
    unchanged(&old, &proofs)?;
    let changed = db.local_links(Some(&ids))?;
    let current = db.submission_proofs(&changed)?;
    assert_eq!(check(&changed, &current)?.copies.len(), 2);
    peer.db.execute("INSERT INTO desktop_link_attempt VALUES('origin','owner',?,'page-deferred','',0,NULL,NULL)",
        [format!("choice:{media}")])?;
    unchanged(&changed, &current)?;
    let reserved = db.submission_proofs(&changed)?;
    let folder = PathBuf::from(changed[0].row["installs"][0]["path"].as_str().unwrap());
    assert!(folder.canonicalize()?.starts_with(root.canonicalize()?));
    fs::rename(&folder, tmp.path().join("removed"))?;
    fs::create_dir(&folder)?;
    fs::write(folder.join("Other.exe"), "MZ different")?;
    unchanged(&changed, &reserved)?;
    Ok(())
}
