use reqwest::{redirect::Policy, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    collections::HashSet,
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::Duration,
};
use tempfile::NamedTempFile;
use uuid::Uuid;

use crate::pi::Profile;
use tauri::AppHandle;

type Result<T> = std::result::Result<T, String>;
type Object = Map<String, Value>;

#[derive(Clone, Copy, PartialEq, Deserialize, Serialize)]
pub enum Api {
    #[serde(rename = "openai-completions")]
    Chat,
    #[serde(rename = "openai-responses")]
    Responses,
    #[serde(rename = "anthropic-messages")]
    Anthropic,
    #[serde(rename = "google-generative-ai")]
    Gemini,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Model {
    id: String,
    name: String,
    context_window: u32,
    max_tokens: u32,
    reasoning: bool,
    input: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    thinking_level_map: Option<std::collections::BTreeMap<String, Option<String>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cost: Option<Object>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    input_limits: Option<Object>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    prompt_cache: Option<Object>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    compat: Option<ThinkingCompat>,
}

// Do not round-trip arbitrary transport settings through the editor.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ThinkingCompat {
    #[serde(skip_serializing_if = "Option::is_none")]
    force_adaptive_thinking: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking_format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    supports_reasoning_effort: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    requires_reasoning_content_on_assistant_messages: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking_token_budget_field: Option<String>,
}

const LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

impl Model {
    fn validate_levels(&mut self) -> Result<()> {
        let Some(map) = &mut self.thinking_level_map else {
            return Ok(());
        };
        for (key, value) in map.iter_mut() {
            if !LEVELS.contains(&key.as_str()) {
                return Err(format!("Неизвестный уровень Pi: {key}"));
            }
            if let Some(value) = value {
                *value = value.trim().to_owned();
                if value.is_empty()
                    || value.chars().count() > 64
                    || value.contains(char::is_control)
                {
                    return Err(format!(
                        "Проверьте значение reasoning для {} · {key}",
                        self.id
                    ));
                }
            }
        }
        // Missing keys inherit Pi's default. Only xhigh and max are opt-in.
        if self.reasoning
            && !LEVELS.iter().any(|&level| match map.get(level) {
                Some(value) => value.is_some(),
                None => !matches!(level, "xhigh" | "max"),
            })
        {
            return Err(format!(
                "Включите хотя бы один уровень reasoning для {}",
                self.id
            ));
        }
        Ok(())
    }
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    #[serde(default)]
    id: Option<String>,
    name: String,
    api: Api,
    base_url: String,
    models: Vec<Model>,
    #[serde(default, skip_deserializing)]
    has_key: bool,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Credential {
    key: Option<String>,
    #[serde(default)]
    clear: bool,
}

fn owned(id: &str) -> bool {
    id.strip_prefix("axiom-")
        .is_some_and(|s| s.len() == 36 && Uuid::parse_str(s).is_ok())
}

pub(crate) fn endpoint(text: &str) -> Result<Url> {
    let url = Url::parse(text.trim()).map_err(|_| "Укажите полный Base URL с протоколом")?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || (local && url.scheme() == "http"))
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "Нужен HTTPS без логина, параметров и #. HTTP разрешён только на localhost.".into(),
        );
    }
    Ok(url)
}

pub fn read_object(path: &Path) -> Result<Object> {
    match fs::read(path) {
        Ok(data) => {
            serde_json::from_slice::<Object>(data.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&data))
                .map_err(|_| format!("Некорректный JSON: {}. Файл не изменён.", path.display()))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Object::new()),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

pub(crate) fn write_object(path: &Path, data: &Object) -> Result<()> {
    let io = |e: std::io::Error| format!("Ошибка записи {}: {e}", path.display());
    let mut tmp = NamedTempFile::new_in(path.parent().unwrap()).map_err(io)?;
    serde_json::to_writer_pretty(&mut tmp, data).map_err(|e| e.to_string())?;
    tmp.write_all(b"\n").map_err(io)?;
    tmp.as_file().sync_all().map_err(io)?;
    tmp.persist(path).map_err(|e| io(e.error))?;
    Ok(())
}

// The directory lock is also understood by Pi's proper-lockfile auth backend.
pub(crate) struct Lock(PathBuf);
impl Lock {
    pub(crate) fn acquire(path: PathBuf) -> Result<Self> {
        fs::create_dir(&path)
            .map_err(|_| "Хранилище Pi занято или недоступно. Повторите сохранение.")?;
        Ok(Self(path))
    }
}
impl Drop for Lock {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}

fn change(dir: &Path, update: impl FnOnce(&mut Object, &mut Object) -> Result<()>) -> Result<()> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let models = dir.join("models.json");
    let auth = dir.join("auth.json");
    for path in [&models, &auth] {
        if path.is_symlink() {
            return Err(format!(
                "Не заменяем символическую ссылку {}",
                path.display()
            ));
        }
    }
    let _guard = Lock::acquire(dir.join("auth.json.lock"))?;
    let before = read_object(&models)?;
    let old_auth = read_object(&auth)?;
    let mut next = before.clone();
    let mut keys = old_auth.clone();
    let routes = next
        .entry("providers")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or("Некорректный раздел providers")?;
    update(routes, &mut keys)?;
    if read_object(&models)? != before || read_object(&auth)? != old_auth {
        return Err("Профиль изменён извне. Откройте настройки заново.".into());
    }
    if keys != old_auth {
        write_object(&auth, &keys)?;
    }
    if let Err(e) = write_object(&models, &next) {
        if keys != old_auth {
            write_object(&auth, &old_auth)?;
        }
        return Err(e);
    }
    Ok(())
}

