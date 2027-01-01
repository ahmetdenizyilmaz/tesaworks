//! The desktop controller that comes inside the executable, so computer control
//! works on a PC without Python. `tools/build-computer-engine.py` makes the
//! pack, `build.rs` embeds it, and it is unpacked when it is first needed.
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const PACK: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/computer-engine.pack"));
/// Names the contents: an app update with the same controller unpacks nothing.
const ID: &str = env!("COMPUTER_ENGINE_ID");
/// Written last. Lists every file with its size.
const LIST: &str = "files.txt";

/// Development builds may leave it out.
pub fn included() -> bool {
    !PACK.is_empty()
}

/// What the controller learns and saves. Outside its own folder, which an update replaces.
pub fn data_dir() -> PathBuf {
    crate::app_paths::data_dir().join("computer-engine-data")
}

/// Where the built-in controller is, unpacked now if it has to be. Blocking.
pub fn folder() -> Result<PathBuf, String> {
    folder_in(&crate::app_paths::data_dir().join("computer-engine"))
}

pub fn folder_in(home: &Path) -> Result<PathBuf, String> {
    unpacked(PACK, ID, home).map_err(|e| format!("Could not unpack the built-in desktop controller: {e}"))
}

fn unpacked(pack: &[u8], id: &str, home: &Path) -> Result<PathBuf, String> {
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    let _guard = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    if pack.is_empty() { return Err("this build does not contain it".into()); }
    let target = home.join(&id[..16]);
    if intact(&target) { return Ok(target); }
    let fresh = home.join(format!("{}.new", &id[..16]));
    remove(&fresh)?;
    if let Err(error) = extract(pack, &fresh) {
        let _ = remove(&fresh);
        return Err(error);
    }
    remove(&target)?;
    // An antivirus may still be reading the new files.
    let mut tries = 0;
    while let Err(error) = std::fs::rename(&fresh, &target) {
        tries += 1;
        if tries == 20 { return Err(error.to_string()); }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    // Older versions. One that is still in use stays until the next time.
    for other in std::fs::read_dir(home).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| *p != target) {
        let _ = remove(&other);
    }
    Ok(target)
}

fn remove(path: &Path) -> Result<(), String> {
    match std::fs::remove_dir_all(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

/// Files that an antivirus or a cleaner removed would otherwise fail much later,
/// with an error nobody can place. Files added by Python itself do not matter.
fn intact(folder: &Path) -> bool {
    std::fs::read_to_string(folder.join(LIST)).is_ok_and(|list| !list.is_empty() && list.lines().all(|line| {
        line.split_once(' ').is_some_and(|(size, name)| std::fs::metadata(folder.join(name)).is_ok_and(|m| m.len().to_string() == size))
    }))
}

fn extract(pack: &[u8], to: &Path) -> Result<(), String> {
    let plain = zstd::decode_all(pack).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(Cursor::new(plain)).map_err(|e| e.to_string())?;
    let mut list = String::new();
    for index in 0..archive.len() {
        let mut file = archive.by_index(index).map_err(|e| e.to_string())?;
        let name = file.enclosed_name().ok_or("unsafe path in the pack")?;
        let mut data = Vec::with_capacity(file.size() as usize);
        file.read_to_end(&mut data).map_err(|e| e.to_string())?;
        let path = to.join(&name);
        std::fs::create_dir_all(path.parent().unwrap_or(to)).map_err(|e| e.to_string())?;
        std::fs::write(&path, &data).map_err(|e| e.to_string())?;
        list.push_str(&format!("{} {}\n", data.len(), name.to_string_lossy().replace('\\', "/")));
    }
    std::fs::write(to.join(LIST), list).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn pack(files: &[(&str, &str)]) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, text) in files {
            zip.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(text.as_bytes()).unwrap();
        }
        zstd::encode_all(Cursor::new(zip.finish().unwrap().into_inner()), 3).unwrap()
    }

    #[test]
    fn unpacks_once_repairs_damage_and_replaces_older_versions() {
        let home = std::env::temp_dir().join(format!("tesaworks-engine-{}", uuid::Uuid::new_v4()));
        let (one, two) = ("1".repeat(64), "2".repeat(64));
        let first = pack(&[("python/python.exe", "old"), ("app/agent/mcp_bridge.py", "a")]);
        let folder = unpacked(&first, &one, &home).unwrap();
        assert_eq!(std::fs::read_to_string(folder.join("python/python.exe")).unwrap(), "old");

        // Left alone while intact, whatever Python adds to it.
        std::fs::write(folder.join("app/added.pyc"), "x").unwrap();
        assert_eq!(unpacked(b"not even a pack", &one, &home).unwrap(), folder);
        assert!(folder.join("app/added.pyc").exists());

        // A missing and a cut-short file are put back.
        std::fs::remove_file(folder.join("python/python.exe")).unwrap();
        unpacked(&first, &one, &home).unwrap();
        assert!(folder.join("python/python.exe").is_file());
        std::fs::write(folder.join("app/agent/mcp_bridge.py"), "").unwrap();
        unpacked(&first, &one, &home).unwrap();
        assert_eq!(std::fs::read_to_string(folder.join("app/agent/mcp_bridge.py")).unwrap(), "a");

        // A damaged pack changes nothing; a newer one replaces the older.
        assert!(unpacked(&first[..first.len() / 2], &two, &home).is_err());
        assert!(intact(&folder));
        let newer = unpacked(&pack(&[("python/python.exe", "new")]), &two, &home).unwrap();
        assert_eq!(std::fs::read_to_string(newer.join("python/python.exe")).unwrap(), "new");
        assert_eq!(std::fs::read_dir(&home).unwrap().count(), 1, "the old version and half-finished copies are gone");
        assert!(unpacked(&pack(&[("../outside.txt", "x")]), &one, &home).is_err());
        assert!(unpacked(&[], &one, &home).is_err());
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn the_embedded_pack_holds_a_controller_that_can_be_found() {
        if !included() { return; }
        let home = std::env::temp_dir().join(format!("tesaworks-engine-{}", uuid::Uuid::new_v4()));
        let folder = unpacked(PACK, ID, &home).unwrap();
        assert!(super::super::engine::locate(&folder).is_some());
        let began = std::time::Instant::now();
        assert!(intact(&folder));
        assert!(began.elapsed() < std::time::Duration::from_secs(2));
        std::fs::remove_dir_all(home).unwrap();
    }
}
