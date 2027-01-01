//! Tool servers (MCP) from Claude's own settings, for chosen panels only.
//!
//! Claude starts every server of `~/.claude.json` in every session; one that
//! needs 60 MB costs 1 GB in 17 panels. A limited server moves out of that file
//! into ours, and only the panels that the user picked receive it, through
//! `--mcp-config`. Turned back, the original text returns to its place.
use serde::{de::{MapAccess, Visitor}, Deserialize, Deserializer, Serialize};
use serde_json::{value::RawValue, Map, Value};
use std::{collections::BTreeMap, path::{Path, PathBuf}, time::{Duration, Instant, SystemTime}};

/// One JSON object whose values stay exactly as they are written. Claude's file
/// holds much that is not ours, so everything else keeps its text and order.
#[derive(Default)]
struct Object(Vec<(String, String)>);
impl<'de> Deserialize<'de> for Object {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Members;
        impl<'de> Visitor<'de> for Members {
            type Value = Object;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("an object") }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Object, A::Error> {
                let mut members = Vec::new();
                while let Some((key, value)) = map.next_entry::<String, Box<RawValue>>()? { members.push((key, value.get().to_owned())); }
                Ok(Object(members))
            }
        }
        deserializer.deserialize_map(Members)
    }
}
impl Object {
    fn read(text: &str) -> Result<Self, String> { serde_json::from_str(text).map_err(|e| format!("Claude's settings file cannot be read: {e}")) }
    fn get(&self, key: &str) -> Option<&str> { self.0.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str()) }
    fn set(&mut self, key: &str, text: String) {
        match self.0.iter_mut().find(|(k, _)| k == key) { Some(member) => member.1 = text, None => self.0.push((key.into(), text)) }
    }
    /// `depth`: how far inside the file it is, for the same indentation.
    fn write(&self, depth: usize) -> String {
        if self.0.is_empty() { return "{}".into(); }
        let (inside, end) = ("  ".repeat(depth + 1), "  ".repeat(depth));
        let members: Vec<String> = self.0.iter().map(|(k, v)| format!("{inside}{}: {v}", Value::from(k.as_str()))).collect();
        format!("{{\n{}\n{end}}}", members.join(",\n"))
    }
}

/// Changes the servers of one place: of every folder, or of a single one.
fn with_servers(file: &str, folder: Option<&str>, change: impl FnOnce(&mut Object) -> Result<(), String>) -> Result<String, String> {
    const SERVERS: &str = "mcpServers";
    let mut all = Object::read(file)?;
    match folder {
        None => {
            let mut servers = all.get(SERVERS).map_or_else(|| Ok(Object::default()), Object::read)?;
            change(&mut servers)?;
            all.set(SERVERS, servers.write(1));
        }
        Some(folder) => {
            let mut projects = all.get("projects").map_or_else(|| Ok(Object::default()), Object::read)?;
            let mut project = projects.get(folder).map_or_else(|| Ok(Object::default()), Object::read)?;
            let mut servers = project.get(SERVERS).map_or_else(|| Ok(Object::default()), Object::read)?;
            change(&mut servers)?;
            project.set(SERVERS, servers.write(3));
            projects.set(folder, project.write(2));
            all.set("projects", projects.write(1));
        }
    }
    let end = if file.ends_with('\n') { "\n" } else { "" };
    Ok(all.write(0) + end)
}

/// A server that only chosen panels get.
#[derive(Clone, Serialize, Deserialize)]
struct Limited {
    folder: Option<String>,
    /// The entry as it stood in Claude's settings.
    text: String,
    /// What came before it, to put it back in the same place.
    after: Option<String>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    name: String,
    /// Set up for this folder only.
    folder: Option<String>,
    limited: bool,
    /// What it runs or where it is, without passwords.
    target: String,
}