fn load(dir: &Path) -> Result<Vec<Provider>> {
    let keys = read_object(&dir.join("auth.json"))?;
    let data = read_object(&dir.join("models.json"))?;
    let mut list = Vec::new();
    if let Some(routes) = data.get("providers") {
        for (id, value) in routes.as_object().ok_or("Некорректный раздел providers")?
        {
            if !owned(id) {
                continue;
            }
            let mut item: Provider = serde_json::from_value(value.clone())
                .map_err(|_| format!("Проверьте запись {id} в models.json"))?;
            item.id = Some(id.clone());
            item.has_key = keys.contains_key(id);
            list.push(item);
        }
    }
    Ok(list)
}

// A saved credential may only be reused with its original address and protocol.
fn resolve_key(
    routes: &Object,
    keys: &Object,
    id: Option<&str>,
    base: &str,
    api: Api,
    credential: &Credential,
) -> Result<Option<String>> {
    if let Some(key) = credential
        .key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if key.starts_with('!') || key.contains('$') || key.chars().any(char::is_control) {
            return Err("Ожидается буквальный API-ключ без команд и подстановок".into());
        }
        return Ok(Some(key.to_owned()));
    }
    if credential.clear {
        return Ok(None);
    }
    let Some(id) = id else { return Ok(None) };
    if !owned(id) {
        return Err("Чужой провайдер".into());
    }
    let Some(record) = keys.get(id) else {
        return Ok(None);
    };
    let route = routes.get(id).ok_or("Провайдер уже удалён")?;
    if route["baseUrl"] != base || route["api"] != json!(api) {
        return Err(
            "Адрес или протокол изменён. Введите ключ заново или выберите «Без ключа».".into(),
        );
    }
    record["key"]
        .as_str()
        .filter(|s| !s.starts_with('!') && !s.contains('$'))
        .map(|s| Some(s.to_owned()))
        .ok_or_else(|| "Неподдерживаемый тип учётных данных Pi".into())
}

fn save(dir: &Path, mut provider: Provider, credential: Credential) -> Result<String> {
    endpoint(&provider.base_url)?;
    provider.base_url = provider.base_url.trim().trim_end_matches('/').to_owned();
    provider.name = provider.name.trim().to_owned();
    if provider.name.is_empty() || provider.models.is_empty() {
        return Err("Задайте имя и хотя бы одну модель".into());
    }
    let mut seen = HashSet::new();
    for m in &mut provider.models {
        m.id = m.id.trim().to_owned();
        if m.name.trim().is_empty() {
            m.name = m.id.clone();
        }
        if m.id.is_empty() || !seen.insert(m.id.clone()) {
            return Err("У каждой модели должен быть уникальный ID".into());
        }
        m.validate_levels()?;
        if m.max_tokens == 0 || m.context_window < m.max_tokens {
            return Err(format!("Проверьте лимиты модели {}", m.id));
        }
        if !m.input.iter().any(|s| s == "text")
            || m.input.iter().any(|s| s != "text" && s != "image")
        {
            return Err("Формат ввода должен быть text или text + image".into());
        }
    }
    let id = provider
        .id
        .clone()
        .unwrap_or_else(|| format!("axiom-{}", Uuid::new_v4()));
    change(dir, |routes, keys| {
        if !owned(&id) || (provider.id.is_some() && !routes.contains_key(&id)) {
            return Err("Неизвестный провайдер".into());
        }
        let key = resolve_key(
            routes,
            keys,
            provider.id.as_deref(),
            &provider.base_url,
            provider.api,
            &credential,
        )?;
        let mut route = json!({"name":provider.name,"baseUrl":provider.base_url,"api":provider.api,"models":provider.models});
        if let Some(key) = key {
            keys.insert(id.clone(), json!({"type":"api_key", "key":key}));
        } else {
            keys.remove(&id);
            // Pi requires a nonempty credential even for servers that ignore it.
            route["apiKey"] = json!("no-key");
        }
        routes.insert(id.clone(), route);
        Ok(())
    })?;
    Ok(id)
}

