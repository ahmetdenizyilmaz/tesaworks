pub mod executable;
pub mod rpc;
mod history;
mod panel_delivery;
mod terminal_runtime;
mod terminal_startup;

use rpc::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{atomic::Ordering, Arc, Mutex};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub cwd: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub effort: String,
    #[serde(default = "default_sandbox")]
    pub sandbox: String,
    #[serde(default = "default_approval")]
    pub approval_policy: String,
    #[serde(default = "default_reviewer")]
    pub approvals_reviewer: String,
    #[serde(default)]
    pub instructions: String,
    #[serde(default)]
    pub executable_path: String,
    #[serde(default)]
    pub terminal: bool,
}
fn default_sandbox() -> String {
    "workspace-write".into()
}
fn default_approval() -> String {
    "on-request".into()
}
fn default_reviewer() -> String {
    "user".into()
}

impl Config {
    fn validate(&self) -> Result<(), String> {
        if !std::path::Path::new(&self.cwd).is_dir() {
            return Err("Choose an existing project folder for Codex.".into());
        }
        if !["read-only", "workspace-write", "danger-full-access"].contains(&self.sandbox.as_str())
        {
            return Err("Invalid Codex sandbox mode".into());
        }
        if !["on-request", "never"].contains(&self.approval_policy.as_str()) {
            return Err("Invalid Codex approval policy".into());
        }
        if !["user", "auto_review"].contains(&self.approvals_reviewer.as_str()) {
            return Err("Invalid Codex approval reviewer".into());
        }
        if !self
            .effort
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
        {
            return Err("Invalid Codex reasoning effort".into());
        }
        Ok(())
    }
    fn wire_sandbox(&self) -> &str {
        match self.sandbox.as_str() {
            "read-only" => "read-only",
            "danger-full-access" => "danger-full-access",
            _ => "workspace-write",
        }
    }

    fn thread_params(&self, mut overrides: Map<String, Value>) -> Value {
        overrides.insert("approvals_reviewer".into(), json!(self.approvals_reviewer));
        if !self.effort.is_empty() {
            overrides.insert("model_reasoning_effort".into(), json!(self.effort));
        }
        let mut params = json!({
            "cwd":self.cwd,"sandbox":self.wire_sandbox(),"approvalPolicy":self.approval_policy,
            "approvalsReviewer":self.approvals_reviewer,"config":overrides
        });
        if !self.model.is_empty() {
            params["model"] = json!(self.model);
        }
        params
    }
}

pub struct Session {
    pub client: Arc<Client>,
    pub config: Config,
    pub initial: Value,
    resumable: bool,
    panel_delivery: panel_delivery::PanelDelivery,
}

#[derive(Default)]
pub struct CodexManager {
    sessions: Mutex<HashMap<String, Session>>,
    discovery: Mutex<Option<Arc<Client>>>,
    gate: tokio::sync::Mutex<()>,
    launch: Mutex<Launch>,
}

