use anyhow::{ensure, Context, Result};
use std::{
    fs,
    io::{BufRead, BufReader, Read},
    path::{Component, Path, PathBuf},
};

pub fn ordinary(path: &Path) -> Result<()> {
    for p in path.ancestors().filter(|p| !p.as_os_str().is_empty()) {
        let m = fs::symlink_metadata(p)?;
        ensure!(
            !m.file_type().is_symlink(),
            "Linked path skipped: {}",
            p.display()
        );
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            ensure!(
                m.file_attributes() & 0x400 == 0,
                "Reparse point skipped: {}",
                p.display()
            );
        }
    }
    Ok(())
}
pub fn directory(p: &Path) -> Result<PathBuf> {
    ordinary(p)?;
    ensure!(p.is_dir(), "Expected directory");
    Ok(p.canonicalize()?)
}
pub fn path_text(p: &Path) -> Result<&str> {
    p.to_str().context("Unsupported non-Unicode path")
}
pub fn leaf(s: &str) -> bool {
    !s.is_empty()
        && !s.contains(['/', '\\', ':', '\0'])
        && !s.ends_with(['.', ' '])
        && matches!(Path::new(s).components().next(), Some(Component::Normal(_)))
        && Path::new(s).components().count() == 1
}
fn literal(line: &str, key: &str) -> Option<String> {
    let (lhs, rhs) = line.split_once('=')?;
    if lhs.trim() != format!("define config.{key}") {
        return None;
    }
    let mut rhs = rhs.trim();
    if let Some(inner) = rhs.strip_prefix("_(").and_then(|x| x.strip_suffix(')')) {
        rhs = inner.trim()
    }
    let q = rhs.chars().next()?;
    if !matches!(q, '\'' | '"') {
        return None;
    }
    let s = rhs.strip_prefix(q)?.strip_suffix(q)?;
    (!s.is_empty() && !s.contains([q, '\\']) && s.len() < 256).then(|| s.to_owned())
}
#[derive(serde::Serialize)]
pub struct SaveEvidence {
    pub path: PathBuf,
    pub confidence: &'static str,
    pub provenance: &'static str,
    pub persistent: bool,
    pub slots: usize,
}
pub struct Detection {
    pub engine: &'static str,
    pub title: String,
    pub version: Option<String>,
    pub launcher: Option<PathBuf>,
    pub expected_save: Option<PathBuf>,
    pub play_candidate: Option<PathBuf>,
    pub fingerprint: Option<String>,
    pub namespace: Option<String>,
    pub version_evidence: Vec<serde_json::Value>,
    pub version_source: &'static str,
    pub version_confidence: &'static str,
    pub suggestions: Vec<PathBuf>,
    pub saves: Vec<PathBuf>,
    pub evidence: Vec<SaveEvidence>,
    pub launchers: Vec<PathBuf>,
    pub coverage: &'static str,
    pub title_source: &'static str,
}
// A bounded content sample is a review hint. A match never assigns identity.
fn signature(game: &Path) -> Result<Option<String>> {
    use sha2::{Digest, Sha256};
    use std::io::{Seek, SeekFrom};
    for name in [
        "scripts.rpa",
        "script.rpa",
        "archive.rpa",
        "script.rpyc",
        "options.rpyc",
        "options.rpy",
    ] {
        let path = game.join(name);
        if !path.is_file() {
            continue;
        }
        ordinary(&path)?;
        let mut file = fs::File::open(path)?;
        let size = file.metadata()?.len();
        let mut hasher = Sha256::new();
        hasher.update(size.to_le_bytes());
        std::io::copy(&mut (&mut file).take(4096), &mut hasher)?;
        if size > 4096 {
            file.seek(SeekFrom::Start(size - 4096))?;
            std::io::copy(&mut file.take(4096), &mut hasher)?;
        }
        return Ok(Some(format!("{:x}", hasher.finalize())));
    }
    Ok(None)
}
pub fn embedded_parent(path: &Path, detected: &Detection) -> Option<PathBuf> {
    if !path.ends_with("Contents/Resources/autorun") {
        return None;
    }
    let app = path.ancestors().nth(3)?;
    let parent = app.parent()?;
    if !app
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("app"))
    {
        return None;
    }
    let stem = app.file_stem()?.to_str()?;
    let launcher = ["exe", "sh", "py"]
        .into_iter()
        .map(|ext| parent.join(format!("{stem}.{ext}")))
        .any(|p| p.is_file() && ordinary(&p).is_ok());
    if !launcher {
        return None;
    }
    let outer = detect(parent, None).ok()??;
    let embedded_launcher = ["py", "sh"].iter().any(|ext| {
        let p = path.join(format!("{stem}.{ext}"));
        p.is_file() && ordinary(&p).is_ok()
    });
    let versions_agree =
        outer.version.is_none() || detected.version.is_none() || outer.version == detected.version;
    ((outer.title == detected.title || embedded_launcher)
        && versions_agree
        && outer.fingerprint.is_some()
        && outer.fingerprint == detected.fingerprint)
        .then(|| parent.to_owned())
}
pub fn external_base() -> Option<PathBuf> {
    if cfg!(windows) {
        dirs::data_dir().map(|p| p.join("RenPy"))
    } else if cfg!(target_os = "macos") {
        dirs::home_dir().map(|p| p.join("Library/RenPy"))
    } else {
        dirs::home_dir().map(|p| p.join(".renpy"))
    }
}
pub fn detect(p: &Path, external: Option<&Path>) -> Result<Option<Detection>> {
    let env = std::env::var_os("RENPY_PATH_TO_SAVES").map(PathBuf::from);
    detect_with_env(p, external, env.as_deref())
}
pub(super) fn detect_with_env(
    p: &Path,
    external: Option<&Path>,
    env: Option<&Path>,
) -> Result<Option<Detection>> {
    let game = p.join("game");
    if !game.is_dir() || !p.join("renpy").is_dir() {
        return Ok(None);
    }
    ordinary(&game)?;
    ordinary(&p.join("renpy"))?;
    if ![
        "bootstrap.py",
        "__init__.py",
        "common/00start.rpy",
        "common/00start.rpyc",
    ]
    .iter()
    .any(|marker| {
        let marker = p.join("renpy").join(marker);
        marker.is_file() && ordinary(&marker).is_ok()
    }) {
        return Ok(None);
    }
    // A runtime and a save folder can sit in an organizing directory. Require
    // direct game content so its independently packaged children are still scanned.
    if !fs::read_dir(&game)?.filter_map(Result::ok).any(|item| {
        let path = item.path();
        matches!(
            path.extension().and_then(|ext| ext.to_str()),
            Some("rpy" | "rpyc" | "rpa")
        ) && item.file_type().is_ok_and(|ty| ty.is_file())
            && ordinary(&path).is_ok()
    }) {
        return Ok(None);
    }
    let mut title = None;
    let mut direct_versions = std::collections::BTreeSet::new();
    let mut dynamic_version = false;
    let mut template_version = false;
    let mut explicit_version = false;
    let mut save = None;
    let mut custom_savedir = false;
    let mut local_only = false;
    let options = game.join("options.rpy");
    if options.is_file() {
        ordinary(&options)?;
        let mut delimiter = None;
        let mut template_comment = false;
        for line in BufReader::new(fs::File::open(options)?.take(512 * 1024))
            .lines()
            .map_while(Result::ok)
        {
            let below_template_comment = template_comment;
            if !line.trim().is_empty() {
                template_comment =
                    delimiter.is_none() && line.trim() == "## The version of the game.";
            }
            if super::version_audit::inside_text(&line, &mut delimiter) {
                continue;
            }
            if let Some((lhs, rhs)) = line.split_once('=') {
                custom_savedir |= lhs.trim().ends_with("config.savedir");
                if lhs.trim() == "define config.save_directory" {
                    local_only = rhs.trim() == "None";
                    save = literal(&line, "save_directory");
                }
            }
            title = literal(&line, "name").or(title);
            if line.trim_start().starts_with("define config.version") && line.contains('=') {
                if let Some(v) = super::version_audit::declared(&line, "define config.version") {
                    let stock = below_template_comment && v == "1.0";
                    template_version |= stock;
                    explicit_version |= !stock;
                    direct_versions.insert(v);
                } else {
                    dynamic_version = true;
                }
            }
        }
    }
    let mut evidence = vec![];
    let mut add = |candidate: PathBuf, provenance| -> Result<()> {
        if candidate.is_dir() {
            let path = directory(&candidate)?;
            if !evidence.iter().any(|e: &SaveEvidence| e.path == path) {
                let files = super::play_evidence::inspect(&path, true);
                evidence.push(SaveEvidence {
                    confidence: if files.slots > 0 {
                        "recognized save slot filename"
                    } else if files.persistent {
                        "observed persistent file"
                    } else {
                        "directory convention only"
                    },
                    persistent: files.persistent,
                    slots: files.slots,
                    path,
                    provenance,
                });
            }
        }
        Ok(())
    };
    add(game.join("saves"), "game/saves")?;
    let namespace = save.filter(|s| leaf(s));
    let portable = p
        .ancestors()
        .map(|a| a.join("Ren'Py Data"))
        .find(|b| b.is_dir());
    let env = env.filter(|p| p.is_absolute());
    let mut expected_save = None;
    if let Some(name) = namespace.as_ref() {
        for (base, source) in [
            (env, "environment override"),
            (portable.as_deref(), "portable namespace"),
            (external, "platform namespace"),
        ] {
            if let Some(base) = base {
                let candidate = base.join(name);
                if expected_save.is_none() {
                    expected_save = Some(candidate.clone());
                }
                add(candidate, source)?;
            }
        }
    } else if local_only {
        expected_save = Some(game.join("saves"));
    }
    if custom_savedir {
        expected_save = None;
    }
    let coverage = if custom_savedir || !(local_only || namespace.is_some()) {
        "Effective save directory unresolved; additional locations may exist"
    } else {
        "Known static locations; runtime overrides remain possible"
    };
    let saves = evidence.iter().map(|e| e.path.clone()).collect();
    let mac_bundle = cfg!(target_os = "macos") && p.ends_with("Contents/Resources/autorun");
    let launch_dir = if mac_bundle {
        directory(&p.parent().unwrap().parent().unwrap().join("MacOS"))?
    } else {
        p.to_owned()
    };
    ordinary(&launch_dir)?;
    let mut suggestions = vec![];
    for entry in fs::read_dir(p)? {
        let candidate = entry?.path();
        if candidate.is_dir()
            && ordinary(&candidate).is_ok()
            && candidate.join("persistent").is_file()
            && !evidence.iter().any(|e| e.path == candidate)
        {
            suggestions.push(candidate);
        }
    }
    let mut launchers = vec![];
    for item in fs::read_dir(launch_dir)? {
        let path = item?.path();
        let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_lowercase();
        if stem.starts_with("unins") || stem.ends_with("-32") || stem == "python" {
            continue;
        }
        if (mac_bundle || ext.eq_ignore_ascii_case(if cfg!(windows) { "exe" } else { "sh" }))
            && path.is_file()
            && ordinary(&path).is_ok()
        {
            launchers.push(path)
        }
    }
    launchers.sort();
    let paired: Vec<_> = launchers
        .iter()
        .filter(|exe| exe.with_extension("py").is_file())
        .collect();
    let launcher = if paired.len() == 1 {
        Some(paired[0].clone())
    } else if launchers.len() == 1 {
        launchers.first().cloned()
    } else {
        None
    };
    let direct_conflict =
        direct_versions.len() > 1 || (dynamic_version && !direct_versions.is_empty());
    let direct = if direct_conflict {
        None
    } else {
        direct_versions.pop_first()
    };
    let template_only = template_version && !explicit_version && direct.as_deref() == Some("1.0");
    let static_info = if direct.is_none() {
        super::version_audit::loose(&game)
    } else {
        Default::default()
    };
    let loose_version = static_info.version;
    title = title.or(static_info.title);
    let build = super::version_audit::packaged(&game).filter(|(name, _)| {
        title.as_deref().is_none_or(|local| {
            super::metadata::identity_key(local) == super::metadata::identity_key(name)
        })
    });
    let build_version = build.as_ref().map(|(_, version)| version.clone());
    let conflict = direct_conflict
        || static_info.conflict
        || build_version.as_ref().is_some_and(|build| {
            direct
                .as_ref()
                .or(loose_version.as_ref())
                .is_some_and(|script| {
                    super::metadata::compare(build, script) != Some(std::cmp::Ordering::Equal)
                })
        });
    let primary = p
        .file_name()
        .and_then(|s| s.to_str())
        .and_then(super::metadata::package)
        .map(|entry| (entry, "package folder (probable)"))
        .or_else(|| {
            if p.ends_with("Contents/Resources/autorun") {
                return super::metadata::package(p.ancestors().nth(3)?.file_name()?.to_str()?)
                    .map(|entry| (entry, "app bundle name (probable)"));
            }
            p.parent()?
                .file_name()?
                .to_str()
                .and_then(super::metadata::package)
                .map(|entry| (entry, "wrapper folder (probable)"))
        });
    let launcher_label = launcher.as_ref().and_then(|exe| {
        let (name, version) = super::metadata::package(exe.file_name()?.to_str()?)?;
        let helper = name.split(|c: char| !c.is_alphanumeric()).any(|word| {
            ["patcher", "installer", "updater", "crashhandler"]
                .iter()
                .any(|v| word.eq_ignore_ascii_case(v))
        });
        let matches = title.as_ref().is_none_or(|local| {
            let key = super::metadata::identity_key(&name);
            key == super::metadata::identity_key(local)
                || primary
                    .as_ref()
                    .is_some_and(|((package, _), _)| key == super::metadata::identity_key(package))
        });
        (!helper && matches).then_some(((name, version), "launcher filename (probable)"))
    });
    let associated_launcher = launcher_label
        .as_ref()
        .zip(primary.as_ref())
        .filter(|(((exe, _), _), ((folder, _), _))| {
            super::metadata::identity_key(exe) == super::metadata::identity_key(folder)
                || title.as_ref().is_some_and(|local| {
                    super::metadata::identity_key(exe) == super::metadata::identity_key(local)
                })
        })
        .map(|(((_, version), _), _)| version.clone());
    let packaged = primary.or(launcher_label);
    let title_source = if title.is_some() {
        "literal config.name"
    } else if build.is_some() {
        "Ren'Py packaged build manifest"
    } else if launcher.is_some() {
        "launcher stem"
    } else if packaged.is_some() {
        "package name"
    } else {
        "directory name"
    };
    let title = title
        .or_else(|| build.map(|(name, _)| name))
        .or_else(|| launcher.as_ref()?.file_stem()?.to_str().map(str::to_string))
        .or_else(|| packaged.as_ref().map(|((title, _), _)| title.clone()))
        .unwrap_or_else(|| {
            p.file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        });
    let mut version_evidence = vec![];
    let log = super::metadata::log_version(p);
    let (package_version, package_source) = packaged.map_or(
        (None, "package folder (probable)"),
        |((_, version), source)| (Some(version), source),
    );
    let about = static_info.about;
    let launcher_version = ((direct.is_none() || template_only)
        && loose_version.is_none()
        && (build_version.is_none() || template_only)
        && !conflict)
        .then(|| {
            launcher
                .as_deref()
                .and_then(|path| super::version_audit::launcher_version(path, &title))
        })
        .flatten();
    let probable = [
        about.as_deref(),
        launcher_version.as_deref(),
        package_version.as_deref(),
        associated_launcher.as_deref(),
    ];
    let disagree = probable.iter().flatten().any(|a| {
        probable
            .iter()
            .flatten()
            .any(|b| a != b && super::metadata::compare(a, b) != Some(std::cmp::Ordering::Equal))
    });
    for (value, source, confidence) in [
        (
            &direct,
            if template_only {
                "Ren'Py starter template config.version"
            } else {
                "literal config.version"
            },
            if template_only {
                "template"
            } else {
                "verified"
            },
        ),
        (&loose_version, "loose script config.version", "verified"),
        (
            &build_version,
            "Ren'Py packaged build manifest",
            if template_only && !conflict {
                "template"
            } else {
                "verified"
            },
        ),
        (&about, "static About label", "probable"),
        (&launcher_version, "launcher product version", "probable"),
        (&package_version, package_source, "probable"),
        (
            &associated_launcher,
            "launcher filename (probable)",
            "probable",
        ),
        (&log, "existing runtime log", "historical"),
    ] {
        if let Some(v) = value {
            version_evidence
                .push(serde_json::json!({"version":v,"source":source,"confidence":confidence}));
        }
    }
    let (version, version_source, version_confidence) = if conflict {
        (None, "conflicting installed metadata", "unresolved")
    } else if direct.is_some() && !template_only {
        (direct, "literal config.version", "verified")
    } else if loose_version.is_some() {
        (loose_version, "loose script config.version", "verified")
    } else if build_version.is_some() && !template_only {
        (build_version, "Ren'Py packaged build manifest", "verified")
    } else if disagree {
        (None, "conflicting installed metadata", "unresolved")
    } else if about.is_some() {
        (about, "static About label", "probable")
    } else if launcher_version.is_some() {
        (launcher_version, "launcher product version", "probable")
    } else if package_version.is_some() {
        (package_version, package_source, "probable")
    } else if template_only {
        (
            None,
            "Uncorroborated Ren'Py starter template version",
            "unresolved",
        )
    } else {
        (None, "unresolved", "unresolved")
    };
    Ok(Some(Detection {
        engine: "Ren'Py",
        version_source,
        version_confidence,
        version_evidence,
        suggestions,
        namespace,
        fingerprint: signature(&game)?,
        expected_save,
        play_candidate: None,
        title,
        version,
        launcher,
        saves,
        evidence,
        launchers,
        coverage,
        title_source,
    }))
}
