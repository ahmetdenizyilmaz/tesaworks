pub mod protocol;
pub mod terminal;
mod network;
mod transport;

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use keyring::Entry;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
#[cfg(test)]
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};

use protocol::{
    NodeInfo, RemotePanelInfo, SharedFolders, WireMessage, DEFAULT_PORT, MAX_MESSAGE_BYTES, PROTOCOL_VERSION,
};

const MAGIC: &[u8; 8] = b"TESSLAN2";
/// First contact: the receiving computer's user must approve the request.
const MODE_INTRODUCE: u8 = 1;
/// Later contact between computers that already pinned each other's key.
const MODE_RECONNECT: u8 = 2;
/// How long the receiving computer keeps an unanswered request open.
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(120);
/// Requests shown to the user at a time, and one per computer.
const MAX_APPROVALS: usize = 5;
/// Connections that are still being set up, including unanswered requests.
const MAX_ARRIVING: usize = 32;
/// Every connected computer is asked for a sign of life this often.
const HEARTBEAT: Duration = Duration::from_secs(5);
/// Without one for this long, the connection is dead.
const SILENT_SECS: u64 = 15;
/// What a computer says that was forgotten or disconnected over there.
const NOT_PAIRED: &str = "That computer no longer accepts this one. Send it a new connection request.";
/// It said no: the person there has to act first, and then it calls here.
const REFUSED_PAUSE: Duration = Duration::from_secs(300);
/// It hung up without a word, like versions before 0.9.0 do.
const DROPPED_PAUSE: Duration = Duration::from_secs(30);
/// How long the other computer may take to hand a message to its panel.
const DELIVERY_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerRecord {
    device_id: String,
    name: String,
    public_key: String,
    address: String,
    paired_at: u64,
    #[serde(default = "default_true")]
    auto_connect: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedConfig {
    sharing: bool,
    name: String,
    port: u16,
    peers: Vec<PeerRecord>,
}

impl Default for PersistedConfig {
    fn default() -> Self {
        Self {
            // Listening is what lets another computer send a connection
            // request; the request itself still needs a click on this side.
            sharing: true,
            name: whoami::devicename(),
            port: DEFAULT_PORT,
            peers: Vec::new(),
        }
    }
}

/// A connection request from a computer this one has not paired with yet,
/// waiting for the user to approve or decline it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequestInfo {
    pub request_id: String,
    pub device_id: String,
    pub name: String,
    pub address: String,
    pub fingerprint: String,
    pub received_at: u64,
}

/// The computer that answered at an address, for the person to check.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanIdentity {
    pub device_id: String,
    pub name: String,
    pub address: String,
    pub fingerprint: String,
    /// "new", "paired", or "changed": another computer was paired at this address.
    pub known: &'static str,
}

type PendingApprovals = HashMap<String, (PairRequestInfo, oneshot::Sender<bool>)>;

#[derive(Clone)]
struct Connection {
    id: String,
    tx: mpsc::UnboundedSender<WireMessage>,
    cancel: tokio::sync::watch::Sender<bool>,
    last_seen: Arc<AtomicU64>,
}

/// Request id to the connection it went out on, and who waits for the answer.
type PendingRequests = HashMap<String, (String, oneshot::Sender<Result<Value, String>>)>;

/// What a connected computer shares.
#[derive(Default, Clone)]
struct RemoteRegistry {
    panels: Vec<RemotePanelInfo>,
    folders: Option<SharedFolders>,
}

type Job = Pin<Box<dyn Future<Output = ()> + Send>>;

/// Work for one panel stays in order. A slow panel holds up neither the
/// others nor the connection, which would look dead and be closed.
#[derive(Default)]
struct InOrder(HashMap<String, mpsc::UnboundedSender<Job>>);

impl InOrder {
    fn run(&mut self, panel: &str, job: impl Future<Output = ()> + Send + 'static) {
        let queue = self.0.entry(panel.to_owned()).or_insert_with(|| {
            let (queue, mut jobs) = mpsc::unbounded_channel::<Job>();
            tokio::spawn(async move { while let Some(job) = jobs.recv().await { job.await; } });
            queue
        });
        let _ = queue.send(Box::pin(job));
    }
}

struct ConnectionContext {
    remote_key: Vec<u8>,
    pairing: bool,
    address: Option<String>,
    initiator: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPeerState {
    pub device_id: String,
    pub name: String,
    pub address: String,
    pub connected: bool,
    pub panels: Vec<RemotePanelInfo>,
    /// `None` when that computer's version does not send its folders.
    pub folders: Option<SharedFolders>,
    pub registry_ready: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanStatus {
    pub revision: u64,
    pub sharing: bool,
    pub listening: bool,
    pub listen_error: Option<String>,
    pub device_id: String,
    pub name: String,
    pub fingerprint: String,
    pub port: u16,
    pub addresses: Vec<String>,
    pub peers: Vec<LanPeerState>,
    pub pending_requests: Vec<PairRequestInfo>,
}

#[derive(Default)]
struct ListenerState {
    generation: u64,
    stop: Option<oneshot::Sender<()>>,
    listening: bool,
    error: Option<String>,
}

pub struct LanManager {
    private_key: Vec<u8>,
    public_key: Vec<u8>,
    device_id: String,
    config: Arc<Mutex<PersistedConfig>>,
    config_file: PathBuf,
    /// All network cards, or this computer only for an isolated test pair.
    listen_on: Ipv4Addr,
    approvals: Arc<Mutex<PendingApprovals>>,
    connections: Arc<Mutex<HashMap<String, Connection>>>,
    remote_panels: Arc<Mutex<HashMap<String, RemoteRegistry>>>,
    /// Computers that did not let us in, and when to call them again.
    call_again: Arc<Mutex<HashMap<String, Instant>>>,
    calling: Arc<Mutex<HashSet<String>>>,
    pending: Arc<Mutex<PendingRequests>>,
    listener: Arc<Mutex<ListenerState>>,
    status_revision: Arc<AtomicU64>,
    reconnect_supervisor_running: Arc<AtomicBool>,
}

impl LanManager {
    pub fn new() -> Result<Self, String> {
        let config_file = crate::app_paths::data_dir().join("lan-peers.json");
        let config = load_config(&config_file);
        Ok(Self::build(load_or_create_identity()?, config, config_file, Ipv4Addr::UNSPECIFIED))
    }

    /// For tests with two instances on one computer: an identity of its own,
    /// settings in `folder`, and nothing reachable from the network.
    #[doc(hidden)]
    pub fn isolated(folder: &Path, name: &str, port: u16) -> Result<Self, String> {
        let (config_file, key_file) = (folder.join("lan-peers.json"), folder.join("identity"));
        let identity = match std::fs::read(&key_file) {
            Ok(saved) if saved.len() == 64 => (saved[..32].to_vec(), saved[32..].to_vec()),
            _ => {
                let pair = transport::generate_keypair()?;
                std::fs::write(&key_file, [pair.0.as_slice(), pair.1.as_slice()].concat()).map_err(|e| e.to_string())?;
                pair
            }
        };
        let config = PersistedConfig { name: name.into(), port, ..load_config(&config_file) };
        Ok(Self::build(identity, config, config_file, Ipv4Addr::LOCALHOST))
    }

    fn build((private_key, public_key): (Vec<u8>, Vec<u8>), config: PersistedConfig, config_file: PathBuf, listen_on: Ipv4Addr) -> Self {
        Self {
            device_id: device_id_of(&public_key),
            private_key,
            public_key,
            config: Arc::new(Mutex::new(config)),
            config_file,
            listen_on,
            approvals: Arc::new(Mutex::new(HashMap::new())),
            connections: Arc::new(Mutex::new(HashMap::new())),
            remote_panels: Arc::new(Mutex::new(HashMap::new())),
            call_again: Arc::new(Mutex::new(HashMap::new())),
            calling: Arc::new(Mutex::new(HashSet::new())),
            pending: Arc::new(Mutex::new(HashMap::new())),
            listener: Arc::new(Mutex::new(ListenerState::default())),
            status_revision: Arc::new(AtomicU64::new(0)),
            reconnect_supervisor_running: Arc::new(AtomicBool::new(false)),
        }
    }

    fn save_config(&self, config: &PersistedConfig) -> Result<(), String> { save_config(&self.config_file, config) }

    fn may_talk_to(&self, ip: IpAddr) -> bool {
        if self.listen_on.is_loopback() { ip.is_loopback() } else { is_same_private_subnet(ip) }
    }

    fn validate_address(&self, address: &str) -> Result<SocketAddr, String> {
        let address = parse_address(address)?;
        if !self.may_talk_to(address.ip()) {
            return Err("The address is not on this computer's directly connected private subnet".into());
        }
        Ok(address)
    }

    pub fn initialize(&self, app: AppHandle) {
        if self.config.lock().unwrap().sharing {
            self.start_listener(app.clone());
            self.connect_all(app);
        }
    }

    fn node_info(&self) -> NodeInfo {
        let cfg = self.config.lock().unwrap();
        NodeInfo {
            device_id: self.device_id.clone(),
            name: cfg.name.clone(),
            protocol_version: PROTOCOL_VERSION,
            listen_port: cfg.port,
        }
    }

    fn status(&self) -> LanStatus {
        let cfg = self.config.lock().unwrap();
        let connections = self.connections.lock().unwrap();
        let remote = self.remote_panels.lock().unwrap();
        let mut peers = cfg
            .peers
            .iter()
            .map(|p| LanPeerState {
                device_id: p.device_id.clone(),
                name: p.name.clone(),
                address: p.address.clone(),
                connected: connections.contains_key(&p.device_id),
                panels: remote.get(&p.device_id).map(|r| r.panels.clone()).unwrap_or_default(),
                folders: remote.get(&p.device_id).and_then(|r| r.folders.clone()),
                registry_ready: remote.contains_key(&p.device_id),
            })
            .collect::<Vec<_>>();
        peers.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        let mut pending_requests = self
            .approvals
            .lock()
            .unwrap()
            .values()
            .map(|(info, _)| info.clone())
            .collect::<Vec<_>>();
        pending_requests.sort_by_key(|r| r.received_at);
        let listener = self.listener.lock().unwrap();
        LanStatus {
            revision: self.status_revision.fetch_add(1, Ordering::SeqCst) + 1,
            sharing: cfg.sharing,
            listening: listener.listening,
            listen_error: listener.error.clone(),
            device_id: self.device_id.clone(),
            name: cfg.name.clone(),
            fingerprint: fingerprint(&self.public_key),
            port: cfg.port,
            addresses: private_interfaces()
                .into_iter()
                .map(|(ip, _)| format!("{ip}:{}", cfg.port))
                .collect(),
            peers,
            pending_requests,
        }
    }

    fn emit_state(&self, app: &AppHandle) {
        let _ = app.emit("lan-state", self.status());
    }

    fn start_listener(&self, app: AppHandle) {
        let port = self.config.lock().unwrap().port;
        let (stop_tx, mut stop_rx) = oneshot::channel();
        let generation = {
            let mut state = self.listener.lock().unwrap();
            if state.stop.is_some() { return; }
            state.generation += 1;
            state.stop = Some(stop_tx);
            state.generation
        };
        let manager = app.state::<LanManager>().inner().clone_refs();
        tauri::async_runtime::spawn(async move {
            // The std/socket2 path creates the handle non-inheritable. A
            // surviving Codex/Claude child must never keep this port bound.
            let listener = match network::listen(SocketAddr::from((manager.listen_on, port))) {
                Ok(v) => v,
                Err(e) => {
                    {
                        let mut state = manager.listener.lock().unwrap();
                        if state.generation != generation { return; }
                        state.stop = None;
                        state.listening = false;
                        state.error = Some(format!("Could not listen on LAN port {port}: {e}. Close the app holding this port, then retry."));
                    }
                    manager.emit_state(&app);
                    return;
                }
            };
            {
                let mut state = manager.listener.lock().unwrap();
                if state.generation != generation { return; }
                state.listening = true;
                state.error = None;
            }
            manager.emit_state(&app);
            let arriving = Arc::new(tokio::sync::Semaphore::new(MAX_ARRIVING));
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    accepted = listener.accept() => match accepted {
                        Ok((stream, addr)) if manager.may_talk_to(addr.ip()) => {
                            let Ok(permit) = arriving.clone().try_acquire_owned() else { continue };
                            let child = manager.clone_refs();
                            let child_app = app.clone();
                            tauri::async_runtime::spawn(async move {
                                let _permit = permit;
                                if let Err(e) = child.accept_connection(stream, addr, child_app.clone()).await {
                                    let _ = child_app.emit("lan-error", e);
                                }
                            });
                        }
                        Ok((_stream, addr)) => {
                            eprintln!("[lan] rejected non-local peer {addr}");
                        }
                        Err(e) => eprintln!("[lan] accept failed: {e}"),
                    }
                }
            }
            drop(listener);
            {
                let mut state = manager.listener.lock().unwrap();
                // A stopped listener must not clear a newer listener's state.
                if state.generation != generation { return; }
                state.stop = None;
                state.listening = false;
            }
            manager.emit_state(&app);
        });
    }

