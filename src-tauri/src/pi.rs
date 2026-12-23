use crate::{package_source, providers::read_object, runtime::Store, sessions};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env, fs,
    path::{Path, PathBuf},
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

#[derive(Clone, Copy, PartialEq, Eq, Hash, Deserialize)]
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

fn client_install(app: &AppHandle) -> bool {
    #[cfg(windows)]
    {
        use winreg::{enums::*, RegKey};
        let Ok(dir) = app.path().resource_dir() else {
            return false;
        };
        for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
            let Ok(key) = RegKey::predef(hive).open_subkey_with_flags(
                r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Axiom2",
                KEY_READ | KEY_WOW64_64KEY,
            ) else {
                continue;
            };
            if key.get_value::<String, _>("ClientOnly").as_deref().ok() == Some("1")
                && key
                    .get_value::<String, _>("InstallLocation")
                    .is_ok_and(|s| {
                        same_file::is_same_file(s.trim_matches('"'), &dir).unwrap_or(false)
                    })
            {
                return true;
            }
        }
    }
    false
}

#[tauri::command]
pub async fn runtimes(app: AppHandle) -> Value {
    let store = Store::new(&app).ok();
    let current = store.as_ref().and_then(|s| s.active().ok());
    json!({
        "system": system().is_some(),
        "client": client_install(&app),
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

struct Worker {
    profile: Profile,
    cwd: PathBuf,
    file: Option<PathBuf>,
    // Keep the session reserved until the child has actually exited.
    process: Option<Process>,
}

struct Process {
    stdin: Arc<Mutex<ChildStdin>>,
    child: Child,
    _extensions: tempfile::TempDir,
    #[cfg(windows)]
    _job: std::os::windows::io::OwnedHandle,
}

impl Process {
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
struct Registry {
    workers: HashMap<String, Worker>,
    // Only get_state may register a directory. Cold lookups are derived from
    // the local Pi configuration, never a --session path from the WebView.
    directories: HashMap<(Profile, PathBuf), PathBuf>,
}

impl Registry {
    fn directory(&self, profile: Profile, cwd: &Path) -> Result<PathBuf> {
        self.directories
            .get(&(profile, cwd.to_owned()))
            .cloned()
            .ok_or_else(|| "Нет каталога сессий".into())
    }

    fn remember(&mut self, generation: &str, path: PathBuf) {
        let Some(pi) = self.workers.get_mut(generation) else {
            return;
        };
        if !path.is_absolute() || pi.process.is_none() {
            return;
        }
        if let Some(dir) = path.parent() {
            self.directories
                .insert((pi.profile, pi.cwd.clone()), dir.to_owned());
            pi.file = Some(path);
        }
    }

    fn inactive(&self, path: &Path) -> Result<()> {
        for active in self.workers.values().filter_map(|pi| pi.file.as_deref()) {
            if active == path
                || (active.try_exists().map_err(|e| e.to_string())?
                    && same_file::is_same_file(active, path).map_err(|e| e.to_string())?)
            {
                return Err("Этот чат уже открыт в Pi".into());
            }
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct Engine(SyncMutex<Registry>);
impl Engine {
    // A reloaded WebView has no listeners for its predecessor's channels.
    pub fn reset(&self) {
        *self.0.lock().unwrap() = Registry::default();
    }
    pub async fn stop(&self) {
        let registry = std::mem::take(&mut *self.0.lock().unwrap());
        let mut stops = tokio::task::JoinSet::new();
        for process in registry.workers.into_values().filter_map(|w| w.process) {
            stops.spawn(process.stop());
        }
        while stops.join_next().await.is_some() {}
    }
    pub fn project(&self, profile: Profile, expected: &Path) -> Option<PathBuf> {
        self.0
            .lock()
            .unwrap()
            .workers
            .values()
            .find(|pi| pi.profile == profile && pi.cwd == expected && pi.process.is_some())
            .map(|pi| pi.cwd.clone())
    }
    pub fn directory(&self, profile: Profile, cwd: &Path) -> Result<PathBuf> {
        self.0.lock().unwrap().directory(profile, cwd)
    }
}

// Pi 1.10: getDefaultSessionDirPath + CLI sessionDir precedence. Read only
// configuration and metadata; indexing a recent project must not execute it.
fn configured_dir(file: &Path) -> Option<String> {
    let meta = fs::symlink_metadata(file).ok()?;
    if !meta.is_file() || meta.len() > 1024 * 1024 {
        return None;
    }
    let data = fs::read(file).ok()?;
    let settings: Value =
        serde_json::from_slice(data.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&data)).ok()?;
    settings["sessionDir"].as_str().map(str::to_owned)
}

// Check each ancestor from the root, before touching anything below it.
fn local_directory(path: &Path) -> bool {
    path.is_absolute()
        && !path.to_string_lossy().replace('\\', "/").starts_with("//")
        && path
            .ancestors()
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .all(|p| match p.symlink_metadata() {
                Ok(m) => !sessions::linked(&m) && m.is_dir(),
                Err(e) => e.kind() == std::io::ErrorKind::NotFound,
            })
}

// This command accepts an explicit Windows project directory, not a path to
// a session, a file to read, or shell syntax. No network shares or junctions.
fn remote_folder(path: &Path) -> Result<PathBuf> {
    use std::path::Component;
    let bad = "Укажите существующую локальную папку проекта без ссылок";
    let text = path.to_str().ok_or(bad)?;
    if !path.is_absolute()
        || path.parent().is_none()
        || text.len() > 4096
        || text.chars().any(|c| c.is_control())
        || text.replace('\\', "/").starts_with("//")
        || path.components().any(|c| {
            matches!(c, Component::ParentDir)
                || matches!(c, Component::Normal(s) if s.to_string_lossy().contains(':'))
        })
    {
        return Err(bad.into());
    }
    #[cfg(windows)]
    {
        use std::path::Prefix;
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            return Err(bad.into());
        };
        let Prefix::Disk(letter) = prefix.kind() else {
            return Err(bad.into());
        };
        let root = [letter as u16, b':' as u16, b'\\' as u16, 0];
        // SAFETY: root is a NUL-terminated drive root, live for this call.
        let kind = unsafe { windows_sys::Win32::Storage::FileSystem::GetDriveTypeW(root.as_ptr()) };
        if !matches!(kind, 2 | 3 | 6) {
            return Err(bad.into());
        } // removable, fixed, RAM disk
    }
    if !local_directory(path) || !path.is_dir() {
        return Err(bad.into());
    }
    let cwd = dunce::canonicalize(path).map_err(|_| bad)?;
    if !local_directory(&cwd) || cwd.parent().is_none() {
        return Err(bad.into());
    }
    Ok(cwd)
}

#[tauri::command]
pub async fn check_project_folder(path: PathBuf) -> Result<PathBuf> {
    tokio::task::spawn_blocking(move || remote_folder(&path))
        .await
        .map_err(|e| e.to_string())?
}

fn session_location(agent: &Path, cwd: &Path, override_dir: Option<String>) -> Result<PathBuf> {
    if !local_directory(cwd) || !cwd.is_dir() || !local_directory(agent) {
        return Err("Рабочая папка недоступна".into());
    }
    let project = cwd.join(".pi");
    if !local_directory(&project) {
        return Err("Проверьте папку .pi в проекте".into());
    }
    let setting = override_dir
        .or_else(|| configured_dir(&project.join("settings.json")))
        .or_else(|| configured_dir(&agent.join("settings.json")));
    let dir = if let Some(value) = setting.filter(|v| !v.is_empty()) {
        let path = Path::new(&value);
        if let Ok(rest) = path.strip_prefix("~") {
            dirs::home_dir()
                .ok_or("Не определён домашний каталог")?
                .join(rest)
        } else {
            cwd.join(path)
        }
    } else {
        let path = cwd.to_str().ok_or("Некорректный путь проекта")?;
        let encoded = path
            .strip_prefix(['/', '\\'])
            .unwrap_or(path)
            .replace(['/', '\\', ':'], "-");
        agent.join("sessions").join(format!("--{encoded}--"))
    };
    // Don't follow a project-supplied network path or directory junction in
    // a speculative lookup. An explicit local launch can still register it.
    if !local_directory(&dir) {
        return Err("Откройте проект локально для проверки папки истории".into());
    }
    Ok(dir)
}

pub fn cold_directory(app: &AppHandle, profile: Profile, cwd: &Path) -> Result<PathBuf> {
    let env = if profile == Profile::Shared {
        env::var("PI_CODING_AGENT_SESSION_DIR")
            .ok()
            .filter(|v| !v.is_empty())
    } else {
        None
    };
    session_location(&profile.dir(app)?, cwd, env)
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

fn filter(event: &mut Value, engine: &Engine, generation: &str) -> bool {
    match event["type"].as_str().unwrap_or("") {
        "turn_end" | "agent_end" | "entry_appended" | "turn_start" | "message_start" => {
            return false
        }
        "message_end" if event["message"]["role"] == "system" => return false,
        "response" if event["success"] == true => match event["command"].as_str().unwrap_or("") {
            "get_state" => {
                if let Some(file) = event["data"]["sessionFile"].as_str() {
                    engine
                        .0
                        .lock()
                        .unwrap()
                        .remember(generation, PathBuf::from(file));
                }
                public_model(&mut event["data"]["model"]);
            }
            "get_entries" => sessions::filter_archive(event),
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
pub async fn stop_pi(engine: State<'_, Engine>, generation: String) -> Result<()> {
    let process = engine
        .0
        .lock()
        .unwrap()
        .workers
        .get_mut(&generation)
        .and_then(|w| w.process.take());
    if let Some(process) = process {
        process.stop().await;
        engine.0.lock().unwrap().workers.remove(&generation);
    }
    Ok(())
}

#[tauri::command]
pub async fn stop_all_pi(engine: State<'_, Engine>) -> Result<()> {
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
    file: Option<String>,
    events: Channel<Value>,
) -> Result<()> {
    if !cwd.is_absolute() || !cwd.is_dir() {
        return Err("Рабочая папка недоступна".into());
    }
    let mut process = command(&app, runtime, profile)?;
    process.env_remove("AXIOM2_PROXY");
    let route = app.state::<crate::cliproxy::Proxy>().route().await;
    // Keep app extensions separate from the updatable runtime and user profile.
    let extensions = tempfile::Builder::new()
        .prefix("axiom-pi-")
        .tempdir()
        .map_err(|e| e.to_string())?;
    let route_file = extensions.path().join(".axiom-proxy");
    fs::write(&route_file, route.unwrap_or_default()).map_err(|e| e.to_string())?;
    process.env("AXIOM2_PROXY_FILE", route_file);
    process.current_dir(&cwd).args(["--mode", "rpc"]);
    for (name, source) in [
        (
            "axiom-compaction.js",
            include_str!("../../pi/axiom-compaction.js"),
        ),
        ("axiom-chat.js", include_str!("../../pi/axiom-chat.js")),
        ("axiom-proxy.js", include_str!("../../pi/axiom-proxy.js")),
    ] {
        let file = extensions.path().join(name);
        fs::write(&file, source).map_err(|e| e.to_string())?;
        process.arg("--extension").arg(file);
    }
    process
        .env("AXIOM2_BUILTIN_COMPACTION", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let engine = app.state::<Engine>();
    let cold = if file.is_some() && engine.directory(profile, &cwd).is_err() {
        Some(cold_directory(&app, profile, &cwd)?)
    } else {
        None
    };
    let mut registry = engine.0.lock().unwrap();
    if registry.workers.contains_key(&generation) {
        return Err("Этот процесс Pi уже запущен".into());
    }
    let path = if let Some(name) = file {
        let dir = registry
            .directory(profile, &cwd)
            .or_else(|e| cold.ok_or(e))?;
        let path = sessions::resolve(&dir, &name, &cwd)?;
        registry.inactive(&path)?;
        process.arg("--session").arg(&path);
        Some(path)
    } else {
        None
    };
    let mut child = process
        .spawn()
        .map_err(|e| format!("Ошибка запуска Pi: {e}"))?;
    #[cfg(windows)]
    let job = process_tree(&child).map_err(|e| format!("Ошибка управления процессом Pi: {e}"))?;
    let stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    registry.workers.insert(
        generation.clone(),
        Worker {
            profile,
            cwd,
            file: path,
            process: Some(Process {
                stdin: Arc::new(Mutex::new(stdin)),
                child,
                _extensions: extensions,
                #[cfg(windows)]
                _job: job,
            }),
        },
    );
    drop(registry);
    tokio::spawn(async move {
        let engine = app.state::<Engine>();
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(mut event) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if filter(&mut event, &engine, &generation) && events.send(event).is_err() {
                break;
            }
        }
        let mut registry = engine.0.lock().unwrap();
        if registry
            .workers
            .get(&generation)
            .is_some_and(|w| w.process.is_some())
        {
            registry.workers.remove(&generation);
        }
        drop(registry);
        let _ = events.send(json!({"type":"disconnected"}));
    });
    Ok(())
}

#[tauri::command]
pub async fn send_pi(
    engine: State<'_, Engine>,
    proxy: State<'_, crate::cliproxy::Proxy>,
    generation: String,
    mut record: Value,
) -> Result<()> {
    // A slow pipe (e.g. a large attachment) must not stall any other chat.
    let (stdin, folder) = engine
        .0
        .lock()
        .unwrap()
        .workers
        .get(&generation)
        .and_then(|w| w.process.as_ref())
        .map(|p| (p.stdin.clone(), p._extensions.path().to_owned()))
        .ok_or("Сеанс Pi уже закрыт")?;
    match record["type"].as_str().unwrap_or("") {
        "get_state"
        | "get_session_stats"
        | "get_messages"
        | "get_entries"
        | "get_commands"
        | "get_available_models"
        | "set_model"
        | "get_available_thinking_levels"
        | "set_thinking_level"
        | "prompt"
        | "clear_queue"
        | "abort"
        | "extension_ui_response" => {}
        "refresh_proxy" => {
            let route = proxy.route().await.unwrap_or_default();
            fs::write(folder.join(".axiom-proxy"), route).map_err(|e| e.to_string())?;
            record = crate::cliproxy::refresh_record(&record);
        }
        "new_session" => {
            record.as_object_mut().unwrap().remove("parentSession");
        }
        _ => return Err("Команда не поддерживается".into()),
    }
    let mut line = serde_json::to_vec(&record).map_err(|e| e.to_string())?;
    line.push(b'\n');
    let mut writer = stdin.lock().await;
    writer
        .write_all(&line)
        .await
        .map_err(|_| "Потеряно соединение с Pi".into())
}

#[tauri::command]
pub async fn delete_session(
    engine: State<'_, Engine>,
    profile: Profile,
    cwd: PathBuf,
    file: String,
    revision: String,
) -> Result<()> {
    // Serialize the last identity check and unlink with all workers opening a session.
    let registry = engine.0.lock().unwrap();
    let dir = registry.directory(profile, &cwd)?;
    sessions::delete(&dir, &file, &cwd, &revision, |path| registry.inactive(path))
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
    fn remote_folder_is_explicit_local_and_existing() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let project = root.join("мой проект");
        fs::create_dir(&project).unwrap();
        fs::write(project.join("test.txt"), "file").unwrap();
        assert_eq!(
            remote_folder(&project).unwrap(),
            dunce::canonicalize(&project).unwrap()
        );
        for path in [
            PathBuf::from("relative"),
            root.join("missing"),
            project.join(".."),
            project.join("test.txt"),
            PathBuf::from("//server/share/test"),
            PathBuf::from(r"\\?\C:\test"),
        ] {
            assert!(remote_folder(&path).is_err());
        }
    }

    #[test]
    fn cold_session_location_respects_the_selected_profile_and_pi_precedence() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let agent = root.join("profile");
        let cwd = root.join("тест project");
        fs::create_dir_all(cwd.join(".pi")).unwrap();
        fs::create_dir(&agent).unwrap();
        let dir = session_location(&agent, &cwd, None).unwrap();
        let encoded = cwd
            .to_str()
            .unwrap()
            .trim_start_matches('/')
            .replace([':', '/', '\\'], "-");
        assert_eq!(dir, agent.join("sessions").join(format!("--{encoded}--")));
        assert!(!dir.exists());
        fs::write(agent.join("settings.json"), r#"{"sessionDir":"global"}"#).unwrap();
        assert_eq!(
            session_location(&agent, &cwd, None).unwrap(),
            cwd.join("global")
        );
        fs::write(cwd.join(".pi/settings.json"), r#"{"sessionDir":"local"}"#).unwrap();
        assert_eq!(
            session_location(&agent, &cwd, None).unwrap(),
            cwd.join("local")
        );
        assert_eq!(
            session_location(&agent, &cwd, Some("env".into())).unwrap(),
            cwd.join("env")
        );
        assert!(session_location(&agent, &cwd, Some("//untrusted/share".into())).is_err());
        assert!(session_location(&agent, Path::new("relative"), None).is_err());
    }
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
    fn all_sessions_stay_reserved_until_their_own_worker_exits() {
        let dir = tempfile::tempdir().unwrap();
        let mut registry = Registry::default();
        for id in ["one", "two"] {
            let path = dir.path().join(format!("{id}.jsonl"));
            fs::write(&path, id).unwrap();
            registry.workers.insert(
                id.into(),
                Worker {
                    profile: Profile::Axiom,
                    cwd: dir.path().into(),
                    file: Some(path),
                    process: None, // Stopping: stdin closed, still waiting for exit.
                },
            );
        }
        let one = dir.path().join("one.jsonl");
        let two = dir.path().join("two.jsonl");
        let alias = dir.path().join("alias.jsonl");
        fs::hard_link(&one, &alias).unwrap();
        assert!(registry.inactive(&one).is_err());
        assert!(registry.inactive(&alias).is_err());
        registry.workers.remove("one");
        registry.remember("one", one.clone()); // Late get_state cannot resurrect ownership.
        registry.remember("two", one.clone()); // Nor can it replace a closing reservation.
        assert!(registry.inactive(&one).is_ok());
        assert!(registry.inactive(&alias).is_ok());
        assert!(registry.inactive(&two).is_err());
        assert!(registry.directories.is_empty());
    }

    #[test]
    fn model_secrets_stay_in_pi() {
        let mut m = json!({"id":"demo","headers":{"Authorization":"secret"},"baseUrl":"secret"});
        public_model(&mut m);
        assert_eq!(m, json!({"id":"demo"}));
    }
}
