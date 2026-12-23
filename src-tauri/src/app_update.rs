//! Stable Windows releases. The webview never supplies a repository, URL, key or executable path.
use crate::runtime::{client, download, MIB};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use reqwest::Client;
use ring::signature::{UnparsedPublicKey, ED25519};
use semver::Version;
use serde::Serialize;
use serde_json::Value;
use std::{fs, future::Future, path::PathBuf, process::Command, sync::Mutex};
use tauri::{ipc::Channel, AppHandle, State};
use tokio::sync::oneshot;

const CURRENT: &str = env!("CARGO_PKG_VERSION");
const INVALID: &str = "Не удалось проверить стабильный выпуск Axiom2 для Windows x64.";
const SIGNATURE: &str = "Подпись обновления Axiom2 недействительна. Установка отменена.";
type Result<T> = std::result::Result<T, String>;

struct Source {
    repo: &'static str,
    key: [u8; 32],
}

fn source() -> Option<Source> {
    if !cfg!(all(windows, target_arch = "x86_64")) {
        return None;
    }
    let repo = option_env!("AXIOM2_UPDATE_REPO")?;
    let (owner, name) = repo.split_once('/')?;
    if [owner, name].iter().any(|s| {
        s.is_empty()
            || matches!(*s, "." | "..")
            || !s
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
    }) {
        return None;
    }
    let key = STANDARD
        .decode(option_env!("AXIOM2_UPDATE_PUBLIC_KEY")?.trim())
        .ok()?
        .try_into()
        .ok()?;
    Some(Source { repo, key })
}

#[derive(Serialize)]
pub struct Release {
    version: String,
    #[serde(skip)]
    size: u64,
    digest: String,
    #[serde(skip)]
    url: String,
}

fn release(repo: &str, data: &Value) -> Result<Option<Release>> {
    let tag = data["tag_name"].as_str().ok_or(INVALID)?;
    let version = Version::parse(tag.strip_prefix('v').ok_or(INVALID)?).map_err(|_| INVALID)?;
    if data["prerelease"] != false
        || data["draft"] != false
        || !version.pre.is_empty()
        || !version.build.is_empty()
    {
        return Err(INVALID.into());
    }
    if !version
        .cmp_precedence(&Version::parse(CURRENT).unwrap())
        .is_gt()
    {
        return Ok(None);
    }
    let name = format!("Axiom2_{version}_x64-setup.exe");
    let url = format!("https://github.com/{repo}/releases/download/{tag}/{name}");
    let assets = data["assets"].as_array().ok_or(INVALID)?;
    let find = |name: &str, url: &str| {
        assets.iter().find(|a| {
            a["state"] == "uploaded" && a["name"] == name && a["browser_download_url"] == url
        })
    };
    let asset = find(&name, &url).ok_or(INVALID)?;
    let sig = find(&format!("{name}.sig"), &format!("{url}.sig")).ok_or(SIGNATURE)?;
    let size = asset["size"].as_u64().ok_or(INVALID)?;
    let digest = asset["digest"]
        .as_str()
        .and_then(|s| s.strip_prefix("sha256:"))
        .ok_or(INVALID)?;
    if size == 0
        || size > 200 * MIB
        || !matches!(sig["size"].as_u64(), Some(1..=256))
        || digest.len() != 64
        || !digest.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(INVALID.into());
    }
    Ok(Some(Release {
        version: version.to_string(),
        size,
        url,
        digest: digest.to_ascii_lowercase(),
    }))
}

impl Release {
    fn verify(&self, key: &[u8; 32], signature: &[u8]) -> Result<()> {
        // Same payload as scripts/release.mjs. Bind the digest to its exact repository and tag.
        let payload = format!("{}\n{}\n{}\n", self.url, self.size, self.digest);
        UnparsedPublicKey::new(&ED25519, key)
            .verify(payload.as_bytes(), signature)
            .map_err(|_| SIGNATURE.into())
    }
}

// The public API quota is shared by IP. Release downloads don't consume it.
// Only retry a failed request, never malformed metadata or a failed signature.
async fn metadata(client: &Client, api: &str, fallback: &str) -> Result<Value> {
    let mut body = Vec::new();
    if download(client, api, 2 * MIB, &mut body, None)
        .await
        .is_err()
    {
        body.clear();
        download(client, fallback, 64 * 1024, &mut body, None)
            .await
            .map_err(|_| "Не удалось получить сведения об обновлении с GitHub. Повторите позже.")?;
    }
    serde_json::from_slice(&body).map_err(|_| INVALID.into())
}