    fn stop_listener(&self) {
        {
            let mut state = self.listener.lock().unwrap();
            state.generation += 1;
            if let Some(stop) = state.stop.take() { let _ = stop.send(()); }
            state.listening = false;
            state.error = None;
        }
        for (_, (_, decision)) in self.approvals.lock().unwrap().drain() {
            let _ = decision.send(false);
        }
        let mut connections = self.connections.lock().unwrap();
        for connection in connections.values() {
            let _ = connection.cancel.send(true);
        }
        connections.clear();
    }

    fn connect_all(&self, app: AppHandle) {
        if self
            .reconnect_supervisor_running
            .swap(true, Ordering::SeqCst)
        {
            return;
        }
        let manager = self.clone_refs();
        tauri::async_runtime::spawn(async move {
            let mut interval = tokio::time::interval(HEARTBEAT);
            for beat in 0u64.. {
                interval.tick().await;
                if !manager.config.lock().unwrap().sharing {
                    manager
                        .reconnect_supervisor_running
                        .store(false, Ordering::SeqCst);
                    return;
                }
                // Recover after a transient bind failure or a quick off/on.
                manager.start_listener(app.clone());
                let peers = manager.config.lock().unwrap().peers.clone();
                for peer in peers {
                    // One side normally calls, so that both do not open a socket
                    // at the same time. The other one helps out now and then:
                    // the caller may not know this computer's new address.
                    let caller = manager.device_id < peer.device_id || beat % 6 == 5;
                    if !peer.auto_connect || !caller || !manager.may_call(&peer.device_id)
                        || manager.connections.lock().unwrap().contains_key(&peer.device_id)
                        || !manager.calling.lock().unwrap().insert(peer.device_id.clone()) { continue; }
                    // A computer that is off takes seconds to fail. Waiting for
                    // it here would starve the living connections below.
                    let (manager, app) = (manager.clone_refs(), app.clone());
                    tauri::async_runtime::spawn(async move {
                        let _ = manager.connect_known(&peer.device_id, app).await;
                        manager.calling.lock().unwrap().remove(&peer.device_id);
                    });
                }
                let connections = manager
                    .connections
                    .lock()
                    .unwrap()
                    .values()
                    .cloned()
                    .collect::<Vec<_>>();
                let now = now_secs();
                for connection in connections {
                    if now.saturating_sub(connection.last_seen.load(Ordering::Relaxed)) > SILENT_SECS {
                        let _ = connection.cancel.send(true);
                    } else {
                        let _ = connection.tx.send(WireMessage::Ping { nonce: now });
                    }
                }
            }
        });
    }

    fn may_call(&self, device_id: &str) -> bool {
        self.call_again.lock().unwrap().get(device_id).is_none_or(|at| *at <= Instant::now())
    }

    fn pause_calls(&self, device_id: &str, pause: Duration) {
        self.call_again.lock().unwrap().insert(device_id.to_owned(), Instant::now() + pause);
    }

