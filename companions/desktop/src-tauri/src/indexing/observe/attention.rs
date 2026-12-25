//! Remember a delivered change across the extraction quiet period, shutdown
//! and update hand-off. One row per affected installation, never per file.
//! A blank installation represents an overflow or a very broad subtree move.
use super::*;
const ALL: &str = "";
const BROAD: usize = 64;

impl State {
    pub(in crate::indexing) fn notice(&mut self, db: &Library, paths: Vec<PathBuf>) -> Result<()> {
        self.notify(paths);
        self.persist_checks(db, self.backlogged)
    }
    pub(in crate::indexing) fn overflow(&mut self, db: &Library) -> Result<()> {
        self.uncertain = true;
        self.persist_checks(db, true)
    }
    pub(super) fn recall_checks(&mut self, db: &Library) -> Result<()> {
        self.pending = db
            .db
            .prepare("SELECT installation,receipt FROM storage_recheck WHERE root=?")?
            .query_map([path_text(&self.root)?], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<BTreeMap<String, String>>>()?;
        Ok(())
    }
    pub(super) fn persist_checks(&mut self, db: &Library, all: bool) -> Result<()> {
        if self.pending.contains_key(ALL) {
            return Ok(());
        }
        let mut ids = Vec::new();
        if !all {
            // Include descendants of a moved container. A deep asset change
            // was already coalesced to its containing package by notify().
            for (path, item) in &self.known {
                if item.available
                    && !self.pending.contains_key(&item.id)
                    && path
                        .ancestors()
                        .any(|dir| self.candidates.contains_key(dir))
                {
                    ids.push(item.id.clone());
                    if ids.len() + self.pending.len() > BROAD {
                        break;
                    }
                }
            }
        }
        if all || ids.len() + self.pending.len() > BROAD {
            ids = vec![ALL.to_owned()];
        }
        if ids.is_empty() {
            return Ok(());
        }
        let root = path_text(&self.root)?;
        let receipt = uuid::Uuid::new_v4().to_string();
        let tx = crate::database::writer(&db.db, "notice")?;
        {
            let mut add = tx.prepare(
                "INSERT INTO storage_recheck(root,installation,receipt)
              SELECT path,?2,?3 FROM storage_identity WHERE path=?1 AND identity=?4
              ON CONFLICT(root,installation) DO UPDATE SET receipt=excluded.receipt",
            )?;
            for id in &ids {
                ensure!(
                    add.execute(params![root, id, &receipt, self.identity])? == 1,
                    "wrong_volume"
                );
            }
        }
        tx.commit()?;
        self.pending
            .extend(ids.into_iter().map(|id| (id, receipt.clone())));
        Ok(())
    }
    pub(super) fn finish_checks(&mut self, db: &Library) -> Result<()> {
        if self.pending.is_empty() || !self.settled() {
            return Ok(());
        }
        let root = path_text(&self.root)?;
        let tx = crate::database::writer(&db.db, "notice_done")?;
        {
            let mut remove = tx.prepare(
                "DELETE FROM storage_recheck WHERE root=? AND installation=? AND receipt=?",
            )?;
            for (id, receipt) in &self.pending {
                remove.execute(params![root, id, receipt])?;
            }
        }
        tx.commit()?;
        self.pending.clear();
        Ok(())
    }
}