async fn latest(client: &Client) -> Result<Option<Release>> {
    let src = source().ok_or("Канал обновлений не настроен в этой сборке.")?;
    let api = format!("https://api.github.com/repos/{}/releases/latest", src.repo);
    let fallback = format!(
        "https://github.com/{}/releases/latest/download/Axiom2-update.json",
        src.repo
    );
    let data = metadata(client, &api, &fallback).await?;
    let Some(asset) = release(src.repo, &data)? else {
        return Ok(None);
    };
    let mut signature = Vec::new();
    download(
        client,
        &format!("{}.sig", asset.url),
        256,
        &mut signature,
        None,
    )
    .await?;
    asset.verify(&src.key, &signature)?;
    Ok(Some(asset))
}

#[tauri::command]
pub fn app_update_source() -> Option<&'static str> {
    source().map(|s| s.repo)
}

#[tauri::command]
pub async fn check_app_update() -> Result<Option<Release>> {
    latest(&client()?).await
}

#[derive(Default)]
pub struct Downloads(Mutex<Option<(u32, oneshot::Sender<()>)>>);

impl Downloads {
    async fn run<T>(&self, id: u32, work: impl Future<Output = Result<T>>) -> Result<Option<T>> {
        let (stop, cancelled) = oneshot::channel();
        {
            let mut active = self.0.lock().unwrap();
            if active.is_some() {
                return Err("Обновление уже выполняется.".into());
            }
            *active = Some((id, stop));
        }
        // Dropping the future also closes the response and removes the private staging directory.
        tokio::select! {
            biased;
            _ = cancelled => Ok(None),
            result = work => {
                // A cancellation can also arrive during the synchronous final digest check.
                if self.0.lock().unwrap().take_if(|(current, _)| *current == id).is_none() {
                    return Ok(None);
                }
                result.map(Some)
            }
        }
    }

    fn cancel(&self, id: u32) {
        if let Some((_, stop)) = self
            .0
            .lock()
            .unwrap()
            .take_if(|(current, _)| *current == id)
        {
            let _ = stop.send(());
        }
    }
}

#[tauri::command]
pub fn cancel_app_update(downloads: State<'_, Downloads>, id: u32) {
    downloads.cancel(id);
}

struct Staged {
    // Keep this handle through spawn; close it before dropping the temp directory on failure.
    _file: fs::File,
    dir: tempfile::TempDir,
    path: PathBuf,
}

async fn stage(version: String, digest: String, progress: Channel<u8>) -> Result<Staged> {
    progress.send(0).map_err(|e| e.to_string())?;
    let client = client()?;
    let asset = latest(&client)
        .await?
        .filter(|a| a.version == version && a.digest == digest)
        .ok_or("Выпуск изменился. Проверьте обновления заново.")?;
    // Use a fresh directory, not the project working directory. NSIS needs its own
    // package after this process exits, including when the wizard requests UAC.
    let stage = tempfile::Builder::new()
        .prefix("Axiom2-update-")
        .tempdir()
        .map_err(|e| e.to_string())?;
    let path = stage
        .path()
        .join(format!("Axiom2_{}_x64-setup.exe", asset.version));
    let file = fs::File::create_new(&path).map_err(|e| e.to_string())?;
    download(&client, &asset.url, asset.size, file, Some(&progress)).await?;
    let mut options = fs::File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Deny writes and deletion between hashing the staged file and process creation.
        options.share_mode(windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ);
    }
    let mut staged = options.open(&path).map_err(|e| e.to_string())?;
    if crate::runtime::file_digest(&mut staged)? != asset.digest {
        return Err(SIGNATURE.into());
    }
    Ok(Staged {
        _file: staged,
        dir: stage,
        path,
    })
}

