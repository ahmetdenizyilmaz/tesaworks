use super::{worker::Request, Fastsh, Provider};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tokio::sync::{mpsc, oneshot};

pub const INSTRUCTIONS:&str="Prefer Fastsh for compatible POSIX commands, file searches and independent command batches. Use your native terminal for PowerShell, interactive work or unavailable tools. Never repeat a potentially modifying command after an ambiguous failure. Respect all user and project restrictions.";

impl Fastsh {
    pub fn instructions(&self) -> &'static str {
        if self.state().settings.prefer {
            INSTRUCTIONS
        } else {
            "Fastsh provides Windows command tools in the current panel's project."
        }
    }
    pub fn definitions(&self, id: &str, agy: bool) -> Vec<Value> {
        if !self.available(id, agy) {
            return vec![];
        }
        let prefix = if agy { "fastsh_" } else { "" };
        let tip = if self.state().settings.prefer {
            "Prefer for compatible work. "
        } else {
            ""
        };
        [("run","cmd",json!({"type":"string","minLength":1}),
          "Run a POSIX command in this panel's working directory on Windows. Supports rg, fd, cat, jq, awk, outline, slice, fetch and external programs. Use the native shell for interactive work."),
         ("run_batch","cmds",json!({"type":"array","minItems":1,"maxItems":16,"items":{"type":"string","minLength":1}}),
          "Run up to 16 independent POSIX commands in parallel in this panel's working directory. Never batch dependent edits.")]
        .into_iter().map(|(name,field,schema,desc)|json!({
            "name":format!("{prefix}{name}"),"description":format!("{tip}{desc}"),
            "inputSchema":{"type":"object","properties":{(field):schema,
                "timeout_ms":{"type":"integer","minimum":1,"maximum":60000},
                "compact":{"type":"boolean","description":"Fold repeated output lines."}},
                "required":[field],"additionalProperties":false}
        })).collect()
    }
    pub fn cancel(&self, id: &str, rpc_id: &Value) {
        let s = self.state();
        if let Some(sender) = s.sender.as_ref() {
            for (seq, (panel, request)) in &s.pending {
                if panel == id && request == rpc_id {
                    let _ = sender.send(Request::Cancel(*seq));
                }
            }
        }
    }
    pub async fn call(
        &self,
        app: &AppHandle,
        id: &str,
        rpc_id: &Value,
        agy: bool,
        params: &Value,
    ) -> Value {
        let mut name = params["name"].as_str().unwrap_or_default();
        if agy {
            name = name.strip_prefix("fastsh_").unwrap_or_default();
        }
        let panel = self.state().panels.get(id).cloned();
        let result = match panel {
            _ if params.to_string().len() > 1024 * 1024 => {
                Err("Fastsh request is too large.".into())
            }
            Some(panel)
                if panel.provider == Provider::Codex && !crate::codex::fastsh_access(app, id) =>
            {
                Err("Codex full access is required. Use the native tools.".into())
            }
            Some(panel) if crate::hibernation::ensure_awake(app, id).is_ok() => {
                self.execute(id, rpc_id, agy, name, &params["arguments"], &panel.cwd)
                    .await
            }
            _ => Err("Fastsh is unavailable in this panel. Use the native tools.".into()),
        };
        result.unwrap_or_else(
            |error| json!({"isError":true,"content":[{"type":"text","text":error}]}),
        )
    }
    pub(super) async fn execute(
        &self,
        id: &str,
        rpc_id: &Value,
        agy: bool,
        name: &str,
        args: &Value,
        cwd: &str,
    ) -> Result<Value, String> {
        let (params, count) = prepare(name, args, cwd)?;
        let (active, rx) = {
            let mut s = self.state();
            if !s.settings.enabled
                || s.closing
                || !s
                    .panels
                    .get(id)
                    .is_some_and(|p| p.cwd == cwd && (p.provider == Provider::Antigravity) == agy)
            {
                return Err("Fastsh disabled for this panel. Use native tools.".into());
            }
            let (active, rx) = self.submit(&mut s, params)?;
            s.pending
                .insert(active.seq, (id.to_owned(), rpc_id.clone()));
            s.calls += 1;
            s.commands += count;
            (active, rx)
        };
        active.wait(rx, Duration::from_secs(75)).await
    }

    pub(super) fn submit(
        &self,
        s: &mut super::State,
        params: Value,
    ) -> Result<(InFlight<'_>, Response), String> {
        if s.pending.len() >= 16 {
            return Err("Fastsh is busy. No command was submitted.".into());
        }
        let sender = s
            .sender
            .clone()
            .ok_or("Fastsh is unavailable. Nothing was submitted. Use native tools.")?;
        let (reply, rx) = oneshot::channel();
        s.seq += 1;
        let seq = s.seq;
        sender
            .send(Request::Call(seq, params, reply))
            .map_err(|_| "Fastsh stopped before submission.")?;
        Ok((
            InFlight {
                manager: self,
                seq,
                sender,
                started: Instant::now(),
                finished: false,
                failed: true,
            },
            rx,
        ))
    }
}

