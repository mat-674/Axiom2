use crate::pi::{Engine, Profile};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

#[derive(Serialize)]
pub struct Session {
    file: String,
    title: String,
    modified: u64,
    revision: String,
}

fn matches_project(actual: &str, cwd: &Path) -> bool {
    let target = cwd.to_string_lossy();
    if cfg!(windows) {
        actual
            .replace('/', "\\")
            .eq_ignore_ascii_case(&target.replace('/', "\\"))
    } else {
        actual == target
    }
}

pub(crate) fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    meta.is_symlink()
}

// Pi stores the expanded skill in the first user message, not the slash command.
fn skill_prompt(text: &str) -> Option<(&str, &str)> {
    let (header, body) = text.strip_prefix("<skill name=\"")?.split_once('\n')?;
    let (name, path) = header
        .trim_end_matches('\r')
        .strip_suffix("\">")?
        .split_once("\" location=\"")?;
    if name.is_empty() || path.is_empty() || name.contains('"') || path.contains('"') {
        return None;
    }
    body.match_indices("\n</skill>").find_map(|(i, tag)| {
        let rest = &body[i + tag.len()..];
        if rest.is_empty() {
            return Some((name, ""));
        }
        let prompt = rest
            .strip_prefix("\n\n")
            .or_else(|| rest.strip_prefix("\r\n\r\n"))?;
        Some((name, prompt))
    })
}

fn prompt_title(text: &str) -> String {
    let skill = skill_prompt(text);
    let prompt = skill.map_or(text, |(_, prompt)| prompt);
    // Axiom appends UTF-8 files as fenced sections. Keep their contents out of titles.
    let prompt = prompt
        .split_once("\n\nФайл: \"")
        .map_or(prompt, |(head, _)| head);
    match skill {
        Some((name, _)) if prompt.is_empty() => format!("/skill:{name}"),
        Some((name, _)) => format!("/skill:{name} {prompt}"),
        None => prompt.to_owned(),
    }
}

fn summarize(file: &Path, cwd: &Path) -> Option<Session> {
    let meta = file.symlink_metadata().ok()?;
    if file.extension()? != "jsonl" || linked(&meta) || !meta.is_file() {
        return None;
    }
    let mut fd = File::open(file).ok()?;
    let meta = fd.metadata().ok()?;
    let modified = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    let length = meta.len();
    let mut data = Vec::new();
    // Avoid reading the entire transcript (including base64 attachments) just to draw the sidebar.
    const PREFIX: u64 = 256 * 1024;
    fd.by_ref().take(PREFIX).read_to_end(&mut data).ok()?;
    if length > PREFIX {
        fd.seek(SeekFrom::Start(PREFIX.max(length - 65536))).ok()?;
        data.push(b'\n');
        fd.take(65536).read_to_end(&mut data).ok()?;
    }
    let mut lines = data.split(|b| *b == b'\n');
    let first = lines.next()?;
    let header = serde_json::from_slice::<Value>(first).ok()?;
    if header["type"] != "session"
        || header["id"].as_str()?.is_empty()
        || !matches_project(header["cwd"].as_str()?, cwd)
    {
        return None;
    }
    // Bind the confirmation to this session in this profile, not just its display name.
    let revision = Sha256::new()
        .chain_update(file.as_os_str().as_encoded_bytes())
        .chain_update(modified.as_nanos().to_le_bytes())
        .chain_update(length.to_le_bytes())
        .chain_update(first)
        .finalize();
    let (mut prompt, mut title) = (None, None);
    // Edits append a sibling, not a rewrite. Track each sampled entry's first
    // user on its own branch, without retaining whole messages/attachments.
    // For a large transcript the sampled tail may have a missing parent; in
    // that case keep the bounded prefix fallback just as for old flat logs.
    let mut roots = std::collections::HashMap::<String, Option<usize>>::new();
    let mut labels = Vec::new();
    let mut active = None;
    for line in lines {
        let Ok(item) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        if item["type"] == "session_info" {
            title = item["name"].as_str().map(str::to_owned);
        }
        let parent = &item["parentId"];
        let mut root = if parent.is_null() {
            Some(None)
        } else {
            parent.as_str().and_then(|id| roots.get(id).copied())
        };
        if (prompt.is_none() || root == Some(None)) && item["message"]["role"] == "user" {
            let content = &item["message"]["content"];
            let label = content
                .as_str()
                .or_else(|| {
                    content
                        .as_array()?
                        .iter()
                        .find_map(|block| block["text"].as_str())
                })
                .map(prompt_title);
            if let Some(label) = label {
                let index = labels.len();
                labels.push(label);
                prompt.get_or_insert(index);
                if root.is_some() {
                    root = Some(Some(index));
                }
            }
        }
        if let (Some(id), Some(first)) = (item["id"].as_str(), root) {
            roots.insert(id.to_owned(), first);
            active = first;
        }
    }
    let text = title
        .or_else(|| active.or(prompt).map(|i| labels.swap_remove(i)))
        .unwrap_or_else(|| "Чат Pi".into());
    Some(Session {
        file: file.file_name()?.to_str()?.into(),
        title: text.trim().chars().take(100).collect(),
        modified: modified.as_millis() as u64,
        revision: revision.iter().map(|b| format!("{b:02x}")).collect(),
    })
}

