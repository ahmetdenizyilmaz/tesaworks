//! One of two isolated computers on this PC: the real connection, encryption
//! and panel list over the loopback address. Own identity, settings and
//! profile. Its panels are entries in a list; a terminal runs `sort`, which
//! only reads what it gets.
use std::path::PathBuf;
use tauri::{AppHandle, Manager};
use tesaworks_lib::{computer::desk, hibernation, lan, panelbus::{self, PanelBus}, pty::{self, manager::PtyManager}, stream::manager::StreamJsonManager, workspace_windows};

#[tauri::command]
fn fixture_exit(app: AppHandle) { app.exit(0); }

#[tauri::command]
fn fixture_terminal(id: String, app: AppHandle) -> Result<(), String> {
    let program = portable_pty::CommandBuilder::new("C:/Windows/System32/sort.exe");
    tesaworks_lib::pty::manager::spawn_prepared(id, program, 100, 30, &app, &app.state::<PtyManager>(), false)
}

/// As the agent of `from` would do it.
#[tauri::command]
async fn fixture_send(from: String, to: String, message: String, app: AppHandle) -> Result<serde_json::Value, String> {
    panelbus::tools::call(&app, &from, "send_to_panel", serde_json::json!({ "panel": to, "message": message })).await
}

fn main() {
    let mut args = std::env::args();
    let folder = PathBuf::from(args.nth(1).expect("fixture folder"));
    let name = args.next().expect("computer name");
    let port = args.next().expect("port").parse().unwrap();
    std::fs::create_dir_all(&folder).unwrap();
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = format!("com.tesaworks.lan-validation-{name}");
    let window = &mut context.config_mut().app.windows[0];
    window.url = tauri::WebviewUrl::External("http://localhost:1420/tools/lan-pair-fixture.html".parse().unwrap());
    window.title = format!("TesaWorks LAN validation {name} (synthetic)");
    (window.width, window.height, window.x, window.y) = (1000.0, 700.0, Some(-6000.0), Some(-6000.0));
    (window.visible, window.focus, window.skip_taskbar, window.maximized, window.center, window.create) = (true, false, true, false, false, false);
    tauri::Builder::default()
        .manage(lan::LanManager::isolated(&folder, &name, port).unwrap())
        .manage(lan::terminal::TerminalRequests::default())
        .manage(PanelBus::new(Some(1), String::new()))
        .manage(desk::Desk::load(folder.join("computer-control.json")))
        .manage(PtyManager::new()).manage(StreamJsonManager::new()).manage(hibernation::HibernationState::default())
        .invoke_handler(tesaworks_lib::main_view_commands(tauri::generate_handler![
            panelbus::panel_registry_sync, lan::lan_status, lan::lan_set_sharing, lan::lan_set_name, lan::lan_identify, lan::lan_request_pair,
            lan::lan_respond_pair_request, lan::lan_connect, lan::lan_disconnect, lan::lan_forget, lan::lan_read_panel, fixture_exit,
            fixture_terminal, fixture_send, pty::manager::pty_write, pty::manager::pty_kill, pty::manager::pty_get_buffer
        ]))
        .setup(|app| {
            workspace_windows::create_main(app.handle())?;
            app.state::<lan::LanManager>().initialize(app.handle().clone());
            let handle = app.handle().clone();
            std::thread::spawn(move || { std::thread::sleep(std::time::Duration::from_secs(300)); handle.exit(0); });
            Ok(())
        })
        .run(context).expect("LAN validation");
}
