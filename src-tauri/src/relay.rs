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
use std::{net::Ipv4Addr, time::Duration};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{broadcast, watch, Mutex},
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
pub struct Host(Mutex<Option<tokio::task::JoinHandle<()>>>);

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
    command.env("GH_PROMPT_DISABLED", "1").creation_flags(0x08000000).kill_on_drop(true);
    Ok(command)
}

#[cfg(windows)]
#[tauri::command]
pub async fn start_host(
    host: tauri::State<'_, Host>,
    address: Option<Ipv4Addr>,
) -> Result<Option<String>, String> {
    let mut task = host.0.lock().await;
    if task.is_some() {
        return Err("PC sync is already running.".into());
    }
    let local = TcpListener::bind((Ipv4Addr::LOCALHOST, PORT))
        .await
        .map_err(|_| "Port 8765 is busy. Stop the separate relay or connect to it instead.")?;
    let mut listeners = vec![(local, None)];
    let mut url = None;
    if let Some(addr) = address {
        if !interfaces().iter().any(|(_, ip)| *ip == addr) {
            return Err("Refresh the adapter list and select a private network.".into());
        }
        let listener = TcpListener::bind((addr, PORT))
            .await
            .map_err(|e| e.to_string())?;
        let path = format!("/{:032x}", rand::random::<u128>());
        url = Some(format!("ws://{addr}:{PORT}{path}"));
        listeners.push((listener, Some(path)));
    }
    // PC Host is ALWAYS strictly read-only (`allow_phone_auto_move = false`)
    *task = Some(tokio::spawn(serve(listeners, false)));
    Ok(url)
}

/// Start on-device localhost relay (`127.0.0.1:8765`) for Phone Extension Sync.
/// Never binds external LAN interfaces; allows Phone Mobile Browser Bridge commands
/// (`play_move` / `cancel_move`) strictly over loopback when armed.
#[tauri::command]
pub async fn start_phone_relay(host: tauri::State<'_, Host>) -> Result<String, String> {
    let mut task = host.0.lock().await;
    if let Some(existing) = task.take() {
        existing.abort();
        let _ = existing.await;
    }
    let local = TcpListener::bind((Ipv4Addr::LOCALHOST, PORT))
        .await
        .map_err(|_| "Port 8765 is busy on this device. Stop any existing relay first.")?;
    *task = Some(tokio::spawn(serve(vec![(local, None)], true)));
    Ok(format!("ws://127.0.0.1:{PORT}"))
}

#[tauri::command]
pub async fn stop_phone_relay(host: tauri::State<'_, Host>) -> Result<(), String> {
    stop_host(host).await
}

pub async fn shutdown_host(host: &Host) {
    if let Some(task) = host.0.lock().await.take() {
        task.abort();
        let _ = task.await;
    }
}

#[tauri::command]
pub async fn stop_host(host: tauri::State<'_, Host>) -> Result<(), String> {
    shutdown_host(&host).await;
    Ok(())
}

type Board = watch::Sender<Option<String>>;
type MoveCmdTx = broadcast::Sender<String>;

async fn serve(listeners: Vec<(TcpListener, Option<String>)>, allow_phone_auto_move: bool) {
    let (board, _) = watch::channel(None);
    let (move_tx, _) = broadcast::channel::<String>(16);
    let mut tasks = JoinSet::new();
    for (listener, path) in listeners {
        let board = board.clone();
        let move_tx = move_tx.clone();
        tasks.spawn(async move {
            let mut clients = JoinSet::new();
            loop {
                tokio::select! {
                    Some(_) = clients.join_next(), if !clients.is_empty() => (),
                    socket = listener.accept() => {
                        let Ok((socket, _)) = socket else { break };
                        let _ = socket.set_nodelay(true);
                        if clients.len() < 64 {
                            clients.spawn(client(
                                socket,
                                path.clone(),
                                board.clone(),
                                move_tx.clone(),
                                allow_phone_auto_move,
                            ));
                        }
                    }
                }
            }
        });
    }
    while tasks.join_next().await.is_some() {}
}

