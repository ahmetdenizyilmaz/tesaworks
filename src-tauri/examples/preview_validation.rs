//! Isolated Preview panel host: the real panel, file address and agent tool in
//! a window outside the screen. Separate profile; no agent sessions.
use tauri::Manager;
use tesaworks_lib::{browser, html_plugins, panelbus::{self, registry::PanelInfo, PanelBus}, preview, workspace_windows};

const AGENT: &str = "plugin-agent";

#[tauri::command]
fn fixture_peer(app: tauri::AppHandle) -> serde_json::Value {
    let bus = app.state::<PanelBus>();
    serde_json::json!({"url":format!("http://127.0.0.1:{}/mcp/{AGENT}",bus.port.unwrap()),"token":bus.token_for(AGENT)})
}
#[tauri::command]
async fn fixture_focus(app: tauri::AppHandle, label: String) -> Result<(), String> { app.get_webview(&label).ok_or("no view")?.set_focus().map_err(|e| e.to_string()) }
#[tauri::command]
fn fixture_window(app: tauri::AppHandle, label: String) -> Option<String> { app.get_webview(&label).map(|view| view.window().label().to_owned()) }
#[tauri::command]
fn fixture_exit(app: tauri::AppHandle) { app.exit(0); }

fn main() {
    let cwd = std::env::args().nth(1).expect("folder with the test files");
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = std::env::args().nth(2).expect("identifier");
    let window = &mut context.config_mut().app.windows[0];
    window.url = tauri::WebviewUrl::External("http://localhost:1420/tools/preview-fixture.html".parse().unwrap());
    window.title = "TesaWorks preview validation (synthetic)".into();
    (window.width, window.height, window.x, window.y) = (1000.0, 700.0, Some(-6000.0), Some(-6000.0));
    let screen = std::env::args().nth(3).is_some();
    if screen { (window.x, window.y) = (Some(100.0), Some(50.0)); }
    window.visible = true; window.focus = screen; window.skip_taskbar = true; window.maximized = false; window.center = false; window.create = false;
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init()).plugin(tauri_plugin_dialog::init())
        .manage(browser::BrowserPanels::default()).manage(html_plugins::HtmlPlugins::default()).manage(preview::Previews::default())
        .register_asynchronous_uri_scheme_protocol(preview::SCHEME, |ctx, request, responder| preview::serve(ctx.app_handle().clone(), ctx.webview_label().to_string(), request, responder))
        .invoke_handler(tesaworks_lib::main_view_commands(tauri::generate_handler![
            browser::browser_panel_bounds, browser::browser_panel_close,
            preview::preview_open, preview::preview_status, preview::preview_action, preview::preview_find, preview::preview_agents,
            workspace_windows::workspace_window_place, workspace_windows::workspace_window_destroy, workspace_windows::workspace_drop_target,
            fixture_peer, fixture_focus, fixture_window, fixture_exit
        ]))
        .setup(move |app| {
            workspace_windows::create_main(app.handle())?;
            let listener = tauri::async_runtime::block_on(tokio::net::TcpListener::bind(("127.0.0.1", 0)))?;
            let bus = PanelBus::new(Some(listener.local_addr()?.port()), String::new());
            let mut agent = PanelInfo::ui_sender();
            (agent.id, agent.name, agent.kind, agent.cwd) = (AGENT.into(), "Project claude".into(), "terminal".into(), cwd);
            agent.provider = Some("claude".into());
            bus.replace_panels(vec![agent]);
            app.manage(bus);
            tauri::async_runtime::spawn(panelbus::server::serve(listener, app.handle().clone()));
            let handle = app.handle().clone();
            std::thread::spawn(move || { std::thread::sleep(std::time::Duration::from_secs(240)); handle.exit(0); });
            Ok(())
        })
        .run(context).expect("preview validation");
}
