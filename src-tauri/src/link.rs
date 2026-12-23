//! The network worker is bundled next to the executable (or in Android's
//! nativeLibraryDir). No PATH lookup, listening localhost API or shell.
use crate::pi::{self, Engine, Profile};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{json, Value};
use std::{path::PathBuf, process::Stdio};
use tauri::{ipc::Channel, AppHandle, State};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::Mutex,
};

struct Process {
    child: Child,
    input: ChildStdin,
    #[cfg(windows)]
    _job: std::os::windows::io::OwnedHandle,
}
#[derive(Default)]
pub struct Link(Mutex<Option<Process>>);

#[cfg(target_os = "android")]
pub fn native(name: &str) -> Result<PathBuf, String> {
    Ok(crate::app_paths()?.libraries.join(name))
}
fn inbox_dir(app: &AppHandle, path: &std::path::Path) -> Result<PathBuf, String> {
    let inbox = pi::data_dir(app)?.join("link/Received");
    let dir = path.parent().ok_or("Нет папки")?;
    if inbox.is_symlink()
        || dir.parent() != Some(&inbox)
        || path.file_name().and_then(|v| v.to_str()) != Some("project")
        || !dir
            .file_name()
            .is_some_and(|s| s.to_string_lossy().starts_with("Axiom-"))
        || dir.is_symlink()
        || path.is_symlink()
    {
        return Err("Нет такой передачи".into());
    }
    Ok(dir.to_owned())
}