    /// Reconnect because the person asked for it. Only succeeds when the other
    /// computer really lets this one in.
    async fn reconnect(&self, device_id: &str, app: AppHandle) -> Result<(), String> {
        self.connect_known(device_id, app).await?;
        // Versions before 0.9.0 say hello first and then just hang up.
        for _ in 0..60 {
            if self.remote_panels.lock().unwrap().contains_key(device_id) { return Ok(()); }
            if !self.connections.lock().unwrap().contains_key(device_id) { return Err(NOT_PAIRED.into()); }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        Ok(())
    }

    async fn accept_connection(
        &self,
        mut stream: TcpStream,
        addr: SocketAddr,
        app: AppHandle,
    ) -> Result<(), String> {
        let mode = tokio::time::timeout(Duration::from_secs(10), async {
            let mut magic = [0u8; 8];
            stream
                .read_exact(&mut magic)
                .await
                .map_err(|e| format!("LAN header: {e}"))?;
            if &magic != MAGIC {
                return Err("Rejected an invalid LAN connection".to_string());
            }
            stream
                .read_u8()
                .await
                .map_err(|e| format!("LAN mode: {e}"))
        })
        .await
        .map_err(|_| "A LAN connection sent nothing".to_string())??;
        let state = match mode {
            MODE_INTRODUCE => transport::introduce_state(false, &self.private_key)?,
            MODE_RECONNECT => transport::reconnect_state(false, &self.private_key, None)?,
            _ => return Err("Unsupported LAN connection mode".into()),
        };
        let (noise, remote_key) = tokio::time::timeout(
            Duration::from_secs(10),
            transport::run_handshake(&mut stream, state, false),
        )
        .await
        .map_err(|_| "LAN handshake timed out".to_string())??;
        let address = format!("{}:{}", addr.ip(), DEFAULT_PORT);
        self.finish_connection(
            stream,
            noise,
            ConnectionContext {
                remote_key,
                pairing: mode == MODE_INTRODUCE,
                address: Some(address),
                initiator: false,
            },
            app,
        )
        .await
    }

    async fn connect_known(&self, peer_id: &str, app: AppHandle) -> Result<(), String> {
        let peer = self
            .config
            .lock()
            .unwrap()
            .peers
            .iter()
            .find(|p| p.device_id == peer_id)
            .cloned()
            .ok_or("Paired computer not found")?;
        let address = self.validate_address(&peer.address)?;
        let mut stream = tokio::time::timeout(Duration::from_secs(5), network::connect(address))
            .await
            .map_err(|_| "LAN connection timed out".to_string())?
            .map_err(|e| format!("Connect to {}: {e}", peer.name))?;
        stream.write_all(MAGIC).await.map_err(|e| e.to_string())?;
        stream
            .write_u8(MODE_RECONNECT)
            .await
            .map_err(|e| e.to_string())?;
        let remote_key = BASE64
            .decode(&peer.public_key)
            .map_err(|_| "Stored peer key is invalid")?;
        let state = transport::reconnect_state(true, &self.private_key, Some(&remote_key))?;
        let (noise, actual_key) = tokio::time::timeout(
            Duration::from_secs(10), transport::run_handshake(&mut stream, state, true),
        ).await.map_err(|_| "The other computer did not complete the encrypted handshake".to_string())??;
        self.finish_connection(
            stream,
            noise,
            ConnectionContext {
                remote_key: actual_key,
                pairing: false,
                address: Some(peer.address),
                initiator: true,
            },
            app,
        )
        .await
    }

    /// Who is at this address? Nothing about this computer is sent, so nobody
    /// there is asked anything yet.
    async fn identify(&self, address: &str) -> Result<LanIdentity, String> {
        let socket = self.validate_address(address)?;
        let (node, remote_key) = who_answers(&self.private_key, socket).await?;
        let device_id = node.device_id;
        if device_id == self.device_id { return Err("This is the address of this computer.".into()); }
        let ip = socket.ip().to_string();
        let known = known_as(&self.config.lock().unwrap().peers, &device_id, &ip);
        Ok(LanIdentity { device_id, name: node.name, address: ip, fingerprint: fingerprint(&remote_key), known })
    }

    /// Open a first-contact connection to `address` and wait for the person
    /// on that computer to approve it. Only the computer that the person here
    /// agreed to is asked, and only that one is trusted afterwards.
    async fn request_outgoing(&self, address: String, device_id: &str, app: AppHandle) -> Result<(), String> {
        let socket = self.validate_address(&address)?;
        let (stream, noise, remote_key) = introduce(&self.private_key, socket).await?;
        if device_id_of(&remote_key) != device_id {
            return Err("Another computer answered at this address. Check the address, then send the request again.".into());
        }
        self.finish_connection(
            stream,
            noise,
            ConnectionContext {
                remote_key,
                pairing: true,
                address: Some(socket.to_string()),
                initiator: true,
            },
            app,
        )
        .await
    }

    /// Show the request to the user and wait for their answer. Resolves to
    /// `Ok(false)` on decline; errors when the request times out or the
    /// requesting computer goes away first.
    async fn await_approval<R>(
        &self,
        info: PairRequestInfo,
        reader: &mut R,
        noise: &Arc<tokio::sync::Mutex<snow::TransportState>>,
        app: &AppHandle,
    ) -> Result<bool, String>
    where
        R: tokio::io::AsyncRead + Unpin,
    {
        let (decide, decision) = oneshot::channel();
        {
            let mut approvals = self.approvals.lock().unwrap();
            if !may_ask(approvals.values().map(|(waiting, _)| waiting), &info) {
                return Err(format!("Ignored a connection request from {}: too many are waiting", info.address));
            }
            approvals.insert(info.request_id.clone(), (info.clone(), decide));
        }
        self.emit_state(app);
        let _ = app.emit("lan-pair-request", &info);
        // The prompt is modal; make sure a minimized or backgrounded window
        // is noticed without stealing focus from whatever the user is doing.
        if let Some(window) = app.get_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
        }
        let result = tokio::select! {
            answer = tokio::time::timeout(APPROVAL_TIMEOUT, decision) => match answer {
                Ok(Ok(accepted)) => Ok(accepted),
                Ok(Err(_)) => Ok(false),
                Err(_) => Err(format!("The connection request from {} expired", info.name)),
            },
            // The requester sends nothing while it waits, so any read result
            // here means it hung up or misbehaved.
            _ = read_wire(reader, noise) => Err(format!("{} cancelled its connection request", info.name)),
        };
        self.approvals.lock().unwrap().remove(&info.request_id);
        self.emit_state(app);
        result
    }

    async fn finish_connection(
        &self,
        stream: TcpStream,
        noise: snow::TransportState,
        context: ConnectionContext,
        app: AppHandle,
    ) -> Result<(), String> {
        let ConnectionContext {
            remote_key,
            pairing,
            address,
            initiator,
        } = context;
        let noise = Arc::new(tokio::sync::Mutex::new(noise));
        let (mut reader, mut writer) = stream.into_split();
        let derived_id = device_id_of(&remote_key);
        let encoded_key = BASE64.encode(&remote_key);
        if !pairing && !trusted(&self.config.lock().unwrap().peers, &derived_id, &encoded_key) {
            if initiator { return Err("This computer is not paired".into()); }
            return turn_away(&mut reader, &mut writer, &noise).await;
        }
        let hello = WireMessage::Hello {
            node: self.node_info(),
        };
        write_wire(&mut writer, &noise, &hello).await?;
        let peer_node = match read_hello(&mut reader, &noise).await {
            Ok(node) => node,
            // It only looked who is here (`identify`).
            Err(_) if pairing && !initiator => return Ok(()),
            Err(error) => {
                if error == NOT_PAIRED { self.pause_calls(&derived_id, REFUSED_PAUSE); }
                return Err(error);
            }
        };
        if derived_id != peer_node.device_id || derived_id == self.device_id {
            return Err("Peer identity does not match its encrypted key".into());
        }

        if pairing {
            let peer_addr =
                address.unwrap_or_else(|| format!("127.0.0.1:{}", peer_node.listen_port));
            let ip = peer_addr.split(':').next().unwrap_or("");
            let peer_addr = format!("{ip}:{}", peer_node.listen_port);
            if initiator {
                // Give the person on the other computer time to click Approve.
                let decision = tokio::time::timeout(
                    APPROVAL_TIMEOUT + Duration::from_secs(10),
                    read_wire(&mut reader, &noise),
                )
                .await
                .map_err(|_| {
                    format!("{} did not answer the connection request", peer_node.name)
                })??;
                match decision {
                    WireMessage::PairDecision { accepted: true, .. } => {}
                    WireMessage::PairDecision {
                        accepted: false,
                        reason,
                    } => {
                        return Err(reason.unwrap_or_else(|| {
                            format!("{} declined the connection", peer_node.name)
                        }));
                    }
                    _ => return Err("The other computer skipped the approval step".into()),
                }
            } else {
                let already_paired = trusted(&self.config.lock().unwrap().peers, &derived_id, &encoded_key);
                if !already_paired {
                    let info = PairRequestInfo {
                        request_id: uuid::Uuid::new_v4().to_string(),
                        device_id: derived_id.clone(),
                        name: peer_node.name.clone(),
                        address: ip.to_string(),
                        fingerprint: fingerprint(&remote_key),
                        received_at: now_secs(),
                    };
                    if !self.await_approval(info, &mut reader, &noise, &app).await? {
                        let reason = format!(
                            "{} declined the connection",
                            self.config.lock().unwrap().name
                        );
                        let _ = write_wire(
                            &mut writer,
                            &noise,
                            &WireMessage::PairDecision {
                                accepted: false,
                                reason: Some(reason),
                            },
                        )
                        .await;
                        return Ok(());
                    }
                }
                write_wire(
                    &mut writer,
                    &noise,
                    &WireMessage::PairDecision {
                        accepted: true,
                        reason: None,
                    },
                )
                .await?;
            }
            self.upsert_peer(PeerRecord {
                device_id: derived_id.clone(),
                name: peer_node.name.clone(),
                public_key: encoded_key,
                address: peer_addr,
                paired_at: now_secs(),
                auto_connect: true,
            })?;
        } else {
            // It proved who it is, so this is where it can be reached now.
            let from = address.as_deref().filter(|_| !initiator).and_then(|a| a.split(':').next());
            let address = from.map(|ip| format!("{ip}:{}", peer_node.listen_port));
            let mut cfg = self.config.lock().unwrap();
            if refresh_record(&mut cfg.peers, &derived_id, &peer_node.name, address.as_deref()) { self.save_config(&cfg)?; }
        }
        self.call_again.lock().unwrap().remove(&derived_id);

        let (tx, mut rx) = mpsc::unbounded_channel();
        let (cancel, mut writer_cancel) = tokio::sync::watch::channel(false);
        let last_seen = Arc::new(AtomicU64::new(now_secs()));
        let connection_id = uuid::Uuid::new_v4().to_string();
        {
            let mut conns = self.connections.lock().unwrap();
            if let Some(existing) = conns.get(&derived_id) {
                let quiet = now_secs().saturating_sub(existing.last_seen.load(Ordering::Relaxed));
                if !replaces(&self.device_id, &derived_id, initiator, quiet) { return Ok(()); }
                let _ = existing.cancel.send(true);
            }
            conns.insert(
                derived_id.clone(),
                Connection {
                    id: connection_id.clone(),
                    tx: tx.clone(),
                    cancel: cancel.clone(),
                    last_seen: last_seen.clone(),
                },
            );
        }
        // Capabilities must be learned again on every connection; a paired
        // computer may have been downgraded since its last registry arrived.
        self.remote_panels.lock().unwrap().remove(&derived_id);
        self.emit_state(&app);

        let _ = tx.send(local_registry(&app));

        let writer_noise = noise.clone();
        let writer_task = tauri::async_runtime::spawn(async move {
            loop {
                tokio::select! {
                    _ = writer_cancel.changed() => break,
                    message = rx.recv() => match message {
                        Some(message) if write_wire(&mut writer, &writer_noise, &message).await.is_ok() => {},
                        _ => break,
                    }
                }
            }
        });

        let manager = self.clone_refs();
        let peer_id = derived_id.clone();
        let peer_name = peer_node.name.clone();
        let mut reader_cancel = cancel.subscribe();
        tauri::async_runtime::spawn(async move {
            let mut deliveries = InOrder::default();
            let mut heard = false;
            loop {
                tokio::select! {
                    _ = reader_cancel.changed() => break,
                    message = read_wire(&mut reader, &noise) => match message {
                        Ok(message) => {
                            heard = true;
                            last_seen.store(now_secs(), Ordering::Relaxed);
                            manager.handle_wire(&peer_id, message, &tx, &mut deliveries, &app);
                        }
                        Err(_) => break,
                    }
                }
            }
            writer_task.abort();
            // Nobody will answer these any more.
            manager.pending.lock().unwrap().retain(|_, (connection, _)| *connection != connection_id);
            let removed = {
                let mut conns = manager.connections.lock().unwrap();
                if conns.get(&peer_id).is_some_and(|c| c.id == connection_id) {
                    conns.remove(&peer_id);
                    true
                } else {
                    false
                }
            };
            if removed {
                if initiator && !heard { manager.pause_calls(&peer_id, DROPPED_PAUSE); }
                app.state::<crate::panelbus::PanelBus>().set_remote_peer(
                    &peer_id,
                    &peer_name,
                    &[],
                    false,
                );
                manager.emit_state(&app);
            }
        });
        Ok(())
    }

