//! Panel-owned process suspension. Transcripts and session identities are retained.
use std::{collections::{HashMap, HashSet}, path::PathBuf, sync::{Arc, Mutex, atomic::Ordering}, time::Duration};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use crate::pty::{claude_waits, manager::{PtyManager, Rest}, PromptBox};
use crate::system::processes::{self, Kind};

#[derive(Default)]
pub struct HibernationState {
    sleeping: Mutex<HashSet<String>>,
    /// One per panel: a slow agent must not hold up the others.
    gates: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}
impl HibernationState {
    fn gate(&self, id: &str) -> Arc<tokio::sync::Mutex<()>> { self.gates.lock().unwrap().entry(id.into()).or_default().clone() }
}

/// Why a panel stays awake although nobody has used it for a while.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Awake {
    Working,
    /// A question or menu is open in its terminal.
    Question,
    /// Unsent text.
    Draft,
    /// A message from another panel waits there.
    Message,
    /// It planned to go on by itself later.
    Planned,
    Server,
    Program,
    /// Its screen does not tell. Only other proof of rest may let it sleep.
    Unclear,
}
impl Awake {
    fn explain(self) -> &'static str {
        match self {
            Awake::Question => "A question is open in this panel. Answer it before hibernating.",
            Awake::Draft => "This panel may hold unsent text. Send or clear it (Ctrl+C) before hibernating.",
            Awake::Message => "A message from another panel is waiting here. Let it in before hibernating.",
            _ => "This panel is working or waiting for an answer. Finish or stop its turn before hibernating.",
        }
    }
}

/// `quiet_for`: how long the terminal must have been silent.
fn terminal_says(rest: &Rest, quiet_for: Duration) -> Option<Awake> {
    match rest.shown {
        _ if rest.waiting > 0 => Some(Awake::Message),
        PromptBox::Text => Some(Awake::Draft),
        PromptBox::Menu => Some(Awake::Question),
        PromptBox::Unknown if rest.typed => Some(Awake::Draft),
        _ if rest.quiet_for < quiet_for => Some(Awake::Working),
        PromptBox::Unknown => Some(Awake::Unclear),
        PromptBox::Empty => None,
    }
}

/// Which of these panels should stay awake, and why. The others may sleep.
fn keeping_awake(app: &AppHandle, ids: &[String], quiet_for: Duration) -> HashMap<String, Awake> {
    let terminals = app.state::<PtyManager>();
    let mut found = HashMap::new();
    for id in ids {
        let rest = crate::pty::manager::rest(&terminals, id);
        let mut reason = if ensure_idle(app, id).is_err() { Some(Awake::Working) } else { rest.as_ref().and_then(|rest| terminal_says(rest, quiet_for)) };
        if matches!(reason, None | Some(Awake::Unclear)) {
            let session = app.try_state::<crate::panelbus::PanelBus>().and_then(|bus| bus.with_registry(|r| r.get(id)
                .filter(|p| p.provider.as_deref().unwrap_or("claude") == "claude").and_then(|p| Some((p.cwd.clone(), p.session_id.clone()?)))));
            if let Some((cwd, session)) = session {
                let transcript = crate::util::claude_paths::session_file_path(&cwd, &session);
                let now = crate::activity::model::now();
                let since = rest.map_or(0, |rest| now - rest.running_for.as_millis() as i64);
                if claude_waits::agents_at_work(&transcript, quiet_for) { reason = Some(Awake::Working); }
                else if claude_waits::planned(&transcript, since, now) { reason = Some(Awake::Planned); }
            }
        }
        if let Some(reason) = reason { found.insert(id.clone(), reason); }
    }
    // One look at all processes, and only if a panel could sleep otherwise.
    if ids.iter().any(|id| matches!(found.get(id), None | Some(Awake::Unclear))) {
        for (id, kind) in processes::ending_with_panels(app) {
            if ids.contains(&id) && matches!(found.get(&id), None | Some(Awake::Unclear)) {
                found.insert(id, if kind == Kind::Server { Awake::Server } else { Awake::Program });
            }
        }
    }
    found
}

