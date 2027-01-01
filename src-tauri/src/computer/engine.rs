//! One running copy of the desktop engine: a stdio MCP server
//! (`agent/mcp_bridge.py` in the desktop controller project) that TesaWorks
//! starts for the panel in control and stops afterwards.
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

const START_TIMEOUT: Duration = Duration::from_secs(45);
/// A batch of steps with waits is the longest call the engine offers.
const CALL_TIMEOUT: Duration = Duration::from_secs(290);
const GRACE: Duration = Duration::from_secs(3);

struct Io {
    stdin: Option<ChildStdin>,
    lines: Lines<BufReader<ChildStdout>>,
    next: u64,
}

pub struct Engine {
    io: Mutex<Io>,
    child: Mutex<Child>,
    pid: Option<u32>,
    stopping: AtomicBool,
}

/// The Python program and script of a desktop controller: a copy of its
/// project with a `.venv`, or the built-in one (see `bundle`).
pub fn locate(folder: &Path) -> Option<(PathBuf, PathBuf)> {
    [(".venv/Scripts/python.exe", "agent/mcp_bridge.py"), (".venv/bin/python", "agent/mcp_bridge.py"),
        ("python/python.exe", "app/agent/mcp_bridge.py")]
        .iter()
        .map(|(python, script)| (folder.join(python), folder.join(script)))
        .find(|(python, script)| python.is_file() && script.is_file())
}

impl Engine {
    /// `folder` is the user's own copy; without one the built-in controller is used.
    pub async fn start(folder: Option<&Path>, owner: &str) -> Result<Self, String> {
        if let Some(folder) = folder { return Self::start_in(folder, None, owner).await; }
        let folder = tokio::task::spawn_blocking(super::bundle::folder).await.map_err(|e| e.to_string())??;
        Self::start_in(&folder, Some(&super::bundle::data_dir()), owner).await
    }

    /// `data`: where it keeps what it learns, if not in its own usual place.
    pub(super) async fn start_in(folder: &Path, data: Option<&Path>, owner: &str) -> Result<Self, String> {
        let (python, script) = locate(folder).ok_or("The desktop controller set in Settings → Computer was not found.")?;
        let mut command = Command::new(python);
        command.arg(&script).current_dir(script.parent().and_then(Path::parent).unwrap_or(folder));
        if let Some(data) = data { command.env("DESKTOP_AGENT_DATA", data); }
        Self::spawn(command, owner).await
    }

    pub(super) async fn spawn(mut command: Command, owner: &str) -> Result<Self, String> {
        command
            .env("AGI_AGENT_OWNER", owner)
            // Esc+Esc must stay final here: the next start asks the user again.
            .env("AGI_AGENT_STICKY_ABORT", "1")
            .env("PYTHONIOENCODING", "utf-8")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        let mut child = command.spawn().map_err(|e| format!("Could not start computer control: {e}"))?;
        let stdin = child.stdin.take().ok_or("Computer control has no input.")?;
        let stdout = child.stdout.take().ok_or("Computer control has no output.")?;
        let engine = Self {
            pid: child.id(),
            io: Mutex::new(Io { stdin: Some(stdin), lines: BufReader::new(stdout).lines(), next: 0 }),
            child: Mutex::new(child),
            stopping: AtomicBool::new(false),
        };
        let hello = json!({"protocolVersion":"2025-06-18","capabilities":{},
            "clientInfo":{"name":"tesaworks","version":env!("CARGO_PKG_VERSION")}});
        if let Err(error) = engine.request("initialize", hello, START_TIMEOUT).await {
            engine.stop().await;
            return Err(format!("Computer control did not start: {error}"));
        }
        let mut io = engine.io.lock().await;
        let ready = write(&mut io, &json!({"jsonrpc":"2.0","method":"notifications/initialized"})).await;
        drop(io);
        ready?;
        Ok(engine)
    }

    async fn request(&self, method: &str, params: Value, limit: Duration) -> Result<Value, String> {
        // One call at a time: there is one mouse and one keyboard.
        let mut io = self.io.lock().await;
        if self.stopping.load(Ordering::Acquire) {
            return Err("computer control was stopped".into());
        }
        io.next += 1;
        let id = io.next;
        write(&mut io, &json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})).await?;
        let reply = tokio::time::timeout(limit, async {
            loop {
                let line = io.lines.next_line().await.map_err(|e| e.to_string())?
                    .ok_or("computer control was stopped")?;
                // A call that timed out earlier may still answer: skip it.
                match serde_json::from_str::<Value>(&line) {
                    Ok(value) if value["id"] == id => return Ok::<_, String>(value),
                    _ => {}
                }
            }
        })
        .await
        .map_err(|_| format!("no answer after {} seconds", limit.as_secs()))??;
        match reply["error"]["message"].as_str() {
            Some(message) => Err(message.into()),
            None => Ok(reply["result"].clone()),
        }
    }

    /// The tool's MCP content blocks (text and pictures), passed on unchanged.
    pub async fn call(&self, tool: &str, arguments: Value) -> Result<Vec<Value>, String> {
        let result = self.request("tools/call", json!({"name":tool,"arguments":arguments}), CALL_TIMEOUT).await?;
        let content = result["content"].as_array().cloned().unwrap_or_default();
        if result["isError"] == true {
            let text: Vec<&str> = content.iter().filter_map(|b| b["text"].as_str()).collect();
            return Err(text.join("\n"));
        }
        Ok(content)
    }

    /// Closing its input lets the engine remove its screen border and lock.
    /// In the middle of an action it is ended at once: the user wants it to stop.
    pub async fn stop(&self) {
        self.stopping.store(true, Ordering::Release);
        if let Ok(mut io) = self.io.try_lock() {
            io.stdin.take();
            let mut child = self.child.lock().await;
            if tokio::time::timeout(GRACE, child.wait()).await.is_ok() {
                return;
            }
        }
        if let Some(pid) = self.pid {
            let _ = tokio::task::spawn_blocking(move || crate::util::proc::kill_tree(pid)).await;
        }
        let _ = tokio::time::timeout(GRACE, async { self.child.lock().await.wait().await }).await;
    }

    /// For app exit, where nothing can be awaited.
    pub fn kill(&self) {
        self.stopping.store(true, Ordering::Release);
        if let Some(pid) = self.pid {
            crate::util::proc::kill_tree(pid);
        }
    }

    #[cfg(test)]
    pub async fn exited(&self) -> bool {
        self.child.lock().await.try_wait().ok().flatten().is_some()
    }
}

async fn write(io: &mut Io, message: &Value) -> Result<(), String> {
    let stdin = io.stdin.as_mut().ok_or("computer control was stopped")?;
    stdin.write_all(format!("{message}\n").as_bytes()).await.map_err(|_| "computer control was stopped")?;
    stdin.flush().await.map_err(|_| "computer control was stopped".into())
}
