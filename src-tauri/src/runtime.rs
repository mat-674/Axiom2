//! Per-user updates of the bundled engine. Never patch Program Files or the CLI installation.
use crate::pi::{bundled_command, data_dir, Profile};
use reqwest::{redirect::Policy, Client};
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tauri::{ipc::Channel, AppHandle, Manager};
use tempfile::{tempdir_in, NamedTempFile};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt},
    time::timeout,
};
use uuid::Uuid;
use zip::ZipArchive;

type Result<T> = std::result::Result<T, String>;
const LATEST: &str = "https://api.github.com/repos/earendil-works/pi/releases/latest";
const ASSET: &str = "pi-windows-x64.zip";
pub(crate) const MIB: u64 = 1024 * 1024;
const INVALID: &str = "Не удалось проверить официальный выпуск Pi для Windows x64.";
const ARCHIVE: &str = "Повреждённый или неподдерживаемый архив Pi.";
fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[derive(Serialize, Deserialize, Default)]
struct Selection {
    current: Option<Uuid>,
    previous: Option<Uuid>,
}

pub struct Build {
    dir: PathBuf,
    pub version: Version,
    id: Option<Uuid>,
}
impl Build {
    pub fn exe(&self) -> PathBuf {
        self.dir.join("pi.exe")
    }
    fn read(dir: PathBuf, id: Option<Uuid>) -> Option<Self> {
        let meta: Value = serde_json::from_slice(&fs::read(dir.join("package.json")).ok()?).ok()?;
        let version = Version::parse(meta["version"].as_str()?).ok()?;
        if meta["name"] != "@earendil-works/pi-coding-agent" || !dir.join("pi.exe").is_file() {
            return None;
        }
        Some(Self { dir, version, id })
    }
}

