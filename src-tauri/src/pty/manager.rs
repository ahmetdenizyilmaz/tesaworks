use portable_pty::{native_pty_system, CommandBuilder, PtySize, MasterPty};
use std::collections::HashMap;
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

use crate::util::claude_paths;
use super::input::TerminalInput;
use super::prompt_box::PromptBox;
use super::claude_background;

const BUFFER_MAX: usize = 1024 * 1024; // 1MB
const BUFFER_KEEP: usize = 512 * 1024; // 512KB on drain

/// Recent output of one terminal, enough to draw it again in a new window.
#[derive(Default)]
struct OutputBuffer {
    bytes: Vec<u8>,
    /// Bytes at the end that the page has not been sent yet.
    unsent: usize,
    /// Terminal modes (`ESC [ ? n h/l`) set in output that is no longer kept.
    modes: std::collections::BTreeMap<u16, bool>,
    last: Option<Instant>,
    /// The input box as it was read after that output, for one size.
    shown: Option<(Option<Instant>, (u16, u16), PromptBox)>,
}

impl OutputBuffer {
    fn push(&mut self, text: &str) {
        self.bytes.extend_from_slice(text.as_bytes());
        self.unsent += text.len();
        self.last = Some(Instant::now());
        // Drain if exceeds 1MB - keep last 512KB, from the start of a line so
        // that no escape sequence is cut in half.
        if self.bytes.len() > BUFFER_MAX {
            let from = self.bytes.len() - BUFFER_KEEP;
            let end = self.bytes[from..].iter().take(64 * 1024).position(|b| *b == b'\n').map_or(from, |n| from + n + 1);
            note_modes(&self.bytes[..end], &mut self.modes);
            self.bytes.drain(..end);
        }
    }

    /// Everything the page has been sent so far, as one self-contained text.
    fn replay(&self) -> String {
        let sent = self.bytes.len().saturating_sub(self.unsent);
        let mut text: String = self.modes.iter().map(|(mode, on)| format!("\x1b[?{mode}{}", if *on { 'h' } else { 'l' })).collect();
        text.push_str(&String::from_utf8_lossy(&self.bytes[..sent]));
        text
    }
}

fn note_modes(bytes: &[u8], modes: &mut std::collections::BTreeMap<u16, bool>) {
    let mut at = 0;
    while let Some(found) = bytes[at..].windows(3).position(|w| w == b"\x1b[?") {
        let start = at + found + 3;
        let len = bytes[start..].iter().take(64).take_while(|b| b.is_ascii_digit() || **b == b';').count();
        if let Some(on) = match bytes.get(start + len) { Some(b'h') => Some(true), Some(b'l') => Some(false), _ => None } {
            for mode in bytes[start..start + len].split(|b| *b == b';') {
                if let Some(mode) = std::str::from_utf8(mode).ok().and_then(|m| m.parse().ok()) { modes.insert(mode, on); }
            }
        }
        at = start + len;
    }
}

