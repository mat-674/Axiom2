//! The UI is the same executable, extracted to NSIS's private temporary directory.
//! No Pi engine, profile access or installer commands in the regular desktop window.
use semver::Version;
use serde::Serialize;
use std::{
    env, fs, io,
    os::windows::{ffi::OsStrExt, fs::MetadataExt},
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
    time::Duration,
};
use tauri::{utils::config::AppDirectoriesOverride, Manager, State};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{CloseHandle, ERROR_CANCELLED, WAIT_OBJECT_0},
        Storage::FileSystem::{GetDiskFreeSpaceExW, FILE_ATTRIBUTE_REPARSE_POINT},
        System::Threading::{GetExitCodeProcess, WaitForSingleObject, INFINITE},
        UI::Shell::{
            ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
        },
    },
};
use winreg::{enums::*, RegKey};

const KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Axiom2";
const VERSION: &str = env!("CARGO_PKG_VERSION");
const CHANGED: &str = "Установка изменилась. Обновите сведения и попробуйте ещё раз.";
const BUSY: &str = "Другая установка уже выполняется.";

pub struct Installer {
    package: PathBuf,
    size_mb: u64,
    // While held, do not allow a second operation or closing the wizard.
    installed: Mutex<Option<PathBuf>>,
}

impl Installer {
    pub fn from_args() -> Option<Self> {
        let mut args = env::args_os().skip(1);
        if args.next()? != "--setup" || env::current_exe().ok()?.file_name()? != "Axiom2-wizard.exe"
        {
            return None;
        }
        let package = PathBuf::from(args.next()?);
        let kb = args.next()?.to_str()?.parse::<u64>().ok()?;
        (package.is_absolute()
            && package.is_file()
            && package.extension()?.eq_ignore_ascii_case("exe"))
        .then(|| Self {
            package,
            size_mb: kb.div_ceil(1024),
            installed: Mutex::new(None),
        })
    }

    pub fn run(self, mut context: tauri::Context<tauri::Wry>) {
        let config = context.config_mut();
        let window = &mut config.app.windows[0];
        window.label = "wizard".into();
        window.url = tauri::WebviewUrl::App("setup.html".into());
        window.title = "Установка Axiom2".into();
        window.width = 660.;
        window.height = 544.;
        window.min_width = None;
        window.min_height = None;
        window.resizable = false;
        window.maximizable = false;
        window.decorations = false;
        window.theme = Some(tauri::Theme::Dark);
        let root = env::current_exe().unwrap().with_file_name("wizard-data");
        config.app.app_directories_override = Some(AppDirectoriesOverride::Root(root));
        tauri::Builder::default()
            .plugin(tauri_plugin_dialog::init())
            .manage(self)
            .invoke_handler(tauri::generate_handler![
                setup_info,
                setup_check,
                setup_install,
                setup_remove,
                setup_launch
            ])
            .on_window_event(|window, event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    if window.state::<Installer>().installed.try_lock().is_err() {
                        api.prevent_close();
                    }
                }
            })
            .run(context)
            .expect("Axiom2: ошибка создания мастера");
    }
}

#[derive(Serialize)]
struct Installation {
    machine: bool,
    path: String,
    version: String,
    action: &'static str,
    removable: bool,
}

fn action(version: &str) -> &'static str {
    match Version::parse(version) {
        Ok(existing) => match Version::parse(VERSION).unwrap().cmp_precedence(&existing) {
            std::cmp::Ordering::Less => "newer",
            std::cmp::Ordering::Equal => "repair",
            std::cmp::Ordering::Greater => "upgrade",
        },
        Err(_) => "unknown",
    }
}

