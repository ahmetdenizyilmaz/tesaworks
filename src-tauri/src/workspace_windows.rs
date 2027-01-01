//! Detached workspaces share their opener's renderer state through DOM portals.
//! These windows contain local UI only; websites remain isolated child views.
use serde::{Deserialize, Serialize};
use tauri::{webview::NewWindowResponse, Manager, WebviewUrl, WebviewWindowBuilder};

/// A page of TesaWorks itself. Everything shown in the main view can start
/// programs, so a website must never get there, whatever was clicked.
pub fn own_page(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" if url.host_str() == Some("tauri.localhost") => true,
        "http" => tauri::is_dev() && matches!(url.host_str(), Some("localhost" | "127.0.0.1")) && url.port() == Some(1420),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_our_own_pages_load_in_the_main_view() {
        let own = |address: &str| super::own_page(&address.parse().unwrap());
        for address in ["http://tauri.localhost/", "https://tauri.localhost/index.html?x#y", "tauri://localhost/", "http://localhost:1420/tools/x.html"] { assert!(own(address), "{address}"); }
        for address in ["https://example.com/", "http://tauri.localhost.example.com/", "http://localhost:3000/", "https://localhost:1420/", "http://example.com:1420/",
            "file:///C:/x.html", "data:text/html,x", "about:blank", "http://p1.localhost/", "http://preview.p1.localhost/", "http://ipc.localhost/", "tauri://example.com/"] {
            assert!(!own(address), "{address}");
        }
    }
}

pub fn create_main(app: &tauri::AppHandle) -> tauri::Result<()> {
    let config = &app.config().app.windows[0];
    let handle = app.clone();
    let window = WebviewWindowBuilder::from_config(app, config)?
        .on_navigation(own_page)
        .on_new_window(move |url, features| {
            let Some(main) = handle.get_webview("main") else { return NewWindowResponse::Deny; };
            let Ok(origin) = main.url() else { return NewWindowResponse::Deny; };
            if url.origin() != origin.origin() || url.path() != "/detached.html" { return NewWindowResponse::Deny; }
            let Some(id) = url.query_pairs().find(|(k, _)| k == "id").map(|(_, v)| v.into_owned()) else { return NewWindowResponse::Deny; };
            if uuid::Uuid::parse_str(&id).is_err() { return NewWindowResponse::Deny; }
            let label = format!("workspace-{id}");
            let expected_origin = origin.origin();
            match WebviewWindowBuilder::new(&handle, label, WebviewUrl::External("about:blank".parse().unwrap()))
                .window_features(features).title("TesaWorks").inner_size(1100.0, 750.0)
                .min_inner_size(460.0, 300.0).visible(false)
                .on_navigation(move |next| next.as_str() == "about:blank" || (next.origin() == expected_origin && next.path() == "/detached.html"))
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build() {
                    Ok(window) => NewWindowResponse::Create { window },
                    Err(error) => { eprintln!("[workspace-window] {error}"); NewWindowResponse::Deny }
                }
        }).build()?;
    #[cfg(windows)]
    recovery::watch(&window)?;
    // Failsafe: the main window starts hidden and the frontend shows it once
    // painted. If the frontend fails before that, reveal the window anyway so
    // the app isn't invisibly stuck.
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(3));
        if !window.is_visible().unwrap_or(true) { let _ = window.show(); }
    });
    Ok(())
}

/// WebView2 draws the window in processes of its own. When one dies (usually
/// because Windows ran out of memory) the window stays black for good, while
/// every agent keeps running in this process. Build the window again; the new
/// page rejoins the running agents (see `live_panel_ids` and `pty_rejoin`).
pub mod recovery {
    use std::sync::{atomic::{AtomicBool, Ordering}, Mutex};
    use std::time::{Duration, Instant};
    use tauri::{AppHandle, Manager};

    static REBUILDING: AtomicBool = AtomicBool::new(false);
    static FAILED_AGAIN: AtomicBool = AtomicBool::new(false);
    static CRASHES: Mutex<Vec<Instant>> = Mutex::new(Vec::new());

    /// The app briefly has no window: that must not count as closing it.
    pub fn in_progress() -> bool { REBUILDING.load(Ordering::Acquire) }

    /// Give a PC that is short of memory more time after every crash.
    fn delay(recent: usize) -> Duration {
        Duration::from_millis(match recent { 0 | 1 => 500, 2 => 3_000, 3 => 10_000, _ => 30_000 })
    }