    /// Never waits: whatever takes time runs beside the connection.
    fn handle_wire(
        &self,
        peer_id: &str,
        message: WireMessage,
        tx: &mpsc::UnboundedSender<WireMessage>,
        deliveries: &mut InOrder,
        app: &AppHandle,
    ) {
        match message {
            WireMessage::Registry { panels, folders } => {
                let name = self.peer_name(peer_id);
                app.state::<crate::panelbus::PanelBus>()
                    .set_remote_peer(peer_id, &name, &panels, true);
                self.remote_panels.lock().unwrap()
                    .insert(peer_id.to_string(), RemoteRegistry { panels, folders: SharedFolders::checked(folders) });
                self.emit_state(app);
            }
            WireMessage::SendRequest {
                request_id,
                target_panel_id,
                sender_panel_id,
                sender_panel_name,
                sender_device_name,
                message,
                hop,
            } => {
                let (text, inbound_hop) = inbound_message(
                    &sender_panel_id, &sender_panel_name, &sender_device_name, &message, hop,
                );
                let bus = app.state::<crate::panelbus::PanelBus>();
                if bus.with_registry(|panels| panels.get(&target_panel_id).is_none()) {
                    let _ = tx.send(WireMessage::SendResult { request_id, result: None, error: Some("Target panel is no longer open".into()) });
                    return;
                }
                bus.record_inbound_hop(&target_panel_id, inbound_hop);
                let (app, tx, panel) = (app.clone(), tx.clone(), target_panel_id.clone());
                let sender = crate::panelbus::tools::Sender::Remote { device: peer_id.into(), panel: sender_panel_id.clone() };
                deliveries.run(&target_panel_id, async move {
                    let (result, error) = match crate::panelbus::tools::deliver_inbound(&app, &panel, &text, sender).await {
                        Ok(value) => (Some(value), None),
                        Err(error) => (None, Some(error)),
                    };
                    let _ = tx.send(WireMessage::SendResult { request_id, result, error });
                });
            }
            WireMessage::TerminalInputRequest { request_id, target_panel_id, input_session, data } => {
                // Synchronous delivery preserves wire order. It never spawns,
                // resizes or forwards input to another computer.
                let active = self.connections.lock().unwrap().get(peer_id)
                    .is_some_and(|connection| connection.tx.same_channel(tx) && !*connection.cancel.borrow());
                let result = if active {
                    terminal::write_local(app, &target_panel_id, &input_session, &data)
                } else { Err("This LAN connection is no longer active".into()) };
                let (result, error) = match result {
                    Ok(value) => (Some(value), None),
                    Err(error) => (None, Some(error)),
                };
                let _ = tx.send(WireMessage::SendResult { request_id, result, error });
            }
            WireMessage::ReadRequest {
                request_id,
                target_panel_id,
                limit,
                terminal,
                mut terminal_options,
            } => {
                let connection = self.connections.lock().unwrap().get(peer_id).cloned()
                    .filter(|c| c.tx.same_channel(tx) && !*c.cancel.borrow());
                let options_valid = terminal_options.as_ref().map(|o| o.validate()).unwrap_or(Ok(()));
                if connection.is_none() || options_valid.is_err() {
                    let _ = tx.send(WireMessage::ReadResult { request_id, result: None,
                        error: Some(options_valid.err().unwrap_or_else(|| "LAN connection is no longer active".into())) });
                    return;
                }
                if let Some(viewport) = terminal_options.as_mut().and_then(|o| o.viewport.as_mut()) {
                    viewport.control_id = format!("{}:{}", connection.as_ref().unwrap().id, viewport.control_id);
                }
                // Do not block this connection's reader while the host UI is
                // producing a snapshot; both PCs may be viewing each other.
                let app = app.clone();
                let tx = tx.clone();
                tauri::async_runtime::spawn(async move {
                    let result = if terminal {
                        terminal::read_local(&app, &target_panel_id, terminal_options).await
                    } else {
                        crate::panelbus::tools::read_local(&app, &target_panel_id, limit)
                            .await
                            .and_then(bound_transcript)
                    };
                    let reply = match result {
                        Ok(v) => WireMessage::ReadResult {
                            request_id,
                            result: Some(v),
                            error: None,
                        },
                        Err(e) => WireMessage::ReadResult {
                            request_id,
                            result: None,
                            error: Some(e),
                        },
                    };
                    let _ = tx.send(reply);
                });
            }
            WireMessage::SendResult {
                request_id,
                result,
                error,
            }
            | WireMessage::ReadResult {
                request_id,
                result,
                error,
            } => {
                if let Some((_, waiter)) = self.pending.lock().unwrap().remove(&request_id) {
                    let _ =
                        waiter.send(error.map_or_else(|| Ok(result.unwrap_or(Value::Null)), Err));
                }
            }
            WireMessage::Ping { nonce } => {
                let _ = tx.send(WireMessage::Pong { nonce });
            }
            WireMessage::Hello { node } => {
                if node.device_id == peer_id {
                    let panels = self
                        .remote_panels
                        .lock()
                        .unwrap()
                        .get(peer_id)
                        .map(|r| r.panels.clone())
                        .unwrap_or_default();
                    {
                        let mut cfg = self.config.lock().unwrap();
                        if refresh_record(&mut cfg.peers, peer_id, &node.name, None) { let _ = self.save_config(&cfg); }
                    }
                    app.state::<crate::panelbus::PanelBus>()
                        .set_remote_peer(peer_id, &node.name, &panels, true);
                    self.emit_state(app);
                }
            }
            WireMessage::Pong { .. } | WireMessage::PairDecision { .. } => {}
        }
    }

    fn upsert_peer(&self, peer: PeerRecord) -> Result<(), String> {
        let mut cfg = self.config.lock().unwrap();
        cfg.peers.retain(|p| p.device_id != peer.device_id);
        cfg.peers.push(peer);
        self.save_config(&cfg)
    }

    fn peer_name(&self, id: &str) -> String {
        self.config
            .lock()
            .unwrap()
            .peers
            .iter()
            .find(|p| p.device_id == id)
            .map(|p| p.name.clone())
            .unwrap_or_else(|| "Remote computer".into())
    }

    pub fn broadcast_registry(&self, app: &AppHandle) {
        let connections = self.connections.lock().unwrap();
        if connections.is_empty() { return; }
        let registry = local_registry(app);
        for conn in connections.values() { let _ = conn.tx.send(registry.clone()); }
    }

    fn broadcast_hello(&self) {
        let hello = WireMessage::Hello {
            node: self.node_info(),
        };
        for conn in self.connections.lock().unwrap().values() {
            let _ = conn.tx.send(hello.clone());
        }
    }

    pub async fn send_remote(
        &self,
        device_id: &str,
        target_panel_id: &str,
        sender: &crate::panelbus::registry::PanelInfo,
        message: &str,
        hop: u32,
    ) -> Result<Value, String> {
        if message.len() > MAX_MESSAGE_BYTES {
            return Err("Panel message exceeds 64 KiB".into());
        }
        let request_id = uuid::Uuid::new_v4().to_string();
        let connection = self.connections.lock().unwrap().get(device_id).cloned()
            .ok_or("Remote computer is offline")?;
        let (wait_tx, wait_rx) = oneshot::channel();
        self.pending
            .lock()
            .unwrap()
            .insert(request_id.clone(), (connection.id, wait_tx));
        if connection.tx
            .send(WireMessage::SendRequest {
                request_id: request_id.clone(),
                target_panel_id: target_panel_id.into(),
                sender_panel_id: sender.id.clone(),
                sender_panel_name: sender.name.clone(),
                sender_device_name: self.config.lock().unwrap().name.clone(),
                message: message.into(),
                hop,
            })
            .is_err()
        {
            self.pending.lock().unwrap().remove(&request_id);
            return Err("Remote computer disconnected".into());
        }
        // In both cases the message may be in the panel already.
        const UNSURE: &str = "The message may have arrived: look with read_panel before sending it again.";
        match tokio::time::timeout(DELIVERY_TIMEOUT, wait_rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(format!("The connection was lost before the other computer confirmed. {UNSURE}")),
            Err(_) => {
                self.pending.lock().unwrap().remove(&request_id);
                Err(format!("The other computer did not confirm in {} seconds. {UNSURE}", DELIVERY_TIMEOUT.as_secs()))
            }
        }
    }

