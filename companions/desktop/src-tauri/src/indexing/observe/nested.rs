//! A package can contain a separate, side-by-side release. Inspect one
//! directory boundary, never descend into an engine's payload. A known
//! nested install always keeps its own probes even under a skipped tree.
use super::*;

impl State {
    fn side_build(&self, parent: &Path, child: &Path) -> bool {
        let Some(game) = self.known.get(parent).filter(|v| v.available) else {
            return false;
        };
        if child.parent() != Some(parent) || !self.allowed(child) {
            return false;
        }
        let Some(name) = child.file_name().and_then(|v| v.to_str()) else {
            return false;
        };
        let name = name.to_ascii_lowercase();
        if name.starts_with('.')
            || matches!(
                name.as_str(),
                "game"
                    | "lib"
                    | "renpy"
                    | "save"
                    | "saves"
                    | "cache"
                    | "logs"
                    | "update"
                    | "updates"
                    | "backup"
                    | "backups"
                    | "patch"
                    | "patches"
                    | "mods"
                    | "locales"
                    | "swiftshader"
                    | "resources"
                    | "mono"
                    | "d3d12"
                    | "plugins"
                    | "adobe air"
                    | "meta-inf"
                    | "jre"
                    | "icons"
                    | "binaries"
                    | "content"
                    | "engine"
                    | "manual"
                    | "assets"
                    | "docs"
                    | "screenshots"
                    | "walkthrough"
                    | "www"
                    | "data"
                    | "images"
                    | "img"
                    | "audio"
                    | "js"
                    | "movies"
                    | "fonts"
            )
        {
            return false;
        }
        let engine = game.details["engine"].as_str().unwrap_or("");
        if (engine == "Unity" && name.ends_with("_data"))
            || (engine == "Unreal"
                && game
                    .detected_launcher
                    .as_ref()
                    .is_some_and(|p| p.starts_with(child)))
        {
            return false;
        }
        let mut skip = HashSet::new();
        installation_check::skip_assets(
            &mut skip,
            parent,
            engine,
            game.detected_launcher.as_deref(),
        );
        !skip.contains(child)
    }

    pub(super) fn below_package(&self, path: &Path) -> bool {
        path.ancestors()
            .skip(1)
            .any(|p| self.known.get(p).is_some_and(|item| item.available))
    }
    pub(super) fn allowed_candidate(&self, path: &Path) -> bool {
        self.known.contains_key(path)
            || !self.below_package(path)
            || path.parent().is_some_and(|p| self.side_build(p, path))
    }
    pub(super) fn watch_package(&mut self, path: &Path) -> bool {
        let Some(package) = path.ancestors().find(|p| self.known.contains_key(*p)) else {
            return false;
        };
        self.enqueue(package.to_owned());
        if package == path {
            // Windows may send a single directory rename for an entire tree.
            let nested: Vec<_> = self
                .known
                .iter()
                .filter(|(p, k)| k.available && p.starts_with(path) && p.as_path() != path)
                .map(|(path, _)| path.clone())
                .collect();
            for p in nested {
                self.enqueue(p);
            }
        } else if let Some(child) = path.ancestors().find(|p| p.parent() == Some(package)) {
            if self.side_build(package, child)
                && !self.known.contains_key(child)
                && (path == child || marker(path))
            {
                self.enqueue(child.to_owned());
            }
        }
        true
    }
    pub(super) fn can_sweep(&self, path: &Path) -> bool {
        self.allowed(path)
            && (self.containers.contains(path)
                || self.known.get(path).is_some_and(|game| game.available))
    }
    pub(super) fn retain_nested(&mut self, path: &Path) {
        // Discard only stale engine-asset hints. An independently marked
        // chapter may have arrived while the parent update was settling.
        let discard: Vec<_> = self
            .candidates
            .keys()
            .filter(|p| {
                p.starts_with(path) && !self.known.contains_key(*p) && !self.side_build(path, p)
            })
            .cloned()
            .collect();
        for p in discard {
            self.candidates.remove(&p);
        }
    }
}