fn clean_board(msg: &Value, source_tag: &str) -> Option<String> {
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
    Some(
        json!({
            "type": "board_state",
            "fen": fen,
            "orientation": side,
            "source": source_tag
        })
        .to_string(),
    )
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
            let fen = msg["fen"].as_str().map(|s| s.trim()).filter(|s| s.len() <= 128);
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
    path: Option<String>,
    board: Board,
    move_tx: MoveCmdTx,
    allow_phone_auto_move: bool,
) {
    let local = path.is_none();
    let config = WebSocketConfig::default()
        .max_message_size(Some(4096))
        .max_frame_size(Some(4096));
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
            if !allowed || req.uri().path() != path.as_deref().unwrap_or("/") {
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

    let source_tag = if allow_phone_auto_move { "phone" } else { "pc" };
    let mut heartbeat = tokio::time::interval(Duration::from_secs(12));
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    heartbeat.tick().await; // consume initial immediate tick
    let mut last_seen = tokio::time::Instant::now();
    const IDLE_TIMEOUT: Duration = Duration::from_secs(30);

    if local && hello["role"] == "observer" {
        let mut move_rx = move_tx.subscribe();
        loop {
            tokio::select! {
                _ = heartbeat.tick() => {
                    if last_seen.elapsed() > IDLE_TIMEOUT {
                        break;
                    }
                    if !matches!(
                        timeout(Duration::from_secs(5), ws.send(Message::Ping(Vec::new().into()))).await,
                        Ok(Ok(()))
                    ) {
                        break;
                    }
                }
                cmd = move_rx.recv(), if allow_phone_auto_move => {
                    match cmd {
                        Ok(payload) => {
                            if !matches!(
                                timeout(Duration::from_secs(5), ws.send(Message::text(payload))).await,
                                Ok(Ok(()))
                            ) {
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
                frame = ws.next() => {
                    match frame {
                        Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                        Some(Ok(Message::Pong(_))) => {
                            last_seen = tokio::time::Instant::now();
                        }
                        Some(Ok(Message::Ping(data))) => {
                            last_seen = tokio::time::Instant::now();
                            let _ = timeout(Duration::from_secs(3), ws.send(Message::Pong(data))).await;
                        }
                        Some(Ok(Message::Text(raw))) => {
                            last_seen = tokio::time::Instant::now();
                            if let Ok(msg) = serde_json::from_str::<Value>(&raw) {
                                if msg["type"] == "ping" {
                                    let pong = json!({ "type": "pong", "t": msg["t"] }).to_string();
                                    if !matches!(
                                        timeout(Duration::from_secs(3), ws.send(Message::text(pong))).await,
                                        Ok(Ok(()))
                                    ) {
                                        break;
                                    }
                                    continue;
                                }
                                if let Some(payload) = clean_board(&msg, source_tag) {
                                    board.send_if_modified(|current| {
                                        if current.as_ref() == Some(&payload) {
                                            return false;
                                        }
                                        *current = Some(payload);
                                        true
                                    });
                                }
                            }
                        }
                        _ => (),
                    }
                }
            }
        }
    } else if hello["role"] == "companion" {
        let mut rx = board.subscribe();
        rx.mark_changed();
        #[cfg(windows)]
        let mut update = JoinSet::new();
        loop {
            #[cfg(windows)]
            let outgoing = tokio::select! {
                _ = heartbeat.tick() => {
                    if last_seen.elapsed() > IDLE_TIMEOUT {
                        break;
                    }
                    if !matches!(
                        timeout(Duration::from_secs(5), ws.send(Message::Ping(Vec::new().into()))).await,
                        Ok(Ok(()))
                    ) {
                        break;
                    }
                    None
                }
                changed = rx.changed() => {
                    if changed.is_err() { break; }
                    rx.borrow_and_update().clone()
                },
                frame = ws.next() => {
                    match frame {
                        Some(Ok(Message::Pong(_))) => {
                            last_seen = tokio::time::Instant::now();
                            None
                        }
                        Some(Ok(Message::Ping(data))) => {
                            last_seen = tokio::time::Instant::now();
                            let _ = timeout(Duration::from_secs(3), ws.send(Message::Pong(data))).await;
                            None
                        }
                        Some(Ok(Message::Text(raw))) => {
                            last_seen = tokio::time::Instant::now();
                            if update.is_empty() && raw == r#"{"type":"check_update"}"# {
                                update.spawn(latest_version());
                                None
                            } else if let Ok(msg) = serde_json::from_str::<Value>(&raw) {
                                if msg["type"] == "ping" {
                                    Some(json!({ "type": "pong", "t": msg["t"] }).to_string())
                                } else {
                                    if allow_phone_auto_move && local {
                                        if let Some(cmd) = clean_phone_move_command(&msg) {
                                            let _ = move_tx.send(cmd);
                                        }
                                    }
                                    None
                                }
                            } else {
                                None
                            }
                        },
                        Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                        _ => None,
                    }
                },
                Some(result) = update.join_next(), if !update.is_empty() => {
                    let tag = result.ok().and_then(Result::ok);
                    Some(json!({"type":"release","tag":tag}).to_string())
                }
            };

            #[cfg(not(windows))]
            let outgoing = tokio::select! {
                _ = heartbeat.tick() => {
                    if last_seen.elapsed() > IDLE_TIMEOUT {
                        break;
                    }
                    if !matches!(
                        timeout(Duration::from_secs(5), ws.send(Message::Ping(Vec::new().into()))).await,
                        Ok(Ok(()))
                    ) {
                        break;
                    }
                    None
                }
                changed = rx.changed() => {
                    if changed.is_err() { break; }
                    rx.borrow_and_update().clone()
                },
                frame = ws.next() => {
                    match frame {
                        Some(Ok(Message::Pong(_))) => {
                            last_seen = tokio::time::Instant::now();
                            None
                        }
                        Some(Ok(Message::Ping(data))) => {
                            last_seen = tokio::time::Instant::now();
                            let _ = timeout(Duration::from_secs(3), ws.send(Message::Pong(data))).await;
                            None
                        }
                        Some(Ok(Message::Text(raw))) => {
                            last_seen = tokio::time::Instant::now();
                            if let Ok(msg) = serde_json::from_str::<Value>(&raw) {
                                if msg["type"] == "ping" {
                                    Some(json!({ "type": "pong", "t": msg["t"] }).to_string())
                                } else {
                                    if allow_phone_auto_move && local {
                                        if let Some(cmd) = clean_phone_move_command(&msg) {
                                            let _ = move_tx.send(cmd);
                                        }
                                    }
                                    None
                                }
                            } else {
                                None
                            }
                        },
                        Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                        _ => None,
                    }
                }
            };

            if let Some(payload) = outgoing {
                if !matches!(
                    timeout(Duration::from_secs(5), ws.send(Message::text(payload))).await,
                    Ok(Ok(()))
                ) {
                    break;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::connect_async;

    #[tokio::test]
    async fn local_observer_and_paired_phone_readonly_pc() {
        let local = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let remote = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let pc = format!("ws://{}", local.local_addr().unwrap());
        let phone = format!("ws://{}", remote.local_addr().unwrap());
        let task = tokio::spawn(serve(vec![(local, None), (remote, Some("/pair".into()))], false));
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
        // Zero-Automation check: play_move on PC relay must NEVER be forwarded to observer!
        desktop
            .send(Message::text(r#"{"type":"play_move","uci":"e2e4","delayMs":500}"#))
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
        let task = tokio::spawn(serve(vec![(local, None)], true));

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
        let task = tokio::spawn(serve(vec![(local, None)], false));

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