fn sibling(dir: &Path, file: &str) -> Result<PathBuf, String> {
    if Path::new(file).file_name().and_then(|s| s.to_str()) != Some(file)
        || file.contains(['/', '\\', ':'])
    {
        return Err("Некорректное имя сессии".into());
    }
    Ok(dir.join(file))
}

pub fn resolve(dir: &Path, file: &str, cwd: &Path) -> Result<PathBuf, String> {
    let path = sibling(dir, file)?;
    summarize(&path, cwd).ok_or("Чат не найден в этом проекте")?;
    Ok(path)
}

pub fn delete(
    dir: &Path,
    file: &str,
    cwd: &Path,
    revision: &str,
    inactive: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<(), String> {
    let path = sibling(dir, file)?;
    if !dir.is_absolute() || linked(&dir.symlink_metadata().map_err(|e| e.to_string())?) {
        return Err("Нельзя удалять чаты через ссылку на папку".into());
    }
    let session = summarize(&path, cwd).ok_or("Чат не найден в этом проекте")?;
    if session.revision != revision {
        return Err("Чат изменился. Проверьте его и повторите удаление.".into());
    }
    inactive(&path)?;
    fs::remove_file(path).map_err(|e| format!("Не удалось удалить чат: {e}"))
}

// get_messages is the model context, not the transcript. Only if it starts
// with a compaction do we ask Pi for get_entries. Never forward the raw tree
// (including other branches, hidden extension data and system prompts) to JS.
pub fn archived_messages(data: &mut Value) -> Option<Vec<Value>> {
    use std::collections::{HashMap, HashSet};
    let mut entries: HashMap<String, Value> = HashMap::new();
    let mut leaf = data["leafId"].as_str()?.to_owned();
    for e in data["entries"].as_array_mut()? {
        let Some(id) = e["id"].as_str().map(str::to_owned) else {
            continue;
        };
        if entries.insert(id, e.take()).is_some() {
            return None;
        }
    }
    let mut path = Vec::new();
    let mut edited = HashSet::new();
    loop {
        // Removing visited entries also rejects cycles and dangling parents.
        let entry = entries.remove(&leaf)?;
        if entry["type"] == "context_edit" {
            edited.insert(entry["targetId"].as_str()?.to_owned());
        }
        let parent = entry["parentId"].as_str().map(str::to_owned);
        path.push(entry);
        let Some(id) = parent else { break };
        leaf = id;
    }
    path.reverse();
    let compact = path.iter().rposition(|e| e["type"] == "compaction")?;
    let kept = path[compact]["firstKeptEntryId"].as_str()?;
    let end = path[..=compact].iter().position(|e| e["id"] == kept)?;
    let mut messages = Vec::new();
    for mut entry in path.into_iter().take(end) {
        if entry["type"] != "message" || edited.contains(entry["id"].as_str()?) {
            continue;
        }
        let m = &mut entry["message"];
        match m["role"].as_str() {
            Some("user" | "assistant" | "toolResult" | "bashExecution") => messages.push(m.take()),
            Some("custom") if m["display"] == true => messages.push(m.take()),
            _ => {}
        }
    }
    Some(messages)
}

pub fn filter_archive(event: &mut Value) {
    let messages = archived_messages(&mut event["data"]).unwrap_or_default();
    event["data"] = serde_json::json!({"messages":messages});
}

// Use a stable cursor even on filesystems where many sessions have the same
// timestamp. Skip earlier files before reading their (potentially large) JSONL.
#[derive(serde::Deserialize)]
pub struct Cursor {
    modified: u64,
    file: String,
}

fn page(
    dir: &Path,
    cwd: &Path,
    limit: usize,
    after: Option<Cursor>,
) -> Result<Vec<Session>, String> {
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut files: Vec<_> = fs::read_dir(dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .filter_map(|entry| {
            let file = entry.path();
            let name = file.file_name()?.to_str()?.to_owned();
            if file.extension()? != "jsonl" {
                return None;
            }
            let modified = entry
                .metadata()
                .ok()?
                .modified()
                .ok()?
                .duration_since(UNIX_EPOCH)
                .ok()?
                .as_millis() as u64;
            if after.as_ref().is_some_and(|c| {
                modified > c.modified || (modified == c.modified && name <= c.file)
            }) {
                return None;
            }
            Some((std::cmp::Reverse(modified), name))
        })
        .collect();
    files.sort_unstable();
    Ok(files
        .into_iter()
        .filter_map(|(_, name)| summarize(&dir.join(name), cwd))
        .take(limit.saturating_add(1))
        .collect())
}

#[tauri::command]
pub async fn list_sessions(
    app: tauri::AppHandle,
    engine: tauri::State<'_, Engine>,
    profile: Profile,
    cwd: PathBuf,
    limit: usize,
    after: Option<Cursor>,
) -> Result<Vec<Session>, String> {
    let dir = engine.directory(profile, &cwd);
    tokio::task::spawn_blocking(move || {
        #[cfg(not(target_os = "android"))]
        let dir = dir.or_else(|_| crate::pi::cold_directory(&app, profile, &cwd));
        #[cfg(target_os = "android")]
        let _ = app;
        page(&dir?, &cwd, limit, after)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn archive_keeps_only_the_selected_prefix_before_compaction() {
        let mut reply = serde_json::json!({"data":{"leafId":"tail","entries":[
            {"type":"message","id":"root","message":{"role":"user","content":"first"}},
            {"type":"message","id":"other","parentId":"root","message":{"role":"assistant","content":"private branch"}},
            {"type":"message","id":"s","parentId":"root","message":{"role":"system","content":"private system"}},
            {"type":"message","id":"e","parentId":"s","message":{"role":"assistant","content":"edited out"}},
            {"type":"context_edit","id":"edit","parentId":"e","targetId":"e","replacement":null},
            {"type":"message","id":"kept","parentId":"edit","message":{"role":"user","content":"already in context"}},
            {"type":"compaction","id":"compact","parentId":"kept","firstKeptEntryId":"kept"},
            {"type":"message","id":"tail","parentId":"compact","message":{"role":"assistant","content":"new"}}
        ]}});
        let mut invalid = reply["data"].clone();
        invalid["entries"][0]["parentId"] = "tail".into();
        assert!(archived_messages(&mut invalid).is_none());
        filter_archive(&mut reply);
        assert_eq!(
            reply["data"],
            serde_json::json!({"messages":[{"role":"user","content":"first"}]})
        );
    }

    #[test]
    fn page_cursor_skips_foreign_sessions_and_handles_tied_times() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        for (file, cwd) in [("a", "one"), ("b", "two"), ("c", "one"), ("d", "one")] {
            let path = dir.join(format!("{file}.jsonl"));
            fs::write(
                &path,
                serde_json::json!({"type":"session", "id":file, "cwd":cwd}).to_string(),
            )
            .unwrap();
            File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(UNIX_EPOCH + std::time::Duration::from_secs(1234567890))
                .unwrap();
        }
        let cwd = Path::new("one");
        let first = page(dir, cwd, 1, None).unwrap();
        assert_eq!(first.len(), 2);
        assert_eq!(first[0].file, "a.jsonl");
        let cursor = Cursor {
            file: first[0].file.clone(),
            modified: first[0].modified,
        };
        let more = page(dir, cwd, 2, Some(cursor)).unwrap();
        assert_eq!(more.len(), 2);
        assert_eq!(more[0].file, "c.jsonl");
        assert_eq!(more[1].file, "d.jsonl");
    }

    #[test]
    fn sessions_belong_to_one_project() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("chat.jsonl");
        fs::write(&path, "{\"type\":\"session\",\"id\":\"test\",\"cwd\":\"a\"}\n{\"message\":{\"role\":\"user\",\"content\":[{\"text\":\"Привет\"}]}}\n").unwrap();
        assert_eq!(summarize(&path, Path::new("a")).unwrap().title, "Привет");
        assert_eq!(
            resolve(dir.path(), "chat.jsonl", Path::new("a")).unwrap(),
            path
        );
        assert!(resolve(dir.path(), "chat.jsonl", Path::new("b")).is_err());
        assert!(resolve(dir.path(), "../chat.jsonl", Path::new("a")).is_err());
    }

    #[test]
    fn edited_first_prompt_names_the_active_branch_without_overriding_explicit_names() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("chat.jsonl");
        let log = r#"{"type":"session","id":"test","cwd":"a"}
{"type":"message","id":"s","parentId":null,"message":{"role":"system"}}
{"type":"message","id":"a","parentId":"s","message":{"role":"user","content":"original"}}
{"type":"message","id":"b","parentId":"s","message":{"role":"user","content":"replacement"}}
{"type":"message","id":"c","parentId":"b","message":{"role":"user","content":"later"}}"#;
        fs::write(&path, log).unwrap();
        let name = || summarize(&path, Path::new("a")).unwrap().title;
        assert_eq!(name(), "replacement");
        fs::write(
            &path,
            format!("{log}\n{{\"type\":\"session_info\",\"name\":\"custom\"}}\n"),
        )
        .unwrap();
        assert_eq!(name(), "custom");
    }

    #[test]
    fn attachments_do_not_enter_the_title() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("chat.jsonl");
        let msg = serde_json::json!({"message":{"role":"user","content":[{"text":"Проверь\n\nФайл: \"notes.txt\"\n```\nprivate\n```"}]}});
        fs::write(
            &path,
            format!("{{\"type\":\"session\",\"id\":\"test\",\"cwd\":\"a\"}}\n{msg}\n"),
        )
        .unwrap();
        assert_eq!(summarize(&path, Path::new("a")).unwrap().title, "Проверь");
    }

    #[test]
    fn skill_titles_exclude_instructions_and_paths() {
        let skill = "<skill name=\"review\" location=\"C:\\test\\SKILL.md\">\nprivate\n</skill>";
        assert_eq!(prompt_title(skill), "/skill:review");
        let text = format!("{skill}\n\nПроверь\n\nФайл: \"notes.txt\"\n```\nfile\n```");
        assert_eq!(prompt_title(&text), "/skill:review Проверь");
        let example = format!("Пример: {skill}");
        assert_eq!(prompt_title(&example), example);
    }

    #[test]
    fn deletes_only_the_confirmed_inactive_session() {
        let dir = tempfile::tempdir().unwrap();
        let current = dir.path().join("open.jsonl");
        let chat = dir.path().join("chat.jsonl");
        let cwd = Path::new("demo");
        let header = r#"{"type":"session","id":"demo-id","cwd":"demo"}"#;
        fs::write(&current, header).unwrap();
        fs::write(&chat, header).unwrap();
        let revision = summarize(&chat, cwd).unwrap().revision;
        assert!(delete(dir.path(), "chat.jsonl", cwd, &revision, |_| Err(
            "active".into()
        ))
        .is_err());
        assert!(delete(dir.path(), "../chat.jsonl", cwd, &revision, |_| Ok(())).is_err());
        assert!(delete(
            dir.path(),
            "chat.jsonl",
            Path::new("other"),
            &revision,
            |_| Ok(())
        )
        .is_err());
        fs::write(&chat, format!("{header}\n{{}}\n")).unwrap();
        assert!(delete(dir.path(), "chat.jsonl", cwd, &revision, |_| Ok(())).is_err());
        let fresh = summarize(&chat, cwd).unwrap();
        delete(dir.path(), "chat.jsonl", cwd, &fresh.revision, |_| Ok(())).unwrap();
        assert!(!chat.exists());
        assert_eq!(fs::read_to_string(&current).unwrap(), header);
    }

    #[test]
    fn deletion_rejects_aliases_and_other_profiles() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let cwd = Path::new("demo");
        let current = a.path().join("current.jsonl");
        fs::write(&current, r#"{"type":"session","id":"id","cwd":"demo"}"#).unwrap();
        let alias = a.path().join("alias.jsonl");
        fs::hard_link(&current, &alias).unwrap();
        let revision = summarize(&alias, cwd).unwrap().revision;
        assert!(delete(a.path(), "alias.jsonl", cwd, &revision, |path| {
            if same_file::is_same_file(path, &current).unwrap() {
                Err("active".into())
            } else {
                Ok(())
            }
        })
        .is_err());
        let other = b.path().join("alias.jsonl");
        fs::copy(&alias, &other).unwrap();
        assert!(delete(b.path(), "alias.jsonl", cwd, &revision, |_| Ok(())).is_err());
        delete(
            b.path(),
            "alias.jsonl",
            cwd,
            &summarize(&other, cwd).unwrap().revision,
            |_| Ok(()),
        )
        .unwrap();
        assert!(alias.exists() && current.exists() && !other.exists());
    }
}
