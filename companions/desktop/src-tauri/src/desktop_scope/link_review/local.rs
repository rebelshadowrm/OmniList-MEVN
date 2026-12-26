use super::*;
use crate::game_inventory::automatic::version;

fn choices(details: &Value) -> Vec<Value> {
    let mut result = Vec::new();
    for entry in std::iter::once(&details["thread"])
        .chain(details["candidates"].as_array().into_iter().flatten())
    {
        if let Some(id) = entry["id"]
            .as_str()
            .filter(|id| f95_discovery::public_thread(id))
        {
            if !result.iter().any(|v: &Value| v["id"] == id) {
                result.push(json!({"id":id,"title":entry["title"],"creator":entry["creator"],"reason":details["reason"]}));
            }
        }
    }
    result
}

fn merge(patch: &mut Value, name: &str, value: Value, issues: &mut BTreeSet<String>) {
    if value.is_null() {
        return;
    }
    if patch[name].is_null() {
        patch[name] = value;
    } else if patch[name] != value {
        issues.insert(format!("Copies disagree on {name}. Review local history."));
    }
}

fn personal_fields(local: &Value, patch: &mut Value, issues: &mut BTreeSet<String>) {
    if let Some(rating) = local["rating"].as_f64() {
        if (0.0..=10.0).contains(&rating) {
            merge(patch, "rating", json!(rating), issues);
        } else {
            issues.insert("Review the local rating.".into());
        }
    }
    if let Some(state) = local["state"].as_str() {
        match state {
            "caught_up" => merge(patch, "status", json!("caught-up"), issues),
            "completed" | "dropped" | "on_hold" | "unstarted" | "in_progress" => merge(
                patch,
                "status",
                json!(companion::outbound_state(state)),
                issues,
            ),
            _ => {
                issues.insert("Review the local play status.".into());
            }
        }
    }
    if let Some(value) = local["followed"].as_i64() {
        merge(patch, "following", json!(value == 1), issues);
    }
    if let Some(played) = local["playedVersion"]
        .as_str()
        .filter(|v| !v.trim().is_empty())
    {
        if let Some(played) = version(Some(played.to_string())) {
            merge(patch, "lastPlayedVersion", json!({"value":played}), issues);
        } else {
            issues.insert("Review the played version before sharing.".into());
        }
    }
    if let Some(value) = local["progress"]
        .as_str()
        .and_then(|v| v.trim().trim_end_matches('%').parse::<u64>().ok())
        .filter(|v| *v <= 100)
    {
        merge(patch, "progress", json!(value), issues);
        patch["progressUnit"] = json!("percent");
    }
}

impl Library {
    fn link_history(&self, member: &str, history: &mut Vec<Value>) -> Result<()> {
        let mut query = self.db.prepare(
            "SELECT s.id,strftime('%Y-%m-%dT%H:%M:%fZ',s.started)
            FROM session s JOIN installation i ON i.id=s.installation WHERE i.media_id=?
            AND s.state='process tree exited' AND s.seconds>0 ORDER BY s.started,s.id",
        )?;
        let mut source = query.query([member])?;
        while let Some(row) = source.next()? {
            let id: String = row.get(0)?;
            let Some(occurred) = row.get::<_, Option<String>>(1)? else {
                continue;
            };
            // A current install or an edit timestamp cannot prove which release
            // the person played in an earlier session.
            let key = history_migration::digest(&("desktop-session", &id, &occurred))?;
            history.push(json!({"eventKey":key,"occurredAt":occurred,"kind":"played"}));
        }
        Ok(())
    }