    pub async fn read_remote(
        &self,
        device_id: &str,
        target_panel_id: &str,
        limit: usize,
    ) -> Result<Value, String> {
        self.read_remote_view(device_id, target_panel_id, limit, false, None, None)
            .await
    }

    async fn terminal_input(
        &self, device_id: &str, panel_id: &str, connection_id: &str, input_session: &str, data: &str,
    ) -> Result<Value, String> {
        terminal::validate_input(data)?;
        let connection = self.connections.lock().unwrap().get(device_id).cloned()
            .ok_or("Remote computer is offline")?;
        if connection.id != connection_id {
            return Err("The connection changed. Refresh the terminal before typing again.".into());
        }
        let supported = self.remote_panels.lock().unwrap().get(device_id)
            .is_some_and(|r| r.panels.iter().any(|p| p.id == panel_id && p.kind == "terminal" && p.terminal_input));
        if !supported {
            return Err("Update TesaWorks on the host computer to enable direct terminal input.".into());
        }
        let request_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(request_id.clone(), (connection.id.clone(), tx));
        let result = async {
            connection.tx.send(WireMessage::TerminalInputRequest {
                request_id: request_id.clone(), target_panel_id: panel_id.into(),
                input_session: input_session.into(), data: data.into(),
            }).map_err(|_| "Remote computer disconnected".to_string())?;
            tokio::time::timeout(Duration::from_secs(5), rx).await
                .map_err(|_| "Terminal input acknowledgement timed out; do not resend automatically".to_string())?
                .map_err(|_| "Remote input channel closed".to_string())?
        }.await;
        self.pending.lock().unwrap().remove(&request_id);
        result
    }

    async fn read_remote_view(
        &self,
        device_id: &str,
        target_panel_id: &str,
        limit: usize,
        terminal: bool,
        terminal_options: Option<terminal::TerminalReadOptions>,
        connection_id: Option<&str>,
    ) -> Result<Value, String> {
        let request_id = uuid::Uuid::new_v4().to_string();
        let connection = self
            .connections
            .lock()
            .unwrap()
            .get(device_id)
            .cloned()
            .ok_or("Remote computer is offline")?;
        if let Some(options) = &terminal_options {
            options.validate()?;
            if options.viewport.is_some() && connection_id != Some(connection.id.as_str()) {
                return Err("Connection changed. Read the terminal stream again before resizing.".into());
            }
            let supported = self.remote_panels.lock().unwrap().get(device_id)
                .is_some_and(|r| r.panels.iter().any(|p| p.id == target_panel_id && p.kind == "terminal" && p.terminal_stream));
            if !supported { return Err("Update TesaWorks on the host computer to enable shared terminal streaming.".into()); }
        }
        let (wait_tx, wait_rx) = oneshot::channel();
        self.pending
            .lock()
            .unwrap()
            .insert(request_id.clone(), (connection.id.clone(), wait_tx));
        if connection.tx
            .send(WireMessage::ReadRequest {
                request_id: request_id.clone(),
                target_panel_id: target_panel_id.into(),
                limit: limit.clamp(1, 100),
                terminal,
                terminal_options,
            })
            .is_err()
        {
            self.pending.lock().unwrap().remove(&request_id);
            return Err("Remote computer disconnected".into());
        }
        match tokio::time::timeout(Duration::from_secs(15), wait_rx).await {
            Ok(Ok(result)) => result.map(|mut value| {
                if terminal && value.is_object() {
                    value["connectionId"] = Value::String(connection.id.clone());
                }
                value
            }),
            Ok(Err(_)) => Err("Remote transcript channel closed".into()),
            Err(_) => {
                self.pending.lock().unwrap().remove(&request_id);
                Err("Remote transcript request timed out".into())
            }
        }
    }

    fn clone_refs(&self) -> Self {
        Self {
            private_key: self.private_key.clone(),
            public_key: self.public_key.clone(),
            device_id: self.device_id.clone(),
            config: self.config.clone(),
            config_file: self.config_file.clone(),
            listen_on: self.listen_on,
            approvals: self.approvals.clone(),
            connections: self.connections.clone(),
            remote_panels: self.remote_panels.clone(),
            call_again: self.call_again.clone(),
            calling: self.calling.clone(),
            pending: self.pending.clone(),
            listener: self.listener.clone(),
            status_revision: self.status_revision.clone(),
            reconnect_supervisor_running: self.reconnect_supervisor_running.clone(),
        }
    }
}

async fn write_wire<W: tokio::io::AsyncWrite + Unpin>(
    writer: &mut W,
    noise: &Arc<tokio::sync::Mutex<snow::TransportState>>,
    message: &WireMessage,
) -> Result<(), String> {
    let bytes = serde_json::to_vec(message).map_err(|e| format!("Serialize LAN message: {e}"))?;
    let packets = { transport::encrypt_message(&mut *noise.lock().await, &bytes)? };
    transport::write_encrypted_packets(writer, &packets).await
}

/// An encrypted first-contact connection, and the key of whoever answered.
async fn introduce(private_key: &[u8], socket: SocketAddr) -> Result<(TcpStream, snow::TransportState, Vec<u8>), String> {
    let hint = "Is TesaWorks running there with Share on local network enabled?";
    let mut stream = tokio::time::timeout(Duration::from_secs(5), network::connect(socket))
        .await
        .map_err(|_| format!("{} did not answer. {hint}", socket.ip()))?
        .map_err(|e| format!("Could not reach {}: {e}. {hint}", socket.ip()))?;
    stream.write_all(MAGIC).await.map_err(|e| e.to_string())?;
    stream
        .write_u8(MODE_INTRODUCE)
        .await
        .map_err(|e| e.to_string())?;
    let state = transport::introduce_state(true, private_key)?;
    let (noise, remote_key) = tokio::time::timeout(
        Duration::from_secs(10),
        transport::run_handshake(&mut stream, state, true),
    )
    .await
    .map_err(|_| "The other computer did not complete the encrypted handshake".to_string())??;
    Ok((stream, noise, remote_key))
}

/// What the computer at this address says about itself, checked against its key.
async fn who_answers(private_key: &[u8], socket: SocketAddr) -> Result<(NodeInfo, Vec<u8>), String> {
    let (mut stream, noise, remote_key) = introduce(private_key, socket).await?;
    let node = read_hello(&mut stream, &Arc::new(tokio::sync::Mutex::new(noise))).await?;
    if device_id_of(&remote_key) != node.device_id { return Err("Peer identity does not match its encrypted key".into()); }
    Ok((node, remote_key))
}

fn device_id_of(public_key: &[u8]) -> String {
    Sha256::digest(public_key)[..16].iter().map(|b| format!("{b:02x}")).collect()
}

/// May this computer come back without asking? Not after Disconnect: then the
/// person here has to agree again.
fn trusted(peers: &[PeerRecord], device_id: &str, public_key: &str) -> bool {
    peers.iter().any(|p| p.device_id == device_id && p.public_key == public_key && p.auto_connect)
}

/// Keep the name and the address of a paired computer up to date.
fn refresh_record(peers: &mut [PeerRecord], device_id: &str, name: &str, address: Option<&str>) -> bool {
    let Some(peer) = peers.iter_mut().find(|p| p.device_id == device_id) else { return false };
    let address = address.unwrap_or(&peer.address).to_owned();
    if peer.name == name && peer.address == address { return false; }
    (peer.name, peer.address) = (name.to_owned(), address);
    true
}

/// Both computers can call at the same moment. Each then keeps the call of the
/// lower id, so they agree. A connection without a sign of life is never kept.
fn replaces(own_id: &str, peer_id: &str, initiator: bool, quiet_secs: u64) -> bool {
    initiator == (own_id < peer_id) || quiet_secs > HEARTBEAT.as_secs() + 1
}

/// Tell a computer that is not paired (any more), instead of our name.
async fn turn_away<R, W>(reader: &mut R, writer: &mut W, noise: &Arc<tokio::sync::Mutex<snow::TransportState>>) -> Result<(), String>
where R: tokio::io::AsyncRead + Unpin, W: tokio::io::AsyncWrite + Unpin {
    // With something unread, closing the connection would throw the answer away.
    read_hello(reader, noise).await?;
    write_wire(writer, noise, &WireMessage::PairDecision { accepted: false, reason: Some(NOT_PAIRED.into()) }).await
}

fn known_as(peers: &[PeerRecord], device_id: &str, ip: &str) -> &'static str {
    if peers.iter().any(|p| p.device_id == device_id) { return "paired"; }
    if peers.iter().any(|p| p.address.split(':').next() == Some(ip)) { "changed" } else { "new" }
}

fn may_ask<'a>(waiting: impl Iterator<Item = &'a PairRequestInfo>, new: &PairRequestInfo) -> bool {
    let mut count = 0;
    for request in waiting {
        if request.address == new.address || request.device_id == new.device_id { return false; }
        count += 1;
    }
    count < MAX_APPROVALS
}

async fn read_hello<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut R,
    noise: &Arc<tokio::sync::Mutex<snow::TransportState>>,
) -> Result<NodeInfo, String> {
    let message = tokio::time::timeout(Duration::from_secs(10), read_wire(reader, noise))
        .await.map_err(|_| "The other computer did not identify itself in time".to_string())??;
    let node = match message {
        WireMessage::Hello { node } => node,
        WireMessage::PairDecision { accepted: false, .. } => return Err(NOT_PAIRED.into()),
        _ => return Err("Peer did not identify itself".into()),
    };
    if node.protocol_version != PROTOCOL_VERSION {
        return Err(format!("Incompatible TesaWorks LAN protocol {}", node.protocol_version));
    }
    Ok(node)
}

