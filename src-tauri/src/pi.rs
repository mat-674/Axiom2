use crate::{package_source, providers::read_object, runtime::Store, sessions};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    env, fs,
    path::PathBuf,
    process::Stdio,
    sync::{Arc, Mutex as SyncMutex},
    time::Duration,
};
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::Mutex,
    time::timeout,
};

type Result<T> = std::result::Result<T, String>;

fn standard_dir() -> Result<PathBuf> {
    dirs::home_dir()
        .map(|p| p.join(".pi").join("agent"))
        .ok_or_else(|| "Не определён домашний каталог".into())
}

fn directory(name: &str, fallback: impl FnOnce() -> Result<PathBuf>) -> Result<PathBuf> {
    let Some(value) = env::var_os(name).filter(|v| !v.is_empty()) else {
        return fallback();
    };
    let path = PathBuf::from(value);
    if !path.is_absolute() {
        return Err(format!("{name} должен быть абсолютным путём"));
    }
    Ok(path)
}

pub fn data_dir(app: &AppHandle) -> Result<PathBuf> {
    directory("AXIOM2_DATA_DIR", || {
        app.path().app_local_data_dir().map_err(|e| e.to_string())
    })
}

#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Profile {
    Axiom,
    Shared,
}

impl Profile {
    pub fn dir(self, app: &AppHandle) -> Result<PathBuf> {
        match self {
            Self::Axiom => Ok(data_dir(app)?.join("pi").join("agent")),
            Self::Shared => directory("PI_CODING_AGENT_DIR", standard_dir),
        }
    }

    pub fn configure(self, cmd: &mut Command, dir: &std::path::Path) {
        cmd.env("PI_CODING_AGENT_DIR", dir);
        if self == Self::Axiom {
            // Let Pi derive its own per-project sessions directory under the private agent dir.
            for key in [
                "PI_CODING_AGENT_SESSION_DIR",
                "PI_SESSION_ID",
                "PI_SESSION_FILE",
                "PI_PROVIDER",
                "PI_MODEL",
                "PI_REASONING_LEVEL",
            ] {
                cmd.env_remove(key);
            }
        }
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Runtime {
    System,
    Bundled,
}

fn path_exe(name: &str) -> Option<PathBuf> {
    let file = format!("{}{}", name, env::consts::EXE_SUFFIX);
    env::split_paths(&env::var_os("PATH")?)
        .filter(|p| p.is_absolute())
        .map(|p| p.join(&file))
        .find(|p| p.is_file())
}

fn system() -> Option<Command> {
    if let Some(exe) = path_exe("pi") {
        return Some(Command::new(exe));
    }
    let node = path_exe("node")?;
    // Avoid invoking pi.cmd via cmd.exe, and avoid leaving a launcher process behind.
    let root = standard_dir().ok()?.join("install");
    let cli = "node_modules/@earendil-works/pi-coding-agent/dist/cli.js";
    if let Ok(version) = fs::read_to_string(root.join("current-version")) {
        let v = version.trim();
        if v.chars()
            .all(|c| c.is_ascii_alphanumeric() || ".-+_".contains(c))
            && !["", ".", ".."].contains(&v)
        {
            let path = root.join("releases").join(v).join(cli);
            if path.is_file() {
                let mut cmd = Command::new(node);
                cmd.arg(path).env("PI_MANAGED_INSTALL_ROOT", root);
                return Some(cmd);
            }
        }
    }
    let path = env::split_paths(&env::var_os("PATH")?)
        .filter(|p| p.is_absolute())
        .map(|p| p.join(cli))
        .find(|p| p.is_file())?;
    let mut cmd = Command::new(node);
    cmd.arg(path);
    Some(cmd)
}

pub fn bundled_command(exe: PathBuf) -> Command {
    let mut cmd = Command::new(exe);
    cmd.env_remove("PI_MANAGED_INSTALL_ROOT")
        .env_remove("PI_PACKAGE_DIR")
        .env_remove("PI_SELF_UPDATE_COMMAND");
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd
}

pub(crate) fn command(app: &AppHandle, runtime: Runtime, profile: Profile) -> Result<Command> {
    let mut cmd = match runtime {
        Runtime::System => system()
            .ok_or("Pi не найден. Установите Pi и Node.js либо выберите комплектный движок.")?,
        Runtime::Bundled => bundled_command(Store::new(app)?.active()?.exe()),
    };
    #[cfg(windows)]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    profile.configure(&mut cmd, &profile.dir(app)?);
    cmd.kill_on_drop(true);
    Ok(cmd)
}

#[tauri::command]
pub async fn runtimes(app: AppHandle) -> Value {
    let store = Store::new(&app).ok();
    let current = store.as_ref().and_then(|s| s.active().ok());
    json!({
        "system": system().is_some(),
        "bundled": current.is_some(),
        "version": current.map(|p| p.version.to_string()),
        "rollback": store.and_then(|s| s.previous()).map(|p| p.version.to_string()),
        "axiom": Profile::Axiom.dir(&app).ok(),
        "shared": Profile::Shared.dir(&app).ok(),
    })
}

#[cfg(windows)]
pub(crate) fn process_tree(child: &Child) -> std::io::Result<std::os::windows::io::OwnedHandle> {
    job_for_process(child.raw_handle())
}

#[cfg(windows)]
pub(crate) fn job_for_process(
    handle: Option<std::os::windows::io::RawHandle>,
) -> std::io::Result<std::os::windows::io::OwnedHandle> {
    use std::{
        mem::{size_of_val, zeroed},
        os::windows::io::{FromRawHandle, OwnedHandle},
        ptr::null,
    };
    use windows_sys::Win32::System::JobObjects::*;
    // SAFETY: the job handle is uniquely owned, the child's process handle is borrowed,
    // and SetInformationJobObject copies the initialized structure before returning.
    unsafe {
        let job = CreateJobObjectW(null(), null());
        if job.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let owner = OwnedHandle::from_raw_handle(job);
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let process = handle.ok_or_else(|| std::io::Error::other("Процесс завершился"))?;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&info).cast(),
            size_of_val(&info) as u32,
        ) == 0
            || AssignProcessToJobObject(job, process) == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        Ok(owner)
    }
}

