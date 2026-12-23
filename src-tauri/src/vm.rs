//! Android owns QEMU, not Pi. The isolated guest owns Pi, Node and the PTYs.
//! No SSH port or command shell on Android. /work is a dedicated app-private
//! 9p share; credentials and the link identity are outside that tree.
use crate::{link, package_source, providers::read_object, sessions};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{Read, Write},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{
    ipc::{Channel, Response},
    AppHandle, State,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{mpsc, oneshot, Mutex as AsyncMutex},
};
use uuid::Uuid;

type Result<T> = std::result::Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
pub fn data_dir(_: &AppHandle) -> Result<PathBuf> {
    Ok(crate::app_paths()?.files)
}
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Profile {
    Axiom,
}
impl Profile {
    pub fn dir(self, app: &AppHandle) -> Result<PathBuf> {
        Ok(data_dir(app)?.join("pi/agent"))
    }
}
pub fn project_name(path: &Path) -> Result<&str> {
    let name = path
        .file_name()
        .and_then(|v| v.to_str())
        .ok_or("Укажите имя проекта")?;
    if name.is_empty()
        || name.trim() != name
        || name.len() > 160
        || name.contains(['\\', '/', ':', '\n', '\r', '\0'])
        || path != Path::new("/work/projects").join(name)
    {
        return Err("Некорректное имя проекта".into());
    }
    Ok(name)
}
pub fn work(app: &AppHandle) -> Result<PathBuf> {
    Ok(data_dir(app)?.join("work"))
}
fn local_folder(root: &Path, kind: &str, name: &str) -> Result<PathBuf> {
    let path = root.join(kind).join(name);
    for p in [root, path.parent().unwrap(), &path] {
        if p.is_symlink() {
            return Err("Папка не должна быть ссылкой".into());
        }
    }
    Ok(path)
}
struct Chat {
    cwd: PathBuf,
    file: Option<String>,
    events: Channel<Value>,
}
// Drop the sender at EOF, not the receiver: the WebView can still be
// rendering the previous chunk when the guest writes its final output.
struct Terminal {
    output: Option<mpsc::Sender<Vec<u8>>>,
    reader: Arc<AsyncMutex<mpsc::Receiver<Vec<u8>>>>,
    error: Option<String>,
}
#[derive(Default)]
struct Registry {
    boot: Option<Uuid>,
    pipe: Option<mpsc::Sender<Value>>,
    ready: bool,
    status: String,
    done: u64,
    total: u64,
    stopping: bool,
    work: PathBuf,
    chats: HashMap<String, Chat>,
    terminals: HashMap<String, Terminal>,
    packages: HashMap<String, oneshot::Sender<Result<Vec<String>>>>,
}
#[derive(Default, Clone)]
pub struct Engine(Arc<Mutex<Registry>>);
impl Engine {
    pub fn project(&self, _: Profile, expected: &Path) -> Option<PathBuf> {
        let r = self.0.lock().unwrap();
        if !r.chats.values().any(|c| c.cwd == expected) {
            return None;
        }
        local_folder(&r.work, "projects", project_name(expected).ok()?).ok()
    }
    pub fn directory(&self, _: Profile, cwd: &Path) -> Result<PathBuf> {
        let r = self.0.lock().unwrap();
        if r.work.as_os_str().is_empty() {
            return Err("Linux выключен".into());
        }
        local_folder(&r.work, "history", project_name(cwd)?)
    }
    fn send(&self, packet: Value) -> Result<()> {
        let r = self.0.lock().unwrap();
        r.pipe
            .as_ref()
            .filter(|_| r.ready)
            .ok_or("Linux выключен")?
            .try_send(packet)
            .map_err(err)
    }
    fn finish(&self, boot: Uuid, reason: String) {
        let mut r = self.0.lock().unwrap();
        if r.boot != Some(boot) {
            return;
        }
        r.boot = None;
        r.ready = false;
        r.pipe = None;
        r.stopping = false;
        r.done = 0;
        r.total = 0;
        r.status = reason;
        r.terminals.clear();
        r.packages.clear();
        for (_, c) in r.chats.drain() {
            let _ = c.events.send(json!({"type":"disconnected"}));
        }
    }
    fn packet(&self, mut packet: Value) {
        let mut r = self.0.lock().unwrap();
        if let Some(s) = packet["status"].as_str() {
            if !r.stopping {
                r.ready = s == "ready";
                r.status = s.to_owned();
                r.total = packet["total"].as_u64().unwrap_or_default();
                r.done = packet["done"].as_u64().unwrap_or_default().min(r.total);
            }
            return;
        }
        let Some(id) = packet["id"].as_str().map(str::to_owned) else {
            return;
        };
        if let Some(tx) = r.packages.remove(&id) {
            let result = match packet["error"].as_str() {
                Some(error) => Err(error.to_owned()),
                None => serde_json::from_value(packet["packages"].take()).map_err(err),
            };
            let _ = tx.send(result);
            return;
        }
        if packet["end"] == true {
            if let Some(c) = r.chats.remove(&id) {
                let _ = c
                    .events
                    .send(json!({"type":"disconnected","error":packet["error"]}));
            }
            if let Some(term) = r.terminals.get_mut(&id) {
                if term.output.take().is_some() {
                    term.error = packet["error"].as_str().map(str::to_owned);
                }
            }
            return;
        }
        if let Some(bytes) = packet["bytes"].as_str() {
            if let Some(term) = r.terminals.get_mut(&id) {
                if let Some(tx) = &term.output {
                    // A suspended WebView must not block other PTYs or Pi RPC.
                    if !STANDARD
                        .decode(bytes)
                        .is_ok_and(|data| tx.try_send(data).is_ok())
                    {
                        term.output = None;
                        term.error = Some(
                            "Не удалось прочитать вывод терминала. Откройте новую вкладку.".into(),
                        );
                        if let Some(pipe) = &r.pipe {
                            let _ = pipe.try_send(json!({"op":"stop","id":id}));
                        }
                    }
                }
            }
            return;
        }
        let Some(chat) = r.chats.get_mut(&id) else {
            return;
        };
        // Large catalogs and history can require hundreds of channel fragments.
        // Keep the single virtio reader as their writer, but don't block Stop,
        // terminal input or other commands on serialization and WebView IPC.
        let events = chat.events.clone();
        let mut e = packet["event"].take();
        if e["type"] == "response" && e["success"] == true && e["command"] == "get_state" {
            chat.file = e["data"]["sessionFile"]
                .as_str()
                .and_then(|v| Path::new(v).file_name()?.to_str().map(str::to_owned));
        }
        drop(r);
        if e["type"] == "message_end" && e["message"]["role"] == "system" {
            return;
        }
        if matches!(
            e["type"].as_str(),
            Some("turn_end" | "agent_end" | "entry_appended" | "turn_start" | "message_start")
        ) {
            return;
        }
        if e["type"] == "response" && e["success"] == true {
            match e["command"].as_str() {
                Some("get_state") => public_model(&mut e["data"]["model"]),
                Some("get_available_models") => {
                    if let Some(models) = e["data"]["models"].as_array_mut() {
                        models.iter_mut().for_each(public_model)
                    }
                }
                Some("set_model") => public_model(&mut e["data"]),
                Some("get_entries") => sessions::filter_archive(&mut e),
                Some("get_messages") => {
                    if let Some(messages) = e["data"]["messages"].as_array_mut() {
                        messages.retain(|m| {
                            m["role"] != "system" && (m["role"] != "custom" || m["display"] == true)
                        })
                    }
                }
                _ => {}
            }
        }
        let _ = link::send_event(&events, e);
    }
}
fn public_model(model: &mut Value) {
    if let Some(fields) = model.as_object_mut() {
        fields.retain(|k, _| {
            matches!(
                k.as_str(),
                "id" | "name"
                    | "api"
                    | "provider"
                    | "input"
                    | "maxTokens"
                    | "contextWindow"
                    | "reasoning"
                    | "thinkingLevelMap"
            )
        });
    }
}
#[tauri::command]
pub async fn runtimes(app: AppHandle, engine: State<'_, Engine>) -> Result<Value> {
    let vm = data_dir(&app)?.join("alpine");
    let disk = vm.join("disk.raw").metadata().ok();
    let image = match &disk {
        None => "absent",
        Some(_) if vm.join("disk.new").is_file() => "partial",
        Some(_) => "installed",
    };
    let bytes = disk.map_or(0, |m| m.blocks() * 512);
    let r = engine.0.lock().unwrap();
    Ok(json!({
        "android":true, "system":false, "bundled":r.ready, "client":!r.ready,
        "starting":r.boot.is_some()&&!r.ready, "stopping":r.stopping,
        "status":r.status, "image":image, "diskBytes":bytes, "done":r.done, "total":r.total,
        "version":"1.10.0", "axiom":Profile::Axiom.dir(&app)?
    }))
}