async fn read_wire<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut R,
    noise: &Arc<tokio::sync::Mutex<snow::TransportState>>,
) -> Result<WireMessage, String> {
    let packets = transport::read_encrypted_packets(reader).await?;
    let bytes = { transport::decrypt_message(&mut *noise.lock().await, &packets)? };
    serde_json::from_slice(&bytes).map_err(|e| format!("Invalid LAN message: {e}"))
}

fn local_registry(app: &AppHandle) -> WireMessage {
    WireMessage::Registry { panels: local_panel_snapshot(app), folders: app.state::<crate::panelbus::PanelBus>().folders() }
}

fn local_panel_snapshot(app: &AppHandle) -> Vec<RemotePanelInfo> {
    app.state::<crate::panelbus::PanelBus>()
        .local_panels()
        .into_iter()
        .map(|p| RemotePanelInfo {
            terminal_input: p.kind == "terminal",
            terminal_stream: p.kind == "terminal",
            reachable: p.reachable(),
            id: p.id,
            name: p.name,
            cwd: p.cwd,
            kind: p.kind,
            provider: p.provider.unwrap_or_else(|| "claude".into()),
            status: p.status,
            busy: p.busy,
            awaiting_user: p.awaiting_user,
            model: p.model,
        })
        .collect()
}

fn inbound_message(sender_id: &str, sender_name: &str, device_name: &str, message: &str, hop: u32) -> (String, u32) {
    if sender_id == crate::panelbus::registry::UI_SENDER_ID {
        // Preserve the human's exact message, including whitespace. Names
        // alone must not turn an agent message into unattributed user input.
        (message.into(), 0)
    } else {
        (format!("[panel-message from \"{sender_name}\" on \"{device_name}\" · hop {hop}]\n{message}"), hop)
    }
}

fn load_config(path: &Path) -> PersistedConfig {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_config(path: &Path, config: &PersistedConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(
        path,
        serde_json::to_vec_pretty(config).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())
}

fn load_or_create_identity() -> Result<(Vec<u8>, Vec<u8>), String> {
    let entry = Entry::new(
        &crate::app_paths::keyring_service("tessera-lan"),
        "noise-identity",
    )
    .map_err(|e| format!("LAN keyring: {e}"))?;
    match entry.get_password() {
        Ok(encoded) => {
            // Snow intentionally keeps key derivation behind its resolver, so
            // persist the generated private/public pair together.
            let mut parts = encoded.splitn(2, '.');
            let private = BASE64
                .decode(parts.next().unwrap_or_default())
                .unwrap_or_default();
            let public = BASE64
                .decode(parts.next().unwrap_or_default())
                .unwrap_or_default();
            if private.len() != 32 || public.len() != 32 {
                return Err("Stored LAN identity has invalid length".into());
            }
            Ok((private, public))
        }
        Err(keyring::Error::NoEntry) => {
            let (private, public) = transport::generate_keypair()?;
            let encoded = format!("{}.{}", BASE64.encode(&private), BASE64.encode(&public));
            entry
                .set_password(&encoded)
                .map_err(|e| format!("Store LAN identity: {e}"))?;
            Ok((private, public))
        }
        Err(e) => Err(format!("Read LAN identity: {e}")),
    }
}

/// Short human-comparable digest of a device's public key, shown in the
/// approval dialog so the two people can confirm they are talking to each other.
fn fingerprint(public_key: &[u8]) -> String {
    let digest = Sha256::digest(public_key);
    digest[..8]
        .chunks(2)
        .map(|pair| format!("{:02X}{:02X}", pair[0], pair[1]))
        .collect::<Vec<_>>()
        .join("-")
}

fn private_interfaces() -> Vec<(Ipv4Addr, Ipv4Addr)> {
    if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|i| match i.addr {
            if_addrs::IfAddr::V4(v4) if v4.ip.is_private() && !v4.ip.is_loopback() => {
                Some((v4.ip, v4.netmask))
            }
            _ => None,
        })
        .collect()
}

fn is_same_private_subnet(peer: IpAddr) -> bool {
    let IpAddr::V4(peer) = peer else {
        return false;
    };
    if !peer.is_private() || peer.is_loopback() {
        return false;
    }
    private_interfaces().iter().any(|(local, mask)| {
        (u32::from(*local) & u32::from(*mask)) == (u32::from(peer) & u32::from(*mask))
    })
}

