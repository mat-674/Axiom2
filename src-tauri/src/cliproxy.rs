//! Optional, app-owned CLIProxyAPI. Neither the upstream credentials nor the
//! management secret belong in Pi's profile, the shared VM mount or Link.
use crate::{pi, providers};
use reqwest::{redirect::Policy, Client};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    net::TcpListener,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};
use tauri::{AppHandle, State};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    sync::Mutex,
    time::timeout,
};
use uuid::Uuid;

type Result<T> = std::result::Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[derive(Default)]
pub struct Proxy {
    // Serialize lifecycle changes separately from the inference route. A new
    // chat can start without the proxy while its executable is still loading.
    lifecycle: Mutex<()>,
    active: Mutex<Option<Server>>,
}
struct Server {
    child: Child,
    #[cfg(windows)]
    _job: std::os::windows::io::OwnedHandle,
    api: Arc<Api>,
}
struct Api {
    client: Client,
    port: u16,
    access: String,
    admin: String,
    login: Mutex<Option<String>>,
}

impl Proxy {
    pub async fn stop(&self) {
        let _lifecycle = self.lifecycle.lock().await;
        self.stop_active().await;
    }
    async fn stop_active(&self) {
        let server = self.active.lock().await.take();
        if let Some(mut server) = server {
            let _ = server.child.kill().await;
        }
    }
    // Only the inference endpoint and its per-launch token go to the worker.
    // QEMU user networking maps 192.0.2.2 to Android host loopback.
    pub async fn route(&self) -> Option<String> {
        let mut guard = self.active.lock().await;
        let server = guard.as_mut()?;
        if !server.alive() {
            return None;
        }
        Some(format!("{}:{}", server.api.port, server.api.access))
    }
}

// Only a fixed, argument-free extension command goes over Pi RPC. The
// inference route is supplied separately and never returned to the WebView.
pub fn refresh_record(record: &Value) -> Value {
    json!({"type":"prompt", "id":record["id"], "message":"/axiom-proxy-v1"})
}

fn binary() -> Result<PathBuf> {
    #[cfg(target_os = "android")]
    {
        crate::link::native("libcliproxy.so")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(std::env::current_exe()
            .map_err(err)?
            .with_file_name("cli-proxy-api.exe"))
    }
}

fn config(dir: &Path, port: u16, access: &str, admin: &str, saved: &Value) -> Result<Value> {
    let mut cfg = json!({
        "config-version":8,
        "server":{"host":"127.0.0.1", "port":port, "server-id":Uuid::new_v4(),
                  "commercial-mode":true, "discovery":{"enabled":false}},
        "management":{"allow-remote":false,"secret-key":admin,"disable-control-panel":true,"disable-auto-update-panel":true},
        "oauth":{"auth-dir":dir.join("auth"),"providers":{"aistudio":{"ws-auth":true}}},
        "access":{"api-keys":[access]},
        "plugins":{"enabled":false},
        "routing":{"retry":{"request-retry":0}}
    });
    if let Some(url) = saved["url"].as_str() {
        providers::endpoint(url)?;
        let models = saved["models"]
            .as_array()
            .ok_or("Нет списка моделей")?
            .iter()
            .map(|id| json!({"name":id}))
            .collect::<Vec<_>>();
        cfg["api-keys"] = json!({"openai-compatibility":[{"name":"axiom-upstream", "base-url":url,
            "keys":[{"api-key":saved["key"]}], "models":models}]});
    }
    Ok(cfg)
}