    pub(super) fn local_links(&self, selected: Option<&BTreeSet<String>>) -> Result<Vec<Local>> {
        let works = if let Some(ids) = selected {
            self.installed_selection(ids)?
        } else {
            self.inventory_plan()?
        };
        let discovered = self.f95_discovery()?;
        let mut installs = BTreeMap::<&str, Vec<&Value>>::new();
        for row in discovered["rows"].as_array().unwrap() {
            installs
                .entry(row["media"].as_str().unwrap())
                .or_default()
                .push(row);
        }
        let mut by_work = BTreeMap::<String, Vec<String>>::new();
        for (media, evidence) in &works {
            if evidence.current.is_empty()
                && !evidence.played
                && !evidence.saves
                && !installs.contains_key(media.as_str())
            {
                continue;
            }
            let key = if evidence.threads.len() == 1 {
                format!("F95:{}", evidence.threads.first().unwrap())
            } else {
                format!("local:{media}")
            };
            by_work.entry(key).or_default().push(media.clone());
        }
        // Include offline installs, but never count them as current.
        for media in installs.keys().filter(|m| !works.contains_key(**m)) {
            by_work
                .entry(format!("local:{media}"))
                .or_default()
                .push(media.to_string());
        }
        // A provider can describe several releases on separate account pages.
        // Split before applying a selection, including a preview of just one of
        // those pages. Never use the first local ID to represent both pages'
        // history, ratings or edit approvals.
        let pages = self.db.prepare("SELECT media,entity FROM desktop_account_media")?
            .query_map([], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?
            .collect::<rusqlite::Result<BTreeMap<_,_>>>()?;
        let mut groups = Vec::new();
        for (key, members) in by_work {
            let distinct = members.iter().filter_map(|m| pages.get(m)).collect::<BTreeSet<_>>();
            if distinct.len() < 2 {
                groups.push((key, members, false));
                continue;
            }
            let mut separate = BTreeMap::<String, Vec<String>>::new();
            for member in members {
                let page = pages.get(&member).map(|id| format!("page:{id}"))
                    .unwrap_or_else(|| format!("local:{member}"));
                separate.entry(page).or_default().push(member);
            }
            for rows in separate.into_values() {
                groups.push((key.clone(), rows, true));
            }
        }
        let mut result = Vec::new();
        let mut candidate=self.db.prepare("SELECT c.thread,c.reason,c.approved,c.fingerprint FROM desktop_link_candidate c
            JOIN observation o ON o.installation=c.installation
            WHERE c.installation=? AND c.evidence=? AND c.fingerprint=coalesce(json_extract(o.details,'$.fingerprint'),json_extract(o.details,'$.linkFingerprint'),'stamp:'||json_extract(o.details,'$.installStamp'))")?;
        for (key, members, shared) in groups {
            let media = &members[0];
            if selected.is_some_and(|scope| !scope.contains(media)) {
                continue;
            }
            let thread = key.strip_prefix("F95:");
            let mut title: String =
                self.db
                    .query_row("SELECT title FROM media WHERE id=?", [media], |r| r.get(0))?;
            let mut copies = Vec::new();
            let mut other_refs = BTreeSet::new();
            let mut traces = BTreeSet::new();
            let mut installed = BTreeSet::new();
            let mut recorded = false;
            let mut manual = false;
            let mut played = false;
            let mut save_played = false;
            let mut saves = false;
            let mut live = 0;
            let mut conflict = false;
            let mut disconnected = false;
            let mut mixed = false;
            let mut issues = BTreeSet::new();
            let mut patch = json!({"visibility":"public"});
            let mut history = Vec::new();
            let mut checked = Vec::new();
            let mut known_entities = BTreeSet::new();
            for member in &members {
                for row in self.strings(
                    "SELECT upper(provider)||' '||external_id FROM provider_ref
                    WHERE domain='GAME' AND media_id=? AND upper(provider)<>'F95'",
                    [member],
                )? {
                    other_refs.insert(row);
                }
                if let Some(id) = pages.get(member) {
                    known_entities.insert(id.clone());
                }
                personal_fields(&self.companion_local(member)?, &mut patch, &mut issues);
                self.link_history(member, &mut history)?;
                let item = works.get(member);
                if let Some(e) = item {
                    recorded |= e.recorded;
                    played |= e.played;
                    save_played |= e.save_played;
                    saves |= e.saves;
                    live += e.current.len();
                    conflict |= e.ambiguous || e.threads.len() > 1;
                    mixed |= thread.is_some()
                        && !e.recorded
                        && !e.current.is_subset(&e.confirmed_copies);
                    if e.recorded {
                        traces.insert("Recorded provider ID");
                    }
                    installed.extend(e.versions.iter().cloned());
                }
                for entry in installs.get(member.as_str()).into_iter().flatten() {
                    let installation = entry["installation"].as_str().unwrap();
                    let current = item.is_some_and(|e| e.current.contains(installation));
                    disconnected |= !current;
                    if let Some(value) = entry["fileIdentity"]["title"]
                        .as_str()
                        .filter(|_| copies.is_empty())
                    {
                        title = value.into();
                    }
                    let saved = candidate
                        .query_row(params![installation, entry["evidence"].as_str()], |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, bool>(2)?,
                                r.get::<_, String>(3)?,
                            ))
                        })
                        .optional()?;
                    let mut proposals = choices(entry);
                    if let Some((body, reason, approved, fingerprint)) = saved {
                        let hint: Value = serde_json::from_str(&body)?;
                        if approved
                            && entry["reason"] == "confirmed_thread"
                            && hint["id"] == entry["thread"]["id"]
                        {
                            manual |= reason == "manual_review";
                            traces.insert(match reason.as_str() {
                                "bundled_thread" => "Bundled thread",
                                "manual_review" => "You chose the F95 listing",
                                "package_name_match" => "Launcher, package, engine and verified F95 title",
                                _ => "Package title + two thread checks",
                            });
                            checked.push(Check {
                                install: installation.into(),
                                fingerprint,
                                bundled: reason == "bundled_thread",
                                package_name: reason == "package_name_match",
                                identity: entry["fileIdentity"].clone(),
                                hint,
                            });
                        } else if !approved {
                            proposals.retain(|v| v["id"] != hint["id"]);
                            proposals.insert(0,json!({"id":hint["id"],"title":hint["title"],"creator":hint["creator"],"reason":reason}));
                        }
                    }
                    match entry["reason"].as_str() {
                        Some("confirmed_thread") => {
                            traces.insert("Confirmed ID");
                        }
                        Some("bundled_thread") => {
                            traces.insert("Bundled thread");
                        }
                        Some(
                            "conflicting_file_titles"
                            | "conflicting_bundled_threads"
                            | "conflicting_recorded_links",
                        ) => {
                            conflict = true;
                        }
                        _ => {}
                    }
                    if !entry["fileIdentity"]["title"].is_null() {
                        traces.insert("Declared title");
                    }
                    let editable = current
                        && !entry["fileIdentity"].is_null()
                        && entry["recordedChoices"]
                            .as_array()
                            .is_some_and(Vec::is_empty)
                        && !matches!(
                            entry["reason"].as_str(),
                            Some("confirmed_thread" | "bundled_thread")
                        );
                    copies.push(json!({"installation":installation,"title":entry["title"],"evidence":entry["evidence"],
                        "path":entry["path"],"source":entry["fileIdentity"]["source"],"creator":entry["fileIdentity"]["creator"],
                        "declaredTitle":entry["fileIdentity"]["title"],"engine":entry["engine"],
                        "version":entry["version"],"reason":entry["reason"],"current":current,"editable":editable,
                        "confirmed":entry["reason"]=="confirmed_thread","choices":if editable {proposals}else{Vec::new()}}));
                }
            }
            if live > 0 {
                traces.insert("Installed");
            }
            if played {
                traces.insert("Played");
                if save_played {
                    traces.insert("Save slots found");
                }
                if patch["status"].is_null()
                    && (save_played
                        || !history.is_empty()
                        || patch["lastPlayedVersion"].is_object())
                {
                    patch["status"] = json!("playing");
                }
            }
            let save_only = live == 0 && !played && saves;
            if save_only {
                traces.insert("Save only");
            }
            if installed.len() == 1 {
                if let Some(Some(value)) = installed.first() {
                    patch["installedVersion"] = json!({"value":value});
                }
            }
            let body = json!({"baseRevision":0,"media":{"kind":"GAME","externalRefs":[{"provider":"F95","domain":"GAME","externalId":thread}]},
                "patch":patch,"history":history});
            let sole_provider = !conflict && known_entities.len() <= 1 && !disconnected
                && !mixed && live > 0 && thread.is_none() && other_refs.len() == 1 && issues.is_empty();
            let reason = if shared {
                "Separate OmniList pages share this F95 ID. Review the pages before changing their sources."
            } else if conflict || known_entities.len() > 1 {
                "Conflicting local identities. Review the copies."
            } else if save_only {
                "Save files alone do not establish play or installation."
            } else if disconnected || live == 0 && !played {
                "Installation unavailable. Rescan its folder."
            } else if mixed {
                "Identify every copy of this game first."
            } else if thread.is_none() && !other_refs.is_empty() {
                "Review this provider in Catalog or confirm an F95 ID."
            } else if thread.is_none()
                && copies
                    .iter()
                    .any(|c| c["choices"].as_array().is_some_and(|v| !v.is_empty()))
            {
                "Confirm a suggested thread or paste the correct ID."
            } else if thread.is_none() {
                "No confirmed thread. Search or paste an F95 ID."
            } else if !issues.is_empty() {
                issues.first().unwrap()
            } else {
                ""
            };
            let row = json!({"media":media,"members":members,"title":title,"thread":thread,"sharedThread":shared,"references":other_refs,
                "installs":copies,"copies":live,"recorded":recorded,"manual":manual,"played":played,"saveOnly":save_only,
                "installed":installed,"playedVersion":patch["lastPlayedVersion"]["value"],"rating":patch["rating"],
                "localStatus":patch["status"],"savePlayed":save_played,"sessions":history.len(),"evidence":traces,"hold":reason,
                "catalogEligible":!conflict && !mixed && !disconnected && live>0 && thread.is_none()
                    && other_refs.is_empty() && known_entities.len()<=1 && issues.is_empty(),
                "soleProvider":sole_provider,"identify":!save_only && (thread.is_none() || conflict || mixed),"entity":known_entities.first()});
            result.push(Local { row, body, checked });
        }
        result.sort_by_cached_key(|item| {
            item.row["title"]
                .as_str()
                .unwrap_or_default()
                .to_lowercase()
        });
        Ok(result)
    }
}
