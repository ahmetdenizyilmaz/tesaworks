use super::*;

fn raw(pid: u32, parent: u32, name: &str, args: &str) -> Raw {
    Raw { pid, parent, started: 1000 + pid as u64, name: name.into(), args: args.split(' ').map(Into::into).collect(), ..Default::default() }
}
fn listen(tcp: &mut Tcp, pid: u32, port: u16) {
    tcp.listening.push((pid, port, "127.0.0.1".into()));
}
fn find(list: &[ProcessInfo], pid: u32) -> &ProcessInfo {
    list.iter().find(|p| p.pid == pid).unwrap_or_else(|| panic!("{pid} is not listed"))
}

/// App 10 with a Claude panel (20), a Codex panel (30) and a plain shell (40).
fn workspace() -> (Vec<Raw>, Tcp, HashMap<u32, String>) {
    let list = vec![
        raw(1, 0, "explorer.exe", "explorer"),
        raw(10, 1, "TesaWorks.exe", "TesaWorks"),
        raw(11, 10, "msedgewebview2.exe", "webview"),
        raw(12, 11, "msedgewebview2.exe", "webview --type=utility"),
        raw(20, 10, "claude.exe", "claude"),
        raw(21, 20, "bash.exe", "bash -c serve"),
        raw(22, 21, "python.exe", "python serve.py 4401"),
        raw(23, 21, "conhost.exe", "conhost"),
        raw(24, 20, "uvx.exe", "uvx colab-mcp"),
        raw(25, 24, "python.exe", "python C:\\uv\\Scripts\\colab-mcp.exe"),
        raw(26, 21, "python.exe", "python C:\\work\\mcp\\site\\serve.py"),
        raw(27, 20, "cmd.exe", "cmd /c npx some-mcp-server"),
        raw(28, 27, "node.exe", "node index.js"),
        raw(30, 10, "codex.exe", "codex app-server"),
        raw(31, 30, "cloudflared.exe", "cloudflared tunnel --token abc run"),
        raw(40, 10, "pwsh.exe", "pwsh"),
        raw(41, 40, "node.exe", "node vite.js"),
        raw(42, 40, "bash.exe", "bash"),
        raw(43, 42, "claude.exe", "claude"),
        raw(50, 1, "python.exe", "python own-project.py"),
        raw(60, 9999, "python.exe", "python -m http.server 4392"),
        raw(61, 9999, "ollama.exe", "ollama serve"),
        raw(62, 9999, "python.exe", "python quiet.py"),
        raw(63, 9999, "nohup.exe", "nohup python serve.py"),
        raw(64, 63, "python.exe", "python serve.py"),
    ];
    let mut tcp = Tcp::default();
    for (pid, port) in [(20, 52638), (22, 4401), (25, 57165), (26, 4500), (28, 4600), (30, 62311), (31, 20241), (41, 5173), (50, 8000), (60, 4392), (61, 11434), (64, 4700)] {
        listen(&mut tcp, pid, port);
    }
    let roots = HashMap::from([(20, "claude-panel".into()), (30, "codex-panel".into()), (40, "shell-panel".into())]);
    (list, tcp, roots)
}

#[test]
fn separates_servers_from_agents_and_their_tools() {
    let (list, tcp, roots) = workspace();
    let result = classify(&list, &tcp, 10, &roots, &mut HashMap::new());
    let kinds: Vec<_> = result.iter().map(|p| (p.pid, p.kind)).collect();
    for (pid, kind) in [(20, Kind::Agent), (30, Kind::Agent), (40, Kind::Agent), (42, Kind::Agent), (43, Kind::Agent),
        (24, Kind::Tool), (25, Kind::Tool), (27, Kind::Tool), (28, Kind::Tool),
        (22, Kind::Server), (26, Kind::Server), (41, Kind::Server), (60, Kind::Server), (64, Kind::Server), (21, Kind::Process)] {
        assert!(kinds.contains(&(pid, kind)), "{pid} should be {kind:?}: {kinds:?}");
    }
    assert_eq!(find(&result, 22).panel_id.as_deref(), Some("claude-panel"));
    assert_eq!(find(&result, 41).panel_id.as_deref(), Some("shell-panel"));
    assert!(find(&result, 31).tunnel);
    // Never listed: our own window, console hosts, and unrelated programs.
    for pid in [1, 10, 11, 12, 23, 50, 61, 62] { assert!(result.iter().all(|p| p.pid != pid), "{pid} must stay hidden"); }
    let place = |pid| result.iter().position(|p| p.pid == pid).unwrap();
    assert!(place(20) < place(21) && place(21) < place(22) && find(&result, 22).depth == 2);
}

#[test]
fn remembers_the_panel_after_the_parent_exits_but_not_for_a_reused_pid() {
    let (mut list, tcp, roots) = workspace();
    let mut seen = HashMap::new();
    let before = classify(&list, &tcp, 10, &roots, &mut seen);
    assert!(!find(&before, 60).known_origin && find(&before, 60).detached && find(&before, 60).panel_id.is_none());
    list.retain(|p| p.pid != 21 && p.pid != 20);
    let after = classify(&list, &tcp, 10, &roots, &mut seen);
    let server = find(&after, 22);
    assert!(server.detached && server.known_origin);
    assert_eq!(server.panel_id.as_deref(), Some("claude-panel"));
    list.iter_mut().find(|p| p.pid == 22).unwrap().started += 500;
    let reused = classify(&list, &tcp, 10, &roots, &mut seen);
    assert!(!find(&reused, 22).known_origin && find(&reused, 22).panel_id.is_none());
    // A child that predates its supposed parent belongs to somebody else.
    let (mut list, tcp, roots) = workspace();
    list.iter_mut().find(|p| p.pid == 50).unwrap().parent = 40;
    list.iter_mut().find(|p| p.pid == 50).unwrap().started = 5;
    assert!(classify(&list, &tcp, 10, &roots, &mut HashMap::new()).iter().find(|p| p.pid == 50).map_or(true, |p| p.panel_id.is_none()));
}

