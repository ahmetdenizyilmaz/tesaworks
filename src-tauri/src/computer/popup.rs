//! A small window above every other app, for what computer control needs from
//! the person: permission while TesaWorks is not in front, and the questions of
//! `computer_ask`, where the app being worked on must stay visible.
//!
//! It never takes the keyboard by itself: somebody may be typing elsewhere.
use super::desk::{Desk, Reply};
use serde_json::Value;
use std::sync::{atomic::{AtomicBool, Ordering}, Mutex, MutexGuard};
use tauri::{utils::config::Color, AppHandle, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder, WindowEvent};

const PREFIX: &str = "computer-popup-";
const WIDTH: f64 = 420.0;
const MARGIN: f64 = 20.0;

#[derive(Default)]
struct Shown {
    /// What it is about, and the window's label.
    now: Option<(String, String)>,
    /// A permission request whose window was closed: the dialog in TesaWorks still has it.
    dismissed: Option<String>,
    count: u64,
}
static SHOWN: Mutex<Option<Shown>> = Mutex::new(None);
/// Automatic tests keep the window off the screen of whoever is working there.
pub static VISIBLE: AtomicBool = AtomicBool::new(true);
/// Their hidden main window is never in front, so they say whether it is.
pub static FRONT: Mutex<Option<bool>> = Mutex::new(None);

fn shown() -> MutexGuard<'static, Option<Shown>> {
    let mut shown = SHOWN.lock().unwrap_or_else(|e| e.into_inner());
    shown.get_or_insert_with(Shown::default);
    shown
}

pub fn open() -> bool {
    shown().as_ref().is_some_and(|s| s.now.is_some())
}

/// The only commands this window may call.
pub fn may_call(label: &str, command: &str) -> bool {
    label.starts_with(PREFIX) && ["computer_control_answer", "computer_question_answer"].contains(&command)
}

/// Make the window match: open, replace or close it. The lock is never held
/// while a window is made or closed, because its events arrive on another thread.
pub fn show(app: &AppHandle, wanted: Option<(String, Value)>) {
    let wanted = wanted.filter(|(_, data)| data["kind"] != "request" || !in_front(app));
    let (old, label) = {
        let mut guard = shown();
        let state = guard.as_mut().unwrap();
        let key = wanted.as_ref().map(|(key, _)| key);
        if state.now.as_ref().map(|(key, _)| key) == key || (key.is_some() && state.dismissed.as_ref() == key) { return; }
        state.count += 1;
        let label = format!("{PREFIX}{}", state.count);
        (std::mem::replace(&mut state.now, key.map(|key| (key.clone(), label.clone()))), label)
    };
    if let Some((_, old)) = old { destroy(app, &old); }
    let Some((_, data)) = wanted else { return };
    let made = build(app, &label, &data);
    if let Err(error) = &made { eprintln!("[computer] the question window could not open: {error}"); }
    let mut guard = shown();
    let state = guard.as_mut().unwrap();
    let current = state.now.as_ref().is_some_and(|(_, now)| *now == label);
    if made.is_err() && current { state.now = None; }
    drop(guard);
    // Answered or taken back while it was opening.
    if !current { destroy(app, &label); }
}

/// The main window is gone: do not keep the app alive for a question.
pub fn close(app: &AppHandle) {
    let old = shown().as_mut().and_then(|s| s.now.take());
    if let Some((_, label)) = old { destroy(app, &label); }
}

fn destroy(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) { let _ = window.destroy(); }
}

/// Not `is_focused`: that is false while the keyboard is in the page itself,
/// which is a window of its own inside ours.
fn in_front(app: &AppHandle) -> bool {
    if let Some(front) = *FRONT.lock().unwrap_or_else(|e| e.into_inner()) { return front; }
    let Some(main) = app.get_webview_window("main") else { return false };
    #[cfg(windows)]
    return main.hwnd().is_ok_and(|window| window == unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() });
    #[cfg(not(windows))]
    main.is_focused().unwrap_or(false)
}

fn height(data: &Value) -> f64 {
    let lines = |text: &str, width: usize| text.lines().map(|l| 1 + l.chars().count() / width).sum::<usize>() as f64;
    let text = |key: &str| data[key].as_str().unwrap_or("");
    let note = if text("field").is_empty() && data["kind"] != "request" { 0.0 } else { 54.0 };
    let choices = data["choices"].as_array().map_or(0.0, |c| c.len() as f64 * 42.0);
    let frame = if data["kind"] == "request" { 116.0 } else { 160.0 };
    (frame + lines(text("text"), 46) * 21.0 + note + choices).min(640.0)
}

fn build(app: &AppHandle, label: &str, data: &Value) -> Result<(), String> {
    let title = if data["kind"] == "request" { "TesaWorks: permission" } else { "TesaWorks: question" };
    let height = height(data);
    let window = WebviewWindowBuilder::new(app, label, WebviewUrl::App("ask.html".into()))
        .title(title).inner_size(WIDTH, height).resizable(false).maximizable(false).minimizable(false)
        .always_on_top(true).focused(false).visible(false).background_color(Color(0x15, 0x16, 0x1d, 0xff))
        .initialization_script(format!("window.__ask = {data};"))
        .build().map_err(|e| e.to_string())?;
    // Lower right corner of the screen in use, above the taskbar.
    let screen = app.cursor_position().ok().and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    if let (Some(screen), Ok(size)) = (screen, window.outer_size()) {
        let (area, margin) = (screen.work_area(), (MARGIN * screen.scale_factor()) as i32);
        let _ = window.set_position(PhysicalPosition::new(
            area.position.x + area.size.width as i32 - size.width as i32 - margin,
            area.position.y + area.size.height as i32 - size.height as i32 - margin));
    }
    let (handle, name) = (app.clone(), label.to_owned());
    window.on_window_event(move |event| if matches!(event, WindowEvent::CloseRequested { .. }) { closed(&handle, &name); });
    if VISIBLE.load(Ordering::Relaxed) {
        window.show().map_err(|e| e.to_string())?;
        let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
    Ok(())
}

/// Closed with its own X button.
fn closed(app: &AppHandle, label: &str) {
    let key = {
        let mut guard = shown();
        let state = guard.as_mut().unwrap();
        if !state.now.as_ref().is_some_and(|(_, now)| now == label) { return; }
        let key = state.now.take().unwrap().0;
        state.dismissed = Some(key.clone());
        key
    };
    if let Some(id) = key.strip_prefix("question-").and_then(|id| id.parse().ok()) {
        let _ = app.state::<Desk>().reply(id, Reply::Skipped);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_the_popup_may_answer_and_it_may_do_nothing_else() {
        assert!(may_call("computer-popup-3", "computer_question_answer") && may_call("computer-popup-3", "computer_control_answer"));
        assert!(!may_call("computer-popup-3", "computer_control_configure") && !may_call("computer-popup-3", "pty_write"));
        for other in ["main", "browser-computer-popup-3", "workspace-1", ""] { assert!(!may_call(other, "computer_question_answer"), "{other}"); }
    }

    #[test]
    fn longer_questions_get_a_taller_window_within_limits() {
        let small = height(&json!({"kind":"question","text":"Code?","choices":[]}));
        let choices = height(&json!({"kind":"question","text":"Which?","choices":["a","b","c"]}));
        let long = height(&json!({"kind":"question","text":"x ".repeat(300),"choices":["a","b","c","d","e","f"]}));
        assert!(small < choices && choices < long && long <= 640.0);
    }
}