    #[cfg(windows)]
    pub fn watch(window: &tauri::WebviewWindow) -> tauri::Result<()> {
        use webview2_com::{Microsoft::Web::WebView2::Win32::{COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED}, ProcessFailedEventHandler};
        let app = window.app_handle().clone();
        window.with_webview(move |platform| unsafe {
            let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = Default::default();
                args.ProcessFailedKind(&mut kind)?;
                // WebView2 replaces its other helpers (such as the GPU process) itself.
                if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED || kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
                    rebuild(&app, kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED);
                }
                Ok(())
            }));
            let watching = platform.controller().CoreWebView2().and_then(|view| view.add_ProcessFailed(&handler, &mut 0));
            if let Err(error) = watching { eprintln!("[window] cannot watch for display crashes: {error}"); }
        })
    }

    #[cfg_attr(not(windows), allow(dead_code))]
    fn rebuild(app: &AppHandle, page_only: bool) {
        if REBUILDING.swap(true, Ordering::AcqRel) { FAILED_AGAIN.store(true, Ordering::Release); return; }
        let app = app.clone();
        // Never from the event itself: WebView2 is still inside its own callback.
        std::thread::spawn(move || {
            let mut page_only = page_only;
            loop {
                let recent = {
                    let mut crashes = CRASHES.lock().unwrap_or_else(|e| e.into_inner());
                    crashes.retain(|at| at.elapsed() < Duration::from_secs(300));
                    crashes.push(Instant::now());
                    crashes.len()
                };
                eprintln!("[window] the display process stopped; {} (attempt {recent})", if page_only { "loading the page again" } else { "opening the window again" });
                std::thread::sleep(delay(recent));
                let windows = app.windows();
                // Detached windows first: they borrow the main page.
                for (_, window) in windows.iter().filter(|(label, _)| label.starts_with("workspace-")) { let _ = window.destroy(); }
                // Only the page died: the window, its place and its website views
                // are fine. Not so if the whole browser went down since.
                if std::mem::take(&mut page_only) && !FAILED_AGAIN.swap(false, Ordering::AcqRel) {
                    match app.get_webview("main").map(|main| main.reload()) {
                        Some(Ok(())) if !FAILED_AGAIN.load(Ordering::Acquire) => break,
                        _ => {}
                    }
                }
                if let Some(main) = windows.get("main") { let _ = main.destroy(); }
                let deadline = Instant::now() + Duration::from_secs(10);
                while app.get_window("main").is_some() && Instant::now() < deadline { std::thread::sleep(Duration::from_millis(50)); }
                // One crash is often reported twice; only later ones are news.
                FAILED_AGAIN.store(false, Ordering::Release);
                match super::create_main(&app) {
                    Ok(()) if !FAILED_AGAIN.load(Ordering::Acquire) => break,
                    Ok(()) => {}
                    Err(error) => eprintln!("[window] could not open the window: {error}"),
                }
            }
            REBUILDING.store(false, Ordering::Release);
        });
    }
}

/// The latest layout. WebView2 writes page storage to disk only now and then,
/// so after a crash the saved one can be a minute old and miss new panels.
static LATEST_WORKSPACE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

#[tauri::command]
pub async fn workspace_keep(snapshot: String) {
    *LATEST_WORKSPACE.lock().unwrap_or_else(|e| e.into_inner()) = Some(snapshot);
}

