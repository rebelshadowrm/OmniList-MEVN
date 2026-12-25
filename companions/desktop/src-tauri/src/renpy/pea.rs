//! Some older distributions use a PEA container for the compiled Ren'Py
//! scripts. Identify the ordinary distribution by its header and paired
//! launchers. Never unpack a script or treat this as a declared title.
use super::{fs, ordinary, renpy_bootstrap_script, Path, Read};
use crate::engines::pe_machine;

pub(super) fn scripts(file: &Path) -> bool {
    if !file.is_file() || ordinary(file).is_err() {
        return false;
    }
    let Ok(mut f) = fs::File::open(file) else {
        return false;
    };
    let mut header = [0; 34];
    if f.read_exact(&mut header).is_err()
        || &header[..8] != b"PEA-1.0 "
        || header[24] != b' '
        || header[33] != b'\n'
        || !header[8..24]
            .iter()
            .chain(&header[25..33])
            .all(u8::is_ascii_hexdigit)
    {
        return false;
    }
    let Some(offset) = std::str::from_utf8(&header[8..24])
        .ok()
        .and_then(|s| u64::from_str_radix(s, 16).ok())
    else {
        return false;
    };
    offset > header.len() as u64 && f.metadata().is_ok_and(|m| offset < m.len())
}

pub(super) fn distribution(root: &Path, game: &Path) -> bool {
    if !cfg!(windows) || !scripts(&game.join("scripts.pea")) {
        return false;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return false;
    };
    let mut selected = false;
    for (index, entry) in entries.take(129).enumerate() {
        let Ok(entry) = entry else { return false };
        if index == 128 {
            return false;
        }
        let file = entry.path();
        if !file
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("exe"))
        {
            continue;
        }
        let Some(stem) = file.file_stem().and_then(|s| s.to_str()) else {
            return false;
        };
        let lower = stem.to_lowercase();
        if selected
            || !crate::file_identity::meaningful(stem)
            || ["unins", "install", "setup", "update", "python"]
                .iter()
                .any(|name| lower.starts_with(name))
            || !renpy_bootstrap_script(&file.with_extension("py"))
        {
            return false;
        }
        let Some(machine @ (0x14c | 0x8664)) = pe_machine(&file) else {
            return false;
        };
        let runtime = root.join(if machine == 0x14c {
            "lib/windows-i686"
        } else {
            "lib/windows-x86_64"
        });
        if pe_machine(&runtime.join(entry.file_name())) != Some(machine)
            || !["python.exe", "pythonw.exe"]
                .iter()
                .any(|name| pe_machine(&runtime.join(name)) == Some(machine))
        {
            return false;
        }
        selected = true;
    }
    selected
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    #[test]
    fn older_script_layout_requires_full_runtime_and_real_content() -> anyhow::Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        let game = root.join("game");
        let script = game.join("scripts.pea");
        let lib = root.join("lib/windows-i686");
        fs::create_dir_all(&game)?;
        fs::create_dir_all(&lib)?;
        fs::create_dir(root.join("renpy"))?;
        fs::write(root.join("renpy/bootstrap.py"), b"# fixture")?;
        let detect = || super::super::detect_with_env(&root, None, None);
        let mut pe = vec![0; 128];
        pe[..2].copy_from_slice(b"MZ");
        pe[60] = 64;
        pe[64..70].copy_from_slice(b"PE\0\0\x4c\x01");
        for file in [
            root.join("Dawn.exe"),
            lib.join("Dawn.exe"),
            lib.join("python.exe"),
        ] {
            fs::write(file, &pe)?;
        }
        fs::write(root.join("Dawn.py"), b"renpy.bootstrap.bootstrap(path)")?;
        for invalid in [
            b"PEA-1.0".as_slice(),
            b"PEA-1.0 ffffffffffffffff 01234567\nabc",
            b"PEA-1.0 0000000000000000 01234567\nabc",
        ] {
            fs::write(&script, invalid)?;
            assert!(detect()?.is_none());
        }
        fs::write(&script, b"PEA-1.0 0000000000000024 01234567\nabindex")?;
        let game = detect()?.expect("detected fixture");
        assert_eq!(game.engine, "Ren'Py");
        assert_eq!(game.launcher, Some(root.join("Dawn.exe")));
        assert!(game.fingerprint.is_some());
        let stamp = crate::Library::observed_details(&game, &root);
        let before = stamp["installStamp"].as_str().unwrap();
        fs::write(&script, b"PEA-1.0 0000000000000024 01234567\nabextra-index")?;
        assert_ne!(
            before,
            crate::installation_check::stamp(&root, game.launcher.as_deref(), &stamp)
                .unwrap()
                .0
        );
        fs::write(root.join("setup.exe"), &pe)?;
        assert!(detect()?.is_none());
        fs::remove_file(root.join("setup.exe"))?;
        fs::remove_file(lib.join("Dawn.exe"))?;
        assert!(detect()?.is_none());
        Ok(())
    }
}
