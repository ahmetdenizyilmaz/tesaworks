use super::*;
use serde_json::json;

const TIP: &str = "0123456789abcdef0123456789abcdef01234567";

fn release(data: &[u8]) -> Value {
    json!({"tag_name":"main-windows","draft":false,"assets":[{
        "name":format!("TesaWorks-{TIP}-windows-x64.exe"),"state":"uploaded",
        "uploader":{"login":"github-actions[bot]"},"label":"0.4.8",
        "size":data.len(),"digest":format!("sha256:{:x}", Sha256::digest(data))
    }]})
}

fn image() -> Vec<u8> {
    let mut data = vec![0u8; 2048];
    data[..2].copy_from_slice(b"MZ");
    data[60] = 96;
    data[96..102].copy_from_slice(b"PE\0\0\x64\x86");
    data
}

struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("tesaworks-update-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        for entry in fs::read_dir(&self.0).unwrap().flatten() {
            let _ = fs::remove_file(entry.path());
        }
        let _ = fs::remove_dir(&self.0);
    }
}

#[test]
fn requires_an_exact_uploaded_build_from_the_workflow() {
    let good = release(&image());
    assert!(select_asset(&good, TIP).is_ok());
    assert_eq!(select_asset(&good, &"a".repeat(40)).err(), Some(NOT_READY));
    for bad in ["", "main", "../tesaworks.exe", "https://example.org/other"] {
        assert!(select_asset(&good, bad).is_err());
    }
    for (field, value) in [
        ("name", json!("TesaWorks-setup.exe")),
        ("digest", Value::Null),
        ("size", json!(LIMIT + 1)),
        ("state", json!("new")),
        ("uploader", json!({"login":"someone-else"})),
    ] {
        let mut changed = good.clone();
        changed["assets"][0][field] = value;
        assert!(select_asset(&changed, TIP).is_err(), "{field}");
    }
}

#[tokio::test]
async fn download_progress_and_bounds_apply_before_installation() {
    let response = |body: Vec<u8>| Response::from(tauri::http::Response::new(body));
    let progress = std::cell::Cell::new(0);
    let data = image();
    let received = read_limited(response(data.clone()), data.len(), |p| progress.set(p))
        .await
        .unwrap();
    assert_eq!(progress.get(), 100);
    assert_eq!(received, data);
    assert_eq!(
        read_limited(response(data), 1024, |_| {}).await,
        Err(BAD_FILE)
    );
    let error = tauri::http::Response::builder()
        .status(404)
        .body(Vec::<u8>::new())
        .unwrap();
    assert_eq!(
        read_limited(Response::from(error), 1024, |_| {}).await,
        Err(NETWORK)
    );
}

#[test]
fn failed_verification_never_modifies_the_current_executable() {
    let folder = Scratch::new();
    let path = folder.0.join("TesaWorks.exe");
    fs::write(&path, b"original").unwrap();
    let old = stamp(&path).unwrap();
    let mut bytes = image();
    let asset = select_asset(&release(&bytes), TIP).unwrap();
    assert_eq!(
        install(&path, old, &asset, &bytes[..1024], TIP),
        Err(BAD_FILE)
    );
    bytes[150] ^= 1;
    assert_eq!(install(&path, old, &asset, &bytes, TIP), Err(BAD_FILE));
    bytes[100] = 0xaa;
    let bad_arch = select_asset(&release(&bytes), TIP).unwrap();
    assert_eq!(install(&path, old, &bad_arch, &bytes, TIP), Err(BAD_FILE));
    assert_eq!(fs::read(&path).unwrap(), b"original");
    fs::write(&path, b"another update").unwrap();
    assert_eq!(install(&path, old, &asset, &image(), TIP), Err(CHANGED));
    assert_eq!(fs::read(&path).unwrap(), b"another update");
    assert_eq!(fs::read_dir(&folder.0).unwrap().count(), 1);
}

#[test]
fn keeps_one_backup_and_updates_the_portable_build_receipt() {
    let folder = Scratch::new();
    let path = folder.0.join("TesaWorks.exe");
    let receipt = folder.0.join("build-info.json");
    fs::write(&path, b"previous").unwrap();
    fs::write(&receipt, "{}").unwrap();
    let data = image();
    let asset = select_asset(&release(&data), TIP).unwrap();
    install(&path, stamp(&path).unwrap(), &asset, &data, TIP).unwrap();
    assert_eq!(fs::read(&path).unwrap(), data);
    assert_eq!(
        fs::read(folder.0.join("TesaWorks.previous.exe")).unwrap(),
        b"previous"
    );
    let info: Value = serde_json::from_slice(&fs::read(receipt).unwrap()).unwrap();
    assert_eq!(info["commit"], "0123456");
    assert_eq!(info["sha256"], asset.digest.to_uppercase());
    assert_eq!(fs::read_dir(&folder.0).unwrap().count(), 3);
}

#[cfg(windows)]
#[test]
fn running_process_survives_and_next_manual_launch_runs_the_download() {
    use std::process::{Command, Stdio};
    let folder = Scratch::new();
    let source = folder.0.join("fixture.rs");
    let path = folder.0.join("TesaWorks.exe");
    let next = folder.0.join("candidate.exe");
    fs::write(
        &source,
        r#"
        fn main() {
            if cfg!(new_build) {
                std::fs::write("was-launched", b"new").unwrap();
            } else {
                std::io::stdin().read_line(&mut String::new()).unwrap();
                println!("old");
            }
        }"#,
    )
    .unwrap();
    for output in [&path, &next] {
        let mut cmd = Command::new("rustc");
        if output == &next {
            cmd.args(["--cfg", "new_build"]);
        }
        assert!(cmd
            .arg(&source)
            .arg("-o")
            .arg(output)
            .status()
            .unwrap()
            .success());
    }
    let bytes = fs::read(next).unwrap();
    let asset = select_asset(&release(&bytes), TIP).unwrap();
    let mut child = Command::new(&path)
        .current_dir(&folder.0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    install(&path, stamp(&path).unwrap(), &asset, &bytes, TIP).unwrap();
    assert!(child.try_wait().unwrap().is_none());
    assert!(!folder.0.join("was-launched").exists());
    drop(child.stdin.take());
    let old = child.wait_with_output().unwrap();
    assert_eq!(String::from_utf8_lossy(&old.stdout).trim(), "old");
    assert!(Command::new(&path)
        .current_dir(&folder.0)
        .status()
        .unwrap()
        .success());
    assert_eq!(fs::read(folder.0.join("was-launched")).unwrap(), b"new");
}

#[cfg(windows)]
#[test]
fn a_reopened_app_waits_until_the_previous_one_is_gone() {
    use std::{process::Command, time::Instant};
    let mut previous = Command::new("ping").args(["-n", "3", "127.0.0.1"])
        .stdout(std::process::Stdio::null()).spawn().unwrap();
    std::env::set_var(PREVIOUS_PROCESS, previous.id().to_string());
    wait_for_previous_process();
    assert!(previous.try_wait().unwrap().is_some());
    assert!(std::env::var(PREVIOUS_PROCESS).is_err());
    // An ordinary start, or a process that is gone or stuck, never holds it up.
    let started = Instant::now();
    wait_for_previous_process();
    wait_for_exit(previous.id(), Duration::from_secs(15));
    wait_for_exit(std::process::id(), Duration::from_millis(100));
    assert!(started.elapsed() < Duration::from_secs(2));
}
