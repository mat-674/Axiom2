//! A terminal is a user-owned PTY. It has no connection to the agent RPC stream.
use crate::pi::{self, Engine, Profile, Runtime};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use std::{
    collections::{hash_map::DefaultHasher, HashMap},
    env, fs,
    hash::{Hash, Hasher},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
    thread,
};
use tauri::{ipc::Response, AppHandle, Manager, State};
use tempfile::TempDir;
use tokio::sync::{mpsc, Mutex as AsyncMutex};
use uuid::Uuid;

type Result<T> = std::result::Result<T, String>;
const CLOSED: &str = "Терминал закрыт";
const LIMIT: usize = 8;
fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn find(name: &str) -> Option<PathBuf> {
    env::split_paths(&env::var_os("PATH")?)
        .filter(|p| p.is_absolute())
        .map(|p| p.join(name))
        .find(|p| p.is_file())
}

#[cfg(windows)]
fn git_bash() -> Option<PathBuf> {
    let mut roots = Vec::new();
    if let Some(git) = find("git.exe") {
        roots.extend(git.ancestors().skip(2).take(2).map(Path::to_owned));
    }
    for key in ["ProgramW6432", "ProgramFiles"] {
        if let Some(path) = env::var_os(key) {
            roots.push(PathBuf::from(path).join("Git"));
        }
    }
    if let Some(dir) = dirs::data_local_dir() {
        roots.push(dir.join("Programs/Git"));
    }
    roots
        .into_iter()
        .filter(|d| d.is_absolute() && d.join("usr/bin/bash.exe").is_file())
        .map(|d| d.join("bin/bash.exe"))
        .find(|p| p.is_file())
}

// The WebView can choose a shell by id, not provide an executable, startup arguments or cwd.
fn shells() -> Vec<(&'static str, PathBuf)> {
    #[cfg(windows)]
    {
        let system =
            PathBuf::from(env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()))
                .join("System32");
        let mut list = vec![
            (
                "powershell",
                system.join("WindowsPowerShell/v1.0/powershell.exe"),
            ),
            ("cmd", system.join("cmd.exe")),
        ];
        if let Some(path) = git_bash() {
            list.push(("bash", path));
        }
        if let Some(path) = find("pwsh.exe") {
            list.push(("pwsh", path));
        }
        list.retain(|(_, p)| p.is_absolute() && p.is_file());
        list
    }
    #[cfg(not(windows))]
    {
        ["bash", "zsh", "sh"]
            .into_iter()
            .filter_map(|s| find(s).map(|p| (s, p)))
            .collect()
    }
}

#[tauri::command]
pub async fn terminal_shells() -> Vec<&'static str> {
    shells().into_iter().map(|(name, _)| name).collect()
}

// For a managed or npm Pi, use the same Node executable and CLI file as RPC. The shims
// contain no paths, credentials or user input, and only exist while this tab is open.
fn pi_path(
    cmd: &mut CommandBuilder,
    pi: &std::process::Command,
) -> Result<(PathBuf, Option<TempDir>)> {
    for (name, value) in pi.get_envs() {
        match value {
            Some(v) => cmd.env(name, v),
            None => cmd.env_remove(name),
        }
    }
    // Tauri resources may use a verbatim Windows path (\\?\C:\...). Shells, especially
    // Git Bash, need a regular drive letter in PATH for `pi` to resolve consistently.
    let program = dunce::simplified(Path::new(pi.get_program()));
    if let Some(cli) = pi.get_args().next() {
        let shim = tempfile::Builder::new()
            .prefix("axiom2-pi-")
            .tempdir()
            .map_err(error)?;
        cmd.env("AXIOM2_PI_NODE", program);
        cmd.env("AXIOM2_PI_CLI", cli);
        #[cfg(windows)]
        fs::write(
            shim.path().join("pi.cmd"),
            "@\"%AXIOM2_PI_NODE%\" \"%AXIOM2_PI_CLI%\" %*\r\n",
        )
        .map_err(error)?;
        let file = shim.path().join("pi");
        fs::write(
            &file,
            "#!/bin/sh\nexec \"$AXIOM2_PI_NODE\" \"$AXIOM2_PI_CLI\" \"$@\"\n",
        )
        .map_err(error)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&file, fs::Permissions::from_mode(0o700)).map_err(error)?;
        }
        return Ok((shim.path().to_owned(), Some(shim)));
    }
    Ok((program.parent().ok_or("Нет каталога Pi")?.to_owned(), None))
}

