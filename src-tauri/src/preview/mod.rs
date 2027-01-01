//! The Preview panel: a full browser for web pages and for files on this PC.
//!
//! It is a native WebView2 view like the website panels in `browser`, and uses
//! their commands for its place and for closing. Files come through an address
//! of our own, so that a page can only read the folder it was opened from.
//! A previewed page has no access to TesaWorks commands.
mod files;

use std::collections::HashMap;
use std::path::Path;
use std::sync::{atomic::{AtomicU8, Ordering}, Mutex, MutexGuard};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{http, webview::{NewWindowResponse, WebviewBuilder}, AppHandle, Emitter, Manager, Url, Webview, WebviewUrl};
use crate::browser::label;
use files::{Kind, Local, Served};

/// `http://preview.<folder>.localhost/` on Windows.
pub const SCHEME: &str = "preview";

const SLEEP_AFTER: std::time::Duration = std::time::Duration::from_secs(30);

#[derive(Default)]
pub struct Previews(Mutex<HashMap<String, Session>>);

#[derive(Default)]
struct Session {
    /// What was opened in this panel, so that Back works between folders. Only
    /// the last one is served.
    files: Vec<Local>,
    /// The panel shows the last file, not a website it went to afterwards.
    on_file: bool,
    visible: bool,
    /// Counts showing and hiding, so that an old timer knows it is old.
    turn: u64,
    /// The page fills the screen. Tauri makes the window fullscreen for it.
    fullscreen: bool,
}

/// Folders a panel can go back to.
const REMEMBERED: usize = 20;

impl Session {
    fn add(&mut self, local: Local) {
        self.files.retain(|old| old.host != local.host);
        self.files.push(local);
        if self.files.len() > REMEMBERED { self.files.remove(0); }
    }
    fn shown(&self) -> Option<&Local> { self.files.last().filter(|_| self.on_file) }
    fn shown_mut(&mut self) -> Option<&mut Local> { self.files.last_mut().filter(|_| self.on_file) }
}

impl Previews {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, Session>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
    /// Before every page load. Websites never get files, also not in the background.
    fn navigates(&self, label: &str, url: &Url) -> bool {
        let mut sessions = self.lock();
        let Some(session) = sessions.get_mut(label) else { return false };
        let place = session.files.iter().position(|local| local.owns(url));
        if place.is_none() {
            // The page stays; the mail program opens, as in every browser.
            if matches!(url.scheme(), "mailto" | "tel") { return true; }
            // Refused, so the page stays as well, and keeps its files.
            if !is_web(url) && url.as_str() != "about:blank" { return false; }
        }
        session.on_file = place.is_some();
        if let Some(place) = place {
            let mut local = session.files.remove(place);
            local.moved(url);
            local.fresh();
            session.files.push(local);
        }
        true
    }

    fn reply(&self, label: &str, request: &http::Request<Vec<u8>>) -> Served {
        let mut sessions = self.lock();
        let Some(local) = sessions.get_mut(label).and_then(Session::shown_mut) else { return Served::error(403) };
        let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok());
        let ours = |address: &str| address.parse::<Url>().is_ok_and(|url| local.owns(&url));
        // `preview://<folder>.localhost/…` is how Tauri hands the address over.
        if request.uri().host() != Some(local.host.as_str()) { return Served::error(403); }
        // A website inside a frame of the page, asking for files behind its back.
        if header("origin").is_some_and(|o| !ours(o)) || header("referer").is_some_and(|r| !ours(r)) { return Served::error(403); }
        local.serve(request.method().as_str(), request.uri().path(), header("range"))
    }
}

pub fn closed(app: &AppHandle, label: &str) {
    let Some(previews) = app.try_state::<Previews>() else { return };
    let was = previews.lock().remove(label);
    // Closed while it filled the screen: nobody else would end it.
    if was.is_some_and(|s| s.fullscreen) {
        for window in app.windows().values().filter(|w| w.is_fullscreen().unwrap_or(false)) { let _ = window.set_fullscreen(false); }
    }
}

