use crate::pi::Engine;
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

fn linked(meta: &fs::Metadata) -> bool {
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
    for line in lines {
        let Ok(item) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        if item["type"] == "session_info" {
            title = item["name"].as_str().map(str::to_owned);
        }
        if prompt.is_none() && item["message"]["role"] == "user" {
            let content = &item["message"]["content"];
            prompt = content
                .as_str()
                .or_else(|| {
                    content
                        .as_array()?
                        .iter()
                        .find_map(|block| block["text"].as_str())
                })
                .map(prompt_title);
        }
    }
    let text = title.or(prompt).unwrap_or_else(|| "Чат Pi".into());
    Some(Session {
        file: file.file_name()?.to_str()?.into(),
        title: text.trim().chars().take(100).collect(),
        modified: modified.as_millis() as u64,
        revision: revision.iter().map(|b| format!("{b:02x}")).collect(),
    })
}

fn sibling(current: &Path, file: &str) -> Result<PathBuf, String> {
    if Path::new(file).file_name().and_then(|s| s.to_str()) != Some(file)
        || file.contains(['/', '\\', ':'])
    {
        return Err("Некорректное имя сессии".into());
    }
    Ok(current.with_file_name(file))
}

pub fn resolve(current: &Path, file: &str, cwd: &Path) -> Result<PathBuf, String> {
    let path = sibling(current, file)?;
    summarize(&path, cwd).ok_or("Чат не найден в этом проекте")?;
    Ok(path)
}

pub fn delete(current: &Path, file: &str, cwd: &Path, revision: &str) -> Result<(), String> {
    let path = sibling(current, file)?;
    let dir = path.parent().ok_or("Нет каталога сессий")?;
    if !dir.is_absolute() || linked(&dir.symlink_metadata().map_err(|e| e.to_string())?) {
        return Err("Нельзя удалять чаты через ссылку на папку".into());
    }
    if current == path
        || (current.try_exists().map_err(|e| e.to_string())?
            && same_file::is_same_file(current, &path).map_err(|e| e.to_string())?)
    {
        return Err("Сначала переключитесь на другой чат".into());
    }
    let session = summarize(&path, cwd).ok_or("Чат не найден в этом проекте")?;
    if session.revision != revision {
        return Err("Чат изменился. Проверьте его и повторите удаление.".into());
    }
    fs::remove_file(path).map_err(|e| format!("Не удалось удалить чат: {e}"))
}

#[tauri::command]
pub async fn list_sessions(engine: tauri::State<'_, Engine>) -> Result<Vec<Session>, String> {
    let (cwd, current) = engine.session().await?;
    tokio::task::spawn_blocking(move || {
        let Some(dir) = current.parent().filter(|d| d.is_dir()) else {
            return Ok(Vec::new());
        };
        let mut files: Vec<_> = fs::read_dir(dir)
            .map_err(|e| e.to_string())?
            .flatten()
            .filter_map(|entry| {
                let file = entry.path();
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
                Some((modified, file))
            })
            .collect();
        files.sort_by_key(|(time, _)| std::cmp::Reverse(*time));
        let mut sessions: Vec<_> = files
            .into_iter()
            .filter_map(|(_, path)| summarize(&path, &cwd))
            .take(250)
            .collect();
        // An older open chat must still have its own action button.
        if sessions.len() == 250
            && !sessions
                .iter()
                .any(|s| Some(s.file.as_str()) == current.file_name().and_then(|n| n.to_str()))
        {
            sessions.extend(summarize(&current, &cwd));
        }
        Ok(sessions)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sessions_belong_to_one_project() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("chat.jsonl");
        fs::write(&path, "{\"type\":\"session\",\"id\":\"test\",\"cwd\":\"a\"}\n{\"message\":{\"role\":\"user\",\"content\":[{\"text\":\"Привет\"}]}}\n").unwrap();
        assert_eq!(summarize(&path, Path::new("a")).unwrap().title, "Привет");
        assert!(resolve(&path, "chat.jsonl", Path::new("b")).is_err());
        assert!(resolve(&path, "../chat.jsonl", Path::new("a")).is_err());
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
        assert!(delete(&chat, "chat.jsonl", cwd, &revision).is_err());
        assert!(delete(&current, "../chat.jsonl", cwd, &revision).is_err());
        assert!(delete(&current, "chat.jsonl", Path::new("other"), &revision).is_err());
        fs::write(&chat, format!("{header}\n{{}}\n")).unwrap();
        assert!(delete(&current, "chat.jsonl", cwd, &revision).is_err());
        let fresh = summarize(&chat, cwd).unwrap();
        delete(&current, "chat.jsonl", cwd, &fresh.revision).unwrap();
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
        assert!(delete(&current, "alias.jsonl", cwd, &revision).is_err());
        let other = b.path().join("alias.jsonl");
        fs::copy(&alias, &other).unwrap();
        let new = b.path().join("not-saved.jsonl");
        assert!(delete(&new, "alias.jsonl", cwd, &revision).is_err());
        delete(
            &new,
            "alias.jsonl",
            cwd,
            &summarize(&other, cwd).unwrap().revision,
        )
        .unwrap();
        assert!(alias.exists() && current.exists() && !other.exists());
    }
}
