//! Background processes started by panels: what they are, which panel owns
//! them, and a stop command that refuses to end an agent or a panel itself.
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listener {
    pub port: u16,
    pub address: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// A panel's own process, an agent, or something an agent runs inside.
    Agent,
    /// Started by an agent for itself, such as an MCP server.
    Tool,
    Server,
    Process,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessInfo {
    pub pid: u32,
    /// Unix seconds. Identifies the process together with its PID.
    pub started: u64,
    pub name: String,
    pub command: String,
    pub cwd: String,
    pub memory: u64,
    pub depth: u32,
    pub panel_id: Option<String>,
    pub kind: Kind,
    pub ports: Vec<Listener>,
    pub connections: u32,
    pub tunnel: bool,
    /// Its parent has exited, so closing a panel no longer stops it.
    pub detached: bool,
    /// Known to come from TesaWorks or an agent rather than from elsewhere.
    pub known_origin: bool,
}

#[derive(Debug, Clone, Default)]
struct Raw {
    pid: u32,
    parent: u32,
    started: u64,
    name: String,
    args: Vec<String>,
    cwd: String,
    memory: u64,
    agent_env: bool,
}

#[derive(Debug, Clone, Default)]
struct Tcp {
    /// pid, port, address
    listening: Vec<(u32, u16, String)>,
    /// pid, local port, remote port, remote is loopback
    established: Vec<(u32, u16, u16, bool)>,
}

type Identity = (u32, u64);

fn stem(name: &str) -> String {
    let name = name.to_ascii_lowercase();
    name.strip_suffix(".exe").unwrap_or(&name).to_string()
}
fn is_agent(name: &str) -> bool {
    matches!(stem(name).as_str(), "claude" | "codex" | "codex-code-mode-host" | "agy" | "antigravity" | "opencode"
        | "gemini" | "tesaworks" | "tessera" | "fastsh")
}
/// Fastsh is TesaWorks' own shell service, so its children are commands.
fn is_shell(name: &str) -> bool {
    matches!(stem(name).as_str(), "bash" | "sh" | "zsh" | "fish" | "cmd" | "powershell" | "pwsh" | "wsl" | "fastsh")
}
fn is_runtime(name: &str) -> bool {
    let name = stem(name);
    name.starts_with("python") || matches!(name.as_str(), "node" | "bun" | "deno" | "php" | "ruby" | "uvicorn" | "npm" | "uv" | "uvx" | "py")
}
/// Agents start background servers through these; they live as long as the server.
fn is_wrapper(name: &str) -> bool {
    matches!(stem(name).as_str(), "nohup" | "env" | "timeout" | "setsid" | "winpty")
}
fn is_tunnel(name: &str) -> bool {
    matches!(stem(name).as_str(), "cloudflared" | "ngrok")
}
fn is_hidden(name: &str) -> bool {
    matches!(stem(name).as_str(), "conhost" | "openconsole")
}
/// An MCP package or script by file name; a project folder called "mcp" is not.
fn is_mcp(raw: &Raw) -> bool {
    raw.args.iter().take(6).any(|arg| {
        arg.split_whitespace().any(|part| {
            part.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or("").to_ascii_lowercase().contains("mcp")
        })
    })
}

/// Command lines can carry credentials, and this text ends up on screen.
pub(crate) fn redact(args: &[String]) -> String {
    let secret = |text: &str| {
        let text = text.to_ascii_lowercase();
        ["token", "secret", "password", "passwd", "api-key", "api_key", "apikey", "authorization"].iter().any(|k| text.contains(k))
    };
    let mut hide_next = false;
    let mut out = Vec::new();
    for (index, arg) in args.iter().enumerate() {
        // The program's own folder only pushes the useful part out of view.
        let arg = if index == 0 { arg.rsplit(['/', '\\']).next().unwrap_or(arg) } else { arg.as_str() };
        if std::mem::take(&mut hide_next) && !arg.starts_with('-') {
            out.push("•••".to_string());
            continue;
        }
        match arg.split_once('=') {
            Some((key, _)) if secret(key) && !key.contains(char::is_whitespace) => out.push(format!("{key}=•••")),
            _ => {
                hide_next = arg.starts_with('-') && !arg.contains('=') && !arg.contains(char::is_whitespace) && secret(arg);
                let line: String = arg.split_whitespace().collect::<Vec<_>>().join(" ");
                out.push(if line.contains(' ') { format!("\"{line}\"") } else { line });
            }
        }
    }
    let text = out.join(" ");
    if text.chars().count() > 600 { text.chars().take(600).chain(['…']).collect() } else { text }
}

fn classify(raw: &[Raw], tcp: &Tcp, me: u32, roots: &HashMap<u32, String>, seen: &mut HashMap<Identity, Option<String>>) -> Vec<ProcessInfo> {
    let by_pid: HashMap<u32, &Raw> = raw.iter().map(|p| (p.pid, p)).collect();
    // Windows reuses PIDs: a parent that started later is a different process.
    let parent = |p: &Raw| by_pid.get(&p.parent).copied().filter(|q| q.pid != p.pid && q.started <= p.started);
    let chain = |p: &Raw| {
        let mut path = Vec::new();
        let mut next = parent(p);
        while let Some(q) = next {
            if path.len() > 64 || path.iter().any(|x: &&Raw| x.pid == q.pid) { break; }
            path.push(q);
            next = parent(q);
        }
        path
    };
    seen.retain(|(pid, started), _| by_pid.get(pid).is_some_and(|p| p.started == *started));

    let mut holds_agent = HashSet::new();
    let mut webviews = HashSet::new();
    for p in raw {
        let path = chain(p);
        if is_agent(&p.name) { holds_agent.extend(path.iter().map(|q| q.pid)); }
        if stem(&p.name) == "msedgewebview2" && path.iter().any(|q| q.pid == me) { webviews.insert(p.pid); }
    }
    let owner: HashMap<u16, u32> = tcp.established.iter().map(|(pid, port, _, _)| (*port, *pid)).collect();

    let mut result = Vec::new();
    for p in raw {
        if p.pid == me || webviews.contains(&p.pid) || is_hidden(&p.name) { continue; }
        let path = chain(p);
        let in_app = path.iter().any(|q| q.pid == me);
        let mut ports: Vec<Listener> = Vec::new();
        for (_, port, address) in tcp.listening.iter().filter(|(pid, ..)| *pid == p.pid) {
            if !ports.iter().any(|l| l.port == *port) { ports.push(Listener { port: *port, address: address.clone() }); }
        }
        ports.sort_by_key(|l| l.port);
        let identity = (p.pid, p.started);
        let remembered = seen.get(&identity).cloned();
        // Nothing above it is still running except shells, wrappers and script runners.
        let detached = !in_app && (is_runtime(&p.name) || is_tunnel(&p.name) || remembered.is_some())
            && path.iter().all(|q| is_runtime(&q.name) || is_shell(&q.name) || is_wrapper(&q.name));
        if !in_app && !(detached && !ports.is_empty()) { continue; }

        let live_panel = std::iter::once(p).chain(path.iter().copied()).find_map(|q| roots.get(&q.pid).cloned());
        if in_app { seen.insert(identity, live_panel.clone()); }
        let panel_id = live_panel.or_else(|| remembered.clone().flatten());

        // The steps between this process and the agent that started it.
        let steps: Vec<&Raw> = path.iter().copied().take_while(|q| q.pid != me && (!is_agent(&q.name) || is_shell(&q.name))).collect();
        let agent = path.get(steps.len()).filter(|q| q.pid != me);
        let from_agent = agent.is_some();
        // "cmd /c npx …" that came up together with its agent is a tool from the
        // agent's settings. Commands of a conversation come later.
        let first = steps.last().copied().unwrap_or(p);
        let from_settings = stem(&first.name) == "cmd" && agent.is_some_and(|agent| first.started.saturating_sub(agent.started) <= 10);
        let kind = if is_agent(&p.name) || roots.contains_key(&p.pid) || holds_agent.contains(&p.pid) {
            Kind::Agent
        } else if is_tunnel(&p.name) {
            // Also one that the agent started without a shell: it serves somebody.
            Kind::Server
        } else if from_agent && (from_settings || is_mcp(p) || steps.iter().any(|q| is_mcp(q)) || !(is_shell(&p.name) || steps.iter().any(|q| is_shell(&q.name)))) {
            Kind::Tool
        } else if !ports.is_empty() {
            Kind::Server
        } else {
            Kind::Process
        };
        let connections = tcp.established.iter().filter(|(pid, local, remote, loopback)| {
            *pid == p.pid && ports.iter().any(|l| l.port == *local)
                // The preview in this window is not somebody using the server.
                && !(*loopback && owner.get(remote).is_some_and(|peer| webviews.contains(peer)))
        }).count() as u32;
        result.push(ProcessInfo {
            pid: p.pid, started: p.started, name: p.name.clone(), command: redact(&p.args), cwd: p.cwd.clone(), memory: p.memory,
            depth: path.iter().take_while(|q| q.pid != me).filter(|q| !is_hidden(&q.name)).count() as u32,
            panel_id, kind, ports, connections, tunnel: is_tunnel(&p.name), detached,
            known_origin: in_app || remembered.is_some() || p.agent_env,
        });
    }
    // Parents before children, so the list reads as a tree.
    let order: HashMap<u32, Vec<(u64, u32)>> = result.iter().map(|p| {
        let path = chain(by_pid[&p.pid]);
        (p.pid, path.iter().rev().map(|q| (q.started, q.pid)).chain([(p.started, p.pid)]).collect())
    }).collect();
    result.sort_by(|a, b| order[&a.pid].cmp(&order[&b.pid]));
    result
}

#[cfg(windows)]
fn read_tcp() -> Tcp {
    use std::net::{Ipv4Addr, Ipv6Addr};
    use windows::Win32::NetworkManagement::IpHelper::*;
    fn table(family: u32) -> Option<Vec<u32>> {
        let mut size = 0u32;
        // SAFETY: the first call only reports the size; later calls receive an
        // aligned buffer of at least `size` bytes and retry if the table grew.
        unsafe {
            GetExtendedTcpTable(None, &mut size, false, family, TCP_TABLE_OWNER_PID_ALL, 0);
            for _ in 0..4 {
                size += 4096;
                let mut buffer = vec![0u32; (size as usize).div_ceil(4)];
                match GetExtendedTcpTable(Some(buffer.as_mut_ptr().cast()), &mut size, false, family, TCP_TABLE_OWNER_PID_ALL, 0) {
                    0 => return Some(buffer),
                    122 => continue, // ERROR_INSUFFICIENT_BUFFER
                    _ => return None,
                }
            }
        }
        None
    }
    const LISTEN: u32 = 2;
    const ESTABLISHED: u32 = 5;
    let port = |value: u32| u16::from_be(value as u16);
    let mut tcp = Tcp::default();
    let mut add = |state: u32, pid: u32, address: String, local: u32, remote: u32, loopback: bool| match state {
        LISTEN => tcp.listening.push((pid, port(local), address)),
        ESTABLISHED => tcp.established.push((pid, port(local), port(remote), loopback)),
        _ => {}
    };
    if let Some(buffer) = table(2) {
        // SAFETY: Windows filled the buffer with a header and dwNumEntries rows.
        let rows = unsafe {
            let header = &*(buffer.as_ptr() as *const MIB_TCPTABLE_OWNER_PID);
            std::slice::from_raw_parts(header.table.as_ptr(), header.dwNumEntries as usize)
        };
        for r in rows {
            add(r.dwState, r.dwOwningPid, Ipv4Addr::from(r.dwLocalAddr.to_ne_bytes()).to_string(), r.dwLocalPort, r.dwRemotePort,
                Ipv4Addr::from(r.dwRemoteAddr.to_ne_bytes()).is_loopback());
        }
    }
    if let Some(buffer) = table(23) {
        // SAFETY: as above, for the IPv6 layout.
        let rows = unsafe {
            let header = &*(buffer.as_ptr() as *const MIB_TCP6TABLE_OWNER_PID);
            std::slice::from_raw_parts(header.table.as_ptr(), header.dwNumEntries as usize)
        };
        for r in rows {
            add(r.dwState, r.dwOwningPid, Ipv6Addr::from(r.ucLocalAddr).to_string(), r.dwLocalPort, r.dwRemotePort,
                Ipv6Addr::from(r.ucRemoteAddr).is_loopback());
        }
    }
    tcp
}
#[cfg(not(windows))]
fn read_tcp() -> Tcp {
    Tcp::default()
}

#[derive(Default)]
struct Scanner {
    system: System,
    seen: HashMap<Identity, Option<String>>,
}
impl Scanner {
    fn scan(&mut self, me: u32, roots: &HashMap<u32, String>) -> Vec<ProcessInfo> {
        self.system.refresh_processes_specifics(ProcessesToUpdate::All, true,
            ProcessRefreshKind::nothing().with_memory().with_cmd(UpdateKind::OnlyIfNotSet).with_cwd(UpdateKind::OnlyIfNotSet));
        let tcp = read_tcp();
        // Only listening scripts need their environment, to recognise leftovers
        // of an agent. Nothing but the yes/no answer leaves this function.
        let scripts: Vec<Pid> = tcp.listening.iter().map(|(pid, ..)| Pid::from_u32(*pid))
            .filter(|pid| self.system.process(*pid).is_some_and(|p| is_runtime(&p.name().to_string_lossy()))).collect();
        self.system.refresh_processes_specifics(ProcessesToUpdate::Some(&scripts), false,
            ProcessRefreshKind::nothing().with_environ(UpdateKind::OnlyIfNotSet));
        let raw: Vec<Raw> = self.system.processes().values().filter(|p| p.thread_kind().is_none()).map(|p| Raw {
            pid: p.pid().as_u32(),
            parent: p.parent().map_or(0, |pid| pid.as_u32()),
            started: p.start_time(),
            name: p.name().to_string_lossy().into_owned(),
            args: p.cmd().iter().map(|a| a.to_string_lossy().into_owned()).collect(),
            cwd: p.cwd().map(|c| c.to_string_lossy().trim_end_matches('\\').to_string()).unwrap_or_default(),
            memory: p.memory(),
            agent_env: p.environ().iter().any(|e| {
                let e = e.to_string_lossy();
                ["CLAUDECODE=", "CODEX_THREAD_ID=", "TESSERA_PANEL", "TESAWORKS_"].iter().any(|k| e.starts_with(k))
            }),
        }).collect();
        classify(&raw, &tcp, me, roots, &mut self.seen)
    }
}

#[derive(Default)]
pub struct Processes(Mutex<Scanner>);

fn panel_roots(app: &AppHandle) -> HashMap<u32, String> {
    let mut roots = Vec::new();
    roots.extend(app.state::<crate::pty::manager::PtyManager>().process_ids());
    roots.extend(app.state::<crate::stream::manager::StreamJsonManager>().process_ids());
    roots.extend(app.state::<crate::codex::CodexManager>().process_ids());
    roots.extend(app.state::<crate::opencode::OpenCodeManager>().process_ids());
    roots.extend(app.state::<crate::antigravity::AntigravityManager>().process_ids());
    roots.into_iter().collect()
}

fn scan(app: &AppHandle) -> Vec<ProcessInfo> {
    let roots = panel_roots(app);
    let state = app.state::<Processes>();
    let mut scanner = state.0.lock().unwrap_or_else(|e| e.into_inner());
    scanner.scan(std::process::id(), &roots)
}

/// Servers and other programs that would end together with their panel.
pub fn ending_with_panels(app: &AppHandle) -> HashMap<String, Kind> { held_by_panels(&scan(app)) }

fn held_by_panels(list: &[ProcessInfo]) -> HashMap<String, Kind> {
    let mut held = HashMap::new();
    for p in list.iter().filter(|p| !p.detached && matches!(p.kind, Kind::Server | Kind::Process)) {
        if let Some(panel) = &p.panel_id {
            if p.kind == Kind::Server || !held.contains_key(panel) { held.insert(panel.clone(), p.kind); }
        }
    }
    held
}

#[tauri::command]
pub async fn processes_list(app: AppHandle) -> Result<Vec<ProcessInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || scan(&app)).await.map_err(|e| e.to_string())
}

/// Find the process again before stopping it: the list on screen is seconds
/// old, and Windows may have given that PID to something else meanwhile.
fn check_stop(list: &[ProcessInfo], pid: u32, started: u64) -> Result<bool, String> {
    match list.iter().find(|p| p.pid == pid && p.started == started) {
        None => Ok(false),
        Some(p) if p.kind == Kind::Agent => Err("This runs a panel or an agent. Close the panel instead.".into()),
        Some(_) => Ok(true),
    }
}

/// True when it was stopped, false when it had already exited.
#[tauri::command]
pub async fn process_stop(app: AppHandle, pid: u32, started: u64) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !check_stop(&scan(&app), pid, started)? { return Ok(false); }
        crate::util::proc::kill_tree(pid);
        std::thread::sleep(std::time::Duration::from_millis(100));
        match check_stop(&scan(&app), pid, started) {
            Ok(false) => Ok(true),
            _ => Err("Windows did not stop this process. It may need administrator rights.".into()),
        }
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
#[path = "processes_tests.rs"]
mod tests;
