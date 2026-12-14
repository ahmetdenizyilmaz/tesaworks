use std::collections::HashMap;
use tokio::sync::{oneshot, Mutex};

use tauri::{AppHandle, Emitter, Manager};
use crate::activity::{model::{Actor, Record, now}, record_api};

use super::providers;

pub struct LlmSession {
    pub provider: String,
    pub model: String,
    pub base_url: String,
    pub api_key: Option<String>,
    pub system_prompt: String,
    /// Forwarded to providers that accept it; the anthropic path ignores it
    /// (current Claude models reject the parameter).
    pub temperature: Option<f32>,
    // Removing or replacing a session drops the sender and cancels its task.
    cancel: Option<oneshot::Sender<()>>,
    request_id: Option<String>,
}

impl LlmSession {
    fn begin_request(&mut self, request_id: &str) -> Result<oneshot::Receiver<()>, String> {
        if self.cancel.as_ref().is_some_and(|tx| !tx.is_closed()) {
            return Err("A reply is already in progress".into());
        }
        let (tx, rx) = oneshot::channel();
        self.request_id = Some(request_id.to_owned());
        self.cancel = Some(tx);
        Ok(rx)
    }

    fn cancel_request(&mut self, request_id: &str) {
        if self.request_id.as_deref() == Some(request_id) {
            self.cancel.take();
        }
    }
}

async fn while_active<T>(cancel: oneshot::Receiver<()>, work: impl std::future::Future<Output=T>) -> Option<T> {
    tokio::select! {
        biased;
        _ = cancel => None,
        result = work => Some(result),
    }
}

pub struct LlmManager {
    sessions: Mutex<HashMap<String, LlmSession>>,
    client: reqwest::Client,
}

impl LlmManager {
    pub fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            client: reqwest::Client::new(),
        }
    }
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ChunkPayload<'a> {
    request_id: &'a str,
    content: String,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorPayload<'a> {
    request_id: &'a str,
    error: String,
}

#[tauri::command]
pub async fn llm_create_session(
    id: String,
    provider: String,
    model: String,
    base_url: String,
    api_key: Option<String>,
    system_prompt: String,
    temperature: Option<f32>,
    state: tauri::State<'_, LlmManager>,
) -> Result<(), String> {
    let session = LlmSession {
        provider,
        model,
        base_url,
        api_key,
        system_prompt,
        temperature,
        cancel: None,
        request_id: None,
    };
    state.sessions.lock().await.insert(id, session);
    Ok(())
}

#[tauri::command]
pub async fn llm_send_message(
    app_handle: AppHandle,
    state: tauri::State<'_, LlmManager>,
    id: String,
    messages_json: String,
    request_id: String,
) -> Result<(), String> {
    let mut sessions = state.sessions.lock().await;
    let session = sessions.get_mut(&id).ok_or("Session not found")?;

    let provider = session.provider.clone();
    let model = session.model.clone();
    let base_url = session.base_url.clone();
    let api_key = session.api_key.clone();
    let system_prompt = session.system_prompt.clone();
    let temperature = session.temperature;

    let request = providers::build_request(
        &state.client,
        &provider,
        &base_url,
        api_key.as_deref(),
        &model,
        &messages_json,
        &system_prompt,
        temperature,
    )?;

    let cancel = session.begin_request(&request_id)?;
    drop(sessions);

    let chunk_event = format!("llm-chunk-{}", id);
    let done_event = format!("llm-done-{}", id);
    let error_event = format!("llm-error-{}", id);

    let name = app_handle.try_state::<crate::panelbus::PanelBus>()
        .and_then(|bus| bus.with_registry(|r| r.get(&id).map(|p| p.name.clone())))
        .unwrap_or_else(|| id.clone());
    let mut record = Record::turn(format!("api:{}", uuid::Uuid::new_v4()),
        Actor { id: id.clone(), name, provider: provider.clone(), model: Some(model), device: None }, id.clone(), now());
    let messages: Vec<serde_json::Value> = serde_json::from_str(&messages_json).unwrap_or_default();
    record.set_prompt(messages.iter().rev().find(|m| m["role"] == "user").and_then(|m| m["content"].as_str()).unwrap_or("").to_string());
    record.status = "running".into();
    record_api(&app_handle, record.clone());
    tokio::spawn(async move {
        // Stop even while waiting for headers or an HTTP error body.
        let result = while_active(cancel, async {
            use futures_util::StreamExt;

            let response = request
                .send()
                .await
                .map_err(|e| format!("Request failed: {}", e))?;

            if !response.status().is_success() {
                let status = response.status();
                let body = response
                    .text()
                    .await
                    .unwrap_or_else(|_| "unknown".to_string());
                return Err(format!("HTTP {}: {}", status, body));
            }

            let mut stream = response.bytes_stream();
            let mut buffer = crate::util::stream_lines::StreamLines::default();
            let mut consume = |line: &str| {
                let line = line.trim();
                if line.is_empty() { return; }
                if let Some(usage) = providers::parse_usage(&provider, line, record.usage.as_ref()) {
                    record.usage = Some(usage);
                    record.updated_at = now();
                    record_api(&app_handle, record.clone());
                }
                if let Some(content) = providers::parse_sse_chunk(&provider, line) {
                    record.response.push_str(&content);
                    let _ = app_handle.emit(&chunk_event, ChunkPayload { request_id: &request_id, content });
                }
            };
            while let Some(chunk) = stream.next().await {
                let bytes = chunk.map_err(|e| format!("Stream error: {e}"))?;
                for line in buffer.push(&bytes) { consume(&line); }
                if buffer.pending_bytes() > 16 * 1024 * 1024 {
                    return Err("Streaming response line exceeds 16 MiB".into());
                }
            }
            consume(&buffer.finish());
            Ok::<(), String>(())
        }).await;
        let cancelled = result.is_none();
        let result = result.unwrap_or(Ok(()));

        record.updated_at = now();
        record.status = if cancelled { "interrupted" } else if result.is_err() { "failed" } else { "completed" }.into();
        if record.usage.is_none() { record.usage_note = Some("Provider did not report token usage.".into()); }
        record_api(&app_handle, record);
        match result {
            Ok(()) => {
                let _ = app_handle.emit(&done_event, &request_id);
            }
            Err(e) => {
                let _ = app_handle.emit(&error_event, ErrorPayload { request_id: &request_id, error: e });
            }
        }
    });

    Ok(())
}

