#![cfg(target_os = "android")]

mod cliproxy;
mod link;
mod package_source;
#[path = "vm.rs"]
mod pi;
mod providers;
mod sessions;

use jni::{
    objects::{JObject, JString, JValue},
    JNIEnv,
};
use std::{path::PathBuf, sync::RwLock};
use tauri::Manager;

// Pass paths directly from the Activity. Waiting for the Java path plugin
// inside synchronous IPC can deadlock the UI thread, and Java's Os.setenv
// isn't necessarily visible to a library loaded via an Android native bridge.
#[derive(Clone)]
struct AppPaths {
    files: PathBuf,
    libraries: PathBuf,
    apk: PathBuf,
    dns: String,
}
static PATHS: RwLock<Option<AppPaths>> = RwLock::new(None);

fn app_paths() -> Result<AppPaths, String> {
    PATHS
        .read()
        .ok()
        .and_then(|p| p.clone())
        .ok_or_else(|| "Android: недоступно хранилище приложения".into())
}

#[no_mangle]
pub extern "system" fn Java_dev_axiom2_desktop_MainActivity_setAppPaths(
    mut env: JNIEnv<'_>,
    _: JObject<'_>,
    files: JString<'_>,
    libraries: JString<'_>,
    apk: JString<'_>,
    dns: JString<'_>,
) {
    let mut read = |s: &JString<'_>| env.get_string(s).ok().map(String::from);
    let (Some(files), Some(libraries), Some(apk), Some(dns)) =
        (read(&files), read(&libraries), read(&apk), read(&dns))
    else {
        return;
    };
    let paths = AppPaths {
        files: files.into(),
        libraries: libraries.into(),
        apk: apk.into(),
        dns,
    };
    if paths.files.is_absolute() && paths.libraries.is_absolute() && paths.apk.is_absolute() {
        if let Ok(mut state) = PATHS.write() {
            *state = Some(paths);
        }
    }
}

// Command::spawn waits synchronously for exec. On Android (notably ARM
// translation) this can stall. Both callers use kill_on_drop for late results.
async fn spawn_sidecar(
    mut cmd: tokio::process::Command,
) -> Result<std::io::Result<tokio::process::Child>, String> {
    tokio::time::timeout(
        std::time::Duration::from_secs(12),
        tokio::task::spawn_blocking(move || cmd.spawn()),
    )
    .await
    .map_err(|_| "Android не запустил процесс за 12 секунд. Повторите запуск.")?
    .map_err(|e| e.to_string())
}

// Keep the app's process group out of Android's cached-app freezer while
// the browser uses the child listener. No credentials cross this boundary.
struct ProxyService {
    handle: tauri::wry::JniHandle,
    pid: i32,
}

impl ProxyService {
    fn set(env: &mut JNIEnv<'_>, activity: &JObject<'_>, pid: i32, running: bool) -> bool {
        let result = env
            .call_method(
                activity,
                "setProxyService",
                "(IZ)Z",
                &[JValue::Int(pid), JValue::Bool(running.into())],
            )
            .and_then(|v| v.z());
        if result.is_err() {
            let _ = env.exception_clear();
        }
        result.unwrap_or(false)
    }

    async fn start(app: &tauri::AppHandle, pid: u32) -> Result<Self, String> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.get_webview_window("main")
            .ok_or("Откройте Axiom2 для запуска CLIProxyAPI")?
            .with_webview(move |view| {
                let handle = view.jni_handle();
                handle.exec(move |env, activity, _| {
                    let pid = pid as i32;
                    let started = Self::set(env, activity, pid, true);
                    // A late start after a timeout must release the service too.
                    let _ = tx.send(started.then(|| Self { handle, pid }));
                });
            })
            .map_err(|e| e.to_string())?;
        tokio::time::timeout(std::time::Duration::from_secs(5), rx)
            .await
            .ok()
            .and_then(Result::ok)
            .flatten()
            .ok_or_else(|| {
                "Android не запустил службу CLIProxyAPI. Повторите запуск в открытом Axiom2.".into()
            })
    }
}

impl Drop for ProxyService {
    fn drop(&mut self) {
        let pid = self.pid;
        self.handle.exec(move |env, activity, _| {
            Self::set(env, activity, pid, false);
        });
    }
}

#[tauri::command]
async fn open_web_link(webview: tauri::Webview, url: tauri::Url) -> Result<(), String> {
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
        return Err("Разрешены только веб-ссылки".into());
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    webview
        .with_webview(move |w| {
            w.jni_handle().exec(move |env, activity, _| {
                let opened = env.new_string(url.as_str()).and_then(|s| {
                    env.call_method(
                        activity,
                        "openWebLink",
                        "(Ljava/lang/String;)Z",
                        &[JValue::Object(&s)],
                    )?
                    .z()
                });
                if opened.is_err() {
                    let _ = env.exception_clear();
                }
                let _ = tx.send(opened.unwrap_or(false));
            });
        })
        .map_err(|e| e.to_string())?;
    if matches!(
        tokio::time::timeout(std::time::Duration::from_secs(5), rx).await,
        Ok(Ok(true))
    ) {
        Ok(())
    } else {
        Err("Не удалось открыть ссылку в браузере".into())
    }
}

#[tauri::mobile_entry_point]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(link::Link::default())
        .manage(cliproxy::Proxy::default())
        .manage(pi::Engine::default())
        .on_page_load(|view, load| {
            // Old IPC channels no longer have an owner after a WebView reload.
            // Keep the VM and its disk, but release guests belonging to the old page.
            if matches!(load.event(), tauri::webview::PageLoadEvent::Started) {
                pi::terminal_close_all(view.state());
                pi::stop_all_pi(view.state());
            }
        })
        .invoke_handler(tauri::generate_handler![
            open_web_link,
            cliproxy::proxy_control,
            link::start_link,
            link::link_command,
            link::import_project,
            link::dismiss_copy,
            pi::runtimes,
            pi::vm_start,
            pi::vm_stop,
            pi::vm_remove,
            pi::vm_projects,
            pi::packages,
            package_source::parse_package,
            pi::change_package,
            pi::start_pi,
            pi::send_pi,
            pi::stop_pi,
            pi::stop_all_pi,
            pi::delete_session,
            pi::terminal_config,
            pi::terminal_shells,
            pi::terminal_open,
            pi::terminal_write,
            pi::terminal_read,
            pi::terminal_resize,
            pi::terminal_close,
            pi::terminal_close_all,
            sessions::list_sessions,
            providers::providers,
            providers::discover,
            providers::save_provider,
            providers::delete_provider
        ])
        .build(tauri::generate_context!())
        .expect("Axiom2 Android")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                tauri::async_runtime::block_on(app.state::<cliproxy::Proxy>().stop());
            }
        });
}
