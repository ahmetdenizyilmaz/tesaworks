//! Persistent stream-JSON chat pipeline.
//!
//! One long-lived `claude` process per chat instance:
//!   claude -p --verbose --input-format stream-json --output-format stream-json
//! User turns are written to the child's stdin as JSONL; output lines are
//! batched and pushed into the webview via `window.__streamPushBatch` (the
//! Tauri emit/listen path does not deliver to WebView2, so we eval()).
//!
//! The SDK control protocol runs over the same pipes:
//!   CLI → app:  {"type":"control_request","request_id":R,"request":{...}}
//!   app → CLI:  {"type":"control_response","response":{"subtype":"success",...}}
//! plus app-initiated requests (interrupt, set_model, set_permission_mode,
//! set_max_thinking_tokens).

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

use crate::util::claude_paths;

const MAIN_WINDOW_LABEL: &str = "main";
const BATCH_MAX_LINES: usize = 64;
const BATCH_WINDOW_MS: u64 = 16;

#[derive(Clone, Default)]
pub struct StreamConfig {
    pub cwd: String,
    pub model: Option<String>,
    pub system_prompt: Option<String>,
    pub mcp_config_path: Option<String>,
    /// Limited tool servers that this panel may use.
    pub claude_tools: Vec<String>,
    pub permission_mode: Option<String>,
    pub allowed_tools: Option<Vec<String>>,
    pub dangerously_skip_permissions: bool,
    pub thinking_budget_tokens: Option<u32>,
    /// Extra env vars for the spawned `claude` process (per-panel routing,
    /// e.g. ANTHROPIC_BASE_URL → OpenRouter). Applied after the allowlist,
    /// so they are the only non-whitelisted vars the child ever sees.
    pub env: Option<std::collections::HashMap<String, String>>,
}

/// How a turn ended, as seen on the child's stdout. This is the authoritative
/// signal — the frontend's `isStreaming` flag is derived from the same events
/// but lives in a webview whose timers get throttled when the window is hidden.
#[derive(Debug, Clone)]
pub enum TurnOutcome {
    /// A `{"type":"result"}` line: the turn is over.
    Done {
        is_error: bool,
        subtype: String,
        text: Option<String>,
    },
    /// The CLI is asking the user something (permission, AskUserQuestion, plan
    /// approval). Nothing further will happen until a human answers, so a
    /// waiter should give up immediately rather than burn its timeout.
    BlockedOnUser,
    /// stdout closed.
    ProcessDied,
}

pub struct StreamInstance {
    config: StreamConfig,
    /// Claude's session id — refreshed from EVERY system/init event, so
    /// respawns and /clear always resume the right conversation.
    session_id: Option<String>,
    child: Option<Child>,
    stdin: Option<Arc<Mutex<ChildStdin>>>,
    /// Bumped on every spawn/clear/kill. Reader threads carry the generation
    /// they were spawned with and stop pumping when it no longer matches.
    generation: u64,
    request_counter: u64,
    /// Parties waiting for a specific injected turn to finish (panel-bus
    /// `wait_for_reply`). Each carries how many `result` events must still
    /// pass before its own turn completes — so a reply in flight when the
    /// message arrived doesn't get mis-attributed.
    turn_watchers: Vec<TurnWatcher>,
    /// User turns written but not yet terminated by a `result`. A watcher
    /// registered now must let this many results pass before claiming one.
    pending_turns: u32,
    /// Questions the CLI is waiting on, for a page that replaces a crashed one.
    open_requests: Vec<(String, String)>,
}

impl StreamInstance {
    /// The process ended, and its turns and questions with it. Otherwise the
    /// panel would count as working until the next start.
    fn nothing_open(&mut self) {
        self.pending_turns = 0;
        self.open_requests.clear();
    }
}

struct TurnWatcher {
    sender: tokio::sync::oneshot::Sender<TurnOutcome>,
    /// Results remaining before this watcher's own turn is the one that ends.
    remaining: u32,
}

pub struct StreamJsonManager {
    pub instances: Arc<Mutex<HashMap<String, StreamInstance>>>,
}

