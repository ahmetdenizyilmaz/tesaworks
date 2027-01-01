//! Isolated Board integration host. Uses only the explicit fixture directory.
use std::{path::PathBuf, sync::Mutex};
use tauri::{AppHandle, Manager};
use tesaworks_lib::{
    board,
    db::Database,
    panelbus::{self, registry::PanelInfo, PanelBus},
};

#[tauri::command]
fn fixture_peer(app: AppHandle, id: String) -> Result<serde_json::Value, String> {
    if !matches!(id.as_str(), "alpha" | "beta") {
        return Err("Unknown fixture".into());
    }
    let bus = app.state::<PanelBus>();
    Ok(
        serde_json::json!({"url":format!("http://127.0.0.1:{}/mcp/{id}",bus.port.unwrap()),"token":bus.token_for(&id)}),
    )
}
#[tauri::command]
fn fixture_exit(app: AppHandle) {
    app.exit(0);
}

fn main() {
    let folder = PathBuf::from(std::env::args_os().nth(1).expect("fixture folder"));
    let conn = rusqlite::Connection::open(folder.join("board.db")).unwrap();
    conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
    board::create_tables(&conn).unwrap();
    let mut ctx = tauri::generate_context!();
    ctx.config_mut().identifier = "com.tesaworks.board-validation".into();
    let window = &mut ctx.config_mut().app.windows[0];
    window.url = tauri::WebviewUrl::App("tools/board-fixture.html".into());
    window.create = true;
    window.visible = false;
    window.focus = false;
    window.maximized = false;
    window.width = 880.;
    window.height = 600.;
    tauri::Builder::default()
        .manage(Database {
            conn: Mutex::new(conn),
        })
        .invoke_handler(tesaworks_lib::main_view_commands(tauri::generate_handler![
            board::board_snapshot,
            board::board_status,
            board::board_set_enabled,
            board::board_mark_seen,
            board::board_save_tag,
            board::board_set_done,
            board::board_file,
            fixture_peer,
            fixture_exit
        ]))
        .setup(move |app| {
            let listener =
                tauri::async_runtime::block_on(tokio::net::TcpListener::bind(("127.0.0.1", 0)))?;
            let bus = PanelBus::new(Some(listener.local_addr()?.port()), String::new());
            let panels = ["alpha", "beta"]
                .into_iter()
                .map(|id| {
                    let mut p = PanelInfo::ui_sender();
                    p.id = id.into();
                    p.name = format!("Project {id}");
                    p.provider = Some("codex".into());
                    p.session_id = Some(format!("thread-{id}"));
                    p.cwd = folder.to_string_lossy().to_string();
                    p
                })
                .collect();
            bus.replace_panels(panels);
            app.manage(bus);
            tauri::async_runtime::spawn(panelbus::server::serve(listener, app.handle().clone()));
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(180));
                handle.exit(0);
            });
            Ok(())
        })
        .run(ctx)
        .expect("Board validation");
}
