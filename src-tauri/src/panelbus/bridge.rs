//! `TesaWorks.exe --panel-mcp-bridge`: a stdio MCP server that forwards to this
//! app's loopback panel bus.
//!
//! Some CLIs (Antigravity's `agy`) load MCP servers only from one global file
//! and cannot be handed a per-session URL. They do pass their own environment
//! on to stdio servers, so TesaWorks starts each panel's CLI with that panel's
//! bus address and token, and this bridge turns the global entry back into a
//! per-panel connection. Started by anything else, it is an empty server.
use serde_json::{json, Value};
use std::io::{BufRead, Write};

pub const FLAG: &str = "--panel-mcp-bridge";
pub const URL_ENV: &str = "TESSERA_PANEL_BUS_URL";
pub const TOKEN_ENV: &str = "TESSERA_PANEL_BUS_TOKEN";

fn error(id: Value, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":message}})
}

/// Replies for a session TesaWorks did not start: valid MCP, no tools.
pub fn offline_reply(request: &Value) -> Option<Value> {
    let id = request.get("id")?.clone();
    let result = match request["method"].as_str() {
        Some("initialize") => json!({
            "protocolVersion": request["params"]["protocolVersion"].as_str().unwrap_or("2025-06-18"),
            "capabilities": {"tools": {"listChanged": false}},
            "serverInfo": {"name": "tessera-panels", "version": env!("CARGO_PKG_VERSION")},
            "instructions": "This session was not started from a TesaWorks panel, so TesaWorks's panel tools are not available here.",
        }),
        Some("tools/list") => json!({"tools": []}),
        Some("ping") => json!({}),
        _ => return Some(json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"not available outside a TesaWorks panel"}})),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

async fn forward(client: &reqwest::Client, url: &str, token: &str, request: &Value) -> Option<Value> {
    let response = client.post(url).bearer_auth(token).json(request).send().await;
    // Notifications get no reply, whatever happened to them.
    let id = request.get("id")?.clone();
    Some(match response {
        Ok(response) if response.status().is_success() => response
            .json::<Value>()
            .await
            .unwrap_or_else(|_| error(id, "TesaWorks returned an unreadable reply.")),
        Ok(response) => error(id, &format!(
            "TesaWorks refused this panel's request (HTTP {}). The panel was closed or TesaWorks restarted: restart this Antigravity panel.",
            response.status().as_u16()
        )),
        Err(_) => error(id, "TesaWorks is not reachable. It was closed or restarted: restart this Antigravity panel from TesaWorks."),
    })
}

/// Runs until stdin closes. Returns the process exit code.
pub fn run() -> i32 {
    let target = std::env::var(URL_ENV)
        .ok()
        .zip(std::env::var(TOKEN_ENV).ok())
        // Loopback only: this process must never carry a panel token anywhere else.
        .filter(|(url, token)| url.starts_with("http://127.0.0.1:") && !token.is_empty());
    // Read beside the answers: a tool that waits for another panel or for the
    // person must not hold back the other tools of the same agent.
    let (lines, requests) = tokio::sync::mpsc::unbounded_channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if lines.send(line).is_err() { break; }
        }
    });
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread().enable_all().build() else {
        return 1;
    };
    // send_to_panel can wait up to 300 seconds for the other panel's reply.
    let Ok(client) = reqwest::Client::builder().no_proxy().timeout(std::time::Duration::from_secs(330)).build() else {
        return 1;
    };
    let mut out = std::io::stdout().lock();
    let answer = move |request: Value| {
        let (client, target) = (client.clone(), target.clone());
        async move {
            match &target {
                Some((url, token)) => forward(&client, url, token, &request).await,
                None => offline_reply(&request),
            }
        }
    };
    runtime.block_on(serve(requests, answer, |reply| writeln!(out, "{reply}").and_then(|_| out.flush()).is_ok()));
    // Without waiting for requests nobody can receive an answer to any more.
    runtime.shutdown_background();
    0
}