#[tauri::command]
pub async fn install_app_update(
    app: AppHandle,
    downloads: State<'_, Downloads>,
    version: String,
    digest: String,
    progress: Channel<u8>,
) -> Result<()> {
    let Some(staged) = downloads
        .run(progress.id(), stage(version, digest, progress))
        .await?
    else {
        return Ok(());
    };
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    Command::new(&staged.path)
        .current_dir(staged.dir.path())
        .env(
            "AXIOM2_UPDATE_FROM",
            format!("{}|{}", std::process::id(), exe.display()),
        )
        .spawn()
        .map_err(|e| format!("Не удалось запустить мастер: {e}"))?;
    let _ = staged.dir.keep();
    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::{
        rand::SystemRandom,
        signature::{Ed25519KeyPair, KeyPair},
    };
    use serde_json::json;

    #[tokio::test]
    async fn cancel_only_the_active_download_and_allow_retry() {
        let downloads = Downloads::default();
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().to_owned();
        let work = async move {
            let _stage = tmp;
            std::future::pending::<Result<()>>().await
        };
        let transfer = downloads.run(12, work);
        let cancel = async {
            downloads.cancel(11);
            assert!(downloads.run(13, async { Ok(()) }).await.is_err());
            downloads.cancel(12);
        };
        let (result, _) = tokio::join!(biased; transfer, cancel);
        assert_eq!(result.unwrap(), None);
        assert!(!path.exists());
        assert_eq!(downloads.run(14, async { Ok(42) }).await.unwrap(), Some(42));
        assert_eq!(
            downloads
                .run(15, async {
                    downloads.cancel(15);
                    Ok(42)
                })
                .await
                .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn uses_release_download_when_github_api_is_rate_limited() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            for (path, status, body) in [
                ("/api", "403 Forbidden", "rate limit"),
                ("/download", "200 OK", r#"{"tag_name":"v9.10.0"}"#),
                ("/api", "429 Too Many Requests", ""),
                ("/download", "200 OK", r#"{"tag_name":"v9.10.0"}"#),
                ("/api", "200 OK", "broken JSON"),
                ("/api", "200 OK", r#"{"body":"notes"}"#),
            ] {
                let (mut socket, _) = listener.accept().unwrap();
                let mut lines = BufReader::new(&socket).lines();
                assert_eq!(
                    lines.next().unwrap().unwrap(),
                    format!("GET {path} HTTP/1.1")
                );
                while !lines.next().unwrap().unwrap().is_empty() {}
                write!(
                    socket,
                    "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        });
        let client = Client::builder().no_proxy().build().unwrap();
        let api = format!("{base}/api");
        let fallback = format!("{base}/download");
        let check = || metadata(&client, &api, &fallback);
        for _ in 0..2 {
            assert_eq!(check().await.unwrap()["tag_name"], "v9.10.0");
        }
        assert_eq!(check().await.unwrap_err(), INVALID);
        assert_eq!(check().await.unwrap()["body"], "notes");
        server.join().unwrap();
    }

    #[test]
    fn only_new_stable_paired_assets_from_bound_repo() {
        let name = "Axiom2_9.10.0_x64-setup.exe";
        let url = format!("https://github.com/test/app/releases/download/v9.10.0/{name}");
        let mut data = json!({"tag_name":"v9.10.0","draft":false,"prerelease":false,"assets":[
            {"name":name,"state":"uploaded","size":13,"digest":format!("sha256:{}", "a".repeat(64)),"browser_download_url":url},
            {"name":format!("{name}.sig"),"state":"uploaded","size":64,"browser_download_url":format!("{url}.sig")}
        ]});
        let mut asset = release("test/app", &data).unwrap().unwrap();
        let pair = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
        let pair = Ed25519KeyPair::from_pkcs8(pair.as_ref()).unwrap();
        let sig = pair.sign(format!("{url}\n13\n{}\n", "a".repeat(64)).as_bytes());
        let key = pair.public_key().as_ref().try_into().unwrap();
        assert!(asset.verify(key, sig.as_ref()).is_ok());
        asset.digest = "b".repeat(64);
        assert!(asset.verify(key, sig.as_ref()).is_err());
        assert!(release("other/app", &data).is_err());
        for (field, invalid) in [
            ("prerelease", json!(true)),
            ("draft", json!(true)),
            ("tag_name", json!("v9.10.0-rc.1")),
            ("tag_name", json!("v9.10.0+build")),
        ] {
            let mut bad = data.clone();
            bad[field] = invalid;
            assert!(release("test/app", &bad).is_err());
        }
        data["assets"].as_array_mut().unwrap().pop();
        assert!(release("test/app", &data).is_err());
        for version in ["0.0.1", CURRENT] {
            data["tag_name"] = json!(format!("v{version}"));
            assert!(release("test/app", &data).unwrap().is_none());
        }
    }
}