pub struct PtyInstance {
    #[allow(dead_code)]
    master: Box<dyn MasterPty + Send>,
    /// Handle to the spawned claude process — required to actually kill it.
    child: Box<dyn portable_pty::Child + Send + Sync>,
    input: Arc<TerminalInput>,
    output_buffer: Arc<Mutex<OutputBuffer>>,
    kill_flag: Arc<Mutex<bool>>,
    suppress_events: Arc<AtomicBool>,
    /// Nobody can see this terminal, so its output may arrive in fewer pieces.
    hidden: Arc<AtomicBool>,
    started: Instant,
    size: Option<PtySize>,
    // Revokes the hook credential and removes its settings on close/restart.
    _claude_session: Option<super::claude_session::Registration>,
    claude_background: Option<claude_background::Owner>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyCapabilities {
    #[serde(skip_serializing_if = "Option::is_none")]
    windows_pty: Option<WindowsPty>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowsPty {
    backend: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    build_number: Option<u32>,
}

/// portable-pty uses ConPTY on Windows. Give xterm the host's real build so
/// row growth and line wrapping follow the same rules as the native console.
#[tauri::command]
pub fn pty_capabilities() -> PtyCapabilities {
    #[cfg(windows)]
    let windows_pty = Some(WindowsPty {
        backend: "conpty",
        build_number: sysinfo::System::kernel_version().and_then(|v| v.parse().ok()),
    });
    #[cfg(not(windows))]
    let windows_pty = None;
    PtyCapabilities { windows_pty }
}

fn kill_instance(instance: &mut PtyInstance) {
    instance.input.close();
    if let Ok(mut flag) = instance.kill_flag.lock() {
        *flag = true;
    }
    // Tree-kill first: a claude.cmd shim spawns node.exe children that a
    // plain kill() would orphan.
    if !matches!(instance.child.try_wait(), Ok(Some(_))) {
        if let Some(pid) = instance.child.process_id() {
            crate::util::proc::kill_tree(pid);
        }
        let _ = instance.child.kill();
    }
}

#[derive(Clone)]
pub struct PtyManager {
    instances: Arc<Mutex<HashMap<String, PtyInstance>>>,
    pub claude_sessions: super::claude_session::ClaudeSessions,
    panel_gates: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
    closing: Arc<AtomicBool>,
    /// Background workers of closed terminals that Claude has not stopped yet.
    unstopped: Arc<Mutex<Vec<claude_background::Owner>>>,
}

impl PtyManager {
    pub fn new() -> Self {
        Self {
            instances: Arc::new(Mutex::new(HashMap::new())),
            claude_sessions: Default::default(),
            panel_gates: Default::default(),
            closing: Default::default(),
            unstopped: Default::default(),
        }
    }

    /// The running process of every panel, for the background process list.
    pub fn panel_ids(&self) -> Vec<String> { self.instances.lock().unwrap_or_else(|e| e.into_inner()).keys().cloned().collect() }
    pub fn process_ids(&self) -> Vec<(u32, String)> {
        self.instances.lock().map(|instances| instances.iter()
            .filter_map(|(id, i)| Some((i.child.process_id()?, id.clone()))).collect()).unwrap_or_default()
    }

    fn gate(&self, id: &str) -> Result<Arc<Mutex<()>>, String> {
        Ok(self.panel_gates.lock().map_err(|e| e.to_string())?
            .entry(id.into()).or_default().clone())
    }

    // Called with this panel's gate held. Do not hold the shared instance map
    // during CLI I/O: other terminals must stay responsive while one closes.
    fn stop_panel(&self, id: &str) -> Result<(), String> {
        let instance = self.instances.lock().map_err(|e| e.to_string())?.remove(id);
        if let Some(mut instance) = instance {
            let stopped = claude_background::stop_owned(instance.claude_background.iter().cloned().collect());
            // The panel is gone for the person, so its program must go as well,
            // also when Claude is too slow to answer about its worker.
            kill_instance(&mut instance);
            if let (Err(error), Some(owner)) = (stopped, instance.claude_background.take()) {
                eprintln!("[claude close] {error}");
                self.stop_later(owner);
            }
        }
        Ok(())
    }

    /// Stop a panel's terminal from another manager. Waits for its start or stop.
    pub fn stop(&self, id: &str) -> Result<(), String> {
        let gate = self.gate(id)?;
        let _guard = gate.lock().map_err(|e| e.to_string())?;
        self.stop_panel(id)
    }

    fn stop_later(&self, owner: claude_background::Owner) {
        if let Ok(mut list) = self.unstopped.lock() { list.push(owner); }
        let manager = self.clone();
        std::thread::spawn(move || for wait in [10, 60] {
            std::thread::sleep(Duration::from_secs(wait));
            if manager.closing.load(Ordering::Acquire) || manager.retry_unstopped() { return; }
        });
    }

    /// True when nothing is left to stop.
    fn retry_unstopped(&self) -> bool {
        let owners = self.unstopped.lock().map(|mut list| std::mem::take(&mut *list)).unwrap_or_default();
        for owner in owners {
            // Opened again meanwhile: the worker belongs to that panel now.
            let ids = owner.ids.lock().map(|ids| ids.clone()).unwrap_or_default();
            let used = self.instances.lock().is_ok_and(|instances| instances.values().filter_map(|i| i.claude_background.as_ref())
                .any(|other| other.ids.lock().is_ok_and(|other| !other.is_disjoint(&ids))));
            if !used && claude_background::stop_owned(vec![owner.clone()]).is_err() {
                if let Ok(mut list) = self.unstopped.lock() { list.push(owner); }
            }
        }
        self.unstopped.lock().map_or(true, |list| list.is_empty())
    }

    /// Attached workers are separate from their PTY clients. Keep ownership
    /// records alive until both supervisor cleanup and tree termination finish.
    pub fn kill_all(&self) {
        self.closing.store(true, Ordering::Release);
        let gates: Vec<_> = self.panel_gates.lock().map(|gates| gates.values().cloned().collect()).unwrap_or_default();
        let mut instances: Vec<_> = self.instances.lock()
            .map(|mut instances| instances.drain().map(|(_, instance)| instance).collect()).unwrap_or_default();
        let owners = instances.iter().filter_map(|i| i.claude_background.clone())
            .chain(self.unstopped.lock().map(|mut list| std::mem::take(&mut *list)).unwrap_or_default()).collect();
        std::thread::scope(|scope| {
            scope.spawn(move || {
                if let Err(error) = claude_background::stop_owned(owners) {
                    eprintln!("[claude shutdown] {error}");
                }
            });
            let mut roots = Vec::new();
            for instance in &mut instances {
                instance.suppress_events.store(true, Ordering::Release);
                if matches!(instance.child.try_wait(), Ok(None)) {
                    roots.extend(instance.child.process_id());
                }
            }
            crate::util::proc::kill_trees(&roots);
            for instance in &mut instances {
                // The child handles also give us a per-process fallback.
                kill_instance(instance);
            }
        });
        // install_pair checks closing under the map lock and reaps any
        // concurrent spawn. Wait for those operations after the bulk stop.
        for gate in gates {
            drop(gate.lock());
        }
    }
}

#[cfg(test)]
mod background_tests {
    use super::*;

    #[test]
    fn an_old_terminal_does_not_end_its_replacement() {
        let (old, new): (Arc<AtomicBool>, Arc<AtomicBool>) = Default::default();
        assert_eq!(exited(Some(&old), &old), Some(false), "it ended by itself");
        assert_eq!(exited(None, &old), Some(true), "it was stopped");
        assert_eq!(exited(Some(&new), &old), None);
    }

    #[test]
    fn attach_omits_all_new_session_configuration() {
        let args = build_claude_args(&Some("opus".into()), true,
            &Some("bypassPermissions".into()), &Some(vec!["Read".into()]),
            &Some("prompt".into()), &Some(SessionArg::Attach("b0b7f16f".into())),
            &Some("user-mcp.json".into()), &Some("panel-mcp.json".into()));
        assert_eq!(args, ["attach", "b0b7f16f"]);
        let resumed = build_claude_args(&Some("opus".into()), true, &None, &None, &None,
            &Some(SessionArg::Resume("saved-session".into())), &None, &Some("panel-mcp.json".into()));
        assert!(resumed.windows(2).any(|a| a == ["--resume", "saved-session"]));
        assert!(resumed.contains(&"--dangerously-skip-permissions".into()));
        assert!(resumed.contains(&"--mcp-config".into()));
    }

    #[test]
    fn the_input_box_is_read_from_the_terminal_that_a_message_is_for() {
        let size = PtySize { rows: 10, cols: 40, pixel_width: 0, pixel_height: 0 };
        let pair = native_pty_system().openpty(size).unwrap();
        #[cfg(windows)]
        let mut cmd = { let mut cmd = CommandBuilder::new("cmd.exe"); cmd.args(["/d", "/c", "exit 0"]); cmd };
        #[cfg(not(windows))]
        let mut cmd = CommandBuilder::new("true");
        cmd.env("TESSERA_TEST", "1");
        let child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let input = Arc::new(TerminalInput::new(pair.master.take_writer().unwrap()));
        let output: Arc<Mutex<OutputBuffer>> = Default::default();
        let manager = PtyManager::new();
        manager.instances.lock().unwrap().insert("panel".into(), PtyInstance {
            master: pair.master, child, input: input.clone(), output_buffer: output.clone(),
            kill_flag: Default::default(), suppress_events: Default::default(), hidden: Default::default(), started: Instant::now(), size: Some(size),
            _claude_session: None, claude_background: None,
        });
        assert_eq!(prompt_box_of(&manager, "panel", &input), PromptBox::Unknown);
        let rule = "─".repeat(40);
        output.lock().unwrap().push(&format!("\x1b[1;1H{rule}\x1b[2;1H❯ draft\x1b[3;1H{rule}"));
        assert_eq!(prompt_box_of(&manager, "panel", &input), PromptBox::Text);
        output.lock().unwrap().push("\x1b[2;1H❯\x1b[K");
        assert_eq!(prompt_box_of(&manager, "panel", &input), PromptBox::Empty);
        // A restarted terminal is another process: never read for the old one.
        let old = Arc::new(TerminalInput::new(Box::new(std::io::sink())));
        assert_eq!(prompt_box_of(&manager, "panel", &old), PromptBox::Unknown);
        assert_eq!(prompt_box_of(&manager, "closed", &input), PromptBox::Unknown);
        let at_rest = rest(&manager, "panel").unwrap();
        assert!(at_rest.shown == PromptBox::Empty && !at_rest.typed && at_rest.waiting == 0 && at_rest.quiet_for < Duration::from_secs(5));
        assert!(rest(&manager, "closed").is_none());
        manager.stop_panel("panel").unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn closing_a_panel_and_exiting_both_stop_its_background_worker() {
        let dir = std::env::temp_dir().join(format!("tessera-pty-lifecycle-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("claude.cmd");
        let log = dir.join("calls.log");
        let sid = "11111111-1111-4111-8111-111111111111";
        let env = Some(HashMap::from([("TESSERA_FAKE_LOG".into(), log.to_string_lossy().into_owned())]));
        for (app_exit, answers) in [(false, true), (true, true), (false, false)] {
            // A Claude that cannot stop its worker must not keep the closed terminal running.
            std::fs::write(&exe, format!("@echo off\r\necho %*>>\"%TESSERA_FAKE_LOG%\"\r\nif \"%1\"==\"agents\" echo [{{\"kind\":\"background\",\"id\":\"11111111\",\"sessionId\":\"{sid}\"}}]\r\nif \"%1\"==\"stop\" exit /b {}\r\nexit /b 0\r\n", i32::from(!answers))).unwrap();
            let manager = PtyManager::new();
            let pair = native_pty_system().openpty(PtySize { rows: 10, cols: 40, pixel_width: 0, pixel_height: 0 }).unwrap();
            let mut cmd = CommandBuilder::new("cmd.exe");
            if answers { cmd.args(["/d", "/c", "exit 0"]); } else { cmd.args(["/d", "/c", "ping -n 60 127.0.0.1"]); }
            let child = pair.slave.spawn_command(cmd).unwrap();
            let pid = child.process_id().unwrap();
            drop(pair.slave);
            let input = Arc::new(TerminalInput::new(pair.master.take_writer().unwrap()));
            let owner = claude_background::Owner {
                client: claude_background::Client::new(exe.clone(), dir.clone(), &env),
                ids: Arc::new(Mutex::new(std::collections::HashSet::from([sid.to_string()]))),
            };
            manager.instances.lock().unwrap().insert("test-panel".into(), PtyInstance {
                master: pair.master, child, input, output_buffer: Default::default(),
                kill_flag: Default::default(), suppress_events: Default::default(), hidden: Default::default(), started: Instant::now(), size: None,
                _claude_session: None, claude_background: Some(owner),
            });
            if app_exit { manager.kill_all(); } else { manager.stop_panel("test-panel").unwrap(); }
            assert!(manager.instances.lock().unwrap().is_empty());
            assert_eq!(manager.closing.load(Ordering::Acquire), app_exit);
            if !answers {
                let mut system = sysinfo::System::new();
                let pid = sysinfo::Pid::from_u32(pid);
                system.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[pid]), true);
                assert!(system.process(pid).is_none(), "the closed terminal still runs");
                assert!(!manager.retry_unstopped());
                assert_eq!(manager.unstopped.lock().unwrap().len(), 1);
                std::fs::write(&exe, "@echo off\r\necho []\r\nexit /b 0\r\n").unwrap();
                assert!(manager.retry_unstopped());
            }
        }
        let calls = std::fs::read_to_string(&log).unwrap();
        assert_eq!(calls.lines().filter(|line| *line == "stop 11111111").count(), 4);
        std::fs::remove_file(exe).unwrap();
        std::fs::remove_file(log).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }
}

/// Which session flag to spawn with. `Resume` continues an existing JSONL;
/// `New` pins the id of a conversation that does not exist yet, so the panel
/// knows its session id without having to guess afterwards.
pub enum SessionArg {
    Resume(String),
    New(String),
    Attach(String),
}

fn build_claude_args(
    model: &Option<String>,
    dangerously_skip_permissions: bool,
    permission_mode: &Option<String>,
    allowed_tools: &Option<Vec<String>>,
    system_prompt: &Option<String>,
    session: &Option<SessionArg>,
    mcp_config_path: &Option<String>,
    panel_mcp_config: &Option<String>,
) -> Vec<String> {
    if let Some(SessionArg::Attach(id)) = session {
        // A live background worker already owns its settings and tools. Passing
        // resume/configuration flags makes Claude reject it as already running.
        return vec!["attach".into(), id.clone()];
    }
    let mut args: Vec<String> = Vec::new();

    if let Some(m) = model {
        if !m.is_empty() {
            args.push("--model".to_string());
            args.push(m.clone());
        }
    }

    if dangerously_skip_permissions {
        args.push("--dangerously-skip-permissions".to_string());
    }

    if let Some(pm) = permission_mode {
        if !pm.is_empty() && pm != "default" {
            args.push("--permission-mode".to_string());
            args.push(pm.clone());
        }
    }

    if let Some(tools) = allowed_tools {
        for tool in tools {
            if !tool.is_empty() {
                args.push("--allowedTools".to_string());
                args.push(tool.clone());
            }
        }
    }

    if let Some(sp) = system_prompt {
        if !sp.is_empty() {
            args.push("--append-system-prompt".to_string());
            args.push(sp.clone());
        }
    }

    match session {
        Some(SessionArg::Resume(sid)) => {
            args.push("--resume".to_string());
            args.push(sid.clone());
        }
        Some(SessionArg::New(sid)) => {
            args.push("--session-id".to_string());
            args.push(sid.clone());
        }
        Some(SessionArg::Attach(_)) => unreachable!(),
        None => {}
    }

    if let Some(mcp) = mcp_config_path {
        if !mcp.is_empty() {
            args.push("--mcp-config".to_string());
            args.push(mcp.clone());
        }
    }

    // The merged panel-bus + McpManager config (see stream/manager.rs for why
    // it is built at spawn time and why --strict-mcp-config is not used).
    if let Some(path) = panel_mcp_config {
        args.push("--mcp-config".to_string());
        args.push(path.clone());
        args.push("--allowedTools".to_string());
        args.push(crate::panelbus::spawn_config::allowed_tool_pattern());
    }

    if let Some(dir) = crate::panelbus::plugin::plugin_dir() {
        args.push("--plugin-dir".to_string());
        args.push(dir.to_string_lossy().to_string());
    }

    args
}

#[tauri::command]
pub async fn pty_spawn(
    id: String,
    cwd: String,
    cols: u16,
    rows: u16,
    model: Option<String>,
    dangerously_skip_permissions: Option<bool>,
    permission_mode: Option<String>,
    allowed_tools: Option<Vec<String>>,
    system_prompt: Option<String>,
    claude_session_id: Option<String>,
    mcp_config_path: Option<String>,
    claude_tools: Option<Vec<String>>,
    env: Option<std::collections::HashMap<String, String>>,
    app: AppHandle,
    state: tauri::State<'_, PtyManager>,
) -> Result<(), String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let gate = state.gate(&id)?;
        let _guard = gate.lock().map_err(|e| e.to_string())?;
        if state.closing.load(Ordering::Acquire) { return Err("TesaWorks is closing".into()); }
        crate::hibernation::ensure_awake(&app, &id)?;
        // Finish the previous process before probing/spawning its replacement, or
        // its cleanup could stop the background worker we just attached to.
        state.stop_panel(&id)?;
        let pty_system = native_pty_system();

        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to open PTY: {}", e))?;

        // Resolve the working directory BEFORE building args — the resume guard
        // below needs it to locate the session file.
        let work_dir = claude_paths::resolve_work_dir(&cwd);
        let claude_exe = claude_paths::find_claude_exe()
            .ok_or_else(|| "Could not find claude executable on this system. Check that claude is installed and in your PATH.".to_string())?;
        let background = claude_background::Client::new(claude_exe.clone(), work_dir.clone().into(), &env);
        let saved_session_id = claude_session_id.filter(|sid| !sid.is_empty());
        let attachment = saved_session_id.as_deref().and_then(|sid| background.attachment(sid));

        // The panel always hands us an id. If its JSONL already exists we resume
        // it; if not we pass --session-id so the CLI *starts* the conversation
        // under that exact id.
        //
        // The alternative — let the CLI pick an id and then work out which file it
        // created — cannot be done reliably: the only signal is "newest session in
        // this directory", which silently adopts an unrelated conversation whenever
        // two panels share a working directory, or when a Claude Code session was
        // run in that directory outside the app. That is exactly how panels ended
        // up showing each other's transcripts after a restart.
        let session_arg = saved_session_id.clone()
            .map(|sid| {
                if let Some(id) = &attachment { return SessionArg::Attach(id.clone()); }
                let exists = claude_paths::session_file_path(&work_dir, &sid).exists();
                if exists {
                    SessionArg::Resume(sid)
                } else {
                    SessionArg::New(sid)
                }
            });

        let mut args = build_claude_args(
            &model,
            dangerously_skip_permissions.unwrap_or(false),
            &permission_mode,
            &allowed_tools,
            &system_prompt,
            &session_arg,
            &mcp_config_path,
            &crate::panelbus::spawn_config::write_for_panel(&app, &id, &work_dir,
                attachment.is_none() && crate::fastsh::claude_access(dangerously_skip_permissions.unwrap_or(false),permission_mode.as_deref()),
                &claude_tools.unwrap_or_default()),
        );

        let port = app.state::<crate::panelbus::PanelBus>().port
            .ok_or("Claude session tracking could not start: the local endpoint is unavailable")?;
        let session_tracking = state.claude_sessions.prepare(&id, port)?;
        if let Some(sid) = saved_session_id.as_deref().and_then(|sid| uuid::Uuid::parse_str(sid).ok()) {
            session_tracking.ids.lock().map_err(|e| e.to_string())?.insert(sid.to_string());
        }
        if attachment.is_none() {
            args.push("--settings".into());
            args.push(session_tracking.settings_path.to_string_lossy().into_owned());
        }
        let background_owner = claude_background::Owner { client: background, ids: session_tracking.ids.clone() };

        let mut cmd = CommandBuilder::new(&claude_exe);
        for arg in &args {
            cmd.arg(arg);
        }

        cmd.cwd(&work_dir);

        // Strip nested-session markers: if the GUI itself was launched from
        // inside a Claude Code session (e.g. `tauri dev` in a CC terminal), the
        // PTY child would otherwise think it's a child session — refusing to
        // start ("cannot launch inside another session") or silently disabling
        // transcript saving ("inherited CLAUDE_CODE_CHILD_SESSION marker").
        cmd.env_remove("CLAUDECODE");
        cmd.env_remove("CLAUDE_CODE_ENTRYPOINT");
        cmd.env_remove("CLAUDE_CODE_CHILD_SESSION");
        cmd.env_remove("CLAUDE_EXE");

        // Windows ConPTY sets no TERM, so the CLI's color detection (chalk /
        // supports-color) falls back to "no color" and the whole TUI renders
        // plain white. Declare a 256-color truecolor terminal — xterm.js is one.
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("FORCE_COLOR", "3");

        // Per-panel routing env (e.g. ANTHROPIC_BASE_URL → OpenRouter). Set last
        // so it wins over anything inherited from the host environment.
        if let Some(extra) = &env {
            for (key, value) in extra {
                cmd.env(key, value);
            }
        }

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn claude: {}", e))?;

        install_pair(id, pair, child, &app, &state, Some(session_tracking), Some(background_owner), false)
    }).await.map_err(|e| e.to_string())?
}

