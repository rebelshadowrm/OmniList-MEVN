//! Reads literal declarations from both slots of an RPC2 options script.
//! Pickle class references are inert labels. Nothing is loaded or executed.

use flate2::{Decompress, FlushDecompress, Status};
use std::{collections::HashMap, fs::File, io::Read, path::Path};

pub(super) const MAX_FILE: usize = 256 * 1024;
const MAX_SLOT: usize = 512 * 1024;
const MAX_OPCODES: usize = 25_000;
const MARK: usize = usize::MAX;
const MAGIC: &[u8] = b"RENPY RPC2";

pub(super) fn file_title(path: &Path) -> Option<String> {
    file_declaration(path, "name", false)
}

pub(super) fn file_version(path: &Path) -> Option<String> {
    file_declaration(path, "version", true)
}

fn file_declaration(path: &Path, field: &str, allow_display_nodes: bool) -> Option<String> {
    super::ordinary(path).ok()?;
    if !std::fs::symlink_metadata(path).ok()?.is_file() {
        return None;
    }
    let mut data = Vec::new();
    File::open(path)
        .ok()?
        .take(MAX_FILE as u64 + 1)
        .read_to_end(&mut data)
        .ok()?;
    declaration(&data, field, allow_display_nodes).flatten()
}

pub(super) fn title(bytes: &[u8]) -> Option<String> {
    declaration(bytes, "name", false).flatten()
}

pub(super) fn title_with_display_nodes(bytes: &[u8]) -> Option<String> {
    declaration(bytes, "name", true).flatten()
}

pub(super) fn has_no_title(bytes: &[u8]) -> bool {
    declaration(bytes, "name", true) == Some(None)
}

pub(super) fn version(bytes: &[u8]) -> Option<String> {
    declaration(bytes, "version", true).flatten()
}

fn declaration(bytes: &[u8], field: &str, allow_display_nodes: bool) -> Option<Option<String>> {
    if bytes.len() > MAX_FILE || !bytes.starts_with(MAGIC) {
        return None;
    }
    let mut table = MAGIC.len();
    let mut ranges = Vec::new();
    for _ in 0..=8 {
        let entry = bytes.get(table..table + 12)?;
        table += 12;
        let slot = word(&entry[..4])?;
        if slot == 0 {
            if entry.iter().any(|&value| value != 0) {
                return None;
            }
            ranges.sort_unstable();
            let mut end = table;
            let mut declarations = [None, None];
            for (start, stop, slot) in ranges {
                if start < end {
                    return None;
                }
                end = stop;
                if matches!(slot, 1 | 2) {
                    declarations[slot - 1] = Some(slot_declaration(
                        bytes.get(start..stop)?,
                        field,
                        allow_display_nodes,
                    )?);
                }
            }
            let [Some(first), Some(second)] = declarations else {
                return None;
            };
            return (first == second).then_some(first);
        }
        let start = word(&entry[4..8])?;
        let length = word(&entry[8..])?;
        let end = start.checked_add(length)?;
        if length == 0
            || end > bytes.len()
            || ranges.iter().any(|&(_, _, previous)| previous == slot)
        {
            return None;
        }
        ranges.push((start, end, slot));
    }
    None
}

fn word(bytes: &[u8]) -> Option<usize> {
    Some(u32::from_le_bytes(bytes.try_into().ok()?) as usize)
}

fn slot_declaration(
    compressed: &[u8],
    field: &str,
    allow_display_nodes: bool,
) -> Option<Option<String>> {
    let mut decoder = Decompress::new(true);
    let mut bytes = vec![0; MAX_SLOT + 1];
    if decoder
        .decompress(compressed, &mut bytes, FlushDecompress::Finish)
        .ok()?
        != Status::StreamEnd
        || decoder.total_in() != compressed.len() as u64
        || decoder.total_out() > MAX_SLOT as u64
    {
        return None;
    }
    let data = bytes
        .get(..decoder.total_out() as usize)?
        .strip_prefix(b"\x80\x02")?;
    let mut script = Script {
        data,
        values: Vec::new(),
        stack: Vec::new(),
        memo: Vec::new(),
        memo_base: 0,
        allow_display_nodes,
    };
    let root = script.parse()?;
    let Value::Tuple(parts) = script.values.get(root)? else {
        return None;
    };
    let [metadata, statements] = parts.as_slice() else {
        return None;
    };
    if !matches!(script.values.get(*metadata)?, Value::Dict(_)) {
        return None;
    }
    let Value::List(inits) = script.values.get(*statements)? else {
        return None;
    };
    let mut declaration = None;
    let mut declarations_seen = 0usize;
    for init in inits {
        let Some(fields) = script.fields(*init, "Init") else {
            continue;
        };
        let Value::List(block) = script.values.get(*fields.get("block")?)? else {
            return None;
        };
        declarations_seen = declarations_seen.checked_add(block.len())?;
        if declarations_seen > MAX_OPCODES {
            return None;
        }
        for statement in block {
            let fields = script.fields(*statement, "Define");
            let is_default = field == "version" && fields.is_none();
            let Some(fields) = fields.or_else(|| {
                is_default
                    .then(|| script.fields(*statement, "Default"))
                    .flatten()
            }) else {
                continue;
            };
            if fields.get("store").and_then(|&id| script.text(id)) != Some("store.config")
                || fields.get("varname").and_then(|&id| script.text(id)) != Some(field)
            {
                continue;
            }
            if is_default
                || declaration.is_some()
                || fields
                    .get("operator")
                    .is_some_and(|&id| script.text(id) != Some("="))
            {
                return None;
            }
            let code = script.object(*fields.get("code")?, "PyCode")?.1?;
            let Value::Tuple(state) = script.values.get(code)? else {
                return None;
            };
            let (args, _) = script.object(*state.get(1)?, "PyExpr")?;
            let Value::Tuple(args) = script.values.get(args)? else {
                return None;
            };
            let expression = script.text(*args.first()?)?;
            declaration = Some(super::renpy::literal_expression(expression)?);
        }
    }
    if declaration
        .as_ref()
        .is_some_and(|value| value.chars().any(char::is_control))
    {
        return None;
    }
    Some(declaration)
}

