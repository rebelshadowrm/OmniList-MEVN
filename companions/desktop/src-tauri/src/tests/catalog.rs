use super::*;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::mpsc,
};
static ACCOUNT_TEST: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[test]
fn archived_options_do_not_turn_an_explicit_catalog_id_into_installed_metadata() -> Result<()> {
    const ENTITY: &str = "c00000000000000000000001";
    let tmp = tempdir()?;
    let install = tmp.path().join("AMothersLovePLUS-Part15PLUS-pc");
    game(&install, "1.0")?;
    let options = install.join("game/options.rpy");
    fs::remove_file(&options)?;
    archived_options(
        &install.join("game/archive.rpa"),
        "define config.name = \"A Mother's Love PLUS\"\ndefine config.version = \"Part15PLUS\"\ndefine config.save_directory = \"AMothersLove-1577468877\"\n",
    )?;
    let external = tmp.path().join("AppData/RenPy");
    let exact = external.join("AMothersLove-1577468877");
    fs::create_dir_all(&exact)?;
    fs::write(exact.join("1-1.save"), "opaque fixture data")?;
    fs::write(exact.join("persistent"), "opaque fixture data")?;
    let mut db = Library::open_with_external(&tmp.path().join("db"), Some(external))?;
    run(&mut db, json!({"op":"register","path":install}))?;
    db.scan()?;
    let before = db.library()?;
    let i = &before["entries"][0];
    let m = &before["media"][0];
    assert_eq!(i["title"], "A Mother's Love PLUS");
    assert_eq!(i["version"], "Part15PLUS");
    assert_eq!(i["details"]["versionConfidence"], "verified");
    assert_eq!(i["details"]["namespaceSource"], "RPA options.rpy");
    assert_eq!(i["details"]["primarySave"], json!(exact.canonicalize()?));
    assert_eq!(m["providers"], json!([]));
    assert_eq!(m["published"], json!([]));

    let id = i["id"].as_str().unwrap();
    db.db.execute(
        "UPDATE installation SET title='AMothersLovePLUS' WHERE id=?",
        [id],
    )?;
    db.db.execute("UPDATE media SET title='AMothersLovePLUS' WHERE id=(SELECT media_id FROM installation WHERE id=?)", [id])?;
    db.db.execute("UPDATE observation SET details=json_set(details,'$.titleSource','launcher stem') WHERE installation=?", [id])?;
    db.scan()?;
    let retained = db.library()?;
    assert_eq!(retained["entries"][0]["id"], i["id"]);
    assert_eq!(retained["media"][0]["id"], m["id"]);
    assert_eq!(retained["media"][0]["title"], "A Mother's Love PLUS");

    // The authorized exact ID is supplied by the fixture catalog after review.
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let origin = format!("http://{}", listener.local_addr()?);
    let fixture = std::thread::spawn(move || -> Result<()> {
        for response in ["full", "unavailable", "sparse"] {
            let (mut stream, _) = listener.accept()?;
            stream.set_read_timeout(Some(Duration::from_secs(5)))?;
            let mut request = String::new();
            let mut reader = BufReader::new(&mut stream);
            reader.read_line(&mut request)?;
            assert_eq!(
                request.trim(),
                format!("GET /api/catalog/games/{ENTITY} HTTP/1.1")
            );
            loop {
                let mut line = String::new();
                reader.read_line(&mut line)?;
                if line.trim().is_empty() {
                    break;
                }
            }
            if response == "unavailable" {
                write!(stream, "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")?;
                continue;
            }
            let mut metadata = json!({"id":ENTITY,"mediaType":"GAME",
                "title":{"userPreferred":"A Mother's Love"},
                "externalRefs":[{"domain":"GAME","provider":"F95","externalId":"25146"}],
                "sources":[{"source":"F95","externalId":"25146","stale":false,"metadata":{"currentVersion":"Part 16"}}]});
            if response == "sparse" {
                metadata["externalRefs"] = json!([]);
                metadata["sources"] = json!([]);
            }
            let body = metadata.to_string();
            write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",body.len())?;
        }
        Ok(())
    });
    run(
        &mut db,
        json!({"op":"catalog_link","origin":origin,"entity":ENTITY,"media":m["id"]}),
    )?;
    let linked = db.library()?;
    assert_eq!(linked["entries"][0]["version"], "Part15PLUS");
    assert_eq!(linked["media"][0]["published"][0]["version"], "Part 16");
    assert_eq!(
        linked["media"][0]["catalog"]["metadata"]["title"]["userPreferred"],
        "A Mother's Love"
    );
    assert_eq!(
        db.strings(
            "SELECT external_id FROM provider_ref WHERE provider='F95'",
            []
        )?,
        ["25146"]
    );
    assert!(metadata::compare("Part15PLUS", "Part 16").is_none());
    assert_eq!(db.localgen_preview(&origin, false)?["ready"], 1);
    assert!(run(&mut db, json!({"op":"catalog_refresh","media":m["id"]})).is_err());
    assert_eq!(db.library()?["media"][0]["published"], linked["media"][0]["published"]);
    run(&mut db, json!({"op":"catalog_refresh","media":m["id"]}))?;
    fixture.join().unwrap()?;
    let retained_release = &db.library()?["media"][0]["published"][0];
    assert_eq!(retained_release["version"], "Part 16");
    assert_eq!(retained_release["stale"], 1);
    assert_eq!(db.localgen_preview(&origin, false)?["ready"], 0);
    assert_eq!(
        db.strings(
            "SELECT external_id FROM provider_ref WHERE provider='F95'",
            []
        )?,
        ["25146"]
    );

    let manual = tmp.path().join("manual");
    fs::create_dir(&manual)?;
    run(
        &mut db,
        json!({"op":"add_save","installation":i["id"],"path":manual}),
    )?;
    run(
        &mut db,
        json!({"op":"configure","installation":i["id"],"version":"User supplied version","title":"My title"}),
    )?;
    db.scan()?;
    let rescanned = db.library()?;
    let after = &rescanned["entries"][0];
    assert_eq!(after["id"], i["id"]);
    assert_eq!(after["path"], i["path"]);
    assert_eq!(after["title"], "My title");
    assert_eq!(after["version"], "User supplied version");
    assert_eq!(after["manual"], json!([manual.canonicalize()?]));
    assert_eq!(after["details"]["primarySave"], i["details"]["primarySave"]);

    fs::write(
        &options,
        "define config.version = '1.2'\ndefine config.save_directory = None\n",
    )?;
    let loose = renpy::detect_with_env(&install, None, None)?.unwrap();
    assert_eq!(loose.version.as_deref(), Some("1.2"));
    assert!(loose.namespace.is_none());
    Ok(())
}
#[test]
fn catalog_roundtrip_preserves_provider_units_and_local_state() -> Result<()> {
    let _guard = ACCOUNT_TEST.lock().unwrap();
    const ID: &str = "aaaaaaaaaaaaaaaaaaaaaaaa";
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let origin = format!("http://{}", listener.local_addr()?);
    let (tx, rx) = mpsc::channel();
    let server = std::thread::spawn(move || -> std::io::Result<()> {
        for _ in 0..7 {
            let (mut stream, _) = listener.accept()?;
            stream.set_read_timeout(Some(Duration::from_secs(5)))?;
            let mut reader = BufReader::new(&mut stream);
            let mut line = String::new();
            reader.read_line(&mut line)?;
            let mut headers = String::new();
            loop {
                let mut next = String::new();
                reader.read_line(&mut next)?;
                if next == "\r\n" || next.is_empty() {
                    break;
                }
                headers.push_str(&next.to_ascii_lowercase());
            }
            let size = headers
                .lines()
                .find_map(|h| h.strip_prefix("content-length:"))
                .and_then(|s| s.trim().parse::<usize>().ok())
                .unwrap_or(0);
            let mut bytes = vec![0; size];
            reader.read_exact(&mut bytes)?;
            let text = String::from_utf8_lossy(&bytes);
            tx.send((line.clone(), text.to_string())).unwrap();
            let value = if line.starts_with("POST /api/login ") {
                json!({"user":{"userName":"Owner","_id":"bbbbbbbbbbbbbbbbbbbbbbbb"},"accessToken":"initial","refreshToken":"refresh"})
            } else if line.starts_with("POST /api/refresh ") {
                json!({"accessToken":"renewed"})
            } else if line.starts_with("DELETE /api/logout ") {
                json!(true)
            } else if line.starts_with("GET /api/catalog/games/search?") {
                json!({"results":[{"id":ID,"title":{"userPreferred":"Catalog Name"}}],"more":false})
            } else if line.starts_with("GET /api/catalog/games/") {
                json!({"id":ID,"mediaType":"GAME","title":{"userPreferred":"Catalog Name"},"communityRating":{"average":8.5,"count":10,"scale":10},"sources":[{"source":"F95","externalId":"444","stale":false,"metadata":{"currentVersion":"2.0","rating":{"average":4.0,"scale":5}}},{"source":"VNDB","externalId":"v555","metadata":{"rating":{"average":80,"scale":100}}}]})
            } else {
                json!({"rating":9.2,"status":"playing","progress":30})
            };
            let status =
                if line.starts_with("GET /api/library") && headers.contains("bearer initial") {
                    "401 Unauthorized"
                } else {
                    "200 OK"
                };
            let out = value.to_string();
            write!(stream,"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{out}",out.len())?;
        }
        Ok(())
    });
    let tmp = tempdir()?;
    let root = tmp.path().join("private-path");
    game(&root, "1.0")?;
    let path = tmp.path().join("data");
    let mut db = Library::open(&path)?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let m = db.library()?["media"][0]["id"].clone();
    assert_eq!(
        run(
            &mut db,
            json!({"op":"catalog_search","origin":origin,"query":"Catalog Name"})
        )?["results"][0]["id"],
        ID
    );
    run(
        &mut db,
        json!({"op":"catalog_link","origin":origin,"entity":ID,"media":m}),
    )?;
    run(
        &mut db,
        json!({"op":"connect","origin":origin,"email":"owner@example.test","password":"fixture-only"}),
    )?;
    run(&mut db, json!({"op":"account_pull","media":m}))?;
    run(&mut db, json!({"op":"disconnect"}))?;
    server.join().unwrap()?;
    for (path, body) in rx.try_iter() {
        assert!(!path.contains("private-path") && !body.contains("private-path"));
    }
    let before = Library::open(&path)?.library()?;
    let game = &before["media"][0];
    assert_eq!(game["title"], "Night Garden");
    assert_eq!(game["rating"], 9.2);
    assert_eq!(game["providers"].as_array().unwrap().len(), 2);
    assert_eq!(game["published"][0]["version"], "2.0");
    assert_eq!(
        game["catalog"]["metadata"]["sources"][1]["metadata"]["rating"]["scale"],
        100
    );
    Ok(())
}

