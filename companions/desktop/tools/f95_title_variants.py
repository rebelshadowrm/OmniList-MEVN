"""Extra retrieval terms for on-disk titles. Never use fuzzy scores as identities."""
import re
import unicodedata

from catalog_coverage import compact
from f95_local import search_term
from f95_replay import build_title, display_label, meaningful, qualifiers, work_label

try:
    import wordninja
except ImportError:  # Source checkouts without the optional segmentation dictionary.
    wordninja = None


def literal(value):
    # This is also the network boundary for a launcher or folder-derived alias.
    value = unicodedata.normalize("NFKC", value or "").replace("\u2019", "'")
    if not value or len(value) > 160 or re.search(r"[/\\@<>\x00-\x1f]|\b[A-Za-z]:|https?:|www\.", value, re.I):
        return ""
    value = " ".join(re.findall(r"[\w]+(?:'s\b)?|&", value, re.I))
    return value if 3 <= len(value) <= 80 and meaningful(value) else ""


def original_spelling(install, labels):
    """SAM treats for example NightSky and Night Sky as different searches."""
    title = install["title"] or ""
    if not re.search(r"[a-z][A-Z]", title):
        return ""
    raw = re.split(r"(?i)[ _-]+v?\d+\.\d+", title, maxsplit=1)[0]
    if not re.fullmatch(r"[a-zA-Z]+(?: [a-zA-Z]+)?", raw):
        return ""
    clean = literal(raw)
    if clean and any(compact(label) == compact(clean) and " " in label and source != "parent_search_only"
                     for label, source in labels):
        return search_term(clean)
    return ""


def segmented(value):
    if not wordninja or not value.isascii() or len(value) > 80:
        return ""
    words = wordninja.split(value)
    if (2 <= len(words) <= 9 and all(len(w) > 1 or w.lower() in ("a", "i") or w.isdigit() for w in words)
            and compact(" ".join(words)) == compact(value)):
        return " ".join(words)
    return ""


def build_aliases(install):
    """Alternate complete labels, with evidence for expanding filenames/initials."""
    title = display_label(install["title"])
    if not literal(title) and not re.fullmatch("[A-Z]{2}", title):
        return []
    launcher = build_title(install.get("launcherStem") or "")
    folder = build_title(install["folder"])
    simpler = re.sub(r"(?i)\s+(?:beta|patron version|steam)$", "", title)
    credit = re.fullmatch(r"(?i)(.+)\s+by\s+.+", simpler)
    if credit and (compact(credit[1]) in (compact(launcher), compact(folder))
                   or re.fullmatch(re.escape(compact(credit[1])) + r"\d{1,5}(?:pc|win)(?:crunched)?",
                                   compact(folder))):
        simpler = credit[1]
    simpler = re.sub(r"(?i)\s+s(\d+)\s+episode\s+\d+(?:\.\d+)?(?:\s+nb)?$", r" Season \1", simpler)
    simpler = re.sub(r"(?i)(?:[\s:]+(?:chapter|ch\.?|episode|ep\.?)\s*(?:\d+(?:\.\d+)?|one|two|three)"
                     r"(?:\s+(?:alpha|beta)(?:\s+\d+(?:\.\d+)*)?)?|\s+s\d+m[x\d]+)$", "", simpler)
    simpler = re.sub(r"(?i)(?:\s+v(?:ers\.?)?\s*\d+(?:\.\d+)*|\s+\.\d+|\s+\d+\.\d+(?:\.\d+)*"
                     r"(?:\s*(?:extra version|\(public\)))?|(?<=[a-z])\d+\.\d+\s*\(public\))$", "", simpler)
    result = []

    def add(label, source):
        clean = literal(label)
        if (clean and compact(label) != compact(title) and len(compact(clean)) >= 6
                and compact(clean) not in {"launcher", "renpylauncher", "startgame", "gameexe", "unityplayer"}
                and not qualifiers([title]) - qualifiers([label]) and (label, source) not in result):
            result.append((label, source))

    # Desktop sends only these fixed article names, never the project's
    # namespace. Require the independent build and launcher names as well.
    prefix = install.get("projectPrefix")
    if (prefix in ("My", "The") and len(compact(title)) >= 8
            and compact(launcher) == compact(title) == compact(folder)
            and [compact(v) for v in install["fileIdentity"].get("hints", [])] == [compact(title)]):
        add(prefix + " " + title, "package_alias")
    if simpler != title:
        add(simpler.strip(" :-"), "package_build")
    # Preserve the conjunction even when the provider writes it as a symbol.
    if re.search(r"(?i)\band\b", title):
        add(re.sub(r"(?i)\band\b", "&", title), "ampersand_alias")
    elif "&" in title:
        add(title.replace("&", " and "), "package_alias")
    short = compact(title)
    for name in (launcher, folder):
        name = re.sub(r"(?i)(?:\s+(?:ch(?:apter)?|ep(?:isode)?)\s*\d+.*|\s+\d+(?: \d+){1,3})$", "", name)
        words = re.findall(r"[^\W_]+", name)
        if not literal(name) or len(compact(name)) < 6:
            continue
        initials = compact("".join(w[0] for w in words))
        if 2 <= len(short) <= 7 and len(words) >= 2 and short == initials:
            add(name, "expanded_initials")
        if (not title.isascii() and not re.search("[A-Za-z]", title) and name.isascii()
                and compact(launcher) == compact(name) and
                (compact(folder) == compact(name) or any(compact(h) == compact(name)
                 for h in install["fileIdentity"].get("hints", [])))):
            add(name, "package_alias")
    return result