/// A preview nobody sees and hears is put to sleep after a while. Showing it wakes it up.
pub fn placed(app: &AppHandle, label: &str, visible: bool) {
    let Some(previews) = app.try_state::<Previews>() else { return };
    let turn = {
        let mut sessions = previews.lock();
        let Some(session) = sessions.get_mut(label).filter(|s| s.visible != visible) else { return };
        session.visible = visible;
        session.turn += 1;
        session.turn
    };
    if visible { return; }
    let (app, label) = (app.clone(), label.to_owned());
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(SLEEP_AFTER).await;
            if app.state::<Previews>().lock().get(&label).map(|s| s.turn) != Some(turn) { return; }
            #[cfg(windows)]
            if let Some(view) = app.get_webview(&label) { let _ = native::act(&view, "suspend".into(), String::new()); }
        }
    });
}

fn is_web(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") && url.host_str().is_some_and(|host| !host.starts_with("preview.p") || !host.ends_with(".localhost"))
}

/// Answers on a worker thread: a video is read in parts while the app stays responsive.
pub fn serve(app: AppHandle, label: String, request: http::Request<Vec<u8>>, responder: tauri::UriSchemeResponder) {
    tauri::async_runtime::spawn_blocking(move || {
        let served = app.state::<Previews>().reply(&label, &request);
        let mut reply = http::Response::builder().status(served.status)
            .header("Content-Type", served.mime).header("X-Content-Type-Options", "nosniff")
            .header("Cache-Control", "no-store").header("Accept-Ranges", "bytes")
            .header("Referrer-Policy", "same-origin").header("Cross-Origin-Resource-Policy", "same-origin");
        if let Some(range) = served.range { reply = reply.header("Content-Range", range); }
        if let Some(length) = served.length { reply = reply.header("Content-Length", length); }
        if served.ours { reply = reply.header("Content-Security-Policy", "default-src 'self' 'unsafe-inline' data: blob:; frame-ancestors 'none'"); }
        responder.respond(reply.body(served.body).unwrap());
    });
}

fn main_only(caller: &Webview) -> Result<(), String> {
    if caller.label() == "main" { Ok(()) } else { Err("Only the TesaWorks UI can control previews".into()) }
}

enum Target { Web(Url), File(Local) }

/// What somebody typed or clicked: an address, or a file.
fn target(text: &str, whole_project: bool) -> Result<Target, String> {
    let text = text.trim().trim_matches('"');
    if text.is_empty() || text.chars().any(char::is_control) { return Err("Enter a web address or a file".into()); }
    if let Ok(url) = text.parse::<Url>() {
        if url.scheme() == "file" {
            let path = url.to_file_path().map_err(|_| "That is not a file on this PC")?;
            return Local::open(&path, whole_project).map(Target::File);
        }
        if url.scheme() == "http" || url.scheme() == "https" {
            return if is_web(&url) { Ok(Target::Web(url)) } else { Err("That address belongs to another preview".into()) };
        }
    }
    let path = Path::new(text);
    if path.is_absolute() || path.exists() && text.contains(['\\', '/']) { return Local::open(path, whole_project).map(Target::File); }
    // "report.html" is a file that is not there, and not the website of that name.
    if !text.contains(['/', ':', '?']) && files::kind(path).is_some() { return Err(format!("{text} was not found")); }
    // "localhost:5173" and "example.com/page".
    let host = text.split(['/', '?', '#']).next().unwrap_or("");
    let name = host.split(':').next().unwrap_or("");
    let port = host.split_once(':').map_or(true, |(_, port)| !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()));
    if port && !text.contains(' ') && (name == "localhost" || name.contains('.')) {
        let scheme = if name == "localhost" || name.parse::<std::net::Ipv4Addr>().is_ok() { "http" } else { "https" };
        if let Ok(url) = format!("{scheme}://{text}").parse::<Url>() { return Ok(Target::Web(url)); }
    }
    Err(format!("\u{201c}{text}\u{201d} is not a web address or an existing file"))
}