struct Places { claude: PathBuf, ours: PathBuf }
impl Places {
    fn real() -> Result<Self, String> {
        let claude = match std::env::var_os("CLAUDE_CONFIG_DIR").filter(|dir| !dir.is_empty()) {
            Some(dir) => PathBuf::from(dir),
            None => dirs::home_dir().ok_or("Cannot find your home folder")?,
        }.join(".claude.json");
        Ok(Self { claude, ours: crate::app_paths::data_dir().join("claude-tools.json") })
    }
    fn limited(&self) -> Result<BTreeMap<String, Limited>, String> {
        match std::fs::read(&self.ours) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| format!("The list of limited tool servers cannot be read: {e}")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(e) => Err(format!("The list of limited tool servers cannot be read: {e}")),
        }
    }
    fn save_limited(&self, limited: &BTreeMap<String, Limited>) -> Result<(), String> {
        if let Some(dir) = self.ours.parent() { std::fs::create_dir_all(dir).map_err(|e| e.to_string())?; }
        replace(&self.ours, serde_json::to_string_pretty(limited).map_err(|e| e.to_string())?.as_bytes())
    }
    fn claude_text(&self) -> Result<String, String> {
        match std::fs::read_to_string(&self.claude) {
            Ok(text) => Ok(text),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok("{}".into()),
            Err(e) => Err(format!("Claude's settings file cannot be read: {e}")),
        }
    }

    fn list(&self) -> Result<Vec<Tool>, String> {
        let file = Object::read(&self.claude_text()?)?;
        let mut tools = Vec::new();
        let mut add = |folder: Option<&str>, servers: Option<&str>| -> Result<(), String> {
            for (name, text) in servers.map_or_else(|| Ok(Object::default()), Object::read)?.0 {
                tools.push(Tool { target: target(&text), name, folder: folder.map(Into::into), limited: false });
            }
            Ok(())
        };
        add(None, file.get("mcpServers"))?;
        for (folder, project) in file.get("projects").map_or_else(|| Ok(Object::default()), Object::read)?.0 {
            add(Some(&folder), Object::read(&project)?.get("mcpServers"))?;
        }
        for (name, server) in self.limited()? {
            // Still in Claude's file, for example after a crash in between: then every panel has it.
            if tools.iter().any(|t| t.name == name && t.folder == server.folder) { continue; }
            tools.push(Tool { target: target(&server.text), name, folder: server.folder, limited: true });
        }
        tools.sort_by_key(|t| (t.name.to_lowercase(), t.folder.clone()));
        Ok(tools)
    }

    /// At every moment the entry is in at least one of the two files.
    fn limit(&self, name: &str, folder: Option<&str>) -> Result<(), String> {
        let _lock = Lock::take(&self.claude)?;
        let file = self.claude_text()?;
        let mut taken = None;
        let updated = with_servers(&file, folder, |servers| {
            let at = servers.0.iter().position(|(k, _)| k == name).ok_or("This tool server is no longer in Claude's settings.")?;
            let after = at.checked_sub(1).map(|before| servers.0[before].0.clone());
            taken = Some(Limited { folder: folder.map(Into::into), text: servers.0.remove(at).1, after });
            Ok(())
        })?;
        let mut limited = self.limited()?;
        if limited.get(name).is_some_and(|other| other.folder.as_deref() != folder) {
            return Err(format!("Another tool server named “{name}” is already limited. Set that one to every panel first."));
        }
        limited.insert(name.into(), taken.expect("found above"));
        self.save_limited(&limited)?;
        self.back_up(&file)?;
        replace(&self.claude, updated.as_bytes())
    }

    fn unlimit(&self, name: &str) -> Result<(), String> {
        let _lock = Lock::take(&self.claude)?;
        let mut limited = self.limited()?;
        let Some(server) = limited.get(name).cloned() else { return Ok(()) };
        let file = self.claude_text()?;
        let updated = with_servers(&file, server.folder.as_deref(), |servers| {
            if let Some(present) = servers.get(name) {
                let same = |a: &str, b: &str| matches!((serde_json::from_str::<Value>(a), serde_json::from_str::<Value>(b)), (Ok(a), Ok(b)) if a == b);
                return if same(present, &server.text) { Ok(()) } else { Err(format!("Claude's settings have a different tool server named “{name}” now. Rename or remove that one first.")) };
            }
            let at = match &server.after {
                None => 0,
                Some(before) => servers.0.iter().position(|(k, _)| k == before).map_or(servers.0.len(), |at| at + 1),
            };
            servers.0.insert(at, (name.into(), server.text.clone()));
            Ok(())
        })?;
        self.back_up(&file)?;
        replace(&self.claude, updated.as_bytes())?;
        limited.remove(name);
        self.save_limited(&limited)
    }

    /// Of the last five changes. They hold what the original holds, so they stay in our folder.
    fn back_up(&self, file: &str) -> Result<(), String> {
        let dir = self.ours.with_file_name("claude-settings-backups");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let name = |at: SystemTime| format!("claude-{}.json", at.duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_millis());
        std::fs::write(dir.join(name(SystemTime::now())), file).map_err(|e| format!("Claude's settings could not be backed up: {e}"))?;
        let mut all: Vec<PathBuf> = std::fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten().map(|e| e.path())
            .filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("claude-") && n.ends_with(".json"))).collect();
        all.sort();
        for old in all.iter().rev().skip(5) { let _ = std::fs::remove_file(old); }
        Ok(())
    }
}