/// Codex supplies its own command; Claude argument and environment construction stays above.
pub fn spawn_prepared(id: String, cmd: CommandBuilder, cols: u16, rows: u16, app: &AppHandle, state: &PtyManager, quiet_goal_resume: bool) -> Result<(), String> {
    let gate = state.gate(&id)?;
    let _guard = gate.lock().map_err(|e| e.to_string())?;
    if state.closing.load(Ordering::Acquire) { return Err("TesaWorks is closing".into()); }
    crate::hibernation::ensure_awake(app, &id)?;
    state.stop_panel(&id)?;
    let pair = native_pty_system().openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }).map_err(|e| e.to_string())?;
    let child = pair.slave.spawn_command(cmd).map_err(|e| format!("Cannot start terminal: {e}"))?;
    install_pair(id, pair, child, app, state, None, None, quiet_goal_resume)
}

/// Whether the end of a terminal (`mine`) means anything to its panel. None:
/// another terminal took its place. True: it was stopped, and is forgotten.
fn exited(current: Option<&Arc<AtomicBool>>, mine: &Arc<AtomicBool>) -> Option<bool> {
    match current { Some(other) if !Arc::ptr_eq(other, mine) => None, current => Some(current.is_none()) }
}

fn install_pair(id: String, pair: portable_pty::PtyPair, child: Box<dyn portable_pty::Child + Send + Sync>, app: &AppHandle, state: &PtyManager, claude_session: Option<super::claude_session::Registration>, claude_background: Option<claude_background::Owner>, quiet_goal_resume: bool) -> Result<(), String> {
    // Drop slave after spawning - we only need the master side
    drop(pair.slave);

    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("Failed to take writer: {}", e))?;

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("Failed to clone reader: {}", e))?;

    let output_buffer: Arc<Mutex<OutputBuffer>> = Default::default();
    let kill_flag: Arc<Mutex<bool>> = Arc::new(Mutex::new(false));
    let suppress_events: Arc<AtomicBool> = Arc::new(AtomicBool::new(false));
    let hidden: Arc<AtomicBool> = Default::default();

    let size = pair.master.get_size().ok();
    let input = Arc::new(if quiet_goal_resume { TerminalInput::with_quiet_goal_resume(writer,
        size.map_or(80, |s| s.cols), size.map_or(24, |s| s.rows)) }
        else { TerminalInput::new(writer) });
    let mut instance = PtyInstance {
        master: pair.master,
        child,
        input: input.clone(),
        output_buffer: output_buffer.clone(),
        kill_flag: kill_flag.clone(),
        suppress_events: suppress_events.clone(),
        hidden: hidden.clone(),
        started: Instant::now(),
        size,
        _claude_session: claude_session,
        claude_background,
    };

    {
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        if state.closing.load(Ordering::Acquire) {
            drop(instances);
            let _ = claude_background::stop_owned(instance.claude_background.iter().cloned().collect());
            kill_instance(&mut instance);
            return Err("TesaWorks is closing".into());
        }
        instances.insert(id.clone(), instance);
    }

    // Emitter thread: coalesces decoded chunks (5ms window, 100ms while nobody
    // sees the terminal / 64KB cap) into
    // pty-data events. A Claude TUI redraw storm produces hundreds of small
    // reads per second — one Tauri event per read floods the WebView2 IPC.
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    {
        let emitter_id = id.clone();
        let emitter_app = app.clone();
        let emitter_suppress = suppress_events.clone();
        let emitter_buffer = output_buffer.clone();
        let emitter_instances = state.instances.clone();
        std::thread::spawn(move || {
            const SHOWN: Duration = Duration::from_millis(5);
            const HIDDEN: Duration = Duration::from_millis(100);
            const BATCH_MAX_BYTES: usize = 64 * 1024;
            loop {
                let first = match rx.recv() {
                    Ok(t) => t,
                    Err(_) => break,
                };
                let mut batch = first;
                let deadline = Instant::now() + if hidden.load(Ordering::Relaxed) { HIDDEN } else { SHOWN };
                while batch.len() < BATCH_MAX_BYTES {
                    let now = Instant::now();
                    if now >= deadline {
                        break;
                    }
                    match rx.recv_timeout(deadline - now) {
                        Ok(t) => batch.push_str(&t),
                        Err(_) => break,
                    }
                }
                // Held while sending, so a replay lands exactly between two batches.
                let mut buffer = emitter_buffer.lock().unwrap_or_else(|e| e.into_inner());
                buffer.unsent = buffer.unsent.saturating_sub(batch.len());
                if !emitter_suppress.load(Ordering::Relaxed) {
                    let _ = emitter_app.emit(&format!("pty-data-{}", emitter_id), &batch);
                }
            }
            // Channel closed → reader finished. A program may end long after it
            // was stopped and another one was started in the same panel.
            let end = exited(emitter_instances.lock().unwrap_or_else(|e| e.into_inner()).get(&emitter_id).map(|i| &i.suppress_events), &emitter_suppress);
            if let Some(stopped) = end { let _ = emitter_app.emit(&format!("pty-exit-{}", emitter_id), stopped); }
        });
    }

    // Reader thread - MUST be std::thread, NOT tokio::spawn (portable-pty uses blocking I/O)
    let reader_id = id.clone();
    let reader_buffer = output_buffer.clone();
    let reader_kill = kill_flag.clone();

    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        let mut utf8_remainder: Vec<u8> = Vec::new();

        loop {
            // Check kill flag — break on poisoned mutex too
            match reader_kill.lock() {
                Ok(killed) => {
                    if *killed {
                        break;
                    }
                }
                Err(e) => {
                    eprintln!("[pty:{}] Kill flag mutex poisoned, stopping reader: {}", reader_id, e);
                    break;
                }
            }

            match reader.read(&mut buf) {
                Ok(0) => break, // EOF
                Ok(n) => {
                    let mut data = Vec::with_capacity(utf8_remainder.len() + n);
                    data.extend_from_slice(&utf8_remainder);
                    data.extend_from_slice(&buf[..n]);
                    utf8_remainder.clear();

    // Handle incomplete UTF-8 at the end. `error_len()` distinguishes
                    // a truncated multi-byte sequence at the tail (None → carry
                    // it into the next read, ≤3 bytes by construction) from a
                    // genuinely invalid byte (Some → decode lossily, no carry —
                    // carrying it would poison every subsequent chunk).
                    let text = match std::str::from_utf8(&data) {
                        Ok(s) => s.to_owned(),
                        Err(e) => match e.error_len() {
                            Some(_) => String::from_utf8_lossy(&data).into_owned(),
                            None => {
                                let valid_up_to = e.valid_up_to();
                                utf8_remainder.extend_from_slice(&data[valid_up_to..]);
                                String::from_utf8_lossy(&data[..valid_up_to]).into_owned()
                            }
                        },
                    };

                    if text.is_empty() {
                        continue;
                    }

                    input.observe_output(&text);

                    // Store in output buffer
                    if let Ok(mut buffer) = reader_buffer.lock() {
                        buffer.push(&text);
                    }

                    // Hand off to the coalescing emitter thread
                    if tx.send(text).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }

        // Flush any remaining incomplete UTF-8 bytes as lossy
        if !utf8_remainder.is_empty() {
            let text = String::from_utf8_lossy(&utf8_remainder).into_owned();
            if !text.is_empty() {
                if let Ok(mut buffer) = reader_buffer.lock() {
                    buffer.push(&text);
                }
                let _ = tx.send(text);
            }
        }

        // Dropping tx ends the emitter thread, which emits pty-exit
        let _ = reader_id;
    });

    Ok(())
}