/// Show something in a Preview panel; the first call makes the browser.
#[tauri::command]
pub async fn preview_open(caller: Webview, app: AppHandle, id: String, target: String, whole_project: Option<bool>) -> Result<(), String> {
    main_only(&caller)?;
    go(&app, &id, &target, whole_project.unwrap_or(false)).await
}

async fn go(app: &AppHandle, id: &str, text: &str, whole_project: bool) -> Result<(), String> {
    let (text, label) = (text.to_owned(), label(id)?);
    let found = tokio::task::spawn_blocking(move || self::target(&text, whole_project)).await.map_err(|e| e.to_string())??;
    let (url, local) = match found {
        Target::Web(url) => (url, None),
        Target::File(local) => (local.address(), Some(local)),
    };
    {
        let previews = app.state::<Previews>();
        let mut sessions = previews.lock();
        let session = sessions.entry(label.clone()).or_default();
        session.on_file = local.is_some();
        if let Some(local) = local { session.add(local); }
    }
    if let Some(view) = app.get_webview(&label) { return view.navigate(url).map_err(|e| e.to_string()); }
    if let Err(error) = create(app, id, &label, url) {
        closed(app, &label);
        return Err(error);
    }
    Ok(())
}

fn create(app: &AppHandle, id: &str, label: &str, url: Url) -> Result<(), String> {
    let profile = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("browser-profiles").join("preview");
    std::fs::create_dir_all(&profile).map_err(|e| e.to_string())?;
    let window = app.get_window("main").ok_or("Main window is unavailable")?;
    let (nav_app, nav_label, nav_id) = (app.clone(), label.to_owned(), id.to_owned());
    let (new_app, new_label) = (app.clone(), label.to_owned());
    let builder = WebviewBuilder::new(label, WebviewUrl::External(url)).data_directory(profile).focused(false).disable_drag_drop_handler().zoom_hotkeys_enabled(true)
        .on_navigation(move |url| {
            if url.scheme() == "file" {
                // A file dropped on the panel.
                let (app, id, file) = (nav_app.clone(), nav_id.clone(), url.to_string());
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = go(&app, &id, &file, false).await { let _ = app.emit_to("main", "preview-error", json!({"id":id,"error":error})); }
                });
                return false;
            }
            nav_app.state::<Previews>().navigates(&nav_label, url)
        })
        .on_new_window(move |url, features| {
            // Sign-in windows need the page that opened them; an ordinary
            // "new tab" link stays in the panel, where Back returns.
            if features.size().is_some() && is_web(&url) { return NewWindowResponse::Allow; }
            let (app, label) = (new_app.clone(), new_label.clone());
            tauri::async_runtime::spawn(async move { if let Some(view) = app.get_webview(&label) { let _ = view.navigate(url); } });
            NewWindowResponse::Deny
        });
    let view = window.add_child(builder, tauri::LogicalPosition::new(-10000.0, -10000.0), tauri::LogicalSize::new(1.0, 1.0)).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        crate::browser::install_panel_shortcut(&view, app.clone(), id.to_owned())?;
        native::prepare(&view, app.clone(), id.to_owned(), label.to_owned())?;
    }
    view.hide().map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// For the address bar: the web address, or the path of the file.
    address: String,
    title: String,
    kind: &'static str,
    can_back: bool,
    can_forward: bool,
    zoom: f64,
    /// Files the page asked for that are not in its folder, and where they may be.
    missing: usize,
    project: Option<String>,
    /// Only the files beside this page are used, because its folder holds too much.
    shallow: bool,
    opens: bool,
    /// A file of the page was saved.
    changed: bool,
    /// What to open again after a restart.
    saved: String,
}

