//! Fetch related data once per table. The old read prepared a set of queries
//! for each title, including for tables that were empty in most libraries.
use super::*;

pub(super) struct Fields {
    pub primary: Option<String>,
    values: Value,
    remaining: bool,
    missing: bool,
    removed: Option<String>,
    history: bool,
}
impl Fields {
    pub(super) fn finish(self, mut item: Value) -> Value {
        let state = if item["installed"] == true {
            "installed"
        } else if !self.remaining || item["installations"].as_array().is_some_and(Vec::is_empty) {
            "uninstalled"
        } else {
            "unavailable"
        };
        item["installState"] = json!(state);
        if state != "installed" {
            item["active"] = json!("");
        }
        if let Some(review) = item["review"].as_array_mut() {
            if state == "uninstalled" || (state == "installed" && !self.missing) {
                review.retain(|r| r != "Unavailable installation");
            }
            if state != "installed" && !self.history {
                review.retain(|r| r != "Save-only history");
            }
        }
        item["lastInstalledVersion"] = if state == "uninstalled" && self.removed.is_some() {
            json!(self.removed)
        } else {
            item["version"].clone()
        };
        if let Value::Object(fields) = self.values {
            item.as_object_mut().unwrap().extend(fields);
        }
        item
    }
}

pub(super) fn load(
    db: &Connection,
    selected: Option<&str>,
    brief: bool,
) -> Result<HashMap<String, Fields>> {
    let mut out = HashMap::new();
    // One indexed lookup per joined primary key. Keep large covers, catalog
    // descriptions and saved game histories outside the startup result.
    let mut q = db.prepare(
        "SELECT m.id,a.installation,p.rating,
           CASE WHEN d.media IS NOT NULL THEN json_object('aliases',json(d.aliases),'tags',json(d.tags),
                'collection',d.collection,'category',d.category) END,
           CASE WHEN c.media IS NOT NULL THEN json_object('metadata',json(CASE WHEN ?2
                THEN json_remove(c.metadata,'$.description','$.coverImage') ELSE c.metadata END),
                'hasDescription',json(CASE WHEN length(trim(json_extract(c.metadata,'$.description')))>0 THEN 'true' ELSE 'false' END),
                'origin',c.origin,'entity',c.entity,'refreshed',c.refreshed) END,
           m.id IN (SELECT media FROM artwork), coalesce(pr.state,'unstarted'),
           pr.played_version, coalesce(pr.followed=1,0),
           m.id IN (SELECT media FROM companion_link WHERE media IS NOT NULL),
           m.id IN (SELECT media FROM historical_save WHERE media IS NOT NULL),
           m.id IN (SELECT media FROM historical_save WHERE media IS NOT NULL
             AND (json_extract(evidence,'$.slot')=1 OR json_extract(evidence,'$.persistent')=1))
         FROM media m LEFT JOIN active_installation a ON a.media=m.id
         LEFT JOIN personal p ON p.media_id=m.id LEFT JOIN media_details d ON d.media=m.id
         LEFT JOIN catalog_cache c ON c.media=m.id LEFT JOIN progress_record pr ON pr.media=m.id
         WHERE ?1 IS NULL OR m.id IN (SELECT value FROM json_each(?1))"
    )?;
    let mut rows = q.query(params![selected, brief])?;
    while let Some(row) = rows.next()? {
        let decode = |col| -> Result<Value> {
            Ok(row
                .get::<_, Option<String>>(col)?
                .as_deref()
                .map(serde_json::from_str)
                .transpose()?
                .unwrap_or_default())
        };
        let history = row.get::<_, bool>(10)?;
        let mut values = json!({
            "rating":row.get::<_,Option<f64>>(2)?, "details":decode(3)?, "catalog":decode(4)?,
            "artwork":row.get::<_,bool>(5)?, "personalState":row.get::<_,String>(6)?,
            "playedVersion":row.get::<_,Option<String>>(7)?, "followed":row.get::<_,bool>(8)?,
            "companionLinked":row.get::<_,bool>(9)?, "hasHistory":history, "historyHasSaves":row.get::<_,bool>(11)?,
            "syncedCollections":[], "published":[], "providers":[], "importedSources":[]
        });
        if !brief {
            values["historical"] = json!([]);
            values["historicalSnapshots"] = json!([]);
        }
        out.insert(
            row.get::<_, String>(0)?,
            Fields {
                primary: row.get(1)?,
                values,
                remaining: false,
                missing: false,
                removed: None,
                history,
            },
        );
    }
    let mut copies = db.prepare(
        "SELECT media_id,min(available) FROM installation i
         WHERE i.id NOT IN (SELECT installation FROM embedded_copy)
           AND i.id NOT IN (SELECT installation FROM removed_installation) GROUP BY media_id",
    )?;
    let mut rows = copies.query([])?;
    while let Some(row) = rows.next()? {
        if let Some(fields) = out.get_mut(&row.get::<_, String>(0)?) {
            fields.remaining = true;
            fields.missing = !row.get::<_, bool>(1)?;
        }
    }
    let mut removed = db.prepare(
        "SELECT i.media_id,coalesce(p.version,i.version) FROM removed_installation missing
         JOIN removal r ON r.id=missing.operation JOIN installation i ON i.id=missing.installation
         LEFT JOIN preference p ON p.installation=i.id ORDER BY r.rowid",
    )?;
    let mut rows = removed.query([])?;
    while let Some(row) = rows.next()? {
        if let Some(fields) = out.get_mut(&row.get::<_, String>(0)?) {
            fields.removed = row.get(1)?;
        }
    }
    let mut add = |key: &str, sql: &str| -> Result<()> {
        let mut q = db.prepare(sql)?;
        let mut rows = q.query([selected])?;
        while let Some(row) = rows.next()? {
            let Some(id) = row.get::<_, Option<String>>(0)? else {
                continue;
            };
            if let Some(fields) = out.get_mut(&id) {
                let data: Value = serde_json::from_str(&row.get::<_, String>(1)?)?;
                fields.values[key].as_array_mut().unwrap().push(data);
            }
        }
        Ok(())
    };
    add(
        "providers",
        "SELECT media_id,json_object('provider',provider,'id',external_id)
        FROM provider_ref WHERE ?1 IS NULL OR media_id IN (SELECT value FROM json_each(?1))
        ORDER BY provider,external_id",
    )?;
    add(
        "published",
        "SELECT media,json_object('source',provider,'version',version,'stale',stale)
        FROM published_release WHERE ?1 IS NULL OR media IN (SELECT value FROM json_each(?1))
        ORDER BY provider,source_id",
    )?;
    add(
        "importedSources",
        "SELECT DISTINCT i.media_id,json_object('provider',s.provider,'id',s.external_id)
        FROM installation_source s JOIN installation i ON i.id=s.installation
        WHERE ?1 IS NULL OR i.media_id IN (SELECT value FROM json_each(?1))",
    )?;
    add(
        "syncedCollections",
        "SELECT DISTINCT media,json_quote(name) FROM companion_membership
        WHERE ?1 IS NULL OR media IN (SELECT value FROM json_each(?1)) ORDER BY name",
    )?;
    if !brief {
        add(
            "historical",
            "SELECT media,json_object('path',path,'namespace',namespace,'evidence',json(evidence))
            FROM historical_save WHERE ?1 IS NULL OR media IN (SELECT value FROM json_each(?1))",
        )?;
        add("historicalSnapshots","SELECT o.media,json_object('id',s.id,'created',s.created,
            'coverage',json_extract(s.manifest,'$.coverage'),'fileCount',json_array_length(s.manifest,'$.files'))
            FROM snapshot s JOIN snapshot_owner o ON o.snapshot=s.id
            WHERE ?1 IS NULL OR o.media IN (SELECT value FROM json_each(?1)) ORDER BY s.created DESC")?;
    }
    Ok(out)
}