fn remove(dir: &Path, id: &str) -> Result<()> {
    change(dir, |routes, keys| {
        if !owned(id) || routes.remove(id).is_none() {
            return Err("Неизвестный провайдер".into());
        }
        keys.remove(id);
        Ok(())
    })
}

#[tauri::command]
pub async fn providers(app: AppHandle, profile: Profile) -> Result<Vec<Provider>> {
    load(&profile.dir(&app)?)
}
#[tauri::command]
pub async fn save_provider(
    app: AppHandle,
    profile: Profile,
    provider: Provider,
    credential: Credential,
) -> Result<String> {
    save(&profile.dir(&app)?, provider, credential)
}
#[tauri::command]
pub async fn delete_provider(app: AppHandle, profile: Profile, id: String) -> Result<()> {
    remove(&profile.dir(&app)?, &id)
}

#[tauri::command]
pub async fn discover(
    app: AppHandle,
    profile: Profile,
    id: Option<String>,
    base_url: String,
    api: Api,
    credential: Credential,
) -> Result<Vec<String>> {
    let base = base_url.trim().trim_end_matches('/');
    endpoint(base)?;
    let dir = profile.dir(&app)?;
    let data = read_object(&dir.join("models.json"))?;
    let keys = read_object(&dir.join("auth.json"))?;
    let empty = Object::new();
    let routes = data
        .get("providers")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let key = resolve_key(routes, &keys, id.as_deref(), base, api, &credential)?;
    listing(base, api, key).await
}

