//! Standalone native fixture. No saved panels, login credentials, or CLI config.
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tesaworks_lib::{
    fastsh::{self, Fastsh, Provider},
    panelbus::{self, PanelBus},
};

#[tauri::command]
fn fixture_exit(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
fn fixture_panel(app: AppHandle, id: String, allow: bool) -> Value {
    let provider = match id.as_str() {
        "claude" => Provider::Claude,
        "codex" => Provider::Codex,
        "opencode" => Provider::OpenCode,
        "agy" => Provider::Antigravity,
        _ => return Value::Null,
    };
    let root = app.state::<std::path::PathBuf>();
    let bus = app.state::<PanelBus>();
    let cwd = root.join(&id);
    std::fs::create_dir_all(&cwd).unwrap();
    std::fs::write(cwd.join("sample.txt"), format!("hello-{id}")).unwrap();
    fastsh::register(&app, &id, cwd.to_str().unwrap(), provider, allow);
    json!({"url":format!("http://127.0.0.1:{}/{}",bus.port.unwrap(),if id=="agy" {"mcp"} else {"fastsh"}),
        "token":bus.token_for(&id)})
}

// Optional real app-server round trip, using a fresh CODEX_HOME and no model turn.
#[tauri::command]
async fn fixture_codex(app: AppHandle) -> Result<Value, String> {
    use tesaworks_lib::codex;
    let root = app.state::<std::path::PathBuf>();
    let manager = app.state::<codex::CodexManager>();
    let config = serde_json::from_value(
        json!({"cwd":root.join("codex"),"sandbox":"danger-full-access","approvalPolicy":"never"}),
    )
    .unwrap();
    let snapshot = codex::configure("codex".into(), config, None, &app, &manager).await?;
    let client = manager.client("codex")?;
    let params = json!({"threadId":snapshot["threadId"],"server":"tesaworks-fastsh","tool":"run","arguments":{"cmd":"cat sample.txt"}});
    let result = client.call("mcpServer/tool/call", params).await;
    codex::codex_close("codex".into(), app.clone(), manager).await?;
    result
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some(panelbus::bridge::FLAG) {
        std::process::exit(panelbus::bridge::run());
    }
    let root = std::path::PathBuf::from(std::env::args_os().nth(1).unwrap());
    let mut ctx = tauri::generate_context!();
    ctx.config_mut().identifier = "com.tesaworks.fastsh-validation".into();
    let win = &mut ctx.config_mut().app.windows[0];
    win.url = tauri::WebviewUrl::App("tools/fastsh-fixture.html".into());
    win.create = true;
    win.visible = false;
    win.focus = false;
    win.maximized = false;
    win.width = 1024.;
    win.height = 920.;
    let runner = Fastsh::new(root.join("fastsh"));
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch("CREATE TABLE mcp_servers(name,transport,command,args,env,url,enabled);")
        .unwrap();
    tauri::Builder::default()
        .manage(tesaworks_lib::db::Database {
            conn: std::sync::Mutex::new(conn),
        })
        .manage(tesaworks_lib::hibernation::HibernationState::default())
        .manage(root)
        .manage(runner.clone())
        .manage(tesaworks_lib::codex::CodexManager::default())
        .setup(|app| {
            let listener =
                tauri::async_runtime::block_on(tokio::net::TcpListener::bind(("127.0.0.1", 0)))?;
            let port = listener.local_addr()?.port();
            app.manage(PanelBus::new(Some(port), String::new()));
            tauri::async_runtime::spawn(panelbus::server::serve(listener, app.handle().clone()));
            app.state::<Fastsh>().start();
            Ok(())
        })
        .invoke_handler(tesaworks_lib::main_view_commands(tauri::generate_handler![
            fastsh::fastsh_status,
            fastsh::benchmark::fastsh_benchmark,
            fastsh::fastsh_configure,
            fastsh::release::fastsh_latest,
            tesaworks_lib::hibernation::panel_hibernation_restore,
            tesaworks_lib::hibernation::panel_wake,
            fixture_codex,
            fixture_panel,
            fixture_exit
        ]))
        .run(ctx)
        .unwrap();
    runner.shutdown();
}