#[tauri::command]
pub async fn panels_keeping_awake(ids: Vec<String>, minutes: f64, app: AppHandle) -> Result<HashMap<String, Awake>, String> {
    let quiet_for = Duration::from_secs_f64(minutes.clamp(0., 60. * 24. * 30.) * 60.);
    tauri::async_runtime::spawn_blocking(move || keeping_awake(&app, &ids, quiet_for)).await.map_err(|e| e.to_string())
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelPreview {
    pub text: String,
    pub terminal: bool,
    pub font_size: Option<f32>,
    pub font_family: Option<String>,
}

fn preview_path(id: &str) -> Result<PathBuf, String> {
    let id = uuid::Uuid::parse_str(id).map_err(|_| "Invalid panel preview ID")?;
    Ok(crate::app_paths::data_dir().join("panel-previews").join(format!("{id}.json")))
}

fn validate_preview(preview: &PanelPreview) -> Result<(), String> {
    if preview.text.len() > 256 * 1024 || preview.font_family.as_ref().is_some_and(|s| s.len() > 256)
        || preview.font_size.is_some_and(|s| !s.is_finite() || !(8.0..=72.0).contains(&s)) {
        return Err("Panel preview is too large or invalid".into());
    }
    Ok(())
}

pub fn ensure_awake(app: &AppHandle, id: &str) -> Result<(), String> {
    if app.try_state::<HibernationState>().is_some_and(|s| s.sleeping.lock().unwrap().contains(id)) {
        return Err("This panel is hibernating. Use Wake panel in TesaWorks to resume it.".into());
    }
    Ok(())
}

fn ensure_idle(app: &AppHandle, id: &str) -> Result<(), String> {
    let reported_busy = app.try_state::<crate::panelbus::PanelBus>().is_some_and(|bus|
        bus.with_registry(|r| r.get(id).is_some_and(|p| p.busy || p.awaiting_user)));
    let codex_busy = app.state::<crate::codex::CodexManager>().client(id).is_ok_and(|client|
        client.busy.load(Ordering::Acquire) || !client.requests.lock().unwrap().is_empty());
    let fastsh_busy = app.try_state::<crate::fastsh::Fastsh>().is_some_and(|s| s.busy(id));
    if reported_busy || codex_busy || fastsh_busy || app.state::<crate::stream::manager::StreamJsonManager>().has_pending_turn(id) {
        return Err(Awake::Working.explain().into());
    }
    Ok(())
}

#[tauri::command]
pub async fn panel_hibernate(id: String, preview_id: String, preview: PanelPreview, app: AppHandle,
    state: tauri::State<'_, HibernationState>) -> Result<(), String> {
    validate_preview(&preview)?;
    let path = preview_path(&preview_id)?;
    let gate = state.gate(&id);
    let _guard = gate.lock().await;
    ensure_idle(&app, &id)?;
    // The last look, right before the program ends: text typed a moment ago counts.
    if let Some(reason) = crate::pty::manager::rest(&app.state(), &id).and_then(|rest| terminal_says(&rest, Duration::ZERO)).filter(|r| *r != Awake::Unclear) {
        return Err(reason.explain().into());
    }
    // Persist first: a write failure must leave a live panel untouched.
    std::fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    std::fs::write(&path, serde_json::to_vec(&preview).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    state.sleeping.lock().unwrap().insert(id.clone());
    let result = async {
        // Each manager owns its child tree, including per-panel MCP children.
        // Closing an app-server alone would leave its terminal client alive.
        crate::pty::manager::pty_kill(id.clone(), app.clone(), app.state()).await?;
        // Ask only the manager that runs this panel. The others could be busy
        // starting a slow agent of another panel.
        if app.state::<crate::stream::manager::StreamJsonManager>().panel_ids().contains(&id) {
            crate::stream::manager::stream_kill(id.clone(), app.clone(), app.state()).await?;
        }
        if app.state::<crate::codex::CodexManager>().panel_ids().contains(&id) {
            crate::codex::codex_close(id.clone(), app.clone(), app.state()).await?;
        }
        if app.state::<crate::opencode::OpenCodeManager>().panel_ids().contains(&id) {
            crate::opencode::opencode_close(id.clone(), app.clone(), app.state()).await?;
        }
        if app.state::<crate::antigravity::AntigravityManager>().panel_ids().contains(&id) {
            crate::antigravity::antigravity_close(id.clone(), app.clone(), app.state()).await?;
        }
        Ok::<(), String>(())
    }.await;
    if result.is_err() { state.sleeping.lock().unwrap().remove(&id); }
    result
}

#[tauri::command]
pub async fn panel_wake(id: String, state: tauri::State<'_, HibernationState>) -> Result<(), String> {
    let gate = state.gate(&id);
    let _guard = gate.lock().await;
    state.sleeping.lock().unwrap().remove(&id);
    // The renderer reconnects using the saved provider session ID. No prompt is sent.
    Ok(())
}

#[tauri::command]
pub fn panel_hibernation_restore(ids: Vec<String>, state: tauri::State<'_, HibernationState>) {
    state.sleeping.lock().unwrap().extend(ids);
}

#[tauri::command]
pub async fn panel_preview_read(preview_id: String) -> Result<PanelPreview, String> {
    let path = preview_path(&preview_id)?;
    let metadata = tokio::fs::metadata(&path).await.map_err(|e| e.to_string())?;
    if metadata.len() > 2 * 1024 * 1024 { return Err("Invalid panel preview".into()); }
    let preview = serde_json::from_slice(&tokio::fs::read(path).await.map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    validate_preview(&preview)?;
    Ok(preview)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preview_paths_cannot_escape_app_storage() {
        for id in ["../settings", "C:\\Users\\ady\\file", "", "abcd.json"] { assert!(preview_path(id).is_err()); }
        assert!(preview_path(&uuid::Uuid::new_v4().to_string()).unwrap().starts_with(crate::app_paths::data_dir().join("panel-previews")));
    }
    #[test]
    fn a_terminal_rests_only_with_an_empty_box_and_after_enough_silence() {
        let hour = Duration::from_secs(3600);
        let rest = |shown, typed, waiting, minutes: u64| Rest { shown, typed, waiting, quiet_for: Duration::from_secs(minutes * 60), running_for: hour * 9 };
        assert_eq!(terminal_says(&rest(PromptBox::Empty, false, 0, 61), hour), None);
        // Text that was typed and removed again leaves an empty box.
        assert_eq!(terminal_says(&rest(PromptBox::Empty, true, 0, 61), hour), None);
        assert_eq!(terminal_says(&rest(PromptBox::Empty, false, 0, 59), hour), Some(Awake::Working));
        assert_eq!(terminal_says(&rest(PromptBox::Text, false, 0, 61), hour), Some(Awake::Draft));
        assert_eq!(terminal_says(&rest(PromptBox::Menu, false, 0, 61), hour), Some(Awake::Question));
        assert_eq!(terminal_says(&rest(PromptBox::Unknown, true, 0, 61), hour), Some(Awake::Draft));
        assert_eq!(terminal_says(&rest(PromptBox::Unknown, false, 0, 61), hour), Some(Awake::Unclear));
        assert_eq!(terminal_says(&rest(PromptBox::Empty, false, 1, 61), hour), Some(Awake::Message));
    }

    #[test]
    fn previews_are_bounded_and_plain_data() {
        let mut preview = PanelPreview { text: "A conversation".into(), terminal: true, font_size: Some(14.), font_family: None };
        assert!(validate_preview(&preview).is_ok());
        preview.text = "x".repeat(256 * 1024 + 1);
        assert!(validate_preview(&preview).is_err());
        preview.text.clear(); preview.font_size = Some(f32::INFINITY);
        assert!(validate_preview(&preview).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn process_cleanup_releases_owned_mcp_children() {
        use std::{io::{BufRead, BufReader}, os::windows::process::CommandExt, process::{Command, Stdio}, time::Duration};
        // Isolated stand-ins for an agent and its stdio MCP server. Never target
        // any process belonging to the user's running TesaWorks workspace.
        let mut parent = Command::new("powershell.exe")
            .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
                "$child = Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 60' -WindowStyle Hidden -PassThru; [Console]::WriteLine($child.Id); Start-Sleep -Seconds 60"])
            .creation_flags(0x0800_0000).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
        struct OwnedTree(u32);
        impl Drop for OwnedTree { fn drop(&mut self) { crate::util::proc::kill_tree(self.0); } }
        let _cleanup = OwnedTree(parent.id());
        let stdout = parent.stdout.take().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || { let _ = tx.send(BufReader::new(stdout).lines().next()); });
        let child_id: u32 = rx.recv_timeout(Duration::from_secs(10)).unwrap().unwrap().unwrap().trim().parse().unwrap();
        let child_pid = sysinfo::Pid::from_u32(child_id);
        let mut system = sysinfo::System::new();
        system.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[child_pid]), true);
        assert!(system.process(child_pid).is_some(), "MCP fixture must start before testing cleanup");
        crate::util::proc::kill_tree(parent.id());
        parent.wait().unwrap();
        for _ in 0..50 {
            system.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[child_pid]), true);
            if system.process(child_pid).is_none() { return; }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("Panel cleanup left an owned MCP child alive");
    }
}
