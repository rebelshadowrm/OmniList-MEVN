//! Bounded reads of options metadata from classic RPA 3 archives.
use flate2::{Decompress, FlushDecompress, Status};
use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::Path,
};

const HEADER_SIZE: u64 = 34;
const MAX_COMPRESSED: usize = 1024 * 1024;
const MAX_INDEX: usize = 4 * 1024 * 1024;
const MAX_SCRIPT: usize = 128 * 1024;
const MAX_RECORDS: usize = 32_768;
const STANDARD_ARCHIVES: [&str; 4] = ["archive.rpa", "scripts.rpa", "script.rpa", "code.rpa"];
const MAX_FALLBACK_ENTRIES: usize = 256;
const MAX_FALLBACK_ARCHIVES: usize = 12;

#[derive(Default)]
pub(super) struct Options {
    pub source: Option<String>,
    compiled: Option<String>,
    compiled_conflict: bool,
    // Outer Some marks a compiled member even if it cannot supply a version.
    pub(super) compiled_version: Option<Option<String>>,
    gui: Option<String>,
    gui_conflict: bool,
    nested: Option<String>,
    nested_seen: bool,
    nested_conflict: bool,
}

impl Options {
    pub(super) fn compiled_title(&self) -> Option<&str> {
        (!self.compiled_conflict)
            .then_some(self.compiled.as_deref())
            .flatten()
    }

    pub(super) fn gui_title(&self) -> Option<&str> {
        if self.gui_conflict || self.compiled_conflict || self.compiled.is_some() {
            return None;
        }
        self.gui.as_deref()
    }

    pub(super) fn nested_title(&self) -> Option<&str> {
        if self.source.is_some()
            || self.compiled.is_some()
            || self.compiled_conflict
            || self.gui.is_some()
            || self.gui_conflict
            || self.nested_conflict
        {
            return None;
        }
        self.nested.as_deref()
    }

    pub(super) fn nested_search_title(&self) -> Option<&str> {
        // The title-only fallback can use a named archive after hitting the
        // scan cap. A separate catalog query requires a completed check.
        self.nested_seen.then(|| self.nested_title()).flatten()
    }
}

pub(super) fn options(game: &Path) -> Option<Options> {
    let mut found = Options::default();
    let mut parsed_standard = false;
    for name in STANDARD_ARCHIVES {
        let path = game.join(name);
        match fs::symlink_metadata(&path) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return None,
            Ok(_) => {}
        }
        collect_options(&path, &mut found, false, true)?;
        parsed_standard = true;
    }
    if found.source.is_some() {
        if found.gui_title().is_some()
            || found.compiled_version.as_ref().is_some_and(Option::is_some)
        {
            let extra = collect_fallback(game, Options::default(), false);
            if found.gui_title().is_some() {
                found.gui_conflict = extra.as_ref().map_or(true, |extra| {
                    extra.source.is_some()
                        || extra.compiled.is_some()
                        || extra.compiled_conflict
                        || extra.gui.is_some()
                        || extra.gui_conflict
                });
            }
            if extra
                .as_ref()
                .map_or(true, |extra| extra.compiled_version.is_some())
            {
                found.compiled_version = Some(None);
            }
        }
        return Some(found);
    }
    let standard_nested = found.nested_title().map(str::to_owned);
    let fallback = collect_fallback(game, found, !parsed_standard);
    if parsed_standard {
        match fallback {
            Ok(options) => Some(options),
            // The named script archives provide evidence even when too many
            // asset volumes exist for a complete fallback pass. The detector
            // still requires the nested title to agree with its launcher.
            Err(FallbackError::ArchiveLimit) => standard_nested.map(|title| Options {
                nested: Some(title),
                ..Options::default()
            }),
            Err(_) => None,
        }
    } else {
        let mut numbered = fallback.unwrap_or_default();
        // Source can corroborate the compiled title without also changing
        // version or save evidence for a numbered package.
        if let Some(source) = numbered.source.take() {
            if source_title(&source).flatten().as_deref() != numbered.compiled_title() {
                numbered.compiled_conflict = true;
            }
        }
        Some(numbered)
    }
}