type ActiveFile = Arc<SyncMutex<Option<PathBuf>>>;
struct Worker {
    generation: String,
    profile: Profile,
    cwd: PathBuf,
    file: ActiveFile,
    stdin: ChildStdin,
    child: Child,
    #[cfg(windows)]
    _job: std::os::windows::io::OwnedHandle,
}

impl Worker {
    async fn stop(mut self) {
        drop(self.stdin);
        if timeout(Duration::from_secs(3), self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.kill().await;
        }
    }
}

#[derive(Default)]
pub struct Engine(Mutex<Option<Worker>>);
impl Engine {
    pub async fn stop(&self) {
        if let Some(worker) = self.0.lock().await.take() {
            worker.stop().await;
        }
    }
    pub async fn project(&self, profile: Profile) -> Option<PathBuf> {
        self.0
            .lock()
            .await
            .as_ref()
            .filter(|pi| pi.profile == profile)
            .map(|pi| pi.cwd.clone())
    }
    pub async fn session(&self) -> Result<(PathBuf, PathBuf)> {
        let guard = self.0.lock().await;
        let pi = guard.as_ref().ok_or("Pi не подключён")?;
        let path = pi.file.lock().unwrap().clone().ok_or("Нет файла сессии")?;
        Ok((pi.cwd.clone(), path))
    }
}

fn public_model(model: &mut Value) {
    if let Some(fields) = model.as_object_mut() {
        fields.retain(|name, _| {
            matches!(
                name.as_str(),
                "name"
                    | "id"
                    | "provider"
                    | "api"
                    | "contextWindow"
                    | "maxTokens"
                    | "input"
                    | "reasoning"
                    | "thinkingLevelMap"
            )
        });
    }
}

