use super::{release, Fastsh};
use serde_json::{json, Value};
use std::{collections::HashMap, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::{mpsc, oneshot, watch},
    time::timeout,
};

type Reply = oneshot::Sender<Result<Value, String>>;
pub(super) enum Request {
    Call(u64, Value, Reply),
    Cancel(u64),
}

async fn write(input: &mut ChildStdin, message: Value) -> Result<(), String> {
    let mut bytes = message.to_string().into_bytes();
    bytes.push(b'\n');
    input
        .write_all(&bytes)
        .await
        .map_err(|_| "Fastsh disconnected.".to_string())
}

type Output = Lines<BufReader<ChildStdout>>;
async fn read(output: &mut Output) -> Result<Value, String> {
    let line = output
        .next_line()
        .await
        .map_err(|_| "Cannot read Fastsh output.")?
        .ok_or("Fastsh exited.")?;
    serde_json::from_str(&line).map_err(|_| "Unexpected Fastsh response.".into())
}

async fn handshake(input: &mut ChildStdin, output: &mut Output) -> Result<(), String> {
    write(
        input,
        json!({"jsonrpc":"2.0","id":0,"method":"initialize","params":{
            "protocolVersion":"2025-06-18","capabilities":{},
            "clientInfo":{"name":"TesaWorks","version":env!("CARGO_PKG_VERSION")}
        }}),
    )
    .await?;
    let reply = read(output).await?;
    if reply["id"] != 0 || !reply["result"]["capabilities"]["tools"].is_object() {
        return Err("Fastsh did not advertise MCP tools.".into());
    }
    write(
        input,
        json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
    )
    .await
}

// One reader and one private request ID space for all HTTP clients. No command
// is replayed on failure: the child may already have made filesystem changes.
async fn serve(manager: &Fastsh, child: &mut Child, generation: u64) -> Result<(), String> {
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
    timeout(Duration::from_secs(10), handshake(&mut input, &mut output))
        .await
        .map_err(|_| "Fastsh startup timed out.")??;
    let (tx, mut rx) = mpsc::unbounded_channel();
    {
        let mut state = manager.state();
        if generation != state.generation || !state.settings.enabled {
            return Ok(());
        }
        state.sender = Some(tx);
        state.pid = child.id();
        state.error = None;
    }
    let mut pending: HashMap<u64, Reply> = HashMap::new();
    loop {
        tokio::select! {
            msg = rx.recv() => match msg {
                Some(Request::Call(id,params,reply)) => {
                    if reply.is_closed() { continue; }
                    write(&mut input,json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":params})).await?;
                    pending.insert(id,reply);
                }
                Some(Request::Cancel(id)) => {
                    if pending.remove(&id).is_some() {
                        write(&mut input,json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":id}})).await?;
                    }
                }
                None => return Ok(()),
            },
            result = read(&mut output) => {
                let mut msg = result?;
                let Some(reply) = msg["id"].as_u64().and_then(|id| pending.remove(&id)) else {continue};
                let value = if msg["result"].is_object() { Ok(msg["result"].take()) }
                    else { Err(msg["error"]["message"].as_str().unwrap_or("Fastsh request failed.").to_string()) };
                let _ = reply.send(value);
            }
        }
    }
}

async fn launch(manager: &Fastsh) -> Result<Child, String> {
    let exe = release::ensure(&manager.0.dir).await?;
    let mut cmd = Command::new(&exe);
    cmd.arg("mcp")
        .current_dir(&manager.0.dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .env_clear();
    // An agent process may have launched TesaWorks. Do not forward its tokens,
    // API keys, MCP variables or custom shell settings to the shared worker.
    for key in [
        "PATH",
        "PATHEXT",
        "SystemRoot",
        "SystemDrive",
        "WINDIR",
        "COMSPEC",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "HOME",
        "USERNAME",
        "APPDATA",
        "LOCALAPPDATA",
        "HOMEDRIVE",
        "HOMEPATH",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramData",
        "PROCESSOR_ARCHITECTURE",
        "NUMBER_OF_PROCESSORS",
    ] {
        if let Some(v) = std::env::var_os(key) {
            cmd.env(key, v);
        }
    }
    cmd.env("FASTSH_NO_METRICS", "1");
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    cmd.spawn()
        .map_err(|e| format!("Could not start Fastsh: {e}"))
}

/// It worked for a while, so earlier failures say nothing about this one.
fn after_run(failures: u32, ran: Duration) -> u32 {
    if ran >= Duration::from_secs(60) { 0 } else { failures }
}

pub(super) async fn supervise(manager: Fastsh, mut control: watch::Receiver<u64>) {
    let mut failures = 0;
    loop {
        let generation = *control.borrow_and_update();
        let enabled = {
            let state = manager.state();
            if state.closing {
                return;
            }
            state.settings.enabled
        };
        if !enabled {
            if control.changed().await.is_err() {
                return;
            }
            continue;
        }
        let launched = tokio::select! {
            biased;
            _ = control.changed()=>continue,
            result = launch(&manager)=>result,
        };
        let result = match launched {
            Err(e) => Err(e),
            Ok(mut child) => {
                let started = std::time::Instant::now();
                let result = tokio::select! {
                    biased;
                    _ = control.changed()=>Ok(()),
                    result = serve(&manager,&mut child,generation)=>result,
                };
                if let Some(pid) = child.id() {
                    crate::util::proc::kill_tree(pid);
                    let _ = child.start_kill();
                }
                let _ = child.wait().await;
                failures = after_run(failures, started.elapsed());
                result
            }
        };
        {
            let mut state = manager.state();
            if state.generation != generation {
                continue;
            }
            state.sender = None;
            state.pid = None;
            state.error = result.err();
        }
        // Back off on a missing network or repeated crashes. Any user change
        // interrupts the wait immediately, including Retry and app shutdown.
        failures = (failures + 1u32).min(7);
        tokio::select! {
            _=control.changed()=>failures=0,
            _=tokio::time::sleep(Duration::from_secs(2u64.pow(failures)))=>{}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_worker_that_ran_well_starts_again_quickly() {
        assert_eq!(after_run(6, Duration::from_secs(3)), 6, "it keeps failing");
        assert_eq!(after_run(6, Duration::from_secs(3600)), 0);
    }
}