fn source_title(source: &str) -> Option<Option<String>> {
    source_declaration(source, "config.name")
}

fn source_declaration(source: &str, field: &str) -> Option<Option<String>> {
    let mut delimiter = None;
    let mut declaration = None;
    let define = format!("define {field}");
    let default = format!("default {field}");
    for line in source.trim_start_matches('\u{feff}').lines() {
        if super::version_audit::inside_text(line, &mut delimiter) {
            continue;
        }
        let Some((target, _)) = line.split_once('=') else {
            continue;
        };
        let target = target.trim().trim_start_matches('$').trim();
        match target
            .trim_end_matches(['+', '-', '*', '/', '%', '|', '&', '^'])
            .trim_end()
        {
            target if target == define && declaration.is_none() => {
                declaration = Some(super::version_audit::declared(line, &define)?);
            }
            target if target == define || target == default || target == field => return None,
            _ => {}
        }
    }
    delimiter.is_none().then_some(declaration)
}

fn agrees_with_source(version: &str, source: &str) -> bool {
    source_declaration(source, "config.version")
        .is_some_and(|declared| declared.as_deref().is_none_or(|value| value == version))
}

enum FallbackError {
    ArchiveLimit,
    Unavailable,
}

fn collect_fallback(
    game: &Path,
    mut found: Options,
    numbered_only: bool,
) -> Result<Options, FallbackError> {
    use FallbackError::Unavailable;
    super::ordinary(game).map_err(|_| Unavailable)?;
    let mut paths = Vec::new();
    for (index, entry) in fs::read_dir(game).map_err(|_| Unavailable)?.enumerate() {
        if index >= MAX_FALLBACK_ENTRIES {
            return Err(Unavailable);
        }
        let path = entry.map_err(|_| Unavailable)?.path();
        if !path
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("rpa"))
            || STANDARD_ARCHIVES.iter().any(|name| {
                path.file_name()
                    .is_some_and(|file| file.eq_ignore_ascii_case(name))
            })
        {
            continue;
        }
        if paths.len() == MAX_FALLBACK_ARCHIVES {
            return Err(FallbackError::ArchiveLimit);
        }
        // Some packages ship only numbered volumes such as 001.rpa.
        if numbered_only
            && !path
                .file_stem()
                .and_then(|stem| stem.to_str())
                .is_some_and(|stem| {
                    stem.len() == 3 && stem.bytes().all(|byte| byte.is_ascii_digit())
                })
        {
            return Err(Unavailable);
        }
        paths.push(path);
    }
    for path in paths {
        let check_nested = found.nested_seen;
        collect_options(&path, &mut found, numbered_only, check_nested).ok_or(Unavailable)?;
    }
    Ok(found)
}

fn collect_options(
    path: &Path,
    found: &mut Options,
    read_source_and_compiled: bool,
    include_nested: bool,
) -> Option<()> {
    let options = read_options(path, read_source_and_compiled, include_nested)?;
    if let Some(script) = options.source {
        if found
            .source
            .as_ref()
            .is_some_and(|previous| previous != &script)
        {
            return None;
        }
        found.source = Some(script);
    }
    found.compiled_conflict |= options.compiled_conflict;
    if options.compiled_version.is_some() {
        found.compiled_version = if found.compiled_version.is_some() {
            Some(None)
        } else {
            options.compiled_version
        };
    }
    if let Some(title) = options.compiled {
        found.compiled_conflict |= found
            .compiled
            .as_ref()
            .is_some_and(|previous| previous != &title);
        found.compiled = Some(title);
    }
    found.gui_conflict |= options.gui_conflict;
    if let Some(title) = options.gui {
        found.gui_conflict |= found
            .gui
            .as_ref()
            .is_some_and(|previous| previous != &title);
        found.gui = Some(title);
    }
    if options.nested_seen {
        found.nested_conflict |= found.nested_seen || options.nested_conflict;
        found.nested_seen = true;
        found.nested = options.nested;
    }
    Some(())
}