#[tauri::command]
pub async fn pty_write(
    id: String,
    data: String,
    state: tauri::State<'_, PtyManager>,
) -> Result<(), String> {
    write_to_instance(&state, &id, &data)
}

/// Raw keyboard input. Cross-panel messages use `submit_to_instance` instead.
pub fn write_to_instance(
    state: &tauri::State<'_, PtyManager>,
    id: &str,
    data: &str,
) -> Result<(), String> {
    input_for_instance(state, id)?.write(data)
}

fn input_for_instance(state: &PtyManager, id: &str) -> Result<Arc<TerminalInput>, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get(id).ok_or_else(|| {
        format!(
            "that panel's terminal has not started yet — open it once so its \
Claude session spawns, then try again"
        )
    })?;
    Ok(instance.input.clone())
}

pub fn input_session(state: &PtyManager, id: &str) -> Option<String> {
    input_for_instance(state, id).ok()?.session()
}

/// A remote viewer must have seen this exact PTY, not a previous process in
/// the same panel. Cloning the handle also keeps a restart from retargeting it.
pub fn write_to_session(state: &PtyManager, id: &str, session: &str, data: &str) -> Result<(), String> {
    input_for_instance(state, id)?.write_for_session(session, data)
}

/// Paste a message and press Enter. Waits while the person has unsent text in
/// that terminal or a question is open there, so this can take a long time.
pub async fn submit_to_instance(app: &AppHandle, id: &str, text: &str) -> Result<(), String> {
    let input = input_for_instance(&app.state::<PtyManager>(), id)?;
    input.submit(text, || prompt_box_of(&app.state::<PtyManager>(), id, &input), |count| {
        let _ = app.emit("pty-held", serde_json::json!({ "id": id, "count": count }));
    }).await
}

