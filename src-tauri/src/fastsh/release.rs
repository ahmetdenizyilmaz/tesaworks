//! Private, immutable installation. Never run the upstream installer (it edits
//! global agent settings), accept an executable from PATH, or trust a moving tag.
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};

pub const VERSION: &str = "1.4.3";
pub const SUPPORTED: bool = cfg!(all(
    windows,
    any(target_arch = "x86_64", target_arch = "aarch64")
));
const REPO: &str = "QwinkleTee/fastsh";
#[cfg(target_arch = "aarch64")]
const SHA: &str = "0505c8fed3089c28a013a449e535b628c9e7eb208e21ffc75803cbc8c208ca82";
#[cfg(not(target_arch = "aarch64"))]
const SHA: &str = "895a10763ae2c32b0e36aaf9a476a0842c38165e005158137a44ec35ace7c2f3";

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent("TesaWorks-Fastsh")
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(|e| e.to_string())
}

fn verified(data: &[u8]) -> bool {
    format!("{:x}", Sha256::digest(data)) == SHA
}

pub async fn ensure(dir: &Path) -> Result<PathBuf, String> {
    if !SUPPORTED {
        return Err("Fastsh requires Windows x64 or ARM64.".into());
    }
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x86_64"
    };
    let folder = dir.join(VERSION).join(arch);
    let exe = folder.join("fastsh.exe");
    if tokio::fs::metadata(&exe)
        .await
        .is_ok_and(|file| file.is_file() && file.len() <= 24 * 1024 * 1024)
    {
        if tokio::fs::read(&exe)
            .await
            .is_ok_and(|bytes| verified(&bytes))
        {
            return Ok(exe);
        }
    }
    let url =
        format!("https://github.com/{REPO}/releases/download/v{VERSION}/fastsh-windows-{arch}.exe");
    let mut response = client()?
        .get(url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|_| "Cannot download Fastsh from GitHub. Check your connection and retry.")?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Fastsh download interrupted.")?
    {
        if bytes.len() + chunk.len() > 24 * 1024 * 1024 {
            return Err("Unexpected Fastsh download size.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if !verified(&bytes) {
        return Err("Fastsh checksum mismatch. Nothing was started.".into());
    }
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    let pending = folder.join(format!("{}.part", uuid::Uuid::new_v4()));
    let result = std::fs::write(&pending, bytes).and_then(|_| std::fs::rename(&pending, &exe));
    if let Err(err) = result {
        let _ = std::fs::remove_file(pending);
        return Err(format!("Cannot install Fastsh: {err}"));
    }
    Ok(exe)
}

// Checking a release is informational. A new binary needs a reviewed hash.
#[tauri::command]
pub async fn fastsh_latest() -> Result<String, String> {
    let value = client()?
        .get(format!(
            "https://api.github.com/repos/{REPO}/releases/latest"
        ))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|_| "GitHub is unavailable.")?
        .json::<serde_json::Value>()
        .await
        .map_err(|_| "Could not read the GitHub release.")?;
    value["tag_name"]
        .as_str()
        .and_then(|s| s.strip_prefix('v'))
        .filter(|s| {
            s.len() < 32
                && s.split('.').count() == 3
                && s.split('.').all(|n| n.parse::<u32>().is_ok())
        })
        .map(str::to_owned)
        .ok_or_else(|| "Invalid Fastsh release tag.".into())
}

#[test]
fn refuses_unverified_bytes() {
    assert!(!verified(b"untrusted"));
}