type Response = oneshot::Receiver<Result<Value, String>>;

impl InFlight<'_> {
    pub(super) async fn wait(mut self, rx: Response, limit: Duration) -> Result<Value, String> {
        let result = tokio::time::timeout(limit, rx)
            .await
            .map_err(|_| "Fastsh timed out. Check for side effects before retrying.")?
            .map_err(|_| "Fastsh was interrupted. Check for side effects before retrying.")??;
        self.finished = true;
        self.failed = result["isError"] == true;
        Ok(result)
    }
}

// Also runs if a disconnected HTTP client drops a still-pending request.
pub(super) struct InFlight<'a> {
    manager: &'a Fastsh,
    seq: u64,
    sender: mpsc::UnboundedSender<Request>,
    started: Instant,
    finished: bool,
    failed: bool,
}
impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        if !self.finished {
            let _ = self.sender.send(Request::Cancel(self.seq));
        }
        let mut s = self.manager.state();
        // Only panel calls were registered in pending. Exclude local benchmarks.
        if s.pending.remove(&self.seq).is_some() {
            s.elapsed_ms += self.started.elapsed().as_millis() as u64;
            s.failures += u64::from(self.failed);
        }
    }
}

// Rebuild arguments from a small allowlist. Clients cannot set the shared
// process directory, override another panel's cwd, or access session/list.
pub(super) fn prepare(name: &str, args: &Value, cwd: &str) -> Result<(Value, u64), String> {
    let field = match name {
        "run" => "cmd",
        "run_batch" => "cmds",
        _ => return Err("Unknown Fastsh tool.".into()),
    };
    let obj = args.as_object().ok_or("Expected Fastsh arguments.")?;
    if obj
        .keys()
        .any(|k| k != field && k != "timeout_ms" && k != "compact")
    {
        return Err("Unexpected Fastsh argument.".into());
    }
    let commands = if name == "run" {
        std::slice::from_ref(&args[field])
    } else {
        args[field]
            .as_array()
            .ok_or("Missing cmds array.")?
            .as_slice()
    };
    if commands.is_empty()
        || commands.len() > 16
        || commands.iter().any(|cmd| {
            !cmd.as_str()
                .is_some_and(|v| !v.trim().is_empty() && !v.contains('\0'))
        })
    {
        return Err("Expected 1 to 16 nonempty commands.".into());
    }
    let timeout = obj
        .get("timeout_ms")
        .map_or(Some(30000), Value::as_u64)
        .filter(|n| (1..=60000).contains(n))
        .ok_or("Invalid timeout.")?;
    let compact = obj
        .get("compact")
        .map_or(Some(false), Value::as_bool)
        .ok_or("Invalid compact flag.")?;
    let mut arguments = json!({(field):args[field],"cwd":cwd,"timeout_ms":timeout,"compact":compact,"max_output_bytes":8800});
    if name == "run_batch" {
        arguments["max_concurrency"] = json!(4);
    }
    Ok((
        json!({"name":name,"arguments":arguments}),
        commands.len() as u64,
    ))
}
