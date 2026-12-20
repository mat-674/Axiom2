//! Manage the Pi profile, not a second MCP runtime. Only an explicit check runs `pi mcp list`.
mod config;
#[cfg(test)]
mod tests;
use crate::pi::{self, Engine, Profile, Runtime};
use serde_json::{json, Value};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tauri::{AppHandle, State};
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

type Result<T> = std::result::Result<T, String>;
const PRESETS: &[(&str, &str, &[&str])] = &[
    ("codegraph", "codegraph", &["serve", "--mcp"]),
    ("playwright", "playwright-mcp", &[]),
    ("context7", "context7-mcp", &[]),
];

// No execution for detection. Never search the active project or an empty PATH component.
fn executable(name: &str) -> Option<PathBuf> {
    let mut paths: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect();
    #[cfg(windows)]
    if name == "codegraph" {
        if let Some(dir) = dirs::data_local_dir() {
            paths.push(dir.join("codegraph/current/bin"));
        }
    }
    for dir in paths {
        for suffix in if cfg!(windows) {
            &[".exe", ".cmd"][..]
        } else {
            &[""][..]
        } {
            let path = dir.join(format!("{name}{suffix}"));
            if path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

fn preset(name: &str) -> Option<Value> {
    let (_, bin, args) = PRESETS.iter().find(|item| item.0 == name)?;
    Some(json!({
        "command": executable(bin)?, "args": args,
        "exposure": if name == "codegraph" { "direct" } else { "codemode" }
    }))
}

#[tauri::command]
pub async fn mcp_servers(
    app: AppHandle,
    engine: State<'_, Engine>,
    profile: Profile,
    expected: Option<PathBuf>,
    importing: bool,
) -> Result<Value> {
    if importing && profile != Profile::Axiom {
        return Err("Вы уже используете профиль терминала.".into());
    }
    let source = if importing { Profile::Shared } else { profile };
    let mut view = config::snapshot(&config::load(&source.dir(&app)?)?);
    if !importing {
        let found: Vec<_> = PRESETS
            .iter()
            .filter_map(|(name, _, _)| {
                let program = preset(name)?;
                Some(json!({"name":name,"path":program["command"]}))
            })
            .collect();
        view["detected"] = json!(found);
        if let Some(dir) = expected.and_then(|path| engine.project(profile, &path)) {
            view["indexed"] = json!(indexed(&dir));
        }
    }
    Ok(view)
}

#[tauri::command]
pub async fn change_mcp(
    app: AppHandle,
    profile: Profile,
    revision: String,
    change: config::Change,
) -> Result<()> {
    let source = if profile == Profile::Axiom && matches!(change, config::Change::Import { .. }) {
        Some(Profile::Shared.dir(&app)?)
    } else {
        None
    };
    config::apply(&profile.dir(&app)?, &revision, change, source.as_deref())
}

// Don't surface the CLI's transport, stderr or arbitrary server errors: these can contain tokens.
fn diagnostic(output: &[u8]) -> Result<Value> {
    let invalid = "Pi не вернул отчёт MCP. Нужна версия с поддержкой mcp list --json.";
    let data: Value = serde_json::from_slice(output).map_err(|_| invalid)?;
    let mut servers = Vec::new();
    for item in data["servers"].as_array().ok_or(invalid)? {
        let state = item["state"]
            .as_str()
            .filter(|s| matches!(*s, "connected" | "disabled" | "needs-auth"))
            .unwrap_or("failed");
        let error = item["error"].as_str().unwrap_or("").to_lowercase();
        let reason = if error.contains("enoent")
            || error.contains("not found")
            || error.contains("not recognized")
        {
            "Программа не найдена"
        } else if error.contains("timed out") || error.contains("timeout") {
            "Сервер не ответил вовремя"
        } else if error.contains("econnrefused") || error.contains("fetch failed") {
            "Сервер недоступен"
        } else if error.contains("401") || error.contains("403") {
            "Доступ запрещён"
        } else {
            "Нет соединения"
        };
        let tools: Vec<_> = item["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        servers.push(json!({
            "name": item["name"].as_str().ok_or(invalid)?,
            "project": item["scope"] == "project" || item.get("override").is_some(),
            "state": state, "tools": tools, "reason": reason, "resources": item["resources"] == true
        }));
    }
    Ok(json!({"servers":servers, "errors":data["errors"].as_array().map_or(0,Vec::len)}))
}

#[tauri::command]
pub async fn check_mcp(
    app: AppHandle,
    engine: State<'_, Engine>,
    runtime: Runtime,
    profile: Profile,
    expected: Option<PathBuf>,
) -> Result<Value> {
    let cwd = match expected {
        Some(path) => engine
            .project(profile, &path)
            .ok_or("Проект Pi изменился")?,
        None => profile.dir(&app)?,
    };
    let mut command = pi::command(&app, runtime, profile)?;
    command
        .args(["mcp", "list", "--json"])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = command
        .spawn()
        .map_err(|e| format!("Не удалось запустить Pi: {e}"))?;
    #[cfg(windows)]
    let _job = pi::process_tree(&child).map_err(|e| e.to_string())?;
    const LIMIT: u64 = 4 * 1024 * 1024;
    let mut output = Vec::new();
    timeout(Duration::from_secs(35), async {
        child
            .stdout
            .take()
            .unwrap()
            .take(LIMIT + 1)
            .read_to_end(&mut output)
            .await
            .map_err(|_| "Не удалось прочитать ответ Pi")?;
        if output.len() as u64 > LIMIT {
            return Err("Слишком большой отчёт MCP");
        }
        // Exit 1 is a valid partial report: one or more servers failed to connect.
        child.wait().await.map_err(|_| "Ошибка проверки MCP")?;
        Ok(())
    })
    .await
    .map_err(|_| "Проверка заняла больше 35 секунд. Проверьте доступность серверов.")??;
    diagnostic(&output)
}

fn indexed(dir: &Path) -> bool {
    dir.join(".codegraph/codegraph.db")
        .metadata()
        .is_ok_and(|m| m.is_file() && m.len() > 0)
}

fn linked(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
    }
    #[cfg(not(windows))]
    meta.is_symlink()
}

