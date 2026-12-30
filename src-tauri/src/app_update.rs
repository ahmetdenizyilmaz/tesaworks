//! The release build can replace its own executable for the next launch.
//! Installing never closes anything. Only `restart_when_closed`, sent when the
//! user presses a restart button, makes the app open itself again after a
//! normal close.
use reqwest::{Client, Response, StatusCode};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::Write,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, SystemTime},
};
use tokio::sync::Mutex;

const REPO: &str = "ahmetdenizyilmaz/tesaworks";
const CHANNEL: &str = "main-windows";
const LIMIT: usize = 128 * 1024 * 1024;
const NOT_READY: &str = "The Windows build for this commit isn't published yet. Try again later.";
const BAD_FILE: &str = "The update failed verification. Your current installation is unchanged.";
const NETWORK: &str = "Could not download the update from GitHub. Check your connection and retry.";
const INSTALL: &str =
    "Could not replace TesaWorks. Check free space and write access to the installation folder.";
const CHANGED: &str =
    "The installed app changed since launch. Reopen TesaWorks before updating again.";

#[derive(Clone, Copy, PartialEq)]
struct FileStamp(u64, SystemTime);

fn stamp(path: &Path) -> Option<FileStamp> {
    let info = fs::symlink_metadata(path).ok()?;
    info.is_file()
        .then_some(FileStamp(info.len(), info.modified().ok()?))
}

pub struct AppUpdate {
    installed: Option<FileStamp>,
    ready: Mutex<Option<String>>,
    restart: AtomicBool,
}

impl Default for AppUpdate {
    fn default() -> Self {
        Self {
            installed: std::env::current_exe().ok().and_then(|path| stamp(&path)),
            ready: Mutex::new(None),
            restart: AtomicBool::new(false),
        }
    }
}

const PREVIOUS_PROCESS: &str = "TESAWORKS_PREVIOUS_PROCESS";

/// The page saves the workspace and closes its window as usual. The new process
/// starts at the very end, after every agent of this one has stopped.
#[tauri::command]
pub fn restart_when_closed(state: tauri::State<'_, AppUpdate>) {
    state.restart.store(true, Ordering::Release);
}

/// Last step of a normal exit. The launch folder of `cgui <folder>` is left
/// out: that panel is part of the saved workspace by now.
pub fn reopen_if_asked(app: &tauri::AppHandle) {
    use tauri::Manager;
    if !app.state::<AppUpdate>().restart.swap(false, Ordering::AcqRel) {
        return;
    }
    let opened = std::env::current_exe().and_then(|exe| {
        std::process::Command::new(exe)
            .env(PREVIOUS_PROCESS, std::process::id().to_string())
            .spawn()
    });
    if let Err(error) = opened {
        eprintln!("[update] could not reopen TesaWorks: {error}");
    }
}

/// First step of a start. The previous process still holds the database, the
/// LAN port and the browser profile for a moment while it exits.
pub fn wait_for_previous_process() {
    let previous = std::env::var(PREVIOUS_PROCESS).ok().and_then(|id| id.parse::<u32>().ok());
    // Agents started from here must not inherit it.
    std::env::remove_var(PREVIOUS_PROCESS);
    if let Some(id) = previous {
        wait_for_exit(id, Duration::from_secs(15));
    }
}

#[cfg(windows)]
fn wait_for_exit(id: u32, limit: Duration) {
    use windows::Win32::{
        Foundation::CloseHandle,
        System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    };
    unsafe {
        // An error means it is gone already.
        if let Ok(process) = OpenProcess(PROCESS_SYNCHRONIZE, false, id) {
            WaitForSingleObject(process, limit.as_millis() as u32);
            let _ = CloseHandle(process);
        }
    }
}

#[cfg(not(windows))]
fn wait_for_exit(_: u32, _: Duration) {
    std::thread::sleep(Duration::from_secs(1));
}

#[tauri::command]
pub fn pending_app_update(state: tauri::State<'_, AppUpdate>) -> Option<String> {
    state.ready.try_lock().ok()?.clone()
}