#[tauri::command]
pub async fn preview_status(caller: Webview, app: AppHandle, id: String) -> Result<Status, String> {
    main_only(&caller)?;
    let label = label(&id)?;
    let view = app.get_webview(&label).ok_or("The preview is not open")?;
    let url = view.url().map_err(|e| e.to_string())?;
    #[cfg(windows)]
    let (title, can_back, can_forward, zoom) = native::state(&view).await;
    #[cfg(not(windows))]
    let (title, can_back, can_forward, zoom) = (String::new(), true, true, 1.0);
    tokio::task::spawn_blocking(move || {
        let previews = app.state::<Previews>();
        let mut sessions = previews.lock();
        let session = sessions.get_mut(&label).ok_or("The preview is not open")?;
        let Some(local) = session.shown_mut() else {
            return Ok(Status { address: if url.as_str() == "about:blank" { String::new() } else { url.to_string() }, title, kind: "web", can_back, can_forward, zoom,
                missing: 0, project: None, shallow: false, opens: true, changed: false, saved: saved(&url) });
        };
        let path = local.file.to_string_lossy().into_owned();
        Ok(Status {
            title: if title.is_empty() || title.starts_with("preview.p") { local.file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default() } else { title },
            kind: match local.kind { Kind::Html => "html", Kind::Image => "image", Kind::Video => "video", Kind::Audio => "audio", Kind::Pdf => "pdf", Kind::Text => "text" },
            can_back, can_forward, zoom,
            project: local.more().map(|p| p.to_string_lossy().into_owned()), shallow: local.shallow,
            missing: local.missing, opens: files::opens_safely(&local.file), changed: local.changed(), saved: path.clone(), address: path,
        })
    }).await.map_err(|e| e.to_string())?
}

/// Sign-in pages and secrets in an address do not belong in a saved workspace.
fn saved(url: &Url) -> String {
    let mut url = url.clone();
    if ["/login", "/signin", "/signup", "/auth", "/oauth", "/account"].iter().any(|p| url.path().starts_with(p)) { url.set_path("/"); }
    url.set_query(None);
    url.set_fragment(None);
    let _ = url.set_username("");
    let _ = url.set_password(None);
    url.to_string()
}

#[tauri::command]
pub async fn preview_action(caller: Webview, app: AppHandle, id: String, action: String, text: Option<String>, zoom: Option<f64>) -> Result<(), String> {
    main_only(&caller)?;
    let label = label(&id)?;
    let view = app.get_webview(&label).ok_or("The preview is not open")?;
    let file = app.state::<Previews>().lock().get(&label).and_then(Session::shown).map(|l| l.file.clone());
    let done = match action.as_str() {
        "back" => view.eval("history.back()"),
        "forward" => view.eval("history.forward()"),
        "reload" => view.reload(),
        "zoom" => view.set_zoom(zoom.filter(|z| (0.1..=5.0).contains(z)).ok_or("Invalid zoom")?),
        "external" => return match file {
            Some(file) if files::opens_safely(&file) => explorer(&file, false),
            Some(_) => Err("This type is not opened from here, because its usual program could run it. Use “Show in folder”.".into()),
            None => {
                let url = view.url().map_err(|e| e.to_string())?;
                #[allow(deprecated)]
                tauri_plugin_shell::ShellExt::shell(&app).open(url.to_string(), None).map_err(|e| e.to_string())
            }
        },
        "folder" => return explorer(&file.ok_or("This is a website")?, true),
        #[cfg(windows)]
        "find" | "find-next" | "find-previous" | "devtools" | "suspend" => return native::act(&view, action, text.unwrap_or_default()),
        _ => return Err("Unknown preview action".into()),
    };
    #[cfg(not(windows))]
    let _ = text;
    done.map_err(|e| e.to_string())
}

fn explorer(file: &Path, select: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut command = std::process::Command::new("explorer.exe");
        // Explorer reads its own command line: the path needs the quotes, the switch must not have them.
        command.raw_arg(format!("{}\"{}\"", if select { "/select," } else { "" }, file.display()));
        return command.spawn().map(|_| ()).map_err(|e| e.to_string());
    }
    #[cfg(not(windows))]
    open::that(if select { file.parent().unwrap_or(file) } else { file }).map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Found { path: String, is_dir: bool, previewable: bool }