impl StreamJsonManager {
    pub fn panel_ids(&self) -> Vec<String> { self.instances.lock().unwrap_or_else(|e| e.into_inner()).keys().cloned().collect() }
    pub fn process_ids(&self) -> Vec<(u32, String)> {
        self.instances.lock().map(|instances| instances.iter()
            .filter_map(|(id, i)| Some((i.child.as_ref()?.id(), id.clone()))).collect()).unwrap_or_default()
    }
    pub fn has_pending_turn(&self, id: &str) -> bool {
        self.instances.lock().map(|instances| instances.get(id).is_some_and(|i| i.pending_turns > 0)).unwrap_or(true)
    }
    pub fn new() -> Self {
        Self {
            instances: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Kill every running stream child. Called on app exit so no claude.exe
    /// processes outlive the window.
    pub fn kill_all(&self) {
        let mut instances = std::mem::take(&mut *self.instances.lock().unwrap_or_else(|e| e.into_inner()));
        // Keep stdin alive until the tree snapshot includes each parent and
        // its tools. Closing pipes first can orphan a tool during shutdown.
        let children = instances.values_mut().filter_map(|instance| instance.child.take()).collect();
        crate::util::proc::stop_children(children);
        for instance in instances.values_mut() {
            teardown_process(instance, false);
        }
    }
}

/// Tear down an instance's process (if any). `graceful` closes stdin first
/// and gives the CLI 3 s to exit on its own before the tree-kill.
fn teardown_process(instance: &mut StreamInstance, graceful: bool) {
    instance.generation += 1;
    // Release any panel-bus waiters now. The reader's EOF path can't — it runs
    // at the pre-bump generation and its notify becomes a no-op — so without
    // this a `wait_for_reply` sender hangs until its own timeout.
    for w in std::mem::take(&mut instance.turn_watchers) {
        let _ = w.sender.send(TurnOutcome::ProcessDied);
    }
    instance.nothing_open();
    let stdin = instance.stdin.take();
    let child = instance.child.take();
    drop(stdin); // closes the pipe → CLI sees EOF and exits cleanly

    if let Some(mut child) = child {
        let pid = child.id();
        if graceful {
            std::thread::spawn(move || {
                let deadline = Instant::now() + Duration::from_secs(3);
                loop {
                    match child.try_wait() {
                        Ok(Some(_)) => return,
                        Ok(None) => {
                            if Instant::now() >= deadline {
                                crate::util::proc::kill_tree(pid);
                                let _ = child.kill();
                                return;
                            }
                            std::thread::sleep(Duration::from_millis(100));
                        }
                        Err(_) => return,
                    }
                }
            });
        } else {
            crate::util::proc::kill_tree(pid);
            let _ = child.kill();
        }
    }
}

/// Always the current page: the window is rebuilt after a display crash.
fn eval_main(app: &AppHandle, js: &str) -> tauri::Result<()> {
    app.get_webview(MAIN_WINDOW_LABEL).map_or(Ok(()), |window| window.eval(js))
}

fn eval_batch(app: &AppHandle, id: &str, batch: &[String]) {
    if batch.is_empty() {
        return;
    }
    let id_json = serde_json::to_string(id).unwrap_or_default();
    let lines_json = serde_json::to_string(batch).unwrap_or_default();
    let js = format!(
        "window.__streamPushBatch && window.__streamPushBatch({}, {})",
        id_json, lines_json
    );
    if let Err(e) = eval_main(app, &js) {
        eprintln!("[stream:{}] batch eval error: {}", id, e);
    }
}

/// Write one JSONL value to the child's stdin.
fn write_line(stdin: &Arc<Mutex<ChildStdin>>, value: &serde_json::Value) -> Result<(), String> {
    let mut guard = stdin.lock().map_err(|e| e.to_string())?;
    let mut s = serde_json::to_string(value).map_err(|e| e.to_string())?;
    s.push('\n');
    guard
        .write_all(s.as_bytes())
        .map_err(|e| format!("stdin write failed: {}", e))?;
    guard.flush().map_err(|e| format!("stdin flush failed: {}", e))
}

/// Resolve every party waiting on this instance's current turn. A no-op when
/// the generation has moved on (the process was cleared or respawned) or when
/// nobody is waiting, which is the common case.
/// A `result` line: one user turn ended. Decrement the in-flight count and
/// resolve only the watchers whose own turn is the one that just finished.
fn on_turn_result(
    instances: &Arc<Mutex<HashMap<String, StreamInstance>>>,
    id: &str,
    generation: u64,
    outcome: TurnOutcome,
) {
    let mut to_resolve = Vec::new();
    if let Ok(mut map) = instances.lock() {
        if let Some(inst) = map.get_mut(id) {
            if inst.generation != generation {
                return;
            }
            inst.pending_turns = inst.pending_turns.saturating_sub(1);
            let mut kept = Vec::with_capacity(inst.turn_watchers.len());
            for mut w in std::mem::take(&mut inst.turn_watchers) {
                w.remaining = w.remaining.saturating_sub(1);
                if w.remaining == 0 {
                    to_resolve.push(w.sender);
                } else {
                    kept.push(w);
                }
            }
            inst.turn_watchers = kept;
        }
    }
    for s in to_resolve {
        let _ = s.send(outcome.clone());
    }
}

/// The panel is blocked on the user, or its process died — nothing further
/// will progress, so every waiter is released regardless of countdown.
fn resolve_all_watchers(
    instances: &Arc<Mutex<HashMap<String, StreamInstance>>>,
    id: &str,
    generation: u64,
    outcome: TurnOutcome,
) {
    let watchers = match instances.lock() {
        Ok(mut map) => match map.get_mut(id) {
            Some(inst) if inst.generation == generation && !inst.turn_watchers.is_empty() => {
                std::mem::take(&mut inst.turn_watchers)
            }
            _ => return,
        },
        Err(_) => return,
    };
    for w in watchers {
        let _ = w.sender.send(outcome.clone());
    }
}

/// Register interest in the next terminal outcome for this instance. Must be
/// called BEFORE the user line is written, or a fast turn can finish first.
pub fn watch_turn(
    state: &tauri::State<'_, StreamJsonManager>,
    id: &str,
) -> Result<tokio::sync::oneshot::Receiver<TurnOutcome>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
    let inst = instances
        .get_mut(id)
        .ok_or_else(|| format!("Stream instance '{}' not found", id))?;
    // Let every turn already in flight finish first; ours is the next one.
    let remaining = inst.pending_turns + 1;
    inst.turn_watchers.push(TurnWatcher { sender: tx, remaining });
    Ok(rx)
}

/// The live session id for an instance, as refreshed from the CLI's
/// `system/init` events.
pub fn session_id_of(app: &AppHandle, id: &str) -> Option<String> {
    let state = app.state::<StreamJsonManager>();
    let instances = state.instances.lock().ok()?;
    instances
        .get(id)
        .and_then(|i| i.session_id.clone())
        .filter(|s| !s.is_empty())
}

/// Register a minimal config for an id that has never been through
/// `stream_configure`. A panel inside a collapsed group renders as a preview,
/// so its `ChatView` never mounts and never configures — without this, it would
/// be permanently unreachable from the panel bus. No-op if already known.
pub fn ensure_configured(
    state: &tauri::State<'_, StreamJsonManager>,
    id: &str,
    cwd: &str,
    model: Option<String>,
) -> Result<(), String> {
    let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
    if instances.contains_key(id) {
        return Ok(());
    }
    instances.insert(
        id.to_string(),
        StreamInstance {
            config: StreamConfig {
                cwd: claude_paths::resolve_work_dir(cwd),
                model: model.filter(|m| !m.is_empty()),
                ..Default::default()
            },
            session_id: None,
            child: None,
            stdin: None,
            generation: 0,
            request_counter: 0,
            turn_watchers: Vec::new(),
            pending_turns: 0,
            open_requests: Vec::new(),
        },
    );
    Ok(())
}

/// Get the live stdin handle for an instance, if its process is running.
fn get_stdin(
    state: &tauri::State<'_, StreamJsonManager>,
    id: &str,
) -> Result<Arc<Mutex<ChildStdin>>, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    instances
        .get(id)
        .and_then(|i| i.stdin.clone())
        .ok_or_else(|| format!("No running claude process for instance '{}'", id))
}