#[test]
fn bulk_pull_keeps_uninstalled_watchlist_and_survives_offline_reopen() -> Result<()> {
    let _guard = ACCOUNT_TEST.lock().unwrap();
    const FIRST: &str = "111111111111111111111111";
    const OTHER: &str = "222222222222222222222222";
    const USER: &str = "333333333333333333333333";
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let origin = format!("http://{}", listener.local_addr()?);
    let (tx, rx) = mpsc::channel();
    let thread = std::thread::spawn(move || -> std::io::Result<()> {
        for _ in 0..10 {
            let (mut stream, _) = listener.accept()?;
            stream.set_read_timeout(Some(Duration::from_secs(5)))?;
            let mut reader = BufReader::new(&mut stream);
            let mut line = String::new();
            reader.read_line(&mut line)?;
            let mut headers = String::new();
            loop {
                let mut next = String::new();
                reader.read_line(&mut next)?;
                if next == "\r\n" || next.is_empty() {
                    break;
                }
                headers.push_str(&next.to_ascii_lowercase());
            }
            let size = headers
                .lines()
                .find_map(|v| v.strip_prefix("content-length:"))
                .and_then(|n| n.trim().parse::<usize>().ok())
                .unwrap_or(0);
            let mut incoming = vec![0; size];
            reader.read_exact(&mut incoming)?;
            tx.send((line.clone(), String::from_utf8_lossy(&incoming).to_string()))
                .unwrap();
            let version = json!({"rating":7.5,"status":"completed","playedVersion":{"value":"1.2"},"personalTags":["story"],"updatedAt":"2026-11-01"});
            let data = if line.contains("/api/login") {
                json!({"user":{"_id":USER,"userName":"Owner"},"accessToken":"token","refreshToken":"refresh"})
            } else if line.contains("/api/media-list") {
                let mut first = version.clone();
                first["catalogEntityId"] = json!(FIRST);
                first["title"] = json!("Catalog garden");
                json!([first])
            } else if line.contains("/api/discovery") {
                json!([{"entityId":OTHER,"title":"Watchlist only","state":"watchlist","revision":1,"_id":USER}])
            } else if line.contains("/api/catalog/games/") {
                let id = if line.contains(FIRST) { FIRST } else { OTHER };
                json!({"id":id,"mediaType":"GAME","sources":[],"title":{"userPreferred":"Catalog game"}})
            } else if line.contains("/api/library/games/") {
                if line.contains(FIRST) {
                    version
                } else {
                    Value::Null
                }
            } else {
                Value::Null
            };
            let output = data.to_string();
            write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{output}",output.len())?;
        }
        Ok(())
    });
    let tmp = tempdir()?;
    let root = tmp.path().join("private-folder");
    game(&root, "1.0")?;
    let db_path = tmp.path().join("db");
    let mut db = Library::open(&db_path)?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let media = db.library()?["media"][0]["id"].clone();
    run(
        &mut db,
        json!({"op":"catalog_link","media":media,"origin":origin,"entity":FIRST}),
    )?;
    run(
        &mut db,
        json!({"op":"connect","origin":origin,"email":"user@example.test","password":"fixture"}),
    )?;
    let plan = run(&mut db, json!({"op":"sync_preview"}))?;
    assert_eq!(plan["rows"].as_array().unwrap().len(), 2);
    assert!(db.library()?["media"][0]["rating"].is_null());
    let result = run(
        &mut db,
        json!({"op":"sync_apply","plan":plan["id"],"entities":[FIRST,OTHER],"direction":"pull"}),
    )?;
    assert!(
        result["rows"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["applied"] == true),
        "{result}"
    );
    let incremental = run(&mut db, json!({"op":"sync_preview"}))?;
    assert_eq!(incremental["unchanged"], 2);
    run(&mut db, json!({"op":"disconnect"}))?;
    thread.join().unwrap()?;
    for (path, body) in rx.try_iter() {
        assert!(!path.contains("private-folder") && !body.contains("private-folder"));
    }
    let library = Library::open(&db_path)?.library()?;
    let games = library["media"].as_array().unwrap();
    let saved = games.iter().find(|g| g["id"] == media).unwrap();
    assert_eq!(saved["rating"], 7.5);
    assert_eq!(saved["playedVersion"], "1.2");
    assert_eq!(saved["personalState"], "completed");
    let followed = games
        .iter()
        .find(|g| g["title"] == "Watchlist only")
        .unwrap();
    assert_eq!(followed["installState"], "uninstalled");
    assert_eq!(followed["followed"], true);
    assert_eq!(followed["releaseState"], "unknown");
    assert!(run(&mut db, json!({"op":"sync_preview"})).is_err());
    Ok(())
}