enum Value<'a> {
    Null,
    Atom,
    Text(&'a str),
    List(Vec<usize>),
    Tuple(Vec<usize>),
    Dict(HashMap<&'a str, usize>),
    Class(&'a str),
    Object {
        class: &'a str,
        args: usize,
        state: Option<usize>,
    },
}

struct Script<'a> {
    data: &'a [u8],
    values: Vec<Value<'a>>,
    stack: Vec<usize>,
    memo: Vec<usize>,
    memo_base: usize,
    allow_display_nodes: bool,
}

impl<'a> Script<'a> {
    fn take(&mut self, length: usize) -> Option<&'a [u8]> {
        let (head, tail) = self.data.split_at_checked(length)?;
        self.data = tail;
        Some(head)
    }

    fn push(&mut self, value: Value<'a>) {
        self.stack.push(self.values.len());
        self.values.push(value);
    }

    fn pop(&mut self) -> Option<usize> {
        self.stack.pop().filter(|&id| id != MARK)
    }

    fn marked(&mut self) -> Option<Vec<usize>> {
        let mark = self.stack.iter().rposition(|&item| item == MARK)?;
        let items = self.stack.split_off(mark + 1);
        self.stack.pop();
        Some(items)
    }

    fn text(&self, id: usize) -> Option<&'a str> {
        match self.values.get(id)? {
            Value::Text(text) => Some(text),
            _ => None,
        }
    }

    fn object(&self, id: usize, kind: &str) -> Option<(usize, Option<usize>)> {
        match self.values.get(id)? {
            Value::Object { class, args, state } if *class == kind => Some((*args, *state)),
            _ => None,
        }
    }

    fn fields(&self, object: usize, kind: &str) -> Option<&HashMap<&'a str, usize>> {
        let state = self.object(object, kind)?.1?;
        match self.values.get(state)? {
            Value::Dict(fields) => Some(fields),
            Value::Tuple(parts) => match parts.as_slice() {
                [first, second] if matches!(self.values.get(*first)?, Value::Null) => {
                    match self.values.get(*second)? {
                        Value::Dict(fields) => Some(fields),
                        _ => None,
                    }
                }
                _ => None,
            },
            _ => None,
        }
    }

    fn line(&mut self) -> Option<&'a str> {
        let end = self.data.iter().take(40).position(|&b| b == b'\n')?;
        std::str::from_utf8(&self.take(end + 1)?[..end]).ok()
    }

    fn pairs(&mut self, items: &[usize]) -> Option<()> {
        let target = *self.stack.last()?;
        if items.len() % 2 != 0 {
            return None;
        }
        for pair in items.chunks_exact(2) {
            let key = self.text(pair[0])?;
            let Value::Dict(dict) = self.values.get_mut(target)? else {
                return None;
            };
            if dict.insert(key, pair[1]).is_some() {
                return None;
            }
        }
        Some(())
    }

    fn append(&mut self, items: Vec<usize>) -> Option<()> {
        let Value::List(list) = self.values.get_mut(*self.stack.last()?)? else {
            return None;
        };
        list.extend(items);
        Some(())
    }

    fn parse(&mut self) -> Option<usize> {
        for _ in 0..MAX_OPCODES {
            let op = self.take(1)?[0];
            match op {
                b'N' => self.push(Value::Null),
                0x88 | 0x89 => self.push(Value::Atom),
                b'K' | b'M' | b'J' => {
                    self.take(match op {
                        b'K' => 1,
                        b'M' => 2,
                        _ => 4,
                    })?;
                    self.push(Value::Atom);
                }
                0x8a if self.allow_display_nodes => {
                    let length = usize::from(self.take(1)?[0]);
                    if length > 8 {
                        return None;
                    }
                    self.take(length)?;
                    self.push(Value::Atom);
                }
                b'X' | b'T' | b'U' => {
                    let length = if op == b'U' {
                        self.take(1)?[0] as usize
                    } else {
                        word(self.take(4)?)?
                    };
                    let text = std::str::from_utf8(self.take(length)?).ok()?;
                    self.push(Value::Text(text));
                }
                b'(' => self.stack.push(MARK),
                b'}' => self.push(Value::Dict(HashMap::new())),
                b']' => self.push(Value::List(Vec::new())),
                b')' => self.push(Value::Tuple(Vec::new())),
                b't' => {
                    let items = self.marked()?;
                    self.push(Value::Tuple(items));
                }
                0x85..=0x87 => {
                    let start = self.stack.len().checked_sub(usize::from(op - 0x84))?;
                    let items = self.stack.split_off(start);
                    if items.contains(&MARK) {
                        return None;
                    }
                    self.push(Value::Tuple(items));
                }
                b'q' | b'r' | b'h' | b'j' => {
                    let slot = if matches!(op, b'q' | b'h') {
                        self.take(1)?[0] as usize
                    } else {
                        word(self.take(4)?)?
                    };
                    if matches!(op, b'q' | b'r') {
                        let id = *self.stack.last()?;
                        if self.memo.is_empty() && slot == 1 {
                            self.memo_base = 1;
                        }
                        if id == MARK || slot != self.memo_base + self.memo.len() {
                            return None;
                        }
                        self.memo.push(id);
                    } else {
                        self.stack
                            .push(*self.memo.get(slot.checked_sub(self.memo_base)?)?);
                    }
                }
                b'c' => {
                    let module = self.line()?;
                    let class = self.line()?;
                    if !matches!(
                        (module, class),
                        (
                            "renpy.ast",
                            "Default"
                                | "Define"
                                | "If"
                                | "Init"
                                | "Label"
                                | "PyCode"
                                | "PyExpr"
                                | "Python"
                                | "Return"
                        ) | ("__builtin__", "list")
                            | ("collections", "defaultdict")
                    ) && !(self.allow_display_nodes
                        && matches!(
                            (module, class),
                            (
                                "renpy.ast",
                                "Image" | "ParameterInfo" | "Screen" | "Transform"
                            ) | (
                                "renpy.atl",
                                "RawBlock"
                                    | "RawMultipurpose"
                                    | "RawOn"
                                    | "RawParallel"
                                    | "RawRepeat"
                            ) | ("renpy.display.behavior", "Button")
                                | (
                                    "renpy.sl2.slast",
                                    "SLBlock" | "SLDisplayable" | "SLIf" | "SLScreen"
                                )
                                | ("renpy.text.text", "Text")
                        ))
                    {
                        return None;
                    }
                    self.push(Value::Class(class));
                }
                b'R' => {
                    let args = self.pop()?;
                    let class = self.pop()?;
                    if !matches!(self.values.get(class)?, Value::Class("defaultdict")) {
                        return None;
                    }
                    let Value::Tuple(args) = self.values.get(args)? else {
                        return None;
                    };
                    let [factory] = args.as_slice() else {
                        return None;
                    };
                    if !matches!(self.values.get(*factory)?, Value::Class("list")) {
                        return None;
                    }
                    // Materialize only a plain data dictionary. The factory never runs.
                    self.push(Value::Dict(HashMap::new()));
                }
                0x81 => {
                    let args = self.pop()?;
                    if !matches!(self.values.get(args)?, Value::Tuple(_)) {
                        return None;
                    }
                    let class = self.pop()?;
                    let Value::Class(class) = *self.values.get(class)? else {
                        return None;
                    };
                    if matches!(class, "defaultdict" | "list") {
                        return None;
                    }
                    self.push(Value::Object {
                        class,
                        args,
                        state: None,
                    });
                }
                b'b' => {
                    let value = self.pop()?;
                    let Value::Object { state, .. } = self.values.get_mut(*self.stack.last()?)?
                    else {
                        return None;
                    };
                    if state.replace(value).is_some() {
                        return None;
                    }
                }
                b's' => {
                    let value = self.pop()?;
                    let key = self.pop()?;
                    self.pairs(&[key, value])?;
                }
                b'u' => {
                    let items = self.marked()?;
                    self.pairs(&items)?;
                }
                b'a' => {
                    let item = self.pop()?;
                    self.append(vec![item])?;
                }
                b'e' => {
                    let items = self.marked()?;
                    self.append(items)?;
                }
                b'.' if self.data.is_empty() && self.stack.len() == 1 => return self.pop(),
                _ => return None,
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs::File, io::Write, path::Path};

    fn text(out: &mut Vec<u8>, value: &str) {
        out.push(b'X');
        out.extend_from_slice(&(value.len() as u32).to_le_bytes());
        out.extend_from_slice(value.as_bytes());
    }

    fn options_slot(expression: &str) -> Vec<u8> {
        options_declarations(&[("name", expression)])
    }

    fn options_declarations(declarations: &[(&str, &str)]) -> Vec<u8> {
        let mut out = b"\x80\x02}]crenpy.ast\nInit\n)\x81}".to_vec();
        text(&mut out, "block");
        out.push(b']');
        for &(field, expression) in declarations {
            out.extend_from_slice(b"crenpy.ast\nDefine\n)\x81}(");
            for value in ["store", "store.config", "varname", field, "code"] {
                text(&mut out, value);
            }
            out.extend_from_slice(b"crenpy.ast\nPyCode\n)\x81(Ncrenpy.ast\nPyExpr\n");
            text(&mut out, expression);
            out.extend_from_slice(b"\x85\x81tbuba");
        }
        out.extend_from_slice(b"sba\x86.");
        out
    }

    fn compress(bytes: &[u8]) -> Vec<u8> {
        let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(bytes).unwrap();
        encoder.finish().unwrap()
    }

    fn script(first: &[u8], second: &[u8]) -> Vec<u8> {
        let mut out = MAGIC.to_vec();
        let mut start = 46u32;
        let slots = [compress(first), compress(second)];
        for (index, slot) in slots.iter().enumerate() {
            for field in [index as u32 + 1, start, slot.len() as u32] {
                out.extend_from_slice(&field.to_le_bytes());
            }
            start += slot.len() as u32;
        }
        out.extend_from_slice(&[0; 12]);
        for slot in slots {
            out.extend_from_slice(&slot);
        }
        out
    }

    #[test]
    fn requires_two_agreeing_literal_titles_and_rejects_unknown_pickle_classes() {
        let named = options_slot("_(\"Harbor Station\")");
        assert_eq!(
            title(&script(&named, &named)).as_deref(),
            Some("Harbor Station")
        );
        let mut legacy = named.clone();
        legacy.splice(3..3, *b"q\x01");
        assert_eq!(
            title(&script(&legacy, &legacy)).as_deref(),
            Some("Harbor Station")
        );
        legacy[4] = 2;
        assert_eq!(title(&script(&legacy, &legacy)), None);
        assert_eq!(title(&script(&named, &options_slot("'Winter Port'"))), None);
        let dynamic = options_slot("make_title()");
        assert_eq!(title(&script(&dynamic, &dynamic)), None);
        let mut unknown_class = named.clone();
        unknown_class[5] = b'x';
        assert_eq!(title(&script(&unknown_class, &unknown_class)), None);
        let mut overlap = script(&named, &named);
        overlap[26..30].copy_from_slice(&46u32.to_le_bytes());
        assert_eq!(title(&overlap), None);
        let mut typed_dictionary = options_slot("'Harbor Station'");
        typed_dictionary.splice(
            2..3,
            *b"ccollections\ndefaultdict\nc__builtin__\nlist\n\x85R",
        );
        assert_eq!(
            title(&script(&typed_dictionary, &typed_dictionary)).as_deref(),
            Some("Harbor Station")
        );
        let mut unexpected_factory = options_slot("'Harbor Station'");
        unexpected_factory.splice(2..3, *b"ccollections\ndefaultdict\ncrenpy.ast\nInit\n\x85R");
        assert_eq!(
            title(&script(&unexpected_factory, &unexpected_factory)),
            None
        );
    }

    fn archive(path: &Path, name: &str, body: &[u8]) -> anyhow::Result<()> {
        archive_members(path, &[(name, body)])
    }

    fn archive_members(path: &Path, members: &[(&str, &[u8])]) -> anyhow::Result<()> {
        let mut stream = File::create(path)?;
        let end = 34 + members.iter().map(|(_, body)| body.len()).sum::<usize>();
        writeln!(stream, "RPA-3.0 {end:016x} 00000000")?;
        let mut index = b"\x80\x02}(".to_vec();
        let mut offset = 34;
        for (name, body) in members {
            stream.write_all(body)?;
            index.push(b'U');
            index.push(u8::try_from(name.len())?);
            index.extend_from_slice(name.as_bytes());
            index.extend_from_slice(b"]J");
            index.extend_from_slice(&u32::try_from(offset)?.to_le_bytes());
            index.push(b'J');
            index.extend_from_slice(&u32::try_from(body.len())?.to_le_bytes());
            index.extend_from_slice(b"U\0\x87a");
            offset += body.len();
        }
        index.extend_from_slice(b"u.");
        stream.write_all(&compress(&index))?;
        Ok(())
    }

    #[test]
    fn compiled_version_is_review_evidence_and_requires_agreement() -> anyhow::Result<()> {
        let folder = tempfile::tempdir()?;
        let path = folder.path().join("HarborStation");
        let game = path.join("game");
        std::fs::create_dir_all(&game)?;
        std::fs::create_dir(path.join("renpy"))?;
        std::fs::write(path.join("renpy/bootstrap.py"), "# test fixture")?;
        let slot =
            |value| options_declarations(&[("name", "'Harbor Station'"), ("version", value)]);
        let baseline = slot("'2.4'");
        let compiled = script(&baseline, &baseline);
        let loose = game.join("options.rpyc");
        let detect = || super::super::renpy::detect(&path, None).map(|result| result.unwrap());
        let candidate = |detected: &super::super::renpy::Detection| {
            detected
                .version_evidence
                .iter()
                .find(|item| item["confidence"] == "candidate")
                .cloned()
        };

        std::fs::write(&loose, &compiled)?;
        let result = detect()?;
        assert_eq!(result.version, None);
        assert_eq!(candidate(&result).unwrap()["version"], "2.4");

        for second in [
            slot("'2.5'"),
            options_slot("'Harbor Station'"),
            slot("calculate_version()"),
            options_declarations(&[("version", "'2.4'"), ("version", "'2.4'")]),
        ] {
            std::fs::write(&loose, script(&baseline, &second))?;
            let result = detect()?;
            assert_eq!(result.version, None);
            assert!(candidate(&result).is_none());
        }

        std::fs::write(&loose, &compiled)?;
        let source = game.join("options.rpy");
        std::fs::write(&source, "define config.version = '2.5'\n")?;
        let result = detect()?;
        assert_eq!(result.version.as_deref(), Some("2.5"));
        assert!(candidate(&result).is_none());
        std::fs::write(&source, "define config.version = '2.4'\n")?;
        let result = detect()?;
        assert_eq!(result.version.as_deref(), Some("2.4"));
        assert_eq!(candidate(&result).unwrap()["version"], "2.4");

        std::fs::remove_file(&source)?;
        let template = slot("'1.0'");
        std::fs::write(&loose, script(&template, &template))?;
        let result = detect()?;
        assert_eq!(result.version, None);
        assert!(candidate(&result).is_none());

        std::fs::remove_file(&loose)?;
        let packed = game.join("scripts.rpa");
        archive(&packed, "code/options.rpyc", &compiled)?;
        let result = detect()?;
        assert_eq!(result.version, None);
        assert_eq!(candidate(&result).unwrap()["version"], "2.4");
        archive_members(
            &packed,
            &[
                ("code/options.rpyc", &compiled),
                ("code/options.rpy", b"define config.version = '2.5'\n"),
            ],
        )?;
        assert!(candidate(&detect()?).is_none());

        std::fs::remove_file(&packed)?;
        std::fs::write(&loose, &compiled)?;
        let mut library =
            super::super::Library::open_with_external(&folder.path().join("db"), None)?;
        library.execute(serde_json::from_value(
            serde_json::json!({"op": "register", "path": &path}),
        )?)?;
        library.scan()?;
        let before = library.library()?["entries"][0].clone();
        let installation = before["id"].as_str().unwrap();
        let media = before["media"].as_str().unwrap();
        library.execute(serde_json::from_value(serde_json::json!({
            "op": "configure", "installation": installation, "version": "3.1"
        }))?)?;
        library.db.execute(
            "INSERT INTO companion_link VALUES('https://example.test/','fixture-identity',?)",
            [media],
        )?;
        library.db.execute(
            "INSERT INTO published_release VALUES(?,'F95','123','4.0',0)",
            [media],
        )?;

        library.scan()?;
        let saved = library.library()?;
        assert_eq!(saved["entries"].as_array().unwrap().len(), 1);
        let after = &saved["entries"][0];
        assert_eq!(after["id"], installation);
        assert_eq!(after["media"], media);
        assert_eq!(after["version"], "3.1");
        assert_eq!(after["details"]["versionConfidence"], "manual");
        assert_eq!(after["details"]["versionEvidence"][0]["version"], "2.4");
        let retained: (String, String) = library.db.query_row(
            "SELECT companion_link.entity, published_release.version FROM companion_link JOIN published_release USING (media) WHERE companion_link.media=?",
            [media],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(retained, ("fixture-identity".to_owned(), "4.0".to_owned()));
        Ok(())
    }

    #[test]
    fn desktop_recovers_gui_title_only_with_agreeing_declarations() -> anyhow::Result<()> {
        use serde_json::json;

        let folder = tempfile::tempdir()?;
        let root = folder.path().join("library");
        let path = root.join("HarborStation");
        let game = path.join("game");
        std::fs::create_dir_all(&game)?;
        std::fs::create_dir(path.join("renpy"))?;
        std::fs::write(path.join("renpy/bootstrap.py"), "# test fixture")?;
        let archive_path = game.join("scripts.rpa");
        let empty_slot =
            b"\x80\x02}U\x06opaque\x8a\x07\0\0\0\0\0\0\x01s]crenpy.ast\nImage\n)\x81a\x86.";
        let empty = script(empty_slot, empty_slot);
        let named = options_slot("'Harbor Station'");
        let compiled = script(&named, &named);
        let options = b"define config.version = '1.2.3'\n";
        let gui = b"define config.name = _('Harbor Station')\n";
        let write = |options: &[u8], options_compiled: &[u8], gui: &[u8]| {
            archive_members(
                &archive_path,
                &[
                    ("options.rpy", options),
                    ("options.rpyc", options_compiled),
                    ("gui.rpy", gui),
                    ("gui.rpyc", &compiled),
                ],
            )
        };
        let detect = || super::super::renpy::detect(&path, None).map(|result| result.unwrap());
        write(options, &empty, gui)?;
        let detected = detect()?;
        assert_eq!(detected.title, "Harbor Station");
        assert_eq!(detected.title_source, "RPA gui.rpyc config.name");
        assert_eq!(detected.version.as_deref(), Some("1.2.3"));

        let mut db = super::super::Library::open_with_external(&folder.path().join("db"), None)?;
        db.execute(serde_json::from_value(
            json!({"op": "register", "path": root}),
        )?)?;
        db.scan()?;
        let previous = db.library()?["entries"][0]["id"].clone();
        db.db
            .execute("UPDATE media SET title='HarborStation'", [])?;
        db.db
            .execute("UPDATE installation SET title='HarborStation'", [])?;
        db.db.execute(
            "UPDATE observation SET details=json_set(details,'$.titleSource','directory name')",
            [],
        )?;
        db.scan()?;
        let library = db.library()?;
        let entries = library["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["id"], previous);
        assert_eq!(entries[0]["title"], "Harbor Station");

        write(options, &empty, b"define config.name = 'Winter Port'\n")?;
        assert_ne!(detect()?.title_source, "RPA gui.rpyc config.name");
        write(options, &compiled, gui)?;
        assert_ne!(detect()?.title_source, "RPA gui.rpyc config.name");

        write(b"define config.name = 'Source Title'\n", &empty, gui)?;
        assert_eq!(detect()?.title, "Source Title");
        write(options, &empty, gui)?;
        archive(
            &game.join("patch.rpa"),
            "gui.rpy",
            b"define config.name = 'Patch Title'\n",
        )?;
        assert_ne!(detect()?.title_source, "RPA gui.rpyc config.name");
        Ok(())
    }

    #[test]
    fn desktop_reads_parenthesized_gui_title_without_accepting_expressions() -> anyhow::Result<()> {
        let folder = tempfile::tempdir()?;
        let path = folder.path().join("HarborStation");
        let game = path.join("game");
        std::fs::create_dir_all(&game)?;
        std::fs::create_dir(path.join("renpy"))?;
        std::fs::write(path.join("renpy/bootstrap.py"), "# test fixture")?;
        let options = game.join("options.rpy");
        let gui = game.join("gui.rpy");
        std::fs::write(&options, "# config.name is in gui.rpy\n")?;
        let detect = || super::super::renpy::detect(&path, None).map(|result| result.unwrap());

        std::fs::write(&gui, "define config.name = (\"Harbor Station\")\n")?;
        let recovered = detect()?;
        assert_eq!(recovered.title, "Harbor Station");
        assert_eq!(recovered.title_source, "literal config.name");
        for source in [
            "define config.name = ('Harbor Station',)\n",
            "define config.name = ('Harbor' + ' Station')\n",
        ] {
            std::fs::write(&gui, source)?;
            assert_ne!(detect()?.title_source, "literal config.name");
        }

        std::fs::write(
            &options,
            "define config.name = ('Harbor Station')\ndefine config.version = '1.2.3'\n",
        )?;
        let recovered = detect()?;
        assert_eq!(recovered.title, "Harbor Station");
        assert_eq!(recovered.title_source, "literal config.name");
        assert_eq!(recovered.version.as_deref(), Some("1.2.3"));
        Ok(())
    }

    #[test]
    fn desktop_uses_the_launcher_when_an_archived_title_is_blank() -> anyhow::Result<()> {
        let folder = tempfile::tempdir()?;
        let game = folder.path().join("game");
        std::fs::create_dir_all(&game)?;
        std::fs::create_dir(folder.path().join("renpy"))?;
        std::fs::write(folder.path().join("renpy/bootstrap.py"), "# test fixture")?;
        let launcher = if cfg!(windows) {
            "HarborStation.exe"
        } else {
            "HarborStation.sh"
        };
        std::fs::write(folder.path().join(launcher), b"fixture")?;
        let path = game.join("scripts.rpa");
        archive(&path, "options.rpy", b"define config.name = _(' ')\n")?;

        let blank = super::super::renpy::detect(folder.path(), None)?.unwrap();
        assert_eq!(blank.title, "HarborStation");
        assert_eq!(blank.title_source, "launcher stem");
        archive(
            &path,
            "options.rpy",
            b"define config.name = _(' Harbor Station ')\n",
        )?;
        let authored = super::super::renpy::detect(folder.path(), None)?.unwrap();
        assert_eq!(authored.title, " Harbor Station ");
        assert_eq!(authored.title_source, "RPA options.rpy config.name");
        assert_eq!(authored.launcher, blank.launcher);
        Ok(())
    }

    #[test]
    #[cfg(windows)]
    fn compiled_folder_name_spacing_keeps_preexisting_installation_without_fingerprint() -> anyhow::Result<()> {
        use serde_json::json;
        let folder = tempfile::tempdir()?;
        let root = folder.path().join("library");
        let path = root.join("HarborStation");
        let game = path.join("game");
        std::fs::create_dir_all(&game)?;
        std::fs::create_dir(path.join("renpy"))?;
        std::fs::write(path.join("renpy/bootstrap.py"), "# test fixture")?;
        std::fs::write(path.join("HarborStation.exe"), b"MZ")?;
        let code = game.join("code.rpa");
        archive(&code, "asset.txt", b"no title declaration")?;
        let mut db = super::super::Library::open_with_external(&folder.path().join("data"), None)?;
        db.execute(serde_json::from_value(json!({"op":"register","path":root}))?)?;
        db.scan()?;
        let before = db.library()?["entries"][0].clone();
        assert_eq!(before["title"], "HarborStation");
        assert!(before["details"]["fingerprint"].is_null());
        let title = options_slot("'Harbor Station'");
        archive(&code, "options.rpyc", &script(&title, &title))?;
        db.scan()?;
        let after = db.library()?;
        let entries = after["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["id"], before["id"]);
        assert_eq!(entries[0]["media"], before["media"]);
        assert_eq!(entries[0]["title"], "Harbor Station");
        assert_eq!(entries[0]["details"]["titleSource"], "RPA options.rpyc config.name");
        Ok(())
    }

    #[test]
    fn desktop_prefers_source_and_holds_conflicting_compiled_archives() -> anyhow::Result<()> {
        let folder = tempfile::tempdir()?;
        let path = folder.path();
        let game = path.join("game");
        std::fs::create_dir(&game)?;
        std::fs::create_dir(path.join("renpy"))?;
        std::fs::write(path.join("renpy/bootstrap.py"), "# test fixture")?;
        let named = options_slot("_(\"Harbor Station\")");
        archive(
            &game.join("scripts.rpa"),
            "options.rpyc",
            &script(&named, &named),
        )?;
        let first = super::super::renpy::detect(path, None)?.unwrap();
        assert_eq!(first.title, "Harbor Station");
        assert_eq!(first.title_source, "RPA options.rpyc config.name");
        let conflicting = options_slot("'Winter Port'");
        archive(
            &game.join("code.rpa"),
            "options.rpyc",
            &script(&conflicting, &conflicting),
        )?;
        let held = super::super::renpy::detect(path, None)?.unwrap();
        assert_ne!(held.title_source, "RPA options.rpyc config.name");
        archive(
            &game.join("archive.rpa"),
            "options.rpy",
            b"define config.name = 'Source Title'\n",
        )?;
        let source = super::super::renpy::detect(path, None)?.unwrap();
        assert_eq!(source.title, "Source Title");
        assert_eq!(source.title_source, "RPA options.rpy config.name");
        assert_eq!(source.launcher, first.launcher);
        assert_eq!(source.version, first.version);
        Ok(())
    }

    #[test]
    fn desktop_authenticates_nested_options_with_launcher_and_holds_conflicts() -> anyhow::Result<()>
    {
        use serde_json::json;

        let folder = tempfile::tempdir()?;
        let root = folder.path().join("library");
        let path = root.join("HarborStation");
        let game = path.join("game");
        std::fs::create_dir_all(&game)?;
        std::fs::create_dir(path.join("renpy"))?;
        std::fs::write(path.join("renpy/bootstrap.py"), "# test fixture")?;
        std::fs::write(path.join("_HarborStation.exe"), b"MZ")?;
        let detect = || super::super::renpy::detect(&path, None).map(|result| result.unwrap());
        let nested_source = "code/_main/options.rpy";
        let nested_compiled = "code/_main/options.rpyc";
        let title = options_slot("'_Harbor Station'");
        let different = options_slot("'Other Harbor'");
        let body = script(&title, &title);
        let archive_path = game.join("code.rpa");
        let translation = script(&different, &different);
        let options = b"define config.name = '_Harbor Station'\n";
        let mut display = title.clone();
        let end = display.len() - b"sba\x86.".len();
        display.splice(
            end..end,
            *b"crenpy.ast\nTransform\n)\x81acrenpy.atl\nRawOn\n)\x81a",
        );
        let paired = script(&display, &display);
        assert_eq!(super::title(&paired), None);
        archive_members(
            &archive_path,
            &[
                (nested_source, options),
                (nested_compiled, &paired),
                ("tl/en/options.rpyc", &translation),
            ],
        )?;
        let recovered = detect()?;
        assert_eq!(recovered.title, "Harbor Station");
        assert_eq!(
            recovered.title_source,
            "RPA nested options.rpyc config.name"
        );
        assert!(recovered.launcher.is_some());
        let mut db = super::super::Library::open_with_external(&folder.path().join("db"), None)?;
        db.execute(serde_json::from_value(
            json!({"op": "register", "path": root}),
        )?)?;
        db.scan()?;
        let original = db.library()?["entries"][0]["id"].clone();
        db.db
            .execute("UPDATE media SET title='HarborStation'", [])?;
        db.db
            .execute("UPDATE installation SET title='HarborStation'", [])?;
        db.db.execute(
            "UPDATE observation SET details=json_set(details,'$.titleSource','launcher stem')",
            [],
        )?;
        db.scan()?;
        let library = db.library()?;
        let entries = library["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["id"], original);
        assert_eq!(entries[0]["title"], "Harbor Station");

        let second = game.join("scripts.rpa");
        archive(&second, "scripts/options.rpyc", &body)?;
        assert_eq!(detect()?.title_source, "launcher stem");
        archive(
            &second,
            "options.rpy",
            b"define config.name = 'Root Title'\n",
        )?;
        assert_eq!(detect()?.title, "Root Title");
        std::fs::remove_file(&second)?;

        let original_launcher = path.join("_HarborStation.exe");
        let abbreviated = path.join("HS.exe");
        let edition = path.join("HSRemaster.exe");
        std::fs::rename(&original_launcher, &abbreviated)?;
        let hinted = detect()?;
        assert_eq!(hinted.title, "HS");
        assert_eq!(
            hinted.catalog_title_hint.as_deref(),
            Some("_Harbor Station")
        );
        std::fs::rename(&abbreviated, &edition)?;
        let remaster = detect()?;
        assert_eq!(remaster.title, "HSRemaster");
        assert_eq!(remaster.catalog_title_hint, None);
        std::fs::rename(&edition, &abbreviated)?;

        archive_members(
            &archive_path,
            &[
                (nested_source, b"define config.name = 'Source Disagrees'\n"),
                (nested_compiled, &body),
            ],
        )?;
        assert_eq!(detect()?.title_source, "launcher stem");
        assert_eq!(detect()?.catalog_title_hint, None);
        archive(&archive_path, nested_compiled, &script(&title, &different))?;
        assert_eq!(detect()?.catalog_title_hint, None);
        archive(&archive_path, nested_compiled, &translation)?;
        assert_eq!(detect()?.title_source, "launcher stem");
        archive(&archive_path, "code/../options.rpyc", &body)?;
        assert_eq!(detect()?.title_source, "launcher stem");

        archive(&archive_path, nested_compiled, &body)?;
        for index in 0..13 {
            archive(
                &game.join(format!("asset_{index}.rpa")),
                "image.png",
                b"image",
            )?;
        }
        let capped = detect()?;
        assert_eq!(capped.title, "HS");
        assert_eq!(capped.catalog_title_hint, None);
        std::fs::rename(&abbreviated, &original_launcher)?;
        let capped = detect()?;
        assert_eq!(capped.title_source, recovered.title_source);
        assert_eq!(capped.launcher, recovered.launcher);
        Ok(())
    }

    #[test]
    fn desktop_reads_numbered_only_archives_and_holds_mixed_layouts() -> anyhow::Result<()> {
        let folder = tempfile::tempdir()?;
        let path = folder.path();
        let game = path.join("game");
        std::fs::create_dir(&game)?;
        std::fs::create_dir(path.join("renpy"))?;
        std::fs::write(path.join("renpy/bootstrap.py"), "# test fixture")?;
        let title = options_slot("'Harbor Station'");
        archive(
            &game.join("001.rpa"),
            "options.rpyc",
            &script(&title, &title),
        )?;
        archive(&game.join("002.rpa"), "other.rpy", b"# unrelated")?;

        let detected = super::super::renpy::detect(path, None)?.unwrap();
        assert_eq!(detected.title, "Harbor Station");
        assert_eq!(detected.title_source, "RPA options.rpyc config.name");

        archive(
            &game.join("002.rpa"),
            "options.rpy",
            b"define config.name = 'Source Title'\ndefine config.version = '1.2.3'\n",
        )?;
        let source_held = super::super::renpy::detect(path, None)?.unwrap();
        assert_ne!(source_held.title, "Source Title");
        assert_ne!(source_held.title_source, "RPA options.rpyc config.name");

        archive(
            &game.join("002.rpa"),
            "options.rpy",
            b"define config.name = 'Harbor Station'\ndefine config.version = '1.2.3'\ndefine config.save_directory = 'Harbor-save'\n",
        )?;
        let agreeing = super::super::renpy::detect(path, None)?.unwrap();
        assert_eq!(agreeing.title, "Harbor Station");
        assert_eq!(agreeing.title_source, "RPA options.rpyc config.name");
        assert_eq!(agreeing.version, detected.version);
        assert_eq!(agreeing.coverage, detected.coverage);
        archive(&game.join("002.rpa"), "other.rpy", b"# unrelated")?;

        archive(&game.join("unclassified.rpa"), "other.rpy", b"# unrelated")?;
        let held = super::super::renpy::detect(path, None)?.unwrap();
        assert_ne!(held.title_source, "RPA options.rpyc config.name");
        let loose = options_slot("'Winter Port'");
        std::fs::write(game.join("options.rpyc"), script(&loose, &loose))?;
        let loose = super::super::renpy::detect(path, None)?.unwrap();
        assert_eq!(loose.title, "Winter Port");
        assert_eq!(loose.title_source, "loose options.rpyc config.name");
        Ok(())
    }

    #[test]
    fn desktop_reads_loose_compiled_titles_without_overriding_source() -> anyhow::Result<()> {
        use std::fs;

        let folder = tempfile::tempdir()?;
        let path = folder.path();
        let game = path.join("game");
        fs::create_dir(&game)?;
        fs::create_dir(path.join("renpy"))?;
        fs::write(path.join("renpy/bootstrap.py"), "# test fixture")?;
        let loose = game.join("options.rpyc");
        let archive_path = game.join("archive.rpa");
        let named = options_slot("'Harbor Station'");
        let archived = options_slot("'Winter Port'");
        archive(&archive_path, "options.rpyc", &script(&archived, &archived))?;
        fs::write(&loose, script(&named, &named))?;
        let read = || super::super::renpy::detect(path, None).map(|game| game.unwrap());
        let detected = read()?;
        assert_eq!(detected.title, "Harbor Station");
        assert_eq!(detected.title_source, "loose options.rpyc config.name");

        archive(
            &archive_path,
            "options.rpy",
            b"define config.name = 'Source Title'\n",
        )?;
        assert_eq!(read()?.title, "Source Title");
        let source = game.join("options.rpy");
        fs::write(&source, "define config.name = 'Loose Source'\n")?;
        assert_eq!(read()?.title, "Loose Source");
        fs::write(&source, "define config.name = make_title()\n")?;
        assert_ne!(read()?.title_source, "loose options.rpyc config.name");
        fs::remove_file(source)?;

        archive(&archive_path, "options.rpyc", &script(&archived, &archived))?;
        fs::write(&loose, vec![0; MAX_FILE + 1])?;
        let held = read()?;
        assert_ne!(held.title_source, "loose options.rpyc config.name");
        assert_ne!(held.title_source, "RPA options.rpyc config.name");
        Ok(())
    }

    #[test]
    fn desktop_keeps_the_existing_installation_when_compiled_title_is_recovered(
    ) -> anyhow::Result<()> {
        use serde_json::json;
        use std::fs;

        let folder = tempfile::tempdir()?;
        let root = folder.path().join("library");
        let path = root.join("HarborStation");
        fs::create_dir_all(path.join("renpy"))?;
        fs::create_dir(path.join("game"))?;
        fs::write(path.join("renpy/bootstrap.py"), "# test fixture")?;
        let named = options_slot("_(\"Harbor Station\")");
        archive(
            &path.join("game/scripts.rpa"),
            "options.rpyc",
            &script(&named, &named),
        )?;
        let mut db = super::super::Library::open_with_external(&folder.path().join("db"), None)?;
        db.execute(serde_json::from_value(
            json!({"op": "register", "path": root}),
        )?)?;
        db.scan()?;
        let previous = db.library()?["entries"][0]["id"].clone();
        db.db
            .execute("UPDATE media SET title='HarborStation'", [])?;
        db.db
            .execute("UPDATE installation SET title='HarborStation'", [])?;
        db.db.execute(
            "UPDATE observation SET details=json_set(details,'$.titleSource','directory name')",
            [],
        )?;
        db.scan()?;
        let library = db.library()?;
        let entries = library["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["id"], previous);
        assert_eq!(entries[0]["title"], "Harbor Station");
        Ok(())
    }
}
