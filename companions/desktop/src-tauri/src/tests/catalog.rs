use super::*;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::mpsc,
};
static ACCOUNT_TEST: std::sync::Mutex<()> = std::sync::Mutex::new(());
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