/// A path as an agent wrote it. Tells whether the Preview panel can show it.
#[tauri::command]
pub async fn preview_find(path: String, cwd: Option<String>) -> Option<Found> {
    tokio::task::spawn_blocking(move || {
        let found = crate::util::open_path::resolve(&path, cwd.as_deref().map(Path::new))?;
        let previewable = !found.is_dir && files::kind(Path::new(&found.path)).is_some();
        Some(Found { previewable, is_dir: found.is_dir, path: found.path })
    }).await.ok().flatten()
}

// ─── Agents ─────────────────────────────────────────────────────────────────

/// 0 ask first, 1 open directly, 2 off.
static AGENTS: AtomicU8 = AtomicU8::new(0);

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Agents { Ask, Open, Off }

#[tauri::command]
pub fn preview_agents(mode: Agents) {
    AGENTS.store(mode as u8, Ordering::Relaxed);
}

pub fn definitions() -> Vec<Value> {
    if AGENTS.load(Ordering::Relaxed) == Agents::Off as u8 { return vec![]; }
    vec![json!({
        "name": "open_preview",
        "description": "Offer to show the user a file or web page in TesaWorks' Preview panel: HTML, images, video, sound, PDF, text, or a local site such as http://localhost:5173. \
            Use it only when the user asks to see something, or once for a finished visual result they are waiting for. Never for every file you write, and not for code you edited. \
            The user sees a small card and decides; do not wait for it and do not ask again.",
        "inputSchema": {"type":"object","properties":{
            "target": {"type":"string","description":"A file path (absolute, or relative to your working folder) or an http(s) address."},
            "title": {"type":"string","description":"A few words about what it is."}
        },"required":["target"],"additionalProperties":false}
    })]
}

pub async fn offer(app: &AppHandle, panel: &str, cwd: Option<String>, args: Value) -> Result<Value, String> {
    let mode = AGENTS.load(Ordering::Relaxed);
    if mode == Agents::Off as u8 { return Err("The user switched previews from agents off. Tell them where the file is instead.".into()); }
    let asked = args["target"].as_str().unwrap_or("").to_owned();
    let title: String = args["title"].as_str().unwrap_or("").chars().filter(|c| !c.is_control()).take(80).collect();
    let (target, name) = tokio::task::spawn_blocking(move || {
        let written = crate::util::open_path::resolve(&asked, cwd.as_deref().map(Path::new)).filter(|f| !f.is_dir).map_or(asked, |f| f.path);
        Ok::<_, String>(match self::target(&written, false)? {
            Target::Web(url) => (url.to_string(), url.host_str().unwrap_or("").to_owned() + &url.port().map(|p| format!(":{p}")).unwrap_or_default()),
            Target::File(local) => (local.file.to_string_lossy().into_owned(), local.file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()),
        })
    }).await.map_err(|e| e.to_string())??;
    let direct = mode == Agents::Open as u8;
    app.emit_to("main", "preview-offer", json!({"panel":panel,"target":target,"name":name,"title":title,"open":direct})).map_err(|e| e.to_string())?;
    Ok(json!({"shown": if direct { "It is open in the Preview panel." } else { "The user sees a card and can open it. Go on with your work." }}))
}

#[cfg(windows)]
mod native {
    //! What only WebView2 itself can do.
    use super::*;
    use webview2_com::{take_pwstr, ContainsFullScreenElementChangedEventHandler, FindStartCompletedHandler, TrySuspendCompletedHandler,
        Microsoft::Web::WebView2::Win32::{ICoreWebView2, ICoreWebView2Environment15, ICoreWebView2_2, ICoreWebView2_28, ICoreWebView2_3, ICoreWebView2_8}};
    use windows::core::{Interface, BOOL, HSTRING, PWSTR};

    fn with(view: &Webview, run: impl FnOnce(ICoreWebView2) -> windows::core::Result<()> + Send + 'static) -> Result<(), String> {
        view.with_webview(move |platform| {
            let result = unsafe { platform.controller().CoreWebView2() }.and_then(run);
            if let Err(error) = result { eprintln!("[preview] {error}"); }
        }).map_err(|e| e.to_string())
    }

