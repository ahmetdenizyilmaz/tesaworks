//! Panel messaging and Agent Board MCP tools.
//!
//! Everything here runs in Rust. Delivery goes straight into the target's
//! stdin via `stream::manager::send_user_turn`; the webview is only told about
//! it afterwards so the message shows up in the target's transcript, and that
//! notification is fire-and-forget — losing it costs a bubble, not a message.

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use super::registry::Resolution;
use super::{PanelBus, SERVER_NAME};
use crate::pty::manager::PtyManager;
use crate::stream::manager::{StreamJsonManager, TurnOutcome};

const DEFAULT_WAIT_SECS: u64 = 60;
const MAX_WAIT_SECS: u64 = 300;
/// How long a sender waits for a terminal to be free before hearing "queued".
const TERMINAL_HOLD: std::time::Duration = std::time::Duration::from_secs(3);

pub fn definitions(app: &AppHandle) -> Vec<Value> {
    let mut definitions = vec![
        json!({
            "name": "list_panels",
            "description": "Find the agent sessions (Claude, Codex, OpenCode, Antigravity) open in this TesaWorks window, including \
        panels inside groups. Panel, session, subwindow, sub-window, pane, tab, chat, conversation, and \
        other agent refer to these same destinations. Call this when the user says 'the other session', \
        'another subwindow', or 'the other one', before sending a message or reading its context. \
        Returns names, qualified names, computer names, ids, providers, working directories, busy/reachable state and is_self. \
        Choose the matching non-self recipient; ask which one if several match. Does not list closed history. \
        Also lists local HTML app panels that the user has explicitly allowed this panel to message.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "send_to_panel",
            "description": "Send, tell, ask, message, or forward text to another open Claude or Codex \
        session in TesaWorks. Use for requests such as 'send the other session this message', 'tell the \
        backend subwindow', 'ask the other tab', or 'message the other agent'. Panel, session, subwindow, \
        sub-window, pane, tab, chat and conversation mean the same destination here. Call list_panels \
        to identify the recipient, then pass its returned name or id in panel. If several recipients \
        match, clarify; do not guess or broadcast. The message arrives as a visible user turn in that \
        session and is submitted automatically. Reply to a panel-message with this tool, not only in \
        your own conversation. Continue the authorized discussion without asking the user to relay replies. \
        Use wait_for_reply=false for back-and-forth exchanges. Busy Codex recipients queue messages for \
        automatic delivery, and so do terminals where the person is writing; a queued response means accepted, so do not resend. Stop when the task is \
        resolved, avoiding acknowledgement loops. Set wait_for_reply for an isolated request needing its answer. \
        Sending a message does not approve permissions or bypass a pending prompt. \
        For an allowed HTML app destination, delivery is to its asynchronous inbox; wait_for_reply is ignored. \
        Its replies arrive through this same panel messaging system. App private storage cannot be read with read_panel.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "panel": { "type": "string", "description": "The destination session/subwindow/pane/tab's exact panel name or id returned by list_panels. Use its id if names are duplicated; do not pass the literal words 'other session'." },
                    "message": { "type": "string", "description": "What to say. Include the context the other panel needs — it cannot see your conversation." },
                    "wait_for_reply": { "type": "boolean", "description": "Block until that panel finishes its turn and return what it said. Default false." },
                    "timeout_seconds": { "type": "number", "description": "Only with wait_for_reply. Default 60, maximum 300." }
                },
                "required": ["panel", "message"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "read_panel",
            "description": "Read the recent conversation from another open Claude or Codex session \
        (also called a panel, subwindow, sub-window, pane, tab, chat, or other agent) without interrupting it. \
        Use when asked what the other session said or decided. Call list_panels to identify it first.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "panel": { "type": "string", "description": "The destination session/subwindow/pane/tab's exact panel name or id from list_panels." },
                    "limit": { "type": "number", "description": "How many recent messages to return. Default 20." }
                },
                "required": ["panel"],
                "additionalProperties": false
            }
        }),
    ];
    if let Ok(tags) = crate::board::live_tags(app) {
        definitions.extend(crate::board::tools(&tags));
    }
    definitions.extend(crate::preview::definitions());
    definitions.extend(crate::computer::desk::definitions(app));
    definitions
}