fn prompt_box_of(state: &PtyManager, id: &str, input: &Arc<TerminalInput>) -> PromptBox {
    let Some((size, output)) = state.instances.lock().ok().and_then(|instances| {
        let instance = instances.get(id).filter(|instance| Arc::ptr_eq(&instance.input, input))?;
        Some((instance.size?, instance.output_buffer.clone()))
    }) else { return PromptBox::Unknown };
    let (bytes, last) = {
        let Ok(buffer) = output.lock() else { return PromptBox::Unknown };
        // A held message asks again and again while nothing happens on the screen.
        if let Some((at, read_size, shown)) = buffer.shown { if at == buffer.last && read_size == (size.rows, size.cols) { return shown; } }
        (buffer.bytes.clone(), buffer.last)
    };
    let mut terminal = vt100::Parser::new(size.rows, size.cols, 0);
    terminal.process(&bytes);
    let shown = super::prompt_box::read(terminal.screen());
    if let Ok(mut buffer) = output.lock() { if buffer.last == last { buffer.shown = Some((last, (size.rows, size.cols), shown)); } }
    shown
}

/// A terminal while nothing happens in it.
pub(crate) struct Rest {
    pub shown: PromptBox,
    /// Keys were pressed that may have left unsent text.
    pub typed: bool,
    /// Messages from other panels that wait for the person.
    pub waiting: usize,
    pub quiet_for: Duration,
    pub running_for: Duration,
}