fn filter(event: &mut Value, file: &ActiveFile) -> bool {
    match event["type"].as_str().unwrap_or("") {
        "turn_end" | "agent_end" | "entry_appended" | "turn_start" | "message_start" => {
            return false
        }
        "message_end" if event["message"]["role"] == "system" => return false,
        "response" if event["success"] == true => match event["command"].as_str().unwrap_or("") {
            "get_state" => {
                *file.lock().unwrap() = event["data"]["sessionFile"].as_str().map(PathBuf::from);
                public_model(&mut event["data"]["model"]);
            }
            "get_messages" => {
                // System prompts, tool schemas and extension state aren't part of the chat UI.
                if let Some(messages) = event["data"]["messages"].as_array_mut() {
                    messages.retain(|m| {
                        m["role"] != "system" && !(m["role"] == "custom" && m["display"] != true)
                    });
                }
            }
            "set_model" => public_model(&mut event["data"]),
            "get_available_models" => {
                if let Some(models) = event["data"]["models"].as_array_mut() {
                    models.iter_mut().for_each(public_model);
                }
            }
            _ => {}
        },
        _ => {}
    }
    true
}

#[tauri::command]
pub async fn stop_pi(engine: State<'_, Engine>) -> Result<()> {
    engine.stop().await;
    Ok(())
}

#[tauri::command]
pub async fn start_pi(
    app: AppHandle,
    cwd: PathBuf,
    runtime: Runtime,
    profile: Profile,
    generation: String,
    resume: bool,
    events: Channel<Value>,
) -> Result<()> {
    if !cwd.is_absolute() || !cwd.is_dir() {
        return Err("Рабочая папка недоступна".into());
    }
    let mut process = command(&app, runtime, profile)?;
    process
        .current_dir(&cwd)
        .args(["--mode", "rpc"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let engine = app.state::<Engine>();
    let mut guard = engine.0.lock().await;
    let mut path = None;
    if let Some(old) = guard.take() {
        if resume && old.profile == profile && old.cwd == cwd {
            path = old.file.lock().unwrap().clone().filter(|p| p.is_file());
        }
        old.stop().await;
    }
    if let Some(p) = &path {
        process.arg("--session").arg(p);
    }
    let mut child = process
        .spawn()
        .map_err(|e| format!("Ошибка запуска Pi: {e}"))?;
    #[cfg(windows)]
    let job = process_tree(&child).map_err(|e| format!("Ошибка управления процессом Pi: {e}"))?;
    let stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let file = Arc::new(SyncMutex::new(path));
    *guard = Some(Worker {
        generation,
        profile,
        cwd,
        file: file.clone(),
        stdin,
        child,
        #[cfg(windows)]
        _job: job,
    });
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(mut event) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if filter(&mut event, &file) && events.send(event).is_err() {
                break;
            }
        }
        let _ = events.send(json!({"type":"disconnected"}));
    });
    Ok(())
}

#[tauri::command]
pub async fn send_pi(
    engine: State<'_, Engine>,
    generation: String,
    mut record: Value,
) -> Result<()> {
    let mut guard = engine.0.lock().await;
    let pi = guard
        .as_mut()
        .filter(|p| p.generation == generation)
        .ok_or("Сеанс Pi уже закрыт")?;
    match record["type"].as_str().unwrap_or("") {
        "get_state"
        | "get_session_stats"
        | "get_messages"
        | "get_commands"
        | "get_available_models"
        | "set_model"
        | "get_available_thinking_levels"
        | "set_thinking_level"
        | "prompt"
        | "clear_queue"
        | "abort"
        | "extension_ui_response" => {}
        "new_session" => {
            record.as_object_mut().unwrap().remove("parentSession");
        }
        "switch_session" => {
            let current = pi
                .file
                .lock()
                .unwrap()
                .clone()
                .ok_or("Нет каталога сессий")?;
            let name = record["sessionPath"].as_str().ok_or("Не выбран чат")?;
            record["sessionPath"] = json!(sessions::resolve(&current, name, &pi.cwd)?);
        }
        _ => return Err("Команда не поддерживается".into()),
    }
    let mut line = serde_json::to_vec(&record).map_err(|e| e.to_string())?;
    line.push(b'\n');
    pi.stdin
        .write_all(&line)
        .await
        .map_err(|_| "Потеряно соединение с Pi".into())
}