fn read_options(
    path: &Path,
    read_source_and_compiled: bool,
    include_nested: bool,
) -> Option<Options> {
    let (mut file, index, key, index_offset) = open_archive(path)?;
    let records = options_records(&index, key, index_offset)?;
    let mut read = |record| read_member(&mut file, record);
    read_option_members(records, &mut read, read_source_and_compiled, include_nested)
}

fn open_archive(path: &Path) -> Option<(File, Vec<u8>, u64, u64)> {
    super::ordinary(path).ok()?;
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let mut header = [0; HEADER_SIZE as usize];
    file.read_exact(&mut header).ok()?;
    if &header[..8] != b"RPA-3.0 " || header[24] != b' ' || header[33] != b'\n' {
        return None;
    }
    let index_offset = hex(&header[8..24])?;
    let key = hex(&header[25..33])?;
    let compressed_size = usize::try_from(meta.len().checked_sub(index_offset)?).ok()?;
    if index_offset < HEADER_SIZE || !(1..=MAX_COMPRESSED).contains(&compressed_size) {
        return None;
    }
    file.seek(SeekFrom::Start(index_offset)).ok()?;
    let mut compressed = vec![0; compressed_size];
    file.read_exact(&mut compressed).ok()?;
    let mut decoder = Decompress::new(true);
    let mut index = vec![0; MAX_INDEX + 1];
    if decoder
        .decompress(&compressed, &mut index, FlushDecompress::Finish)
        .ok()?
        != Status::StreamEnd
        || decoder.total_in() != compressed_size as u64
        || decoder.total_out() > MAX_INDEX as u64
    {
        return None;
    }
    index.truncate(decoder.total_out() as usize);
    Some((file, index, key, index_offset))
}

fn read_member(file: &mut File, (offset, size): (u64, usize)) -> Option<Vec<u8>> {
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut data = vec![0; size];
    file.read_exact(&mut data).ok()?;
    Some(data)
}

pub(super) fn artwork<T>(
    path: &Path,
    limit: u64,
    rank: impl Fn(&str) -> Option<usize>,
    render: impl Fn(&[u8]) -> Option<T>,
) -> Option<(usize, T)> {
    let (mut file, index, key, end) = open_archive(path)?;
    let mut candidates = Vec::new();
    visit_records(&index, key, end, |name, offset, size, prefixless| {
        if prefixless && (1..=limit).contains(&size) {
            if let Some(rank) = std::str::from_utf8(name).ok().and_then(&rank) {
                candidates.push((rank, offset, size as usize));
            }
        }
    })?;
    candidates.sort_unstable();
    candidates
        .into_iter()
        .take(4)
        .find_map(|(rank, offset, size)| {
            Some((rank, render(&read_member(&mut file, (offset, size))?)?))
        })
}