pub(crate) fn rest(state: &PtyManager, id: &str) -> Option<Rest> {
    let (input, output, started) = {
        let mut instances = state.instances.lock().ok()?;
        let instance = instances.get_mut(id)?;
        // A program that ended has nothing left to protect.
        if !cfg!(test) && !matches!(instance.child.try_wait(), Ok(None)) { return None; }
        (instance.input.clone(), instance.output_buffer.clone(), instance.started)
    };
    let last = output.lock().ok()?.last;
    Some(Rest { shown: prompt_box_of(state, id, &input), typed: input.typed(), waiting: input.waiting(),
        quiet_for: last.unwrap_or(started).elapsed(), running_for: started.elapsed() })
}

/// The page tells which terminals can be seen, here or on another computer.
#[tauri::command]
pub fn pty_hidden(id: String, hidden: bool, state: tauri::State<'_, PtyManager>) -> Result<(), String> {
    if let Some(instance) = state.instances.lock().map_err(|e| e.to_string())?.get(&id) { instance.hidden.store(hidden, Ordering::Relaxed); }
    Ok(())
}

/// Messages a terminal has not received yet.
pub fn held_messages(state: &PtyManager, id: &str) -> usize {
    input_for_instance(state, id).map_or(0, |input| input.waiting())
}

