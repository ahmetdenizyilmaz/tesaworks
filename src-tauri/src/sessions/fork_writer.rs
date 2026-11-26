//! Write a conversation into a brand-new session file so the CLI resumes it
//! natively. Used by Fork: the new panel starts with the earlier turns in its
//! transcript and in the model's context, without any prompt tricks.
//!
//! Claude Code reads `~/.claude/projects/<encoded cwd>/<session>.jsonl`; Codex
//! reads `~/.codex/sessions/YYYY/MM/DD/rollout-<stamp>-<thread>.jsonl`. Both
//! formats were verified by resuming hand-written files with the CLIs.

use std::path::PathBuf;

use chrono::{DateTime, Duration, Utc};
use serde::Deserialize;
use serde_json::json;

use crate::util::claude_paths;

/// Fallback when no existing session file reveals the installed CLI version.
const CLAUDE_VERSION_FALLBACK: &str = "2.1.273";
/// The Codex release TesaWorks is built against.
const CODEX_VERSION: &str = "0.154.0";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkMessage {
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub timestamp: Option<String>,
}

fn stamp(base: DateTime<Utc>, index: usize, given: &Option<String>) -> DateTime<Utc> {
    given
        .as_deref()
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|t| t.with_timezone(&Utc))
        .unwrap_or(base + Duration::seconds(index as i64))
}

