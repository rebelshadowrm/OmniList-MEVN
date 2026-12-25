//! First installs are separate from moves and replacements. A pending container
//! does not become visible to the scanner until the user accepts its contents.
use super::*;
use cleanup::{digest, size_of, within};
use lifecycle::{check_space, stage_release, staging_size, tree};
use preservation::hash;
use rusqlite::{Transaction, TransactionBehavior};

struct Package {
    source: PathBuf,
    root: PathBuf,
    digest: String,
    receipt: String,
    bytes: u64,
    staging: u64,
    free: u64,
}
struct Reviewed {
    root: PathBuf,
    path: PathBuf,
    detection: renpy::Detection,
    summary: Value,
}
impl Library {
    fn first_package(&self, source: &Path, root: &Path) -> Result<Package> {
        lifecycle::selected_zip(source)?;
        ordinary(source)?;
        let source = source.canonicalize()?;
        ensure!(
            source.is_file()
                && source
                    .extension()
                    .is_some_and(|e| e.eq_ignore_ascii_case("zip")),
            "Choose one downloaded ZIP"
        );
        let root = directory(root)?;
        self.check_volume(path_text(&root)?, None)?;
        let registered: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM root WHERE path=?1 AND
            NOT EXISTS(SELECT 1 FROM root_settings WHERE path=?1 AND role='backup'))",
            [path_text(&root)?],
            |r| r.get(0),
        )?;
        ensure!(registered, "Choose a registered game directory");
        ensure!(
            !self.inside_installation(&root)? && !self.inside_installation(&source)?,
            "Choose a separate ZIP and a destination outside existing games"
        );
        let store = self.backup_root()?;
        for base in [Some(&self.home), store.as_ref(), self.external.as_ref()]
            .into_iter()
            .flatten()
        {
            ensure!(
                !within(&source, base) && !within(&root, base) && !within(base, &root),
                "Keep games, ZIPs, save locations and backup storage separate"
            );
        }
        for raw in self.strings(
            "SELECT path FROM save_location UNION SELECT path FROM manual_save
            UNION SELECT path FROM historical_save UNION SELECT path FROM retained
            UNION SELECT container FROM managed UNION SELECT container FROM zip_install",
            [],
        )? {
            ensure!(
                !within(&source, Path::new(&raw)) && !within(&root, Path::new(&raw)),
                "Choose a separate destination and ZIP outside save and managed directories"
            );
        }
        let staging = staging_size(&source)?;
        let (bytes, source_digest) = hash(&source)?;
        let receipt = digest(&(&source, &root, &source_digest, staging))?;
        let free = fs2::available_space(&root)?;
        Ok(Package {
            source,
            root,
            digest: source_digest,
            receipt,
            bytes,
            staging,
            free,
        })
    }

    pub(super) fn preview_zip(&self, source: &Path, root: &Path) -> Result<Value> {
        let p = self.first_package(source, root)?;
        Ok(
            json!({"source":p.source,"root":p.root,"sourceBytes":p.bytes,"sourceDigest":p.digest,"stagingBytes":p.staging,
            "availableBytes":p.free,"canStage":p.free>=p.staging,"reviewDigest":p.receipt}),
        )
    }

    pub(super) fn stage_zip(&self, source: &Path, root: &Path, expected: &str) -> Result<Value> {
        let p = self.first_package(source, root)?;
        self.stage_first_package(p, expected)
    }

    fn stage_first_package(&self, p: Package, expected: &str) -> Result<Value> {
        self.stage_first_as(p, expected, &id())
    }

    pub(super) fn stage_zip_as(&self,source:&Path,root:&Path,expected:&str,operation:&str)->Result<Value>{
        self.stage_first_as(self.first_package(source, root)?,expected,operation)
    }

    fn stage_first_as(&self, p: Package, expected: &str, operation:&str) -> Result<Value> {
        ensure!(
            p.receipt == expected,
            "The package or destination changed. Preview again."
        );
        check_space(p.staging, p.free)?;
        let container = p.root.join(format!("OmniList-{operation}"));
        let inserted = self.db.execute(
            "INSERT INTO zip_install(id,root,source,source_digest,container,state)
            SELECT ?1,?2,?3,?4,?5,'staging'
            WHERE NOT EXISTS(SELECT 1 FROM zip_install z WHERE z.source_digest=?4 AND
              (z.state IN ('staging','ready') OR (z.state='active' AND NOT EXISTS(
                SELECT 1 FROM removed_installation i JOIN removal r ON i.operation=r.id
                WHERE i.installation=z.installation AND r.state='purged'))))",
            params![
                operation,
                path_text(&p.root)?,
                path_text(&p.source)?,
                p.digest,
                path_text(&container)?
            ],
        )?;
        ensure!(
            inserted == 1,
            "This ZIP is already staged or installed. Review the existing copy first."
        );
        let mut created = false;
        let result = (|| -> Result<Value> {
            ensure!(directory(&p.root)? == p.root, "The destination changed");
            fs::create_dir(&container)?;
            created = true;
            let (staging, path, d) = stage_release(
                &p.source,
                &container,
                self.external.as_deref(),
                Some(&p.digest),
            )?;
            let proof = tree(&container, None)?;
            ensure!(
                self.db.execute(
                    "UPDATE zip_install SET state='ready',destination=?,tree_digest=?
                WHERE id=? AND state='staging'",
                    params![path_text(&path)?, proof, operation]
                )? == 1,
                "The staging request is no longer active"
            );
            let _ = staging.keep();
            Ok(json!({"operation":operation,"title":d.title,"version":d.version}))
        })();
        if result.is_err() {
            if created {
                let _ = fs::remove_dir(&container);
            }
            self.db.execute(
                "UPDATE zip_install SET state='failed' WHERE id=? AND state='staging'",
                [&operation],
            )?;
        }
        result
    }

    pub(super) fn zip_installations(&self) -> Result<Value> {
        let mut q = self.db.prepare(
            "SELECT id,root,source,container,state,created FROM zip_install
            WHERE state IN ('staging','ready','failed') ORDER BY created DESC,id",
        )?;
        let rows=q.query_map([],|r| Ok(json!({"operation":r.get::<_,String>(0)?,
            "root":r.get::<_,String>(1)?,"source":r.get::<_,String>(2)?,
            "container":r.get::<_,String>(3)?,"state":r.get::<_,String>(4)?,"created":r.get::<_,String>(5)?})))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json!(rows))
    }

    pub(super) fn abandon_zip(&self, operation: &str) -> Result<Value> {
        ensure!(
            self.db.execute(
                "UPDATE zip_install SET state='abandoned'
            WHERE id=? AND state IN ('ready','failed','staging')",
                [operation]
            )? == 1,
            "This staging request is already closed"
        );
        self.db.execute("UPDATE release_download SET state='abandoned' WHERE operation=? AND state IN ('staging','ready')",[operation])?;
        Ok(json!(true))
    }

    fn recheck_zip(&self, operation: &str) -> Result<Reviewed> {
        let (root,source,original,container,path,proof)=self.db.query_row(
            "SELECT root,source,source_digest,container,destination,tree_digest FROM zip_install
             WHERE id=? AND state='ready'",[operation],|r|Ok((PathBuf::from(r.get::<_,String>(0)?),
             PathBuf::from(r.get::<_,String>(1)?),r.get::<_,String>(2)?,PathBuf::from(r.get::<_,String>(3)?),
             PathBuf::from(r.get::<_,String>(4)?),r.get::<_,String>(5)?))).optional()?.context("No pending ZIP to install")?;
        let p = self.first_package(&source, &root)?;
        ensure!(
            p.digest == original && p.source == source && p.root == root,
            "The download or destination changed. Keep the original and stage again."
        );
        ensure!(
            container == root.join(format!("OmniList-{operation}"))
                && directory(&container)? == container
                && directory(&path)? == path
                && path.starts_with(&container)
                && path != container,
            "The staging location changed"
        );
        self.check_closed("", &container)?;
        let bytes = size_of(&container)?;
        ensure!(
            tree(&container, None)? == proof,
            "The extracted files changed. Keep this staged copy separate."
        );
        let d = renpy::detect(&path, self.external.as_deref())?
            .context("The staged game is no longer supported")?;
        let mut locations = d.saves.clone();
        if let Some(expected) = &d.expected_save {
            if !locations.contains(expected) {
                locations.push(expected.clone());
            }
        }
        self.check_save_ownership("", "", &container, &locations)?;
        let mut saves = vec![];
        for save in &d.saves {
            ensure!(
                directory(save)? == *save
                    && !within(save, &self.home)
                    && !self
                        .backup_root()?
                        .is_some_and(|store| within(save, &store)),
                "A save location overlaps application or backup storage"
            );
            saves.push((save, size_of(save)?, tree(save, None)?));
        }
        let mut summary = json!({"operation":operation,"source":source,"root":root,"destination":path,"title":d.title,
            "version":d.version,"engine":d.engine,"launcher":d.launcher,"bytes":bytes,"saves":d.saves,
            "expectedSave":d.expected_save,"coverage":d.coverage});
        summary["reviewDigest"] = json!(digest(&(&summary, proof, original, saves))?);
        Ok(Reviewed {
            root,
            path,
            detection: d,
            summary,
        })
    }

    pub(super) fn review_zip(&self, operation: &str) -> Result<Value> {
        Ok(self.recheck_zip(operation)?.summary)
    }
    pub(super) fn install_zip(
        &self,
        operation: &str,
        review: &str,
        approved: bool,
    ) -> Result<Value> {
        ensure!(
            approved,
            "Review the extracted game and save locations before installing"
        );
        let tx = Transaction::new_unchecked(&self.db, TransactionBehavior::Immediate)?;
        let r = self.recheck_zip(operation)?;
        ensure!(
            r.summary["reviewDigest"] == review,
            "Review this installation again. Its files or saves changed."
        );
        let d = r.detection;
        let (installation, media) =
            Self::new_installation(&tx, path_text(&r.path)?, path_text(&r.root)?, &d.title)?;
        tx.execute(
            "UPDATE installation SET available=1,version=?,launcher=? WHERE id=?",
            params![
                d.version,
                d.launcher.as_deref().map(path_text).transpose()?,
                installation
            ],
        )?;
        Self::observe(&tx, &installation, &d)?;
        let media = self.complete_download(operation,&installation,&media,&d,false)?;
        ensure!(
            tx.execute(
                "UPDATE zip_install SET state='active',installation=? WHERE id=? AND state='ready'",
                params![installation, operation]
            )? == 1,
            "This staging request changed"
        );
        tx.commit()?;
        Ok(json!({"installation":installation,"media":media,"destination":r.path}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn insufficient_space_never_reserves_or_extracts_a_download() -> Result<()> {
        let scratch = tempfile::tempdir_in(std::env::temp_dir().canonicalize()?)?;
        let games = scratch.path().join("games");
        fs::create_dir(&games)?;
        let mut db = Library::open_with_external(&scratch.path().join("data"), None)?;
        db.execute(Request::Register {
            path: games.clone(),
        })?;
        let zip = scratch.path().join("download.zip");
        let mut archive = zip::ZipWriter::new(fs::File::create(&zip)?);
        archive.start_file(
            "game/contents.bin",
            zip::write::SimpleFileOptions::default(),
        )?;
        archive.write_all(b"test package")?;
        archive.finish()?;
        let before = hash(&zip)?;
        let mut package = db.first_package(&zip, &games)?;
        let receipt = package.receipt.clone();
        package.free = package.staging - 1;
        let error = db.stage_first_package(package, &receipt).unwrap_err();
        assert!(error.to_string().contains("Insufficient free space"));
        assert_eq!(db.zip_installations()?, json!([]));
        assert_eq!(fs::read_dir(games)?.count(), 0);
        assert_eq!(before, hash(&zip)?);
        Ok(())
    }
}
