use super::*;
use std::{path::Path, time::Duration};

struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("tesaworks-fastsh-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn restricted_claude_modes_do_not_gain_a_command_runner() {
    assert!(claude_access(false, Some("bypassPermissions")));
    assert!(claude_access(true, None));
    for mode in ["manual", "acceptEdits", "auto", "plan", "dontAsk"] {
        assert!(!claude_access(true, Some(mode)));
    }
    assert!(!claude_access(false, Some("default")));
}

#[test]
fn invalid_settings_fail_closed() {
    let dir = Temp::new();
    std::fs::write(dir.0.join("settings.json"), b"{").unwrap();
    let state = Fastsh::new(dir.0.clone());
    assert_eq!(state.status()["enabled"], false);
    assert!(state.status()["error"].is_string());
}

#[cfg(windows)]
#[test]
fn defaults_persistence_and_routing() {
    let dir = Temp::new();
    let manager = Fastsh::new(dir.0.clone());
    assert_eq!(manager.status()["enabled"], true);
    assert_eq!(manager.status()["prefer"], true);
    for (id, provider) in [
        ("cc", Provider::Claude),
        ("cx", Provider::Codex),
        ("oc", Provider::OpenCode),
        ("agy", Provider::Antigravity),
    ] {
        let agy = provider == Provider::Antigravity;
        assert!(manager.register(id, "C:/repo", provider, true));
        let tools = manager.definitions(id, agy);
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0]["name"], if agy { "fastsh_run" } else { "run" });
        assert!(manager.definitions(id, !agy).is_empty());
        assert!(!manager.register(id, "C:/repo", provider, false));
        assert!(manager.definitions(id, agy).is_empty());
    }
    manager.register("cc", "C:/repo", Provider::Claude, true);
    manager
        .update(
            Settings {
                enabled: false,
                prefer: false,
                check_updates: false,
            },
            false,
        )
        .unwrap();
    assert!(manager.definitions("cc", false).is_empty());
    let other = Fastsh::new(dir.0.clone());
    assert_eq!(other.status()["enabled"], false);
    assert!(!other.register("cc", "C:/repo", Provider::Claude, true));
    other
        .update(
            Settings {
                enabled: true,
                prefer: false,
                check_updates: false,
            },
            false,
        )
        .unwrap();
    assert_eq!(Fastsh::new(dir.0.clone()).status()["prefer"], false);
}

#[cfg(windows)]
async fn ready(manager: &Fastsh) -> u64 {
    tokio::time::timeout(Duration::from_secs(100), async {
        loop {
            let status = manager.status();
            if let Some(error) = status["error"].as_str() {
                panic!("{error}")
            }
            if let Some(pid) = status["pid"].as_u64() {
                return pid;
            }
            tokio::time::sleep(Duration::from_millis(60)).await;
        }
    })
    .await
    .unwrap()
}

#[cfg(windows)]
async fn run(manager: &Fastsh, id: &str, cwd: &Path, name: &str, args: Value) -> String {
    let response = manager
        .execute(id, &json!(1), false, name, &args, cwd.to_str().unwrap())
        .await
        .unwrap();
    assert_eq!(response["isError"], false, "{response}");
    response["content"][0]["text"].as_str().unwrap().to_string()
}

#[cfg(windows)]
#[test]
#[ignore = "downloads the pinned Windows release into a disposable test folder"]
fn live_worker() {
    let dir = Temp::new();
    let manager = Fastsh::new(dir.0.join("runner"));
    let a = dir.0.join("project A");
    let b = dir.0.join("çalışma B");
    for (id, cwd) in [("a", &a), ("b", &b)] {
        std::fs::create_dir_all(cwd).unwrap();
        std::fs::write(cwd.join("file.txt"), format!("marker-{id}")).unwrap();
        manager.register(id, cwd.to_str().unwrap(), Provider::Claude, true);
    }
    manager.start();
    tauri::async_runtime::block_on(async {
        let pid = ready(&manager).await;
        let (one, two) = tokio::join!(
            run(&manager, "a", &a, "run", json!({"cmd":"cat file.txt"})),
            run(
                &manager,
                "b",
                &b,
                "run_batch",
                json!({"cmds":["pwd","cat file.txt","rg marker file.txt"]})
            )
        );
        assert!(
            one.contains("marker-a") && !one.contains("marker-b"),
            "{one}"
        );
        assert!(
            two.contains("marker-b") && !two.contains("marker-a"),
            "{two}"
        );
        assert_eq!(manager.status()["pid"], pid);
        assert_eq!(manager.status()["commands"], 4);
        assert_eq!(manager.status()["calls"], 2);
        for (name, args) in [
            ("session", json!({"action":"list"})),
            ("run", json!({"cmd":"pwd","cwd":"C:/"})),
            ("run_batch", json!({"cmds":[]})),
            ("run", json!({"cmd":"pwd","timeout_ms":99999})),
        ] {
            assert!(manager
                .execute("a", &json!(1), false, name, &args, a.to_str().unwrap())
                .await
                .is_err());
        }
        let failure = manager
            .execute(
                "a",
                &json!(1),
                false,
                "run",
                &json!({"cmd":"cat missing.file"}),
                a.to_str().unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(failure["isError"], true);
        let args = json!({"cmd":"sleep 5"});
        let slow = manager.execute("a", &Value::Null, false, "run", &args, a.to_str().unwrap());
        tokio::pin!(slow);
        tokio::select! {res=&mut slow=>panic!("expected running command: {res:?}"),_=tokio::time::sleep(Duration::from_millis(125))=>{}}
        assert!(manager.busy("a"));
        manager.forget("a");
        assert!(tokio::time::timeout(Duration::from_secs(2), slow)
            .await
            .unwrap()
            .is_err());
        assert!(!manager.busy("a"));
        assert!(manager.definitions("a", false).is_empty());
        assert!(run(&manager, "b", &b, "run", json!({"cmd":"pwd"}))
            .await
            .contains("çalışma B"));
        manager
            .update(
                Settings {
                    enabled: false,
                    prefer: true,
                    check_updates: false,
                },
                false,
            )
            .unwrap();
        assert!(manager
            .execute(
                "b",
                &Value::Null,
                false,
                "run",
                &json!({"cmd":"pwd"}),
                b.to_str().unwrap()
            )
            .await
            .is_err());
        manager
            .update(
                Settings {
                    enabled: true,
                    prefer: true,
                    check_updates: false,
                },
                false,
            )
            .unwrap();
        assert_ne!(ready(&manager).await, pid);
        assert!(run(&manager, "b", &b, "run", json!({"cmd":"cat file.txt"}))
            .await
            .contains("marker-b"));
    });
    manager.shutdown();
    assert!(manager.state().sender.is_none());
    assert!(manager.state().pid.is_none());
}