/// Computer control answers with MCP content, because it also returns pictures.
pub async fn computer(app: &AppHandle, caller_id: &str, name: &str, args: Value) -> Result<Vec<Value>, String> {
    let local = app.state::<PanelBus>().with_registry(|r| r.get(caller_id).is_some_and(|p| {
        p.remote_device_id.is_none() && matches!(p.kind.as_str(), "terminal" | "chat")
    }));
    if !local { return Err("Computer control needs an open agent panel on this computer.".into()); }
    crate::computer::desk::call(app, caller_id, name, args).await
}

pub async fn call(
    app: &AppHandle,
    caller_id: &str,
    name: &str,
    args: Value,
) -> Result<Value, String> {
    let bus = app.state::<PanelBus>();
    if !bus.is_enabled() {
        return Err("panel messaging is switched off in this app's settings".into());
    }
    // The caller identifies itself by the URL it was configured with, not by
    // anything the model can influence. A panel that has been closed leaves its
    // tools inert even if its CLI is somehow still alive.
    if bus.with_registry(|r| r.get(caller_id).is_none()) {
        // CLAUDE_GUI_PANELBUS_DEBUG lets the roster be read without a real
        // panel id, so the endpoint can be exercised from curl or the MCP
        // inspector. Read-only, and still behind the bearer token.
        let debug_roster =
            name == "list_panels" && std::env::var("CLAUDE_GUI_PANELBUS_DEBUG").is_ok();
        if !debug_roster {
            return Err(format!(
                "this panel ({}) is no longer open, so its tools are inert",
                caller_id
            ));
        }
    }

    match name {
        "list_panels" => list_panels(app, caller_id),
        "send_to_panel" => send_to_panel(app, caller_id, args).await,
        "read_panel" => read_panel(app, caller_id, args).await,
        "list_board_tags" | "post_to_board" => {
            let panel = bus.with_registry(|r| r.get(caller_id).cloned())
                .filter(|p| p.remote_device_id.is_none() && matches!(p.kind.as_str(), "terminal" | "chat"))
                .ok_or("Agent Board requires a local MCP-connected agent panel.")?;
            if name == "list_board_tags" { Ok(json!({"tags":crate::board::live_tags(app)?})) }
            else { crate::board::publish(app.clone(),panel,args).await }
        }
        "open_preview" => {
            let cwd = bus.with_registry(|r| r.get(caller_id).cloned())
                .filter(|p| p.remote_device_id.is_none() && matches!(p.kind.as_str(), "terminal" | "chat"))
                .ok_or("Previews need an open agent panel on this computer.")?.cwd;
            crate::preview::offer(app, caller_id, Some(cwd).filter(|c| !c.is_empty()), args).await
        }
        other => Err(format!("unknown tool: {}", other)),
    }
}

fn list_panels(app: &AppHandle, caller_id: &str) -> Result<Value, String> {
    let bus = app.state::<PanelBus>();
    // Fetch the snapshot first; do not hold the registry lock while checking
    // HTML app permissions (the runtime also updates registry membership).
    let panels: Vec<Value> = bus.with_registry(|r| r.all())
            .into_iter()
            .filter(|p| p.kind != "html-plugin" || crate::html_plugins::can_receive(app, &p.id, caller_id))
            .map(|p| {
                json!({
                    "id": p.id,
                    "name": p.name,
                    "qualified_name": p.qualified_name(),
                    "computer": p.device_name,
                    "kind": p.kind,
                    "provider": p.provider.as_deref().unwrap_or("claude"),
                    "cwd": p.cwd,
                    "model": p.model,
                    "status": p.status,
                    "busy": p.busy,
                    "awaiting_user_input": p.awaiting_user,
                    "queued_messages": if p.remote_device_id.is_none() && p.provider.as_deref() == Some("codex") {
                        crate::codex::pending_panel_messages(app, &p.id)
                    } else if p.remote_device_id.is_none() && p.kind == "terminal" {
                        crate::pty::manager::held_messages(&app.state::<PtyManager>(), &p.id)
                    } else { 0 },
                    "reachable": p.reachable(),
                    "is_self": p.id == caller_id,
                })
            })
            .collect();
    let others = panels
        .iter()
        .filter(|p| p["is_self"] != json!(true))
        .count();
    Ok(json!({ "panels": panels, "other_panel_count": others }))
}

