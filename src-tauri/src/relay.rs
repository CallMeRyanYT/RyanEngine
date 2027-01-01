// Cross-platform local WebSocket relay:
// - Windows PC Host (`start_host`): Strictly read-only Zero-Automation LAN relay.
//   The PC browser extension publishes board positions from loopback; paired devices
//   can subscribe to positions and request the latest release tag. NEVER forwards clicks/moves.
// - On-Device Phone Sync (`start_phone_relay`): Binds strictly 127.0.0.1:8765 on the phone
//   so Android extension-capable browsers (Firefox/Kiwi/Mises) sync directly with zero PC,
//   and optionally relays validated `play_move` / `cancel_move` commands ONLY when Phone Auto-Move
//   is explicitly armed by the user.
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, net::Ipv4Addr, sync::Arc, time::Duration};
use tokio::{
    net::{TcpListener, TcpStream, UdpSocket},
    sync::{broadcast, oneshot, watch, Mutex},
    task::JoinSet,
    time::timeout,
};
use tokio_tungstenite::{
    accept_hdr_async_with_config,
    tungstenite::{
        handshake::server::{Request, Response},
        http,
        protocol::WebSocketConfig,
        Message,
    },
};

const PORT: u16 = 8765;

#[derive(Default)]
struct Access {
    path: Option<String>,
    phone: bool,
}

pub struct Host {
    task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    access: watch::Sender<Access>,
}

impl Default for Host {
    fn default() -> Self {
        Self {
            task: Mutex::new(None),
            access: watch::channel(Access::default()).0,
        }
    }
}

#[cfg(windows)]
#[tauri::command]
pub fn interfaces() -> Vec<(String, Ipv4Addr)> {
    if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|iface| match iface.ip() {
            std::net::IpAddr::V4(addr) if addr.is_private() || addr.is_link_local() => {
                Some((iface.name, addr))
            }
            _ => None,
        })
        .collect()
}

// Use the PC's signed-in GitHub CLI. No credential or arbitrary command
// arguments cross the socket. Coalesce concurrent checks and cap retries.
#[cfg(windows)]
#[tauri::command]
pub async fn latest_version() -> Result<String, String> {
    use tokio::time::Instant;
    static LAST: Mutex<Option<(Instant, Result<String, String>)>> = Mutex::const_new(None);
    let mut cached = LAST.lock().await;
    if let Some((at, result)) = &*cached {
        if at.elapsed() < Duration::from_secs(10) {
            return result.clone();
        }
    }
    let result = crate::updater::check_app_update(None)
        .await
        .map(|info| info.latest_version);
    *cached = Some((Instant::now(), result.clone()));
    result
}

#[cfg(windows)]
pub(crate) fn github_cli() -> Result<tokio::process::Command, String> {
    use std::path::PathBuf;
    let gh = std::env::var_os("ProgramFiles")
        .map(PathBuf::from)
        .unwrap_or_default()
        .join("GitHub CLI")
        .join("gh.exe");
    if !gh.is_absolute() || !gh.is_file() {
        return Err("GitHub CLI is unavailable on this PC.".into());
    }
    let mut command = tokio::process::Command::new(gh);
    command
        .env("GH_PROMPT_DISABLED", "1")
        .creation_flags(0x08000000)
        .kill_on_drop(true);
    Ok(command)
}