/// Written in full or not at all.
fn replace(path: &Path, bytes: &[u8]) -> Result<(), String> {
    // The settings file may be a link into another folder.
    let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let fresh = path.with_extension(format!("tesaworks-{}.tmp", uuid::Uuid::new_v4().simple()));
    std::fs::write(&fresh, bytes).and_then(|_| std::fs::rename(&fresh, &path)).map_err(|e| {
        let _ = std::fs::remove_file(&fresh);
        format!("{} cannot be written: {e}", path.display())
    })
}

/// Claude's own way to keep two programs from writing its settings at once: a
/// folder next to the file, abandoned when it has not been touched for 10 s.
struct Lock(PathBuf);
impl Lock {
    fn take(file: &Path) -> Result<Self, String> {
        let file = std::fs::canonicalize(file).unwrap_or_else(|_| file.to_path_buf());
        let mut name = file.into_os_string();
        name.push(".lock");
        let lock = PathBuf::from(name);
        let until = Instant::now() + Duration::from_secs(12);
        loop {
            match std::fs::create_dir(&lock) {
                Ok(()) => return Ok(Self(lock)),
                Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists && e.kind() != std::io::ErrorKind::PermissionDenied => return Err(format!("Claude's settings cannot be changed: {e}")),
                Err(_) => {}
            }
            let abandoned = std::fs::metadata(&lock).and_then(|m| m.modified()).ok().and_then(|at| at.elapsed().ok()).is_some_and(|age| age > Duration::from_secs(10));
            if abandoned { let _ = std::fs::remove_dir(&lock); }
            if Instant::now() > until { return Err("Claude is changing its settings right now. Try again in a moment.".into()); }
            std::thread::sleep(Duration::from_millis(if abandoned { 5 } else { 50 }));
        }
    }
}
impl Drop for Lock { fn drop(&mut self) { let _ = std::fs::remove_dir(&self.0); } }