fn read_option_members(
    records: Records<'_>,
    read: &mut impl FnMut((u64, usize)) -> Option<Vec<u8>>,
    read_source_and_compiled: bool,
    include_nested: bool,
) -> Option<Options> {
    let mut result = Options::default();
    if let Some(record) = records.source {
        result.source = Some(String::from_utf8(read(record)?).ok()?);
    }
    if let Some(record) = records.compiled {
        let compiled = read(record);
        result.compiled_version = Some(
            compiled
                .as_deref()
                .and_then(super::renpy_compiled::version)
                .filter(|version| {
                    result
                        .source
                        .as_deref()
                        .is_none_or(|source| agrees_with_source(version, source))
                }),
        );
        if result.source.is_none() || read_source_and_compiled {
            result.compiled = compiled.as_deref().and_then(super::renpy_compiled::title);
            result.compiled_conflict = result.compiled.is_none();
        }
    }
    if !read_source_and_compiled && (records.gui_source.is_some() || records.gui_compiled.is_some())
    {
        result.gui = (|| {
            if records.gui_conflict
                || result.source.as_deref().and_then(source_title) != Some(None)
                || !super::renpy_compiled::has_no_title(&read(records.compiled?)?)
            {
                return None;
            }
            let source = String::from_utf8(read(records.gui_source?)?).ok()?;
            let source = source_title(&source)??;
            let compiled = super::renpy_compiled::title(&read(records.gui_compiled?)?)?;
            (source == compiled).then_some(compiled)
        })();
        result.gui_conflict = result.gui.is_none();
    }
    result.gui_conflict |= records.gui_conflict;
    result.compiled_conflict |= records.compiled_conflict;
    if records.compiled_conflict || records.nested_conflict {
        result.compiled_version = Some(None);
    }
    if records
        .nested
        .as_ref()
        .is_some_and(|nested| nested.compiled.is_some())
        && (!include_nested || result.compiled_version.is_some())
    {
        result.compiled_version = Some(None);
    }
    if include_nested {
        if let Some(nested) = records.nested {
            result.nested_seen = true;
            result.nested_conflict = records.nested_conflict;
            if !result.nested_conflict {
                result.nested = (|| {
                    let compiled = read(nested.compiled?)?;
                    let version = super::renpy_compiled::version(&compiled);
                    if let Some(record) = nested.source {
                        let source = String::from_utf8(read(record)?).ok()?;
                        if result.compiled_version.is_none() {
                            result.compiled_version = Some(
                                version.filter(|version| agrees_with_source(version, &source)),
                            );
                        }
                        let title = super::renpy_compiled::title_with_display_nodes(&compiled)?;
                        return (source_title(&source).flatten().as_deref() == Some(&title))
                            .then_some(title);
                    }
                    if result.compiled_version.is_none() {
                        result.compiled_version = Some(version);
                    }
                    super::renpy_compiled::title(&compiled)
                })();
                result.nested_conflict = result.nested.is_none();
                if nested.compiled.is_some() && result.compiled_version.is_none() {
                    result.compiled_version = Some(None);
                }
            }
        }
    }
    Some(result)
}

fn hex(bytes: &[u8]) -> Option<u64> {
    if !bytes.iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    u64::from_str_radix(std::str::from_utf8(bytes).ok()?, 16).ok()
}

// Recognize the writer's protocol-2 and protocol-5 dictionaries of one-record
// lists. Memo reads are limited to previously seen prefix strings.
#[derive(Default)]
struct Records<'a> {
    source: Option<(u64, usize)>,
    compiled: Option<(u64, usize)>,
    compiled_conflict: bool,
    gui_source: Option<(u64, usize)>,
    gui_compiled: Option<(u64, usize)>,
    gui_conflict: bool,
    nested: Option<NestedRecords<'a>>,
    nested_conflict: bool,
}

struct NestedRecords<'a> {
    parent: &'a [u8],
    source: Option<(u64, usize)>,
    compiled: Option<(u64, usize)>,
}

fn nested_options_path(name: &[u8]) -> Option<(&[u8], &[u8])> {
    let split = name.iter().rposition(|byte| *byte == b'/')?;
    let (parent, leaf) = (&name[..split], &name[split + 1..]);
    if !leaf.eq_ignore_ascii_case(b"options.rpy") && !leaf.eq_ignore_ascii_case(b"options.rpyc") {
        return None;
    }
    let mut count = 0;
    for part in parent.split(|byte| *byte == b'/') {
        count += 1;
        if count > 5
            || part.is_empty()
            || part.eq_ignore_ascii_case(b"tl")
            || !part
                .iter()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b' '))
        {
            return None;
        }
    }
    Some((parent, leaf))
}

fn options_records(index: &[u8], key: u64, end: u64) -> Option<Records<'_>> {
    visit_records(index, key, end, |_, _, _, _| {})
}