#[cfg(windows)]
pub fn listen_on_startup(host: &Host) {
    let access = host.access.clone();
    let mut task = host.task.try_lock().expect("host not started");
    *task = Some(tauri::async_runtime::spawn(async move {
        loop {
            if let Ok(listener) = TcpListener::bind((Ipv4Addr::UNSPECIFIED, PORT)).await {
                serve(listener, access.clone()).await;
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }));
}

fn valid_token(token: &str) -> bool {
    token.len() == 32 && token.bytes().all(|b| b.is_ascii_hexdigit())
}

#[cfg(windows)]
#[tauri::command]
pub async fn start_host(
    host: tauri::State<'_, Host>,
    address: Option<Ipv4Addr>,
    resume_token: Option<String>,
) -> Result<Option<String>, String> {
    let Some(addr) = address else {
        host.access.send_replace(Access::default());
        return Ok(None);
    };
    let addresses = interfaces();
    let ip = if addresses.iter().any(|(_, ip)| *ip == addr) {
        addr
    } else if resume_token.is_some() {
        addresses.first().map_or(addr, |(_, ip)| *ip)
    } else {
        return Err("Refresh the adapter list and select a private network.".into());
    };
    let token = resume_token
        .filter(|t| valid_token(t))
        .unwrap_or_else(|| format!("{:032x}", rand::random::<u128>()));
    host.access.send_replace(Access {
        path: Some(format!("/{token}")),
        phone: false,
    });
    Ok(Some(format!("ws://{ip}:{PORT}/{token}")))
}

// A fresh fixed-length LAN broadcast challenge identifies the paired host without
// ever broadcasting the QR secret. No board state travels over UDP.
fn proof(challenge: &[u8], path: &str) -> [u8; 32] {
    Sha256::new()
        .chain_update(challenge)
        .chain_update(path.as_bytes())
        .finalize()
        .into()
}

fn lan_address(ip: std::net::IpAddr) -> bool {
    matches!(ip, std::net::IpAddr::V4(v) if v.is_private() || v.is_link_local())
}

#[tauri::command]
pub async fn discover_host(token: String) -> Option<String> {
    if !valid_token(&token) {
        return None;
    }
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).await.ok()?;
    socket.set_broadcast(true).ok()?;
    let challenge = format!("ryanengine:{:032x}", rand::random::<u128>());
    let expected = proof(challenge.as_bytes(), &format!("/{token}"));
    socket
        .send_to(challenge.as_bytes(), (Ipv4Addr::BROADCAST, PORT))
        .await
        .ok()?;
    timeout(Duration::from_millis(450), async {
        let mut buf = [0; 64];
        loop {
            let (len, peer) = socket.recv_from(&mut buf).await.ok()?;
            if lan_address(peer.ip()) && peer.port() == PORT && buf[..len] == expected {
                return Some(peer.ip().to_string());
            }
        }
    })
    .await
    .ok()
    .flatten()
}

async fn answer_discovery(access: watch::Sender<Access>) {
    let Ok(socket) = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, PORT)).await else {
        return;
    };
    let mut buf = [0; 64];
    while let Ok((len, peer)) = socket.recv_from(&mut buf).await {
        if len != 43 || !buf.starts_with(b"ryanengine:") || !lan_address(peer.ip()) {
            continue;
        }
        let path = access.borrow().path.clone();
        if let Some(path) = path {
            let _ = socket.send_to(&proof(&buf[..len], &path), peer).await;
        }
    }
}

#[tauri::command]
pub async fn start_phone_relay(host: tauri::State<'_, Host>) -> Result<String, String> {
    #[cfg(not(windows))]
    {
        let mut task = host.task.lock().await;
        if task.is_none() {
            let local = TcpListener::bind((Ipv4Addr::LOCALHOST, PORT))
                .await
                .map_err(|_| "Port 8765 is busy on this device.")?;
            *task = Some(tauri::async_runtime::spawn(serve(
                local,
                host.access.clone(),
            )));
        }
    }
    host.access.send_replace(Access {
        phone: true,
        path: None,
    });
    Ok(format!("ws://127.0.0.1:{PORT}"))
}

#[tauri::command]
pub async fn stop_phone_relay(host: tauri::State<'_, Host>) -> Result<(), String> {
    stop_host(host).await
}

pub async fn shutdown_host(host: &Host) {
    if let Some(task) = host.task.lock().await.take() {
        task.abort();
        let _ = task.await;
    }
}

#[tauri::command]
pub async fn stop_host(host: tauri::State<'_, Host>) -> Result<(), String> {
    host.access.send_replace(Access::default());
    #[cfg(not(windows))]
    shutdown_host(&host).await;
    Ok(())
}

#[derive(Default)]
struct Board {
    raw: Option<Value>,
    snapshot: Option<Value>,
}