#[tauri::command]
pub fn dismiss_copy(app: AppHandle, path: PathBuf) -> Result<(), String> {
    let file = inbox_dir(&app, &path)?.join("received.json");
    match std::fs::remove_file(file) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

// A received project stays inert until the user explicitly opens it. Import
// history only after Pi itself has identified the destination session folder.
#[tauri::command]
pub async fn import_project(
    app: AppHandle,
    engine: State<'_, Engine>,
    profile: Profile,
    path: PathBuf,
    cwd: Option<PathBuf>,
) -> Result<PathBuf, String> {
    use std::{
        fs,
        io::{BufRead, BufReader, Read, Write},
    };
    let dir = inbox_dir(&app, &path)?;
    #[cfg(target_os = "android")]
    let target = {
        let root = pi::work(&app)?.join("projects");
        if root.is_symlink() {
            return Err("Нет папки".into());
        }
        fs::create_dir_all(&root).map_err(|e| e.to_string())?;
        let name = dir.file_name().unwrap();
        let target = root.join(name);
        if target.is_symlink() || (target.exists() && path.exists()) {
            return Err("Имя проекта уже занято".into());
        }
        // Keep the inbox entry usable if the app stops between moving the
        // project, starting Pi and importing its history. Never adopt another
        // project that happens to have the same name.
        let moved = dir.join("moved-to-work");
        if cwd.is_none() && !target.is_dir() {
            if !moved.exists() {
                fs::File::create_new(&moved).map_err(|e| e.to_string())?;
            }
            if !moved.is_file() || moved.is_symlink() {
                return Err("Нет полученного проекта".into());
            }
            fs::rename(&path, &target).map_err(|e| e.to_string())?;
        }
        if !target.is_dir() || !moved.is_file() || moved.is_symlink() {
            return Err("Нет полученного проекта".into());
        }
        PathBuf::from("/work/projects").join(name)
    };
    #[cfg(not(target_os = "android"))]
    let target = path.clone();
    if let Some(cwd) = cwd {
        if cwd != target || engine.project(profile, &cwd).is_none() {
            return Err("Сначала откройте полученный проект".into());
        }
        let history = dir.join("sessions");
        if !history.is_dir() || history.is_symlink() {
            return Ok(target);
        }
        let dest = engine.directory(profile, &cwd)?;
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            let err = |e: std::io::Error| e.to_string();
            if dest.is_symlink() {
                return Err("Каталог истории не должен быть ссылкой".into());
            }
            fs::create_dir_all(&dest).map_err(err)?;
            for item in fs::read_dir(history).map_err(err)?.flatten() {
                let name = item.file_name();
                let file = item.path();
                if !item.file_type().is_ok_and(|t| t.is_file())
                    || file.extension().and_then(|s| s.to_str()) != Some("jsonl")
                    || dest.join(&name).exists()
                {
                    continue;
                }
                let mut src = BufReader::new(fs::File::open(file).map_err(err)?);
                let mut line = String::new();
                (&mut src)
                    .take(256 * 1024)
                    .read_line(&mut line)
                    .map_err(err)?;
                if !line.ends_with('\n') {
                    continue;
                }
                let Ok(mut header) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if header["type"] != "session" || !header["id"].is_string() {
                    continue;
                }
                header["cwd"] = json!(cwd);
                header.as_object_mut().unwrap().remove("parentSession");
                let mut out = tempfile::NamedTempFile::new_in(&dest).map_err(err)?;
                writeln!(out, "{header}").map_err(err)?;
                std::io::copy(&mut src, &mut out).map_err(err)?;
                out.persist_noclobber(dest.join(name))
                    .map_err(|e| e.to_string())?;
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())??;
    }
    Ok(target)
}
// Above 8192 JSON bytes Tauri switches a Channel to an extra cross-origin
// fetch. A single missing callback stalls *all* later channel indices. Keep
// Link and Android guest events on the ordered direct callback path, even
// for a large Unicode history block. Each channel has one serialized writer.
pub fn send_event(events: &Channel<Value>, event: Value) -> tauri::Result<()> {
    let data = serde_json::to_vec(&event)?;
    if data.len() < 8192 {
        return events.send(event);
    }
    let mut parts = data.chunks(6000).peekable();
    while let Some(part) = parts.next() {
        events.send(json!({"fragment":STANDARD.encode(part), "last":parts.peek().is_none()}))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn start_link(
    app: AppHandle,
    state: State<'_, Link>,
    events: Channel<Value>,
) -> Result<(), String> {
    let mut slot = state.0.lock().await;
    if let Some(mut old) = slot.take() {
        let _ = old.child.kill().await;
    }
    #[cfg(target_os = "android")]
    let path = native("libaxiomlink.so")?;
    #[cfg(not(target_os = "android"))]
    let path = {
        let dir = std::env::current_exe()
            .map_err(|e| e.to_string())?
            .with_file_name("axiom-link.exe");
        #[cfg(debug_assertions)]
        let dir = if dir.exists() {
            dir
        } else {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("runtime/axiom-link.exe")
        };
        dir
    };
    let mut cmd = Command::new(path);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.arg(pi::data_dir(&app)?.join("link"))
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // Android's ARM translator can stall between fork and exec. Never block
    // a runtime worker or keep the Link slot locked indefinitely. A late
    // Child is dropped with kill_on_drop, not registered over a newer one.
    #[cfg(target_os = "android")]
    let spawned = crate::spawn_sidecar(cmd).await?;
    #[cfg(not(target_os = "android"))]
    let spawned = cmd.spawn();
    let mut child = spawned.map_err(|e| format!("Не удалось запустить Axiom Link: {e}"))?;
    #[cfg(windows)]
    let job = pi::process_tree(&child).map_err(|e| e.to_string())?;
    let input = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    *slot = Some(Process {
        child,
        input,
        #[cfg(windows)]
        _job: job,
    });
    tokio::spawn(async move {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(event) = serde_json::from_str::<Value>(&line) {
                if send_event(&events, event).is_err() {
                    break;
                }
            }
        }
        let _ = events.send(json!({"kind":"closed"}));
    });
    Ok(())
}
#[tauri::command]
pub async fn link_command(
    app: AppHandle,
    state: State<'_, Link>,
    engine: State<'_, Engine>,
    mut request: Value,
) -> Result<(), String> {
    if request["op"] == "offer" {
        let profile: Profile =
            serde_json::from_value(request["profile"].clone()).map_err(|e| e.to_string())?;
        let expected = PathBuf::from(request["path"].as_str().ok_or("Нет проекта")?);
        let cwd = engine
            .project(profile, &expected)
            .ok_or("Сначала откройте проект на этом устройстве")?;
        // Keep private app data (including proxy config and Link snapshots)
        // out of archives. Only the projects themselves may be re-exported.
        let canonical = std::fs::canonicalize(&cwd).map_err(|e| e.to_string())?;
        let data = pi::data_dir(&app)?;
        for (private, inbox) in [
            (data.join("link"), true),
            (data.join("cliproxy"), false),
            (data.join("pi/agent"), false),
            (profile.dir(&app)?, false),
        ] {
            let root = match std::fs::canonicalize(private) {
                Ok(root) => root,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.to_string()),
            };
            let received = inbox
                && canonical
                    .strip_prefix(root.join("Received"))
                    .is_ok_and(|rel| {
                        let mut parts = rel.iter();
                        parts
                            .next()
                            .is_some_and(|s| s.to_string_lossy().starts_with("Axiom-"))
                            && parts.next().is_some_and(|s| s == "project")
                    });
            if root.starts_with(&canonical) || (canonical.starts_with(&root) && !received) {
                return Err("Выберите проект вне служебных папок Axiom2 и Pi".into());
            }
        }
        request["cwd"] = json!(expected);
        request["path"] = json!(cwd);
        request["name"] = json!(cwd
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("Выберите папку проекта")?);
        request["history"] = if request["history"] == true {
            json!(engine.directory(profile, &expected)?)
        } else {
            json!("")
        };
    }
    let mut line = serde_json::to_vec(&request).map_err(|e| e.to_string())?;
    if line.len() > 4 * 1024 * 1024 {
        return Err("Пакет больше 4 МиБ".into());
    };
    line.push(b'\n');
    let mut slot = state.0.lock().await;
    let process = slot.as_mut().ok_or("Axiom Link не запущен")?;
    match tokio::time::timeout(
        std::time::Duration::from_secs(12),
        process.input.write_all(&line),
    )
    .await
    {
        Ok(Ok(())) => Ok(()),
        result => {
            // A cancelled write may have sent a partial JSON line. Don't reuse it.
            slot.take();
            Err(match result {
                Ok(Err(e)) => e.to_string(),
                _ => "Axiom Link не отвечает. Перезапустите связь.".into(),
            })
        }
    }
}