fn visit_records(
    index: &[u8],
    key: u64,
    end: u64,
    mut visit: impl FnMut(&[u8], u64, u64, bool),
) -> Option<Records<'_>> {
    let (header, data) = index.split_at_checked(2)?;
    if !matches!(header, b"\x80\x02" | b"\x80\x05") {
        return None;
    }
    let mut input = Index {
        data,
        position: 0,
        frame_end: None,
        protocol: header[1],
        memo_start: 0,
        memo: Vec::new(),
    };
    input.expect(b'}')?;
    input.memo(None)?;
    let mut names = std::collections::HashSet::new();
    let mut options = Records::default();
    let mut count = 0;
    while input.peek()? != b'.' {
        let batched = input.peek()? == b'(';
        if batched {
            input.take(1)?;
        }
        loop {
            count += 1;
            if count > MAX_RECORDS {
                return None;
            }
            let name = input.string()?;
            if !names.insert(name) {
                return None;
            }
            input.memo(None)?;
            input.expect(b']')?;
            input.memo(None)?;
            let offset = input.integer()? ^ key;
            let size = input.integer()? ^ key;
            let prefix = if input.peek()? == 0x86 {
                input.expect(0x86)?; // TUPLE2
                None
            } else {
                let prefix = input.prefix()?;
                input.expect(0x87)?; // TUPLE3
                Some(prefix)
            };
            // A two-field record stores the entire member in the archive range.
            let prefixless = prefix.is_none_or(<[u8]>::is_empty);
            input.memo(None)?;
            input.expect(b'a')?; // APPEND
            if offset < HEADER_SIZE || offset.checked_add(size)? > end {
                return None;
            }
            visit(name, offset, size, prefixless);
            if [
                b"options.rpy".as_slice(),
                b"./options.rpy",
                b".\\options.rpy",
            ]
            .iter()
            .any(|candidate| name.eq_ignore_ascii_case(candidate))
            {
                let valid = name == b"options.rpy"
                    && prefixless
                    && (1..=MAX_SCRIPT as u64).contains(&size)
                    && options.source.is_none();
                if !valid {
                    return None;
                }
                options.source = Some((offset, size as usize));
            }
            if [
                b"options.rpyc".as_slice(),
                b"./options.rpyc",
                b".\\options.rpyc",
            ]
            .iter()
            .any(|candidate| name.eq_ignore_ascii_case(candidate))
            {
                let valid = name == b"options.rpyc"
                    && prefixless
                    && (1..=super::renpy_compiled::MAX_FILE as u64).contains(&size)
                    && options.compiled.is_none();
                if valid {
                    options.compiled = Some((offset, size as usize));
                } else {
                    options.compiled_conflict = true;
                }
            }
            let unprefixed = name
                .strip_prefix(b"./")
                .or_else(|| name.strip_prefix(b".\\"))
                .unwrap_or(name);
            if let Some((parent, leaf)) = nested_options_path(name) {
                let nested = options.nested.get_or_insert(NestedRecords {
                    parent,
                    source: None,
                    compiled: None,
                });
                let (record, limit) = if leaf == b"options.rpy" {
                    (&mut nested.source, MAX_SCRIPT)
                } else {
                    (&mut nested.compiled, super::renpy_compiled::MAX_FILE)
                };
                if parent == nested.parent
                    && matches!(leaf, b"options.rpy" | b"options.rpyc")
                    && prefixless
                    && (1..=limit as u64).contains(&size)
                    && record.is_none()
                {
                    *record = Some((offset, size as usize));
                } else {
                    options.nested_conflict = true;
                }
            }
            for (expected, limit, member) in [
                (b"gui.rpy".as_slice(), MAX_SCRIPT, &mut options.gui_source),
                (
                    b"gui.rpyc",
                    super::renpy_compiled::MAX_FILE,
                    &mut options.gui_compiled,
                ),
            ] {
                if unprefixed.eq_ignore_ascii_case(expected) {
                    if name == expected
                        && prefixless
                        && (1..=limit as u64).contains(&size)
                        && member.is_none()
                    {
                        *member = Some((offset, size as usize));
                    } else {
                        options.gui_conflict = true;
                    }
                }
            }
            if !batched || input.peek()? == b'u' {
                break;
            }
        }
        input.expect(if batched { b'u' } else { b's' })?;
    }
    input.expect(b'.')?;
    (input.position == input.data.len()).then_some(options)
}

