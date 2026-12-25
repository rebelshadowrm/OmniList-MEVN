//! Reuse the desktop worker's complete search receipts without network access.
use super::*;

pub(in crate::desktop_scope::link_review) fn listing_tags(stored: &Value) -> Vec<&str> {
    stored["tags"]
        .as_array()
        .into_iter()
        .flatten()
        .take(48)
        .filter_map(|v| v.as_str().filter(|tag| tag.len() <= 120))
        .collect::<Vec<_>>()
}

pub(super) fn search_key(field: &str, term: &str) -> [u8; 32] {
    Sha256::digest(format!(
        "/sam/latest_alpha/latest_data.php:games:likes:15:{field}:{}",
        term.to_ascii_lowercase()
    ))
    .into()
}

// Recompute the worker's ASCII SAM title key. A different locale, route,
// search shape or stale listing stays with normal discovery. The command
// never trusts a caller-supplied publisher, thread, tags or query count.
pub(in crate::desktop_scope::link_review) fn proof(
    db: &Connection,
    term: &str,
    thread: &Value,
) -> Result<Option<String>> {
    single(db, "search", term, thread)
}

pub(super) fn single(
    db: &Connection,
    field: &str,
    term: &str,
    thread: &Value,
) -> Result<Option<String>> {
    if !matches!(field, "search" | "creator") || !term.is_ascii() || term.trim().is_empty() {
        return Ok(None);
    }
    let key = search_key(field, term);
    let actual = db
        .query_row(
            "SELECT r.ids,r.seen,l.metadata,l.seen FROM receipt r JOIN listing l
           ON l.thread=?2 AND l.title=?3 AND l.seen>=r.seen
         WHERE r.lookup=?1 AND r.pages=1 AND r.seen BETWEEN unixepoch()-604800 AND unixepoch()+60
           AND l.seen=(SELECT max(seen) FROM listing WHERE thread=?2)",
            params![&key[..], thread["id"].as_str(), thread["title"].as_str()],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((ids, seen, metadata, refreshed)) = actual else {
        return Ok(None);
    };
    let stored: Value = serde_json::from_str(&metadata)?;
    let tags = listing_tags(&stored);
    if serde_json::from_str::<Value>(&ids)? != json!([thread["id"]])
        || ["id", "title", "creator"]
            .iter()
            .any(|field| stored[*field] != thread[*field])
        || !(tags.is_empty() && thread["tags"].is_null() || thread["tags"] == json!(tags))
    {
        return Ok(None);
    }
    Ok(Some(history_migration::digest(&(
        ids, seen, metadata, refreshed, term,
    ))?))
}