fn parse_address(address: &str) -> Result<SocketAddr, String> {
    let trimmed = address.trim();
    match trimmed.parse::<Ipv4Addr>() {
        Ok(ip) => Ok(SocketAddr::new(IpAddr::V4(ip), DEFAULT_PORT)),
        Err(_) => trimmed
            .parse()
            .map_err(|_| "Enter the other computer's IPv4 LAN address, for example 192.168.1.20".to_string()),
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn bound_transcript(mut value: Value) -> Result<Value, String> {
    const SAFE_WIRE_BYTES: usize = 900 * 1024;
    while serde_json::to_vec(&value).map_err(|e| e.to_string())?.len() > SAFE_WIRE_BYTES {
        let Some(messages) = value.get_mut("messages").and_then(Value::as_array_mut) else {
            return Err("Remote transcript exceeds the encrypted frame limit".into());
        };
        if messages.is_empty() {
            return Err("A remote transcript message exceeds the encrypted frame limit".into());
        }
        messages.remove(0);
    }
    Ok(value)
}

#[tauri::command]
pub async fn lan_status(state: tauri::State<'_, LanManager>) -> Result<LanStatus, String> {
    Ok(state.status())
}

#[tauri::command]
pub async fn lan_set_sharing(
    enabled: bool,
    app: AppHandle,
    state: tauri::State<'_, LanManager>,
) -> Result<LanStatus, String> {
    {
        let mut cfg = state.config.lock().unwrap();
        cfg.sharing = enabled;
        state.save_config(&cfg)?;
    }
    if enabled {
        state.start_listener(app.clone());
        state.connect_all(app.clone());
    } else {
        state.stop_listener();
        for peer in state.config.lock().unwrap().peers.clone() {
            app.state::<crate::panelbus::PanelBus>().set_remote_peer(
                &peer.device_id,
                &peer.name,
                &[],
                false,
            );
        }
    }
    state.emit_state(&app);
    Ok(state.status())
}

#[tauri::command]
pub async fn lan_set_name(
    name: String,
    app: AppHandle,
    state: tauri::State<'_, LanManager>,
) -> Result<LanStatus, String> {
    let name = name.trim();
    if name.is_empty() || name.len() > 64 {
        return Err("Computer name must be 1–64 characters".into());
    }
    {
        let mut cfg = state.config.lock().unwrap();
        cfg.name = name.into();
        state.save_config(&cfg)?;
    }
    state.broadcast_hello();
    state.emit_state(&app);
    Ok(state.status())
}

/// Look who answers at `address`, before a connection request is sent.
#[tauri::command]
pub async fn lan_identify(address: String, state: tauri::State<'_, LanManager>) -> Result<LanIdentity, String> {
    state.identify(&address).await
}

/// Ask the computer at `address` to connect. Resolves once its user approves
/// (the peer is then paired and online) or fails with the decline reason.
/// `device_id` is the computer that the person here agreed to.
#[tauri::command]
pub async fn lan_request_pair(
    address: String,
    device_id: String,
    app: AppHandle,
    state: tauri::State<'_, LanManager>,
) -> Result<LanStatus, String> {
    let socket = state.validate_address(&address)?;
    // Retry a failed listener even if sharing was already enabled or this
    // peer was paired earlier. Outgoing success alone says nothing about it.
    {
        let mut cfg = state.config.lock().unwrap();
        cfg.sharing = true;
        // It may have a new address, or have been disconnected here.
        if let Some(peer) = cfg.peers.iter_mut().find(|p| p.device_id == device_id) {
            peer.address = socket.to_string();
            peer.auto_connect = true;
        }
        state.save_config(&cfg)?;
    }
    state.start_listener(app.clone());
    state.connect_all(app.clone());
    let existing = state
        .config
        .lock()
        .unwrap()
        .peers
        .iter()
        .find(|p| p.device_id == device_id)
        .cloned();
    if let Some(existing) = existing {
        // Already paired with that computer: a plain reconnect needs no approval.
        if state
            .connections
            .lock()
            .unwrap()
            .contains_key(&existing.device_id)
        {
            return Ok(state.status());
        }
        if state.reconnect(&existing.device_id, app.clone()).await.is_ok() {
            state.emit_state(&app);
            return Ok(state.status());
        }
    }
    state.request_outgoing(address, &device_id, app.clone()).await?;
    state.emit_state(&app);
    Ok(state.status())
}

/// Answer a connection request shown by `lan-pair-request` / `pendingRequests`.
#[tauri::command]
pub async fn lan_respond_pair_request(
    request_id: String,
    accept: bool,
    app: AppHandle,
    state: tauri::State<'_, LanManager>,
) -> Result<LanStatus, String> {
    let entry = state.approvals.lock().unwrap().remove(&request_id);
    match entry {
        Some((_, decide)) => {
            let _ = decide.send(accept);
        }
        None => return Err("That connection request is no longer waiting".into()),
    }
    state.emit_state(&app);
    Ok(state.status())
}

#[tauri::command]
pub async fn lan_connect(
    device_id: String,
    app: AppHandle,
    state: tauri::State<'_, LanManager>,
) -> Result<LanStatus, String> {
    {
        let mut cfg = state.config.lock().unwrap();
        if let Some(peer) = cfg.peers.iter_mut().find(|p| p.device_id == device_id) {
            peer.auto_connect = true;
        }
        cfg.sharing = true;
        state.save_config(&cfg)?;
    }
    state.start_listener(app.clone());
    state.connect_all(app.clone());
    match state.reconnect(&device_id, app.clone()).await {
        // Forgotten or disconnected over there. Only the person there can undo that.
        Err(error) if error == NOT_PAIRED => {
            let address = state.config.lock().unwrap().peers.iter().find(|p| p.device_id == device_id).map(|p| p.address.clone());
            state.request_outgoing(address.ok_or("Paired computer not found")?, &device_id, app.clone()).await?;
        }
        result => result?,
    }
    state.emit_state(&app);
    Ok(state.status())
}

#[tauri::command]
pub async fn lan_disconnect(
    device_id: String,
    app: AppHandle,
    state: tauri::State<'_, LanManager>,
) -> Result<LanStatus, String> {
    {
        let mut cfg = state.config.lock().unwrap();
        if let Some(peer) = cfg.peers.iter_mut().find(|p| p.device_id == device_id) {
            peer.auto_connect = false;
        }
        state.save_config(&cfg)?;
    }
    if let Some(connection) = state.connections.lock().unwrap().remove(&device_id) {
        let _ = connection.cancel.send(true);
    }
    app.state::<crate::panelbus::PanelBus>().set_remote_peer(
        &device_id,
        &state.peer_name(&device_id),
        &[],
        false,
    );
    state.emit_state(&app);
    Ok(state.status())
}

#[tauri::command]
pub async fn lan_forget(
    device_id: String,
    app: AppHandle,
    state: tauri::State<'_, LanManager>,
) -> Result<LanStatus, String> {
    if let Some(connection) = state.connections.lock().unwrap().remove(&device_id) {
        let _ = connection.cancel.send(true);
    }
    state.remote_panels.lock().unwrap().remove(&device_id);
    {
        let mut cfg = state.config.lock().unwrap();
        cfg.peers.retain(|p| p.device_id != device_id);
        state.save_config(&cfg)?;
    }
    app.state::<crate::panelbus::PanelBus>()
        .remove_remote_peer(&device_id);
    let _ = app.emit("lan-peer-forgotten", &device_id);
    state.emit_state(&app);
    Ok(state.status())
}

#[tauri::command]
pub async fn lan_send_panel(
    device_id: String,
    panel_id: String,
    message: String,
    app: AppHandle,
    state: tauri::State<'_, LanManager>,
) -> Result<Value, String> {
    let sender = crate::panelbus::registry::PanelInfo::ui_sender();
    let result = state
        .send_remote(&device_id, &panel_id, &sender, &message, 1)
        .await?;
    let _ = app.emit("lan-state", state.status());
    Ok(result)
}

#[tauri::command]
pub async fn lan_read_panel(
    device_id: String,
    panel_id: String,
    limit: usize,
    state: tauri::State<'_, LanManager>,
) -> Result<Value, String> {
    state.read_remote(&device_id, &panel_id, limit).await
}

#[tauri::command]
pub async fn lan_read_terminal(
    device_id: String,
    panel_id: String,
    options: Option<terminal::TerminalReadOptions>,
    connection_id: Option<String>,
    state: tauri::State<'_, LanManager>,
) -> Result<Value, String> {
    state.read_remote_view(&device_id, &panel_id, 1, true, options, connection_id.as_deref()).await
}

#[tauri::command]
pub async fn lan_terminal_input(
    device_id: String,
    panel_id: String,
    connection_id: String,
    input_session: String,
    data: String,
    state: tauri::State<'_, LanManager>,
) -> Result<Value, String> {
    state.terminal_input(&device_id, &panel_id, &connection_id, &input_session, &data).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn human_messages_are_verbatim_but_agent_provenance_is_preserved() {
        let text = "  thanks\n  indented\n";
        assert_eq!(inbound_message(crate::panelbus::registry::UI_SENDER_ID, "TesaWorks user", "PC", text, 1), (text.into(), 0));
        let (message, hop) = inbound_message("agent-id", "TesaWorks user", "PC", text, 2);
        assert_eq!(message, format!("[panel-message from \"TesaWorks user\" on \"PC\" · hop 2]\n{text}"));
        assert_eq!(hop, 2);
    }

    type Side = (TcpStream, Arc<tokio::sync::Mutex<snow::TransportState>>);
    async fn connected_pair() -> (Side, Side) {
        let (a_key, _) = transport::generate_keypair().unwrap();
        let (b_key, _) = transport::generate_keypair().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (a, b) = tokio::join!(
            TcpStream::connect(listener.local_addr().unwrap()),
            listener.accept()
        );
        let mut a = a.unwrap();
        let mut b = b.unwrap().0;
        let (a_noise, b_noise) = tokio::join!(
            transport::run_handshake(
                &mut a,
                transport::introduce_state(true, &a_key).unwrap(),
                true
            ),
            transport::run_handshake(
                &mut b,
                transport::introduce_state(false, &b_key).unwrap(),
                false
            ),
        );
        let a_noise = Arc::new(tokio::sync::Mutex::new(a_noise.unwrap().0));
        let b_noise = Arc::new(tokio::sync::Mutex::new(b_noise.unwrap().0));
        ((a, a_noise), (b, b_noise))
    }

    #[tokio::test]
    async fn encrypted_peers_exchange_panel_kinds_and_complete_terminal_frames_both_ways() {
        let ((mut a, a_noise), (mut b, b_noise)) = connected_pair().await;
        let panels = vec![RemotePanelInfo {
            id: "same-panel-id".into(),
            name: "Claude terminal".into(),
            cwd: "C:/test".into(),
            kind: "terminal".into(),
            provider: "claude".into(),
            status: "running".into(),
            busy: false,
            awaiting_user: false,
            model: None,
            reachable: true,
            terminal_input: true,
            terminal_stream: true,
        }];
        let registry = WireMessage::Registry { panels, folders: None };
        write_wire(&mut a, &a_noise, &registry).await.unwrap();
        assert_eq!(
            serde_json::to_value(read_wire(&mut b, &b_noise).await.unwrap()).unwrap(),
            serde_json::to_value(&registry).unwrap()
        );
        let request = WireMessage::ReadRequest {
            request_id: "b-to-a".into(),
            target_panel_id: "same-panel-id".into(),
            limit: 1,
            terminal: true,
            terminal_options: None,
        };
        write_wire(&mut b, &b_noise, &request).await.unwrap();
        assert!(matches!(
            read_wire(&mut a, &a_noise).await.unwrap(),
            WireMessage::ReadRequest { terminal: true, .. }
        ));
        let frame = serde_json::json!({"kind":"terminal", "cols":120, "rows":40,
            "data": "\u{1b}[31mwide 漢字\u{1b}[0m\r\n".repeat(8000)});
        let reply = WireMessage::ReadResult {
            request_id: "b-to-a".into(),
            result: Some(frame.clone()),
            error: None,
        };
        // A realistic screen spans multiple encrypted packets; use concurrent
        // read/write so socket buffer capacity cannot mask framing failures.
        let (sent, received) = tokio::join!(
            write_wire(&mut a, &a_noise, &reply),
            read_wire(&mut b, &b_noise)
        );
        sent.unwrap();
        assert!(
            matches!(received.unwrap(), WireMessage::ReadResult { request_id, result: Some(value), error: None }
            if request_id == "b-to-a" && value == frame)
        );
        let reverse = WireMessage::ReadResult {
            request_id: "a-to-b".into(),
            result: Some(frame.clone()),
            error: None,
        };
        let (sent, received) = tokio::join!(
            write_wire(&mut b, &b_noise, &reverse),
            read_wire(&mut a, &a_noise)
        );
        sent.unwrap();
        assert!(
            matches!(received.unwrap(), WireMessage::ReadResult { request_id, result: Some(value), error: None }
            if request_id == "a-to-b" && value == frame)
        );
        let input = WireMessage::TerminalInputRequest {
            request_id: "keys".into(), target_panel_id: "same-panel-id".into(),
            input_session: "one-pty-lifetime".into(), data: "Ünye\x1b[A\t\x03\r".into(),
        };
        write_wire(&mut b, &b_noise, &input).await.unwrap();
        assert_eq!(serde_json::to_value(read_wire(&mut a, &a_noise).await.unwrap()).unwrap(), serde_json::to_value(input).unwrap());
        let stream_request = WireMessage::ReadRequest {
            request_id: "stream-control".into(), target_panel_id: "same-panel-id".into(), limit: 1, terminal: true,
            terminal_options: Some(protocol::TerminalReadOptions { stream: true,
                cursor: Some(protocol::TerminalCursor { stream_id: "stream-a".into(), sequence: 10 }),
                viewport: Some(protocol::TerminalViewport { cols: 140, rows: 45,
                    input_session: "one-pty-lifetime".into(), control_id: "active-view".into() }) }),
        };
        write_wire(&mut b, &b_noise, &stream_request).await.unwrap();
        assert_eq!(serde_json::to_value(read_wire(&mut a, &a_noise).await.unwrap()).unwrap(), serde_json::to_value(stream_request).unwrap());
        let delta = WireMessage::ReadResult { request_id: "stream-control".into(), error: None,
            result: Some(serde_json::json!({"kind":"terminalDelta", "streamId":"stream-a", "sequence":12,
                "cols":140,"rows":45,"data":"", "events":[
                    {"type":"resize","sequence":11,"cols":140,"rows":45},
                    {"type":"data","sequence":12,"data":"\u{1b}[32mIncremental Ünye 漢字"}]})) };
        write_wire(&mut a, &a_noise, &delta).await.unwrap();
        assert_eq!(serde_json::to_value(read_wire(&mut b, &b_noise).await.unwrap()).unwrap(), serde_json::to_value(delta).unwrap());
    }

    #[tokio::test]
    async fn a_message_that_claims_to_be_huge_is_refused_at_its_first_packet() {
        let (mut sender, mut receiver) = tokio::io::duplex(256 * 1024);
        // Length, index 0 and "65535 packets follow".
        let mut packet = vec![0u8; 100];
        packet[2..4].copy_from_slice(&u16::MAX.to_be_bytes());
        transport::write_encrypted_packets(&mut sender, &[packet]).await.unwrap();
        let refused = tokio::time::timeout(Duration::from_secs(2), transport::read_encrypted_packets(&mut receiver)).await;
        assert!(refused.expect("it waited for more").unwrap_err().contains("1 MiB"));
    }

    #[tokio::test]
    async fn looking_who_answers_sends_nothing_and_notices_a_false_name() {
        let (here, _) = transport::generate_keypair().unwrap();
        let (there, there_public) = transport::generate_keypair().unwrap();
        for honest in [true, false] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let other = async {
                let mut stream = listener.accept().await.unwrap().0;
                let mut header = [0u8; 9];
                stream.read_exact(&mut header).await.unwrap();
                assert_eq!((&header[..8], header[8]), (&MAGIC[..], MODE_INTRODUCE));
                let (noise, _) = transport::run_handshake(&mut stream, transport::introduce_state(false, &there).unwrap(), false).await.unwrap();
                let noise = Arc::new(tokio::sync::Mutex::new(noise));
                let device_id = if honest { device_id_of(&there_public) } else { "somebody-else".into() };
                let node = NodeInfo { device_id, name: "Other PC".into(), protocol_version: PROTOCOL_VERSION, listen_port: DEFAULT_PORT };
                write_wire(&mut stream, &noise, &WireMessage::Hello { node }).await.unwrap();
                read_wire(&mut stream, &noise).await
            };
            let (found, heard) = tokio::join!(who_answers(&here, address), other);
            assert!(heard.is_err(), "it must not be asked anything yet");
            match found {
                Ok((node, key)) => assert!(honest && node.name == "Other PC" && key == there_public),
                Err(error) => assert!(!honest && error.contains("does not match"), "{error}"),
            }
        }
    }

    fn peer(device_id: &str, address: &str, auto_connect: bool) -> PeerRecord {
        PeerRecord { device_id: device_id.into(), name: "PC".into(), public_key: format!("key-{device_id}"),
            address: address.into(), paired_at: 0, auto_connect }
    }

    #[test]
    fn a_disconnected_computer_has_to_ask_again() {
        let peers = [peer("a", "192.168.1.2:43721", true), peer("b", "192.168.1.3:43721", false)];
        assert!(trusted(&peers, "a", "key-a"));
        assert!(!trusted(&peers, "b", "key-b"));
        assert!(!trusted(&peers, "a", "key-b"));
        assert!(!trusted(&peers, "c", "key-c"));
    }

    #[test]
    fn another_computer_at_a_known_address_is_noticed() {
        let peers = [peer("a", "192.168.1.2:43721", true)];
        assert_eq!(known_as(&peers, "a", "192.168.1.9"), "paired");
        assert_eq!(known_as(&peers, "b", "192.168.1.2"), "changed");
        assert_eq!(known_as(&peers, "b", "192.168.1.20"), "new");
    }

    #[test]
    fn connection_requests_cannot_pile_up() {
        let request = |id: usize, ip: &str| PairRequestInfo { request_id: id.to_string(), device_id: format!("device-{id}"),
            name: "PC".into(), address: ip.into(), fingerprint: String::new(), received_at: 0 };
        let waiting: Vec<_> = (0..MAX_APPROVALS).map(|n| request(n, &format!("192.168.1.{n}"))).collect();
        assert!(may_ask(waiting[1..].iter(), &request(90, "192.168.1.90")));
        assert!(!may_ask(waiting.iter(), &request(90, "192.168.1.90")));
        assert!(!may_ask(waiting[..1].iter(), &request(90, "192.168.1.0")));
        assert!(!may_ask(waiting[..1].iter(), &request(0, "192.168.1.90")));
    }

    #[test]
    fn fingerprints_are_short_stable_and_grouped() {
        let key = [42u8; 32];
        let fp = fingerprint(&key);
        assert_eq!(fp, fingerprint(&key));
        assert_eq!(fp.len(), 4 * 4 + 3);
        assert_eq!(fp.split('-').count(), 4);
        assert_ne!(fp, fingerprint(&[43u8; 32]));
    }

    #[test]
    fn bare_addresses_are_parsed_with_the_default_port() {
        // Subnet membership depends on the machine running the tests, so
        // only the parse step and the public-address rejection are checked.
        let lan = LanManager::build(Default::default(), PersistedConfig::default(), PathBuf::new(), Ipv4Addr::UNSPECIFIED);
        assert!(lan.validate_address("not an address").is_err());
        for public in ["8.8.8.8", "8.8.8.8:43721", "127.0.0.1"] {
            let err = lan.validate_address(public).unwrap_err();
            assert!(err.contains("private subnet"), "{err}");
        }
        // An isolated pair talks to this computer only.
        let isolated = LanManager::build(Default::default(), PersistedConfig::default(), PathBuf::new(), Ipv4Addr::LOCALHOST);
        assert!(isolated.validate_address("127.0.0.1:4000").is_ok() && isolated.validate_address("192.168.1.20").is_err());
    }

    #[tokio::test]
    async fn a_slow_panel_keeps_its_order_and_holds_up_nobody_else() {
        let (done, mut finished) = mpsc::unbounded_channel();
        let (release, gate) = oneshot::channel::<()>();
        let mut deliveries = InOrder::default();
        let job = |name: &'static str| { let done = done.clone(); async move { done.send(name).unwrap(); } };
        let first = job("slow 1");
        deliveries.run("slow", async move { gate.await.unwrap(); first.await; });
        deliveries.run("slow", job("slow 2"));
        deliveries.run("quick", job("quick"));
        assert_eq!(finished.recv().await, Some("quick"));
        // What was accepted is still delivered when the connection ends.
        drop(deliveries);
        release.send(()).unwrap();
        assert_eq!(finished.recv().await, Some("slow 1"));
        assert_eq!(finished.recv().await, Some("slow 2"));
    }

    #[test]
    fn both_computers_keep_the_same_call_and_give_up_a_dead_one() {
        // Both called at the same moment: each sees the other's call come in.
        assert!(replaces("a", "b", true, 0) && replaces("b", "a", false, 0), "the call of the lower id wins");
        assert!(!replaces("a", "b", false, 0) && !replaces("b", "a", true, 0));
        assert!(replaces("a", "b", false, 20), "the old connection has been silent: that computer slept or moved");
    }

    #[test]
    fn a_new_address_and_name_are_remembered_once() {
        let mut peers = vec![peer("pc", "192.168.1.2:43721", true)];
        assert!(!refresh_record(&mut peers, "pc", "PC", None));
        assert!(!refresh_record(&mut peers, "pc", "PC", Some("192.168.1.2:43721")));
        assert!(refresh_record(&mut peers, "pc", "Desk", Some("192.168.1.9:43721")));
        assert_eq!((peers[0].name.as_str(), peers[0].address.as_str()), ("Desk", "192.168.1.9:43721"));
        assert!(!refresh_record(&mut peers, "other", "PC", Some("192.168.1.3:43721")));
    }

    #[tokio::test]
    async fn a_computer_that_is_not_paired_gets_an_answer_and_no_name() {
        let ((mut a, a_noise), (mut b, b_noise)) = connected_pair().await;
        let hello = WireMessage::Hello { node: NodeInfo { device_id: "a".into(), name: "A".into(), protocol_version: PROTOCOL_VERSION, listen_port: 1 } };
        let caller = async { write_wire(&mut a, &a_noise, &hello).await.unwrap(); read_hello(&mut a, &a_noise).await };
        let host = async { let (mut reader, mut writer) = b.split(); turn_away(&mut reader, &mut writer, &b_noise).await };
        let (answer, turned) = tokio::join!(caller, host);
        turned.unwrap();
        assert_eq!(answer.unwrap_err(), NOT_PAIRED);
    }

    #[test]
    fn public_and_loopback_addresses_are_not_lan_peers() {
        assert!(!is_same_private_subnet("8.8.8.8".parse().unwrap()));
        assert!(!is_same_private_subnet("127.0.0.1".parse().unwrap()));
    }

    #[test]
    fn oversized_transcripts_drop_oldest_messages_to_fit() {
        let value = serde_json::json!({"messages":[
            {"content":"a".repeat(600_000)},
            {"content":"b".repeat(600_000)}
        ]});
        let bounded = bound_transcript(value).unwrap();
        let messages = bounded["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1);
        assert!(messages[0]["content"].as_str().unwrap().starts_with('b'));
    }
}