fn commit(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

struct Asset {
    name: String,
    digest: String,
    size: usize,
    version: String,
}

fn select_asset(release: &Value, tip: &str) -> Result<Asset, &'static str> {
    let name = format!("TesaWorks-{tip}-windows-x64.exe");
    if !commit(tip) || release["tag_name"] != CHANNEL || release["draft"] != false {
        return Err(BAD_FILE);
    }
    let asset = release["assets"]
        .as_array()
        .ok_or(BAD_FILE)?
        .iter()
        .find(|a| a["name"] == name && a["state"] == "uploaded")
        .ok_or(NOT_READY)?;
    let digest = asset["digest"]
        .as_str()
        .and_then(|s| s.strip_prefix("sha256:"))
        .ok_or(BAD_FILE)?;
    let size = asset["size"].as_u64().ok_or(BAD_FILE)?;
    let version = asset["label"].as_str().ok_or(BAD_FILE)?;
    if asset["uploader"]["login"] != "github-actions[bot]"
        || digest.len() != 64
        || !digest.bytes().all(|b| b.is_ascii_hexdigit())
        || !(1024..=LIMIT as u64).contains(&size)
        || version.is_empty()
        || version.len() > 64
        || !version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-+".contains(&b))
    {
        return Err(BAD_FILE);
    }
    Ok(Asset {
        name,
        digest: digest.to_ascii_lowercase(),
        size: size as usize,
        version: version.into(),
    })
}

async fn read_limited(
    mut response: Response,
    limit: usize,
    progress: impl Fn(u8),
) -> Result<Vec<u8>, &'static str> {
    if !response.status().is_success() {
        return Err(NETWORK);
    }
    if response
        .content_length()
        .is_some_and(|len| len > limit as u64)
    {
        return Err(BAD_FILE);
    }
    let mut bytes = Vec::new();
    let mut previous = 0;
    while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK)? {
        if chunk.len() > limit - bytes.len() {
            return Err(BAD_FILE);
        }
        bytes.extend_from_slice(&chunk);
        let percent = (bytes.len() * 100 / limit) as u8;
        if percent != previous {
            progress(percent);
            previous = percent;
        }
    }
    Ok(bytes)
}

async fn github(client: &Client, path: &str) -> Result<Value, &'static str> {
    let response = client
        .get(format!("https://api.github.com/repos/{REPO}/{path}"))
        .timeout(Duration::from_secs(20))
        .header("Cache-Control", "no-cache")
        .send()
        .await
        .map_err(|_| NETWORK)?;
    match response.status() {
        StatusCode::NOT_FOUND => return Err(NOT_READY),
        StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS => {
            return Err("GitHub is limiting requests. Try again later.")
        }
        _ => {}
    }
    let data = read_limited(response, 1024 * 1024, |_| {}).await?;
    serde_json::from_slice(&data).map_err(|_| BAD_FILE)
}

fn verify(asset: &Asset, bytes: &[u8]) -> Result<(), &'static str> {
    if bytes.len() != asset.size
        || !bytes.starts_with(b"MZ")
        || bytes.len() < 64
        || format!("{:x}", Sha256::digest(bytes)) != asset.digest
    {
        return Err(BAD_FILE);
    }
    // Require the PE signature and AMD64 machine type.
    let offset = u32::from_le_bytes(bytes[60..64].try_into().unwrap()) as usize;
    if !bytes
        .get(offset..)
        .is_some_and(|v| v.starts_with(b"PE\0\0\x64\x86"))
    {
        return Err(BAD_FILE);
    }
    Ok(())
}

struct Temporary(PathBuf);
impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn stage(target: &Path, data: &[u8]) -> Result<Temporary, &'static str> {
    let path = target.with_file_name(format!(".tesaworks-{}.part", uuid::Uuid::new_v4()));
    let mut file = File::create_new(&path).map_err(|_| INSTALL)?;
    let staged = Temporary(path);
    file.write_all(data)
        .and_then(|_| file.sync_all())
        .map_err(|_| INSTALL)?;
    Ok(staged)
}

