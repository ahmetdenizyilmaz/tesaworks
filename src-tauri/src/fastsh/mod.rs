//! One Windows process per running TesaWorks instance. The authenticated
//! server exposes only stateless calls. Interactive shells stay with each CLI.
pub mod benchmark;
pub mod release;
mod tools;
mod worker;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard},
};
use tauri::{AppHandle, Manager};
use tokio::sync::{mpsc, watch};

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    enabled: bool,
    prefer: bool,
    check_updates: bool,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: release::SUPPORTED,
            prefer: true,
            check_updates: true,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Provider {
    Claude,
    Codex,
    OpenCode,
    Antigravity,
}

#[derive(Clone)]
struct Panel {
    cwd: String,
    provider: Provider,
}

struct State {
    settings: Settings,
    generation: u64,
    closing: bool,
    error: Option<String>,
    latest: Option<String>,
    pid: Option<u32>,
    sender: Option<mpsc::UnboundedSender<worker::Request>>,
    panels: HashMap<String, Panel>,
    seq: u64,
    pending: HashMap<u64, (String, Value)>,
    calls: u64,
    commands: u64,
    failures: u64,
    elapsed_ms: u64,
}
struct Inner {
    dir: PathBuf,
    state: Mutex<State>,
    control: watch::Sender<u64>,
    task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}
#[derive(Clone)]
pub struct Fastsh(Arc<Inner>);

impl Fastsh {
    pub fn new(dir: PathBuf) -> Self {
        let (control, _) = watch::channel(0);
        let (settings, error) = match std::fs::read(dir.join("settings.json")) {
            Ok(data) => match serde_json::from_slice(&data) {
                Ok(s) => (s, None),
                Err(_) => (
                    Settings {
                        enabled: false,
                        ..Default::default()
                    },
                    Some("Fastsh settings could not be read. Enable it to reset them.".into()),
                ),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Settings::default(), None),
            Err(e) => (
                Settings {
                    enabled: false,
                    ..Default::default()
                },
                Some(e.to_string()),
            ),
        };
        Self(Arc::new(Inner {
            dir,
            control,
            task: Mutex::new(None),
            state: Mutex::new(State {
                settings,
                generation: 0,
                closing: false,
                error,
                latest: None,
                pid: None,
                sender: None,
                panels: HashMap::new(),
                seq: 0,
                pending: HashMap::new(),
                calls: 0,
                commands: 0,
                failures: 0,
                elapsed_ms: 0,
            }),
        }))
    }
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn start(&self) {
        if !release::SUPPORTED {
            return;
        }
        let mut task = self.0.task.lock().unwrap();
        if task.is_none() {
            let settings = self.state().settings;
            if settings.enabled && settings.check_updates {
                let manager = Arc::downgrade(&self.0);
                tauri::async_runtime::spawn(async move {
                    if let (Ok(tag), Some(inner)) =
                        (release::fastsh_latest().await, manager.upgrade())
                    {
                        Fastsh(inner).state().latest = Some(tag);
                    }
                });
            }
            *task = Some(tauri::async_runtime::spawn(worker::supervise(
                self.clone(),
                self.0.control.subscribe(),
            )));
        }
    }
    pub fn shutdown(&self) {
        {
            let mut s = self.state();
            s.closing = true;
            self.restart(&mut s);
        }
        if let Some(task) = self.0.task.lock().unwrap().take() {
            let _ = tauri::async_runtime::block_on(task);
        }
    }
    fn restart(&self, s: &mut State) {
        s.generation += 1;
        s.error = None;
        s.sender = None;
        s.pid = None;
        self.0.control.send_replace(s.generation);
    }
    fn update(&self, settings: Settings, retry: bool) -> Result<(), String> {
        if !release::SUPPORTED {
            return Err("Unsupported platform.".into());
        }
        let mut s = self.state();
        if s.closing {
            return Err("TesaWorks is closing.".into());
        }
        let path = &self.0.dir;
        std::fs::create_dir_all(path).map_err(|e| e.to_string())?;
        let temp = path.join("settings.tmp");
        std::fs::write(&temp, serde_json::to_vec(&settings).unwrap())
            .and_then(|_| std::fs::rename(temp, path.join("settings.json")))
            .map_err(|e| e.to_string())?;
        let changed = s.settings.enabled != settings.enabled;
        s.settings = settings;
        if changed || (retry && s.pid.is_none()) {
            self.restart(&mut s);
        }
        Ok(())
    }
    pub fn forget(&self, id: &str) {
        let mut s = self.state();
        s.panels.remove(id);
        if let Some(tx) = s.sender.as_ref() {
            for (seq, (panel, _)) in &s.pending {
                if panel == id {
                    let _ = tx.send(worker::Request::Cancel(*seq));
                }
            }
        }
    }
    pub fn busy(&self, id: &str) -> bool {
        self.state().pending.values().any(|(k, _)| k == id)
    }
    fn status(&self) -> Value {
        let s = self.state();
        json!({"supported":release::SUPPORTED,"version":release::VERSION,"enabled":s.settings.enabled,
          "checkUpdates":s.settings.check_updates,"latest":s.latest,"prefer":s.settings.prefer,"pid":s.pid,"error":s.error,"calls":s.calls,
          "commands":s.commands,"failed":s.failures,"elapsedMs":s.elapsed_ms,"active":s.pending.len()})
    }
    fn register(&self, id: &str, cwd: &str, provider: Provider, allow: bool) -> bool {
        let mut s = self.state();
        s.panels.remove(id);
        if s.closing || !s.settings.enabled || !allow || !release::SUPPORTED || cwd.is_empty() {
            return false;
        }
        s.panels.insert(
            id.into(),
            Panel {
                cwd: cwd.into(),
                provider,
            },
        );
        true
    }
    pub fn available(&self, id: &str, agy: bool) -> bool {
        let s = self.state();
        !s.closing
            && s.settings.enabled
            && s.panels
                .get(id)
                .is_some_and(|p| (p.provider == Provider::Antigravity) == agy)
    }
}

pub fn claude_access(skip: bool, mode: Option<&str>) -> bool {
    mode == Some("bypassPermissions") || (skip && matches!(mode, None | Some("" | "default")))
}

// Reuse the authenticated loopback transport, but keep command tools OUT of
// the auto-approved "panels" server. agy has a single, user-installed bridge.
pub fn register(
    app: &AppHandle,
    id: &str,
    cwd: &str,
    provider: Provider,
    allow: bool,
) -> Option<String> {
    let service = app.try_state::<Fastsh>()?;
    let bus = app.try_state::<crate::panelbus::PanelBus>()?;
    let port = bus.port?;
    if !service.register(id, cwd, provider, allow) {
        return None;
    }
    Some(format!("http://127.0.0.1:{port}/fastsh/{id}"))
}

pub fn forget(app: &AppHandle, id: &str) {
    if let Some(service) = app.try_state::<Fastsh>() {
        service.forget(id);
    }
}

#[tauri::command]
pub fn fastsh_status(state: tauri::State<'_, Fastsh>) -> Value {
    state.status()
}

#[tauri::command]
pub async fn fastsh_configure(
    settings: Settings,
    retry: bool,
    state: tauri::State<'_, Fastsh>,
) -> Result<Value, String> {
    state.update(settings, retry)?;
    Ok(state.status())
}
#[cfg(test)]
mod tests;