// The async gate serializes launches, but can be held for a long history
// read. Shutdown must also see the one process still in its handshake.
#[derive(Default)]
struct Launch {
    closing: bool,
    latest: std::sync::Weak<Client>,
}
impl CodexManager {
    pub fn panel_ids(&self) -> Vec<String> { self.sessions.lock().unwrap_or_else(|e| e.into_inner()).keys().cloned().collect() }
    pub fn process_ids(&self) -> Vec<(u32, String)> {
        self.sessions.lock().unwrap().iter()
            .filter_map(|(id, s)| Some((s.client.process_id()?, id.clone()))).collect()
    }
    pub fn client(&self, id: &str) -> Result<Arc<Client>, String> {
        self.sessions
            .lock()
            .unwrap()
            .get(id)
            .map(|s| s.client.clone())
            .ok_or_else(|| "Codex panel is not configured. Open or retry the panel first.".into())
    }
    pub fn close(&self, id: &str) {
        if let Some(session) = self.sessions.lock().unwrap().remove(id) {
            session.client.stop();
        }
    }
    pub fn kill_all(&self) {
        let pending = {
            let mut launch = self.launch.lock().unwrap();
            launch.closing = true;
            launch.latest.upgrade()
        };
        let sessions = std::mem::take(&mut *self.sessions.lock().unwrap());
        let discovery = self.discovery.lock().unwrap().take();
        let mut clients: Vec<_> = sessions.into_values().map(|s| s.client).chain(discovery).collect();
        if let Some(client) = pending {
            if !clients.iter().any(|c| Arc::ptr_eq(c, &client)) { clients.push(client); }
        }
        let children = clients.iter().filter_map(|client| client.take_child()).collect();
        crate::util::proc::stop_children(children);
        for client in clients {
            client.stop();
        }
    }
    async fn discovery(&self, path: Option<&str>) -> Result<Arc<Client>, String> {
        let _gate = self.gate.lock().await;
        let exe = executable::resolve(path)?;
        {
            let existing = self.discovery.lock().unwrap();
            if let Some(c) = &*existing {
                if c.alive.load(Ordering::Acquire)
                    && c.executable.program == exe.program
                    && c.executable.args == exe.args
                {
                    return Ok(c.clone());
                }
            }
        }
        if let Some(old) = self.discovery.lock().unwrap().take() {
            old.stop();
        }
        let client = Client::spawn_tracked("_discovery", exe, false, HashMap::new(), None, Some(self)).await?;
        *self.discovery.lock().unwrap() = Some(client.clone());
        Ok(client)
    }
}

/// Convert only supported MCP transport shapes; never write global Codex config.
pub fn translate_servers(servers: Map<String, Value>) -> Result<Map<String, Value>, String> {
    let mut config = Map::new();
    for (name, server) in servers {
        // Config overrides use dotted paths, so server names must not introduce another key.
        if !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            return Err(format!(
                "MCP server '{name}' must use letters, digits, underscores or hyphens for Codex."
            ));
        }
        if server["type"] == "sse" {
            return Err(format!("MCP server '{name}' uses legacy SSE, which this Codex integration does not support. Use Streamable HTTP."));
        }
        let mut value = Map::new();
        for key in ["command", "args", "env", "url"] {
            if let Some(v) = server.get(key) {
                value.insert(key.into(), v.clone());
            }
        }
        if let Some(v) = server.get("headers") {
            value.insert("http_headers".into(), v.clone());
        }
        if let Some(v) = server.get("bearer_token_env_var") {
            value.insert("bearer_token_env_var".into(), v.clone());
        }
        config.insert(format!("mcp_servers.{name}"), Value::Object(value));
    }
    Ok(config)
}

fn panel_overrides(
    app: &AppHandle,
    id: &str,
    config: &Config,
) -> Result<(Map<String, Value>, HashMap<String, String>), String> {
    let mut servers =
        crate::mcp::config::enabled_servers_json(&app.state::<crate::db::Database>())?;
    let mut env = HashMap::new();
    let bus = app.state::<crate::panelbus::PanelBus>();
    if let Some(url) = crate::fastsh::register(app,id,&config.cwd,crate::fastsh::Provider::Codex,
        config.sandbox=="danger-full-access" && config.approval_policy=="never"
            && !servers.contains_key("fastsh") && !servers.contains_key("tesaworks-fastsh")) {
        let key = "TESSERA_PANEL_BUS_TOKEN";
        env.insert(key.into(),bus.token_for(id));
        servers.insert("tesaworks-fastsh".into(),json!({"url":url,"bearer_token_env_var":key}));
    }
    if let Some(port) = bus.port.filter(|_| bus.is_enabled()) {
        let env_name = "TESSERA_PANEL_BUS_TOKEN";
        env.insert(env_name.into(), bus.token_for(id));
        servers.insert(
            crate::panelbus::SERVER_NAME.into(),
            json!({
                "url":format!("http://127.0.0.1:{port}/mcp/{id}"),
                "bearer_token_env_var":env_name
            }),
        );
    }
    Ok((translate_servers(servers)?, env))
}

// The native terminal can change /permissions without a reconnect. Always
// consult the effective thread policy, including the one returned on resume.
pub fn fastsh_access(app:&AppHandle,id:&str)->bool {
    app.state::<CodexManager>().client(id).is_ok_and(|client| {
        client.settings_event.lock().unwrap().as_ref().is_some_and(|event| {
            let policy=&event["message"]["params"]["threadSettings"];
            policy["sandboxPolicy"]["type"]=="dangerFullAccess" && policy["approvalPolicy"]=="never"
        })
    })
}