#[tauri::command]
pub async fn llm_cancel(
    id: String,
    request_id: String,
    state: tauri::State<'_, LlmManager>,
) -> Result<(), String> {
    let mut sessions = state.sessions.lock().await;
    if let Some(session) = sessions.get_mut(&id) {
        session.cancel_request(&request_id);
    }
    Ok(())
}

#[tauri::command]
pub async fn llm_destroy_session(
    id: String,
    state: tauri::State<'_, LlmManager>,
) -> Result<(), String> {
    state.sessions.lock().await.remove(&id);
    Ok(())
}

#[tauri::command]
pub async fn llm_list_models(
    provider: String,
    base_url: String,
    api_key: Option<String>,
    state: tauri::State<'_, LlmManager>,
) -> Result<Vec<String>, String> {
    let url = providers::list_models_url(&provider, &base_url);
    let mut req = state.client.get(&url);
    if let Some(key) = &api_key {
        if provider == "openai" || provider == "openrouter" {
            req = req.bearer_auth(key);
        } else if provider == "anthropic" {
            req = req
                .header("x-api-key", key.as_str())
                .header("anthropic-version", "2023-06-01");
        } else if provider == "gemini" {
            // Gemini uses query param for auth, already in URL for streaming
            // For model listing, append key
            let url_with_key = format!("{}?key={}", url, key);
            req = state.client.get(&url_with_key);
        }
    }
    let response = req
        .send()
        .await
        .map_err(|e| format!("Failed to list models: {}", e))?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }
    let body: serde_json::Value = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;
    Ok(providers::parse_model_list(&provider, &body))
}

#[tauri::command]
pub async fn llm_check_connection(
    provider: String,
    base_url: String,
    state: tauri::State<'_, LlmManager>,
) -> Result<bool, String> {
    let url = match provider.as_str() {
        "openai" | "openrouter" | "lmstudio" | "anthropic" => {
            format!("{}/v1/models", base_url.trim_end_matches('/'))
        }
        "gemini" => format!("{}/v1beta/models", base_url.trim_end_matches('/')),
        "ollama" => format!("{}/api/tags", base_url.trim_end_matches('/')),
        _ => return Err(format!("Unknown provider: {}", provider)),
    };
    let result = state.client.get(&url).send().await;
    match result {
        Ok(resp) => Ok(resp.status().is_success()),
        Err(_) => Ok(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::{timeout, Duration};

    #[tokio::test]
    async fn cancelling_or_dropping_a_session_interrupts_pending_io() {
        let mut session = LlmSession {
            provider: "test".into(), model: String::new(), base_url: String::new(),
            api_key: None, system_prompt: String::new(), temperature: None, cancel: None, request_id: None,
        };
        let first = session.begin_request("one").unwrap();
        session.cancel_request("old");
        assert!(session.begin_request("two").is_err());
        session.cancel_request("one");
        assert_eq!(while_active(first, async { 1 }).await, None);
        assert_eq!(while_active(session.begin_request("two").unwrap(), async { 2 }).await, Some(2));
        let request = session.begin_request("three").unwrap();
        let task = tokio::spawn(while_active(request, std::future::pending::<()>()));
        tokio::task::yield_now().await;
        drop(session);
        assert_eq!(timeout(Duration::from_secs(2), task).await.unwrap().unwrap(), None);
    }
}