// CLIProxyAPI rewrites the config as YAML on panel edits. Preserve provider
// and routing settings, never reuse the previous listener, keys or auth path.
fn panel_config(dir: &Path) -> Result<Value> {
    match fs::read(dir.join("config.yaml")) {
        Ok(data) => serde_yaml_ng::from_slice::<Value>(&data)
            .ok()
            .filter(Value::is_object)
            .ok_or_else(|| {
                "Не удалось прочитать конфигурацию CLIProxyAPI. Файл не изменён.".into()
            }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
        Err(e) => Err(err(e)),
    }
}

// upstream.json is the legacy/queued quick setup. After a successful start
// the panel's copy becomes authoritative, including edits and deletions.
fn quick_setup(dir: &Path) -> Result<Value> {
    let file = dir.join("upstream.json");
    if file.exists() {
        return providers::read_object(&file).map(Value::Object);
    }
    let panel = panel_config(dir)?;
    let Some(entry) = panel["api-keys"]["openai-compatibility"]
        .as_array()
        .and_then(|list| list.iter().find(|e| e["name"] == "axiom-upstream"))
    else {
        return Ok(Value::Null);
    };
    let models: Vec<_> = entry["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| m["name"].as_str())
        .collect();
    Ok(json!({"url":entry["base-url"],"key":entry["keys"][0]["api-key"],"models":models}))
}

fn merge_panel(cfg: &mut Value, previous: &Value) -> Result<()> {
    if previous.is_null() {
        return Ok(());
    }
    let quick = cfg["api-keys"]["openai-compatibility"][0].clone();
    for key in [
        "api-keys",
        "routing",
        "requests",
        "client",
        "upstream",
        "multimedia",
        "observability",
    ] {
        if let Some(value) = previous.get(key) {
            cfg[key] = value.clone();
        }
    }
    if let Some(oauth) = previous["oauth"].as_object() {
        for (key, value) in oauth {
            if key != "auth-dir" {
                cfg["oauth"][key] = value.clone();
            }
        }
        if let Some(aistudio) = cfg["oauth"]["providers"]["aistudio"].as_object_mut() {
            aistudio.insert("ws-auth".into(), json!(true));
        }
    }
    if !quick.is_null() {
        if !cfg["api-keys"].is_object() {
            return Err("Проверьте раздел api-keys в CLIProxyAPI".into());
        }
        let mut list = cfg["api-keys"]["openai-compatibility"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        list.retain(|entry| entry["name"] != "axiom-upstream");
        list.push(quick);
        cfg["api-keys"]["openai-compatibility"] = json!(list);
    }
    Ok(())
}

impl Server {
    fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
    async fn start(_app: &AppHandle, dir: &Path, saved: &Value, exe: &Path) -> Result<Self> {
        let access = Uuid::new_v4().simple().to_string();
        let admin = Uuid::new_v4().simple().to_string();
        let port = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .map_err(err)?
            .local_addr()
            .map_err(err)?
            .port();
        let mut cfg = config(dir, port, &access, &admin, saved)?;
        let path = dir.join("config.yaml");
        let folder = dir.to_owned();
        tokio::task::spawn_blocking(move || {
            merge_panel(&mut cfg, &panel_config(&folder)?)?;
            // JSON is a safe subset of YAML. Keep YAML parsing and fsync off the async runtime.
            providers::write_object(&folder.join("config.yaml"), cfg.as_object().unwrap())
        })
        .await
        .map_err(err)??;
        let mut cmd = Command::new(exe);
        // No inherited MANAGEMENT_PASSWORD, Git/DB credential stores, proxy
        // variables or project .env files. OAuth tokens stay local to this app.
        cmd.env_clear()
            .env("HOME", dir)
            .env("TMPDIR", dir)
            .env("TEMP", dir)
            .env("TMP", dir);
        for name in [
            "SystemRoot",
            "WINDIR",
            "ANDROID_ROOT",
            "ANDROID_DATA",
            "ANDROID_TZDATA_ROOT",
            "ANDROID_RUNTIME_ROOT",
            "ANDROID_ART_ROOT",
        ] {
            if let Some(value) = std::env::var_os(name) {
                cmd.env(name, value);
            }
        }
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        cmd.current_dir(dir)
            .arg("-config")
            .arg(path)
            .arg("-local-model")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(target_os = "android")]
        let spawned = {
            // Leave CPU for the foreground WebView and the two TCG threads.
            cmd.env("GOMAXPROCS", "2");
            crate::spawn_sidecar(cmd).await?
        };
        #[cfg(not(target_os = "android"))]
        let spawned = cmd.spawn();
        let mut child = spawned.map_err(|e| format!("Не удалось запустить CLIProxyAPI: {e}"))?;
        #[cfg(windows)]
        let job = pi::process_tree(&child).map_err(err)?;
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        // Don't send keys to an unrelated process if the port was taken.
        let expected = format!("AXIOM_LISTEN 127.0.0.1:{port}");
        timeout(Duration::from_secs(30), async {
            while let Some(line) = lines.next_line().await.map_err(err)? {
                if line.trim() == expected {
                    return Ok::<(), String>(());
                }
            }
            Err("CLIProxyAPI завершился до запуска. Проверьте конфигурацию.".into())
        })
        .await
        .map_err(|_| "CLIProxyAPI не успел запуститься")??;
        #[cfg(target_os = "android")]
        let service =
            crate::ProxyService::start(_app, child.id().ok_or("CLIProxyAPI завершился")?).await?;
        // Drain raw bytes without logging secrets. EOF releases the foreground
        // service even if Android kills the child independently of Axiom2.
        tokio::spawn(async move {
            #[cfg(target_os = "android")]
            let _service = service;
            let _ = tokio::io::copy(&mut lines.into_inner(), &mut tokio::io::sink()).await;
        });
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(err)?;
        Ok(Self {
            child,
            #[cfg(windows)]
            _job: job,
            api: Arc::new(Api {
                client,
                port,
                access,
                admin,
                login: Mutex::new(None),
            }),
        })
    }
}

impl Api {
    async fn request(&self, path: &str, state: Option<&str>, cancel: bool) -> Result<Value> {
        let url = format!("http://127.0.0.1:{}{}", self.port, path);
        let mut request = if path == "/axiom/panel" {
            self.client.post(url)
        } else if cancel {
            self.client.delete(url)
        } else {
            self.client.get(url)
        };
        if let Some(id) = state {
            request = request.query(&[("state", id)]);
        }
        let key = if path == "/v1/models" {
            &self.access
        } else {
            &self.admin
        };
        let response = request
            .timeout(Duration::from_secs(if path.contains("auth-url?") {
                20
            } else {
                6
            }))
            .bearer_auth(key)
            .send()
            .await
            .map_err(|_| "CLIProxyAPI не отвечает")?;
        if !response.status().is_success() {
            return Err(format!("CLIProxyAPI: HTTP {}", response.status()));
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|_| "Нет ответа CLIProxyAPI")?;
        serde_json::from_slice(&bytes).map_err(|_| "Некорректный ответ CLIProxyAPI".into())
    }
    async fn models(&self) -> Result<Vec<String>> {
        let data = self.request("/v1/models", None, false).await?;
        Ok(data["data"]
            .as_array()
            .ok_or("Нет каталога CLIProxyAPI")?
            .iter()
            .filter_map(|m| m["id"].as_str().map(str::to_owned))
            .collect())
    }
    // Append via the management API, never edit a running server's file in place.
    // Use the exact on-disk snapshot (no synthetic auth-index fields) and the
    // v8 If-Match contract so a concurrent browser edit is never overwritten.
    async fn add_provider(&self, dir: &Path, name: &str, saved: &Value) -> Result<()> {
        let file = dir.join("config.yaml");
        let name = name.to_owned();
        let saved = saved.clone();
        let (etag, body) = tokio::task::spawn_blocking(move || {
            append_provider(&fs::read(file).map_err(err)?, &name, &saved)
        })
        .await
        .map_err(err)??;
        let response = self
            .client
            .put(format!(
                "http://127.0.0.1:{}/v8/management/config/api-keys/openai-compatibility",
                self.port
            ))
            .bearer_auth(&self.admin)
            .header(reqwest::header::IF_MATCH, etag)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body)
            .send()
            .await
            .map_err(|_| "Нет ответа CLIProxyAPI. Проверьте список моделей перед повтором.")?;
        match response.status().as_u16() {
            200..=299 => Ok(()),
            409 | 412 => Err("Настройки изменились в панели. Повторите добавление.".into()),
            _ => Err(format!(
                "CLIProxyAPI: HTTP {}. Проверьте подключение.",
                response.status()
            )),
        }
    }
    async fn panel(&self) -> Result<Value> {
        let response = self.request("/axiom/panel", None, false).await?;
        let ticket = response["ticket"]
            .as_str()
            .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or("Не удалось получить одноразовый вход в панель")?;
        Ok(json!(format!(
            // The panel strips ?open before mounting. Even if Android reuses
            // the tab, the next launch must load a document, not a hash route.
            "http://127.0.0.1:{}/management.html?open#axiom={ticket}",
            self.port
        )))
    }
    async fn login(&self, provider: &str) -> Result<Value> {
        if !matches!(
            provider,
            "codex" | "claude" | "antigravity" | "copilot" | "kimi" | "xai"
        ) {
            return Err("Неизвестный провайдер".into());
        }
        self.cancel().await;
        let response = self
            .request(
                &format!("/v8/management/oauth/auth-url?provider={provider}&is_webui=true"),
                None,
                false,
            )
            .await?;
        let url = response["url"]
            .as_str()
            .and_then(|v| reqwest::Url::parse(v).ok())
            .filter(|u| u.scheme() == "https" && u.host().is_some())
            .ok_or("Нет адреса авторизации")?;
        *self.login.lock().await = Some(
            response["state"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("Нет сессии авторизации")?
                .into(),
        );
        Ok(json!({"url":url.as_str(),"code":response["user_code"].as_str()}))
    }
    async fn cancel(&self) {
        let session = self.login.lock().await.take();
        if let Some(id) = session {
            let _ = self
                .request("/v8/management/oauth/session", Some(&id), true)
                .await;
        }
    }
    async fn poll(&self) -> Result<bool> {
        let id = self
            .login
            .lock()
            .await
            .clone()
            .ok_or("Авторизация прервана")?;
        let response = self
            .request("/v8/management/oauth/status", Some(&id), false)
            .await?;
        if response["status"] == "wait" {
            return Ok(false);
        }
        let mut current = self.login.lock().await;
        if current.as_ref() != Some(&id) {
            return Err("Авторизация прервана".into());
        }
        *current = None;
        if response["status"] != "ok" || response["saved"] == false || response["adopted"] == false
        {
            return Err("Вход не завершён или истекло время ожидания. Повторите вход.".into());
        }
        Ok(true)
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Action {
    Status,
    Start,
    Stop,
    Reset,
    Configure {
        url: String,
        key: String,
        models: Vec<String>,
    },
    Login {
        provider: String,
    },
    Panel,
    AddProvider {
        name: String,
        url: String,
        key: String,
        models: Vec<String>,
    },
    Poll,
    Cancel,
}

fn upstream(url: String, key: String, models: Vec<String>, saved: &Value) -> Result<Value> {
    let url = url.trim().trim_end_matches('/');
    providers::endpoint(url)?;
    let key = if key.is_empty() && saved["url"] == url {
        saved["key"].as_str().unwrap_or_default()
    } else {
        key.trim()
    };
    if key.is_empty() || key.len() > 8192 || key.chars().any(char::is_control) {
        return Err("Укажите API-ключ для этого адреса".into());
    }
    if models.is_empty()
        || models.len() > 256
        || models
            .iter()
            .any(|id| id.trim().is_empty() || id.len() > 256 || id.chars().any(char::is_control))
    {
        return Err("Укажите от 1 до 256 ID моделей".into());
    }
    Ok(json!({"url":url,"key":key,"models":models}))
}

fn append_provider(bytes: &[u8], name: &str, saved: &Value) -> Result<(String, Vec<u8>)> {
    if name.is_empty()
        || name.len() > 100
        || name.chars().any(char::is_control)
        || name.eq_ignore_ascii_case("axiom-upstream")
    {
        return Err("Укажите другое название провайдера".into());
    }
    let panel: Value =
        serde_yaml_ng::from_slice(bytes).map_err(|_| "Проверьте конфигурацию CLIProxyAPI")?;
    let mut entries = match panel["api-keys"]["openai-compatibility"].clone() {
        Value::Array(entries) => entries,
        Value::Null
            if panel.is_object()
                && (panel["api-keys"].is_object() || panel["api-keys"].is_null()) =>
        {
            Vec::new()
        }
        _ => return Err("Проверьте раздел OpenAI в панели".into()),
    };
    if entries.iter().any(|entry| {
        entry["name"]
            .as_str()
            .is_some_and(|s| s.trim().eq_ignore_ascii_case(name))
    }) {
        return Err("Такой провайдер уже есть. Измените его в панели управления.".into());
    }
    let models: Vec<_> = saved["models"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| json!({"name":m}))
        .collect();
    entries.push(json!({"name":name, "base-url":saved["url"],"keys":[{"api-key":saved["key"]}],"models":models}));
    Ok((
        format!(
            "\"{}\"",
            Sha256::digest(bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        ),
        serde_json::to_vec(&entries).map_err(err)?,
    ))
}

#[tauri::command]
pub async fn proxy_control(
    app: AppHandle,
    proxy: State<'_, Proxy>,
    action: Action,
) -> Result<Value> {
    let dir = pi::data_dir(&app)?.join("cliproxy");
    for path in [
        &dir,
        &dir.join("auth"),
        &dir.join("upstream.json"),
        &dir.join("config.yaml"),
    ] {
        if path
            .symlink_metadata()
            .is_ok_and(|m| crate::sessions::linked(&m))
        {
            return Err("Данные CLIProxyAPI не должны быть ссылками".into());
        }
    }
    let file = dir.join("upstream.json");
    let lifecycle = proxy.lifecycle.lock().await;
    let mut api = {
        let mut slot = proxy.active.lock().await;
        if slot.as_mut().is_some_and(|s| !s.alive()) {
            *slot = None;
        }
        slot.as_ref().map(|s| s.api.clone())
    };
    match action {
        Action::Status => (),
        Action::Start => {
            if api.is_none() {
                fs::create_dir_all(&dir).map_err(err)?;
                let saved = Value::Object(providers::read_object(&file)?);
                let server = Server::start(&app, &dir, &saved, &binary()?).await?;
                if file.exists() {
                    fs::remove_file(&file).map_err(err)?;
                }
                api = Some(server.api.clone());
                *proxy.active.lock().await = Some(server);
            }
        }
        Action::Configure { url, key, models } => {
            if api.is_some() {
                return Err("Сначала остановите CLIProxyAPI".into());
            }
            let folder = dir.clone();
            tokio::task::spawn_blocking(move || {
                let saved = upstream(url, key, models, &quick_setup(&folder)?)?;
                fs::create_dir_all(&folder).map_err(err)?;
                providers::write_object(&file, saved.as_object().unwrap())
            })
            .await
            .map_err(err)??;
        }
        Action::Stop | Action::Reset => {
            proxy.stop_active().await;
            api = None;
            if matches!(action, Action::Reset) && dir.exists() {
                let folder = dir.clone();
                tokio::task::spawn_blocking(move || fs::remove_dir_all(folder))
                    .await
                    .map_err(err)?
                    .map_err(err)?;
            }
        }
        other => {
            let api = api.ok_or("Сначала запустите CLIProxyAPI")?;
            // A slow OAuth request must not hold up the route for a new worker or Stop.
            drop(lifecycle);
            return match other {
                Action::Login { provider } => api.login(&provider).await,
                Action::Panel => api.panel().await,
                Action::Poll => Ok(json!(api.poll().await?)),
                Action::Cancel => {
                    api.cancel().await;
                    Ok(Value::Null)
                }
                Action::AddProvider {
                    name,
                    url,
                    key,
                    models,
                } => {
                    let saved = upstream(url, key, models, &Value::Null)?;
                    api.add_provider(&dir, name.trim(), &saved).await?;
                    Ok(Value::Null)
                }
                _ => unreachable!(),
            };
        }
    }
    drop(lifecycle);
    let mut result = json!({"running":api.is_some(), "configured":dir.exists()});
    if let Some(api) = api {
        result["port"] = json!(api.port);
        // One catalog request per refresh, including startup. Keep Stop accessible on failure.
        match api.models().await {
            Ok(ids) => result["available"] = json!(ids),
            Err(error) => result["warning"] = json!(error),
        }
    } else {
        let saved = tokio::task::spawn_blocking(move || quick_setup(&dir))
            .await
            .map_err(err)??;
        result["url"] = saved["url"].clone();
        result["models"] = saved["models"].clone();
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn starting_proxy_does_not_block_chat_startup() {
        let proxy = Proxy::default();
        let _starting = proxy.lifecycle.lock().await;
        let route = timeout(Duration::from_secs(1), proxy.route())
            .await
            .unwrap();
        assert_eq!(route, None);
    }

    #[test]
    fn never_reuse_a_key_for_a_different_endpoint() {
        let models = vec!["local-model".to_owned()];
        let update = |url: &str, key: &str, prev: &Value| {
            upstream(url.into(), key.into(), models.clone(), prev)
        };
        let url = "https://example.test/v1";
        let saved = update(url, "saved-key", &Value::Null).unwrap();
        assert_eq!(update(url, "", &saved).unwrap(), saved);
        assert!(update("https://other.test/v1", "", &saved).is_err());
        assert!(update("http://example.test/v1", "new", &saved).is_err());
        assert!(update("https://secret@example.test/v1", "new", &saved).is_err());
        assert!(upstream(url.into(), "secret".into(), vec![], &saved).is_err());
    }

    #[test]
    fn panel_settings_survive_but_process_secrets_do_not() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        fs::write(path.join("config.yaml"), "server: {host: 0.0.0.0, port: 99}\nmanagement: {allow-remote: true, secret-key: old}\naccess: {api-keys: [old]}\noauth: {auth-dir: /outside, model-alias: {codex: []}}\nrouting: {strategy: fill-first}\napi-keys: {openai-compatibility: [{name: other}, {name: axiom-upstream, base-url: https://example.test, keys: [{api-key: original}], models: [{name: test}]}]}\n").unwrap();
        let saved = quick_setup(path).unwrap();
        assert_eq!(saved["key"], "original");
        assert_eq!(saved["models"], json!(["test"]));
        let mut cfg = config(path, 4000, "worker", "admin", &saved).unwrap();
        merge_panel(&mut cfg, &panel_config(path).unwrap()).unwrap();
        assert_eq!(cfg["server"]["host"], "127.0.0.1");
        assert_eq!(cfg["management"]["allow-remote"], false);
        assert_eq!(cfg["management"]["secret-key"], "admin");
        assert_eq!(cfg["access"]["api-keys"], json!(["worker"]));
        assert_eq!(cfg["oauth"]["auth-dir"], json!(path.join("auth")));
        assert_eq!(cfg["routing"]["strategy"], "fill-first");
        assert_eq!(
            cfg["api-keys"]["openai-compatibility"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn hot_add_keeps_existing_entries_and_rejects_duplicate_or_malformed_lists() {
        let cfg = b"api-keys: {openai-compatibility: [{name: one, prefix: custom}]}";
        let input = upstream(
            "https://example.test/v1".into(),
            "key".into(),
            vec!["m".into()],
            &Value::Null,
        )
        .unwrap();
        let (etag, data) = append_provider(cfg, "two", &input).unwrap();
        let entries: Value = serde_json::from_slice(&data).unwrap();
        assert_eq!(
            etag,
            "\"a6e2557396a0a09377e604328ce0bd5647dd9b316d85d9ef1dfd48be00f65df3\""
        );
        assert_eq!(entries[0]["prefix"], "custom");
        assert_eq!(entries[1]["models"][0]["name"], "m");
        assert!(append_provider(cfg, "ONE", &input).is_err());
        assert!(
            append_provider(b"api-keys: {openai-compatibility: broken}", "one", &input).is_err()
        );
    }

    #[test]
    fn loopback_only_and_separate_access_and_management_keys() {
        let dir = Path::new("temporary");
        let cfg = config(dir, 4000, "worker", "admin", &Value::Null).unwrap();
        assert_eq!(cfg["server"]["host"], "127.0.0.1");
        assert_eq!(cfg["server"]["discovery"]["enabled"], false);
        assert_eq!(cfg["management"]["allow-remote"], false);
        assert_eq!(cfg["management"]["secret-key"], "admin");
        assert_eq!(cfg["access"]["api-keys"], json!(["worker"]));
        assert_eq!(cfg["oauth"]["auth-dir"], json!(dir.join("auth")));
    }
}