fn installation(machine: bool) -> Result<Option<Installation>, String> {
    let hive = RegKey::predef(if machine {
        HKEY_LOCAL_MACHINE
    } else {
        HKEY_CURRENT_USER
    });
    let key = match hive.open_subkey_with_flags(KEY, KEY_READ | KEY_WOW64_64KEY) {
        Ok(key) => key,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Не удалось проверить установку: {e}")),
    };
    let value = |name| key.get_value::<String, _>(name).unwrap_or_default();
    let path = value("InstallLocation").trim_matches('"').to_owned();
    let version = value("DisplayVersion");
    let uninstall = Path::new(&path).join("uninstall.exe");
    // Never execute the registry's command line. Also recognize the original Tauri package.
    let known = value("DisplayName") == "Axiom2"
        && value("Publisher") == "axiom2"
        && value("MainBinaryName").eq_ignore_ascii_case("axiom2.exe")
        && value("UninstallString").eq_ignore_ascii_case(&format!("\"{}\"", uninstall.display()))
        && valid_path(&path)
        && (!machine || protected_path(&path));
    Ok(Some(Installation {
        machine,
        action: if known { action(&version) } else { "unknown" },
        removable: known && uninstall.is_file(),
        path,
        version,
    }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Info {
    version: &'static str,
    size_mb: u64,
    user_path: PathBuf,
    machine_path: PathBuf,
    copies: Vec<Installation>,
}

fn program_files() -> PathBuf {
    env::var_os("ProgramFiles")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"))
}

#[tauri::command]
fn setup_info(state: State<'_, Installer>) -> Result<Info, String> {
    Ok(Info {
        version: VERSION,
        size_mb: state.size_mb,
        user_path: dirs::data_local_dir()
            .ok_or("Не найдена папка LocalAppData")?
            .join("Axiom2"),
        machine_path: program_files().join("Axiom2"),
        copies: [installation(false)?, installation(true)?]
            .into_iter()
            .flatten()
            .collect(),
    })
}

fn valid_path(path: &str) -> bool {
    // /D= is the final, unquoted NSIS argument. Accept normal absolute local paths only.
    let bytes = path.as_bytes();
    bytes.len() > 3
        && bytes[0].is_ascii_alphabetic()
        && &bytes[1..3] == b":\\"
        && path.encode_utf16().count() <= 180
        && !path[3..].contains(['/', ':', '*', '?', '"', '<', '>', '|'])
        && !path.chars().any(char::is_control)
        && path[3..]
            .split('\\')
            .all(|s| !s.is_empty() && !s.ends_with(['.', ' ']))
}

fn protected_path(path: &str) -> bool {
    path.to_lowercase()
        .starts_with(&format!("{}\\", program_files().display()).to_lowercase())
}

fn wide(value: &Path) -> Vec<u16> {
    value.as_os_str().encode_wide().chain([0]).collect()
}

fn check(path: &str, machine: bool, repair: bool, size_mb: u64) -> Result<u64, String> {
    if !valid_path(path) {
        return Err(
            r"Укажите полный путь к папке (до 180 символов), например D:\Apps\Axiom2.".into(),
        );
    }
    if machine && !protected_path(path) {
        return Err(format!(
            "Для всех пользователей выберите подпапку в {}.",
            program_files().display()
        ));
    }
    if installation(!machine)?.is_some() {
        return Err("Сначала удалите копию, установленную в другом режиме.".into());
    }
    match installation(machine)? {
        Some(existing)
            if repair
                && path == existing.path
                && matches!(existing.action, "upgrade" | "repair") => {}
        None if !repair => {}
        _ => return Err(CHANGED.into()),
    }
    let target = Path::new(path);
    let mut disk = None;
    for parent in target.ancestors() {
        match fs::symlink_metadata(parent) {
            Ok(m) if !m.is_dir() || m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 => {
                return Err("Выберите обычную папку, а не файл или ссылку.".into());
            }
            Ok(_) => {
                disk.get_or_insert(parent);
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("Папка недоступна: {e}")),
        }
    }
    if !repair
        && disk == Some(target)
        && fs::read_dir(target)
            .map_err(|e| e.to_string())?
            .next()
            .is_some()
    {
        return Err(if target.join("axiom2.exe").exists() {
            "Здесь уже есть незарегистрированная копия Axiom2. Выберите другую папку."
        } else {
            "Папка не пуста. Выберите пустую папку или укажите новую."
        }
        .into());
    }
    let dir = wide(disk.ok_or("Диск не найден.")?);
    let mut available = 0;
    // SAFETY: dir is NUL-terminated, the only non-null output points to a u64.
    if unsafe {
        GetDiskFreeSpaceExW(
            dir.as_ptr(),
            &mut available,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err("Не удалось определить свободное место.".into());
    }
    let mb = available / 1_048_576;
    if mb < size_mb {
        return Err(format!(
            "Не хватает места: нужно {size_mb} МБ, свободно {mb} МБ."
        ));
    }
    Ok(mb)
}

#[tauri::command]
async fn setup_check(
    state: State<'_, Installer>,
    path: String,
    machine: bool,
    repair: bool,
) -> Result<u64, String> {
    check(&path, machine, repair, state.size_mb)
}

// Only the NSIS writer (never the WebView or the launched app) needs a UAC request.
fn execute(file: &Path, args: &str, machine: bool) -> Result<(), String> {
    let file = wide(file);
    let args = wide(Path::new(args));
    let mut info = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
        lpVerb: if machine { w!("runas") } else { w!("open") },
        lpFile: file.as_ptr(),
        lpParameters: args.as_ptr(),
        nShow: 1,
        ..Default::default()
    };
    let mut code = 1;
    // SAFETY: strings outlive the call; we own and close the returned process handle once.
    unsafe {
        if ShellExecuteExW(&mut info) == 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(ERROR_CANCELLED as i32) {
                return Err("Запрос прав администратора отменён.".into());
            }
            return Err(err.to_string());
        }
        if info.hProcess.is_null() {
            return Err("Не удалось запустить установщик.".into());
        }
        if WaitForSingleObject(info.hProcess, INFINITE) == WAIT_OBJECT_0 {
            GetExitCodeProcess(info.hProcess, &mut code);
        }
        CloseHandle(info.hProcess);
    }
    Err(match code {
        0 => return Ok(()),
        10 => "Папка занята. Выберите другую папку.",
        11 => CHANGED,
        12 => "Нельзя установить более старую версию поверх новой.",
        13 => "Закройте Axiom2 и встроенный Pi и повторите попытку.",
        14 => "Windows не предоставила установщику права администратора.",
        16 => BUSY,
        18 => "Файлы скопированы, но Windows не смогла зарегистрировать приложение.",
        19 => "Выберите обычную подпапку Program Files, без ссылок и перенаправлений.",
        20 => "Не удалось скопировать файлы или создать программу удаления.",
        21 => "Axiom2 установлен, но не удалось создать ярлык. Повторите восстановление.",
        _ => {
            return Err(format!(
                "Не удалось записать файлы. Проверьте права на папку (код {code})."
            ))
        }
    }
    .into())
}

#[tauri::command]
async fn setup_install(
    state: State<'_, Installer>,
    path: String,
    machine: bool,
    repair: bool,
    desktop: bool,
) -> Result<(), String> {
    let mut installed = state.installed.try_lock().map_err(|_| BUSY)?;
    check(&path, machine, repair, state.size_mb)?;
    let mut args = String::from("/S");
    if machine {
        args.push_str(" /AllUsers");
    }
    if repair {
        args.push_str(" /Repair");
    }
    if desktop {
        args.push_str(" /Desktop");
    }
    execute(&state.package, &format!("{args} /D={path}"), machine)?;
    let dir = PathBuf::from(path);
    if !dir.join("axiom2.exe").is_file()
        || !dir.join("pi/pi.exe").is_file()
        || !dir.join("uninstall.exe").is_file()
    {
        return Err("Файлы установки неполны. Повторите установку.".into());
    }
    *installed = Some(dir);
    Ok(())
}

#[tauri::command]
async fn setup_remove(
    state: State<'_, Installer>,
    path: String,
    machine: bool,
    version: String,
) -> Result<(), String> {
    let _guard = state.installed.try_lock().map_err(|_| BUSY)?;
    let copy = installation(machine)?.ok_or(CHANGED)?;
    if !copy.removable || copy.path != path || copy.version != version {
        return Err(CHANGED.into());
    }
    let dir = Path::new(&path);
    execute(&dir.join("uninstall.exe"), "/S", machine)?;
    // NSIS unpacks the real uninstaller to %TEMP%; its launcher can exit first.
    for _ in 0..100 {
        if installation(machine)?.is_none() && !dir.join("uninstall.exe").exists() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err("Не удалось удалить приложение. Закройте Axiom2 и повторите попытку.".into())
}

#[tauri::command]
fn setup_launch(state: State<'_, Installer>) -> Result<(), String> {
    let installed = state.installed.try_lock().map_err(|_| BUSY)?;
    let dir = installed.as_ref().ok_or(CHANGED)?;
    Command::new(dir.join("axiom2.exe"))
        .current_dir(dir)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nsis_destination_is_one_local_unquoted_argument() {
        assert!(valid_path(r"E:\Мои программы\Axiom 2"));
        for path in [
            r"C:\",
            "app",
            r"C:\Temp\..\Windows",
            r"\\share\x",
            r"C:\x:stream",
            r#"C:\x" /S"#,
            r"D:\x.\a",
            "C:\\a\nb",
        ] {
            assert!(!valid_path(path), "{path}");
        }
    }

    #[test]
    fn only_known_non_downgrades_can_be_repaired() {
        assert_eq!(action(VERSION), "repair");
        assert_eq!(action("0.0.1"), "upgrade");
        assert_eq!(action("999.0.0"), "newer");
        assert_eq!(action(""), "unknown");
    }
}