#[tauri::command]
pub fn pty_held(state: tauri::State<'_, PtyManager>) -> Result<HashMap<String, usize>, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    Ok(instances.iter().map(|(id, instance)| (id.clone(), instance.input.waiting())).filter(|(_, count)| *count > 0).collect())
}

/// The person chose not to wait for their unsent text to be sent.
#[tauri::command]
pub fn pty_deliver_now(id: String, state: tauri::State<'_, PtyManager>) -> Result<(), String> {
    input_for_instance(&state, &id)?.deliver_now();
    Ok(())
}

/// Paste `text` into a running terminal panel and press Enter, the same way
/// panel-to-panel messages are delivered. Used for a fork's opening message.
#[tauri::command]
pub async fn pty_submit(
    id: String,
    text: String,
    app: AppHandle,
) -> Result<(), String> {
    submit_to_instance(&app, &id, &text).await
}

#[tauri::command]
pub async fn pty_resize(
    id: String,
    cols: u16,
    rows: u16,
    input_session: Option<String>,
    state: tauri::State<'_, PtyManager>,
) -> Result<(), String> {
    if cols < 2 || rows == 0 {
        return Err("Terminal dimensions must be at least 2 columns and 1 row".into());
    }
    let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
    if let Some(instance) = instances.get_mut(&id) {
        if input_session.as_ref().is_some_and(|session| instance.input.session().as_ref() != Some(session)) {
            return Err("Terminal session changed before resize".into());
        }
        if instance.size.is_some_and(|size| size.cols == cols && size.rows == rows) {
            return Ok(());
        }
        let size = PtySize { rows, cols, pixel_width: 0, pixel_height: 0 };
        // Prepare for the redraw without holding the input lock during the
        // native resize: the reader must remain free to drain ConPTY output.
        instance.input.resize_prompt(cols, rows);
        if let Err(e) = instance.master.resize(size) {
            // A failed resize leaves uncertain screen geometry. Disarm the
            // startup watcher rather than sending a key based on stale cells.
            instance.input.resize_prompt(0, 0);
            return Err(format!("Resize failed: {}", e));
        }
        instance.size = Some(size);
    } else {
        return Err(format!("PTY instance '{}' not found", id));
    }
    Ok(())
}

#[tauri::command]
pub async fn pty_kill(
    id: String,
    app: AppHandle,
    state: tauri::State<'_, PtyManager>,
) -> Result<(), String> {
    let manager = state.inner().clone();
    let panel_id = id.clone();
    tauri::async_runtime::spawn_blocking(move || manager.stop(&panel_id)).await.map_err(|e| e.to_string())??;
    if let Some(bus) = app.try_state::<crate::panelbus::PanelBus>() {
        bus.forget_panel(&id);
    }
    crate::panelbus::spawn_config::remove_for_panel(&id);
    crate::fastsh::forget(&app,&id);
    Ok(())
}