fn shell_command(
    shell: &str,
    cwd: &Path,
    pi: &std::process::Command,
) -> Result<(CommandBuilder, Option<TempDir>)> {
    if !cwd.is_absolute() || !cwd.is_dir() {
        return Err("Рабочая папка терминала недоступна".into());
    }
    let (_, exe) = shells()
        .into_iter()
        .find(|(id, _)| *id == shell)
        .ok_or("Оболочка не найдена")?;
    let mut cmd = CommandBuilder::new(&exe);
    // portable-pty also imports the Windows registry. Start from exactly the app's environment.
    cmd.env_clear();
    for (k, v) in env::vars_os() {
        cmd.env(k, v);
    }
    for key in [
        "AI_AGENT",
        "PI_CODING_AGENT",
        "PI_SESSION_ID",
        "PI_SESSION_FILE",
        "PI_PROVIDER",
        "PI_MODEL",
        "PI_REASONING_LEVEL",
        "OLDPWD",
        "PWD",
        "PROMPT_COMMAND",
        "BASH_ENV",
        "ENV",
        "AXIOM2_PI_NODE",
        "AXIOM2_PI_CLI",
    ] {
        cmd.env_remove(key);
    }
    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "Axiom2");
    cmd.env("NoDefaultCurrentDirectoryInExePath", "1");
    let (bin, shim) = pi_path(&mut cmd, pi)?;
    let mut paths = vec![bin];
    match shell {
        "powershell" | "pwsh" => {
            cmd.args(["-NoLogo", "-NoProfile", "-NoExit", "-Command", concat!(
                "[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new($false); ",
                "if (Get-Command Set-PSReadLineOption -ErrorAction SilentlyContinue) { Set-PSReadLineOption -HistorySaveStyle SaveNothing }"
            )]);
        }
        "cmd" => cmd.args(["/d", "/k", "chcp 65001 >nul"]),
        "bash" => {
            cmd.args(["--noprofile", "--norc", "-i"]);
            cmd.env("HISTFILE", "/dev/null");
            cmd.env("PS1", r"\[\e[1;36m\]\w\[\e[0m\] \$ ");
            #[cfg(windows)]
            {
                let root = exe.parent().unwrap().parent().unwrap();
                paths.push(root.join("usr/bin"));
                paths.push(root.join("bin"));
                cmd.env("CHERE_INVOKING", "1");
            }
        }
        _ => cmd.arg("-i"),
    }
    paths.extend(
        env::split_paths(&env::var_os("PATH").unwrap_or_default()).filter(|p| p.is_absolute()),
    );
    cmd.env("PATH", env::join_paths(paths).map_err(error)?);
    Ok((cmd, shim))
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: cols.clamp(2, 600),
        rows: rows.clamp(1, 300),
        ..Default::default()
    }
}