def alternate_queries(install, terms, aliases):
    seen = {term.casefold() for term in terms}
    output = []

    def offer(value):
        if value and meaningful(value) and value.casefold() not in seen:
            seen.add(value.casefold())
            output.append(value)

    # SAM may ignore long phrases or return nothing for stop words. Try
    # significant words from the reconstructed phrase, keeping its full label
    # solely for comparing identities. Never use a generated token as a label.
    def phrase(value):
        cleaned = search_term(value)
        if 1 <= len(cleaned.split()) <= 3:
            offer(cleaned)
        elif cleaned:
            offer(" ".join(cleaned.split()[:3]))
        if len(value.split()) <= 4:
            offer(value)

    if re.fullmatch(r"[A-Z]{2,5}\d{1,2}", install["title"]):
        offer(install["title"])
    for label, _ in aliases:
        alias = literal(label)
        if search_term(work_label(label)).casefold() in seen and " " in alias:
            continue
        if " " not in alias:
            alias = segmented(alias) or alias
        phrase(alias)
    if aliases:
        return output[:1]
    title = literal(display_label(install["title"]))
    if not title:
        return []
    # Roman and decimal sequel spellings can retrieve additional candidates.
    # They stay separate identities until exact evidence independently agrees.
    sequel = re.fullmatch(r"(.{6,}) (2|3|4|5|II|III|IV|V)", title)
    if sequel and not re.search(r"(?i)\b(?:chapter|episode|book|season|part|week|volume|act|build)$", sequel[1]):
        other = {"2":"II","3":"III","4":"IV","5":"V","II":"2","III":"3","IV":"4","V":"5"}
        phrase(sequel[1]+" "+other[sequel[2]])
    if re.fullmatch(r"\d+[A-Z].+", title):
        phrase(re.sub(r"^(\d+)", r"\1 ", title))
    # A short build code may have a parent title with a missing possessive
    # apostrophe. Only the retrieval query loses the suffix.
    if terms and re.match(r"(?i)^[a-z]{4,}s ", terms[0]) and not title.startswith(terms[0]):
        if any(w.isdigit() for w in title.split()) and len(compact(title)) < 10:
            offer(re.sub(r"(?i)^([a-z]+)s ", r"\1 ", terms[0]))
    if re.fullmatch(r"[A-Z][a-z]{4,}[A-Z]", title):
        offer(title[:-1])
    if re.fullmatch(r"[A-Z]{3,6}", title):
        offer(".".join(title) + ".")
    if (any(len(w) >= 9 or re.search(r"(?i)(?:of|or|in|and|the)$", w) for w in title.split())
            and not any(w.isdigit() for w in title.split())):
        parts = segmented(title)
        if parts and len(parts.split()) <= 6 and parts.casefold() != title.casefold():
            phrase(parts)
    if not any(w.isdigit() for w in title.split()):
        for word in title.split()[:-1]:
            if len(word) >= 4 and word.lower().endswith("s") and not word.lower().endswith(("ies", "ss")) and "'" not in word:
                phrase(title.replace(word, word[:-1] + "'s", 1))
                break
    if len(title.split()) <= 4 and re.search("[a-zA-Z]", title):
        offer(title)
    return output[:2]