struct Index<'a> {
    data: &'a [u8],
    position: usize,
    frame_end: Option<usize>,
    protocol: u8,
    memo_start: usize,
    memo: Vec<Option<&'a [u8]>>,
}

impl<'a> Index<'a> {
    fn peek(&mut self) -> Option<u8> {
        if self.frame_end == Some(self.position) {
            self.frame_end = None;
        }
        let next = *self.data.get(self.position)?;
        if next != 0x95 {
            return Some(next);
        }
        if self.protocol != 5 || self.frame_end.is_some() {
            return None;
        }
        let header = self.take(9)?;
        let size = usize::try_from(u64::from_le_bytes(header[1..].try_into().ok()?)).ok()?;
        let end = self.position.checked_add(size)?;
        if size == 0 || end > self.data.len() {
            return None;
        }
        self.frame_end = Some(end);
        self.data.get(self.position).copied()
    }

    fn take(&mut self, size: usize) -> Option<&'a [u8]> {
        let end = self.position.checked_add(size)?;
        if self.frame_end.is_some_and(|frame_end| end > frame_end) {
            return None;
        }
        let data = self.data.get(self.position..end)?;
        self.position = end;
        Some(data)
    }

    fn token(&mut self) -> Option<u8> {
        self.peek()?;
        Some(self.take(1)?[0])
    }

    fn expect(&mut self, token: u8) -> Option<()> {
        (self.token()? == token).then_some(())
    }

    fn memo(&mut self, prefix: Option<&'a [u8]>) -> Option<()> {
        let slot = match self.peek()? {
            b'q' => usize::from(self.take(2)?[1]),
            b'r' => u32::from_le_bytes(self.take(5)?[1..].try_into().ok()?) as usize,
            0x94 if self.protocol == 5 => {
                self.take(1)?;
                self.memo.len()
            }
            _ => return Some(()),
        };
        // The legacy protocol-2 writer numbers its first memo slot 1.
        if self.memo.is_empty() && self.protocol == 2 && slot == 1 {
            self.memo_start = 1;
        }
        if slot != self.memo_start + self.memo.len() || slot >= MAX_RECORDS * 4 + 1 {
            return None;
        }
        self.memo.push(prefix);
        Some(())
    }

    fn prefix(&mut self) -> Option<&'a [u8]> {
        let slot = match self.peek()? {
            b'h' => usize::from(self.take(2)?[1]),
            b'j' => u32::from_le_bytes(self.take(5)?[1..].try_into().ok()?) as usize,
            _ => {
                let prefix = self.string()?;
                self.memo(Some(prefix))?;
                return Some(prefix);
            }
        };
        self.memo
            .get(slot.checked_sub(self.memo_start)?)
            .copied()
            .flatten()
    }

    fn string(&mut self) -> Option<&'a [u8]> {
        let size = match self.token()? {
            b'U' => usize::from(self.take(1)?[0]),
            b'T' | b'X' => u32::from_le_bytes(self.take(4)?.try_into().ok()?) as usize,
            0x8c | b'C' if self.protocol == 5 => usize::from(self.take(1)?[0]),
            b'B' if self.protocol == 5 => {
                u32::from_le_bytes(self.take(4)?.try_into().ok()?) as usize
            }
            _ => return None,
        };
        if size > 4096 {
            return None;
        }
        self.take(size)
    }

    fn integer(&mut self) -> Option<u64> {
        match self.token()? {
            b'K' => Some(u64::from(self.take(1)?[0])),
            b'M' => Some(u64::from(u16::from_le_bytes(
                self.take(2)?.try_into().ok()?,
            ))),
            b'J' => u64::try_from(i32::from_le_bytes(self.take(4)?.try_into().ok()?)).ok(),
            b'I' if self.protocol == 2 => {
                // Some protocol-2 writers emit unsigned 32-bit offsets as decimal INTs.
                let digits = self.take(10)?;
                if !digits.iter().all(u8::is_ascii_digit) {
                    return None;
                }
                self.expect(b'\n')?;
                let value = std::str::from_utf8(digits).ok()?.parse::<u32>().ok()?;
                (value > i32::MAX as u32).then_some(u64::from(value))
            }
            0x8a => {
                let count = usize::from(self.take(1)?[0]);
                let value = self.take(count)?;
                if !(1..=9).contains(&count)
                    || value[count - 1] & 0x80 != 0
                    || (count == 9 && value[8] != 0)
                {
                    return None;
                }
                let mut number = [0; 8];
                let length = count.min(number.len());
                number[..length].copy_from_slice(&value[..length]);
                Some(u64::from_le_bytes(number))
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn options_record(index: &[u8], key: u64, end: u64) -> Option<Option<(u64, usize)>> {
        options_records(index, key, end).map(|records| records.source)
    }

    #[test]
    fn bounded_index_accepts_only_data_records_and_in_range_members() {
        let record = b"U\x0boptions.rpy]K\x30K\x10U\0\x87a";
        let single = [b"\x80\x02}".as_slice(), record, b"s."].concat();
        let batch = [b"\x80\x02}(".as_slice(), record, b"u."].concat();
        for index in [&single, &batch] {
            assert_eq!(options_record(index, 0, 64), Some(Some((48, 16))));
            assert_eq!(options_record(index, 0, 63), None);
            assert_eq!(options_record(&index[..index.len() - 1], 0, 64), None);
        }
        let duplicates = [b"\x80\x02}(".as_slice(), record, record, b"u."].concat();
        assert_eq!(options_record(&duplicates, 0, 64), None);
        let unknown_opcode = [b"\x80\x02}(".as_slice(), record, b"cany\nfunction\nu."].concat();
        assert_eq!(options_record(&unknown_opcode, 0, 64), None);
        let compiled = b"\x80\x02}U\x0coptions.rpyc]K\x30K\x10U\0\x87as.";
        assert_eq!(options_record(compiled, 0, 64), Some(None));
    }

    #[test]
    fn accepts_two_field_members_without_accepting_embedded_prefix_bytes() {
        let source = b"\x80\x02}U\x0boptions.rpy]K\x30K\x10\x86as.";
        assert_eq!(options_record(source, 0, 64), Some(Some((48, 16))));
        assert_eq!(options_record(source, 0, 63), None);
        let compiled = b"\x80\x02}U\x0coptions.rpyc]K\x30K\x10\x86as.";
        assert_eq!(
            options_records(compiled, 0, 64).unwrap().compiled,
            Some((48, 16))
        );
        assert!(options_records(compiled, 0, 63).is_none());
        let prefixed = b"\x80\x02}U\x0coptions.rpyc]K\x30K\x10U\x01X\x87as.";
        let rejected = options_records(prefixed, 0, 64).unwrap();
        assert!(rejected.compiled.is_none() && rejected.compiled_conflict);
    }

    #[test]
    fn accepts_only_bounded_legacy_decimal_offsets() {
        let record = |decimal: &str| {
            [
                b"\x80\x02}U\x0boptions.rpy]I".as_slice(),
                decimal.as_bytes(),
                b"\nK\x10U\0\x87as.",
            ]
            .concat()
        };
        let valid = record("2147483648");
        assert_eq!(
            options_record(&valid, 0, 2_147_483_664),
            Some(Some((2_147_483_648, 16)))
        );
        assert_eq!(options_record(&valid, 0, 2_147_483_663), None);
        for invalid in [
            "4294967296",
            "-2147483648",
            "2147483648L",
            "01",
            "21474836480",
        ] {
            assert_eq!(options_record(&record(invalid), 0, u64::MAX), None);
        }
    }

    #[test]
    fn index_accepts_only_prefix_memo_references_and_complete_frames() {
        let classic = b"\x80\x02}q\0(U\x05otherq\x01]q\x02K\x22K\x02U\0q\x03\x87q\x04aU\x0boptions.rpyq\x05]q\x06K\x30K\x10h\x03\x87q\x07au.";
        assert_eq!(options_record(classic, 0, 64), Some(Some((48, 16))));

        fn framed(first: &[u8], second: &[u8]) -> Vec<u8> {
            let mut index = Vec::from(&b"\x80\x05"[..]);
            for frame in [first, second] {
                index.push(0x95);
                index.extend_from_slice(&(frame.len() as u64).to_le_bytes());
                index.extend_from_slice(frame);
            }
            index
        }

        let first = b"}\x94(\x8c\x05other\x94]\x94K\x22K\x02C\0\x94\x87\x94a";
        let second = b"\x8c\x0boptions.rpy\x94]\x94K\x30K\x10h\x03\x87\x94au.";
        let index = framed(first, second);
        assert_eq!(options_record(&index, 0, 64), Some(Some((48, 16))));
        assert_eq!(options_record(&index[..index.len() - 1], 0, 64), None);
        let mut wrong_memo = *second;
        let memo = second.iter().position(|byte| *byte == b'h').unwrap();
        wrong_memo[memo + 1] = 0;
        assert_eq!(options_record(&framed(first, &wrong_memo), 0, 64), None);
        let split = [first.as_slice(), second].concat();
        assert_eq!(
            options_record(&framed(&split[..5], &split[5..]), 0, 64),
            None
        );
    }

    #[test]
    fn legacy_protocol_two_memo_slots_can_start_at_one() {
        let index = b"\x80\x02}q\x01(U\x05other]q\x02K\x22K\x02U\0q\x03\x87q\x04aU\x0boptions.rpy]q\x05K\x30K\x10h\x03\x87q\x06au.";
        assert_eq!(options_record(index, 0, 64), Some(Some((48, 16))));

        // Advancing the first slot past the legacy base or referencing before it is invalid.
        let mut sparse = *index;
        sparse[4] = 2;
        assert_eq!(options_record(&sparse, 0, 64), None);
        let reference = index.iter().rposition(|byte| *byte == b'h').unwrap();
        let mut before_first = *index;
        before_first[reference + 1] = 0;
        assert_eq!(options_record(&before_first, 0, 64), None);
    }

    #[test]
    fn checks_named_archives_after_conventional_indexes_have_no_source() -> anyhow::Result<()> {
        fn write_archive(path: &Path, source: Option<&str>) -> anyhow::Result<()> {
            let mut archive = File::create(path)?;
            let body = source.unwrap_or_default();
            writeln!(archive, "RPA-3.0 {:016x} 00000000", 34 + body.len())?;
            archive.write_all(body.as_bytes())?;
            let mut index = flate2::write::ZlibEncoder::new(archive, flate2::Compression::fast());
            if source.is_some() {
                index.write_all(b"\x80\x02}U\x0boptions.rpy]K\x22K")?;
                index.write_all(&[u8::try_from(body.len())?])?;
                index.write_all(b"U\0\x87as.")?;
            } else {
                index.write_all(b"\x80\x02}.")?;
            }
            index.finish()?;
            Ok(())
        }

        let folder = tempfile::tempdir()?;
        let game = folder.path();
        let expected = "define config.name = \"Harbor Station\"\n";
        write_archive(&game.join("content.rpa"), Some(expected))?;
        assert_eq!(options(game).and_then(|options| options.source), None);
        write_archive(&game.join("archive.rpa"), None)?;
        assert_eq!(
            options(game).and_then(|options| options.source).as_deref(),
            Some(expected)
        );
        write_archive(
            &game.join("bonus.rpa"),
            Some("define config.name = \"Winter Port\"\n"),
        )?;
        assert_eq!(options(game).and_then(|options| options.source), None);
        write_archive(&game.join("archive.rpa"), Some(expected))?;
        assert_eq!(
            options(game).and_then(|options| options.source).as_deref(),
            Some(expected)
        );
        Ok(())
    }
}