/// Keys travel behind the `?` of an address, passwords before its `@`.
fn address(text: &str) -> String {
    let Some((scheme, rest)) = text.split_once("://") else { return text.into() };
    let rest = rest.split(['?', '#']).next().unwrap_or_default();
    let (host, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    format!("{scheme}://{}{path}", host.rsplit('@').next().unwrap_or(host))
}

fn target(text: &str) -> String {
    let server: Value = serde_json::from_str(text).unwrap_or_default();
    if let Some(url) = server["url"].as_str() { return address(url); }
    let args = server["args"].as_array().into_iter().flatten();
    let words: Vec<String> = std::iter::once(&server["command"]).chain(args).filter_map(|v| v.as_str().map(address)).collect();
    crate::system::processes::redact(&words)
}

/// For the `--mcp-config` of one panel.
pub fn servers_for(names: &[String]) -> Map<String, Value> {
    if names.is_empty() { return Map::new(); }
    let found = Places::real().and_then(|places| places.limited()).unwrap_or_else(|e| { eprintln!("[claude tools] {e}"); BTreeMap::new() });
    found.into_iter().filter(|(name, _)| names.contains(name)).filter_map(|(name, server)| Some((name, serde_json::from_str(&server.text).ok()?))).collect()
}

#[tauri::command]
pub async fn claude_tools_list() -> Result<Vec<Tool>, String> {
    tauri::async_runtime::spawn_blocking(|| Places::real()?.list()).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn claude_tools_limit(name: String, folder: Option<String>, limited: bool) -> Result<Vec<Tool>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // One change at a time, also from two windows.
        static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
        let places = Places::real()?;
        if limited { places.limit(&name, folder.as_deref())?; } else { places.unlimit(&name)?; }
        places.list()
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    const FILE: &str = r#"{
  "zeta": 1.50,
  "mcpServers": {
    "first": { "command": "a" },
    "colab-mcp": {
      "type": "stdio",
      "command": "uvx",
      "args": ["git+https://example.com/colab", "--token", "hidden-value"],
      "env": {"KEY": "ü"},
      "own": [1,  2]
    },
    "last": {"type":"http","url":"https://example.com/mcp?key=hidden-value"}
  },
  "projects": {
    "C:/work": {
      "history": [],
      "mcpServers": {
        "only-here": {"command": "b"}
      }
    }
  },
  "alpha": {"b":1,"a":12345678901234567890}
}"#;

    fn places(text: &str) -> Places {
        let dir = std::env::temp_dir().join(format!("tesaworks-claude-tools-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(".claude.json"), text).unwrap();
        Places { claude: dir.join(".claude.json"), ours: dir.join("ours").join("claude-tools.json") }
    }
    fn read(places: &Places) -> String { std::fs::read_to_string(&places.claude).unwrap() }

    #[test]
    fn a_limited_server_leaves_claudes_settings_and_comes_back_exactly() {
        let places = places(FILE);
        places.limit("colab-mcp", None).unwrap();
        let without = read(&places);
        assert!(!without.contains("colab") && without.contains("\"zeta\": 1.50") && without.contains("12345678901234567890"));
        serde_json::from_str::<Value>(&without).unwrap();
        assert_eq!(places.list().unwrap().iter().map(|t| (t.name.as_str(), t.limited)).collect::<Vec<_>>(),
            [("colab-mcp", true), ("first", false), ("last", false), ("only-here", false)]);
        places.limit("only-here", Some("C:/work")).unwrap();
        assert!(places.limit("only-here", Some("C:/work")).is_err());
        places.unlimit("only-here").unwrap();
        places.unlimit("colab-mcp").unwrap();
        assert_eq!(read(&places), FILE);
        assert!(places.limited().unwrap().is_empty());
        assert!(!places.claude.with_file_name(".claude.json.lock").exists());
        assert_eq!(std::fs::read_dir(places.claude.parent().unwrap()).unwrap().count(), 2, "nothing is left behind");
        std::fs::remove_dir_all(places.claude.parent().unwrap()).unwrap();
    }

    #[test]
    fn never_shows_secrets_or_overwrites_another_server() {
        let places = places(FILE);
        assert!(places.list().unwrap().iter().all(|t| !t.target.contains("hidden-value")));
        let remote = r#"{"command":"npx","args":["mcp-remote","https://me:hidden-value@example.com/mcp@2?key=hidden-value#x"]}"#;
        assert_eq!(target(remote), "npx mcp-remote https://example.com/mcp@2");
        places.limit("first", None).unwrap();
        // The user has set it up again in the meantime, differently.
        std::fs::write(&places.claude, read(&places).replace("\"last\":", "\"first\": {\"command\":\"new\"},\n    \"last\":")).unwrap();
        let before = read(&places);
        assert!(places.unlimit("first").unwrap_err().contains("different"));
        assert!(read(&places) == before && places.limited().unwrap().contains_key("first"));
        assert!(places.list().unwrap().iter().any(|t| t.name == "first" && !t.limited));
        std::fs::remove_dir_all(places.claude.parent().unwrap()).unwrap();
    }

    #[test]
    fn a_broken_settings_file_is_never_written() {
        let places = places("{ \"mcpServers\": { \"a\": ");
        assert!(places.limit("a", None).is_err() && places.list().is_err());
        assert_eq!(read(&places), "{ \"mcpServers\": { \"a\": ");
        std::fs::remove_dir_all(places.claude.parent().unwrap()).unwrap();
    }

    #[test]
    fn waits_for_claude_and_ignores_an_abandoned_lock() {
        let places = places(FILE);
        let lock = Lock::take(&places.claude).unwrap();
        let (claude, ours) = (places.claude.clone(), places.ours.clone());
        let other = std::thread::spawn(move || Places { claude, ours }.limit("first", None));
        std::thread::sleep(Duration::from_millis(200));
        assert!(!other.is_finished() && read(&places) == FILE);
        drop(lock);
        other.join().unwrap().unwrap();
        assert!(!read(&places).contains("first"));
        std::fs::remove_dir_all(places.claude.parent().unwrap()).unwrap();
    }
}