#[tauri::command]
pub async fn index_project(
    app: AppHandle,
    engine: State<'_, Engine>,
    profile: Profile,
    expected: PathBuf,
) -> Result<()> {
    let project = engine
        .project(profile, &expected)
        .ok_or("Сначала откройте проект.")?;
    let view = config::snapshot(&config::load(&profile.dir(&app)?)?);
    if !view["servers"]
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s["enabled"] == true && s["graph"] == true)
    {
        return Err("Сначала подключите CodeGraph.".into());
    }
    let data = project.join(".codegraph");
    if env::var_os("CODEGRAPH_DIR").is_some_and(|s| !s.is_empty() && s != ".codegraph") {
        return Err(
            "Задан особый CODEGRAPH_DIR. Управляйте этим индексом через CodeGraph CLI.".into(),
        );
    }
    if linked(&data)
        || [
            "codegraph.db",
            "codegraph.db-wal",
            "codegraph.db-shm",
            ".gitignore",
        ]
        .iter()
        .any(|f| linked(&data.join(f)))
    {
        return Err("Не изменяем индекс через ссылку или точку подключения.".into());
    }
    let path = executable("codegraph").ok_or("CodeGraph не найден в PATH.")?;
    let mut cmd = Command::new(path);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    if indexed(&project) {
        cmd.arg("sync");
    } else {
        // --yes can opt into installing Git hooks. Do not consent on the user's behalf.
        cmd.args(["init", "--local-only"]);
    }
    cmd.current_dir(&project)
        .env("CODEGRAPH_TELEMETRY", "0")
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Не удалось запустить CodeGraph: {e}"))?;
    #[cfg(windows)]
    let _job = pi::process_tree(&child).map_err(|e| e.to_string())?;
    let status = timeout(Duration::from_secs(600), child.wait())
        .await
        .map_err(|_| "Индексация не завершилась за 10 минут.")?
        .map_err(|e| e.to_string())?;
    if !status.success() || !indexed(&project) {
        return Err("CodeGraph не завершил индексацию. Проверьте папку, права и состояние командой codegraph status.".into());
    }
    Ok(())
}
