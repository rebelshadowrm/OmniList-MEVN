use anyhow::{ensure, Context, Result};
use std::{
    fs,
    io::{BufRead, BufReader, Cursor, Read},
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
pub(super) fn display_fallback(name: &str) -> &str {
    let trimmed = name.trim_start_matches('_').trim_start();
    if trimmed.is_empty() {
        name
    } else {
        trimmed
    }
}
pub(super) fn manifest_title<'a>(name: &'a str, version: &str) -> &'a str {
    let version = version.strip_prefix(['v', 'V']).unwrap_or(version);
    let Some((prefix, tail)) = name.rsplit_once(char::is_whitespace) else {
        return name;
    };
    let title = if tail
        .strip_prefix(['v', 'V'])
        .is_some_and(|tail| tail.eq_ignore_ascii_case(version))
    {
        prefix.trim_end()
    } else if tail.eq_ignore_ascii_case(version) {
        let Some((title, marker)) = prefix.trim_end().rsplit_once(char::is_whitespace) else {
            return name;
        };
        if !marker.eq_ignore_ascii_case("version") {
            return name;
        }
        title.trim_end()
    } else {
        return name;
    };
    if !title.is_empty()
        && super::metadata::package(name)
            .is_some_and(|(_, parsed)| parsed.eq_ignore_ascii_case(version))
    {
        title
    } else {
        name
    }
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
    if key == "name" && rhs.trim_start().starts_with('(') {
        return super::version_audit::declared(line.trim_start(), "define config.name");
    }
    literal_expression(rhs)
}

pub(super) fn literal_expression(rhs: &str) -> Option<String> {
    let mut rhs = rhs.trim();
    if let Some(inner) = rhs.strip_prefix("_(").and_then(|x| x.strip_suffix(')')) {
        rhs = inner.trim()
    }
    let q = rhs.chars().next()?;
    if !matches!(q, '\'' | '"') {
        return None;
    }
    let s = rhs.strip_prefix(q)?.strip_suffix(q)?;
    (!s.trim().is_empty() && !s.contains([q, '\\']) && s.len() < 256).then(|| s.to_owned())
}

fn compiled_title_is_incomplete(title: &str, launcher: Option<&str>) -> bool {
    let title = title.trim_end();
    let Some(prefix) = title
        .strip_suffix("...")
        .or_else(|| title.strip_suffix('…'))
    else {
        return false;
    };
    let prefix = super::metadata::identity_key(prefix);
    prefix.is_empty()
        || launcher.is_some_and(|name| {
            let name = super::metadata::identity_key(name);
            name.len() > prefix.len() && name.starts_with(&prefix)
        })
}

fn preserves_search_edition(title: &str, local: &str) -> bool {
    static EDITION: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let edition = EDITION.get_or_init(|| {
        regex::Regex::new(
            r"(?i)(?:remaster(?:ed)?|remake|demo|beta|preview|extras|(?:chapter|episode|season|part)[-_ .]*\d+(?:[.-]\d+)*|prologue|epilogue)(?:$|[^\p{L}\p{N}])",
        )
        .unwrap()
    });
    let markers: Vec<_> = edition
        .find_iter(title)
        .map(|m| super::metadata::identity_key(m.as_str()))
        .collect();
    edition
        .find_iter(local)
        .all(|m| markers.contains(&super::metadata::identity_key(m.as_str())))
}