/// Spawn the persistent claude process for an instance if it is not already
/// running. Holds the instances lock for the duration of the spawn (fast).
fn ensure_process(
    id: &str,
    app: &AppHandle,
    state: &tauri::State<'_, StreamJsonManager>,
) -> Result<(), String> {
    crate::hibernation::ensure_awake(app, id)?;
    let claude_exe = claude_paths::find_claude_exe()
        .ok_or_else(|| "Could not find claude executable".to_string())?;
    let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances
        .get_mut(id)
        .ok_or_else(|| format!("Stream instance '{}' not found. Call stream_configure first.", id))?;

    // Already running?
    if let Some(child) = instance.child.as_mut() {
        match child.try_wait() {
            Ok(None) => return Ok(()), // alive
            _ => {
                // exited on its own — clean the stale handles
                instance.child = None;
                instance.stdin = None;
                instance.nothing_open();
            }
        }
    }

    let cfg = instance.config.clone();

    // Resume only when the session file actually exists — the CLI errors out
    // ("No conversation found with session ID: …") instead of falling back.
    let resume_sid = instance.session_id.clone().filter(|sid| {
        if sid.is_empty() {
            return false;
        }
        let exists = claude_paths::session_file_path(&cfg.cwd, sid).exists();
        if !exists {
            eprintln!("[stream:{}] session {} has no file on disk — not resuming", id, sid);
        }
        exists
    });

    let mut cmd = Command::new(&claude_exe);
    cmd.arg("-p");
    cmd.arg("--verbose");
    cmd.arg("--input-format").arg("stream-json");
    cmd.arg("--output-format").arg("stream-json");
    // Token-level streaming — deltas arrive wrapped as
    // {"type":"stream_event","event":{...}} and are unwrapped in the frontend
    cmd.arg("--include-partial-messages");

    if let Some(ref sid) = resume_sid {
        cmd.arg("--resume").arg(sid);
    }
    if let Some(ref m) = cfg.model {
        if !m.is_empty() {
            cmd.arg("--model").arg(m);
        }
    }
    if let Some(ref sp) = cfg.system_prompt {
        if !sp.is_empty() {
            cmd.arg("--append-system-prompt").arg(sp);
        }
    }
    // An explicitly supplied config (plugin SDK) stays independent of ours.
    if let Some(ref mcp) = cfg.mcp_config_path {
        if !mcp.is_empty() {
            cmd.arg("--mcp-config").arg(mcp);
        }
    }
    // The merged config: the user's enabled McpManager servers plus this
    // panel's bus endpoint. Built here, at spawn time, rather than in
    // stream_configure — that command overwrites mcp_config_path on every call
    // and the frontend routinely passes null, which would silently disarm the
    // panel tools. Deliberately NOT --strict-mcp-config: that would switch off
    // the user's own ~/.claude.json servers.
    let panel_cfg = crate::panelbus::spawn_config::write_for_panel(app, id, &cfg.cwd,
        crate::fastsh::claude_access(cfg.dangerously_skip_permissions,cfg.permission_mode.as_deref()), &cfg.claude_tools);
    if let Some(ref path) = panel_cfg {
        cmd.arg("--mcp-config").arg(path);
    }
    // Session-scoped: the panel-messaging skill and its slash commands, without
    // touching the user's own Claude Code configuration.
    if let Some(dir) = crate::panelbus::plugin::plugin_dir() {
        cmd.arg("--plugin-dir").arg(dir);
    }
    let mode = cfg.permission_mode.as_deref().unwrap_or("default");
    if mode != "default" {
        cmd.arg("--permission-mode").arg(mode);
    }
    if let Some(ref tools) = cfg.allowed_tools {
        for tool in tools {
            if !tool.is_empty() {
                cmd.arg("--allowedTools").arg(tool);
            }
        }
    }
    // Pre-approve the panel tools. MCP tools need approval by default, so
    // without this every cross-panel message raises a permission card.
    if panel_cfg.is_some() {
        cmd.arg("--allowedTools")
            .arg(crate::panelbus::spawn_config::allowed_tool_pattern());
    }
    if cfg.dangerously_skip_permissions {
        cmd.arg("--dangerously-skip-permissions");
    }
    // ALWAYS declare the stdio prompt channel: the CLI only injects the
    // AskUserQuestion tool (and routes plan approval) when a prompt channel
    // exists. Verified compatible with --dangerously-skip-permissions —
    // tool permissions stay bypassed while questions still arrive as
    // can_use_tool control requests answered over stdin.
    cmd.arg("--permission-prompt-tool").arg("stdio");

    cmd.current_dir(&cfg.cwd);

    // Clear ALL env vars and only inherit whitelisted ones. Prevents
    // CLAUDECODE / CLAUDE_CODE_ENTRYPOINT etc. from leaking into the child,
    // which would trigger "cannot launch inside another Claude Code session".
    cmd.env_clear();
    for (key, value) in std::env::vars() {
        let dominated = matches!(key.as_str(),
            "PATH" | "HOME" | "USERPROFILE" | "USERNAME" | "USER"
            | "SHELL" | "COMSPEC" | "LANG" | "TERM"
            | "NODE_PATH" | "NVM_DIR" | "NVM_BIN" | "NVM_SYMLINK"
            | "TEMP" | "TMP" | "APPDATA" | "LOCALAPPDATA"
            | "SystemRoot" | "SYSTEMROOT" | "windir" | "SystemDrive"
            | "HOMEDRIVE" | "HOMEPATH"
            | "ProgramFiles" | "ProgramData" | "CommonProgramFiles"
            | "HTTP_PROXY" | "HTTPS_PROXY" | "NO_PROXY"
            | "http_proxy" | "https_proxy" | "no_proxy"
            | "PROCESSOR_ARCHITECTURE" | "NUMBER_OF_PROCESSORS"
            | "OS" | "PATHEXT"
        );
        let prefix_match = key.starts_with("LC_");
        if dominated || prefix_match {
            cmd.env(&key, &value);
        }
    }

    // Per-panel routing env (set last so it wins over anything inherited).
    if let Some(extra) = &cfg.env {
        for (key, value) in extra {
            cmd.env(key, value);
        }
    }

    cmd.stdin(Stdio::piped());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    eprintln!("[stream:{}] Spawning persistent process: {:?}", id, cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn claude: {}", e))?;
    eprintln!("[stream:{}] PID {}", id, child.id());

    let stdout = match child.stdout.take() {
        Some(s) => s,
        None => {
            let _ = child.kill();
            return Err("Failed to capture stdout".to_string());
        }
    };
    let stderr = child.stderr.take();
    let stdin = match child.stdin.take() {
        Some(s) => s,
        None => {
            let _ = child.kill();
            return Err("Failed to capture stdin".to_string());
        }
    };

    instance.generation += 1;
    let my_gen = instance.generation;
    instance.child = Some(child);
    instance.stdin = Some(Arc::new(Mutex::new(stdin)));
    drop(instances);

    let instances_arc = state.instances.clone();
    let (tx, rx) = mpsc::channel::<String>();
    let exit_code: Arc<Mutex<Option<i32>>> = Arc::new(Mutex::new(None));

    // Emitter thread: batches lines into __streamPushBatch evals, then
    // signals __streamExit once the channel closes.
    {
        let app = app.clone();
        let emitter_id = id.to_string();
        let exit_code = exit_code.clone();
        std::thread::spawn(move || {
            loop {
                let first = match rx.recv() {
                    Ok(l) => l,
                    Err(_) => break,
                };
                let mut batch = vec![first];
                let deadline = Instant::now() + Duration::from_millis(BATCH_WINDOW_MS);
                while batch.len() < BATCH_MAX_LINES {
                    let now = Instant::now();
                    if now >= deadline {
                        break;
                    }
                    match rx.recv_timeout(deadline - now) {
                        Ok(l) => batch.push(l),
                        Err(_) => break,
                    }
                }
                eval_batch(&app, &emitter_id, &batch);
            }
            let code = exit_code.lock().ok().and_then(|g| *g);
            let id_json = serde_json::to_string(&emitter_id).unwrap_or_default();
            let code_json = match code {
                Some(c) => c.to_string(),
                None => "null".to_string(),
            };
            let js = format!(
                "window.__streamExit && window.__streamExit({}, {})",
                id_json, code_json
            );
            let _ = eval_main(&app, &js);
        });
    }

    // Stdout reader thread: pumps NDJSON lines into the emitter channel and
    // refreshes the captured session id from every system/init event.
    {
        let reader_id = id.to_string();
        let instances_arc = instances_arc.clone();
        let exit_code = exit_code.clone();
        std::thread::spawn(move || {
            let reader = std::io::BufReader::new(stdout);
            for line in reader.lines() {
                let text = match line {
                    Ok(t) => t,
                    Err(_) => break,
                };
                if text.trim().is_empty() {
                    continue;
                }

                // Stop pumping if this process was replaced or cleared
                let stale = match instances_arc.lock() {
                    Ok(instances) => !matches!(
                        instances.get(&reader_id),
                        Some(inst) if inst.generation == my_gen
                    ),
                    Err(_) => true,
                };
                if stale {
                    break;
                }

                // Capture/refresh session_id from init events
                if text.len() < 65536 && text.contains("\"subtype\":\"init\"") {
                    if let Ok(msg) = serde_json::from_str::<serde_json::Value>(&text) {
                        if msg["type"] == "system" && msg["subtype"] == "init" {
                            if let Some(sid) = msg["session_id"].as_str() {
                                if let Ok(mut instances) = instances_arc.lock() {
                                    if let Some(inst) = instances.get_mut(&reader_id) {
                                        if inst.generation == my_gen {
                                            inst.session_id = Some(sid.to_string());
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                // Turn-completion signal for panel-bus waiters. Cheap substring
                // prefilter first — most lines are content deltas and parsing
                // every one of them would be wasteful. A `result` ends one
                // turn (countdown); a real `control_request` blocks the panel
                // (release everyone). Parse fully before trusting either so a
                // matching substring inside streamed assistant text can't fake
                // a terminal event.
                if text.contains("\"type\":\"result\"") {
                    if let Some(m) = serde_json::from_str::<serde_json::Value>(&text)
                        .ok()
                        .filter(|m| m["type"] == "result")
                    {
                        on_turn_result(
                            &instances_arc,
                            &reader_id,
                            my_gen,
                            TurnOutcome::Done {
                                is_error: m["is_error"].as_bool().unwrap_or(false),
                                subtype: m["subtype"].as_str().unwrap_or("").to_string(),
                                text: m["result"].as_str().map(|s| s.to_string()),
                            },
                        );
                    }
                } else if text.contains("\"type\":\"control_request\"") {
                    let request = serde_json::from_str::<serde_json::Value>(&text)
                        .ok()
                        .filter(|m| m["type"] == "control_request");
                    if let Some(request) = request {
                        if let (Some(rid), Ok(mut instances)) = (request["request_id"].as_str(), instances_arc.lock()) {
                            if let Some(inst) = instances.get_mut(&reader_id).filter(|i| i.generation == my_gen) {
                                inst.open_requests.push((rid.to_string(), text.clone()));
                            }
                        }
                        resolve_all_watchers(
                            &instances_arc,
                            &reader_id,
                            my_gen,
                            TurnOutcome::BlockedOnUser,
                        );
                    }
                } else if text.contains("\"type\":\"control_cancel_request\"") {
                    if let Some(rid) = serde_json::from_str::<serde_json::Value>(&text).ok()
                        .filter(|m| m["type"] == "control_cancel_request").and_then(|m| m["request_id"].as_str().map(String::from)) {
                        close_request(&instances_arc, &reader_id, &rid);
                    }
                }

                if tx.send(text).is_err() {
                    break;
                }
            }

            // stdout closed: release anyone still waiting rather than letting
            // them sit until their timeout.
            resolve_all_watchers(&instances_arc, &reader_id, my_gen, TurnOutcome::ProcessDied);

            // EOF (or stale): if still the current generation, take the child
            // out and reap it WITHOUT holding the map lock.
            let child_opt = match instances_arc.lock() {
                Ok(mut instances) => match instances.get_mut(&reader_id) {
                    Some(inst) if inst.generation == my_gen => {
                        inst.nothing_open();
                        inst.stdin = None;
                        inst.child.take()
                    }
                    _ => None,
                },
                Err(_) => None,
            };
            let mut code: Option<i32> = None;
            if let Some(mut child) = child_opt {
                let deadline = Instant::now() + Duration::from_secs(2);
                loop {
                    match child.try_wait() {
                        Ok(Some(status)) => {
                            code = status.code();
                            break;
                        }
                        Ok(None) if Instant::now() < deadline => {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                        _ => {
                            crate::util::proc::kill_tree(child.id());
                            let _ = child.kill();
                            break;
                        }
                    }
                }
            }
            if let Ok(mut g) = exit_code.lock() {
                *g = code;
            }
            // Dropping tx ends the emitter thread → __streamExit fires
        });
    }

    // Stderr reader thread — forwards lines to __streamError (the frontend
    // classifies fatal vs warning).
    if let Some(stderr_stream) = stderr {
        let stderr_id = id.to_string();
        let app = app.clone();
        std::thread::spawn(move || {
            let reader = std::io::BufReader::new(stderr_stream);
            for line in reader.lines() {
                match line {
                    Ok(text) => {
                        if !text.trim().is_empty() {
                            eprintln!("[claude-stderr:{}] {}", stderr_id, text);
                            let id_json = serde_json::to_string(&stderr_id).unwrap_or_default();
                            let err_json = serde_json::to_string(&text).unwrap_or_default();
                            let js = format!(
                                "window.__streamError && window.__streamError({}, {})",
                                id_json, err_json
                            );
                            let _ = eval_main(&app, &js);
                        }
                    }
                    Err(_) => break,
                }
            }
        });
    }

    Ok(())
}

/// Register or update an instance's config. Idempotent — never touches a
/// running process, so callers can invoke it freely on mount/remount.
#[tauri::command]
pub async fn stream_configure(
    id: String,
    cwd: String,
    model: Option<String>,
    system_prompt: Option<String>,
    session_id: Option<String>,
    mcp_config_path: Option<String>,
    claude_tools: Option<Vec<String>>,
    permission_mode: Option<String>,
    allowed_tools: Option<Vec<String>>,
    dangerously_skip_permissions: Option<bool>,
    env: Option<std::collections::HashMap<String, String>>,
    state: tauri::State<'_, StreamJsonManager>,
) -> Result<(), String> {
    let work_dir = claude_paths::resolve_work_dir(&cwd);
    let mut instances = state.instances.lock().map_err(|e| e.to_string())?;

    if let Some(instance) = instances.get_mut(&id) {
        instance.config.cwd = work_dir;
        instance.config.model = model;
        instance.config.system_prompt = system_prompt;
        instance.config.mcp_config_path = mcp_config_path;
        instance.config.claude_tools = claude_tools.unwrap_or_default();
        instance.config.permission_mode = permission_mode;
        instance.config.allowed_tools = allowed_tools;
        instance.config.dangerously_skip_permissions =
            dangerously_skip_permissions.unwrap_or(false);
        instance.config.env = env;
        if instance.session_id.is_none() {
            instance.session_id = session_id.filter(|s| !s.is_empty());
        }
    } else {
        instances.insert(
            id,
            StreamInstance {
                config: StreamConfig {
                    cwd: work_dir,
                    model,
                    system_prompt,
                    mcp_config_path,
                    claude_tools: claude_tools.unwrap_or_default(),
                    permission_mode,
                    allowed_tools,
                    dangerously_skip_permissions: dangerously_skip_permissions.unwrap_or(false),
                    thinking_budget_tokens: None,
                    env,
                },
                session_id: session_id.filter(|s| !s.is_empty()),
                child: None,
                stdin: None,
                generation: 0,
                request_counter: 0,
                turn_watchers: Vec::new(),
                pending_turns: 0,
                open_requests: Vec::new(),
            },
        );
    }
    Ok(())
}

/// Build the user-message content: plain string, or a content-block array
/// when images are attached (base64-embedded, as the API expects).
fn build_user_content(message: &str, images: Option<Vec<String>>) -> serde_json::Value {
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    let paths = match images {
        Some(p) if !p.is_empty() => p,
        _ => return serde_json::Value::String(message.to_string()),
    };

    let mut blocks: Vec<serde_json::Value> = Vec::new();
    if !message.trim().is_empty() {
        blocks.push(serde_json::json!({ "type": "text", "text": message }));
    }
    for path in paths {
        match std::fs::read(&path) {
            Ok(bytes) => {
                let ext = std::path::Path::new(&path)
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|s| s.to_lowercase());
                let media_type = match ext.as_deref() {
                    Some("jpg") | Some("jpeg") => "image/jpeg",
                    Some("gif") => "image/gif",
                    Some("webp") => "image/webp",
                    _ => "image/png",
                };
                blocks.push(serde_json::json!({
                    "type": "image",
                    "source": {
                        "type": "base64",
                        "media_type": media_type,
                        "data": STANDARD.encode(&bytes)
                    }
                }));
            }
            Err(e) => eprintln!("[stream] failed to read image {}: {}", path, e),
        }
    }
    serde_json::Value::Array(blocks)
}

/// Send a user turn. Spawns the persistent process lazily on first use and
/// respawns (resuming the session) if the previous process died.
#[tauri::command]
pub async fn stream_send_message(
    id: String,
    message: String,
    images: Option<Vec<String>>,
    app: AppHandle,
    state: tauri::State<'_, StreamJsonManager>,
) -> Result<(), String> {
    send_user_turn(&id, &message, images, &app, &state)
}

/// The body of `stream_send_message`, callable from Rust (the panel bus injects
/// cross-panel messages through here rather than round-tripping via the
/// webview).
pub fn send_user_turn(
    id: &str,
    message: &str,
    images: Option<Vec<String>>,
    app: &AppHandle,
    state: &tauri::State<'_, StreamJsonManager>,
) -> Result<(), String> {
    crate::hibernation::ensure_awake(app, id)?;
    ensure_process(id, app, state)?;

    let payload = serde_json::json!({
        "type": "user",
        "message": { "role": "user", "content": build_user_content(message, images) }
    });

    let stdin = get_stdin(state, id)?;
    if let Err(first_err) = write_line(&stdin, &payload) {
        eprintln!("[stream:{}] write failed ({}), respawning once", id, first_err);
        // Process likely died — tear down and retry once with --resume.
        {
            let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
            if let Some(instance) = instances.get_mut(id) {
                teardown_process(instance, false);
            }
        }
        ensure_process(id, app, state)?;
        let stdin = get_stdin(state, id)?;
        write_line(&stdin, &payload)?;
    }
    // The line is in — count the turn so a watcher registered before it knows
    // how many results to let pass before claiming one.
    if let Ok(mut instances) = state.instances.lock() {
        if let Some(inst) = instances.get_mut(id) {
            inst.pending_turns += 1;
        }
    }
    Ok(())
}

/// Answer a control request from the CLI (permission prompt, AskUserQuestion,
/// plan approval). `response` is the inner payload, e.g.
/// {"behavior":"allow","updatedInput":{...}}.
#[tauri::command]
pub async fn stream_control_response(
    id: String,
    request_id: String,
    response: serde_json::Value,
    state: tauri::State<'_, StreamJsonManager>,
) -> Result<(), String> {
    let envelope = serde_json::json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": response
        }
    });
    let stdin = get_stdin(&state, &id)?;
    write_line(&stdin, &envelope)?;
    close_request(&state.instances, &id, &request_id);
    Ok(())
}

fn close_request(instances: &Mutex<HashMap<String, StreamInstance>>, id: &str, request_id: &str) {
    if let Ok(mut instances) = instances.lock() {
        if let Some(instance) = instances.get_mut(id) { instance.open_requests.retain(|(rid, _)| rid != request_id); }
    }
}

#[derive(serde::Serialize)]
pub struct Rejoined {
    /// A turn is still running.
    busy: bool,
    /// Unanswered questions, as the CLI sent them.
    requests: Vec<String>,
}

/// What a page that replaces a crashed one cannot know about a running chat.
#[tauri::command]
pub async fn stream_rejoin(id: String, state: tauri::State<'_, StreamJsonManager>) -> Result<Option<Rejoined>, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    Ok(instances.get(&id).filter(|i| i.child.is_some()).map(|i| Rejoined {
        busy: i.pending_turns > 0,
        requests: i.open_requests.iter().map(|(_, line)| line.clone()).collect(),
    }))
}

/// Send an app-initiated control request (interrupt, set_model,
/// set_permission_mode, set_max_thinking_tokens, …). `payload` holds the
/// subtype-specific fields.
#[tauri::command]
pub async fn stream_control_request(
    id: String,
    subtype: String,
    payload: Option<serde_json::Value>,
    app: AppHandle,
    state: tauri::State<'_, StreamJsonManager>,
) -> Result<String, String> {
    if subtype == "set_permission_mode" && payload.as_ref().and_then(|p| p["mode"].as_str()) != Some("bypassPermissions") {
        crate::fastsh::forget(&app,&id);
    }
    let request_id = {
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances
            .get_mut(&id)
            .ok_or_else(|| format!("Stream instance '{}' not found", id))?;
        instance.request_counter += 1;
        format!("req_{}_{}", instance.request_counter, std::process::id())
    };

    let mut request = serde_json::Map::new();
    request.insert("subtype".to_string(), serde_json::Value::String(subtype));
    if let Some(serde_json::Value::Object(extra)) = payload {
        for (k, v) in extra {
            request.insert(k, v);
        }
    }

    let envelope = serde_json::json!({
        "type": "control_request",
        "request_id": request_id,
        "request": serde_json::Value::Object(request)
    });
    let stdin = get_stdin(&state, &id)?;
    write_line(&stdin, &envelope)?;
    Ok(request_id)
}

/// Real /clear: end the current process (graceful EOF, then kill), forget the
/// session id, keep the config. The next send starts a brand-new conversation.
#[tauri::command]
pub async fn stream_clear(
    id: String,
    state: tauri::State<'_, StreamJsonManager>,
) -> Result<(), String> {
    let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
    if let Some(instance) = instances.get_mut(&id) {
        teardown_process(instance, true);
        instance.session_id = None;
    }
    Ok(())
}

/// Tab close: tear everything down and drop the instance entry.
#[tauri::command]
pub async fn stream_kill(
    id: String,
    app: AppHandle,
    state: tauri::State<'_, StreamJsonManager>,
) -> Result<(), String> {
    {
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        if let Some(mut instance) = instances.remove(&id) {
            teardown_process(&mut instance, false);
        }
    }
    // Panel closed: drop its per-panel bus state and config file so nothing
    // accumulates and the token stops living on disk.
    if let Some(bus) = app.try_state::<crate::panelbus::PanelBus>() {
        bus.forget_panel(&id);
    }
    crate::panelbus::spawn_config::remove_for_panel(&id);
    crate::fastsh::forget(&app,&id);
    Ok(())
}

/// Update the model; applies live via the control protocol when running.
#[tauri::command]
pub async fn stream_set_model(
    id: String,
    model: String,
    state: tauri::State<'_, StreamJsonManager>,
) -> Result<(), String> {
    let stdin_opt = {
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances
            .get_mut(&id)
            .ok_or_else(|| format!("Stream instance '{}' not found", id))?;
        instance.config.model = Some(model.clone());
        instance.request_counter += 1;
        instance
            .stdin
            .clone()
            .map(|s| (s, format!("req_{}_{}", instance.request_counter, std::process::id())))
    };
    if let Some((stdin, request_id)) = stdin_opt {
        let envelope = serde_json::json!({
            "type": "control_request",
            "request_id": request_id,
            "request": { "subtype": "set_model", "model": model }
        });
        // Best-effort: if the process just died, the next spawn picks the
        // model up from config anyway.
        let _ = write_line(&stdin, &envelope);
    }
    Ok(())
}

/// Update the thinking budget; applies live via set_max_thinking_tokens.
#[tauri::command]
pub async fn stream_set_thinking(
    id: String,
    thinking_budget_tokens: Option<u32>,
    state: tauri::State<'_, StreamJsonManager>,
) -> Result<(), String> {
    let stdin_opt = {
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances
            .get_mut(&id)
            .ok_or_else(|| format!("Stream instance '{}' not found", id))?;
        instance.config.thinking_budget_tokens = thinking_budget_tokens;
        instance.request_counter += 1;
        instance
            .stdin
            .clone()
            .map(|s| (s, format!("req_{}_{}", instance.request_counter, std::process::id())))
    };
    if let Some((stdin, request_id)) = stdin_opt {
        let tokens_value = match thinking_budget_tokens {
            Some(n) => serde_json::json!(n),
            None => serde_json::Value::Null,
        };
        let envelope = serde_json::json!({
            "type": "control_request",
            "request_id": request_id,
            "request": { "subtype": "set_max_thinking_tokens", "max_thinking_tokens": tokens_value }
        });
        let _ = write_line(&stdin, &envelope);
    }
    Ok(())
}