#[tauri::command]
pub async fn delete_session(
    engine: State<'_, Engine>,
    file: String,
    revision: String,
) -> Result<()> {
    // Serialize with project switches and get_state updates while checking the active file.
    let guard = engine.0.lock().await;
    let worker = guard.as_ref().ok_or("Pi не подключён")?;
    let active = worker.file.clone();
    let cwd = worker.cwd.clone();
    tokio::task::spawn_blocking(move || {
        let current = active.lock().unwrap();
        sessions::delete(
            current.as_deref().ok_or("Нет каталога сессий")?,
            &file,
            &cwd,
            &revision,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn packages(app: AppHandle, profile: Profile) -> Result<Vec<Value>> {
    Ok(installed_packages(&profile.dir(&app)?)?
        .into_iter()
        .map(|source| json!({"source": source, "normalized": package_source::configured(&source)}))
        .collect())
}

fn installed_packages(dir: &std::path::Path) -> Result<Vec<String>> {
    let settings = read_object(&dir.join("settings.json"))?;
    Ok(settings
        .get("packages")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|s| s.as_str().or_else(|| s["source"].as_str()))
        .map(str::to_string)
        .collect())
}

#[tauri::command]
pub async fn change_package(
    app: AppHandle,
    runtime: Runtime,
    profile: Profile,
    action: String,
    source: String,
) -> Result<()> {
    let dir = profile.dir(&app)?;
    let source = match action.as_str() {
        "install" => package_source::normalize(&source)?,
        "update" | "remove" if package_source::configured(&source).is_some() => {
            if !installed_packages(&dir)?.contains(&source) {
                return Err("Пакет уже не установлен".into());
            }
            source
        }
        _ => return Err("Этот источник нельзя изменить через Axiom2.".into()),
    };
    let github = !source.starts_with("npm:");
    if github && action != "remove" && path_exe("git").is_none() {
        return Err(
            "Для установки из GitHub нужен Git. Установите Git и перезапустите Axiom2.".into(),
        );
    }
    if action == "update"
        && env::var("PI_OFFLINE").is_ok_and(|v| matches!(v.as_str(), "1" | "true" | "yes"))
    {
        return Err("Обновление пакетов отключено в режиме PI_OFFLINE".into());
    }
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut cmd = command(&app, runtime, profile)?;
    cmd.args([&action, &source, "--no-approve"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "Never")
        .current_dir(&dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    #[cfg(windows)]
    let _job = process_tree(&child).map_err(|e| e.to_string())?;
    let status = timeout(
        Duration::from_secs(if github { 360 } else { 180 }),
        child.wait(),
    )
    .await
    .map_err(|_| "Pi не успел завершить операцию. Проверьте подключение и повторите попытку.")?
    .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err(if github {
            format!("Pi {action}: {status}. Проверьте адрес и доступ к репозиторию, Git и npm.")
        } else {
            format!("Pi {action}: {status}. Проверьте npm, имя пакета и подключение.")
        });
    }
    let present = installed_packages(&dir)?.contains(&source);
    if present == (action == "remove") {
        return Err("Pi завершился, но изменение не появилось в списке пакетов профиля.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn private_profile_overrides_inherited_terminal_storage() {
        let dir = tempfile::tempdir().unwrap();
        let mut cmd = bundled_command(PathBuf::from("pi.exe"));
        cmd.env("PI_CODING_AGENT_DIR", "terminal")
            .env("PI_CODING_AGENT_SESSION_DIR", "outside");
        Profile::Axiom.configure(&mut cmd, dir.path());
        let envs: std::collections::HashMap<_, _> = cmd.as_std().get_envs().collect();
        for (k, v) in envs {
            if k == "PI_CODING_AGENT_DIR" {
                assert_eq!(v, Some(dir.path().as_os_str()));
            }
            if k == "PI_CODING_AGENT_SESSION_DIR" {
                assert!(v.is_none());
            }
        }
        assert!(installed_packages(dir.path()).unwrap().is_empty());
    }
    #[test]
    fn model_secrets_stay_in_pi() {
        let mut m = json!({"id":"demo","headers":{"Authorization":"secret"},"baseUrl":"secret"});
        public_model(&mut m);
        assert_eq!(m, json!({"id":"demo"}));
    }
}