    pub fn prepare(view: &Webview, app: AppHandle, id: String, label: String) -> Result<(), String> {
        with(view, move |core| unsafe {
            // For this panel only; the rest of the app keeps them off.
            core.Settings()?.SetAreDevToolsEnabled(true)?;
            let handler = ContainsFullScreenElementChangedEventHandler::create(Box::new(move |core, _| {
                let Some(core) = core else { return Ok(()) };
                let mut on = BOOL::default();
                core.ContainsFullScreenElement(&mut on)?;
                if let Some(session) = app.state::<Previews>().lock().get_mut(&label) { session.fullscreen = on.as_bool(); }
                let _ = app.emit_to("main", "preview-fullscreen", json!({"id":id,"on":on.as_bool()}));
                Ok(())
            }));
            core.add_ContainsFullScreenElementChanged(&handler, &mut 0)
        })
    }

    pub async fn state(view: &Webview) -> (String, bool, bool, f64) {
        let (send, receive) = tokio::sync::oneshot::channel();
        let asked = view.with_webview(move |platform| unsafe {
            let controller = platform.controller();
            let (mut title, mut back, mut forward, mut zoom) = (PWSTR::null(), BOOL::default(), BOOL::default(), 1.0);
            let _ = controller.ZoomFactor(&mut zoom);
            if let Ok(core) = controller.CoreWebView2() {
                let _ = core.DocumentTitle(&mut title);
                let _ = core.CanGoBack(&mut back);
                let _ = core.CanGoForward(&mut forward);
            }
            let _ = send.send((take_pwstr(title), back.as_bool(), forward.as_bool(), zoom));
        });
        let nothing = (String::new(), false, false, 1.0);
        if asked.is_err() { return nothing; }
        tokio::time::timeout(std::time::Duration::from_secs(3), receive).await.ok().and_then(Result::ok).unwrap_or(nothing)
    }