/// Shared lookup + guard rails for the two tools that take a `panel` argument.
fn resolve_target(
    bus: &PanelBus,
    caller_id: &str,
    args: &Value,
) -> Result<super::registry::PanelInfo, String> {
    let reference = args
        .get("panel")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if reference.is_empty() {
        return Err("`panel` is required — call list_panels first".into());
    }

    let target = bus.with_registry(|r| match r.resolve(&reference) {
        Resolution::One(p) => Ok(*p),
        Resolution::Ambiguous(candidates) => {
            let list = candidates
                .iter()
                .map(|c| format!("{} (id {})", c.name, short(&c.id)))
                .collect::<Vec<_>>()
                .join(", ");
            Err(format!(
                "more than one panel is called \"{}\": {}. Use the id instead.",
                reference, list
            ))
        }
        Resolution::NotFound => {
            let names = r
                .all()
                .iter()
                .filter(|p| p.id != caller_id)
                .map(|p| p.name.clone())
                .collect::<Vec<_>>();
            if names.is_empty() {
                Err("there are no other panels open in this window".into())
            } else {
                Err(format!(
                    "no panel called \"{}\". Open panels: {}",
                    reference,
                    names.join(", ")
                ))
            }
        }
    })?;

    if target.id == caller_id {
        return Err("that is this panel — a panel cannot message itself".into());
    }
    Ok(target)
}

async fn send_to_panel(app: &AppHandle, caller_id: &str, args: Value) -> Result<Value, String> {
    let target = resolve_target(&app.state::<PanelBus>(), caller_id, &args)?;
    let message = args["message"].as_str().unwrap_or("").trim();
    if message.is_empty() { return Err("`message` is required".into()); }
    announce_exchange(app, caller_id, &target.id, &target.name, message);
    let trace = crate::activity::begin_handoff(app, caller_id, &target, message);
    let result = send_to_panel_traced(app, caller_id, args, &trace).await;
    crate::activity::finish_handoff(app, &trace, &result);
    result
}

/// Tell the UI that one panel is talking to another (the office draws it as a
/// speech bubble and a line between the two characters). Fire-and-forget: a
/// missing window must never fail the delivery.
fn announce_exchange(app: &AppHandle, from_id: &str, to_id: &str, to_name: &str, message: &str) {
    let from_name = app
        .state::<PanelBus>()
        .with_registry(|r| r.get(from_id).map(|p| p.name.clone()))
        .unwrap_or_else(|| from_id.to_string());
    let preview: String = message.chars().take(160).collect();
    let _ = app.emit("panel-bus-message", json!({
        "from": from_id, "fromName": from_name, "to": to_id, "toName": to_name, "preview": preview,
        "at": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0),
    }));
}

/// What the other computer says about the message counts, not that it arrived there.
fn remote_reply(target: &super::registry::PanelInfo, result: Value) -> Value {
    let delivered = result["delivered"].as_bool().unwrap_or(true);
    let mut reply = json!({
        "delivered": delivered,
        "panel": target.name,
        "computer": target.device_name,
        "note": if delivered {
            "Delivered over the encrypted local-network connection. Remote sends are nonblocking; use read_panel for the reply."
        } else {
            "That computer has the message. It goes in by itself as soon as the panel is free. Do not resend. Continue your work."
        },
        "remote_result": result.clone(),
    });
    for key in ["accepted", "status"] { if !result[key].is_null() { reply[key] = result[key].clone(); } }
    reply
}

