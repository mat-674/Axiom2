#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_update;
mod mcp;
mod package_source;
mod pi;
mod providers;
mod runtime;
mod sessions;
#[cfg(windows)]
mod setup;
mod terminal;

use tauri::Manager;

fn main() {
    let context = tauri::generate_context!();
    #[cfg(windows)]
    if let Some(installer) = setup::Installer::from_args() {
        return installer.run(context);
    }
    // A launcher (e.g. Git Bash) may set the inheritable "ignore Ctrl+C" flag.
    // Clear it before starting any shells, or ConPTY children won't receive SIGINT.
    #[cfg(windows)]
    // SAFETY: a null callback with FALSE only resets the process flag, no borrowed data.
    unsafe {
        windows_sys::Win32::System::Console::SetConsoleCtrlHandler(None, 0);
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(pi::Engine::default())
        .manage(terminal::Terminals::default())
        .on_page_load(|view, load| {
            if matches!(load.event(), tauri::webview::PageLoadEvent::Started) {
                view.state::<terminal::Terminals>().close_all();
            }
        })
        .invoke_handler(tauri::generate_handler![
            terminal::terminal_shells,
            terminal::terminal_open,
            terminal::terminal_read,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_close,
            terminal::terminal_close_all,
            terminal::terminal_config,
            pi::runtimes,
            app_update::app_update_source,
            app_update::check_app_update,
            app_update::install_app_update,
            runtime::check_pi_update,
            runtime::install_pi_update,
            runtime::rollback_pi,
            pi::start_pi,
            pi::stop_pi,
            pi::send_pi,
            pi::packages,
            package_source::parse_package,
            pi::change_package,
            mcp::mcp_servers,
            mcp::change_mcp,
            mcp::check_mcp,
            mcp::index_project,
            sessions::list_sessions,
            pi::delete_session,
            providers::providers,
            providers::discover,
            providers::save_provider,
            providers::delete_provider
        ])
        .build(context)
        .expect("Axiom2: ошибка создания окна")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<terminal::Terminals>().close_all();
                tauri::async_runtime::block_on(app.state::<pi::Engine>().stop());
            }
        });
}