pub fn supported_request(method: &str) -> bool {
    matches!(
        method,
        "item/commandExecution/requestApproval"
            | "item/fileChange/requestApproval"
            | "item/permissions/requestApproval"
            | "item/tool/requestUserInput"
            | "mcpServer/elicitation/request"
    )
}

pub fn validate_response(request: &Value, response: &Value) -> Result<(), String> {
    let method = request["method"].as_str().unwrap_or("");
    match method {
        "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
            let decision = response["decision"].as_str().unwrap_or("");
            if !["accept", "acceptForSession", "decline", "cancel"].contains(&decision) {
                return Err("Invalid approval decision".into());
            }
            if let Some(available) = request["params"]["availableDecisions"].as_array() {
                if !available.contains(&response["decision"]) {
                    return Err("This decision was not offered by Codex".into());
                }
            }
        }
        "item/permissions/requestApproval" => {
            // UI supports denying or granting exactly the presented request for this turn.
            if response["permissions"] != json!({})
                && response["permissions"] != request["params"]["permissions"]
            {
                return Err("Permission response must match the displayed request".into());
            }
            if response.get("scope").is_some_and(|v| v != "turn") {
                return Err("Only turn-scoped grants are supported".into());
            }
        }
        "item/tool/requestUserInput" => {
            let questions = request["params"]["questions"]
                .as_array()
                .ok_or("Invalid question request")?;
            let answers = response["answers"].as_object().ok_or("Missing answers")?;
            for question in questions {
                let id = question["id"].as_str().ok_or("Missing question ID")?;
                if !answers
                    .get(id)
                    .and_then(|a| a["answers"].as_array())
                    .is_some_and(|a| !a.is_empty() && a.iter().all(Value::is_string))
                {
                    return Err("Answer each question before submitting".into());
                }
            }
        }
        "mcpServer/elicitation/request" => {
            if !["accept", "decline", "cancel"].contains(&response["action"].as_str().unwrap_or(""))
            {
                return Err("Invalid elicitation response".into());
            }
            if response["action"] == "accept" && request["params"]["mode"] != "url" {
                validate_form(&request["params"]["requestedSchema"], &response["content"])?;
            }
        }
        _ => return Err("Unsupported approval type".into()),
    }
    Ok(())
}