async fn send_to_panel_traced(app: &AppHandle, caller_id: &str, args: Value, trace: &str) -> Result<Value, String> {
    let bus = app.state::<PanelBus>();
    let target = resolve_target(&bus, caller_id, &args)?;
    if target.remote_device_id.is_none() { crate::hibernation::ensure_awake(app, &target.id)?; }

    let message = args
        .get("message")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if message.is_empty() {
        return Err("`message` is required".into());
    }
    if !target.reachable() {
        return Err(format!(
            "panel \"{}\" is a {} panel and cannot receive messages",
            target.name, target.kind
        ));
    }

    // Retain hop provenance without cutting off an authorized conversation.
    let hop = bus.next_hop(caller_id);

    let sender_name = bus
        .with_registry(|r| r.get(caller_id).map(|p| p.name.clone()))
        .unwrap_or_else(|| "another panel".to_string());

    if target.kind == "html-plugin" {
        let result = crate::html_plugins::receive(app, &target.id, caller_id, &sender_name, &message, hop)?;
        bus.record_inbound_hop(&target.id,hop);
        return Ok(result);
    }

    if let (Some(device_id), Some(remote_panel_id)) =
        (&target.remote_device_id, &target.remote_panel_id)
    {
        let sender = bus
            .with_registry(|r| r.get(caller_id).cloned())
            .ok_or("Sending panel is no longer open")?;
        let result = app
            .state::<crate::lan::LanManager>()
            .send_remote(device_id, remote_panel_id, &sender, &message, hop)
            .await?;
        bus.record_inbound_hop(&target.id, hop);
        return Ok(remote_reply(&target, result));
    }

    let wrapped = format!(
        "[panel-message from \"{}\" · hop {} · activity {}]\n{}",
        sender_name, hop, trace, message
    );

    let wait = args
        .get("wait_for_reply")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let wait_guard = if wait {
        bus.begin_wait(caller_id, &target.id)
    } else {
        None
    };
    let wait = wait_guard.is_some();

    if target.provider.as_deref() == Some("opencode") {
        bus.record_inbound_hop(&target.id, hop);
        return crate::opencode::deliver(app, &target.id, &wrapped, wait, args.get("timeout_seconds").and_then(Value::as_u64).unwrap_or(DEFAULT_WAIT_SECS)).await;
    }
    // Antigravity terminals are a native TUI: they take the generic paste path below.
    if target.provider.as_deref() == Some("antigravity") && target.kind == "chat" {
        bus.record_inbound_hop(&target.id, hop);
        return crate::antigravity::deliver(app, &target.id, &wrapped, wait, args.get("timeout_seconds").and_then(Value::as_u64).unwrap_or(DEFAULT_WAIT_SECS)).await;
    }
    if target.provider.as_deref() == Some("codex") {
        bus.record_inbound_hop(&target.id, hop);
        return crate::codex::deliver(
            app,
            &target.id,
            &wrapped,
            wait,
            args.get("timeout_seconds")
                .and_then(Value::as_u64)
                .unwrap_or(DEFAULT_WAIT_SECS),
            later(app, Some(trace), Sender::Panel(caller_id.into()), &target, &wrapped),
        )
        .await;
    }

    if target.kind == "terminal" {
        let result = deliver_to_terminal(app, &target, &wrapped, wait,
            later(app, Some(trace), Sender::Panel(caller_id.into()), &target, &wrapped)).await?;
        bus.record_inbound_hop(&target.id, hop);
        return Ok(result);
    }

    let stream_state = app.state::<StreamJsonManager>();
    // A panel in a collapsed group never mounted its ChatView, so it may never
    // have been configured. Do it from the registry rather than failing.
    crate::stream::manager::ensure_configured(
        &stream_state,
        &target.id,
        &target.cwd,
        target.model.clone(),
    )?;

    // Register the watcher BEFORE writing, or a fast turn can complete first.
    let watcher = if wait {
        Some(crate::stream::manager::watch_turn(
            &stream_state,
            &target.id,
        )?)
    } else {
        None
    };

    let started = std::time::Instant::now();
    crate::stream::manager::send_user_turn(&target.id, &wrapped, None, app, &stream_state)?;
    bus.record_inbound_hop(&target.id, hop);
    echo_into_transcript(app, &target.id, &wrapped);

    let Some(watcher) = watcher else {
        return Ok(json!({
            "delivered": true,
            "panel": target.name,
            "panel_id": target.id,
            "hop": hop,
            "note": "Delivered. Call read_panel later if you want to see the answer.",
        }));
    };

    let secs = args
        .get("timeout_seconds")
        .and_then(|v| v.as_u64())
        .unwrap_or(DEFAULT_WAIT_SECS)
        .clamp(5, MAX_WAIT_SECS);

    match tokio::time::timeout(std::time::Duration::from_secs(secs), watcher).await {
        Ok(Ok(TurnOutcome::Done {
            is_error,
            subtype,
            text,
        })) => Ok(json!({
            "delivered": true,
            "panel": target.name,
            "reply": text,
            "is_error": is_error,
            "subtype": subtype,
            "took_ms": started.elapsed().as_millis() as u64,
        })),
        Ok(Ok(TurnOutcome::BlockedOnUser)) => Ok(json!({
            "delivered": true,
            "panel": target.name,
            "status": "awaiting_user_input",
            "note": "That panel is waiting for the person to answer a permission prompt or question, \
        so it cannot reply yet. The message was delivered.",
        })),
        Ok(Ok(TurnOutcome::ProcessDied)) => Ok(json!({
            "delivered": true,
            "panel": target.name,
            "status": "process_ended",
            "note": "That panel's Claude process ended before replying.",
        })),
        Ok(Err(_)) => Ok(json!({
            "delivered": true,
            "panel": target.name,
            "status": "unknown",
            "note": "Delivered, but the reply channel closed before an answer arrived.",
        })),
        Err(_) => Ok(json!({
            "delivered": true,
            "panel": target.name,
            "status": "timed_out",
            "waited_seconds": secs,
            "note": "The message was delivered but that panel had not finished within the timeout. \
        Use read_panel later to see what it said.",
        })),
    }
}

