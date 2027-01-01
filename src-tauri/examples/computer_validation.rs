//! Isolated computer control host: the real approval UI and MCP endpoint with a
//! stand-in engine from the fixture directory. It never touches the desktop.
use std::{path::PathBuf, sync::Mutex};
use tauri::{AppHandle, Manager};
use tesaworks_lib::{
    board,
    computer::desk,
    db::Database,
    panelbus::{self, registry::PanelInfo, PanelBus},
};

const PANELS: [&str; 3] = ["claude", "codex", "antigravity"];

#[tauri::command]
fn fixture_peer(app: AppHandle, id: String) -> Result<serde_json::Value, String> {
    if !PANELS.contains(&id.as_str()) {
        return Err("Unknown fixture".into());
    }
    let bus = app.state::<PanelBus>();
    Ok(serde_json::json!({"url":format!("http://127.0.0.1:{}/mcp/{id}",bus.port.unwrap()),"token":bus.token_for(&id)}))
}
#[tauri::command]
fn fixture_front(app: AppHandle, front: bool) {
    *tesaworks_lib::computer::popup::FRONT.lock().unwrap() = Some(front);
    desk::focus_changed(&app);
}
#[tauri::command]
fn fixture_exit(app: AppHandle) {
    app.state::<desk::Desk>().shutdown();
    app.exit(0);
}

fn main() {
    let folder = PathBuf::from(std::env::args_os().nth(1).expect("fixture folder"));
    tesaworks_lib::computer::popup::VISIBLE.store(std::env::var_os("SHOW_POPUP").is_some(), std::sync::atomic::Ordering::Relaxed);
    *tesaworks_lib::computer::popup::FRONT.lock().unwrap() = Some(false);
    let conn = rusqlite::Connection::open(folder.join("board.db")).unwrap();
    board::create_tables(&conn).unwrap();
    let mut ctx = tauri::generate_context!();
    ctx.config_mut().identifier = "com.tesaworks.computer-validation".into();
    let window = &mut ctx.config_mut().app.windows[0];
    window.url = tauri::WebviewUrl::App("tools/computer-fixture.html".into());
    window.create = true;
    window.visible = false;
    window.focus = false;
    window.maximized = false;
    window.width = 900.;
    window.height = 640.;
    tauri::Builder::default()
        .manage(Database { conn: Mutex::new(conn) })
        .manage(desk::Desk::load(folder.join("computer-control.json")))
        .invoke_handler(tesaworks_lib::main_view_commands(tauri::generate_handler![
            desk::computer_control_status,
            desk::computer_control_answer,
            desk::computer_control_stop,
            desk::computer_question_answer,
            desk::computer_control_configure,
            fixture_peer,
            fixture_front,
            fixture_exit
        ]))
        .setup(move |app| {
            let listener = tauri::async_runtime::block_on(tokio::net::TcpListener::bind(("127.0.0.1", 0)))?;
            let bus = PanelBus::new(Some(listener.local_addr()?.port()), String::new());
            bus.replace_panels(PANELS.into_iter().map(|id| {
                let mut p = PanelInfo::ui_sender();
                p.id = id.into();
                p.name = format!("Project {id}");
                p.provider = Some(id.into());
                p.kind = "terminal".into();
                p.cwd = folder.to_string_lossy().to_string();
                p
            }).collect());
            app.manage(bus);
            tauri::async_runtime::spawn(panelbus::server::serve(listener, app.handle().clone()));
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(1500));
                handle.exit(0);
            });
            Ok(())
        })
        .run(ctx)
        .expect("Computer control validation");
}