#[tauri::command]
pub async fn pty_get_buffer(
    id: String,
    state: tauri::State<'_, PtyManager>,
) -> Result<String, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    if let Some(instance) = instances.get(&id) {
        let buffer = instance.output_buffer.lock().map_err(|e| e.to_string())?;
        Ok(String::from_utf8_lossy(&buffer.bytes).into_owned())
    } else {
        Err(format!("PTY instance '{}' not found", id))
    }
}

/// Connect a new page to a terminal that is still running. Its text arrives as
/// one `pty-replay-<id>` event, in order with the `pty-data` that follows.
/// False when there is nothing to rejoin and the panel must start normally.
#[tauri::command]
pub async fn pty_rejoin(id: String, cols: u16, rows: u16, app: AppHandle, state: tauri::State<'_, PtyManager>) -> Result<bool, String> {
    {
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        let Some(instance) = instances.get_mut(&id) else { return Ok(false) };
        if !matches!(instance.child.try_wait(), Ok(None)) { return Ok(false); }
        let buffer = instance.output_buffer.lock().map_err(|e| e.to_string())?;
        app.emit(&format!("pty-replay-{id}"), buffer.replay()).map_err(|e| e.to_string())?;
    }
    // Only after the replay: the old text was laid out for the old size.
    pty_resize(id, cols, rows, None, state).await?;
    Ok(true)
}

#[tauri::command]
pub async fn pty_list_instances(
    state: tauri::State<'_, PtyManager>,
) -> Result<Vec<String>, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    Ok(instances.keys().cloned().collect())
}

#[tauri::command]
pub async fn pty_query_command(
    id: String,
    command: String,
    app: AppHandle,
    state: tauri::State<'_, PtyManager>,
) -> Result<String, String> {
    // 1. Set suppress_events = true
    let (suppress, buffer_arc) = {
        let instances = state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances
            .get(&id)
            .ok_or_else(|| format!("PTY instance '{}' not found", id))?;
        (
            instance.suppress_events.clone(),
            instance.output_buffer.clone(),
        )
    };

    suppress.store(true, Ordering::Relaxed);

    // 2. Record buffer length before command
    let start_len = {
        let buffer = buffer_arc.lock().map_err(|e| e.to_string())?;
        buffer.bytes.len()
    };

    // 3. Write command + \r to PTY
    {
        let instances = state.instances.lock().map_err(|e| e.to_string())?;
        if let Some(instance) = instances.get(&id) {
            instance.input.write(&format!("{}\r", command))?;
        }
    }

    // 4. Poll every 200ms until stable (no new bytes for 500ms) or timeout (10s)
    let mut last_len = start_len;
    let mut stable_since = std::time::Instant::now();
    let timeout = std::time::Instant::now() + std::time::Duration::from_secs(10);

    loop {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;

        let current_len = {
            let buffer = buffer_arc.lock().map_err(|e| e.to_string())?;
            buffer.bytes.len()
        };

        if current_len != last_len {
            last_len = current_len;
            stable_since = std::time::Instant::now();
        }

        // Stable for 500ms
        if stable_since.elapsed() >= std::time::Duration::from_millis(500) && current_len > start_len {
            break;
        }

        // Timeout
        if std::time::Instant::now() >= timeout {
            break;
        }
    }

    // 5. Set suppress_events = false
    suppress.store(false, Ordering::Relaxed);

    // 6. Extract captured output (handle buffer drain shifting offsets)
    let captured = {
        let buffer = &buffer_arc.lock().map_err(|e| e.to_string())?.bytes;
        if buffer.len() > start_len {
            // Normal case: no drain occurred, extract new bytes
            String::from_utf8_lossy(&buffer[start_len..]).into_owned()
        } else if buffer.len() < start_len && !buffer.is_empty() {
            // Buffer was drained during query — offsets shifted, return full buffer content
            String::from_utf8_lossy(buffer).into_owned()
        } else {
            String::new()
        }
    };

    // 7. Replay captured bytes as pty-data event so xterm stays in sync
    if !captured.is_empty() {
        let event_name = format!("pty-data-{}", id);
        let _ = app.emit(&event_name, &captured);
    }

    Ok(captured)
}

#[cfg(test)]
mod output_tests {
    use super::*;

    #[test]
    fn a_replay_holds_what_was_sent_and_nothing_that_is_still_on_its_way() {
        let mut out = OutputBuffer::default();
        out.push("sent ığü\r\n");
        out.push("coming");
        out.unsent = "coming".len();
        assert_eq!(out.replay(), "sent ığü\r\n");
        out.unsent = 0;
        assert_eq!(out.replay(), "sent ığü\r\ncoming");
    }

    #[test]
    fn old_output_is_dropped_by_whole_lines_but_its_terminal_modes_are_kept() {
        let mut out = OutputBuffer::default();
        out.push("\x1b[?2004h\x1b[?1049;1006h\x1b[?25l\x1b[?25h\x1b[?7$p start\r\n");
        for n in 0..40_000 { out.push(&format!("\x1b[31mline {n} ığüşöç\x1b[0m\r\n")); }
        out.unsent = 0;
        assert!(out.bytes.len() <= BUFFER_MAX);
        let text = out.replay();
        assert!(text.starts_with("\x1b[?25h\x1b[?1006h\x1b[?1049h\x1b[?2004h\x1b[31mline "), "{:?}", &text[..80]);
        assert!(text.ends_with("line 39999 ığüşöç\x1b[0m\r\n"));
        assert!(!text.contains('\u{fffd}'));
    }
}