/// Where a message came from, to say so when it could not go in after all.
#[derive(Clone)]
pub enum Sender { Panel(String), Remote { device: String, panel: String }, Nobody }

/// What a message that had to wait came to.
pub type Later = Box<dyn FnOnce(Result<(), String>) + Send>;

/// The sender was told not to wait and not to send again. So it has to hear
/// about it when the message is lost, for example because the panel was closed.
fn later(app: &AppHandle, trace: Option<&str>, sender: Sender, target: &super::registry::PanelInfo, text: &str) -> Later {
    let (app, trace, target, text) = (app.clone(), trace.map(str::to_owned), target.clone(), text.to_owned());
    Box::new(move |result| {
        if let Some(trace) = &trace {
            crate::activity::finish_handoff(&app, trace, &result.clone().map(|()| json!({"delivered": true})));
        }
        let Err(error) = result else { return };
        eprintln!("[panelbus] held message for {}: {error}", target.name);
        tauri::async_runtime::spawn(tell(app, sender, target, undelivered(&text, &error)));
    })
}

fn undelivered(text: &str, error: &str) -> impl Fn(&str) -> String {
    // The first line says who sent it. The sender knows that.
    let body = if text.starts_with("[panel-message from ") { text.split_once('\n').map_or(text, |(_, body)| body) } else { text };
    let start: String = body.chars().take(200).collect();
    let more = if body.chars().count() > 200 { "…" } else { "" };
    let error = error.trim_end_matches('.').to_owned();
    move |panel| format!("[TesaWorks] Your message to the panel \"{panel}\" was waiting and has NOT been delivered: {error}. It began with:\n{start}{more}")
}

/// Best effort, and never about a message of this kind: two closed panels must not keep each other busy.
fn tell(app: AppHandle, sender: Sender, target: super::registry::PanelInfo, notice: impl Fn(&str) -> String + Send + 'static) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(async move {
        let notice = notice(&target.name);
        let result = match sender {
            Sender::Nobody => return,
            Sender::Panel(id) => {
                let kind = app.state::<PanelBus>().with_registry(|r| r.get(&id).map(|p| p.kind.clone()));
                // Apps have no conversation to put it into.
                if kind.is_none_or(|kind| kind == "html-plugin") { return; }
                deliver_inbound(&app, &id, &notice, Sender::Nobody).await
            }
            Sender::Remote { device, panel } => app.state::<crate::lan::LanManager>().send_remote(&device, &panel, &target, &notice, 0).await,
        };
        if let Err(error) = result { eprintln!("[panelbus] could not tell the sender: {error}"); }
    })
}