// Deliberately never remove the parent directory, /work or the app profile.
#[tauri::command]
pub async fn vm_remove(app: AppHandle, engine: State<'_, Engine>) -> Result<()> {
    let vm = data_dir(&app)?.join("alpine");
    let mut r = engine.0.lock().unwrap();
    if r.boot.is_some() {
        return Err("Сначала остановите Linux".into());
    }
    if vm.is_symlink() {
        return Err("Папка образа не должна быть ссылкой".into());
    }
    for name in [
        "disk.raw", "disk.new", "Image", "initrd", "boot.log", "qemu.log",
    ] {
        if let Err(e) = fs::remove_file(vm.join(name)) {
            if e.kind() != std::io::ErrorKind::NotFound {
                return Err(err(e));
            }
        }
    }
    r.status.clear();
    Ok(())
}
#[tauri::command]
pub async fn vm_projects(app: AppHandle) -> Result<Vec<String>> {
    let dir = work(&app)?.join("projects");
    if dir.is_symlink() {
        return Err("Папка не должна быть ссылкой".into());
    }
    fs::create_dir_all(&dir).map_err(err)?;
    Ok(fs::read_dir(dir)
        .map_err(err)?
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| e.file_name().into_string().ok())
        .map(|name| format!("/work/projects/{name}"))
        .filter(|path| project_name(Path::new(path)).is_ok())
        .collect())
}
fn prepare(app: &AppHandle, engine: &Engine) -> Result<Command> {
    let vm = data_dir(app)?.join("alpine");
    let shared = work(app)?;
    fs::create_dir_all(&vm).map_err(err)?;
    fs::create_dir_all(&shared).map_err(err)?;
    let paths = crate::app_paths()?;
    let apk = File::open(paths.apk).map_err(err)?;
    let mut archive = zip::ZipArchive::new(apk).map_err(err)?;
    let files = ["Image", "initrd"];
    let mut total = 0;
    for file in files {
        total += archive
            .by_name(&format!("assets/{file}"))
            .map_err(err)?
            .size();
    }
    let mut buf = vec![0; 256 * 1024];
    for file in files {
        let mut asset = archive.by_name(&format!("assets/{file}")).map_err(err)?;
        let mut dst = tempfile::NamedTempFile::new_in(&vm).map_err(err)?;
        loop {
            let n = asset.read(&mut buf).map_err(err)?;
            if n == 0 {
                break;
            }
            dst.write_all(&buf[..n]).map_err(err)?;
            let mut r = engine.0.lock().unwrap();
            if r.stopping {
                return Err(String::new());
            }
            r.total = total;
            r.done += n as u64;
        }
        dst.persist(vm.join(file)).map_err(err)?;
    }
    engine.packet(json!({"status":"boot"}));
    let disk = vm.join("disk.raw");
    // A killed first boot can leave a newly-created sparse file untouched.
    // Only allow init to format a disk created here, never a previously used one.
    let uninitialized = vm.join("disk.new");
    if !disk.try_exists().map_err(err)? {
        fs::write(&uninitialized, []).map_err(err)?;
        let file = File::create_new(&disk).map_err(err)?;
        if let Err(e) = file.set_len(4u64 << 30) {
            drop(file);
            let _ = fs::remove_file(&disk);
            return Err(err(e));
        }
    }
    // A previous process may have died between create_new and set_len.
    if uninitialized.is_file() && disk.metadata().map_err(err)?.len() == 0 {
        fs::OpenOptions::new()
            .write(true)
            .open(&disk)
            .map_err(err)?
            .set_len(4u64 << 30)
            .map_err(err)?;
    }
    let mut kernel_args = String::from("console=ttyAMA0 panic=1 axiom.share");
    if uninitialized.is_file() {
        kernel_args.push_str(" axiom.new");
    }
    for ip in paths
        .dns
        .split(',')
        .filter_map(|s| s.parse::<std::net::Ipv4Addr>().ok())
        .take(3)
    {
        kernel_args.push_str(&format!(" axiom.dns={ip}"));
    }
    let exe = link::native("libqemu-system-aarch64.so")?;
    let mut q = Command::new(&exe);
    q.current_dir(&vm)
        .env("LD_LIBRARY_PATH", exe.parent().unwrap())
        .env("TMPDIR", &vm)
        .env("HOME", &vm)
        .args([
            "-nodefaults",
            "-no-reboot",
            "-display",
            "none",
            "-machine",
            "virt",
            "-cpu",
            "max",
            "-accel",
            "tcg,thread=multi,tb-size=96",
            "-smp",
            "2",
            "-m",
            "1408",
            "-kernel",
            "Image",
            "-initrd",
            "initrd",
            "-append",
            &kernel_args,
            "-drive",
            "file=disk.raw,format=raw,if=none,id=d",
            "-device",
            "virtio-blk-pci,drive=d",
            "-device",
            "virtio-rng-pci",
            "-netdev",
            // Avoid capturing the Android emulator's DNS at 10.0.2.3.
            "user,id=n,net=192.0.2.0/24,ipv6=off",
            "-device",
            "virtio-net-pci,netdev=n,romfile=",
            "-serial",
            "file:boot.log",
            "-device",
            "virtio-serial-pci",
            "-chardev",
            "stdio,id=c,signal=off",
            "-device",
            "virtserialport,chardev=c,name=dev.axiom.bridge",
            "-fsdev",
        ])
        .arg(format!(
            "local,id=work,path={},security_model=none",
            shared.display()
        ))
        .args(["-device", "virtio-9p-pci,fsdev=work,mount_tag=axiom"])
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(File::create(vm.join("qemu.log")).map_err(err)?);
    // A force-stop or LMK does not run Rust destructors. QEMU does not exit
    // just because stdin reaches EOF; it must not outlive the app or lock its disk.
    let parent = std::process::id();
    // SAFETY: only async-signal-safe syscalls between fork and exec. Check for
    // parent death in the small window before registering the signal as well.
    unsafe {
        q.pre_exec(move || {
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::getppid() as u32 != parent {
                return Err(std::io::Error::from_raw_os_error(libc::ESRCH));
            }
            Ok(())
        });
    }
    Ok(q)
}
async fn run_vm(app: AppHandle, engine: &Engine, mut rx: mpsc::Receiver<Value>) -> Result<String> {
    let vm = data_dir(&app)?.join("alpine");
    let uninitialized = vm.join("disk.new");
    let boot_log = vm.join("boot.log");
    let mut command = prepare(&app, engine)?;
    let mut q = command
        .spawn()
        .map_err(|e| format!("Не удалось запустить QEMU: {e}"))?;
    let mut input = q.stdin.take().unwrap();
    let mut lines = BufReader::new(q.stdout.take().unwrap()).lines();
    let mut stopped = false;
    let mut reader_finished = false;
    // Keep draining virtio while Pi processes a request. Never hold the
    // registry lock across IO or an asynchronous wait for QEMU.
    let reader = engine.clone();
    let mut events = tokio::spawn(async move {
        let mut booting = true;
        let mut stage = "boot".to_owned();
        let mut console_bytes = 0;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(1800);
        loop {
            let line = if booting {
                let (idle, message) = match stage.as_str() {
                    "apk" => (300, "Нет прогресса Alpine 5 минут. Проверьте интернет и DNS."),
                    // npm may spend four 90s attempts plus backoff before the first reifyNode.
                    "npm" => (480, "Нет прогресса Pi 8 минут. Проверьте доступ к registry.npmjs.org и продолжите установку."),
                    "verify" => (480, "Pi не прошёл проверку за 8 минут. Проверьте свободную память."),
                    _ => (120, "Linux не ответил за 2 минуты. Проверьте свободную память и повторите запуск."),
                };
                let until = tokio::time::Instant::now() + Duration::from_secs(idle);
                match tokio::time::timeout_at(until.min(deadline), lines.next_line()).await {
                    Ok(line) => line,
                    Err(_) if deadline <= until => {
                        return Err("Установка не завершилась за 30 минут. Повторите запуск.".into())
                    }
                    Err(_) if stage == "boot" => {
                        // The kernel has no virtio bridge yet. On slow phones
                        // and translated ARM, console output can precede it by minutes.
                        let bytes = boot_log.metadata().map_or(0, |m| m.len());
                        if bytes <= console_bytes {
                            return Err(message.into());
                        }
                        console_bytes = bytes;
                        continue;
                    }
                    Err(_) => return Err(message.into()),
                }
            } else {
                lines.next_line().await
            };
            let Some(line) = line.map_err(err)? else {
                return Ok::<(), String>(());
            };
            if let Ok(p) = serde_json::from_str::<Value>(&line) {
                if booting {
                    if let Some(status) = p["status"].as_str() {
                        if status == "ready" {
                            booting = false;
                            let _ = fs::remove_file(&uninitialized);
                        } else {
                            stage = status.to_owned();
                        }
                    }
                }
                reader.packet(p);
            }
        }
    });
    loop {
        tokio::select! {
            _ = q.wait() => break,
            result = &mut events => {
                reader_finished = true;
                result.map_err(err)??;
                break;
            }
            msg = rx.recv() => {
                let Some(msg) = msg else { break; };
                if msg["op"] == "cancel" {
                    stopped = true;
                    break;
                }
                let mut line = serde_json::to_vec(&msg).map_err(err)?;
                line.push(b'\n');
                if !matches!(tokio::time::timeout(Duration::from_secs(60), input.write_all(&line)).await, Ok(Ok(()))) { break; }
                if msg["op"] == "shutdown" {
                    stopped = true;
                    if tokio::time::timeout(Duration::from_secs(12),q.wait()).await.is_err() {
                        let _ = q.kill().await;
                    }
                    break;
                }
            }
        }
    }
    drop(input);
    if q.try_wait().map_err(err)?.is_none() {
        let _ = q.kill().await;
    }
    // Drain a final error from init before publishing the stopped state.
    if !reader_finished {
        events.await.map_err(err)??;
    }
    let status = engine.0.lock().unwrap().status.clone();
    Ok(if stopped {
        String::new()
    } else {
        match status.as_str() {
            "boot" | "disk" | "alpine" | "apk" | "npm" | "verify" | "profile" | "ready" => {
                let log = vm.join("qemu.log");
                let mut detail = String::new();
                if let Ok(file) = File::open(log) {
                    let _ = file.take(512).read_to_string(&mut detail);
                }
                if detail.trim().is_empty() {
                    "QEMU завершился. Проверьте свободную память и место на телефоне.".into()
                } else {
                    format!("QEMU: {}", detail.trim())
                }
            }
            _ => status,
        }
    })
}

