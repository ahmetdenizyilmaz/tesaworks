use chrono::{Datelike, Local, NaiveDate};
use serde_json::Value;
use std::{collections::HashMap, process::Stdio, sync::Mutex};
use tokio::{io::AsyncWriteExt, process::Command, sync::oneshot};

const READERS: &str = concat!(
    include_str!("../resources/wrapped/collector.py"),
    "\n",
    include_str!("../resources/wrapped/summary.py")
);
const RATES: &str = include_str!("../resources/wrapped/rates.json");

pub struct Jobs {
    home: std::path::PathBuf,
    database: std::path::PathBuf,
    running: Mutex<HashMap<String, oneshot::Sender<()>>>,
}
impl Jobs {
    pub fn new(home: std::path::PathBuf, database: std::path::PathBuf) -> Self {
        Self {
            home,
            database,
            running: Mutex::default(),
        }
    }
}

fn python_command(program: &str) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    cmd.kill_on_drop(true);
    cmd
}

async fn collect(start: &str, end: &str, jobs: &Jobs) -> Result<Value, String> {
    // Resolve the real interpreter so cancelling a job also stops it on Windows.
    let candidates: &[&str] = if cfg!(windows) {
        &["py", "python"]
    } else {
        &["python3", "python"]
    };
    let mut exe = None;
    for name in candidates {
        let mut cmd = python_command(name);
        if *name == "py" {
            cmd.arg("-3");
        }
        cmd.args([
            "-I",
            "-X",
            "utf8",
            "-c",
            "import sys; print(sys.executable) if sys.version_info >= (3,11) else sys.exit(1)",
        ]);
        if let Ok(output) = cmd.output().await {
            if output.status.success() {
                let path = String::from_utf8_lossy(&output.stdout).trim().to_owned();
                if std::path::Path::new(&path).is_absolute() {
                    exe = Some(path);
                    break;
                }
            }
        }
    }
    let mut child = python_command(&exe.ok_or("python_required")?)
        .args(["-I", "-B", "-X", "utf8", "-", start, end])
        .arg(&jobs.home)
        .arg(&jobs.database)
        .arg(RATES)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut input = child.stdin.take().ok_or("collector_input")?;
    input
        .write_all(READERS.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    drop(input);
    let output = child.wait_with_output().await.map_err(|e| e.to_string())?;
    if !output.status.success() {
        eprintln!(
            "Wrapped collector: {}",
            String::from_utf8_lossy(&output.stderr)
                .lines()
                .last()
                .unwrap_or("process exited")
        );
        return Err("collector_failed".into());
    }
    serde_json::from_slice(&output.stdout).map_err(|_| "invalid_report".into())
}

#[tauri::command]
pub async fn wrapped_generate(
    id: String,
    start: String,
    end: String,
    jobs: tauri::State<'_, Jobs>,
) -> Result<Value, String> {
    let parse = |s: &str| NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(|_| "invalid_dates");
    let (first, last) = (parse(&start)?, parse(&end)?);
    if first > last || last > Local::now().date_naive() || first.year() < 1970 {
        return Err("invalid_dates".into());
    }
    let (tx, rx) = oneshot::channel();
    {
        let mut running = jobs.running.lock().map_err(|_| "collector_failed")?;
        if !running.is_empty() {
            return Err("already_running".into());
        }
        running.insert(id.clone(), tx);
    }
    let result = tokio::select! {
        result = collect(&start, &end, &jobs) => result,
        _ = rx => Err("cancelled".into()),
    };
    jobs.running
        .lock()
        .map_err(|_| "collector_failed")?
        .remove(&id);
    result
}

#[tauri::command]
pub fn wrapped_cancel(id: String, jobs: tauri::State<'_, Jobs>) {
    if let Ok(mut running) = jobs.running.lock() {
        if let Some(signal) = running.remove(&id) {
            let _ = signal.send(());
        }
    }
}
