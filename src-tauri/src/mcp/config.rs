//! Pi owns the protocol. Here we only edit a single entry in the selected user-level mcp.json.
use super::Result;
use crate::providers::{read_object, write_object, Lock};
use reqwest::Url;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::Path};

type Object = Map<String, Value>;
const INVALID: &str = "Проверьте раздел mcpServers в mcp.json. Файл не изменён.";
const STALE: &str = "Список MCP изменён извне. Обновите список и повторите действие.";

pub(super) fn load(dir: &Path) -> Result<Object> {
    let data = read_object(&dir.join("mcp.json"))?;
    if data.get("mcpServers").is_some_and(|s| !s.is_object()) {
        return Err(INVALID.into());
    }
    Ok(data)
}

fn revision(data: &Object) -> String {
    Sha256::digest(serde_json::to_vec(data).expect("JSON value"))
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn exposure(mode: &str) -> bool {
    matches!(
        mode,
        "codemode" | "deferred" | "direct" | "hidden" | "codemode-deferred"
    )
}

fn name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && !matches!(name, "__proto__" | "constructor" | "prototype")
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

fn endpoint(value: &str) -> Option<Url> {
    let url = Url::parse(value).ok()?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    let secure = url.scheme() == "https" || (url.scheme() == "http" && local);
    (secure
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

fn literal(value: &str) -> bool {
    !value.contains(char::is_control)
        && !value.contains(['|', '&', ';', '>', '<', '`', '"', '%', '!', '^'])
}

fn validate(entry: &Value) -> Result<()> {
    let obj = entry
        .as_object()
        .ok_or("Ожидается объект настроек сервера.")?;
    if obj.contains_key("auth") || obj.contains_key("oauth") {
        return Err(
            "Привязку ключа провайдера и параметры OAuth настраивайте в Pi, а не через импорт."
                .into(),
        );
    }
    let local = obj.contains_key("command");
    let kind = obj.get("type").map(|v| v.as_str().unwrap_or(""));
    if local == obj.contains_key("url")
        || obj.keys().any(|key| !match key.as_str() {
            "command" | "args" | "env" | "cwd" => local,
            "url" | "headers" => !local,
            "enabled" | "exposure" | "toolExposure" | "description" | "timeout" | "protocol"
            | "type" => true,
            _ => false,
        })
    {
        return Err("Укажите один сервер: command и args для stdio или url для HTTP. Уберите неподдерживаемые поля.".into());
    }
    if local {
        let cmd = entry["command"].as_str().unwrap_or("");
        let exe = cmd.rsplit(['/', '\\']).next().unwrap_or("");
        if !matches!(kind, None | Some("stdio"))
            || cmd.trim().is_empty()
            || cmd != cmd.trim()
            || !literal(cmd)
            || (cmd.contains(char::is_whitespace) && !Path::new(cmd).is_absolute())
            || matches!(
                exe.to_ascii_lowercase().split('.').next(),
                Some("cmd" | "powershell" | "pwsh" | "bash" | "sh" | "zsh")
            )
        {
            return Err("В command нужна программа без оболочки, например npx. Аргументы передаются отдельно.".into());
        }
        if obj.get("args").is_some_and(|args| {
            !args
                .as_array()
                .is_some_and(|a| a.iter().all(|v| v.as_str().is_some_and(literal)))
        }) || obj.get("cwd").is_some_and(|v| {
            !v.as_str()
                .is_some_and(|s| !s.is_empty() && !s.contains(char::is_control))
        }) {
            return Err("Проверьте cwd и args: нужен массив строк без команд оболочки.".into());
        }
    } else if !matches!(kind, None | Some("http" | "streamable-http"))
        || entry["url"].as_str().and_then(endpoint).is_none()
    {
        return Err(
            "Нужен адрес Streamable HTTP по HTTPS без логина и пароля. HTTP разрешён на localhost."
                .into(),
        );
    }
    for key in ["headers", "env"] {
        if let Some(fields) = obj.get(key) {
            let fields = fields
                .as_object()
                .ok_or("env и headers должны быть объектами.")?;
            for (name, value) in fields {
                if name.is_empty()
                    || name.contains(['=', '\n', '\r', '\0'])
                    || !value.as_str().is_some_and(|s| {
                        !s.trim_start().starts_with('!') && !s.contains(char::is_control)
                    })
                {
                    return Err("В env и headers допустимы только строки без !команд. Для секретов используйте ${ИМЯ_ПЕРЕМЕННОЙ}.".into());
                }
            }
        }
    }
    if obj.get("enabled").is_some_and(|v| !v.is_boolean())
        || obj
            .get("exposure")
            .is_some_and(|v| !v.as_str().is_some_and(exposure))
        || obj.get("toolExposure").is_some_and(|v| {
            !v.as_object()
                .is_some_and(|m| m.values().all(|mode| mode.as_str().is_some_and(exposure)))
        })
        || obj.get("description").is_some_and(|v| !v.is_string())
        || obj
            .get("timeout")
            .is_some_and(|v| !v.as_f64().is_some_and(|t| t > 0.))
        || obj
            .get("protocol")
            .is_some_and(|v| !matches!(v.as_str(), Some("auto" | "2026-07-28")))
    {
        return Err("Проверьте доступ инструментов и параметры MCP-сервера.".into());
    }
    Ok(())
}

// A server can contain secrets in its arguments, environment, URL, headers or description.
// Never return the stored config to the WebView, including when browsing another profile.
fn summary(name: &str, server: &Value) -> Value {
    let command = server["command"]
        .as_str()
        .and_then(|v| v.rsplit(['/', '\\']).next());
    let origin = server["url"]
        .as_str()
        .and_then(endpoint)
        .map(|v| v.origin().ascii_serialization());
    let graph = command.is_some_and(|c| {
        matches!(
            c.to_ascii_lowercase().as_str(),
            "codegraph" | "codegraph.cmd" | "codegraph.exe"
        )
    }) && server["args"]
        .as_array()
        .is_some_and(|a| a.first().is_some_and(|s| s == "serve") && a.iter().any(|s| s == "--mcp"));
    let mode = server["exposure"]
        .as_str()
        .filter(|s| exposure(s) && *s != "codemode-deferred")
        .unwrap_or("codemode");
    json!({
        "name": name,
        "target": origin.as_deref().or(command).unwrap_or("—"),
        "local": command.is_some(), "graph": graph,
        "enabled": server["enabled"] != false, "exposure": mode
    })
}

pub(super) fn snapshot(data: &Object) -> Value {
    let servers: Vec<_> = data
        .get("mcpServers")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .map(|(name, server)| summary(name, server))
        .collect();
    json!({"revision":revision(data), "servers":servers})
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Change {
    Add { name: String, config: Value },
    Preset { name: String },
    Import { name: String, from: String },
    Enable { name: String, enabled: bool },
    Exposure { name: String, mode: String },
    Remove { name: String },
}

fn insert(servers: &mut Object, name: String, config: Value) -> Result<()> {
    if !name_ok(&name) {
        return Err("Имя: до 100 символов, латинские буквы, цифры, дефис и подчёркивание.".into());
    }
    let ns = name.replace('-', "_");
    if servers.keys().any(|n| n.replace('-', "_") == ns) {
        return Err(
            "Такое имя MCP уже занято. Дефис и подчёркивание считаются одинаковыми.".into(),
        );
    }
    validate(&config)?;
    servers.insert(name, config);
    Ok(())
}

pub(super) fn apply(
    dir: &Path,
    expected: &str,
    change: Change,
    import_dir: Option<&Path>,
) -> Result<()> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let path = dir.join("mcp.json");
    if path.is_symlink() {
        return Err("Не заменяем символическую ссылку mcp.json.".into());
    }
    let _guard = Lock::acquire(dir.join("mcp.json.lock"))?;
    let mut data = load(dir)?;
    if revision(&data) != expected {
        return Err(STALE.into());
    }
    let servers = data
        .entry("mcpServers")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or(INVALID)?;
    match change {
        Change::Add { name, config } => insert(servers, name, config)?,
        Change::Preset { name } => {
            let config = super::preset(&name)
                .ok_or("Программа не найдена в PATH. Перезапустите Axiom2 после установки.")?;
            insert(servers, name, config)?;
        }
        Change::Import { name, from } => {
            let source = load(import_dir.ok_or("Импорт доступен только в профиле Axiom2.")?)?;
            if revision(&source) != from {
                return Err(STALE.into());
            }
            let config = source
                .get("mcpServers")
                .and_then(|s| s.get(&name))
                .ok_or(STALE)?
                .clone();
            insert(servers, name, config)?;
        }
        Change::Enable { name, enabled } => {
            let entry = servers
                .get_mut(&name)
                .filter(|v| v.is_object())
                .ok_or(STALE)?;
            if enabled {
                validate(entry)?;
            }
            entry["enabled"] = json!(enabled);
        }
        Change::Exposure { name, mode } => {
            if !exposure(&mode) {
                return Err("Неизвестный режим MCP.".into());
            }
            servers
                .get_mut(&name)
                .filter(|v| v.is_object())
                .ok_or(STALE)?["exposure"] = json!(mode);
        }
        Change::Remove { name } => {
            servers.shift_remove(&name).ok_or(STALE)?;
        }
    }
    if revision(&load(dir)?) != expected {
        return Err(STALE.into());
    }
    write_object(&path, &data)
}