#[tauri::command]
pub async fn vm_start(app: AppHandle, engine: State<'_, Engine>) -> Result<()> {
    let boot = Uuid::new_v4();
    let shared = work(&app)?;
    let engine = engine.inner().clone();
    let (tx, rx) = mpsc::channel::<Value>(128);
    {
        let mut r = engine.0.lock().unwrap();
        if r.boot.is_some() {
            return Err("Linux уже запущен".into());
        }
        r.work = shared;
        r.boot = Some(boot);
        r.pipe = Some(tx);
        r.status = "extract".into();
    }
    // Linux delivers PR_SET_PDEATHSIG when the *thread* that forked exits.
    // Keep the entire spawn-to-wait future on one blocking worker. Returning
    // just a Child from spawn_blocking would allow that worker to be reaped.
    let runtime = tokio::runtime::Handle::current();
    tokio::task::spawn_blocking(move || {
        let run = runtime.block_on(run_vm(app, &engine, rx));
        engine.finish(boot, run.unwrap_or_else(|e| e));
    });
    Ok(())
}
#[tauri::command]
pub fn vm_stop(engine: State<Engine>) -> Result<()> {
    let mut r = engine.0.lock().unwrap();
    if let Some(pipe) = &r.pipe {
        if r.stopping {
            return Ok(());
        }
        if !r.packages.is_empty() {
            return Err("Дождитесь завершения операции с пакетами".into());
        }
        let op = if r.ready { "shutdown" } else { "cancel" };
        pipe.try_send(json!({"op":op})).map_err(err)?;
        r.ready = false;
        r.stopping = true;
    }
    Ok(())
}
async fn package_request(engine: &Engine, action: &str, source: &str) -> Result<Vec<Value>> {
    let id = Uuid::new_v4().to_string();
    let (tx, rx) = oneshot::channel();
    {
        let mut r = engine.0.lock().unwrap();
        let pipe = r
            .pipe
            .as_ref()
            .filter(|_| r.ready)
            .ok_or("Сначала запустите Linux")?;
        if !r.packages.is_empty() {
            return Err("Дождитесь завершения операции с пакетами".into());
        }
        pipe.try_send(json!({"op":"packages", "id":id, "action":action, "source":source}))
            .map_err(err)?;
        r.packages.insert(id.clone(), tx);
    }
    let result = tokio::time::timeout(
        Duration::from_secs(if action == "list" { 20 } else { 600 }),
        rx,
    )
    .await;
    engine.0.lock().unwrap().packages.remove(&id);
    let sources = result
        .map_err(|_| "Менеджер пакетов Pi не отвечает")?
        .map_err(|_| "Linux остановлен")??;
    Ok(sources
        .into_iter()
        .map(|source| json!({"source": source, "normalized": package_source::configured(&source)}))
        .collect())
}