fn iso(t: DateTime<Utc>) -> String {
    t.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// The `version` the installed Claude Code writes, taken from any session file
/// it already produced, so the synthetic file looks like the CLI's own.
fn claude_version() -> String {
    let roots = claude_paths::projects_dirs();
    let mut newest: Option<(std::time::SystemTime, PathBuf)> = None;
    for dir in roots
        .iter()
        .flat_map(|root| std::fs::read_dir(root).into_iter().flatten())
        .flatten()
    {
        for file in std::fs::read_dir(dir.path()).into_iter().flatten().flatten() {
            let path = file.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let Ok(modified) = file.metadata().and_then(|m| m.modified()) else {
                continue;
            };
            if newest.as_ref().is_none_or(|(t, _)| modified > *t) {
                newest = Some((modified, path));
            }
        }
    }
    if let Some((_, path)) = newest {
        if let Ok(text) = std::fs::read_to_string(&path) {
            for line in text.lines().take(50) {
                if let Ok(value) = serde_json::from_str::<serde_json::Value>(line) {
                    if let Some(v) = value.get("version").and_then(|v| v.as_str()) {
                        return v.to_string();
                    }
                }
            }
        }
    }
    CLAUDE_VERSION_FALLBACK.to_string()
}

/// Create a Claude Code session file holding `messages` and return its id.
/// `model` labels the assistant turns; Claude Code only displays it.
#[tauri::command]
pub async fn session_write_fork(
    project_path: String,
    messages: Vec<ForkMessage>,
    model: Option<String>,
    config_dir: Option<String>,
) -> Result<String, String> {
    let home = config_dir.filter(|dir| !dir.trim().is_empty()).map(PathBuf::from)
        .unwrap_or_else(claude_paths::claude_home);
    if !home.is_absolute() { return Err("Claude config directory must be absolute".into()); }
    write_claude_fork(&home, project_path, messages, model, claude_version())
}

fn write_claude_fork(
    home: &std::path::Path,
    project_path: String,
    messages: Vec<ForkMessage>,
    model: Option<String>,
    version: String,
) -> Result<String, String> {
    if messages.is_empty() {
        return Err("Nothing to write".into());
    }
    let cwd = claude_paths::resolve_work_dir(&project_path);
    let encoded = claude_paths::encode_project_path(&cwd);
    let projects = home.join("projects");
    let dir = claude_paths::find_project_dir_in(&projects, &encoded)
        .unwrap_or_else(|| projects.join(&encoded));
    std::fs::create_dir_all(&dir).map_err(|e| format!("Create session directory: {e}"))?;

    let session_id = uuid::Uuid::new_v4().to_string();
    let model = model.filter(|m| !m.trim().is_empty()).unwrap_or_else(|| "claude".into());
    let base = Utc::now() - Duration::seconds(messages.len() as i64 + 1);
    let mut parent: Option<String> = None;
    let mut lines = Vec::with_capacity(messages.len());
    for (i, m) in messages.iter().enumerate() {
        let id = uuid::Uuid::new_v4().to_string();
        let when = iso(stamp(base, i, &m.timestamp));
        let common = json!({
            "parentUuid": parent,
            "isSidechain": false,
            "userType": "external",
            "cwd": cwd,
            "sessionId": session_id,
            "version": version,
            "gitBranch": "",
            "entrypoint": "cli",
            "uuid": id,
            "timestamp": when,
        });
        let mut line = common;
        if m.role == "user" {
            line["type"] = json!("user");
            line["message"] = json!({ "role": "user", "content": m.content });
        } else {
            line["type"] = json!("assistant");
            line["requestId"] = json!(format!("req_{}", &id[..8]));
            line["message"] = json!({
                "id": format!("msg_{}", id.replace('-', "")),
                "type": "message",
                "role": "assistant",
                "model": model,
                "content": [{ "type": "text", "text": m.content }],
                "stop_reason": "end_turn",
                "stop_sequence": null,
                "usage": { "input_tokens": 0, "output_tokens": 0 },
            });
        }
        lines.push(line.to_string());
        parent = Some(id);
    }
    let path = dir.join(format!("{session_id}.jsonl"));
    std::fs::write(&path, lines.join("\n") + "\n").map_err(|e| format!("Write session file: {e}"))?;
    Ok(session_id)
}

fn codex_home() -> PathBuf {
    std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")).join(".codex"))
}

/// Create a Codex rollout holding `messages` and return the new thread id.
#[tauri::command]
pub async fn codex_write_fork_thread(
    cwd: String,
    messages: Vec<ForkMessage>,
) -> Result<String, String> {
    if messages.is_empty() {
        return Err("Nothing to write".into());
    }
    let now = Utc::now();
    let dir = codex_home()
        .join("sessions")
        .join(now.format("%Y").to_string())
        .join(now.format("%m").to_string())
        .join(now.format("%d").to_string());
    std::fs::create_dir_all(&dir).map_err(|e| format!("Create rollout directory: {e}"))?;

    let thread_id = uuid::Uuid::new_v4().to_string();
    let base = now - Duration::seconds(messages.len() as i64 + 1);
    let mut lines = vec![json!({
        "timestamp": iso(base),
        "ordinal": 0,
        "type": "session_meta",
        "payload": {
            "session_id": thread_id,
            "id": thread_id,
            "timestamp": iso(base),
            "cwd": cwd,
            "originator": "tessera",
            "cli_version": CODEX_VERSION,
            "source": "cli",
            "model_provider": "openai",
            "history_mode": "paginated",
            "context_window": { "window_id": uuid::Uuid::new_v4().to_string() },
        },
    })
    .to_string()];
    // The app-server rebuilds turns from the task/turn markers around each
    // exchange, so wrap every user message (and the assistant reply that
    // follows it) the way the CLI itself records a turn.
    let mut ordinal = 0usize;
    let mut push = |when: DateTime<Utc>, kind: &str, payload: serde_json::Value, lines: &mut Vec<String>| {
        ordinal += 1;
        lines.push(
            json!({ "timestamp": iso(when), "ordinal": ordinal, "type": kind, "payload": payload }).to_string(),
        );
    };
    let mut i = 0;
    while i < messages.len() {
        let m = &messages[i];
        let when = stamp(base, i + 1, &m.timestamp);
        let turn_id = uuid::Uuid::new_v4().to_string();
        push(when, "event_msg", json!({ "type": "task_started", "turn_id": turn_id, "started_at": when.timestamp() }), &mut lines);
        push(when, "turn_context", json!({ "turn_id": turn_id, "root_turn_id": turn_id, "cwd": cwd, "workspace_roots": [cwd] }), &mut lines);
        let mut last_agent: Option<String> = None;
        // A turn is one user message followed by any assistant messages up to the next user message.
        let mut j = i;
        loop {
            let m = &messages[j];
            let user = m.role == "user";
            if j > i && user {
                break;
            }
            let when = stamp(base, j + 1, &m.timestamp);
            let msg_id = format!("msg_{}", uuid::Uuid::new_v4());
            push(when, "response_item", json!({
                "type": "message",
                "id": msg_id,
                "role": if user { "user" } else { "assistant" },
                "content": [{ "type": if user { "input_text" } else { "output_text" }, "text": m.content }],
            }), &mut lines);
            push(when, "event_msg", json!({
                "type": "item_completed",
                "thread_id": thread_id,
                "turn_id": turn_id,
                "item": if user {
                    json!({ "type": "UserMessage", "id": uuid::Uuid::new_v4().to_string(), "content": [{ "type": "text", "text": m.content }] })
                } else {
                    json!({ "type": "AgentMessage", "id": msg_id, "content": [{ "type": "Text", "text": m.content }], "phase": "final_answer" })
                },
            }), &mut lines);
            if !user {
                last_agent = Some(m.content.clone());
            }
            j += 1;
            if j >= messages.len() {
                break;
            }
        }
        let done = stamp(base, j, &None);
        push(done, "event_msg", json!({
            "type": "task_complete",
            "turn_id": turn_id,
            "last_agent_message": last_agent,
            "started_at": when.timestamp(),
            "completed_at": done.timestamp(),
        }), &mut lines);
        i = j;
    }
    let file = dir.join(format!(
        "rollout-{}-{thread_id}.jsonl",
        now.format("%Y-%m-%dT%H-%M-%S")
    ));
    std::fs::write(&file, lines.join("\n") + "\n").map_err(|e| format!("Write rollout: {e}"))?;
    Ok(thread_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_forks_stay_in_the_target_config_home_and_keep_other_histories_intact() {
        let root = std::env::temp_dir().join(format!("tessera-fork-routing-{}", uuid::Uuid::new_v4()));
        let shared = root.join("shared");
        let routed = root.join("routed");
        let cwd = root.join("project").to_string_lossy().into_owned();
        let encoded = claude_paths::encode_project_path(&cwd);
        let shared_project = shared.join("projects").join(&encoded);
        std::fs::create_dir_all(&shared_project).unwrap();
        std::fs::write(shared_project.join("existing.jsonl"), "keep this history").unwrap();
        let messages = vec![
            ForkMessage { role: "user".into(), content: "Original question".into(), timestamp: None },
            ForkMessage { role: "assistant".into(), content: "Original answer".into(), timestamp: None },
        ];
        let fork = write_claude_fork(&routed, cwd.clone(), messages.clone(), None, "fixture".into()).unwrap();
        let file = routed.join("projects").join(&encoded).join(format!("{fork}.jsonl"));
        let rows: Vec<serde_json::Value> = std::fs::read_to_string(file).unwrap().lines()
            .map(|line| serde_json::from_str(line).unwrap()).collect();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["sessionId"], fork);
        assert_eq!(rows[1]["parentUuid"], rows[0]["uuid"]);
        assert!(!shared_project.join(format!("{fork}.jsonl")).exists());
        assert_eq!(std::fs::read_to_string(shared_project.join("existing.jsonl")).unwrap(), "keep this history");
        let regular = write_claude_fork(&shared, cwd, messages, None, "fixture".into()).unwrap();
        assert!(shared_project.join(format!("{regular}.jsonl")).exists());
        assert!(!routed.join("projects").join(encoded).join(format!("{regular}.jsonl")).exists());
        // Only remove the unique temporary directory created by this test.
        assert!(root.starts_with(std::env::temp_dir()));
        std::fs::remove_dir_all(root).unwrap();
    }
}
