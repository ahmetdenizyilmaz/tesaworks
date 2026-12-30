//! Isolated display crash host: a stand-in terminal program and, optionally, one
//! real Claude chat. Uses its own WebView profile and stays off the screen.
use std::path::PathBuf;
use tauri::{AppHandle, Manager};
use tesaworks_lib::{hibernation, pty::{self, manager::PtyManager}, sessions, stream::{self, manager::StreamJsonManager}, workspace_windows};

struct Folder(PathBuf);

/// The page starts terminals with this command; run the stand-in instead of Claude.
#[tauri::command]
async fn pty_spawn(id: String, cols: u16, rows: u16, app: AppHandle, folder: tauri::State<'_, Folder>, state: tauri::State<'_, PtyManager>) -> Result<(), String> {
    let mut command = portable_pty::CommandBuilder::new("node");
    command.arg(folder.0.join("program.mjs"));
    command.cwd(&folder.0);
    pty::manager::spawn_prepared(id, command, cols, rows, &app, &state, false)
}
#[tauri::command]
fn fixture_folder(folder: tauri::State<'_, Folder>) -> String { folder.0.to_string_lossy().into() }
#[tauri::command]
fn fixture_exit(app: AppHandle) {
    app.state::<PtyManager>().kill_all();
    app.state::<StreamJsonManager>().kill_all();
    app.exit(0);
}

fn main() {
    let folder = PathBuf::from(std::env::args_os().nth(1).expect("fixture folder"));
    let mut ctx = tauri::generate_context!();
    ctx.config_mut().identifier = "com.tesaworks.recovery-validation".into();
    let window = &mut ctx.config_mut().app.windows[0];
    window.url = tauri::WebviewUrl::App("tools/display-crash-fixture.html".into());
    window.create = false;
    window.visible = false;
    window.maximized = false;
    window.focus = false;
    window.skip_taskbar = true;
    window.x = Some(-20000.);
    window.y = Some(-20000.);
    window.width = 1000.;
    window.height = 640.;
    tauri::Builder::default()
        .manage(Folder(folder))
        .manage(PtyManager::new())
        .manage(StreamJsonManager::new())
        .manage(hibernation::HibernationState::default())
        .invoke_handler(tesaworks_lib::main_view_commands(tauri::generate_handler![
            pty_spawn, fixture_folder, fixture_exit,
            pty::manager::pty_capabilities, pty::manager::pty_write, pty::manager::pty_resize, pty::manager::pty_kill,
            pty::manager::pty_rejoin, pty::manager::pty_list_instances, workspace_windows::live_panel_ids,
            workspace_windows::workspace_keep, workspace_windows::workspace_kept,
            stream::manager::stream_configure, stream::manager::stream_send_message, stream::manager::stream_control_response,
            stream::manager::stream_rejoin, sessions::history_loader::session_load_history
        ]))
        .setup(|app| {
            workspace_windows::create_main(app.handle())?;
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(150));
                fixture_exit(handle);
            });
            Ok(())
        })
        .build(ctx).expect("recovery validation")
        .run(|_, event| {
            // The same rule as the app: losing the window to a crash is not closing it.
            if let tauri::RunEvent::ExitRequested { api, code: None, .. } = event {
                if workspace_windows::recovery::in_progress() { api.prevent_exit(); }
            }
        });
}