impl Board {
    fn current(&self, local: bool) -> Option<String> {
        if !local {
            if let Some(full) = &self.snapshot {
                return Some(full.to_string());
            }
        }
        self.raw.as_ref().map(Value::to_string)
    }
}

struct Relay {
    board: watch::Sender<Board>,
    bridge: broadcast::Sender<String>,
    recovery: broadcast::Sender<()>,
    peers: Mutex<HashMap<String, oneshot::Sender<()>>>,
}

impl Default for Relay {
    fn default() -> Self {
        Self {
            board: watch::channel(Board::default()).0,
            bridge: broadcast::channel(16).0,
            recovery: broadcast::channel(8).0,
            peers: Mutex::default(),
        }
    }
}

async fn serve(listener: TcpListener, access: watch::Sender<Access>) {
    let mut clients = JoinSet::new();
    let relay = Arc::new(Relay::default());
    let lan = listener.local_addr().is_ok_and(|a| a.ip().is_unspecified());
    if lan {
        clients.spawn(answer_discovery(access.clone()));
    }
    loop {
        tokio::select! {
            Some(_) = clients.join_next(), if !clients.is_empty() => (),
            socket = listener.accept() => {
                let Ok((socket, peer)) = socket else { continue };
                let local = peer.ip().is_loopback();
                if clients.len() >= 64 || (!local && (!lan_address(peer.ip()) || access.borrow().path.is_none())) { continue; }
                let _ = socket.set_nodelay(true);
                clients.spawn(client(socket, local, access.subscribe(), relay.clone()));
            }
        }
    }
}

fn clean_board(msg: &Value, source_tag: &str) -> Option<Value> {
    if msg["type"] != "board_state" {
        return None;
    }
    let fen = msg["fen"].as_str()?.trim();
    if fen.len() > 128 || fen.matches('/').count() != 7 || !fen.contains('k') || !fen.contains('K')
    {
        return None;
    }
    let side = msg["orientation"]
        .as_str()
        .filter(|s| matches!(*s, "white" | "black"));
    Some(json!({
        "type": "board_state",
        "fen": fen,
        "orientation": side,
        "source": source_tag
    }))
}

fn is_valid_uci(uci: &str) -> bool {
    let b = uci.as_bytes();
    if b.len() != 4 && b.len() != 5 {
        return false;
    }
    let file_ok = |c: u8| (b'a'..=b'h').contains(&c);
    let rank_ok = |c: u8| (b'1'..=b'8').contains(&c);
    if !file_ok(b[0]) || !rank_ok(b[1]) || !file_ok(b[2]) || !rank_ok(b[3]) {
        return false;
    }
    if b.len() == 5 {
        return matches!(b[4], b'q' | b'r' | b'b' | b'n');
    }
    true
}

fn clean_phone_move_command(msg: &Value) -> Option<String> {
    match msg["type"].as_str()? {
        "play_move" => {
            let uci = msg["uci"].as_str()?.trim().to_lowercase();
            if !is_valid_uci(&uci) {
                return None;
            }
            let delay_ms = msg["delayMs"].as_u64().unwrap_or(900).min(15_000);
            let fen = msg["fen"]
                .as_str()
                .map(|s| s.trim())
                .filter(|s| s.len() <= 128);
            Some(
                json!({
                    "type": "play_move",
                    "uci": uci,
                    "delayMs": delay_ms,
                    "fen": fen,
                    "mode": "phone-auto-move"
                })
                .to_string(),
            )
        }
        "cancel_move" => Some(json!({ "type": "cancel_move" }).to_string()),
        _ => None,
    }
}

