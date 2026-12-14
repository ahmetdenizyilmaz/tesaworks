//! A fixed, local comparison. The webview cannot supply a command or path.
use super::{tools, Fastsh};
use serde_json::{json, Value};
use std::{
    fs,
    path::PathBuf,
    time::{Duration, Instant},
};
use tokio::{process::Command, sync::Mutex, time::timeout};

static BENCHMARK: Mutex<()> = Mutex::const_new(());
const LIMIT: Duration = Duration::from_secs(8);
const FAST: [&str; 3] = [
    "head -n 1 fixture.txt",
    "tail -n 1 fixture.txt",
    "rg -F middle-marker fixture.txt",
];
const NATIVE: [&str; 3] = [
    "Get-Content -LiteralPath fixture.txt -TotalCount 1",
    "Get-Content -LiteralPath fixture.txt -Tail 1",
    "Select-String -LiteralPath fixture.txt -SimpleMatch -CaseSensitive -Pattern 'middle-marker' | ForEach-Object { '{0}:{1}' -f $_.LineNumber, $_.Line }",
];
const EXPECTED: [&str; 3] = ["first-marker", "last-marker", "2048:middle-marker"];

struct Fixture(PathBuf);
impl Fixture {
    fn create() -> std::io::Result<Self> {
        let path = std::env::temp_dir().join(format!("tesaworks-bench-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path)?;
        let dir = Self(path);
        let row = "example row for the local search benchmark\n";
        let data = format!(
            "first-marker\n{}middle-marker\n{}last-marker\n",
            row.repeat(2046),
            row.repeat(2047)
        );
        fs::write(dir.0.join("fixture.txt"), data)?;
        Ok(dir)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.0.join("fixture.txt"));
        let _ = fs::remove_dir(&self.0);
    }
}

async fn powershell(dir: &Fixture, exe: &PathBuf) -> Result<(), String> {
    for (script, expected) in NATIVE.iter().zip(EXPECTED) {
        let mut child = Command::new(exe);
        #[cfg(windows)]
        child.creation_flags(0x0800_0000);
        let out = timeout(
            LIMIT,
            child
                .kill_on_drop(true)
                .current_dir(&dir.0)
                .args([
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    script,
                ])
                .output(),
        )
        .await
        .map_err(|_| "Windows PowerShell timed out.")?
        .map_err(|e| format!("Cannot start Windows PowerShell. {e}"))?;
        if !out.status.success() || String::from_utf8_lossy(&out.stdout).trim() != expected {
            return Err("Windows PowerShell returned an unexpected result.".into());
        }
    }
    Ok(())
}

fn verify(result: &Value, expected: &[&str]) -> Result<(), String> {
    // The pinned runner adds timing lines and, for batches, job headings.
    let mut output = result["content"][0]["text"]
        .as_str()
        .unwrap_or_default()
        .lines()
        .filter(|line| !line.is_empty() && !line.starts_with("=== [") && !line.starts_with('['))
        .collect::<Vec<_>>();
    output.sort_unstable();
    let mut wanted = expected.to_vec();
    wanted.sort_unstable();
    if result["isError"] == true || output != wanted {
        return Err("Fastsh returned an unexpected result. Try the benchmark again.".into());
    }
    Ok(())
}

async fn fast(manager: &Fastsh, cwd: &str, batch: bool) -> Result<(), String> {
    for (i, cmd) in FAST.iter().enumerate() {
        let (params, _) = if batch {
            tools::prepare("run_batch", &json!({"cmds":FAST,"timeout_ms":5000}), cwd)?
        } else {
            tools::prepare("run", &json!({"cmd":cmd,"timeout_ms":5000}), cwd)?
        };
        let (active, rx) = {
            let mut state = manager.state();
            if !state.settings.enabled || state.closing {
                return Err("Fastsh was stopped.".into());
            }
            manager.submit(&mut state, params)?
        };
        let result = active.wait(rx, LIMIT).await?;
        if batch {
            return verify(&result, &EXPECTED);
        }
        verify(&result, &EXPECTED[i..=i])?;
    }
    Ok(())
}

fn median(mut times: [Duration; 3]) -> f64 {
    times.sort_unstable();
    times[1].as_secs_f64() * 1000.0
}

#[tauri::command]
pub async fn fastsh_benchmark(state: tauri::State<'_, Fastsh>) -> Result<Value, String> {
    let _lock = BENCHMARK
        .try_lock()
        .map_err(|_| "A benchmark is already running.")?;
    {
        let s = state.state();
        if s.closing || !s.settings.enabled || s.sender.is_none() {
            return Err("Start Fastsh before benchmarking.".into());
        }
    }
    let exe =
        PathBuf::from(std::env::var_os("SystemRoot").ok_or("Windows PowerShell is unavailable.")?)
            .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let dir = Fixture::create().map_err(|e| format!("Cannot create the benchmark file. {e}"))?;
    let cwd = dir
        .0
        .to_str()
        .ok_or("Cannot read the temporary folder path.")?;
    let mut times = [[Duration::ZERO; 3]; 3];
    // Rotate the order so each mode goes first once. Each sample times a
    // complete workload, including process startup or worker round trips.
    for round in 0..3 {
        for step in 0..3 {
            let mode = (round + step) % 3;
            let start = Instant::now();
            match mode {
                0 => powershell(&dir, &exe).await?,
                1 => fast(&state, cwd, false).await?,
                _ => fast(&state, cwd, true).await?,
            }
            times[mode][round] = start.elapsed();
        }
    }
    Ok(json!({"powershell":median(times[0]), "fastsh":median(times[1]), "batch":median(times[2])}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_output_from_each_job_even_when_the_heading_contains_the_search_text() {
        let mut msg = json!({"content":[{"text":"=== [3] rg -F middle-marker fixture.txt ===\nfirst-marker\nlast-marker\n[1ms]"}]});
        assert!(verify(&msg, &EXPECTED).is_err());
        msg["content"][0]["text"] = json!("last-marker\n[1ms]\n2048:middle-marker\nfirst-marker");
        assert!(verify(&msg, &EXPECTED).is_ok());
        msg["isError"] = json!(true);
        assert!(verify(&msg, &EXPECTED).is_err());
    }

    #[test]
    fn reports_median_wall_time_in_milliseconds() {
        assert_eq!(median([500, 90000, 120].map(Duration::from_micros)), 0.5);
    }

    #[test]
    fn fixture_cleans_up_its_own_file() {
        let dir = Fixture::create().unwrap();
        let path = dir.0.clone();
        assert_eq!(
            fs::read_to_string(path.join("fixture.txt"))
                .unwrap()
                .lines()
                .count(),
            4096
        );
        drop(dir);
        assert!(!path.exists());
    }
}
