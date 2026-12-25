//! The library is a projection of the committed, account-scoped SQLite rows.
//! Listing, sorting and opening saved metadata do not touch a game directory.
use super::*;
use std::collections::{HashMap, HashSet};

impl Library {
    pub(super) fn read_library(&self, brief: bool, ids: Option<&[String]>) -> Result<Value> {
        // A read snapshot cannot be promoted safely while another connection
        // commits. The scoped IPC path recovers observers before opening one.
        if self.db.is_autocommit() { self.reconcile_observers()?; }
        let selected = ids.map(serde_json::to_string).transpose()?;
        let mut entries = if brief {
            self.list_entries(selected.as_deref())?
        } else {
            self.detailed_entries(selected.as_deref())?
        };
        let directories = self.roots_info()?;
        let blocked = indexing::unavailable_roots(self, &directories);
        if !blocked.is_empty() {
            for entry in &mut entries {
                if entry["available"] == true
                    && entry["root"].as_str().is_some_and(|root| blocked.contains(root))
                {
                    entry["storageUnavailable"] = json!(true);
                    entry["available"] = json!(false);
                }
            }
        }
        let media = self.summarize(&entries, selected.as_deref(), brief)?;
        let mut view = json!({"roots":self.strings("SELECT path FROM root ORDER BY path",[])?,
            "media":media,"directories":directories});
        view["entries"] = Value::Array(entries);
        if !brief {
            self.load_game_drafts(&mut view)?;
        }
        self.load_release_reminders(&mut view)?;
        updates::classify(&mut view);
        Ok(view)
    }

    // A subset must include all protected local histories for the requested
    // page. Grouping still requires the same account tracking ID in library_cards.
    pub(super) fn list_family(&self, ids: &[String]) -> Result<Vec<String>> {
        ensure!(
            ids.len() <= 4096 && ids.iter().all(|v| v.len() <= 256),
            "Invalid library selection"
        );
        self.strings(
            "WITH requested(id) AS (SELECT value FROM json_each(?1))
             SELECT id FROM requested UNION SELECT d.media FROM desktop_account_media d
             JOIN desktop_account_media sibling ON sibling.entity=d.entity
             WHERE sibling.media IN (SELECT id FROM requested)",
            [serde_json::to_string(ids)?],
        )
    }

    fn list_entries(&self, selected: Option<&str>) -> Result<Vec<Value>> {
        let mut titles: HashMap<String, Vec<String>> = HashMap::new();
        let mut names = self.db.prepare(
            "SELECT DISTINCT m.id,m.title FROM media m JOIN installation i ON m.id=i.media_id
             WHERE i.id NOT IN (SELECT installation FROM embedded_copy)",
        )?;
        let mut rows = names.query([])?;
        while let Some(row) = rows.next()? {
            titles
                .entry(metadata::identity_key(&row.get::<_, String>(1)?))
                .or_default()
                .push(row.get(0)?);
        }
        let mut ignored: HashMap<String, HashSet<String>> = HashMap::new();
        let mut decisions = self
            .db
            .prepare("SELECT installation,target FROM decision")?;
        let mut rows = decisions.query([])?;
        while let Some(row) = rows.next()? {
            ignored.entry(row.get(0)?).or_default().insert(row.get(1)?);
        }
        // Aggregate versionless play evidence without fetching individual sessions,
        // previous operations, save paths, backup manifests or launcher candidates.
        let mut stmt = self.db.prepare(
            "WITH selected AS (SELECT value FROM json_each(?1)),
             played AS (SELECT installation,sum(CASE WHEN seconds>=0 THEN seconds ELSE 0 END) seconds,
               max(started) last,max(state='observing') observing FROM session GROUP BY installation)
             SELECT i.id,i.media_id,m.title,i.title,i.path,i.root,coalesce(p.version,i.version),
             coalesce(p.launcher,i.launcher),i.available,e.package,
             json_extract(o.details,'$.engine'),json_extract(o.details,'$.coverage'),
             CASE WHEN p.version IS NOT NULL THEN 'manual' ELSE json_extract(o.details,'$.versionConfidence') END,
             json_extract(o.details,'$.versionSource'),played.seconds,played.last,coalesce(played.observing,0),
             played.installation IS NOT NULL OR EXISTS(SELECT 1 FROM launch WHERE installation=i.id),
             EXISTS(SELECT 1 FROM json_each(o.details,'$.locations') l
                    WHERE json_extract(l.value,'$.persistent')=1 OR json_extract(l.value,'$.slots')>0)
               OR EXISTS(SELECT 1 FROM json_each(o.details,'$.versionEvidence') v
                    WHERE json_extract(v.value,'$.source')='Ren''Py save JSON'),
             json_type(o.details,'$.primarySave')='text'
               AND NOT EXISTS(SELECT 1 FROM manual_save s WHERE s.installation=i.id)
             FROM installation i JOIN media m ON m.id=i.media_id
             LEFT JOIN preference p ON p.installation=i.id
             LEFT JOIN observation o ON o.installation=i.id
             LEFT JOIN embedded_copy e ON e.installation=i.id
             LEFT JOIN played ON played.installation=i.id
             WHERE ?1 IS NULL OR i.media_id IN selected OR e.package IN
                (SELECT id FROM installation WHERE media_id IN selected)
             ORDER BY m.title,i.path",
        )?;
        let mut rows = stmt.query([selected])?;
        let mut items = Vec::new();
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let media: String = row.get(1)?;
            let detected: String = row.get(3)?;
            let conflicts = titles
                .get(&metadata::identity_key(&detected))
                .is_some_and(|ids| {
                    ids.iter().any(|other| {
                        other != &media && !ignored.get(&id).is_some_and(|set| set.contains(other))
                    })
                });
            let path: String = row.get(4)?;
            let root: Option<String> = row.get(5)?;
            let relative = root
                .as_deref()
                .and_then(|r| Path::new(&path).strip_prefix(r).ok());
            items.push(json!({
                "id":id, "media":media, "title":row.get::<_,String>(2)?, "detectedTitle":detected,
                "path":path, "root":root, "relativePath":relative, "version":row.get::<_,Option<String>>(6)?,
                "launcher":row.get::<_,Option<String>>(7)?, "available":row.get::<_,bool>(8)?,
                "embeddedIn":row.get::<_,Option<String>>(9)?, "summary":true, "conflicts":conflicts,
                "details":{"engine":row.get::<_,Option<String>>(10)?, "coverage":row.get::<_,Option<String>>(11)?,
                    "versionConfidence":row.get::<_,Option<String>>(12)?, "versionSource":row.get::<_,Option<String>>(13)?},
                "seconds":row.get::<_,Option<u64>>(14)?.unwrap_or_default(), "lastPlayed":row.get::<_,Option<String>>(15)?,
                "observing":row.get::<_,bool>(16)?, "wasLaunched":row.get::<_,bool>(17)?,
                "savesFound":row.get::<_,bool>(18)?, "canRevealSave":row.get::<_,Option<bool>>(19)?.unwrap_or(false)
            }));
        }
        Ok(items)
    }
}