    pub fn act(view: &Webview, action: String, text: String) -> Result<(), String> {
        with(view, move |core| unsafe {
            match action.as_str() {
                "devtools" => core.OpenDevToolsWindow(),
                "suspend" => {
                    let mut playing = BOOL::default();
                    core.cast::<ICoreWebView2_8>()?.IsDocumentPlayingAudio(&mut playing)?;
                    if playing.as_bool() { return Ok(()); }
                    // Refused while visible; showing it again wakes it up.
                    core.cast::<ICoreWebView2_3>()?.TrySuspend(&TrySuspendCompletedHandler::create(Box::new(|_, _| Ok(()))))
                }
                _ => {
                    let find = core.cast::<ICoreWebView2_28>()?.Find()?;
                    match action.as_str() {
                        "find-next" => find.FindNext(),
                        "find-previous" => find.FindPrevious(),
                        _ if text.is_empty() => find.Stop(),
                        _ => {
                            let options = core.cast::<ICoreWebView2_2>()?.Environment()?.cast::<ICoreWebView2Environment15>()?.CreateFindOptions()?;
                            options.SetFindTerm(&HSTRING::from(text))?;
                            options.SetShouldHighlightAllMatches(true)?;
                            options.SetSuppressDefaultFindDialog(true)?;
                            find.Start(&options, &FindStartCompletedHandler::create(Box::new(|_| Ok(()))))
                        }
                    }
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn web(text: &str) -> Option<String> { match target(text, false) { Ok(Target::Web(url)) => Some(url.to_string()), _ => None } }

    #[test]
    fn addresses_are_understood_the_way_people_type_them() {
        assert_eq!(web("localhost:5173").unwrap(), "http://localhost:5173/");
        assert_eq!(web("127.0.0.1:8080/x?y=1").unwrap(), "http://127.0.0.1:8080/x?y=1");
        assert_eq!(web(" example.com/page ").unwrap(), "https://example.com/page");
        assert_eq!(web("https://example.com/#a").unwrap(), "https://example.com/#a");
        for bad in ["", "hello", "two words.com", "javascript:alert(1)", "data:text/html,x", "example.com:port", "no-such-file.html", "C:/no/such/file.html", "file:///C:/no/such.html", "http://preview.p123.localhost/"] {
            assert!(target(bad, false).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_website_never_gets_files_even_after_a_file_was_open() {
        let folder = std::env::temp_dir().join(format!("tesaworks-preview-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("page.html");
        std::fs::write(&file, "private").unwrap();
        let local = Local::open(&file, false).unwrap();
        let (address, host) = (local.address(), local.host.clone());
        let previews = Previews::default();
        previews.lock().insert("browser-a".into(), Session { files: vec![local], on_file: true, ..Default::default() });
        previews.lock().insert("browser-b".into(), Session::default());
        let ask = |label: &str, host: &str, headers: &[(&str, &str)]| {
            let mut request = http::Request::builder().uri(format!("preview://{host}/page.html"));
            for (name, value) in headers { request = request.header(*name, *value); }
            previews.reply(label, &request.body(vec![]).unwrap()).status
        };
        assert_eq!(ask("browser-a", &host, &[]), 200);
        assert_eq!(ask("browser-a", &host, &[("origin", address.as_str()), ("referer", address.as_str())]), 200);
        assert_eq!(ask("browser-a", "p0.localhost", &[]), 403, "another folder");
        assert_eq!(ask("browser-b", &host, &[]), 403, "another panel");
        assert_eq!(ask("main", &host, &[]), 403);
        for header in ["origin", "referer"] { for value in ["https://evil.test/", "null", "http://preview.localhost/"] {
            assert_eq!(ask("browser-a", &host, &[(header, value)]), 403, "{header}: {value}");
        } }
        let web: Url = "https://evil.test/".parse().unwrap();
        assert!(previews.navigates("browser-a", &web));
        assert_eq!(ask("browser-a", &host, &[]), 403, "the panel shows a website now");
        assert!(previews.navigates("browser-a", &address), "Back returns to the file");
        assert_eq!(ask("browser-a", &host, &[]), 200);
        assert!(previews.navigates("browser-a", &"mailto:a@example.com".parse().unwrap()));
        assert!(!previews.navigates("browser-a", &"javascript:alert(1)".parse().unwrap()));
        assert_eq!(ask("browser-a", &host, &[]), 200, "a mail link or a refused address leaves the page as it is");
        // A file from another folder in the same panel, then Back.
        std::fs::create_dir_all(folder.join("second")).unwrap();
        std::fs::write(folder.join("second/page.html"), "<h1>Other</h1>").unwrap();
        let second = Local::open(&folder.join("second/page.html"), false).unwrap();
        let (next, next_host) = (second.address(), second.host.clone());
        previews.lock().get_mut("browser-a").unwrap().add(second);
        assert_eq!((ask("browser-a", &next_host, &[]), ask("browser-a", &host, &[])), (200, 403), "only the folder on screen");
        assert!(previews.navigates("browser-a", &address));
        assert_eq!((ask("browser-a", &next_host, &[]), ask("browser-a", &host, &[])), (403, 200));
        assert!(previews.navigates("browser-a", &next));
        for bad in ["file:///C:/Windows/win.ini", "javascript:alert(1)", "data:text/html,x", "http://preview.p0.localhost/page.html", "tauri://localhost/"] {
            assert!(!previews.navigates("browser-b", &bad.parse().unwrap()), "{bad}");
        }
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn saved_addresses_hold_no_secrets() {
        assert_eq!(saved(&"https://u:p@example.com/page?token=1#x".parse().unwrap()), "https://example.com/page");
        assert_eq!(saved(&"https://example.com/oauth/callback?code=1".parse().unwrap()), "https://example.com/");
    }

    #[test]
    fn switching_agents_off_removes_the_tool() {
        preview_agents(Agents::Off);
        assert!(definitions().is_empty());
        preview_agents(Agents::Ask);
        assert_eq!(definitions()[0]["name"], "open_preview");
    }
}