#[tauri::command]
pub async fn packages(engine: State<'_, Engine>, profile: Profile) -> Result<Vec<Value>> {
    let Profile::Axiom = profile;
    package_request(&engine, "list", "").await
}

#[tauri::command]
pub async fn change_package(
    engine: State<'_, Engine>,
    profile: Profile,
    action: String,
    source: String,
) -> Result<Vec<Value>> {
    let Profile::Axiom = profile;
    let source = match action.as_str() {
        "install" => package_source::normalize(&source)?,
        "update" | "remove" if package_source::configured(&source).is_some() => source,
        _ => return Err("Этот источник нельзя изменить через Axiom2.".into()),
    };
    // The guest also verifies membership against its current settings.json.
    package_request(&engine, &action, &source).await
}

fn provider_files(app: &AppHandle, profile: Profile) -> Result<(Value, Value)> {
    let dir = profile.dir(app)?;
    let mut models = read_object(&dir.join("models.json"))?;
    models.entry("providers").or_insert(json!({}));
    let auth = read_object(&dir.join("auth.json"))?;
    Ok((Value::Object(models), Value::Object(auth)))
}

#[tauri::command]
pub async fn start_pi(
    app: AppHandle,
    engine: State<'_, Engine>,
    proxy: State<'_, crate::cliproxy::Proxy>,
    cwd: PathBuf,
    profile: Profile,
    generation: String,
    file: Option<String>,
    events: Channel<Value>,
) -> Result<()> {
    let name = project_name(&cwd)?.to_owned();
    local_folder(&work(&app)?, "projects", &name)?;
    engine.directory(profile, &cwd)?;
    let route = proxy.route().await;
    let (models, auth) = provider_files(&app, profile)?;
    if let Some(f) = &file {
        sessions::resolve(&engine.directory(profile, &cwd)?, f, &cwd)?;
    }
    let mut r = engine.0.lock().unwrap();
    if r.chats.contains_key(&generation)
        || file.is_some() && r.chats.values().any(|c| c.cwd == cwd && c.file == file)
    {
        return Err("Чат уже открыт".into());
    }
    let pipe = r
        .pipe
        .as_ref()
        .filter(|_| r.ready)
        .ok_or("Сначала запустите Linux")?;
    pipe.try_send(json!({
        "op":"start", "id":generation, "project":name, "file":file,
        "auth":auth, "models":models, "proxy":route
    }))
    .map_err(err)?;
    r.chats.insert(generation, Chat { cwd, file, events });
    Ok(())
}
#[tauri::command]
pub async fn send_pi(
    app: AppHandle,
    engine: State<'_, Engine>,
    proxy: State<'_, crate::cliproxy::Proxy>,
    generation: String,
    mut record: Value,
) -> Result<()> {
    if !engine.0.lock().unwrap().chats.contains_key(&generation) {
        return Err("Чат закрыт".into());
    }
    match record["type"].as_str() {
        Some(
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
            | "extension_ui_response",
        ) => {}
        Some("refresh_providers") => {
            let (models, auth) = provider_files(&app, Profile::Axiom)?;
            return engine.send(
                json!({"op":"providers", "id":generation, "models":models, "auth":auth,
                "record":{"type":"prompt", "id":record["id"], "message":"/axiom-providers-v1"}}),
            );
        }
        Some("refresh_proxy") => {
            let route = proxy.route().await;
            return engine.send(json!({"op":"proxy", "id":generation, "proxy":route,
                "record":crate::cliproxy::refresh_record(&record)}));
        }
        Some("new_session") => {
            record.as_object_mut().unwrap().remove("parentSession");
        }
        _ => return Err("Команда не поддерживается".into()),
    }
    engine.send(json!({"op":"send","id":generation,"record":record}))
}
fn stop(engine: &Engine, id: String, term: bool) {
    let mut r = engine.0.lock().unwrap();
    let exists = if term {
        r.terminals.remove(&id).is_some()
    } else {
        r.chats.remove(&id).is_some()
    };
    if exists {
        if let Some(pipe) = &r.pipe {
            let _ = pipe.try_send(json!({"op":"stop","id":id}));
        }
    }
}
#[tauri::command]
pub fn stop_pi(engine: State<Engine>, generation: String) {
    stop(&engine, generation, false)
}
#[tauri::command]
pub fn stop_all_pi(engine: State<Engine>) {
    let ids: Vec<_> = engine.0.lock().unwrap().chats.keys().cloned().collect();
    for id in ids {
        stop(&engine, id, false)
    }
}
#[tauri::command]
pub async fn delete_session(
    engine: State<'_, Engine>,
    profile: Profile,
    cwd: PathBuf,
    file: String,
    revision: String,
) -> Result<()> {
    let dir = engine.directory(profile, &cwd)?;
    sessions::delete(&dir, &file, &cwd, &revision, |_| {
        if engine
            .0
            .lock()
            .unwrap()
            .chats
            .values()
            .any(|c| c.cwd == cwd && c.file.as_ref() == Some(&file))
        {
            Err("Чат уже открыт".into())
        } else {
            Ok(())
        }
    })
}
#[tauri::command]
pub fn terminal_shells() -> Vec<&'static str> {
    vec!["bash"]
}
#[tauri::command]
pub fn terminal_config() -> String {
    "Alpine".into()
}
#[tauri::command]
pub fn terminal_open(
    engine: State<Engine>,
    expected: Option<PathBuf>,
    cols: u16,
    rows: u16,
) -> Result<(String, PathBuf)> {
    let cwd = expected.unwrap_or_else(|| PathBuf::from("/work/projects/home"));
    let name = project_name(&cwd)?;
    let id = Uuid::new_v4().to_string();
    let (tx, rx) = mpsc::channel(256);
    let mut r = engine.0.lock().unwrap();
    if r.terminals.len() >= 8 {
        return Err("Лимит терминалов".into());
    }
    r.pipe
        .as_ref()
        .filter(|_| r.ready)
        .ok_or("Сначала запустите Linux")?
        .try_send(json!({"op":"term","project":name,"id":id,"rows":rows,"cols":cols}))
        .map_err(err)?;
    r.terminals.insert(
        id.clone(),
        Terminal {
            output: Some(tx),
            reader: Arc::new(AsyncMutex::new(rx)),
            error: None,
        },
    );
    Ok((id, cwd))
}
#[tauri::command]
pub async fn terminal_read(engine: State<'_, Engine>, id: String) -> Result<Response> {
    let rx = engine
        .0
        .lock()
        .unwrap()
        .terminals
        .get(&id)
        .map(|term| term.reader.clone());
    if let Some(rx) = rx {
        if let Some(data) = rx.lock().await.recv().await {
            return Ok(Response::new(data));
        }
        let mut r = engine.0.lock().unwrap();
        if let Some(error) = r.terminals.remove(&id).and_then(|term| term.error) {
            return Err(error);
        }
    }
    Ok(Response::new(Vec::<u8>::new()))
}
#[tauri::command]
pub fn terminal_write(engine: State<Engine>, id: String, data: String) -> Result<()> {
    engine.send(json!({"op":"write","id":id,"data":data}))
}
#[tauri::command]
pub fn terminal_resize(engine: State<Engine>, id: String, rows: u16, cols: u16) -> Result<()> {
    engine.send(json!({"op":"resize","id":id,"rows":rows,"cols":cols}))
}
#[tauri::command]
pub fn terminal_close(engine: State<Engine>, id: String) {
    stop(&engine, id, true)
}
#[tauri::command]
pub fn terminal_close_all(engine: State<Engine>) {
    let ids: Vec<_> = engine.0.lock().unwrap().terminals.keys().cloned().collect();
    for id in ids {
        stop(&engine, id, true)
    }
}