async fn listing(base: &str, api: Api, key: Option<String>) -> Result<Vec<String>> {
    let url = endpoint(&format!("{base}/models"))?;
    let client = reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|_| "Не удалось создать HTTPS-клиент")?;
    let mut request = client.get(url);
    if api == Api::Anthropic {
        request = request.header("anthropic-version", "2023-06-01");
    }
    if let Some(key) = key {
        request = match api {
            Api::Gemini => request.header("x-goog-api-key", key),
            Api::Anthropic => request.header("x-api-key", key),
            _ => request.bearer_auth(key),
        };
    }
    let mut response = request.send().await.map_err(|e| {
        if e.is_timeout() {
            "Сервер не ответил за 12 секунд"
        } else {
            "Ошибка подключения. Проверьте адрес и TLS."
        }
    })?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "HTTP {}. {}",
            status.as_u16(),
            if matches!(status.as_u16(), 401 | 403) {
                "Проверьте ключ и права доступа."
            } else {
                "Каталог недоступен. Можно добавить ID вручную."
            }
        ));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "Ошибка чтения ответа")?
    {
        if bytes.len() + chunk.len() > 4 * 1024 * 1024 {
            return Err("Каталог больше 4 МиБ".into());
        }
        bytes.extend(chunk);
    }
    let body: Value = serde_json::from_slice(&bytes)
        .map_err(|_| "Вместо JSON получен другой формат. Проверьте Base URL.")?;
    let mut models: Vec<String> = body
        .get("data")
        .or_else(|| body.get("models"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|m| {
            m.get("id")
                .or_else(|| m.get("name"))
                .and_then(Value::as_str)
                .or_else(|| m.as_str())
        })
        .map(|s| {
            if api == Api::Gemini {
                s.trim_start_matches("models/")
            } else {
                s
            }
        })
        .filter(|s| !s.is_empty() && s.len() <= 512)
        .map(str::to_owned)
        .collect();
    models.sort();
    models.dedup();
    if models.is_empty() {
        return Err("Сервер не перечислил модели. Добавьте ID вручную.".into());
    }
    Ok(models)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> Provider {
        serde_json::from_value(json!({"name":"Demo","api":"openai-responses","baseUrl":"https://demo.invalid/v1/",
            "models":[{"id":"same","name":"Demo","maxTokens":1024,"contextWindow":8192,"input":["text"],"reasoning":true}]})).unwrap()
    }
    #[test]
    fn shared_profile_roundtrip() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        fs::write(
            dir.join("models.json"),
            r#"{"providers":{"custom":{"other":1}},"extra":42}"#,
        )
        .unwrap();
        let id = save(
            dir,
            sample(),
            Credential {
                key: Some("example-token".into()),
                clear: false,
            },
        )
        .unwrap();
        let second = save(dir, sample(), Credential::default()).unwrap();
        assert_ne!(id, second);
        let mut entries = load(dir).unwrap();
        assert!(entries[0].has_key && !entries[1].has_key);
        assert!(!serde_json::to_string(&entries)
            .unwrap()
            .contains("example-token"));
        let mut first = entries.remove(0);
        first.name = "renamed".into();
        assert_eq!(save(dir, first.clone(), Credential::default()).unwrap(), id);
        first.base_url = "https://another.invalid".into();
        assert!(save(dir, first, Credential::default()).is_err());
        assert!(remove(dir, "custom").is_err());
        remove(dir, &id).unwrap();
        let disk = read_object(&dir.join("models.json")).unwrap();
        assert_eq!(disk["extra"], 42);
        assert_eq!(disk["providers"]["custom"]["other"], 1);
        assert!(!read_object(&dir.join("auth.json"))
            .unwrap()
            .contains_key(&id));
        fs::write(dir.join("models.json"), "broken").unwrap();
        assert!(remove(dir, &second).is_err());
        assert_eq!(
            fs::read_to_string(dir.join("models.json")).unwrap(),
            "broken"
        );
    }
    #[tokio::test]
    async fn catalog_protocols_and_gateway_prefix() {
        use std::{io::Read, net::TcpListener};
        for (api, auth) in [
            (Api::Chat, "authorization: bearer demo"),
            (Api::Responses, "authorization: bearer demo"),
            (Api::Anthropic, "x-api-key: demo"),
            (Api::Gemini, "x-goog-api-key: demo"),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let base = format!("http://{}/gateway/v1", listener.local_addr().unwrap());
            let server = std::thread::spawn(move || {
                let (mut client, _) = listener.accept().unwrap();
                client
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut data = Vec::new();
                let mut buf = [0; 512];
                while !data.ends_with(b"\r\n\r\n") {
                    let n = client.read(&mut buf).unwrap();
                    assert!(n > 0);
                    data.extend_from_slice(&buf[..n]);
                }
                let headers = String::from_utf8(data).unwrap().to_lowercase();
                assert!(headers.starts_with("get /gateway/v1/models http/1.1"));
                assert!(headers.contains(auth));
                if api == Api::Anthropic {
                    assert!(headers.contains("anthropic-version: 2023-06-01"));
                }
                let body = if api == Api::Gemini {
                    r#"{"models":[{"name":"models/test"}]}"#
                } else {
                    r#"{"data":[{"id":"test"},{"id":"test"}]}"#
                };
                write!(client,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",body.len()).unwrap();
            });
            let result = listing(&base, api, Some("demo".into())).await.unwrap();
            server.join().unwrap();
            assert_eq!(result, vec!["test"]);
        }
    }
    #[test]
    fn model_metadata_roundtrip_and_level_validation() {
        let tmp = tempfile::tempdir().unwrap();
        let mut p = sample();
        let mut model = json!(p.models[0]);
        model["thinkingLevelMap"] = json!({"off":null,"high":" deep ","max":"turbo"});
        model["cost"] = json!({"input":8,"output":40,"cacheRead":0.4,"cacheWrite":10});
        model["inputLimits"] = json!({"maxRequestBytes":123});
        model["compat"] = json!({"forceAdaptiveThinking":true});
        p.models[0] = serde_json::from_value(model.clone()).unwrap();
        save(tmp.path(), p, Credential::default()).unwrap();
        let mut saved = load(tmp.path()).unwrap().remove(0);
        model["thinkingLevelMap"]["high"] = json!("deep");
        assert_eq!(json!(saved.models[0]), model);
        for bad in [
            json!({"ultra":"deep"}),
            json!({"max":" "}),
            json!({"off":null,"minimal":null,"low":null,"medium":null,"high":null}),
        ] {
            saved.models[0].thinking_level_map = serde_json::from_value(bad).unwrap();
            assert!(save(tmp.path(), saved.clone(), Credential::default()).is_err());
        }
    }
    #[test]
    fn strict_urls() {
        for bad in [
            "file:///x",
            "http://api.example/",
            "https://a:b@host/v1",
            "https://x?key=1",
            "https://x/#foo",
        ] {
            assert!(endpoint(bad).is_err());
        }
        for good in [
            "http://[::1]:5432/v1",
            "https://example.org/gateway/v1",
            "http://localhost:5000",
        ] {
            assert!(endpoint(good).is_ok());
        }
    }
}