#[cfg(test)]
#[test]
fn compiled_ellipsis_only_loses_to_a_more_specific_launcher() {
    assert!(compiled_title_is_incomplete(
        "Voyage of...",
        Some("VoyageOfNora")
    ));
    assert!(compiled_title_is_incomplete(
        "Voyage of…  ",
        Some("VoyageOfNora")
    ));
    assert!(compiled_title_is_incomplete("…", None));
    assert!(!compiled_title_is_incomplete(
        "Voyage of…",
        Some("VoyageOf")
    ));
    assert!(!compiled_title_is_incomplete(
        "Voyage of…",
        Some("IslandDemo")
    ));
    assert!(!compiled_title_is_incomplete(
        "Voyage of Nora",
        Some("VoyageOfNoraPublic")
    ));
}
#[derive(serde::Serialize)]
pub struct SaveEvidence {
    pub path: PathBuf,
    pub confidence: &'static str,
    pub provenance: &'static str,
    pub persistent: bool,
    pub slots: usize,
    pub state: &'static str,
}
pub struct Detection {
    pub engine: &'static str,
    pub title: String,
    pub catalog_title_hint: Option<String>,
    pub(super) file_identity: super::file_identity::FileIdentity,
    pub version: Option<String>,
    pub launcher: Option<PathBuf>,
    pub expected_save: Option<PathBuf>,
    pub primary_save: Option<PathBuf>,
    pub play_candidate: Option<PathBuf>,
    pub fingerprint: Option<String>,
    pub namespace: Option<String>,
    pub namespace_source: Option<&'static str>,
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
        "scripts.pea",
    ] {
        let path = game.join(name);
        if name == "scripts.pea" && !pea::scripts(&path) {
            continue;
        }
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

mod pea;

fn renpy_bootstrap_script(path: &Path) -> bool {
    super::version_audit::bounded_text(path, 64 * 1024).is_some_and(|script| {
        script
            .lines()
            .any(|line| line.trim_start().starts_with("renpy.bootstrap.bootstrap("))
    })
}

#[cfg(windows)]
fn windows_x86_launcher(root: &Path, path: &Path) -> bool {
    const I386: u16 = 0x014c;
    let Some(stem) = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .and_then(|stem| stem.strip_suffix("-32"))
    else {
        return false;
    };
    leaf(stem)
        && super::engines::pe_machine(path) == Some(I386)
        && renpy_bootstrap_script(&root.join(format!("{stem}.py")))
        && ["lib/windows-i686", "lib/py2-windows-i686"]
            .into_iter()
            .any(|path| {
                ["python.exe", "pythonw.exe"].into_iter().any(|name| {
                    super::engines::pe_machine(&root.join(path).join(name)) == Some(I386)
                })
            })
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
fn nested_scripts_have_entry_point(root: &Path, game: &Path) -> Result<bool> {
    // Accept the conventional script folders only with a distribution entry point.
    // Saves, translations, and a runtime copied beside independent packages are not enough.
    let mut has_scripts = false;
    for entry in fs::read_dir(game)?.filter_map(Result::ok) {
        let name = entry.file_name();
        if !(name.eq_ignore_ascii_case("script") || name.eq_ignore_ascii_case("scripts")) {
            continue;
        }
        let path = entry.path();
        if !path.is_dir() || ordinary(&path).is_err() {
            continue;
        }
        has_scripts = walkdir::WalkDir::new(path)
            .min_depth(1)
            .max_depth(3)
            .follow_links(false)
            .into_iter()
            .filter_entry(|entry| {
                !entry.file_type().is_dir()
                    || (!["tl", "saves", "cache"]
                        .iter()
                        .any(|name| entry.file_name().eq_ignore_ascii_case(name))
                        && ordinary(entry.path()).is_ok())
            })
            .take(4096)
            .filter_map(Result::ok)
            .any(|file| {
                let path = file.path();
                path.extension().is_some_and(|ext| {
                    ext.eq_ignore_ascii_case("rpy") || ext.eq_ignore_ascii_case("rpyc")
                }) && file.file_type().is_file()
                    && ordinary(path).is_ok()
            });
        if has_scripts {
            break;
        }
    }
    Ok(has_scripts
        && fs::read_dir(root)?
            .take(128)
            .filter_map(Result::ok)
            .any(|entry| {
                let path = entry.path();
                path.extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("py"))
                    && renpy_bootstrap_script(&path)
            }))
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
    // A runtime and a save folder can sit in an organizing directory. Require game content.
    if !fs::read_dir(&game)?.filter_map(Result::ok).any(|item| {
        let path = item.path();
        matches!(
            path.extension().and_then(|ext| ext.to_str()),
            Some("rpy" | "rpyc" | "rpa")
        ) && item.file_type().is_ok_and(|ty| ty.is_file())
            && ordinary(&path).is_ok()
    }) && !pea::distribution(p, &game) && !nested_scripts_have_entry_point(p, &game)?
    {
        return Ok(None);
    }
    let mut title = None;
    let mut direct_versions = std::collections::BTreeSet::new();
    let mut dynamic_version = false;
    let mut template_version = false;
    let mut explicit_version = false;
    let options = game.join("options.rpy");
    let mut packed_save = super::version_audit::StaticMetadata::default();
    let packed_options = fs::symlink_metadata(&options)
        .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
        .then(|| super::renpy_archive::options(&game))
        .flatten();
    let source: Option<Box<dyn BufRead>> = if options.is_file() {
        ordinary(&options)?;
        Some(Box::new(BufReader::new(
            fs::File::open(options)?.take(512 * 1024),
        )))
    } else {
        packed_options
            .as_ref()
            .and_then(|options| options.source.as_deref())
            .map(|source| Box::new(Cursor::new(source.as_bytes())) as Box<dyn BufRead>)
    };
    let packed = packed_options
        .as_ref()
        .is_some_and(|options| options.source.is_some());
    if let Some(source) = source {
        let mut delimiter = None;
        let mut template_comment = false;
        for line in source.lines().map_while(Result::ok) {
            let line = line.trim_start_matches('\u{feff}');
            let below_template_comment = template_comment;
            if !line.trim().is_empty() {
                template_comment =
                    delimiter.is_none() && line.trim() == "## The version of the game.";
            }
            if super::version_audit::inside_text(line, &mut delimiter) {
                continue;
            }
            if packed {
                packed_save.observe_save_config(line);
            }
            title = literal(line, "name").or(title);
            if line.trim_start().starts_with("define config.version") && line.contains('=') {
                if let Some(v) = super::version_audit::declared(line, "define config.version") {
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
    let mut loose = super::version_audit::loose(&game);
    let has_packed_namespace = !packed_save.save_directories.is_empty();
    loose.save_directories.extend(packed_save.save_directories);
    loose.custom_save |= packed_save.custom_save;
    let save_is_static = !loose.custom_save && loose.save_directories.len() == 1;
    let namespace = if save_is_static {
        loose.save_directories.pop_first().flatten()
    } else {
        None
    };
    let namespace_source = namespace.as_ref().map(|_| {
        if has_packed_namespace {
            "RPA options.rpy"
        } else {
            "loose Ren’Py script"
        }
    });
    let local_only = save_is_static && namespace.is_none();
    let mut evidence = vec![];
    let mut inaccessible = false;
    let mut add = |candidate: PathBuf, provenance| {
        if let Ok(path) = directory(&candidate) {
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
                    state: if files.incomplete {
                        "incomplete"
                    } else if files.slots > 0 || files.persistent {
                        "observed"
                    } else if files.opaque_slot {
                        "unverified"
                    } else {
                        "no save data found"
                    },
                    path,
                    provenance,
                });
            }
        } else if !fs::symlink_metadata(&candidate)
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
        {
            inaccessible = true;
        }
    };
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
                add(candidate, source);
            }
        }
    } else if local_only {
        expected_save = Some(game.join("saves"));
    }
    add(game.join("saves"), "game/saves");
    let observed = evidence
        .iter()
        .filter(|location| location.state == "observed");
    let external_count = observed
        .clone()
        .filter(|location| location.provenance != "game/saves")
        .count();
    let incomplete = inaccessible
        || evidence
            .iter()
            .any(|location| location.state == "incomplete");
    let primary_save = if save_is_static && !incomplete && external_count <= 1 {
        // A populated local folder is still an alternate when the package
        // declares an external namespace that cannot be corroborated.
        observed
            .filter(|location| local_only || location.provenance != "game/saves")
            .map(|location| location.path.clone())
            .next()
    } else {
        None
    };
    let coverage = if !save_is_static {
        "Effective save directory unresolved; additional locations may exist"
    } else if incomplete {
        "Save discovery incomplete; one or more locations could not be fully checked"
    } else if external_count > 1 {
        "Multiple external locations contain saves; the main location is uncertain"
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
    #[cfg(windows)]
    let mut x86_launchers = vec![];
    for item in fs::read_dir(launch_dir)? {
        let path = item?.path();
        let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_lowercase();
        if stem.starts_with("unins") || stem == "python" {
            continue;
        }
        if stem.ends_with("-32") {
            #[cfg(windows)]
            if ext.eq_ignore_ascii_case("exe") {
                x86_launchers.push(path);
            }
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
    let direct_source = if packed {
        "RPA options.rpy config.version"
    } else {
        "literal config.version"
    };
    let static_info = if direct.is_none() || packed {
        &loose
    } else {
        &super::version_audit::StaticMetadata::default()
    };
    let loose_version = static_info.version.clone();
    title = title.or_else(|| static_info.title.clone());
    let build = super::version_audit::packaged(&game).filter(|(name, version)| {
        title.as_deref().is_none_or(|local| {
            let key = super::metadata::identity_key(local);
            key == super::metadata::identity_key(name)
                || key == super::metadata::identity_key(manifest_title(name, version))
        })
    });
    let build_version = build.as_ref().map(|(_, version)| version.clone());
    let conflict = direct_conflict
        || static_info.conflict
        || (packed
            && direct.is_some()
            && (static_info.dynamic
                || direct
                    .as_ref()
                    .zip(loose_version.as_ref())
                    .is_some_and(|(archive, loose)| {
                        super::metadata::compare(archive, loose) != Some(std::cmp::Ordering::Equal)
                    })))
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
    let compiled_title = if title.is_none() && build.is_none() {
        packed_options.as_ref().and_then(|archive| {
            if packed {
                let title = archive.gui_title()?;
                let no_loose_declarations =
                    ["options.rpyc", "gui.rpy", "gui.rpyc"].iter().all(|name| {
                        fs::symlink_metadata(game.join(name))
                            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
                    });
                return no_loose_declarations
                    .then(|| (title.to_owned(), "RPA gui.rpyc config.name"));
            }
            let path = game.join("options.rpyc");
            match fs::symlink_metadata(&path) {
                Ok(_) => super::renpy_compiled::file_title(&path)
                    .map(|title| (title, "loose options.rpyc config.name")),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => archive
                    .compiled_title()
                    .map(|title| (title.to_owned(), "RPA options.rpyc config.name"))
                    .or_else(|| {
                        let title = display_fallback(archive.nested_title()?);
                        let launcher = launcher.as_ref()?.file_stem()?.to_str()?;
                        let identity = super::metadata::identity_key(title);
                        (!identity.is_empty()
                            && identity == super::metadata::identity_key(launcher))
                        .then(|| (title.to_owned(), "RPA nested options.rpyc config.name"))
                    }),
                Err(_) => None,
            }
        })
    } else {
        None
    }
    .filter(|(title, source)| {
        let launcher = launcher
            .as_ref()
            .and_then(|path| path.file_stem()?.to_str());
        !compiled_title_is_incomplete(title, launcher)
            && !(*source == "loose options.rpyc config.name"
                && title.trim().eq_ignore_ascii_case("The New Game")
                && launcher.is_some_and(|name| super::metadata::identity_key(name) != "thenewgame"))
    });
    let title_source = if packed && title.is_some() {
        "RPA options.rpy config.name"
    } else if title.is_some() {
        "literal config.name"
    } else if let Some((_, source)) = &compiled_title {
        source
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
        .or_else(|| build.map(|(name, version)| manifest_title(&name, &version).to_owned()))
        .or_else(|| {
            launcher
                .as_ref()?
                .file_stem()?
                .to_str()
                .map(display_fallback)
                .map(str::to_owned)
        })
        .or_else(|| {
            packaged
                .as_ref()
                .map(|((title, _), _)| display_fallback(title).to_owned())
        })
        .unwrap_or_else(|| {
            display_fallback(&p.file_name().unwrap_or_default().to_string_lossy()).to_owned()
        });
    let catalog_title_hint = if title_source == "launcher stem"
        && fs::symlink_metadata(game.join("options.rpyc"))
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
    {
        packed_options
            .as_ref()
            .and_then(|archive| archive.nested_search_title())
            .map(str::trim)
            .filter(|value| {
                value.len() <= 200
                    && !value.contains('/')
                    && super::catalog_resolve::display_text(value)
                    && super::metadata::identity_key(value) != "thenewgame"
                    && !compiled_title_is_incomplete(value, Some(&title))
                    && preserves_search_edition(value, &title)
                    && p.file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| preserves_search_edition(value, name))
            })
            .map(str::to_owned)
    } else {
        None
    };
    let mut version_evidence = vec![];
    let log = super::metadata::log_version(p);
    let (package_version, package_source) = packaged.map_or(
        (None, "package folder (probable)"),
        |((_, version), source)| (Some(version), source),
    );
    let about = static_info.about.clone();
    if !conflict && !template_only && !dynamic_version && !static_info.dynamic {
        let loose = game.join("options.rpyc");
        let archive = packed_options
            .as_ref()
            .and_then(|options| options.compiled_version.as_ref());
        let candidate = match fs::symlink_metadata(&loose) {
            Ok(_) if archive.is_none() => super::renpy_compiled::file_version(&loose)
                .map(|version| (version, "loose options.rpyc config.version")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => archive
                .and_then(|version| version.clone())
                .map(|version| (version, "RPA options.rpyc config.version")),
            _ => None,
        };
        if let Some((version, source)) = candidate {
            // A compiled declaration has no source comment to disambiguate the default.
            if let Some(version) = super::version_audit::release_label(&version)
                .filter(|version| {
                    super::metadata::compare(version, "1.0") != Some(std::cmp::Ordering::Equal)
                })
                .filter(|version| {
                    [&direct, &loose_version, &build_version]
                        .into_iter()
                        .flatten()
                        .all(|known| known == *version)
                })
            {
                version_evidence.push(
                    serde_json::json!({"version":version,"source":source,"confidence":"candidate"}),
                );
            }
        }
    }
    let version_title = match &compiled_title {
        Some((name, "RPA options.rpyc config.name" | "RPA nested options.rpyc config.name")) => {
            name
        }
        _ => &title,
    };
    let launcher_version = ((direct.is_none() || template_only)
        && loose_version.is_none()
        && (build_version.is_none() || template_only)
        && !conflict)
        .then(|| {
            launcher
                .as_deref()
                .and_then(|path| super::version_audit::launcher_version(path, version_title))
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
                direct_source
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
        (direct, direct_source, "verified")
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
    // A verified legacy launcher supplies an executable path while retaining
    // the title and version evidence used before its discovery.
    #[cfg(windows)]
    let launcher = launcher.or_else(|| {
        if !launchers.is_empty() || x86_launchers.len() != 1 {
            return None;
        }
        let path = x86_launchers.pop()?;
        if !windows_x86_launcher(p, &path) {
            return None;
        }
        launchers.push(path.clone());
        Some(path)
    });
    let title = compiled_title.map(|(name, _)| name).unwrap_or(title);
    let file_identity = super::file_identity::renpy(&title, title_source, loose,
        packed_options.as_ref().and_then(|options| options.source.as_deref()));
    Ok(Some(Detection {
        engine: "Ren'Py",
        version_source,
        version_confidence,
        version_evidence,
        suggestions,
        namespace,
        namespace_source,
        fingerprint: signature(&game)?,
        expected_save,
        primary_save,
        play_candidate: None,
        title,
        file_identity,
        catalog_title_hint,
        version,
        launcher,
        saves,
        evidence,
        launchers,
        coverage,
        title_source,
    }))
}
