//! Work of a Claude session that neither its screen nor a process shows:
//! agents it sent off, and the moments it planned to wake up by itself.
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::time::{Duration, SystemTime};

/// Plans are looked for in the newest part of a transcript.
const TAIL: u64 = 4 * 1024 * 1024;
const MINUTE: i64 = 60_000;
/// Claude forgets a repeating task after seven days.
const TASK_LIFE: i64 = 7 * 24 * 60 * MINUTE;

/// An agent of this session wrote something during the last `quiet_for`.
pub fn agents_at_work(transcript: &Path, quiet_for: Duration) -> bool {
    let since = SystemTime::now().checked_sub(quiet_for).unwrap_or(SystemTime::UNIX_EPOCH);
    fn written(dir: &Path, since: SystemTime, depth: u8) -> bool {
        std::fs::read_dir(dir).is_ok_and(|entries| entries.flatten().any(|entry| entry.metadata().is_ok_and(|info|
            if info.is_dir() { depth > 0 && written(&entry.path(), since, depth - 1) }
            else { info.modified().is_ok_and(|at| at > since) })))
    }
    written(&transcript.with_extension("").join("subagents"), since, 2)
}

/// A wake-up or repeating task planned since `running_since` that is still to come.
pub fn planned(transcript: &Path, running_since: i64, now: i64) -> bool {
    let Ok(mut file) = std::fs::File::open(transcript) else { return false };
    let size = file.metadata().map_or(0, |m| m.len());
    let mut tail = Vec::new();
    if file.seek(SeekFrom::Start(size.saturating_sub(TAIL))).is_err() || file.take(TAIL + 1024).read_to_end(&mut tail).is_err() { return false; }
    let (mut wake_up, mut tasks) = (0, 0);
    for line in tail.split(|b| *b == b'\n') {
        // Plans are rare. Look for their names before reading a line as JSON.
        if !["\"ScheduleWakeup\"", "\"CronCreate\"", "\"CronDelete\""].iter().any(|name| line.windows(name.len()).any(|w| w == name.as_bytes())) { continue; }
        let Ok(line) = serde_json::from_slice::<serde_json::Value>(line) else { continue };
        let at = line["timestamp"].as_str().and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()).map_or(0, |t| t.timestamp_millis());
        // A plan lives in the process that made it.
        if line["type"] != "assistant" || at < running_since { continue; }
        for block in line["message"]["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "tool_use") {
            match block["name"].as_str() {
                Some("ScheduleWakeup") if block["input"]["stop"] == true => wake_up = 0,
                Some("ScheduleWakeup") => wake_up = at + (block["input"]["delaySeconds"].as_f64().unwrap_or(3600.) * 1000.) as i64 + 2 * MINUTE,
                Some("CronCreate") if at + TASK_LIFE > now => tasks += 1,
                Some("CronDelete") => tasks = (tasks - 1).max(0),
                _ => {}
            }
        }
    }
    wake_up > now || tasks > 0
}

#[cfg(test)]
mod tests {
    use super::*;

    const START: i64 = 1_800_000_000_000;
    fn line(minute: i64, name: &str, input: serde_json::Value) -> String {
        let at = chrono::DateTime::from_timestamp_millis(START + minute * MINUTE).unwrap().to_rfc3339();
        serde_json::json!({"type":"assistant","timestamp":at,"message":{"content":[{"type":"tool_use","name":name,"input":input}]}}).to_string() + "\n"
    }

    #[test]
    fn a_planned_wake_up_counts_until_it_has_passed_or_was_taken_back() {
        let dir = std::env::temp_dir().join(format!("tesaworks-waits-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("session.jsonl");
        let waits = |lines: &[String], since: i64, minute: i64| {
            std::fs::write(&file, lines.concat()).unwrap();
            planned(&file, START + since * MINUTE, START + minute * MINUTE)
        };
        let wake = line(0, "ScheduleWakeup", serde_json::json!({"delaySeconds": 3600}));
        assert!(waits(&[wake.clone()], 0, 59));
        assert!(!waits(&[wake.clone()], 0, 63));
        assert!(!waits(&[wake.clone()], 1, 59), "the program that planned it is gone");
        assert!(!waits(&[wake, line(5, "ScheduleWakeup", serde_json::json!({"stop": true}))], 0, 6));
        let task = line(0, "CronCreate", serde_json::json!({"cron": "7 9 * * *"}));
        assert!(waits(&[task.clone()], 0, 3000));
        assert!(!waits(&[task.clone()], 0, 8 * 24 * 60));
        assert!(!waits(&[task, line(9, "CronDelete", serde_json::json!({"id": "a"}))], 0, 3000));
        // Only real calls count, not text about them.
        assert!(!waits(&["{\"type\":\"user\",\"message\":{\"content\":\"use \\\"CronCreate\\\"\"}}\n".into()], 0, 1));
        assert!(!planned(&dir.join("missing.jsonl"), 0, START));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn agents_that_still_write_are_noticed_at_any_depth() {
        let dir = std::env::temp_dir().join(format!("tesaworks-agents-{}", uuid::Uuid::new_v4()));
        let file = dir.join("session.jsonl");
        assert!(!agents_at_work(&file, Duration::from_secs(60)));
        let nested = dir.join("session/subagents/workflows/run");
        std::fs::create_dir_all(&nested).unwrap();
        assert!(!agents_at_work(&file, Duration::from_secs(60)));
        std::fs::write(nested.join("agent-1.jsonl"), "{}").unwrap();
        assert!(agents_at_work(&file, Duration::from_secs(60)));
        std::thread::sleep(Duration::from_millis(60));
        assert!(!agents_at_work(&file, Duration::from_millis(20)));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