fn validate_form(schema: &Value, content: &Value) -> Result<(), String> {
    if schema["type"] != "object" {
        return Err("Unsupported MCP form schema".into());
    }
    let properties = schema["properties"]
        .as_object()
        .ok_or("Missing MCP form fields")?;
    let values = content.as_object().ok_or("Missing MCP form answers")?;
    if let Some(required) = schema["required"].as_array() {
        for key in required {
            if !values.contains_key(key.as_str().ok_or("Invalid required field")?) {
                return Err(format!("Missing required field: {key}"));
            }
        }
    }
    for (name, value) in values {
        let field = properties.get(name).ok_or("Unknown MCP form field")?;
        let valid = match field["type"].as_str().unwrap_or("") {
            "string" => value.as_str().is_some_and(|s| {
                let n = s.chars().count() as u64;
                !field["minLength"].as_u64().is_some_and(|min| n < min)
                    && !field["maxLength"].as_u64().is_some_and(|max| n > max)
            }),
            "boolean" => value.is_boolean(),
            "number" | "integer" => value.as_f64().is_some_and(|n| {
                (field["type"] != "integer" || n.fract() == 0.0)
                    && !field["minimum"].as_f64().is_some_and(|min| n < min)
                    && !field["maximum"].as_f64().is_some_and(|max| n > max)
            }),
            _ => false,
        };
        if !valid
            || field["enum"]
                .as_array()
                .is_some_and(|choices| !choices.contains(value))
            || field["oneOf"]
                .as_array()
                .is_some_and(|choices| !choices.iter().any(|c| c["const"] == *value))
        {
            return Err(format!("Invalid answer for {name}"));
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn codex_discover(
    executable_path: Option<String>,
    state: tauri::State<'_, CodexManager>,
) -> Result<Value, String> {
    let c = state.discovery(executable_path.as_deref()).await?;
    let account = c
        .call("account/read", json!({"refreshToken":false}))
        .await?;
    let mut models = vec![];
    let mut cursor = Value::Null;
    loop {
        let page = c
            .call(
                "model/list",
                json!({"limit":100,"cursor":cursor,"includeHidden":false}),
            )
            .await?;
        models.extend(page["data"].as_array().cloned().unwrap_or_default());
        cursor = page["nextCursor"].clone();
        if cursor.is_null() {
            break;
        }
    }
    Ok(
        json!({"account":account,"models":models,"executable":c.executable.program.to_string_lossy()}),
    )
}

#[tauri::command]
pub async fn codex_history(
    cursor: Option<String>,
    search: Option<String>,
    executable_path: Option<String>,
    state: tauri::State<'_, CodexManager>,
) -> Result<Value, String> {
    let c = state.discovery(executable_path.as_deref()).await?;
    c.call("thread/list", json!({"cursor":cursor,"limit":50,"sortKey":"updated_at","searchTerm":search,"sourceKinds":[]})).await
}

#[tauri::command]
pub async fn codex_read_thread(
    thread_id: String,
    executable_path: Option<String>,
    state: tauri::State<'_, CodexManager>,
) -> Result<Value, String> {
    let c = state.discovery(executable_path.as_deref()).await?;
    history::read_thread(&c, &thread_id).await
}

pub async fn configure(
    id: String,
    config: Config,
    thread_id: Option<String>,
    app: &AppHandle,
    manager: &CodexManager,
) -> Result<Value, String> {
    config.validate()?;
    let _gate = manager.gate.lock().await;
    crate::hibernation::ensure_awake(app, &id)?;
    {
        let sessions = manager.sessions.lock().unwrap();
        if let Some(s) = sessions.get(&id) {
            if s.client.alive.load(Ordering::Acquire) {
                return Ok(snapshot_session(s));
            }
        }
        if let Some(wanted) = &thread_id {
            for (other, session) in sessions.iter() {
                if other != &id && session.client.thread.lock().unwrap().as_ref() == Some(wanted) {
                    return Err("That Codex conversation is already open in another panel.".into());
                }
            }
        }
    }
    manager.close(&id);
    let (overrides, env) = panel_overrides(app, &id, &config)?;
    let fastsh_tip = if overrides.contains_key("mcp_servers.tesaworks-fastsh") {
        app.state::<crate::fastsh::Fastsh>().instructions()
    } else { "" };
    let client = Client::spawn_tracked(
        &id,
        executable::resolve(Some(&config.executable_path))?,
        config.terminal,
        env,
        Some(app.clone()),
        Some(manager),
    )
    .await?;
    let mut params = config.thread_params(overrides);
    let bus_instructions = crate::panelbus::messaging_instructions(app);
    params["developerInstructions"] =
        json!(format!("{}\n{}\n{}", config.instructions, bus_instructions, fastsh_tip));
    let method = if let Some(sid) = thread_id.filter(|s| !s.is_empty()) {
        *client.thread.lock().unwrap() = Some(sid.clone());
        params["threadId"] = json!(sid);
        "thread/resume"
    } else {
        if config.terminal {
            // Native resume and TesaWorks's transcript reader use the legacy
            // history contract. Do not migrate existing saved conversations.
            params["historyMode"] = json!("legacy");
        }
        "thread/start"
    };
    let opened = if config.terminal && method == "thread/resume" {
        history::resume_terminal(&client, params).await
    } else {
        client.call(method, params).await
    };
    let mut initial = match opened {
        Ok(value) => value,
        Err(e) => {
            client.stop();
            return Err(e);
        }
    };
    let sid = match initial["thread"]["id"].as_str() {
        Some(id) => id.to_string(),
        None => {
            client.stop();
            return Err("Codex returned no thread ID.".into());
        }
    };
    *client.thread.lock().unwrap() = Some(sid.clone());
    crate::activity::observe_codex(app, &id, &json!({"method":"activity/session", "params":{
        "threadId":sid, "fresh":method == "thread/start"
    }}));
    if config.terminal && method == "thread/start" {
        if let Err(e) = terminal_startup::persist_empty_terminal(&client, &config, &mut initial).await {
            client.stop();
            return Err(format!("Cannot prepare the empty Codex terminal: {e}"));
        }
    }
    client.capture_initial_settings(&initial);
    let resumable = config.terminal || method == "thread/resume";
    let session = Session {
        panel_delivery: panel_delivery::PanelDelivery::new(client.clone()),
        client: client.clone(),
        config,
        initial,
        resumable,
    };
    let snapshot = snapshot_session(&session);
    manager.sessions.lock().unwrap().insert(id, session);
    client.publish(json!({"method":"tessera/ready","params":{"threadId":sid,"resumable":resumable}}));
    Ok(snapshot)
}

fn snapshot_session(s: &Session) -> Value {
    json!({"generation":s.client.generation,"thread":s.initial["thread"],"resumable":s.resumable,
        "historyDeferred":s.initial["historyDeferred"].as_bool().unwrap_or(false),
        "threadId":s.client.thread.lock().unwrap().clone(),
        "events":s.client.events.lock().unwrap().iter().cloned().collect::<Vec<_>>(),
        "settingsEvent":s.client.settings_event.lock().unwrap().clone(),
        "requests":s.client.requests.lock().unwrap().values().cloned().collect::<Vec<_>>(),
        "busy":s.client.busy.load(Ordering::Acquire),"alive":s.client.alive.load(Ordering::Acquire)})
}

#[tauri::command]
pub async fn codex_configure(
    id: String,
    config: Config,
    thread_id: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, CodexManager>,
) -> Result<Value, String> {
    configure(id, config, thread_id, &app, &state).await
}

pub async fn send(
    manager: &CodexManager,
    id: &str,
    text: &str,
    images: Vec<String>,
    model: Option<String>,
    effort: Option<String>,
) -> Result<Value, String> {
    send_to_client(&manager.client(id)?, text, images, model, effort).await
}

const BUSY_ERROR: &str = "This Codex panel is already working. Stop or wait for it to finish.";
const PENDING_REQUEST_ERROR: &str = "Answer this panel's pending request before sending another message.";

async fn send_to_client(
    client: &Arc<Client>,
    text: &str,
    images: Vec<String>,
    model: Option<String>,
    effort: Option<String>,
) -> Result<Value, String> {
    let mut input = Vec::new();
    if !text.trim().is_empty() {
        input.push(json!({"type":"text","text":text,"text_elements":[]}));
    }
    if images.len() > 8 {
        return Err("Attach up to 8 images per message.".into());
    }
    for image in images {
        if !image.starts_with("data:image/") {
            return Err("Only attached image data is accepted.".into());
        }
        input.push(json!({"type":"image","url":image}));
    }
    if input.is_empty() {
        return Err("Write a message or attach an image.".into());
    }
    if !client.requests.lock().unwrap().is_empty() {
        return Err(PENDING_REQUEST_ERROR.into());
    }
    let sid = client
        .thread
        .lock()
        .unwrap()
        .clone()
        .ok_or("Codex has no active thread")?;
    if client
        .busy
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Err(BUSY_ERROR.into());
    }
    let mut params = json!({"threadId":sid,"input":input});
    if let Some(m) = model.filter(|m| !m.is_empty()) {
        params["model"] = json!(m);
    }
    if let Some(e) = effort.filter(|e| !e.is_empty()) {
        params["effort"] = json!(e);
    }
    match client.call("turn/start", params).await {
        // Activity and turn identity come from ordered turn notifications. A
        // fast completion can precede this reply: never revive its finished ID.
        Ok(result) => Ok(result),
        Err(e) => {
            client.busy.store(false, Ordering::Release);
            Err(e)
        }
    }
}

#[tauri::command]
pub async fn codex_send(
    id: String,
    text: String,
    images: Option<Vec<String>>,
    model: Option<String>,
    effort: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, CodexManager>,
) -> Result<Value, String> {
    crate::hibernation::ensure_awake(&app, &id)?;
    send(
        &state,
        &id,
        &text,
        images.unwrap_or_default(),
        model,
        effort,
    )
    .await
}

#[tauri::command]
pub async fn codex_interrupt(
    id: String,
    state: tauri::State<'_, CodexManager>,
) -> Result<(), String> {
    let c = state.client(&id)?;
    let turn = c.turn.lock().unwrap().clone();
    let thread = c.thread.lock().unwrap().clone();
    if let (Some(turn), Some(thread)) = (turn, thread) {
        c.call("turn/interrupt", json!({"threadId":thread,"turnId":turn}))
            .await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn codex_respond(
    id: String,
    request_id: Value,
    response: Value,
    state: tauri::State<'_, CodexManager>,
) -> Result<(), String> {
    let c = state.client(&id)?;
    let request = c
        .requests
        .lock()
        .unwrap()
        .get(&request_id.to_string())
        .cloned()
        .ok_or("This request has already been resolved.")?;
    validate_response(&request, &response)?;
    c.notify(json!({"id":request_id,"result":response}))?;
    c.requests.lock().unwrap().remove(&request_id.to_string());
    c.publish(json!({"method":"serverRequest/resolved","params":{"requestId":request_id}}));
    Ok(())
}

#[tauri::command]
pub async fn codex_close(id: String, app: AppHandle, state: tauri::State<'_, CodexManager>) -> Result<(), String> {
    // A close racing initial configuration must run after insertion, otherwise
    // a server could appear after its panel was already removed.
    let _gate = state.gate.lock().await;
    state.close(&id);
    crate::fastsh::forget(&app,&id);
    Ok(())
}

#[tauri::command]
pub async fn codex_terminal_spawn(
    id: String,
    cols: u16,
    rows: u16,
    app: AppHandle,
    state: tauri::State<'_, CodexManager>,
    pty: tauri::State<'_, crate::pty::manager::PtyManager>,
) -> Result<(), String> {
    let c = state.client(&id)?;
    let endpoint = c.endpoint.as_ref().ok_or("This is not a terminal panel")?;
    let sid = c
        .thread
        .lock()
        .unwrap()
        .clone()
        .ok_or("Codex has no active thread")?;
    let config = state
        .sessions
        .lock()
        .unwrap()
        .get(&id)
        .ok_or("Missing configuration")?
        .config
        .clone();
    // Fresh terminals persist their empty metadata during configure. Also
    // tolerate a first turn still being flushed by an older session.
    let mut readable = false;
    for _ in 0..40 {
        match c
            .call("thread/read", json!({"threadId":sid,"includeTurns":false}))
            .await
        {
            Ok(_) => {
                readable = true;
                break;
            }
            Err(e) if e.contains("materialized") || e.contains("no rollout") => {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await
            }
            Err(e) => return Err(e),
        }
    }
    if !readable {
        return Err("Codex terminal history is not ready. Retry this panel without sending a bootstrap message.".into());
    }
    let executable = if config.executable_path.trim().is_empty() {
        match app.path().resource_dir() {
            Ok(dir) => terminal_runtime::renderer(&c.executable, dir).await,
            Err(_) => c.executable.clone(),
        }
    } else {
        c.executable.clone()
    };
    let mut cmd = portable_pty::CommandBuilder::new(&executable.program);
    cmd.args(&executable.args);
    cmd.args([
        "resume",
        "--remote",
        endpoint,
        "--remote-auth-token-env",
        "TESSERA_CODEX_REMOTE_TOKEN",
        &sid,
    ]);
    // A remote TUI must inherit the already configured thread's policy and
    // model. Codex rejects permission overrides on remote resume; passing CLI
    // -s/-a here prevents attachment instead of strengthening the policy.
    cmd.cwd(&config.cwd);
    cmd.env("TESSERA_CODEX_REMOTE_TOKEN", &c.token);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    for key in [
        "CODEX_THREAD_ID",
        "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
        "CLAUDECODE",
        "CLAUDE_CODE_CHILD_SESSION",
    ] {
        cmd.env_remove(key);
    }
    // Reopening TesaWorks restores the conversation, not permission to restart
    // a stopped goal. Dismiss only the known startup dialog with Escape.
    let quiet_goal_resume = quiet_goal_resume(&c, &sid).await;
    crate::pty::manager::spawn_prepared(id, cmd, cols, rows, &app, &pty, quiet_goal_resume)
}

async fn quiet_goal_resume(c: &Client, sid: &str) -> bool {
    matches!(
        tokio::time::timeout(std::time::Duration::from_secs(2),
            c.call("thread/goal/get", json!({"threadId":sid}))).await,
        Ok(Ok(goal)) if matches!(goal["goal"]["status"].as_str(),
            Some("paused" | "blocked" | "usageLimited" | "budgetLimited"))
    )
}

pub async fn deliver(
    app: &AppHandle,
    id: &str,
    text: &str,
    wait: bool,
    timeout: u64,
    later: crate::panelbus::tools::Later,
) -> Result<Value, String> {
    let manager = app.state::<CodexManager>();
    if manager.client(id).is_err() {
        let bus = app.state::<crate::panelbus::PanelBus>();
        let info = bus
            .with_registry(|r| r.get(id).cloned())
            .ok_or("Unknown Codex panel")?;
        let config = info
            .codex_config
            .ok_or("Codex panel has no configuration")?;
        configure(id.into(), config, info.session_id, app, &manager).await?;
    }
    let c = manager.client(id)?;
    let mut watcher = c.outcomes.subscribe();
    let delivery = manager.sessions.lock().unwrap().get(id)
        .ok_or("Codex panel closed before delivery")?.panel_delivery.clone();
    let queued = delivery.pending() > 0 || c.busy.load(Ordering::Acquire) ||
        !c.requests.lock().unwrap().is_empty();
    let mut receipt = delivery.enqueue(text.into())?;
    const CLOSED: &str = "Codex panel closed before delivery";
    let accepted = move |receipt: tokio::sync::oneshot::Receiver<_>| {
        tokio::spawn(async move {
            later(receipt.await.map_err(|_| CLOSED.to_owned()).and_then(|sent: Result<Value, String>| sent.map(|_| ())));
        });
        json!({"accepted":true,"delivered":false,"status":"queued",
            "note":"Queued for automatic delivery when this Codex turn finishes. You get a message if that fails. Do not resend. Continue your work; use send_to_panel for follow-up messages."})
    };
    if queued { return Ok(accepted(receipt)); }
    // A turn can start after the idle check. Release the caller rather than
    // leaving two agents blocked waiting for one another's current turns.
    let result = match tokio::time::timeout(std::time::Duration::from_secs(2), &mut receipt).await {
        Ok(Ok(result)) => result?,
        Ok(Err(_)) => return Err(CLOSED.into()),
        Err(_) => return Ok(accepted(receipt)),
    };
    if !wait {
        return Ok(json!({"delivered":true,"turnId":result["turn"]["id"]}));
    }
    match tokio::time::timeout(
        std::time::Duration::from_secs(timeout.clamp(5, 120)),
        async {
            loop {
                let outcome = watcher.recv().await?;
                if outcome["turn"]["id"] == result["turn"]["id"] ||
                    outcome["status"] == "awaiting_user_input" || outcome["status"] == "process_ended" {
                    return Ok::<_, tokio::sync::broadcast::error::RecvError>(outcome);
                }
            }
        },
    )
    .await
    {
        Ok(Ok(outcome)) => {
            let reply = read_recent(app, id, 10).await.unwrap_or(json!([]));
            Ok(json!({"delivered":true,"outcome":outcome,"messages":reply}))
        }
        _ => Ok(json!({"delivered":true,"status":"timed_out"})),
    }
}

pub fn pending_panel_messages(app: &AppHandle, id: &str) -> usize {
    app.state::<CodexManager>().sessions.lock().unwrap().get(id)
        .map(|s| s.panel_delivery.pending()).unwrap_or(0)
}

pub async fn read_recent(app: &AppHandle, id: &str, limit: usize) -> Result<Value, String> {
    let manager = app.state::<CodexManager>();
    let (c, sid) = match manager.client(id) {
        Ok(c) => {
            let sid = c
                .thread
                .lock()
                .unwrap()
                .clone()
                .ok_or("No Codex conversation")?;
            (c, sid)
        }
        Err(_) => {
            let bus = app.state::<crate::panelbus::PanelBus>();
            let info = bus
                .with_registry(|r| r.get(id).cloned())
                .ok_or("Unknown Codex panel")?;
            let Some(sid) = info.session_id else {
                return Ok(json!([]));
            };
            let path = info
                .codex_config
                .as_ref()
                .map(|c| c.executable_path.as_str());
            (manager.discovery(path).await?, sid)
        }
    };
    history::recent_turns(&c, &sid, limit).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_permissions_keep_human_approvals() {
        let config: Config = serde_json::from_value(json!({"cwd":"."})).unwrap();
        config.validate().unwrap();
        let params = config.thread_params(Map::new());
        assert_eq!(params["sandbox"], "workspace-write");
        assert_eq!(params["approvalPolicy"], "on-request");
        assert_eq!(params["approvalsReviewer"], "user");
    }

    #[test]
    fn auto_review_reaches_thread_and_config_without_expanding_access() {
        let config: Config = serde_json::from_value(json!({
            "cwd":".","approvalsReviewer":"auto_review"
        }))
        .unwrap();
        config.validate().unwrap();
        let overrides =
            json!({"approvals_reviewer":"user","mcp_servers.panels":{"url":"http://localhost"}})
                .as_object()
                .unwrap()
                .clone();
        let params = config.thread_params(overrides);
        assert_eq!(params["sandbox"], "workspace-write");
        assert_eq!(params["approvalPolicy"], "on-request");
        assert_eq!(params["approvalsReviewer"], "auto_review");
        assert_eq!(params["config"]["approvals_reviewer"], "auto_review");
        assert_eq!(
            params["config"]["mcp_servers.panels"]["url"],
            "http://localhost"
        );
        let mut invalid = config.clone();
        invalid.approvals_reviewer = "accept_everything".into();
        assert!(invalid.validate().is_err());
    }

    #[test]
    fn mcp_conversion_preserves_transport_and_rejects_sse() {
        let input = json!({"local":{"command":"node","args":["server.js"],"env":{"MODE":"test"}},"remote":{"type":"http","url":"http://127.0.0.1:1234","headers":{"X-Test":"yes"}}});
        let result = translate_servers(input.as_object().unwrap().clone()).unwrap();
        assert_eq!(result["mcp_servers.local"]["args"], json!(["server.js"]));
        assert_eq!(
            result["mcp_servers.remote"]["http_headers"]["X-Test"],
            "yes"
        );
        assert!(translate_servers(
            json!({"legacy":{"type":"sse"}})
                .as_object()
                .unwrap()
                .clone()
        )
        .is_err());
    }
    #[test]
    fn approval_choices_cannot_be_escalated() {
        let request = json!({"method":"item/commandExecution/requestApproval","params":{"availableDecisions":["decline","cancel"]}});
        assert!(validate_response(&request, &json!({"decision":"accept"})).is_err());
        assert!(validate_response(&request, &json!({"decision":"decline"})).is_ok());
        assert!(!supported_request("attestation/generate"));
    }
    #[test]
    fn permissions_are_not_expandable() {
        let request = json!({"method":"item/permissions/requestApproval","params":{"permissions":{"network":{"enabled":true}}}});
        assert!(validate_response(&request, &json!({"permissions":{},"scope":"turn"})).is_ok());
        assert!(validate_response(
            &request,
            &json!({"permissions":{"filesystem":{"write":["C:/"]}}})
        )
        .is_err());
    }
    #[test]
    fn form_responses_must_match_presented_schema() {
        let schema = json!({"type":"object","properties":{"count":{"type":"integer","minimum":1,"maximum":5},"mode":{"type":"string","enum":["slow","fast"]}},"required":["count"]});
        assert!(validate_form(&schema, &json!({"count":3,"mode":"slow"})).is_ok());
        assert!(validate_form(&schema, &json!({"count":6})).is_err());
        assert!(validate_form(&schema, &json!({"count":3,"mode":"unexpected"})).is_err());
        assert!(validate_form(&schema, &json!({})).is_err());
    }
}