/// After the last request, answers that are on their way may still come.
const LAST_ANSWERS: std::time::Duration = std::time::Duration::from_secs(5);

async fn serve<F: std::future::Future<Output = Option<Value>> + Send + 'static>(
    mut requests: tokio::sync::mpsc::UnboundedReceiver<String>, answer: impl Fn(Value) -> F, mut write: impl FnMut(Value) -> bool,
) {
    let screen = std::sync::Arc::new(tokio::sync::Mutex::new(()));
    let mut answers = tokio::task::JoinSet::new();
    let mut ended: Option<tokio::time::Instant> = None;
    loop {
        tokio::select! {
            line = requests.recv(), if ended.is_none() => match line {
                Some(line) => if let Ok(request) = serde_json::from_str::<Value>(line.trim_start_matches('\u{feff}')) {
                    // A click and the typing after it stay in order.
                    let turn = request["params"]["name"].as_str().is_some_and(|name| name.starts_with("computer_")).then(|| screen.clone());
                    let answer = answer(request);
                    answers.spawn(async move {
                        let _turn = match turn { Some(screen) => Some(screen.lock_owned().await), None => None };
                        answer.await
                    });
                },
                None => ended = Some(tokio::time::Instant::now() + LAST_ANSWERS),
            },
            Some(reply) = answers.join_next() => if let Ok(Some(reply)) = reply { if !write(reply) { return; } },
            _ = async { tokio::time::sleep_until(ended.unwrap()).await }, if ended.is_some() && !answers.is_empty() => return,
            else => return,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outside_tessera_the_bridge_is_a_valid_server_with_no_tools() {
        let init = offline_reply(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}})).unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(init["id"], 1);
        assert_eq!(offline_reply(&json!({"id":"a","method":"tools/list"})).unwrap()["result"]["tools"], json!([]));
        // Nothing can be called, and notifications are never answered.
        assert_eq!(offline_reply(&json!({"id":2,"method":"tools/call","params":{"name":"send_to_panel"}})).unwrap()["error"]["code"], -32601);
        assert!(offline_reply(&json!({"method":"notifications/initialized"})).is_none());
    }

    #[tokio::test]
    async fn a_waiting_tool_does_not_hold_back_the_others() {
        let (lines, requests) = tokio::sync::mpsc::unbounded_channel();
        let click = r#"{"id":"slow click","params":{"name":"computer_click"}}"#;
        for line in [r#"{"id":"slow"}"#, "not json", r#"{"method":"notification"}"#, click, r#"{"id":"type","params":{"name":"computer_type"}}"#, r#"{"id":"fast"}"#] { lines.send(line.to_owned()).unwrap(); }
        drop(lines);
        let mut replies = vec![];
        serve(requests, |request| async move {
            let id = request.get("id")?.clone();
            let wait = match id.as_str() { Some("slow") => 400, Some("slow click") => 150, _ => 0 };
            tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
            Some(json!({"id": id}))
        }, |reply| { replies.push(reply["id"].clone()); true }).await;
        assert_eq!(replies, ["fast", "slow click", "type", "slow"]);
    }

    #[tokio::test]
    async fn an_unreachable_or_refusing_tessera_is_reported_to_the_agent_not_hidden() {
        let client = reqwest::Client::builder().no_proxy().timeout(std::time::Duration::from_secs(5)).build().unwrap();
        // A closed loopback port: TesaWorks is not running any more.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://127.0.0.1:{}/mcp/panel", listener.local_addr().unwrap().port());
        drop(listener);
        let reply = forward(&client, &url, "token", &json!({"id":7,"method":"tools/list"})).await.unwrap();
        assert_eq!(reply["id"], 7);
        assert!(reply["error"]["message"].as_str().unwrap().contains("not reachable"));
        assert!(forward(&client, &url, "token", &json!({"method":"notifications/initialized"})).await.is_none());
    }
}