def review_query(install):
    """One independent retrieval clue, never an alias for deciding identity."""
    data = install["fileIdentity"]
    title = data.get("title") or ""
    launcher = install.get("launcherStem") or ""
    folder = install["folder"]
    source = data.get("source") or ""
    if (not all(literal(s) for s in (title, launcher, folder)) or data.get("conflictingTitles")
            or title != install["title"] or install.get("catalogTitleHint")
            and compact(install["catalogTitleHint"]) != compact(title)):
        return None
    hints = data.get("hints") or []
    short = re.fullmatch(r"[A-Za-z]{3,6}", title) and compact(title) == compact(launcher)
    if short and source == "Unity app.info" and not hints:
        # Preserve an authored credit such as "Dr. North Studio". A dotted
        # initial has to be followed by a space, never a URL or other suffix.
        credit = data.get("creator") or ""
        if (literal(credit) and len(credit) <= 80 and
                re.fullmatch(r"[A-Za-z]{1,4}\. [A-Za-z]{3,}(?: [A-Za-z0-9]{2,}){0,4}", credit)):
            return "creator", credit
    if short and source == "Electron package.json" and not hints:
        # A distribution channel is not a word in the package's initials.
        # Only use the title portion of a versioned package folder.
        package = re.fullmatch(r"(?i)([a-z]+(?:[ _-][a-z]+){2,5})[ _-](?:backer|public|patron)"
                               r"[ _-]v?(\d+(?:\.\d+){1,3})[ _-](?:win(?:32|64)?|windows|pc)", folder)
        if package and package[2] == install.get("version"):
            name = display_label(package[1])
            if (len(compact(name)) >= 10 and literal(name)
                    and compact("".join(word[0] for word in name.split())) == compact(title)):
                return "search", name
    if not source.endswith(" config.name") or data.get("creator"):
        return None

    # A build name can append an upper-case suffix to a mixed-case title.
    # Keep the original capitalization. The version must agree everywhere.
    attached = re.fullmatch(r"((?:[A-Z][a-z]+){2,})([A-Z]{2,5})[_ -][vV](\d+(?:\.\d+){1,3})", title)
    if (attached and hints == [launcher] and launcher == title.replace("_", "").replace("-", "").replace(" ", "")
            and folder.startswith(launcher + "-") and compact(title) == compact(install.get("version") or "")):
        return "search", attached[1] + " " + attached[2]

    base = build_title(launcher)
    if (not literal(base) or len(compact(base)) < 8 or compact(build_title(folder)) != compact(base)
            or hints and (len(hints) != 1 or compact(hints[0]) != compact(base))):
        return None
    # An explicit subtitle boundary needs the independently repeated package
    # name. Do not strip a named part or a bare sequel number from that name.
    split = re.fullmatch(r"(.+?)([!?]|:| [-–—])\s+(.{3,})", title)
    if (split and compact(split[1]) == compact(base) and not qualifiers([title]) - qualifiers([base])
            and not re.match(r"(?i)(?:\d+|[ivx]+|chapter|ch|episode|ep|deluxe|definitive|extended|edition)\b", split[3])
            and (hints or (split[2] in "!?" and len(compact(base)) >= 10))):
        prefix = split[1] + (split[2] if split[2] in "!?" else "")
        if re.fullmatch(r"[A-Za-z0-9]+(?: [A-Za-z0-9]+){0,5}[!?]?", prefix):
            return "search", prefix
    if (hints and re.search(r"(?i)\s(?:studios?|games|productions)$", display_label(title))
            and compact(base) != compact(title) and re.fullmatch(r"[A-Za-z]{10,45}", launcher)):
        phrase = segmented(launcher)
        if 3 <= len(phrase.split()) <= 6:
            return "search", phrase.title()
    return None