type Master = Mutex<Box<dyn MasterPty + Send>>;
struct Tab {
    pi_exe: PathBuf,
    killer: Box<dyn ChildKiller + Send + Sync>,
    #[cfg(windows)]
    _job: std::os::windows::io::OwnedHandle,
    _shim: Option<TempDir>,
    master: Weak<Master>,
    input: Arc<Mutex<Box<dyn Write + Send>>>,
    output: Arc<AsyncMutex<mpsc::Receiver<Vec<u8>>>>,
}
impl Drop for Tab {
    fn drop(&mut self) {
        let _ = self.killer.kill();
    }
}
impl Tab {
    fn start(
        cmd: CommandBuilder,
        shim: Option<TempDir>,
        size: PtySize,
        pi_exe: PathBuf,
    ) -> Result<Self> {
        let pair = native_pty_system().openpty(size).map_err(error)?;
        let mut reader = pair.master.try_clone_reader().map_err(error)?;
        let writer = pair.master.take_writer().map_err(error)?;
        let mut child = pair.slave.spawn_command(cmd).map_err(error)?;
        drop(pair.slave);
        #[cfg(windows)]
        let job = pi::job_for_process(child.as_raw_handle()).map_err(|e| {
            let _ = child.kill();
            error(e)
        })?;
        let killer = child.clone_killer();
        let master = Arc::new(Mutex::new(pair.master));
        // Bounded pull stream. xterm asks for more only when it has parsed the previous batch.
        let (tx, rx) = mpsc::channel(16);
        let tab = Self {
            pi_exe,
            killer,
            #[cfg(windows)]
            _job: job,
            _shim: shim,
            master: Arc::downgrade(&master),
            input: Arc::new(Mutex::new(writer)),
            output: Arc::new(AsyncMutex::new(rx)),
        };
        thread::spawn(move || {
            let mut chunk = [0; 8192];
            loop {
                match reader.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        // Drain the pipe even during shutdown; ClosePseudoConsole can wait on it.
                        if !tx.is_closed() {
                            let _ = tx.blocking_send(chunk[..n].to_vec());
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        });
        thread::spawn(move || {
            let _ = child.wait();
            // Release the last strong master after shell exit so the reader receives EOF.
            drop(master);
        });
        Ok(tab)
    }
}

#[derive(Default)]
struct Registry {
    tabs: HashMap<Uuid, Tab>,
    epoch: u64,
}
#[derive(Default)]
pub struct Terminals(Mutex<Registry>);
impl Terminals {
    pub fn uses_pi(&self, exe: &Path) -> bool {
        self.0
            .lock()
            .unwrap()
            .tabs
            .values()
            .any(|tab| tab.pi_exe == exe)
    }
    pub fn close_all(&self) {
        let mut reg = self.0.lock().unwrap();
        reg.epoch = reg.epoch.wrapping_add(1);
        reg.tabs.clear();
    }
    fn get<T>(&self, id: Uuid, select: impl FnOnce(&Tab) -> T) -> Result<T> {
        self.0
            .lock()
            .unwrap()
            .tabs
            .get(&id)
            .map(select)
            .ok_or_else(|| CLOSED.into())
    }
}

// The UI may show the welcome page after a reload while the old RPC worker still exists.
// A project name is only an expectation: use the worker's own path or fail closed.
async fn project(
    app: &AppHandle,
    profile: Profile,
    expected: Option<PathBuf>,
) -> Result<Option<PathBuf>> {
    let Some(expected) = expected else {
        return Ok(None);
    };
    app.state::<Engine>()
        .project(profile)
        .await
        .filter(|cwd| *cwd == expected)
        .map(Some)
        .ok_or_else(|| "Проект Pi изменился или недоступен. Переподключите проект.".into())
}

#[tauri::command]
pub async fn terminal_open(
    app: AppHandle,
    expected: Option<PathBuf>,
    shell: String,
    profile: Profile,
    runtime: Runtime,
    cols: u16,
    rows: u16,
) -> Result<(Uuid, PathBuf)> {
    let terminals = app.state::<Terminals>();
    let epoch = {
        let reg = terminals.0.lock().unwrap();
        if reg.tabs.len() >= LIMIT {
            return Err("Можно открыть до 8 терминалов".into());
        }
        reg.epoch
    };
    let cwd = project(&app, profile, expected)
        .await?
        .or_else(dirs::home_dir)
        .ok_or("Нет домашней папки")?;
    let pi = pi::command(&app, runtime, profile)?.into_std();
    let path = cwd.clone();
    let tab = tokio::task::spawn_blocking(move || {
        let (cmd, shim) = shell_command(&shell, &path, &pi)?;
        Tab::start(cmd, shim, size(cols, rows), pi.get_program().into())
    })
    .await
    .map_err(error)??;
    let mut reg = terminals.0.lock().unwrap();
    if reg.epoch != epoch || reg.tabs.len() >= LIMIT {
        return Err(CLOSED.into());
    }
    let id = Uuid::new_v4();
    reg.tabs.insert(id, tab);
    Ok((id, cwd))
}

#[tauri::command]
pub async fn terminal_read(terminals: State<'_, Terminals>, id: Uuid) -> Result<Response> {
    let rx = terminals.get(id, |tab| tab.output.clone())?;
    let mut rx = rx.try_lock().map_err(|_| "Чтение уже выполняется")?;
    let Some(mut bytes) = rx.recv().await else {
        terminals.0.lock().unwrap().tabs.remove(&id);
        return Ok(Response::new(Vec::<u8>::new()));
    };
    while bytes.len() < 56 * 1024 {
        let Ok(next) = rx.try_recv() else {
            break;
        };
        bytes.extend(next);
    }
    Ok(Response::new(bytes))
}

#[tauri::command]
pub async fn terminal_write(terminals: State<'_, Terminals>, id: Uuid, data: String) -> Result<()> {
    if data.len() > 128 * 1024 {
        return Err("Слишком большой блок ввода".into());
    }
    let input = terminals.get(id, |tab| tab.input.clone())?;
    tokio::task::spawn_blocking(move || {
        input
            .lock()
            .unwrap()
            .write_all(data.as_bytes())
            .map_err(error)
    })
    .await
    .map_err(error)?
}

#[tauri::command]
pub async fn terminal_resize(
    terminals: State<'_, Terminals>,
    id: Uuid,
    cols: u16,
    rows: u16,
) -> Result<()> {
    let master = terminals
        .get(id, |tab| tab.master.upgrade())?
        .ok_or(CLOSED)?;
    tokio::task::spawn_blocking(move || {
        master
            .lock()
            .unwrap()
            .resize(size(cols, rows))
            .map_err(error)
    })
    .await
    .map_err(error)?
}

#[tauri::command]
pub fn terminal_close(terminals: State<'_, Terminals>, id: Uuid) {
    terminals.0.lock().unwrap().tabs.remove(&id);
}
#[tauri::command]
pub fn terminal_close_all(terminals: State<'_, Terminals>) {
    terminals.close_all();
}

// Only watch known Pi configuration metadata. Never inspect terminal output to guess commands.
fn stamp(dirs: impl IntoIterator<Item = PathBuf>) -> String {
    let mut h = DefaultHasher::new();
    for dir in dirs {
        for name in [
            "settings.json",
            "auth.json",
            "models.json",
            "mcp.json",
            "mcp-auth.json",
            "extensions",
            "skills",
            "prompts",
            "AGENTS.md",
            "APPEND_SYSTEM.md",
            "SYSTEM.md",
        ] {
            let path = dir.join(name);
            if let Ok(meta) = path.symlink_metadata() {
                name.hash(&mut h);
                meta.modified().ok().hash(&mut h);
                meta.len().hash(&mut h);
            }
        }
    }
    format!("{:016x}", h.finish())
}

#[tauri::command]
pub async fn terminal_config(
    app: AppHandle,
    profile: Profile,
    expected: Option<PathBuf>,
) -> Result<String> {
    let mut dirs = vec![profile.dir(&app)?];
    if let Some(cwd) = project(&app, profile, expected).await? {
        dirs.push(cwd.join(".pi"));
    }
    Ok(stamp(dirs))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn own_profile_and_selected_pi_first_on_path() {
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("bundled Pi");
        let mut pi = pi::bundled_command(bin.join("pi.exe"));
        Profile::Axiom.configure(&mut pi, root.path());
        let shell = shells()[0].0;
        let (cmd, shim) = shell_command(shell, root.path(), pi.as_std()).unwrap();
        assert!(shim.is_none());
        assert_eq!(
            env::split_paths(cmd.get_env("PATH").unwrap()).next(),
            Some(bin)
        );
        assert_eq!(
            cmd.get_env("PI_CODING_AGENT_DIR"),
            Some(root.path().as_os_str())
        );
        for k in [
            "PI_SESSION_FILE",
            "PI_CODING_AGENT_SESSION_DIR",
            "PI_MANAGED_INSTALL_ROOT",
            "PI_PACKAGE_DIR",
        ] {
            assert!(cmd.get_env(k).is_none());
        }
        assert!(shell_command("unknown.exe", root.path(), pi.as_std()).is_err());
        assert!(shell_command(shell, Path::new("."), pi.as_std()).is_err());
    }

    #[test]
    fn launcher_lifetime_and_bounded_dimensions() {
        let mut pi = std::process::Command::new("node");
        pi.arg("test dir/Пример/cli.js");
        let mut cmd = CommandBuilder::new("shell");
        let (dir, shim) = pi_path(&mut cmd, &pi).unwrap();
        assert_eq!(
            cmd.get_env("AXIOM2_PI_CLI").unwrap(),
            "test dir/Пример/cli.js"
        );
        assert!(dir.join("pi").is_file());
        drop(shim);
        assert!(!dir.exists());
        assert_eq!(size(0, u16::MAX).cols, 2);
        assert_eq!(size(0, u16::MAX).rows, 300);
    }

    #[test]
    fn metadata_only_for_pi_configuration() {
        let dir = tempfile::tempdir().unwrap();
        let before = stamp([dir.path().to_owned()]);
        fs::write(dir.path().join("other.json"), "unrelated").unwrap();
        assert_eq!(stamp([dir.path().to_owned()]), before);
        fs::write(dir.path().join("mcp.json"), "changed").unwrap();
        assert_ne!(stamp([dir.path().to_owned()]), before);
    }
}
