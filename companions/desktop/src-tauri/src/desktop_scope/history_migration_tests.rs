use super::*;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;

fn fixture(origin: &str) -> Result<(tempfile::TempDir, Library, catalog::Account)> {
    let dir = tempfile::tempdir()?;
    let library = Library::open_with_external(dir.path(), None)?;
    library.db.execute_batch(
        "PRAGMA journal_mode=WAL;
         INSERT INTO media VALUES('game','Open Garden');",
    )?;
    let account = catalog::Account {
        origin: catalog::origin(origin)?,
        access: "loopback".into(),
        refresh: String::new(),
        id: "owner".into(),
        name: "Test".into(),
        generation: "sample".into(),
        device: None,
    };
    Ok((dir, library, account))
}

fn target() -> (String, u64, Value) {
    (
        "row".into(),
        8,
        json!({"media":{"id":"page"},"rating":7,"savedWorkRevision":1}),
    )
}

fn edit() -> Value {
    json!({"id":"row","media":"page","patch":{"rating":7},"baseRevision":7,"revised":true})
}

#[test]
fn history_readback_allows_a_concurrent_edit_before_the_http_response() -> Result<()> {
    let socket = TcpListener::bind("127.0.0.1:0")?;
    socket.set_nonblocking(true)?;
    let (dir, library, mut account) = fixture(&format!("http://{}", socket.local_addr()?))?;
    let mut body = edit();
    body["event"] = json!({"eventKey":"chapter","kind":"played","occurredAt":"2026-01-02"});
    library.queue_account_write(&account, "game", "approval", &body)?;
    let db = dir.path().join("library.sqlite3");
    let peer = std::thread::spawn(move || -> Result<()> {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let mut socket = loop {
            match socket.accept() {
                Ok((stream, _)) => break stream,
                Err(e)
                    if e.kind() == std::io::ErrorKind::WouldBlock
                        && std::time::Instant::now() < deadline =>
                {
                    std::thread::sleep(std::time::Duration::from_millis(5))
                }
                Err(e) => return Err(e.into()),
            }
        };
        socket.set_nonblocking(false)?;
        socket.set_read_timeout(Some(std::time::Duration::from_secs(5)))?;
        let mut reader = BufReader::new(&socket);
        let mut line = String::new();
        reader.read_line(&mut line)?;
        ensure!(line.starts_with("GET /api/companion/v1/tracking/row/history "));
        while !line.trim().is_empty() {
            line.clear();
            reader.read_line(&mut line)?;
        }
        // A normal UI action on a second connection commits between the GET
        // and its response. Holding the SELECT open would now give error 517.
        let connection = Connection::open(db)?;
        let tx = database::writer(&connection, "local_title")?;
        tx.execute("INSERT INTO desktop_title VALUES('game','My Garden')", [])?;
        tx.commit()?;
        let payload = json!({"trackingId":"row","events":[body["event"]]}).to_string();
        write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", payload.len(), payload)?;
        Ok(())
    });
    let result =
        library.verify_pending_history("game", &target(), true, &catalog::client()?, &mut account);
    peer.join().expect("history loopback worker")?;
    result?;
    let pair: (String, i64) = library.db.query_row(
        "SELECT title,verified_revision FROM desktop_title JOIN desktop_history_migration USING(media)",
        [], |r| Ok((r.get(0)?, r.get(1)?)))?;
    assert_eq!(pair, ("My Garden".into(), 8));
    Ok(())
}

#[test]
fn account_review_cannot_verify_a_different_owners_pending_edit() -> Result<()> {
    let (_dir, library, mut account) = fixture("http://127.0.0.1:9")?;
    library.queue_account_write(&account, "game", "approval", &edit())?;
    account.id = "other".into();
    library.verify_pending_history("game", &target(), true, &catalog::client()?, &mut account)?;
    let remaining: i64 = library.db.query_row(
        "SELECT count(*) FROM desktop_history_migration WHERE verified_revision IS NULL",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(remaining, 1);
    Ok(())
}

#[test]
fn receipt_retries_are_idempotent_but_cannot_confirm_a_replaced_edit() -> Result<()> {
    let (_dir, library, mut account) = fixture("http://127.0.0.1:9")?;
    let client = catalog::client()?;
    library.queue_account_write(&account, "game", "approval", &edit())?;
    for _ in 0..2 {
        assert!(library.verify_history_receipt(
            "approval",
            &target(),
            &edit(),
            &client,
            &mut account
        )?);
    }
    let mut other = edit();
    other["patch"]["rating"] = json!(4);
    library.db.execute(
        "UPDATE desktop_history_migration SET body=?,verified_revision=NULL",
        [other.to_string()],
    )?;
    // Returning false would tell the sender to retry a revoked approval.
    let result =
        library.verify_history_receipt("approval", &target(), &edit(), &client, &mut account);
    assert!(result.is_err());
    let remaining: i64 = library.db.query_row(
        "SELECT count(*) FROM desktop_history_migration WHERE verified_revision IS NULL",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(remaining, 1);
    Ok(())
}