async fn deliver_to_terminal(
    app: &AppHandle,
    target: &super::registry::PanelInfo,
    text: &str,
    wait: bool,
    later: Later,
) -> Result<Value, String> {
    if target.awaiting_user {
        return Err("That panel is waiting for a permission response or question; a message cannot answer that prompt.".into());
    }
    let sending = {
        let (app, id, text) = (app.clone(), target.id.clone(), text.to_owned());
        async move { crate::pty::manager::submit_to_instance(&app, &id, &text).await }
    };
    let mut sending = tokio::spawn(sending);
    let stopped = |e: tokio::task::JoinError| format!("Panel message delivery stopped: {e}");
    let Ok(result) = tokio::time::timeout(TERMINAL_HOLD, &mut sending).await else {
        tokio::spawn(async move { later(sending.await.map_err(stopped).and_then(|r| r)); });
        return Ok(json!({"accepted": true, "delivered": false, "status": "queued", "panel": target.name,
            "note": "The person is writing in that terminal, or has a question open there. The message is queued and \
    goes in by itself once they finish. You get a message if that fails. Do not resend. Continue your work."}));
    };
    result.map_err(stopped)??;
    Ok(json!({
        "delivered": true,
        "panel": target.name,
        "delivery": "best_effort",
        "note": if wait {
            "Pasted the message and sent Enter. Terminal panels give no completion signal, \
    so wait_for_reply was ignored — use read_panel or ask the person."
        } else {
            "Pasted the message and sent Enter. Terminal panels give no completion signal."
        },
    }))
}

async fn read_panel(app: &AppHandle, caller_id: &str, args: Value) -> Result<Value, String> {
    let bus = app.state::<PanelBus>();
    let target = resolve_target(&bus, caller_id, &args)?;
    if target.kind == "html-plugin" { return Err("HTML apps receive messages but do not expose their private storage as conversation history".into()); }
    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(20)
        .clamp(1, 100) as usize;

    if let (Some(device_id), Some(remote_panel_id)) =
        (&target.remote_device_id, &target.remote_panel_id)
    {
        return app
            .state::<crate::lan::LanManager>()
            .read_remote(device_id, remote_panel_id, limit)
            .await;
    }

    read_local(app, &target.id, limit).await
}

/// Deliver a request received over an authenticated LAN connection into a
/// local panel. It deliberately cannot target another remote panel, so peers
/// cannot turn TesaWorks into a transitive relay.
pub async fn deliver_inbound(
    app: &AppHandle,
    target_id: &str,
    wrapped: &str,
    sender: Sender,
) -> Result<Value, String> {
    crate::hibernation::ensure_awake(app, target_id)?;
    let bus = app.state::<PanelBus>();
    let target = bus
        .with_registry(|r| r.get(target_id).cloned())
        .ok_or("Target panel is no longer open")?;
    if target.remote_device_id.is_some() {
        return Err("Transitive LAN panel routing is not allowed".into());
    }
    if !target.reachable() {
        return Err(format!("panel \"{}\" cannot receive messages", target.name));
    }
    if target.provider.as_deref() == Some("opencode") {
        return crate::opencode::deliver(app, &target.id, wrapped, false, DEFAULT_WAIT_SECS).await;
    }
    if target.provider.as_deref() == Some("antigravity") && target.kind == "chat" {
        return crate::antigravity::deliver(app, &target.id, wrapped, false, DEFAULT_WAIT_SECS).await;
    }
    if target.provider.as_deref() == Some("codex") {
        return crate::codex::deliver(app, &target.id, wrapped, false, DEFAULT_WAIT_SECS, later(app, None, sender, &target, wrapped)).await;
    }
    if target.kind == "terminal" {
        return deliver_to_terminal(app, &target, wrapped, false, later(app, None, sender, &target, wrapped)).await;
    }
    let stream_state = app.state::<StreamJsonManager>();
    crate::stream::manager::ensure_configured(
        &stream_state,
        &target.id,
        &target.cwd,
        target.model.clone(),
    )?;
    crate::stream::manager::send_user_turn(&target.id, wrapped, None, app, &stream_state)?;
    echo_into_transcript(app, &target.id, wrapped);
    Ok(json!({"delivered":true,"panel":target.name}))
}

