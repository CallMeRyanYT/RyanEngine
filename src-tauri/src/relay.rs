// The browser extension can only publish from loopback. A paired phone can
// subscribe to positions and request the latest published version tag.
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{net::Ipv4Addr, path::PathBuf, time::Duration};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{watch, Mutex},
    task::JoinSet,
    time::{timeout, Instant},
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
#[tauri::command]
pub async fn latest_version() -> Result<String, String> {
    static LAST: Mutex<Option<(Instant, Result<String, String>)>> = Mutex::const_new(None);
    let mut cached = LAST.lock().await;
    if let Some((at, result)) = &*cached {
        if at.elapsed() < Duration::from_secs(10) {
            return result.clone();
        }
    }
    let result = query_github().await;
    *cached = Some((Instant::now(), result.clone()));
    result
}

async fn query_github() -> Result<String, String> {
    let gh = std::env::var_os("ProgramFiles")
        .map(PathBuf::from)
        .unwrap_or_default()
        .join("GitHub CLI")
        .join("gh.exe");
    if !gh.is_absolute() || !gh.is_file() {
        return Err("GitHub CLI is unavailable on this PC.".into());
    }
    let output = timeout(
        Duration::from_secs(12),
        tokio::process::Command::new(gh)
            .args([
                "api",
                "--hostname",
                "github.com",
                "repos/CallMeRyanYT/RyanEngine/releases/latest",
                "--jq",
                ".tag_name",
            ])
            .env("GH_PROMPT_DISABLED", "1")
            .creation_flags(0x08000000)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "GitHub timed out.")?
    .map_err(|_| "Cannot start GitHub CLI.")?;
    let tag = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !output.status.success() || tag.is_empty() || tag.len() > 64 {
        return Err("Check the PC internet connection and GitHub CLI sign-in.".into());
    }
    Ok(tag)
}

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
    *task = Some(tokio::spawn(serve(listeners)));
    Ok(url)
}

#[tauri::command]
pub async fn stop_host(host: tauri::State<'_, Host>) -> Result<(), String> {
    if let Some(task) = host.0.lock().await.take() {
        task.abort();
        let _ = task.await;
    }
    Ok(())
}

type Board = watch::Sender<Option<String>>;

async fn serve(listeners: Vec<(TcpListener, Option<String>)>) {
    let (board, _) = watch::channel(None);
    let mut tasks = JoinSet::new();
    for (listener, path) in listeners {
        let board = board.clone();
        tasks.spawn(async move {
            let mut clients = JoinSet::new();
            loop {
                tokio::select! {
                    Some(_) = clients.join_next(), if !clients.is_empty() => (),
                    socket = listener.accept() => {
                        let Ok((socket, _)) = socket else { break };
                        if clients.len() < 16 {
                            clients.spawn(client(socket, path.clone(), board.clone()));
                        }
                    }
                }
            }
        });
    }
    while tasks.join_next().await.is_some() {}
}

fn clean_board(msg: &Value) -> Option<String> {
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
    Some(json!({"type":"board_state","fen":fen,"orientation":side,"source":"pc"}).to_string())
}

async fn client(stream: TcpStream, path: Option<String>, board: Board) {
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
                            || o.starts_with("moz-extension://"))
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
    if local && hello["role"] == "observer" {
        while let Some(Ok(frame)) = ws.next().await {
            if frame.is_close() {
                break;
            }
            if let Message::Text(raw) = frame {
                if let Ok(msg) = serde_json::from_str::<Value>(&raw) {
                    if let Some(payload) = clean_board(&msg) {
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
        }
    } else if hello["role"] == "companion" {
        let mut rx = board.subscribe();
        rx.mark_changed();
        let mut update = JoinSet::new();
        loop {
            let outgoing = tokio::select! {
                changed = rx.changed() => {
                    if changed.is_err() { break; }
                    rx.borrow_and_update().clone()
                },
                frame = ws.next() => {
                    match frame {
                        Some(Ok(Message::Text(raw))) => {
                            if update.is_empty() && raw == r#"{"type":"check_update"}"# {
                                update.spawn(latest_version());
                            }
                        },
                        Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                        _ => (),
                    }
                    None
                },
                Some(result) = update.join_next(), if !update.is_empty() => {
                    let tag = result.ok().and_then(Result::ok);
                    Some(json!({"type":"release","tag":tag}).to_string())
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
    async fn local_observer_and_paired_phone() {
        let local = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let remote = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let pc = format!("ws://{}", local.local_addr().unwrap());
        let phone = format!("ws://{}", remote.local_addr().unwrap());
        let task = tokio::spawn(serve(vec![(local, None), (remote, Some("/pair".into()))]));
        assert!(connect_async(&phone).await.is_err());
        let (mut publisher, _) = connect_async(&pc).await.unwrap();
        publisher
            .send(Message::text(r#"{"type":"hello","role":"observer"}"#))
            .await
            .unwrap();
        let (mut desktop, _) = connect_async(&pc).await.unwrap();
        let hello = Message::text(r#"{"type":"hello","role":"companion"}"#);
        desktop.send(hello.clone()).await.unwrap();
        publisher.send(Message::text(r#"{"type":"board_state","fen":"4k3/8/8/8/8/8/8/4K3 w - - 0 1","orientation":"white"}"#)).await.unwrap();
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
        paired
            .send(Message::text(
                r#"{"type":"board_state","fen":"3k4/8/8/8/8/8/8/4K3 w - - 0 1"}"#,
            ))
            .await
            .unwrap();
        assert!(timeout(Duration::from_millis(150), desktop.next())
            .await
            .is_err());
        task.abort();
    }

    #[tokio::test]
    #[ignore = "Requires GitHub CLI with private repo access"]
    async fn signed_in_update_check() {
        let tag = latest_version().await.unwrap();
        println!("GitHub latest release: {tag}");
        assert!(tag.starts_with('v'));
    }
}