/// Nothing on an ordinary start: only a page of this same run can have kept one.
#[tauri::command]
pub async fn workspace_kept() -> Option<String> {
    LATEST_WORKSPACE.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// Panels whose agent is owned by this process right now. Empty when the app
/// starts; a page that replaces a crashed one keeps these panels' identities.
#[tauri::command]
pub async fn live_panel_ids(app: tauri::AppHandle) -> Vec<String> {
    let mut ids = std::collections::BTreeSet::new();
    if let Some(m) = app.try_state::<crate::pty::manager::PtyManager>() { ids.extend(m.panel_ids()); }
    if let Some(m) = app.try_state::<crate::stream::manager::StreamJsonManager>() { ids.extend(m.panel_ids()); }
    if let Some(m) = app.try_state::<crate::codex::CodexManager>() { ids.extend(m.panel_ids()); }
    if let Some(m) = app.try_state::<crate::opencode::OpenCodeManager>() { ids.extend(m.panel_ids()); }
    if let Some(m) = app.try_state::<crate::antigravity::AntigravityManager>() { ids.extend(m.panel_ids()); }
    ids.into_iter().collect()
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct WindowBounds { pub x: i32, pub y: i32, pub width: u32, pub height: u32 }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DropTarget { pub label: Option<String>, pub x: f64, pub y: f64, pub client_x: Option<f64>, pub client_y: Option<f64> }

#[cfg(windows)]
fn window_under_pointer(x: f64, y: f64) -> isize {
    #[repr(C)] struct Point { x: i32, y: i32 }
    #[link(name = "user32")]
    extern "system" { fn WindowFromPoint(point: Point) -> isize; fn GetAncestor(window: isize, flags: u32) -> isize; }
    unsafe { GetAncestor(WindowFromPoint(Point { x: x as i32, y: y as i32 }), 2) }
}

#[tauri::command]
pub async fn workspace_drop_target(app: tauri::AppHandle) -> Result<DropTarget, String> {
    let main = app.get_window("main").ok_or("Main window is unavailable")?;
    let cursor = main.cursor_position().map_err(|e| e.to_string())?;
    #[cfg(windows)] let hit = window_under_pointer(cursor.x, cursor.y);
    let mut label = None;
    let mut client = (None, None);
    for (name, window) in app.windows() {
        if name != "main" && !name.starts_with("workspace-") { continue; }
        if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(true) { continue; }
        #[cfg(windows)]
        if window.hwnd().map(|h| h.0 as isize).ok() != Some(hit) { continue; }
        let pos = window.outer_position().map_err(|e| e.to_string())?;
        let size = window.outer_size().map_err(|e| e.to_string())?;
        if cursor.x >= pos.x as f64 && cursor.y >= pos.y as f64 && cursor.x < pos.x as f64 + size.width as f64 && cursor.y < pos.y as f64 + size.height as f64 {
            label = Some(name);
            let inner = window.inner_position().map_err(|e| e.to_string())?;
            let scale = window.scale_factor().map_err(|e| e.to_string())?;
            client = (Some((cursor.x - inner.x as f64) / scale), Some((cursor.y - inner.y as f64) / scale));
            break;
        }
    }
    Ok(DropTarget { label, x: cursor.x, y: cursor.y, client_x: client.0, client_y: client.1 })
}

#[tauri::command]
pub async fn workspace_window_place(app: tauri::AppHandle, label: String, bounds: WindowBounds) -> Result<(), String> {
    if !label.starts_with("workspace-") { return Err("Invalid workspace window".into()); }
    let window = app.get_window(&label).ok_or("Workspace window is unavailable")?;
    let monitors = window.available_monitors().map_err(|e| e.to_string())?;
    let monitor = monitors.iter().find(|m| {
        let p = m.position(); let s = m.size();
        bounds.x >= p.x && bounds.y >= p.y && (bounds.x as i64) < p.x as i64 + s.width as i64 && (bounds.y as i64) < p.y as i64 + s.height as i64
    }).or_else(|| monitors.first()).ok_or("No monitor is available")?;
    let p = monitor.position(); let s = monitor.size();
    let width = bounds.width.clamp(460, s.width.max(460));
    let height = bounds.height.clamp(300, s.height.max(300));
    let x = bounds.x.clamp(p.x, (p.x + s.width as i32 - width as i32).max(p.x));
    let y = bounds.y.clamp(p.y, (p.y + s.height as i32 - height as i32).max(p.y));
    window.set_size(tauri::PhysicalSize::new(width, height)).map_err(|e| e.to_string())?;
    window.set_position(tauri::PhysicalPosition::new(x, y)).map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn workspace_window_destroy(app: tauri::AppHandle, label: String) -> Result<(), String> {
    if !label.starts_with("workspace-") { return Err("Invalid workspace window".into()); }
    if let Some(window) = app.get_window(&label) {
        if let Some(main) = app.get_window("main") {
            // A tab may have just moved out of the last slot. Preserve its live
            // website until its new DOM surface supplies the destination bounds.
            for view in window.webviews() {
                if view.label().starts_with("browser-") {
                    view.hide().map_err(|e| e.to_string())?;
                    view.reparent(&main).map_err(|e| e.to_string())?;
                }
            }
        }
        window.destroy().map_err(|e| e.to_string())?;
    }
    Ok(())
}