/// Read only a local panel. Used by both the MCP tool and the LAN request
/// handler, with the same transcript implementation and limits.
pub async fn read_local(app: &AppHandle, target_id: &str, limit: usize) -> Result<Value, String> {
    crate::hibernation::ensure_awake(app, target_id)?;
    let bus = app.state::<PanelBus>();
    let target = bus
        .with_registry(|r| r.get(target_id).cloned())
        .ok_or("Target panel is no longer open")?;
    if target.remote_device_id.is_some() {
        return Err("Transitive LAN panel reads are not allowed".into());
    }

    if target.provider.as_deref() == Some("opencode") {
        let messages = crate::opencode::read_recent(app, &target.id, limit).await?;
        return Ok(json!({"panel":target.name,"messages":messages}));
    }
    if target.provider.as_deref() == Some("antigravity") {
        if target.kind == "terminal" {
            return Ok(json!({"panel":target.name,"messages":[],
                "note":"Antigravity terminal panels expose no structured transcript in agy's supported interfaces. Ask the person, or use an Antigravity chat panel."}));
        }
        let messages = crate::antigravity::read_recent(app, &target.id, limit).await?;
        return Ok(json!({"panel":target.name,"messages":messages}));
    }
    if target.provider.as_deref() == Some("codex") {
        let messages = crate::codex::read_recent(app, &target.id, limit).await?;
        return Ok(json!({"panel":target.name,"messages":messages}));
    }

    // Prefer the live session id the stream manager refreshes from every
    // system/init event; fall back to whatever the registry last mirrored.
    let session_id = crate::stream::manager::session_id_of(app, &target.id)
        .or_else(|| bus.with_registry(|r| r.get(&target.id).and_then(|p| p.session_id.clone())));

    let Some(session_id) = session_id else {
        return Ok(json!({
            "panel": target.name,
            "messages": [],
            "note": "That panel has no conversation yet.",
        }));
    };

    let messages = crate::sessions::history_loader::read_recent(&target.cwd, &session_id, limit)?;
    Ok(json!({ "panel": target.name, "messages": messages }))
}

/// Best-effort UI echo so the injected turn shows up in the target's transcript.
fn echo_into_transcript(app: &AppHandle, target_id: &str, text: &str) {
    let Some(window) = app.get_webview("main") else {
        return;
    };
    let id_json = serde_json::to_string(target_id).unwrap_or_default();
    let text_json = serde_json::to_string(text).unwrap_or_default();
    let js = format!(
        "window.__panelInject && window.__panelInject({}, {})",
        id_json, text_json
    );
    let _ = window.eval(&js);
}

fn short(id: &str) -> String {
    id.chars().take(8).collect()
}

/// Tool name prefix the CLI uses for this server, e.g. `mcp__panels`.
pub fn tool_prefix() -> String {
    format!("mcp__{}", SERVER_NAME)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sender_hears_which_message_was_lost_and_why() {
        let notice = undelivered("[panel-message from \"One\" · hop 1 · activity x]\nPlease check the build.", "That panel's terminal closed.")("Two");
        assert!(notice.contains("\"Two\"") && notice.contains("NOT been delivered: That panel's terminal closed. It began with:\nPlease check the build."), "{notice}");
        assert!(!notice.contains("hop 1"));
        let long = undelivered(&"ş".repeat(5000), "closed")("Two");
        assert!(long.ends_with('…') && long.chars().count() < 400);
        // Goes into a terminal, where control characters are refused.
        assert!(!long.chars().any(|c| c.is_control() && c != '\n'));
    }

    #[test]
    fn a_message_that_waits_on_another_computer_is_not_called_delivered() {
        let target = crate::panelbus::registry::PanelInfo::ui_sender();
        let waiting = remote_reply(&target, json!({"accepted":true,"delivered":false,"status":"queued","note":"n"}));
        assert_eq!((&waiting["delivered"], &waiting["accepted"], &waiting["status"]), (&json!(false), &json!(true), &json!("queued")));
        assert!(waiting["note"].as_str().unwrap().contains("Do not resend"));
        let done = remote_reply(&target, json!({"delivered":true,"panel":"x"}));
        assert_eq!(done["delivered"], true);
        assert!(done.get("status").is_none());
        // Versions before 0.5 said nothing about it.
        assert_eq!(remote_reply(&target, json!({"ok":true}))["delivered"], true);
    }
}