#[test]
fn knows_which_panels_hold_a_server_or_program() {
    let (mut list, tcp, roots) = workspace();
    let held = |list: &[Raw]| held_by_panels(&classify(list, &tcp, 10, &roots, &mut HashMap::new()));
    assert_eq!(held(&list), HashMap::from([("claude-panel".into(), Kind::Server), ("codex-panel".into(), Kind::Server), ("shell-panel".into(), Kind::Server)]));
    // Without its dev servers Claude still has tools, which do not count, and a quiet script, which does.
    list.retain(|p| ![22, 26, 31].contains(&p.pid));
    assert_eq!(held(&list).get("claude-panel"), Some(&Kind::Process));
    list.retain(|p| p.pid != 21);
    assert_eq!(held(&list).get("claude-panel"), None);
    // A tool server without "mcp" in its name starts with the agent; the same command later is the agent's work.
    list.push(Raw { started: 1022, ..raw(29, 20, "cmd.exe", "cmd /c npx @playwright/tools") });
    list.push(Raw { started: 1060, ..raw(33, 29, "node.exe", "node cli.js") });
    assert_eq!(held(&list).get("claude-panel"), None);
    list.iter_mut().find(|p| p.pid == 29).unwrap().started = 1050;
    assert_eq!(held(&list).get("claude-panel"), Some(&Kind::Process));
}

#[test]
fn counts_visitors_but_not_the_built_in_preview() {
    let (list, mut tcp, roots) = workspace();
    tcp.established = vec![(22, 4401, 60001, true), (12, 60001, 4401, true)];
    assert_eq!(find(&classify(&list, &tcp, 10, &roots, &mut HashMap::new()), 22).connections, 0);
    tcp.established.extend([(22, 4401, 60002, true), (50, 60002, 4401, true)]);
    assert_eq!(find(&classify(&list, &tcp, 10, &roots, &mut HashMap::new()), 22).connections, 1);
}

#[test]
fn refuses_to_stop_agents_and_stale_or_unknown_processes() {
    let (list, tcp, roots) = workspace();
    let result = classify(&list, &tcp, 10, &roots, &mut HashMap::new());
    for pid in [20, 30, 40, 42, 43] { assert!(check_stop(&result, pid, 1000 + pid as u64).is_err()); }
    assert_eq!(check_stop(&result, 22, 1022), Ok(true));
    assert_eq!(check_stop(&result, 22, 7), Ok(false));
    for pid in [1, 10, 11, 50, 61] { assert_eq!(check_stop(&result, pid, 1000 + pid as u64), Ok(false)); }
}

#[test]
fn hides_credentials_in_command_lines() {
    let args = |s: &str| s.split(' ').map(String::from).collect::<Vec<_>>();
    assert_eq!(redact(&args("cloudflared tunnel run --token abc")), "cloudflared tunnel run --token •••");
    assert_eq!(redact(&["C:\\Program Files\\nodejs\\node.exe".into(), "C:\\work\\x.js".into()]), "node.exe C:\\work\\x.js");
    assert_eq!(redact(&args("node x.js --api-key=abc PASSWORD=abc --port 80")), "node x.js --api-key=••• PASSWORD=••• --port 80");
}

#[cfg(windows)]
#[test]
fn finds_a_real_listening_port_and_stops_only_that_process() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    assert!(read_tcp().listening.contains(&(std::process::id(), port, "127.0.0.1".into())));

    use std::os::windows::process::CommandExt;
    let start = || std::process::Command::new("ping.exe").args(["-n", "30", "127.0.0.1"]).creation_flags(0x0800_0000)
        .stdout(std::process::Stdio::null()).spawn().unwrap();
    let (mut target, mut other) = (start(), start());
    let mut scanner = Scanner::default();
    let list = scanner.scan(std::process::id(), &HashMap::new());
    let info = find(&list, target.id()).clone();
    assert!(info.command.contains("127.0.0.1") && info.memory > 0);
    assert_eq!(check_stop(&list, info.pid, info.started), Ok(true));
    crate::util::proc::kill_tree(info.pid);
    target.wait().unwrap();
    let after = scanner.scan(std::process::id(), &HashMap::new());
    assert_eq!(check_stop(&after, info.pid, info.started), Ok(false));
    assert!(other.try_wait().unwrap().is_none());
    other.kill().unwrap();
    other.wait().unwrap();
}

/// Read-only look at a running TesaWorks: set TESAWORKS_PID and use --ignored.
#[test]
#[ignore]
fn live_list_of_a_running_app() {
    let me: u32 = std::env::var("TESAWORKS_PID").unwrap().parse().unwrap();
    let mut scanner = Scanner::default();
    for round in 0..3 {
        let now = std::time::Instant::now();
        let count = scanner.scan(me, &HashMap::new()).len();
        println!("round {round}: {count} processes in {:?}", now.elapsed());
    }
    for p in scanner.scan(me, &HashMap::new()).iter().filter(|p| !p.ports.is_empty()) {
        println!("{:?} {} {} ports={:?} conns={} detached={} known={} cwd={} :: {}", p.kind, p.pid, p.name,
            p.ports.iter().map(|l| l.port).collect::<Vec<_>>(), p.connections, p.detached, p.known_origin, p.cwd,
            p.command.chars().take(70).collect::<String>());
    }
}