pub struct Store {
    root: PathBuf,
    factory: PathBuf,
}
impl Store {
    pub fn new(app: &AppHandle) -> Result<Self> {
        if !cfg!(all(windows, target_arch = "x86_64")) {
            return Err("Встроенный Pi доступен для Windows x64.".into());
        }
        Ok(Self {
            root: data_dir(app)?.join("pi").join("runtime"),
            factory: app.path().resource_dir().map_err(error)?.join("pi"),
        })
    }
    fn selection(&self) -> Selection {
        fs::read(self.root.join("active.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }
    // Never use a path supplied by the UI or stored in the pointer file.
    fn resolve(&self, id: Option<Uuid>) -> Option<Build> {
        let factory = Build::read(self.factory.clone(), None);
        let managed = id.and_then(|id| Build::read(self.root.join(id.to_string()), Some(id)));
        match (managed, factory) {
            (Some(m), Some(f)) if m.version > f.version => Some(m),
            (m, f) => f.or(m),
        }
    }
    pub fn active(&self) -> Result<Build> {
        self.resolve(self.selection().current)
            .ok_or_else(|| "В этой сборке нет встроенного Pi".into())
    }
    pub fn previous(&self) -> Option<Build> {
        let selection = self.selection();
        let active = self.resolve(selection.current)?;
        active.id?;
        self.resolve(selection.previous)
            .filter(|p| p.version < active.version)
    }
    fn lock(&self) -> Result<File> {
        fs::create_dir_all(&self.root).map_err(error)?;
        let file = File::options()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(self.root.join("update.lock"))
            .map_err(error)?;
        file.try_lock()
            .map_err(|_| "Обновление Pi уже выполняется.")?;
        Ok(file)
    }
    fn select(&self, current: Option<Uuid>, previous: Option<Uuid>) -> Result<()> {
        let mut file = NamedTempFile::new_in(&self.root).map_err(error)?;
        serde_json::to_writer(&mut file, &Selection { current, previous }).map_err(error)?;
        file.as_file().sync_all().map_err(error)?;
        file.persist(self.root.join("active.json")).map_err(error)?;
        Ok(())
    }
    async fn activate(&self, dir: &Path, version: &Version) -> Result<Option<PathBuf>> {
        let old = self.active().ok();
        if old.as_ref().is_some_and(|build| version <= &build.version) {
            return Err("Уже установлена эта или более новая версия Pi.".into());
        }
        // Windows may keep the directory of a recently launched executable locked.
        // Move it before probing. Until active.json is replaced Pi still uses the old build.
        let id = Uuid::new_v4();
        let target = self.root.join(id.to_string());
        fs::rename(dir, &target).map_err(|e| format!("Размещение Pi: {e}"))?;
        let previous = old.and_then(|build| build.id);
        let obsolete = self.selection().previous;
        let result = async {
            let build = Build::read(target.clone(), Some(id))
                .filter(|b| &b.version == version)
                .ok_or(ARCHIVE)?;
            probe(&build, &self.root)
                .await
                .map_err(|e| format!("Проверка Pi: {e}"))?;
            self.select(Some(id), previous)
                .map_err(|e| format!("Активация Pi: {e}"))
        }
        .await;
        if let Err(e) = result {
            let _ = fs::remove_dir_all(target);
            return Err(e);
        }
        // Only a superseded managed version can become eligible for cleanup.
        Ok(obsolete
            .filter(|v| Some(*v) != previous)
            .map(|id| self.root.join(id.to_string())))
    }
    async fn rollback(&self) -> Result<()> {
        let prev = self.previous().ok_or("Нет предыдущей версии Pi.")?;
        probe(&prev, &self.root).await?;
        // The outgoing Pi can still be running until the UI reconnects. Remember its
        // directory for cleanup on the next upgrade, never offer it as a downgrade.
        self.select(prev.id, self.selection().current)
    }
}

struct Release {
    version: Version,
    url: String,
    size: u64,
    digest: String,
}
fn release(json: &Value) -> Result<Release> {
    let tag = json["tag_name"].as_str().ok_or(INVALID)?;
    let version = Version::parse(tag.strip_prefix('v').ok_or(INVALID)?).map_err(|_| INVALID)?;
    if json["prerelease"] != false
        || json["draft"] != false
        || !version.pre.is_empty()
        || !version.build.is_empty()
    {
        return Err(INVALID.into());
    }
    let asset = json["assets"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .find(|a| a["name"] == ASSET && a["state"] == "uploaded")
        .ok_or(INVALID)?;
    let url = format!("https://github.com/earendil-works/pi/releases/download/v{version}/{ASSET}");
    let size = asset["size"].as_u64().ok_or(INVALID)?;
    let digest = asset["digest"]
        .as_str()
        .and_then(|s| s.strip_prefix("sha256:"))
        .ok_or(INVALID)?;
    if asset["browser_download_url"] != url
        || size == 0
        || size > 200 * MIB
        || digest.len() != 64
        || !digest.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(INVALID.into());
    }
    Ok(Release {
        version,
        url,
        size,
        digest: digest.to_ascii_lowercase(),
    })
}
pub(crate) fn client() -> Result<Client> {
    Client::builder()
        .user_agent(concat!("Axiom2/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .redirect(Policy::custom(|attempt| {
            if attempt.previous().len() < 4
                && attempt.url().scheme() == "https"
                && matches!(
                    attempt.url().host_str(),
                    Some(
                        "github.com"
                            | "release-assets.githubusercontent.com"
                            | "objects.githubusercontent.com"
                    )
                )
            {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()
        .map_err(error)
}
pub(crate) async fn download(
    client: &Client,
    url: &str,
    max: u64,
    mut sink: impl Write,
    progress: Option<&Channel<u8>>,
) -> Result<()> {
    let network = |e: reqwest::Error| {
        if e.is_timeout() {
            "GitHub не ответил вовремя."
        } else {
            "Не удалось загрузить данные с GitHub. Проверьте соединение."
        }
    };
    let mut res = client
        .get(url)
        .timeout(Duration::from_secs(if progress.is_some() {
            300
        } else {
            20
        }))
        .send()
        .await
        .map_err(network)?;
    if !res.status().is_success() {
        return Err(format!(
            "GitHub: HTTP {}. Повторите позже.",
            res.status().as_u16()
        ));
    }
    let (mut total, mut last) = (0, 0);
    while let Some(chunk) = res.chunk().await.map_err(network)? {
        total += chunk.len() as u64;
        if total > max {
            return Err("Размер ответа GitHub превышает допустимый.".into());
        }
        sink.write_all(&chunk).map_err(error)?;
        if let Some(channel) = progress {
            let percent = (total * 100 / max) as u8;
            if percent != last {
                let _ = channel.send(percent);
                last = percent;
            }
        }
    }
    sink.flush().map_err(error)?;
    if progress.is_some() && total != max {
        return Err("Размер загрузки не совпадает с данными GitHub.".into());
    }
    Ok(())
}
async fn latest(client: &Client) -> Result<Release> {
    let mut data = Vec::new();
    download(client, LATEST, 2 * MIB, &mut data, None).await?;
    release(&serde_json::from_slice(&data).map_err(|_| INVALID)?)
}

pub(crate) fn file_digest(file: &mut File) -> Result<String> {
    let mut hash = Sha256::new();
    let mut buf = vec![0; 64 * 1024];
    loop {
        let count = file.read(&mut buf).map_err(error)?;
        if count == 0 {
            break;
        }
        hash.update(&buf[..count]);
    }
    Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn unpack(path: &Path, dest: &Path, digest: &str) -> Result<()> {
    let mut file = File::open(path).map_err(error)?;
    if file_digest(&mut file)? != digest {
        return Err("SHA-256 архива Pi не совпадает. Установка отменена.".into());
    }
    std::io::Seek::rewind(&mut file).map_err(error)?;
    let mut zip = ZipArchive::new(BufReader::new(file)).map_err(|_| ARCHIVE)?;
    if zip.len() > 10000 {
        return Err(ARCHIVE.into());
    }
    let mut left = 600 * MIB;
    fs::create_dir(dest).map_err(error)?;
    for i in 0..zip.len() {
        let mut item = zip.by_index(i).map_err(|_| ARCHIVE)?;
        let name = item.enclosed_name().ok_or(ARCHIVE)?;
        if item.is_symlink()
            || name.to_string_lossy().contains(':')
            || name
                .components()
                .any(|c| !matches!(c, std::path::Component::Normal(_)))
        {
            return Err(ARCHIVE.into());
        }
        if item.is_dir() {
            continue;
        }
        let file = dest.join(name);
        let size = item.size();
        left = left.checked_sub(size).ok_or(ARCHIVE)?;
        fs::create_dir_all(file.parent().ok_or(ARCHIVE)?).map_err(error)?;
        let mut out =
            File::create_new(&file).map_err(|e| format!("Распаковка {}: {e}", file.display()))?;
        if io::copy(&mut (&mut item).take(size + 1), &mut out).map_err(error)? != size {
            return Err(ARCHIVE.into());
        }
    }
    Ok(())
}

// Probe a new engine offline, never using either real profile or any real project.
async fn probe(build: &Build, root: &Path) -> Result<()> {
    let tmp = tempdir_in(root).map_err(error)?;
    let run = || {
        let mut cmd = bundled_command(build.exe());
        Profile::Axiom.configure(&mut cmd, &tmp.path().join("agent"));
        cmd.env("PI_OFFLINE", "1")
            .current_dir(tmp.path())
            .kill_on_drop(true)
            .stderr(Stdio::null());
        cmd
    };
    timeout(Duration::from_secs(25), async {
        let output = run().arg("--version").output().await.map_err(error)?;
        if !output.status.success()
            || String::from_utf8_lossy(&output.stdout).trim() != build.version.to_string()
        {
            return Err(ARCHIVE.to_string());
        }
        let mut child = run()
            .args(["--mode", "rpc", "--no-extensions", "--no-skills"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(error)?;
        child
            .stdin
            .take()
            .unwrap()
            .write_all(b"{\"id\":\"probe\",\"type\":\"get_state\"}\n")
            .await
            .map_err(error)?;
        let mut lines = tokio::io::BufReader::new(child.stdout.take().unwrap()).lines();
        while let Some(line) = lines.next_line().await.map_err(error)? {
            if let Ok(msg) = serde_json::from_str::<Value>(&line) {
                if msg["id"] == "probe" && msg["type"] == "response" && msg["success"] == true {
                    let _ = child.kill().await;
                    return Ok(());
                }
            }
        }
        Err("Новая версия Pi не ответила по RPC. Движок не изменён.".into())
    })
    .await
    .map_err(|_| "Превышено время проверки Pi.")?
}

#[tauri::command]
pub async fn check_pi_update(app: AppHandle) -> Result<Option<String>> {
    let current = Store::new(&app)?.active().ok();
    let latest = latest(&client()?).await?.version;
    Ok(current
        .is_none_or(|build| latest > build.version)
        .then(|| latest.to_string()))
}

#[tauri::command]
pub async fn install_pi_update(
    app: AppHandle,
    version: String,
    progress: Channel<u8>,
) -> Result<()> {
    let store = Store::new(&app)?;
    let _guard = store.lock()?;
    let client = client()?;
    let asset = latest(&client).await?;
    if asset.version.to_string() != version
        || store
            .active()
            .is_ok_and(|build| asset.version <= build.version)
    {
        return Err("Версия изменилась. Проверьте обновления заново.".into());
    }
    let stage = tempdir_in(&store.root).map_err(error)?;
    let zip = stage.path().join("pi.zip");
    let dir = stage.path().join("release");
    download(
        &client,
        &asset.url,
        asset.size,
        File::create_new(&zip).map_err(error)?,
        Some(&progress),
    )
    .await?;
    let target = dir.clone();
    tokio::task::spawn_blocking(move || unpack(&zip, &target, &asset.digest))
        .await
        .map_err(error)??;
    if let Some(expired) = store.activate(&dir, &asset.version).await? {
        // A tab can outlive an upgrade, rollback and another upgrade. Don't remove its
        // distribution and silently let the shell fall through to a different Pi on PATH.
        if !app
            .state::<crate::terminal::Terminals>()
            .uses_pi(&expired.join("pi.exe"))
        {
            let _ = fs::remove_dir_all(expired);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn rollback_pi(app: AppHandle) -> Result<()> {
    let store = Store::new(&app)?;
    let _guard = store.lock()?;
    store.rollback().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_only_official_stable_windows_releases() {
        let mut data = json!({"tag_name":"v1.10.0", "draft":false, "prerelease":false,"assets":[{
            "name":ASSET, "state":"uploaded", "size":62081072,
            "browser_download_url":"https://github.com/earendil-works/pi/releases/download/v1.10.0/pi-windows-x64.zip",
            "digest":format!("sha256:{}", "a".repeat(64))
        }]});
        assert_eq!(release(&data).unwrap().version, Version::new(1, 10, 0));
        data["prerelease"] = json!(true);
        assert!(release(&data).is_err());
        data["prerelease"] = json!(false);
        for (key, value) in [
            ("digest", json!(null)),
            ("name", json!("pi-windows-arm64.zip")),
            ("browser_download_url", json!("https://example.com/pi.exe")),
            ("size", json!(400 * MIB)),
        ] {
            let mut bad = data.clone();
            bad["assets"][0][key] = value;
            assert!(release(&bad).is_err());
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "requires pnpm runtime:fetch, runs the pinned official Pi offline"]
    async fn official_archive_probes_in_private_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store {
            root: tmp.path().join("runtime"),
            factory: tmp.path().join("factory"),
        };
        let _lock = store.lock().unwrap();
        // A client-only install has neither a factory nor a managed build.
        assert!(store.active().is_err());
        let dir = store.root.join("release");
        unpack(
            Path::new("runtime/pi-1.10.0.zip"),
            &dir,
            "ebfb395df6253aebf410f1efb27c8bc763d126b525f6a6b0adef6b952e5761cb",
        )
        .unwrap();
        assert!(store
            .activate(&dir, &Version::new(1, 10, 0))
            .await
            .unwrap()
            .is_none());
        assert_eq!(store.active().unwrap().version, Version::new(1, 10, 0));
        assert!(store.previous().is_none());
        // Adding a factory image later must not hide a newer managed build.
        fs::create_dir(&store.factory).unwrap();
        fs::write(store.factory.join("pi.exe"), b"fixture").unwrap();
        fs::write(
            store.factory.join("package.json"),
            br#"{"name":"@earendil-works/pi-coding-agent","version":"1.0.0"}"#,
        )
        .unwrap();
        assert_eq!(store.previous().unwrap().version, Version::new(1, 0, 0));
        assert_eq!(store.active().unwrap().version, Version::new(1, 10, 0));
    }

    #[test]
    fn broken_download_cannot_activate_or_extract() {
        let tmp = tempfile::tempdir().unwrap();
        let zip = tmp.path().join("pi.zip");
        fs::write(&zip, b"not pi").unwrap();
        let out = tmp.path().join("bad");
        assert!(unpack(&zip, &out, "bad").unwrap_err().contains("SHA-256"));
        assert!(!out.exists());
    }

    #[test]
    fn selection_is_atomic_and_missing_build_falls_back_to_bundle() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store {
            root: tmp.path().join("updates"),
            factory: tmp.path().join("factory"),
        };
        let _lock = store.lock().unwrap();
        assert!(store.lock().is_err());
        let id = Uuid::new_v4();
        let newer = store.root.join(id.to_string());
        for (dir, version) in [(&store.factory, "1.9.0"), (&newer, "1.10.0")] {
            fs::create_dir(dir).unwrap();
            fs::write(dir.join("pi.exe"), b"fixture").unwrap();
            fs::write(
                dir.join("package.json"),
                json!({"name":"@earendil-works/pi-coding-agent","version":version}).to_string(),
            )
            .unwrap();
        }
        store.select(Some(id), None).unwrap();
        assert_eq!(store.active().unwrap().version, Version::new(1, 10, 0));
        assert_eq!(store.previous().unwrap().version, Version::new(1, 9, 0));
        fs::remove_dir_all(&newer).unwrap();
        assert_eq!(store.active().unwrap().version, Version::new(1, 9, 0));
        fs::write(
            store.root.join("active.json"),
            r#"{"current":"../outside"}"#,
        )
        .unwrap();
        assert!(store.active().unwrap().id.is_none());
    }
}