fn install(
    target: &Path,
    original: FileStamp,
    asset: &Asset,
    bytes: &[u8],
    tip: &str,
) -> Result<(), &'static str> {
    verify(asset, bytes)?;
    let staged = stage(target, bytes)?;
    if stamp(target) != Some(original) {
        return Err(CHANGED);
    }
    // Both renames stay on the installation volume. Never delete or move the
    // launch path out of the way. A failed replacement leaves it runnable.
    let backup = target.with_file_name("TesaWorks.previous.exe");
    let copy = target.with_file_name(format!(".tesaworks-{}.bak", uuid::Uuid::new_v4()));
    fs::hard_link(target, &copy).map_err(|_| INSTALL)?;
    let copy = Temporary(copy);
    fs::rename(&copy.0, &backup).map_err(|_| INSTALL)?;
    fs::rename(&staged.0, target).map_err(|_| INSTALL)?;

    // The local portable installer also keeps a diagnostic receipt. The
    // executable itself is authoritative, including for ordinary NSIS installs.
    let receipt = target.with_file_name("build-info.json");
    if receipt.is_file() {
        let info = serde_json::json!({
            "version": asset.version, "commit": &tip[..7], "branch": "main",
            "workingTreeModified": false, "source": format!("https://github.com/{REPO}"),
            "sha256": asset.digest.to_uppercase(), "installedAt": chrono::Utc::now().to_rfc3339(),
            "previousExecutable": backup
        });
        if let Ok(tmp) = stage(&receipt, info.to_string().as_bytes()) {
            let _ = fs::rename(&tmp.0, receipt);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn download_app_update(
    tip: String,
    progress: tauri::ipc::Channel<u8>,
    state: tauri::State<'_, AppUpdate>,
) -> Result<(), String> {
    let mut ready = state
        .ready
        .try_lock()
        .map_err(|_| "An update is already downloading.")?;
    if ready.is_some() {
        return Err("An update is already ready for the next launch.".into());
    }
    let exe = std::env::current_exe().map_err(|_| INSTALL)?;
    if !cfg!(all(
        windows,
        target_arch = "x86_64",
        not(debug_assertions),
        not(feature = "preview")
    )) || !exe
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case("TesaWorks.exe"))
    {
        return Err("Use the stable Windows x64 app to download updates.".into());
    }
    if !commit(&tip) {
        return Err(BAD_FILE.into());
    }
    let original = state.installed.ok_or(CHANGED)?;
    let client = Client::builder()
        .https_only(true)
        .user_agent("TesaWorks-Update")
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() < 4
                && matches!(
                    attempt.url().host_str(),
                    Some(
                        "github.com"
                            | "release-assets.githubusercontent.com"
                            | "objects.githubusercontent.com"
                    )
                )
            {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|_| NETWORK)?;
    // The renderer supplies only the advertised commit, never a URL, file
    // path, digest, command line, or installer to execute.
    let head = github(&client, "git/ref/heads/main").await?;
    if head["object"]["sha"] != tip {
        return Err("GitHub main has changed. Check for updates again.".into());
    }
    let release = github(&client, &format!("releases/tags/{CHANNEL}")).await?;
    let asset = select_asset(&release, &tip)?;
    let response = client
        .get(format!(
            "https://github.com/{REPO}/releases/download/{CHANNEL}/{}",
            asset.name
        ))
        .send()
        .await
        .map_err(|_| NETWORK)?;
    let bytes = read_limited(response, asset.size, |p| {
        let _ = progress.send(p);
    })
    .await?;
    let revision = tip.clone();
    tokio::task::spawn_blocking(move || install(&exe, original, &asset, &bytes, &revision))
        .await
        .map_err(|_| INSTALL)??;
    *ready = Some(tip);
    Ok(())
}

#[cfg(test)]
mod tests;