async fn client(
    stream: TcpStream,
    local: bool,
    mut access: watch::Receiver<Access>,
    relay: Arc<Relay>,
) {
    let path = if local {
        "/".to_string()
    } else {
        let Some(path) = access.borrow().path.clone() else {
            return;
        };
        path
    };
    let limit = if local { 65536 } else { 4096 };
    let config = WebSocketConfig::default()
        .max_message_size(Some(limit))
        .max_frame_size(Some(limit));
    let handshake = accept_hdr_async_with_config(
        stream,
        move |req: &Request, res: Response| {
            let origin = req.headers().get("origin").and_then(|h| h.to_str().ok());
            let allowed = match origin {
                None => true,
                Some(o) => {
                    local
                        && (o.starts_with("chrome-extension://")
                            || o.starts_with("moz-extension://")
                            || o.starts_with("extension://"))
                }
            };
            if !allowed || req.uri().path() != path.as_str() {
                return Err(http::Response::builder().status(403).body(None).unwrap());
            }
            Ok(res)
        },
        Some(config),
    );
    let Ok(Ok(mut ws)) = timeout(Duration::from_secs(5), handshake).await else {
        return;
    };
    let Ok(Some(Ok(Message::Text(raw)))) = timeout(Duration::from_secs(5), ws.next()).await else {
        return;
    };
    let Ok(hello) = serde_json::from_str::<Value>(&raw) else {
        return;
    };
    if hello["type"] != "hello" {
        return;
    }

    let observer = local && hello["role"] == "observer";
    if !observer && hello["role"] != "companion" {
        return;
    }
    let mut evicted = None;
    if !local {
        let (tx, rx) = oneshot::channel();
        let peer = hello["peer"]
            .as_str()
            .filter(|id| valid_token(id))
            .map(str::to_string)
            .unwrap_or_else(|| ws.get_ref().peer_addr().unwrap().ip().to_string());
        let mut peers = relay.peers.lock().await;
        peers.retain(|_, sender| !sender.is_closed());
        // Dropping the old sender wakes its task even while its socket is half-open.
        peers.insert(peer, tx);
        evicted = Some(rx);
    }
    let mut boards = relay.board.subscribe();
    boards.mark_changed();
    let mut bridge = relay.bridge.subscribe();
    let mut recovery = relay.recovery.subscribe();
    // Offset the two heartbeats so an idle healthy connection stays fresh (<2s).
    let mut heartbeat = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_millis(1250),
        Duration::from_millis(2500),
    );
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_seen = tokio::time::Instant::now();
    let mut update = JoinSet::<Option<String>>::new();
    let mut last_raw = None;
    let mut last_recover = None;
    loop {
        let message = tokio::select! {
            biased;
            _ = async { if let Some(rx) = &mut evicted { let _ = rx.await; } }, if !local => break,
            _ = access.changed() => {
                if !local { break; }
                continue;
            }
            _ = tokio::time::sleep_until(last_seen + Duration::from_secs(6)) => break,
            _ = heartbeat.tick() => {
                if local { Message::Ping(Vec::new().into()) }
                else { Message::text(r#"{"type":"ping"}"#) }
            },
            changed = boards.changed(), if !observer => {
                if changed.is_err() { break; }
                let Some(payload) = boards.borrow_and_update().current(local) else {continue};
                if local {
                    if last_raw.as_ref() == Some(&payload) { continue; }
                    last_raw = Some(payload.clone());
                }
                Message::text(payload)
            }
            cmd = bridge.recv(), if observer => {
                let Ok(payload) = cmd else {continue};
                Message::text(payload)
            }
            _ = recovery.recv(), if local && !observer => Message::text(r#"{"type":"recover"}"#),
            Some(result) = update.join_next(), if !update.is_empty() => {
                Message::text(json!({"type":"release","tag":result.ok().flatten()}).to_string())
            }
            frame = ws.next() => {
                let Some(Ok(frame)) = frame else {break};
                last_seen = tokio::time::Instant::now();
                match frame {
                    Message::Close(_) => break,
                    Message::Ping(data) => Message::Pong(data),
                    Message::Text(raw) => {
                        let Ok(msg) = serde_json::from_str::<Value>(&raw) else {continue};
                        let phone = access.borrow().phone;
                        match msg["type"].as_str() {
                            Some("ping") => Message::text(json!({"type":"pong","t":msg["t"]}).to_string()),
                            Some("board_state") if observer => {
                                if let Some(raw) = clean_board(&msg, if phone {"phone"} else {"pc"}) {
                                    relay.board.send_if_modified(|state| {
                                        if state.raw.as_ref() == Some(&raw) {return false}
                                        *state = Board { raw: Some(raw), snapshot: None };
                                        true
                                    });
                                }
                                continue;
                            }
                            Some("snapshot") if local && !observer && !phone => {
                                relay.board.send_if_modified(|state| {
                                    let Some(raw) = &state.raw else {return false};
                                    if raw["fen"] != msg["bridgeFen"] || raw["orientation"] != msg["orientation"] ||
                                        !msg["moves"].is_array() || !msg["fen"].is_string() { return false; }
                                    let mut full = msg;
                                    full["type"] = json!("board_state");
                                    full["source"] = json!("pc");
                                    if state.snapshot.as_ref() == Some(&full) { return false; }
                                    state.snapshot = Some(full);
                                    true
                                });
                                continue;
                            }
                            Some("recover") if !local => {
                                if last_recover.is_none_or(|t| last_seen.duration_since(t) >= Duration::from_secs(1)) {
                                    last_recover = Some(last_seen);
                                    let _ = relay.bridge.send(r#"{"type":"request_board"}"#.into());
                                    let _ = relay.recovery.send(());
                                }
                                let Some(payload) = relay.board.borrow().current(false) else {continue};
                                Message::text(payload)
                            }
                            #[cfg(windows)]
                            Some("check_update") if !observer && update.is_empty() => {
                                update.spawn(async {latest_version().await.ok()});
                                continue;
                            }
                            _ => {
                                if phone && local && !observer {
                                    if let Some(cmd) = clean_phone_move_command(&msg) {
                                        let _ = relay.bridge.send(cmd);
                                    }
                                }
                                continue;
                            }
                        }
                    }
                    _ => continue,
                }
            }
        };
        if !matches!(
            timeout(Duration::from_secs(2), ws.send(message)).await,
            Ok(Ok(()))
        ) {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::connect_async;

    async fn serve_test(listeners: Vec<(TcpListener, Option<String>)>, phone: bool) {
        let relay = Arc::new(Relay::default());
        let mut tasks = JoinSet::new();
        for (listener, path) in listeners {
            let relay = relay.clone();
            let local = path.is_none();
            let access = watch::channel(Access { path, phone }).0;
            tasks.spawn(async move {
                let mut clients = JoinSet::new();
                while let Ok((socket, _)) = listener.accept().await {
                    clients.spawn(client(socket, local, access.subscribe(), relay.clone()));
                }
            });
        }
        while tasks.join_next().await.is_some() {}
    }

    #[tokio::test]
    async fn local_observer_and_paired_phone_readonly_pc() {
        let local = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let remote = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let pc = format!("ws://{}", local.local_addr().unwrap());
        let phone = format!("ws://{}", remote.local_addr().unwrap());
        let task = tokio::spawn(serve_test(
            vec![(local, None), (remote, Some("/pair".into()))],
            false,
        ));
        assert!(connect_async(&phone).await.is_err());
        let (mut publisher, _) = connect_async(&pc).await.unwrap();
        publisher
            .send(Message::text(r#"{"type":"hello","role":"observer"}"#))
            .await
            .unwrap();
        let (mut desktop, _) = connect_async(&pc).await.unwrap();
        let hello = Message::text(r#"{"type":"hello","role":"companion"}"#);
        desktop.send(hello.clone()).await.unwrap();
        publisher
            .send(Message::text(
                r#"{"type":"board_state","fen":"4k3/8/8/8/8/8/8/4K3 w - - 0 1","orientation":"white"}"#,
            ))
            .await
            .unwrap();
        let first = timeout(Duration::from_secs(2), desktop.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(first.to_text().unwrap().contains("4K3"));
        let (mut paired, _) = connect_async(format!("{phone}/pair")).await.unwrap();
        paired.send(hello).await.unwrap();
        assert_eq!(
            timeout(Duration::from_secs(2), paired.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
            first
        );
        let snapshot = json!({
            "type":"snapshot","bridgeFen":"4k3/8/8/8/8/8/8/4K3 w - - 0 1",
            "fen":"4k3/8/8/8/8/8/8/4K3 w - - 0 1","orientation":"white",
            "moves":["e2e4"],"turn":"w","mode":"human-weighted",
            "evalWhiteCp":12,"suggestion":{"uci":"e1d1"}
        });
        desktop
            .send(Message::text(snapshot.to_string()))
            .await
            .unwrap();
        let full = timeout(Duration::from_secs(1), paired.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let data: Value = serde_json::from_str(full.to_text().unwrap()).unwrap();
        for key in ["fen", "moves", "turn", "mode", "evalWhiteCp", "suggestion"] {
            assert_eq!(data[key], snapshot[key]);
        }
        let (mut replacement, _) = connect_async(format!("{phone}/pair")).await.unwrap();
        replacement
            .send(Message::text(r#"{"type":"hello","role":"companion"}"#))
            .await
            .unwrap();
        assert_eq!(
            timeout(Duration::from_secs(1), replacement.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
            full
        );
        assert!(!matches!(
            timeout(Duration::from_secs(1), paired.next())
                .await
                .unwrap(),
            Some(Ok(Message::Text(_)))
        ));
        replacement
            .send(Message::text(r#"{"type":"recover"}"#))
            .await
            .unwrap();
        assert_eq!(
            timeout(Duration::from_secs(1), replacement.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
            full
        );
        assert_eq!(
            timeout(Duration::from_secs(1), desktop.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
            Message::text(r#"{"type":"recover"}"#)
        );
        assert_eq!(
            timeout(Duration::from_secs(1), publisher.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
            Message::text(r#"{"type":"request_board"}"#)
        );
        // Zero-Automation check: play_move on PC relay must NEVER be forwarded to observer!
        desktop
            .send(Message::text(
                r#"{"type":"play_move","uci":"e2e4","delayMs":500}"#,
            ))
            .await
            .unwrap();
        assert!(timeout(Duration::from_millis(150), publisher.next())
            .await
            .is_err());
        task.abort();
    }

    #[tokio::test]
    async fn phone_localhost_relay_forwards_valid_play_move() {
        let local = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", local.local_addr().unwrap());
        let task = tokio::spawn(serve_test(vec![(local, None)], true));

        let (mut observer, _) = connect_async(&url).await.unwrap();
        observer
            .send(Message::text(r#"{"type":"hello","role":"observer"}"#))
            .await
            .unwrap();
        let (mut companion, _) = connect_async(&url).await.unwrap();
        companion
            .send(Message::text(r#"{"type":"hello","role":"companion"}"#))
            .await
            .unwrap();

        tokio::time::sleep(Duration::from_millis(40)).await;
        companion
            .send(Message::text(
                r#"{"type":"play_move","uci":"e2e4","delayMs":1200}"#,
            ))
            .await
            .unwrap();
        let relayed = timeout(Duration::from_secs(2), observer.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let text = relayed.to_text().unwrap();
        assert!(text.contains(r#""type":"play_move""#));
        assert!(text.contains(r#""uci":"e2e4""#));
        assert!(text.contains(r#""mode":"phone-auto-move""#));
        task.abort();
    }

    #[tokio::test]
    async fn observer_and_companion_ping_receive_pong() {
        let local = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", local.local_addr().unwrap());
        let task = tokio::spawn(serve_test(vec![(local, None)], false));

        let (mut observer, _) = connect_async(&url).await.unwrap();
        observer
            .send(Message::text(r#"{"type":"hello","role":"observer"}"#))
            .await
            .unwrap();
        observer
            .send(Message::text(r#"{"type":"ping","t":1234}"#))
            .await
            .unwrap();
        let obs_pong = timeout(Duration::from_secs(2), observer.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(obs_pong.to_text().unwrap().contains(r#""type":"pong""#));

        let (mut companion, _) = connect_async(&url).await.unwrap();
        companion
            .send(Message::text(r#"{"type":"hello","role":"companion"}"#))
            .await
            .unwrap();
        companion
            .send(Message::text(r#"{"type":"ping","t":5678}"#))
            .await
            .unwrap();
        let comp_pong = timeout(Duration::from_secs(2), companion.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(comp_pong.to_text().unwrap().contains(r#""type":"pong""#));
        task.abort();
    }
}
